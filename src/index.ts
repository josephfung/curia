/**
 * Curia Bootstrap Orchestrator
 *
 * Initializes all services in dependency order:
 * 1. Config + logging (no dependencies)
 * 2. Database connection (needs config)
 * 2b. Migrations (needs DB connection — runs automatically on startup)
 * 3. Audit logger (needs DB)
 * 4. Message bus (needs logger, audit hook)
 * 5. LLM provider (needs config)
 * 6. Coordinator agent (needs bus, LLM provider)
 * 7. Dispatcher (needs bus)
 * 8. CLI channel (needs bus)
 *
 * This ordering ensures each component has its dependencies available
 * at construction time. The bus must exist before anything subscribes,
 * and the audit logger must be connected before events start flowing.
 */

import * as path from 'node:path';
import { createRequire } from 'node:module';
import { runner } from 'node-pg-migrate';
import { loadConfig, loadYamlConfig, resolveTasksConfig, resolveHealthConfig, resolveWatchdogConfig, resolveLateDeliveryConfig, resolveApprovalExpiryConfig, resolveReportFallbackConfig, resolveIdentityGateMode, resolveVerificationConfig, resolveRelayBudgetConfig, resolveTurnInjectionConfig, resolveOutboundJudgeConfig, resolveOutboundRedactionConfig, OutboundConfigError, type OutboundJudgeSettings, type OutboundRedactionSettings } from './config.js';
import { createVerificationRuntime } from './verification/index.js';
import { createLogger } from './logger.js';
import { RecipientContextAssembler } from './drafting/recipient-context.js';
import { SendRecipientResolver, createInboundSenderLookup } from './drafting/send-recipients.js';
import { HttpAdapter, scheduleProcessExit } from './channels/http/http-adapter.js';
import { WebPushService } from './channels/web/push-service.js';
import { loadVapidSetup, logVapidReadiness } from './channels/web/vapid.js';
import { configuredReachChannels, reachChannelsFor } from './agents/principal-reach.js';
import { resolveMemoryRetentionSnapshot } from './channels/http/routes/memory-retention.js';
import { resolveSystemSnapshot } from './channels/http/routes/system.js';
import { createPool } from './db/connection.js';
import { CURIA_APPLICATION_NAME, holdInstanceLock } from './db/instance-lock.js';
import { repairCollation } from './db/collation-repair.js';
import { DbAvailabilityMonitor } from './db/availability-monitor.js';
import { HangWatchdog } from './monitoring/hang-watchdog.js';
import { HANG_RECORD_PATH } from './monitoring/hang-record.js';
import { reportPreviousHang } from './monitoring/hang-notifier.js';
import { EventBus } from './bus/bus.js';
import { AuditLogger } from './audit/logger.js';
import { AuditLogRepo } from './audit/audit-log-repo.js';
import { DiagnosticsRepo } from './diagnostics/diagnostics-repo.js';
import { AnthropicProvider } from './agents/llm/anthropic.js';
import { OpenRouterProvider } from './agents/llm/openrouter.js';
import { BedrockProvider } from './agents/llm/bedrock.js';
import { AgentRuntime } from './agents/runtime.js';
import { Dispatcher } from './dispatch/dispatcher.js';
import { TurnLanes } from './dispatch/turn-lanes.js';
import { TurnActivityRegistry } from './dispatch/turn-activity.js';
import { HandoffRecoveryPublisher } from './agents/handoff-recovery.js';
import { createPrincipalBacklogSource } from './dispatch/principal-backlog.js';
import { CliAdapter } from './channels/cli/cli-adapter.js';
import { discoverAgentManifests } from './agents/loader.js';
import { createPinnedContextReader } from './agents/pinned-context.js';
import { PRIORITIES_PATH } from './memory/priorities-doc.js';
import type { AgentYamlConfig, AgentDiscovery } from './agents/loader.js';
import { ModelRouter } from './agents/llm/model-router.js';
import { smallCapModelSlots, smallCapThinkingViolations, voiceModelSlot } from './agents/llm/small-cap-models.js';
import { ModelRegistry } from './agents/llm/model-registry.js';
import { createEstimateCostUsd } from './agents/llm/pricing.js';
import type { LLMProvider } from './agents/llm/provider.js';
import { LLMProviderRouter } from './agents/llm/provider-router.js';
import { TelemetryLlmProvider } from './agents/llm/telemetry-provider.js';
import { watchProvider } from './agents/llm/reasoning-watchdog-provider.js';
import { InfraLlmService } from './skills/infra-llm.js';
import { AgentRegistry, missingDurationHintWarning } from './agents/agent-registry.js';
import {
  DELEGATE_DEFAULT_TIMEOUT_FLOOR_MS,
  isDelegateDefaultBelowFloor,
} from './agents/delegate-timeout.js';
import { DEFAULT_SUMMARIZATION_LIMITS, staleSummarizationKeys, WorkingMemory } from './memory/working-memory.js';
import { sharedIdentifierSourceIndex } from './agents/identifier-source-index.js';
import { recordAgentInputBeforeCall, recordSourceAfterCall, type ProvenanceRecording } from './agents/provenance-recording.js';
import { createIdentifierSources } from './agents/identifier-sources.js';
import { redactUrlUserinfo, type EmbeddingService } from './memory/embedding.js';
import { embeddingStamp } from './memory/embedding-profiles.js';
import { resolveKnowledgeGraphEmbedding } from './memory/embedding-schema.js';
import { KnowledgeGraphHealth, knowledgeGraphReasonFrom } from './memory/kg-health.js';
import { checkEmbeddingDrift, type DriftOutcome } from './memory/embedding-drift.js';
import { KnowledgeGraphStore } from './memory/knowledge-graph.js';
import { MemoryValidator } from './memory/validation.js';
import { EntityMemory } from './memory/entity-memory.js';
import { ConfigStore } from './memory/config-store.js';
import { createPrincipalMailboxResolver } from './channels/email/principal-mailbox-resolver.js';
import { createSendLevelReader } from './skills/principal-send/send-level.js';
import { DraftProvenance } from './skills/principal-send/draft-provenance.js';
import { PrincipalSendLedger } from './skills/principal-send/send-ledger.js';
import { ToolRegistry } from './skills/registry.js';
import { ExecutionLayer } from './skills/execution.js';
import { resolveBypassLadder } from './autonomy/effective-standing.js';
import { loadToolsFromDirectory, discoverToolManifests, validateAllowedCallers } from './skills/loader.js';
import type { ToolDiscovery } from './skills/loader.js';
import { loadMcpServers, loadSkillsConfig, registerMcpProjectedSkills, type McpServerLoadStatus } from './skills/mcp-loader.js';
import type { McpSession } from './skills/mcp-client.js';
import { ContactService } from './contacts/contact-service.js';
import { NodeMergeService } from './kg-merge/service.js';
import type { ChannelIdentity, Contact, PrincipalEmailRef, PrincipalPrimaryEmailRef, PrincipalProfileRef } from './contacts/types.js';
import { ConfidencePipeline } from './contacts/confidence-pipeline.js';
import { DedupService } from './contacts/dedup-service.js';
import { closeDedupTasksForMergedContact } from './contacts/dedup-tasks.js';
import { ContactResolver } from './contacts/contact-resolver.js';
import { createContactDuplicateDetected, createContactElevated, createContactMerged } from './bus/events.js';
import { NylasClient } from './channels/email/nylas-client.js';
import { nylasApiUri } from './nylas/region.js';
import { checkNylasSignIn, createNylasSignInReaders, type NylasSignInReadiness } from './nylas/signin-readiness.js';
import { MailboxSignInService, MailboxSignInUnavailableError, MAX_SIGNIN_TTL_MINUTES, type SignInTarget } from './nylas/mailbox-signin-service.js';
import { handleMailboxSignInCallback, type MailboxSignInCallbackQuery } from './nylas/mailbox-signin-callback.js';
import { MailboxSignInResumeSubscriber } from './nylas/mailbox-signin-resume-subscriber.js';
import { GOOGLE_WORKSPACE_MCP_SERVER, GoogleWorkspaceSignInService, WORKSPACE_SECRET_KEYS } from './google/workspace-signin.js';
import { NylasAppClient } from './nylas/app-client.js';
import { createLiveGrantLookup } from './nylas/live-grant-lookup.js';
import { CalendarRouter, calendarRouterEnabled } from './channels/calendar/calendar-router.js';
import { PrincipalMailboxStore } from './principal-mailboxes/store.js';
import { PrincipalMailboxes } from './principal-mailboxes/service.js';
import { PrincipalMailboxAdmin } from './principal-mailboxes/admin.js';
import { createRulesDoc } from './principal-mailboxes/rules-doc.js';
import { backfillCalendarMailboxes } from './principal-mailboxes/backfill-calendar-mailboxes.js';
import { registerMissingHomeCalendars } from './principal-mailboxes/register-home-calendars.js';
import { createMailboxCalendarHooks } from './principal-mailboxes/calendar-hooks.js';
import { migrateFlatPrincipalMailbox, migrationFailureReason, retireFlatMailboxKeys, warnIfFallbackIdIsLive } from './principal-mailboxes/migrate-flat-mailbox.js';
import { FALLBACK_MAILBOX_ID, SENT_OBSERVE_FAILED_RUNS_LIMIT, sentObserveFailedRunsKey } from './principal-mailboxes/state-keys.js';
import { renameSendingKeyAfterMigration, dropLegacyDefaultKey, type SendingConfigStore } from './principal-mailboxes/migrate-config-keys.js';
import { emailAccountGrantSecretName } from './channels/email/email-account-secrets.js';
import { grantSafeErrorFields, mayCarryGrantId } from './principal-mailboxes/error-fields.js';
import { capturedFlatKeyRefusal } from './principal-mailboxes/secrets.js';
import { PrincipalAcquaintanceCheck } from './contacts/principal-acquaintance.js';
import { MultiPrincipalMailbox } from './contacts/multi-principal-mailbox.js';
import { EmailAdapter } from './channels/email/email-adapter.js';
import { EmailAccountsRepo, CURIA_ADDRESS_LOOKUP_TIMEOUT_MS } from './channels/email/email-accounts-repo.js';
import { resolveEmailAccounts } from './channels/email/resolve-email-accounts.js';
import { emailChannelStatus as resolveEmailChannelStatus } from './channels/email/email-channel-status.js';
import { SignalRpcClient } from './channels/signal/signal-rpc-client.js';
import { SignalAdapter } from './channels/signal/signal-adapter.js';
import { SlackClient } from './channels/slack/slack-client.js';
import { SlackAdapter } from './channels/slack/slack-adapter.js';
import { SmsClient } from './channels/sms/sms-client.js';
import { SmsAdapter } from './channels/sms/sms-adapter.js';
import { SmsWebhookBridge } from './channels/sms/webhook-bridge.js';
import { VoiceAdapter } from './channels/voice/voice-adapter.js';
import { VoiceSessionBridge } from './channels/voice/session-bridge.js';
import { VoiceSessionStore } from './channels/voice/session-store.js';
import { VoiceRuntime } from './channels/voice/voice-runtime.js';
import { VOICE_TOOL_NAMES, withVoiceSpokenNotes } from './channels/voice/voice-tools.js';
import { invokeVoiceToolAudited } from './channels/voice/voice-tool-audit.js';
import { turnActionLine } from './agents/turn-action-lines.js';
import { sanitizeActionText } from './memory/turn-actions.js';
import { evaluateVoiceModelCapabilities } from './channels/voice/voice-model-capabilities.js';
import { createSpeechProviders, DEFAULT_SPEECH_SERVICE_URL, SpeechMediaService } from './speech/index.js';
import { resolveSpeechSelection } from './speech/selection.js';
import { rememberVoice, voiceForProvider } from './speech/voices.js';
import { LiveKitRoomSession } from './channels/voice/livekit/room-session.js';
import { deleteVoiceRoom, listVoiceRooms } from './channels/voice/livekit/token.js';
import { liveKitJoinUrl } from './channels/voice/livekit/server-url.js';
import { SignalCallBridge } from './channels/voice/signal/signal-call-bridge.js';
import { AgendaEventSync, readAgendaEvent } from './meetings/agenda-event-sync.js';
import { AgendaStore, ownerTaskEndedVia } from './meetings/agenda-store.js';
import { AgendaOwnerCloser } from './meetings/agenda-owner-closer.js';
import { wakeAgendaOwner } from './meetings/owner-wake.js';
import { MinutesPipeline } from './meetings/minutes-pipeline.js';
import { MeetingPipelineRecovery } from './meetings/recovery.js';
import { MeetingSessionEndedSubscriber, MinutesReadySubscriber } from './meetings/subscribers.js';
import { loadAuthConfig } from './contacts/config-loader.js';
import { AuthorizationService } from './contacts/authorization.js';
import type { OutboundContentFilter } from './dispatch/outbound-filter.js';
import { buildEscalationJudge, buildOutboundContentFilter, EscalationJudgeConfigError } from './dispatch/outbound-filter-wiring.js';
import {
  extractPromptExfiltrationMarkers,
  extractSkillBodyMarkers,
} from './dispatch/prompt-exfiltration-markers.js';
import {
  PgConversationActiveSkillsStore,
  CONVERSATION_ACTIVE_SKILLS_CAP,
  conversationActiveSkillsIdleTtlMs,
} from './db/conversation-active-skills.js';
import { readSkillResource } from './skills/skill-resources.js';
import { TRIGGER_GUIDANCE_MARKER_SOURCES } from './agents/prompts/trigger-guidance-sources.js';
import { OutboundLlmJudge } from './dispatch/outbound-judge.js';
import type { JudgeConfig } from './dispatch/outbound-judge.js';
import type { EscalationJudge } from './autonomy/escalation-judge.js';
import { FailOpenLimiter } from './autonomy/band-policy.js';
import { RelayBudget } from './autonomy/relay-budget.js';
import { checkBandGatingReady } from './autonomy/band-wiring.js';
import { SendEvidenceCollector } from './autonomy/send-evidence.js';
import { BandSendReview } from './dispatch/band-send-review.js';
import { findPrimaryEmailIdentity, formatWhoYouServeBlock } from './agents/principal-contact-block.js';
import { OutboundGateway } from './skills/outbound-gateway.js';
import { OutboundQueueRepo } from './skills/outbound-queue-repo.js';
import { ExportControlService, resolveExportControls } from './security/export-controls.js';
import { createInboundScanner } from './dispatch/security-config-loader.js';
import { RateLimiter } from './dispatch/rate-limiter.js';
import { parseExtraPiiPatterns, getMissingBuiltInPatterns, getBuiltInPatternCount } from './pii/scrubber.js';
import type { PiiPattern } from './pii/scrubber.js';
import { PiiRedactor } from './dispatch/pii-redactor.js';
import { setErrorPiiPatterns } from './errors/classify.js';
import type { TrustScorerWeights } from './dispatch/trust-scorer.js';
import { SchedulerService } from './scheduler/scheduler-service.js';
import { Scheduler } from './scheduler/scheduler.js';
import { coordinatorTurnRunning } from './scheduler/turn-hold.js';
import { DriftDetector } from './scheduler/drift-detector.js';
import { SuspensionNotifier } from './scheduler/suspension-notifier.js';
import { RecoveryNotifier } from './scheduler/recovery-notifier.js';
import type { DriftConfig } from './scheduler/drift-detector.js';
import { EntityContextAssembler } from './entity-context/assembler.js';
import { ConversationEntityState } from './entity-context/conversation-entities.js';
import { bootstrapAgentIdentity } from './entity-context/bootstrap.js';
import { repairPrincipalMetadata } from './contacts/ceo-bootstrap.js';
import { repairStoredTimezones } from './contacts/timezone-repair.js';
import { usableTimezone } from './time/timezone-normalize.js';
import { AutonomyService } from './autonomy/autonomy-service.js';
import { ActionLogRepo } from './autonomy/action-log-repo.js';
import { TaskRepo } from './db/task-repo.js';
import { TaskOutreachRepo } from './dispatch/task-outreach.js';
import { DisclosureDecisionRecorder, DisclosureDecisionsRepo } from './autonomy/disclosure-decisions.js';
import { OutreachMatcher } from './dispatch/outreach-matcher.js';
import { IntentChecker } from './intent/intent-check.js';
import { principalOrgDomainSet } from './contacts/non-org-domains.js';
import { TaskOutreachService, taskLookupFrom } from './dispatch/task-outreach-capability.js';
import { WorkingDocsRepo } from './db/working-docs-repo.js';
import { ApprovalTriggerService } from './autonomy/approval-trigger.js';
import { ApprovalDelivery } from './autonomy/approval-delivery.js';
import { ReactionApprovalMapper } from './autonomy/reaction-approval-mapper.js';
import { DEFAULT_REACTION_INTENTS } from './autonomy/reaction-intent.js';
import { AutonomyScoringPass } from './autonomy/scoring-pass.js';
import { ActivityService } from './activity/activity-service.js';
import { BriefingService } from './dashboard/briefing-service.js';
import { ActivitySummarizer } from './activity/summarizer.js';
import { DescriberLearner } from './activity/describer-learner.js';
import { LearnedDescriberRepo } from './activity/learned-describer-repo.js';
import { knownWriteToolNames, toolFactsFrom } from './activity/learned-describers.js';
import type { ScoringPassConfig } from './autonomy/scoring-pass.js';
import { BrowserService } from './browser/browser-service.js';
import { OfficeIdentityService } from './identity/service.js';
import { loadEncryptionKey } from './secrets/crypto.js';
import { SecretsService } from './secrets/secrets-service.js';
import { CardUseRepo } from './secrets/card-use-repo.js';
import { CardUseService } from './secrets/card-use-service.js';
import { SecretCaptureService } from './secrets/secret-capture-service.js';
import { SecretCaptureResumeSubscriber } from './secrets/secret-capture-resume-subscriber.js';
import { CardUseResumeSubscriber } from './secrets/card-use-resume-subscriber.js';
import { channelCredentialKeys, principalMailboxKeys } from './channels/http/routes/vault.js';
import { migrateLegacyTavilyKey } from './secrets/migrate-legacy-tavily-key.js';
import { applyVaultSecrets } from './secrets/apply-vault-secrets.js';
import { applyChannelVaultSecrets } from './channels/apply-channel-vault-secrets.js';
import { SensitivityClassifier } from './memory/sensitivity.js';
import { DreamEngine } from './memory/dream-engine.js';
import { backfillDirectChannelSenders } from './memory/direct-sender-backfill.js';
import type { DecayConfig } from './memory/dream-engine.js';
import type { AgentPersona, EmailChannelStatus } from './skills/types.js';
import type { ConfigChangeEvent } from './bus/events.js';
import { BullpenService } from './memory/bullpen.js';
import { BullpenDispatcher } from './dispatch/bullpen-dispatcher.js';
import { TempFileStore } from './skills/temp-file-store.js';
import { ConversationCheckpointProcessor } from './checkpoint/processor.js';
import { runStartupValidation } from './startup/validator.js';
import { runReadinessChecks } from './startup/readiness.js';
import { compileSecurityContextBlock, resolveSecurityThresholds } from './security/security-context.js';
import { OutboundContextService } from './dispatch/outbound-context.js';
import { DEFAULT_SCRATCH_DOC_TTL_DAYS } from './agents/document-workspace.js';
import { SkillRegistry } from './skills/skill-registry.js';
import {
  discoverSkillManifests,
  loadSkillsFromDiscovery,
  registerSyntheticSingletonSkills,
} from './skills/skill-loader.js';
import { collectPinnedByBundle } from './skills/pin-resolution.js';
import {
  AgentAssemblyError,
  assembleAgent,
  principalIdentitySnapshotGaps,
  readPrincipalIdentitySnapshot,
  registerAgentRoster,
  type AgentAssemblyContext,
  type AssembledAgent,
} from './startup/agent-assembly.js';
import { BacklogHeartbeat } from './scheduler/backlog-heartbeat.js';
import { closeLegacyInboxDrains, InboxHeartbeat, type InboxTriageHealth } from './scheduler/inbox-heartbeat.js';
import { ensurePlaySuggestionsTask } from './plays/suggestions-task.js';
import { makeRunSentPass, makeRunSentCompletion } from './scheduler/run-sent-pass.js';
import { readTriageCadences, type Cadence } from './principal-mailboxes/triage-cadence.js';
import { inMemoryTriageConfig, TriageState, TRIAGE_NAMESPACE } from './principal-mailboxes/triage-state.js';
import { isTriageHeld } from './onboarding/triage-hold.js';
import { OnboardingService } from './onboarding/onboarding-service.js';
import { OnboardingSubscribers } from './onboarding/subscribers.js';
import { createOperatorLookup } from './notifications/operator-setting.js';
import { getSetting } from './settings/store.js';
import { isLinkedOperator } from './settings/registry.js';
import { bootEnableOperatorEntry, createOperatorContactPort } from './contacts/operator-contact.js';
import { linkLegacyOperatorAtBoot } from './contacts/operator-boot-link.js';
import { subscribeOperatorMerge } from './contacts/operator-merge-subscriber.js';
import { createOperatorIdentities } from './contacts/operator-identities.js';

import { createOperatorNotifier } from './onboarding/notify-operator.js';
import { isNextSessionBooked, OnboardingWatcher } from './onboarding/watcher.js';
import { readCurrentInvitationTiming } from './channels/http/pairing-invitations.js';
import { createOnboardingTurnContext, type OnboardingTurnContextSource } from './onboarding/turn-context.js';
import { createOnboardingStateLock } from './onboarding/state.js';
import { DeepDiveService } from './onboarding/deep-dive/service.js';
import { readWorkingHoursFact } from './contacts/working-hours-fact.js';
import { TriageDedupe } from './principal-mailboxes/triage-dedupe.js';
import { unreadCandidateProbe } from './principal-mailboxes/triage-candidate.js';
import type { TriageServices } from './principal-mailboxes/triage-services.js';
import { taskHasPendingWake } from './agents/resumable-continuation.js';
import { ResumableContinuationSubscriber } from './agents/resumable-continuation-subscriber.js';
import { LateDelegationSubscriber } from './agents/late-delegation-subscriber.js';
import {
  acquireRunningDelegation,
  findInFlightPendingDelegation,
  findRunningOriginTurns,
  releaseRunningDelegation,
} from './db/queries/pending-delegations.js';
import { LateDelegationSweep } from './agents/late-delegation-sweep.js';
import { ApprovalExpirySweep } from './autonomy/approval-expiry-sweep.js';
import { ReportQueue } from './reports/report-queue.js';
import { ReportFallbackDigest } from './reports/report-fallback-digest.js';
import { registerSpotCheckBinder } from './reports/spot-check-binder.js';
import { SpotCheckSampler } from './reports/spot-check-sampler.js';
import { describeEmailVia } from './reports/describe-email.js';
import { SpotCheckStore } from './reports/spot-check-store.js';
import { PlanFrontierSubscriber } from './agents/plan-frontier-subscriber.js';
import {
  DeliverableKgPromotionSubscriber,
  resolveKgPromotionConfig,
} from './agents/deliverable-kg-promotion.js';
import { RegistryRepo } from './registry/registry-repo.js';
import { RegistryService } from './registry/registry-service.js';
import { BundleCascadeRepo } from './registry/bundle-cascade-repo.js';
import {
  bundleMembersFromDiscovery, loadRegistryDefaults, reconcileRegistries, toolManifestsFromDiscovery,
  type RegistryDefaults,
} from './registry/reconcile.js';
import type { Discovery, RegistryRow } from './registry/types.js';
import { CHANNEL_CATALOG, type ChannelDescriptor } from './channels/catalog.js';
import { probeLiveKit } from './setup/livekit-probe.js';
import { evaluateChecklist, loadCatalog, type CatalogTask, type RouteChannel, type SetupCheckDeps, type SetupChecklist } from './setup/checklist.js';
import { readSetupState } from './setup/setup-settings.js';
import { isIdentityConfigured } from './channels/http/routes/identity.js';
import { installabilityWarning } from './channels/http/pairing.js';
import { channelCredentialStatus } from './channels/credential-resolver.js';
import { ChannelRegistryRepo } from './registry/channel-registry-repo.js';
import { ChannelRegistryService } from './registry/channel-registry-service.js';
import { reconcileChannelRegistry } from './registry/channel-reconcile.js';
import { gateOutboundClientsForRegistry, hasRegistryGatedOutboundClient } from './registry/channel-outbound-gate.js';
import { McpRegistryRepo } from './registry/mcp-registry-repo.js';
import { McpRegistryService } from './registry/mcp-registry-service.js';
import { reconcileMcpRegistry } from './registry/mcp-reconcile.js';
import { HealthService } from './health/health-service.js';
import { checkSpeech } from './health/health-checks.js';
import { CanarySchedule } from './health/canary-schedule.js';
import { MailboxOutageNotifier } from './health/mailbox-outage-notifier.js';

/** The registry actor when linking an operator turns on diagnostics. */
const OPERATOR_LINK_ACTOR = 'operator-link';

async function main(): Promise<void> {
  // Captured at the very start of main() so the wizard's post-setup polling
  // loop can distinguish "old process still dying" from "new process up" by
  // comparing this value across requests. Exposed on GET /api/setup/status.
  // Plain ISO string — no need for a monotonic clock here, restarts always
  // produce a strictly-later wall-clock time.
  const bootStartedAt = new Date().toISOString();

  // 1. Config & logging — no dependencies, must come first.
  // loadConfig() throws synchronously if DATABASE_URL is missing, which is
  // intentional: we want a hard failure before any I/O is attempted.
  const config = loadConfig();
  const configDir = path.resolve(import.meta.dirname, '../config');
  const yamlConfig = loadYamlConfig(configDir);
  const voiceModel = yamlConfig.channels?.voice?.model?.trim();
  config.voiceModel = voiceModel ? voiceModel : undefined;
  const voiceMgmtUrl = yamlConfig.channels?.voice?.livekit_management_url?.trim();
  config.voiceLivekitManagementUrl = voiceMgmtUrl || config.voiceLivekitManagementUrl;
  const logger = createLogger(config.logLevel);
  logger.info('Curia starting...');

  // Hang watchdog (#2270): first, so a hang anywhere in boot is caught too.
  const watchdogConfig = resolveWatchdogConfig(yamlConfig.watchdog);
  if (watchdogConfig.enabled) {
    new HangWatchdog({ logger, hangThresholdMs: watchdogConfig.hangThresholdMs, recordPath: HANG_RECORD_PATH }).start();
  } else {
    logger.warn('Hang watchdog is off (watchdog.enabled: false); a hung main thread will not be restarted');
  }

  // Defense in depth for #983: keep a single stray unhandled rejection from
  // taking the whole multi-agent process down. Node's default policy on an
  // unhandledRejection is to terminate, so a rejected promise that loses its
  // awaiter (e.g. a route waiter whose client disconnected) would crash every
  // channel and agent at once. The primary fix is to never leak such rejections
  // in the first place (EventRouter.waitForResponse resolves rather than
  // rejects); this handler is the backstop. We log loudly at fatal and stay up
  // rather than exit — the structured log surfaces the offending promise so a
  // genuine bug is still loud in dev and CI.
  process.on('unhandledRejection', (reason, promise) => {
    // Normalize non-Error rejection values so the log always carries a stack. Capture
    // the originating promise too — when `reason` isn't an Error it's often the only
    // pointer back to the offending call site.
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.fatal(
      { err, promise: String(promise), source: 'unhandledRejection' },
      'Unhandled promise rejection — process kept alive (see #983)',
    );
  });

  // Compile the security context block from config at startup.
  // runStartupValidation (below) enforces the JSON schema, which requires trust_thresholds
  // whenever the `security:` block is present. But `security:` itself is optional at the
  // root (extra_injection_patterns et al. are also optional), and this block runs *before*
  // schema validation, so guard explicitly here rather than relying on a non-null assertion
  // that would crash unhelpfully.
  // Validation is shared with the test-mode stack (resolveSecurityThresholds) so the
  // two cannot disagree about what a valid config is (#1966).
  const thresholdResolution = resolveSecurityThresholds(yamlConfig.security?.trust_thresholds);
  if (!thresholdResolution.ok) {
    if (thresholdResolution.reason === 'absent') {
      logger.fatal(
        'Missing required config: security.trust_thresholds is absent from config/default.yaml — startup aborted',
      );
    } else if (thresholdResolution.reason === 'missing_fields') {
      logger.fatal(
        { missingFields: thresholdResolution.fields },
        'Missing required config fields in security.trust_thresholds in config/default.yaml — startup aborted',
      );
    } else {
      // Schema validation (below) also checks ranges, but runs after this block.
      // Catching out-of-range values here gives a clearer error.
      logger.fatal(
        { outOfRangeFields: thresholdResolution.fields },
        'Invalid security.trust_thresholds values — all must be numbers in [0.0, 1.0]',
      );
    }
    process.exit(1);
  }
  const securityContextBlock = compileSecurityContextBlock(thresholdResolution.thresholds);

  // 1b. Startup validation — fail fast before any I/O if configs are malformed.
  // Only validates config/default.yaml and config/skills.yaml here. Agent and skill
  // manifests are validated by the registry-aware discovery pass further below — that
  // pass is lenient (it captures per-item errors) and fail-closes only for ENABLED
  // manifests, so a broken disabled/uninstalled manifest no longer aborts startup.
  try {
    await runStartupValidation({
      configDir,
      // agentsDir / skillsDir intentionally omitted — manifest schema validation now
      // happens inside discoverAgentManifests / discoverToolManifests so that broken
      // uninstalled manifests don't block startup.
      // `schemasDir` is computed here (the entrypoint) — not inside the validator —
      // so the path does not depend on where the validator's file lives. It is the repo
      // root's `schemas/` in dev and `/app/schemas` in the image.
      // See docs/specs/06-audit-and-security.md (Input Validation)
      // and the Dockerfile's `COPY schemas/ ./schemas/` line.
      schemasDir: path.resolve(import.meta.dirname, '../schemas'),
      logger,
    });
  } catch (err) {
    logger.fatal({ err }, 'Startup validation failed — fix the config errors above and restart');
    process.exit(1);
  }

  // 2. Database — needed by audit logger before the bus can accept events.
  // We probe with SELECT 1 to distinguish a misconfigured URL (fast fail)
  // from a legitimate connection that might be retried later.
  const pool = createPool(config.databaseUrl, logger, { applicationName: CURIA_APPLICATION_NAME });
  try {
    await pool.query('SELECT 1');
    logger.info('Database connected');
  } catch (err) {
    logger.fatal({ err }, 'Database connection failed');
    process.exit(1);
  }

  // Secrets vault — load the master key (fail closed) and construct the service (#542).
  // A missing/malformed SECRET_ENCRYPTION_KEY is a hard startup failure: the vault is a
  // core security primitive, so we never boot in a half-initialized, can't-decrypt state.
  let secretEncryptionKey: Buffer;
  try {
    secretEncryptionKey = loadEncryptionKey();
  } catch (err) {
    logger.fatal({ err }, 'SECRET_ENCRYPTION_KEY is missing or invalid');
    process.exit(1);
    throw new Error('unreachable'); // guards against process.exit mocks in test environments
  }
  const secretsService = new SecretsService(pool, secretEncryptionKey, logger);

  // Autonomy service — manages the global autonomy score (0–100).
  // Instantiated early (right after DB connect) so it's ready before agents start.
  const autonomyService = new AutonomyService(pool, logger);

  // Before migrations, which read and build on these indexes. A failure is logged and shown by
  // the db_collation health check; Curia still starts, as it did before the repair existed.
  await repairCollation(config.databaseUrl, logger);

  // Run pending migrations so the schema is always current when the process starts.
  // Uses node-pg-migrate's programmatic runner with the same DATABASE_URL.
  // This is safe for single-process deployments; node-pg-migrate acquires an
  // advisory lock to prevent concurrent migration runs.
  //
  // Migrations are mostly plain .sql; rare .js wrappers (e.g. 081) exist when
  // pgm.noTransaction() is required (CREATE INDEX CONCURRENTLY). The runner
  // loads every file in the directory — it does not filter by language.
  try {
    // Resolve from the project root (one level up from src/).
    const migrationsDir = path.resolve(import.meta.dirname, '..', 'src', 'db', 'migrations');
    const applied = await runner({
      databaseUrl: config.databaseUrl,
      dir: migrationsDir,
      migrationsTable: 'pgmigrations',
      direction: 'up',
      log: (msg: string) => logger.debug({ migration: true }, msg),
    });
    if (applied.length > 0) {
      logger.info({ count: applied.length, migrations: applied.map(m => m.name) }, 'Database migrations applied');
    } else {
      logger.debug('Database schema up to date');
    }
  } catch (err) {
    logger.fatal({ err }, 'Database migration failed');
    process.exit(1);
  }

  // Instance lock (ADR-051): held for the process's life so maintenance commands such as
  // pnpm reembed:kg refuse to run beside a live Curia. Advisory only — a failure to take
  // it, or its loss later, is logged and Curia keeps running.
  const releaseInstanceLock = await holdInstanceLock(pool, logger);

  // Resolve bootstrap/config secrets from the vault now that migrations have run
  // (the `secrets` table exists) and before any consumer reads config (#911).
  // Vault-only: a missing required secret leaves config undefined, failing closed at
  // its consumer exactly as an unset env var did — there is no env fallback.
  // A vault read error (DB/decrypt failure) is a hard startup failure, surfaced
  // with a structured fatal line to match the migration/encryption-key blocks above.
  try {
    await applyVaultSecrets(config, secretsService, logger);
    // Overlay channel-scoped vault creds (channel.email.* / channel.signal.*, written by the
    // Channels UI) onto config so the email/signal adapters boot from console-configured
    // creds. Same fatal-on-error contract as applyVaultSecrets. Must run before
    // resolveChannelAccounts and adapter/gateway construction below. (#964)
    await applyChannelVaultSecrets(config, secretsService, process.env, logger);
  } catch (err) {
    logger.fatal({ err }, 'Failed to resolve bootstrap secrets from vault');
    process.exit(1);
  }

  // api_token is a REQUIRED secret with a fail-OPEN consumer: validateBearerToken()
  // (src/channels/http/auth.ts) disables HTTP auth entirely when no token is configured
  // — a local-dev convenience. Under vault-only resolution an absent vault row would
  // silently expose every authenticated endpoint, so guard it explicitly here: fail
  // closed (refuse to boot), not open (#911). Mirror the anthropic_api_key guard below.
  if (!config.apiToken) {
    logger.fatal('api_token is missing from the vault — refusing to boot with HTTP auth disabled. Seed it with: API_TOKEN=<value> pnpm run seed-vault');
    process.exit(1);
  }

  // 3. Audit logger — must be ready before the bus starts accepting events.
  // The bus's write-ahead hook calls auditLogger.log() synchronously before
  // delivering to any subscriber, so this must exist when the bus is constructed.
  const llmCallArchiveCfg = yamlConfig.audit?.llmCallArchive;
  const auditLogger = new AuditLogger(pool, logger, {
    llmCallArchiveEnabled: llmCallArchiveCfg?.enabled !== false,
    llmCallArchiveIncludeReasoning: llmCallArchiveCfg?.includeReasoning !== false,
  });

  // 3a. Confirm hash-chain schema + log head (spec 10). Chain state lives in the
  // DB only — every write re-reads the head under the advisory lock.
  await auditLogger.seedHashChain();

  // 3b. Startup scan — flag any events that were written but never acknowledged.
  // These indicate the process crashed between write-ahead and delivery on a
  // previous run. Logged at warn level for operator visibility. Email adapters
  // replay their own unacknowledged inbound.message rows on start; every other
  // event type stays diagnostic here.
  await auditLogger.scanForUnacknowledged();

  // 4. Message bus — the write-ahead hook ensures every event is durably
  // recorded before it reaches any subscriber. Losing a message is worse
  // than slowing down delivery, hence the synchronous-before-fanout design.
  // The onDelivered hook flips acknowledged = true after all handlers have
  // been attempted, completing the delivery lifecycle record.
  const bus = new EventBus(
    logger,
    (event) => auditLogger.log(event),
    (eventId) => auditLogger.markAcknowledged(eventId),
  );

  // 4b. Office identity — System-layer service that owns the instance persona.
  // Must be initialized after migrations (schema) and bus (emits config.change events),
  // and before agents boot (the coordinator's identity block is prepended as a preamble
  // by AgentRuntime, compiled from this service).
  // Fatal on failure: without an identity, the coordinator system prompt is incomplete.
  // First boot seeds DEFAULT_OFFICE_IDENTITY from src/identity/defaults.ts; subsequent
  // boots load whichever version the wizard or API last wrote.
  const officeIdentityService = new OfficeIdentityService(pool, logger, bus);
  try {
    await officeIdentityService.initialize();
    logger.info({ name: officeIdentityService.get().assistant.name }, 'Office identity initialized');
  } catch (err) {
    logger.fatal({ err }, 'Failed to initialize office identity service');
    process.exit(1);
  }

  // Capability-tier model routing (ADR-014).
  // The ModelRouter resolves tier declarations from agent YAML to concrete
  // provider + model pairs. The provider registry maps provider names to
  // LLMProvider instances. Today only 'anthropic' exists; when OpenRouter
  // lands (#379), a second entry is added here.
  const modelRoutingConfig = yamlConfig.model_routing;
  if (!modelRoutingConfig) {
    logger.fatal('model_routing config section is required in config/default.yaml');
    process.exit(1);
  }
  const modelRegistry = new ModelRegistry(logger);

  // 5. LLM providers — hard fail early rather than discovering a missing key only
  // when the first user message arrives.
  // modelRegistry must be instantiated first (above) — providers use it to look
  // up maxOutputTokens per model rather than using a hardcoded constant.
  //
  // Providers register symmetrically: each one is conditional on its own credentials,
  // and no vendor is mandatory. What a deployment actually needs is enforced by the
  // tier validation below, which fails with the tier, model and provider named when a
  // tier maps to a provider that has no credentials. AWS Bedrock credentials are
  // vault-only (ADR-021); region and timeout are non-secret env config.
  const bedrockCreds = config.awsAccessKeyId && config.awsSecretAccessKey && config.awsRegion
    ? { accessKeyId: config.awsAccessKeyId, secretAccessKey: config.awsSecretAccessKey, region: config.awsRegion }
    : undefined;
  // estimateCostUsd is a closure pre-wired with the model registry. Passed to
  // AgentRuntime as config (dependency injection) so the runtime stays testable
  // without importing pricing.ts directly.
  // Pass the configured standard tier model as the fallback so cost estimates
  // for unrecognised models track operator routing rather than hardcoding Sonnet.
  const estimateCostUsd = createEstimateCostUsd(modelRegistry, modelRoutingConfig.tiers.standard.model);
  const modelRouter = new ModelRouter(modelRoutingConfig, modelRegistry, logger);
  // A model that cannot turn thinking off spends the small output caps of the classifier,
  // judges and drift detector on thinking (#2224). The voice override is checked where
  // the voice adapter is built.
  const smallCapViolations = smallCapThinkingViolations(smallCapModelSlots(yamlConfig), modelRegistry);
  if (smallCapViolations.length > 0) {
    logger.fatal({ violations: smallCapViolations }, `Model cannot turn thinking off on a small-cap call site — ${smallCapViolations.join(' ')}`);
    process.exit(1);
  }
  const providerRegistry = new Map<string, LLMProvider>();
  if (config.anthropicApiKey) {
    providerRegistry.set('anthropic', watchProvider(new AnthropicProvider(config.anthropicApiKey, logger, modelRegistry), logger));
  }

  // OpenRouter — optional second provider for non-Claude models.
  // Only instantiated when OPENROUTER_API_KEY is present. If absent, OpenRouter
  // models stay in the registry but aren't routable — the validation below
  // only checks models that are actually mapped to a tier.
  if (config.openrouterApiKey) {
    const openrouterProvider = new OpenRouterProvider(config.openrouterApiKey, logger, modelRegistry);
    providerRegistry.set('openrouter', watchProvider(openrouterProvider, logger));
    logger.info('OpenRouter provider registered — non-Claude models available');
  }

  // AWS Bedrock — optional. Registered only when both vault secrets and a region
  // are present; the tier validation below fails loudly if a tier is mapped to a
  // Bedrock model without it.
  if (bedrockCreds) {
    // Bedrock has no stream(), so the wrapper passes its chat() through unwatched.
    providerRegistry.set('bedrock', watchProvider(new BedrockProvider(
      bedrockCreds.accessKeyId,
      bedrockCreds.secretAccessKey,
      bedrockCreds.region,
      config.awsBedrockTimeoutMs,
      logger,
      modelRegistry,
    ), logger));
    logger.info({ region: bedrockCreds.region }, 'AWS Bedrock provider registered — Bedrock-hosted models available');
  } else if (config.awsAccessKeyId || config.awsSecretAccessKey) {
    // Partial config is almost certainly a mistake — say so rather than leaving
    // Bedrock silently unavailable.
    logger.warn('AWS Bedrock credentials are incomplete (need aws_access_key_id + aws_secret_access_key in the vault, and AWS_REGION set) — Bedrock provider not registered');
  }

  if (providerRegistry.size === 0) {
    logger.fatal(
      'No LLM provider is configured — seed anthropic_api_key, openrouter_api_key, or aws_access_key_id + '
      + 'aws_secret_access_key (with AWS_REGION) in the vault.',
    );
    process.exit(1);
  }

  // Validate that every model mapped to a tier has a registered provider.
  // Models in the registry that aren't mapped to any tier are fine to leave
  // without a provider — they represent available models, not required ones.
  for (const [tierName, tierConfig] of Object.entries(modelRoutingConfig.tiers)) {
    const tierModel = (tierConfig as { model: string }).model;
    const meta = modelRegistry.getModel(tierModel);
    if (meta && !providerRegistry.has(meta.provider)) {
      logger.fatal(
        { tier: tierName, model: tierModel, provider: meta.provider },
        `Tier '${tierName}' maps to model '${tierModel}', whose provider '${meta.provider}' is not registered — cannot start. `
        + 'Seed that provider\'s credentials in the vault or remap the tier to a model with a registered provider.',
      );
      process.exit(1);
    }
  }

  // Resolve a concrete LLMProvider for a known model string by consulting the model
  // and provider registries. Used by shared infrastructure consumers (WorkingMemory,
  // DriftDetector, AutonomyScoringPass) whose model is fixed at startup. Fails fast
  // if the model isn't registered or its provider isn't in the registry — the
  // startup validation above (lines ~312-323) already guarantees tier-mapped models
  // are valid, so this should only fail on programming errors or config drift.
  function resolveProviderForModel(model: string, context: string): LLMProvider {
    const providerName = modelRegistry.getProvider(model);
    if (!providerName) {
      logger.fatal(
        { model, context },
        'Cannot resolve provider: model not in model registry. '
        + 'Add an entry for this model to ModelRegistry, or remap the tier to a registered model in config/default.yaml.',
      );
      process.exit(1);
    }
    const provider = providerRegistry.get(providerName);
    if (!provider) {
      logger.fatal(
        { model, providerName, context },
        `Cannot resolve provider: '${providerName}' is not registered. `
        + 'Set the corresponding API key (e.g. OPENROUTER_API_KEY for openrouter) to enable this provider.',
      );
      process.exit(1);
    }
    return provider;
  }

  // Working memory — created after the pool is confirmed healthy so we know
  // the working_memory table is reachable before the first message arrives.
  // Summarization config is read from default.yaml (workingMemory.summarization).
  // If the config block is absent, summarization is disabled (no-op backend).
  const summarizationCfg = yamlConfig.workingMemory?.summarization;
  // Resolve which model tier to use for summarization. 'standard' is appropriate
  // for summarization — it's a medium-complexity task that doesn't need the full
  // flagship model but benefits from better instruction-following than a fast tier.
  const summarizationModel = modelRouter.resolve('standard').model;
  const staleKeys = staleSummarizationKeys(summarizationCfg);
  if (staleKeys.length > 0) {
    // Row-count keys were replaced by token keys in #2877; a stale override must not pass silently.
    logger.warn(
      { staleKeys },
      'workingMemory.summarization: row-count keys are ignored since #2877; use triggerTokens, keepTokens and maxActiveRows',
    );
  }
  const workingMemoryTtlDays = yamlConfig.workingMemory?.ttlDays ?? 30;
  logger.info({ ttlDays: workingMemoryTtlDays, fromConfig: yamlConfig.workingMemory?.ttlDays !== undefined }, 'Working memory TTL configured');
  const memory = WorkingMemory.createWithPostgres(
    pool,
    logger,
    summarizationCfg
      ? {
          triggerTokens: summarizationCfg.triggerTokens ?? DEFAULT_SUMMARIZATION_LIMITS.triggerTokens,
          keepTokens: summarizationCfg.keepTokens ?? DEFAULT_SUMMARIZATION_LIMITS.keepTokens,
          maxActiveRows: summarizationCfg.maxActiveRows ?? DEFAULT_SUMMARIZATION_LIMITS.maxActiveRows,
          // Resolve the provider from the registry so that remapping 'standard' to
          // an OpenRouter model routes summarization through OpenRouterProvider, not
          // the hardwired Anthropic singleton. (#646)
          provider: resolveProviderForModel(summarizationModel, 'WorkingMemory summarization'),
          model: summarizationModel,
        }
      : undefined,
    workingMemoryTtlDays,
  );

  // Entity memory — on by default, embedding with the bundled in-process model; an
  // EMBEDDING_BASE_URL points it at a server instead. If the knowledge graph is off (see
  // the gate below), agents still work — they just don't have KG access.
  let entityMemory: EntityMemory | undefined;
  // Sensitivity classifier — declared outside the if-block (like entityMemory above) so it
  // stays in scope for the ExecutionLayer construction further down (#1419), which exposes
  // it to skills as the 'sensitivityClassifier' capability. Same availability as entityMemory:
  // both need a usable embedding source (the bundled model by default, or a configured
  // endpoint) with a profile for its model, because the classifier is currently only built
  // inside this branch — see the sensitivity_rules guard below for why it can't be built earlier.
  let sensitivityClassifier: SensitivityClassifier | undefined;
  // Hoisted for the KG node merge (#2233), which re-embeds a renamed survivor. Same
  // availability as entityMemory; without it the merge keeps the old embedding.
  let embeddingService: EmbeddingService | undefined;
  // For an endpoint source, the embeddings canary re-runs the weight drift check (design §7).
  // Unset for the bundled model, whose stamp carries the weights hash.
  let embeddingDriftCheck: (() => Promise<DriftOutcome>) | undefined;
  // The schema gate (ADR-051): a width or model the stored vectors do not match, or an
  // unfinished re-embed, keeps the knowledge graph off until a person runs the command.
  // The gate also builds the embedding service, loading the bundled model when that is the
  // source, so a missing or corrupt weight file turns the knowledge graph off here.
  const embedding = await resolveKnowledgeGraphEmbedding(
    pool,
    config,
    yamlConfig.embedding?.profiles,
    logger,
    { bus, modelRegistry }, // embedding.call / embedding.error telemetry
  );
  // /api/health reports whether entity memory is on and why not (design §7). One holder,
  // set here from the boot verdict; a later runtime check may set it again.
  const knowledgeGraphHealth = new KnowledgeGraphHealth();
  knowledgeGraphHealth.setVerdict(knowledgeGraphReasonFrom(embedding));
  if (embedding.ok) {
    // Sensitivity classifier — built from the already-merged config (default.yaml +
    // local.yaml, see loadYamlConfig()) so operator overrides in local.yaml actually
    // take effect rather than being silently ignored (#1369). Malformed rules already
    // failed startup inside loadYamlConfig(); we still guard against an absent or empty
    // rules list, since the service cannot safely protect sensitive data without any.
    // (`![]` is false — an explicit `sensitivity_rules: []` override must be checked
    // via .length, not truthiness, or it would slip past this guard.)
    if (!yamlConfig.sensitivity_rules || yamlConfig.sensitivity_rules.length === 0) {
      logger.fatal(
        'sensitivity_rules missing or empty in merged config — check that config/default.yaml contains a sensitivity_rules array',
      );
      process.exit(1);
    }
    sensitivityClassifier = SensitivityClassifier.fromRules(yamlConfig.sensitivity_rules);
    logger.info({ ruleCount: yamlConfig.sensitivity_rules.length }, 'Sensitivity classifier loaded');

    embeddingService = embedding.service;
    if (embedding.source.kind === 'endpoint') {
      const service = embedding.service;
      embeddingDriftCheck = () => checkEmbeddingDrift(pool, service, logger);
    }
    // A boot drift finding of `shifted` is logged (warn) by resolveKnowledgeGraphEmbedding
    // itself, so every caller (scripts, test-mode) reports it, not only this boot path.
    const kgStore = KnowledgeGraphStore.createWithPostgres(pool, embeddingService, logger);
    const validator = new MemoryValidator(kgStore, embeddingService);
    entityMemory = new EntityMemory(kgStore, validator, embeddingService, logger, sensitivityClassifier);
    logger.info(
      {
        embeddingSource: embedding.source.kind,
        ...(embedding.source.kind === 'endpoint'
          ? { embeddingBaseUrl: redactUrlUserinfo(embedding.source.endpoint.baseUrl) }
          : { embeddingModelDir: embedding.source.modelDir }),
        embeddingModel: embeddingStamp(embedding.profile),
        embeddingDimensions: embedding.profile.dimensions,
      },
      'Entity memory initialized with knowledge graph',
    );
  } else if (embedding.gate === 'config') {
    // error, like the bundled gate: the default resolves to the bundled model, so reaching
    // the config gate always means an operator misconfiguration, not an opted-out install.
    logger.error({ reason: embedding.reason }, `${embedding.message} Entity memory is disabled (knowledge graph unavailable).`);
  } else if (embedding.gate === 'bundled') {
    logger.error(
      { err: embedding.err, reason: embedding.reason },
      `${embedding.message} Entity memory is disabled (knowledge graph unavailable).`,
    );
  } else if (embedding.gate === 'drift') {
    logger.error({ reason: embedding.reason }, `${embedding.message} Until then entity memory is disabled (knowledge graph unavailable).`);
  } else if (embedding.err) {
    logger.error({ err: embedding.err }, `${embedding.message} Entity memory is disabled (knowledge graph unavailable).`);
  } else {
    logger.warn(
      { embeddingSchema: embedding.state },
      `${embedding.message} Until then entity memory is disabled (knowledge graph unavailable), and the sensitivity classifier and the setup wizard are off with it.`,
    );
  }

  // Bullpen service — Tier 2 inter-agent discussion. Always initialized (no
  // external API key required — just Postgres, which is already confirmed above).
  const bullpenService = BullpenService.createWithPostgres(pool, logger);
  logger.info('Bullpen service initialized');

  // Contact confidence scoring pipeline — needs late-binding because the
  // callback references the pipeline, which depends on contactService.
  let confidencePipeline: ConfidencePipeline | undefined;

  // Hot-reload holder for principal identities (#1514). Assigned after the principal
  // contact is resolved below; ContactService callbacks close over this object so
  // agent-skill identity writes (link/unlink/merge) refresh the shared cache without
  // a process restart.
  // Refreshes the operator's identities when a contact's identities change (operator
  // conversations design §8); wired once the operator lookup exists.
  const operatorIdentityHotReload: { onChanged: (contactId: string) => Promise<void> } = {
    onChanged: async () => { /* wired after the operator lookup */ },
  };
  const principalIdentityHotReload: {
    contactId: string | null;
    refresh: () => Promise<void>;
  } = {
    contactId: null,
    refresh: async () => { /* wired after principal resolution */ },
  };

  // Contact system — provides identity resolution and contact management.
  // Always initialized (contacts work even without entity memory / KG).
  // DedupService is wired here so that createContact() automatically checks for
  // probable duplicates and fires bus events when a match is found or merged.
  const dedupService = new DedupService();
  const contactService = ContactService.createWithPostgres(pool, entityMemory, logger, {
    dedupService,
    onDuplicateDetected: (newContactId, matchContactId, confidence, reason) => {
      // Publish to the bus for audit logging and Coordinator notification.
      // parentEventId is not available (dedup fires as a background side-effect
      // of createContact(), not in response to a specific bus event).
      const event = createContactDuplicateDetected({
        newContactId,
        probableMatchId: matchContactId,
        confidence,
        reason,
      });
      // bus.publish() is async — catch errors so a failed publish never crashes
      // the createContact() call path or silently swallows the result.
      bus.publish('dispatch', event).catch((err: unknown) =>
        logger.error({ err }, 'Failed to publish contact.duplicate_detected — audit trail may be incomplete'),
      );
    },
    onIdentityVerified: (contactId: string) => {
      confidencePipeline?.incrementalUpdate(contactId, { type: 'pairing_confirmed' })
        .catch(err => logger.warn({ err, contactId }, 'pairing_confirmed pipeline update failed (non-fatal)'));
    },
    onIdentitiesChanged: async (contactId: string) => {
      if (
        principalIdentityHotReload.contactId
        && contactId === principalIdentityHotReload.contactId
      ) {
        await principalIdentityHotReload.refresh();
      }
      await operatorIdentityHotReload.onChanged(contactId);
    },
    onContactMerged: (primaryContactId, secondaryContactId, mergedAt, details) => {
      const event = createContactMerged({
        primaryContactId,
        secondaryContactId,
        // ContactMergedPayload.mergedAt is typed as Date — pass directly (no serialization here).
        mergedAt,
        // Only present for the dedup scan's automatic merges (#2493): the audit row's record
        // of why no human was asked.
        ...(details?.reason !== undefined && { reason: details.reason }),
        ...(details?.mergedBy !== undefined && { mergedBy: details.mergedBy }),
      });
      bus.publish('dispatch', event).catch((err: unknown) =>
        logger.error({ err }, 'Failed to publish contact.merged — audit trail may be incomplete'),
      );
      // Console and KG-node merges leave the dedup review tasks that name the folded-away
      // contact open until the next scan (#2493). The dedup scan and the contact-merge
      // skill pass `mergedBy` and close their own tasks, so only an unattributed merge has
      // nobody else to close the pair's own task.
      if (details?.mergedBy === undefined) {
        void (async () => {
          const survivor = await contactService.getContact(primaryContactId);
          await closeDedupTasksForMergedContact(
            taskRepo,
            {
              survivorId: primaryContactId,
              secondaryId: secondaryContactId,
              survivorName: survivor?.displayName ?? primaryContactId,
            },
            logger,
            { includeMergedPair: true },
          );
        })().catch((err: unknown) =>
          logger.warn({ err, primaryContactId, secondaryContactId }, 'dedup-tasks: post-merge review task cleanup failed — the next scan closes them'),
        );
      }
    },
    onContactElevated: (contactId, reason) => {
      const event = createContactElevated({ contactId, reason });
      bus.publish('dispatch', event).catch((err: unknown) =>
        logger.error({ err }, 'Failed to publish contact.elevated — audit trail may be incomplete'),
      );
    },
  });

  // Now that contactService exists, wire up the confidence pipeline.
  confidencePipeline = contactService ? new ConfidencePipeline(contactService, logger) : undefined;

  // KG node merge for the console (#2233). Writes nodes, facts, edges and contacts in one
  // transaction; publishes kg.nodes_merged through the system layer after commit.
  const nodeMergeService = new NodeMergeService({
    pool,
    contactService,
    bus,
    logger,
    embedder: embeddingService,
  });

  // Authorization config — load role defaults, permissions, and channel trust.
  // These YAML files define the deterministic permission model.
  // Fatal on failure: authorization is a security boundary. Silent degradation
  // would mean unreviewed senders get the wrong permissions. Fail loudly instead.
  let authService: AuthorizationService | undefined;
  let authConfig: ReturnType<typeof loadAuthConfig> | undefined;
  try {
    const configDir = path.resolve(import.meta.dirname, '../config');
    authConfig = loadAuthConfig(configDir);
    authService = new AuthorizationService(authConfig);
    logger.info('Authorization config loaded');
  } catch (err) {
    logger.fatal({ err }, 'Failed to load authorization config');
    process.exit(1);
  }

  const contactResolver = new ContactResolver(contactService, entityMemory, authService, logger);
  logger.info('Contact system initialized');

  // Entity context assembler — assembles EntityContext payloads from the KG, contacts,
  // and connected accounts. Created here (after contact system) so it can query the DB
  // for facts, calendars, and relationships. Passed to ExecutionLayer for pre-enrichment.
  const entityContextAssembler = new EntityContextAssembler(pool, logger);

  // Agent self-identity — seed Curia's KG node and contact record at startup.
  // Idempotent: safe to call every startup (uses INSERT ... ON CONFLICT).
  // Fatal on failure: without a contactId, "your calendar" cannot be resolved
  // and entity_enrichment default='agent' would silently produce no results.
  let agentIdentityContactId: string | undefined;
  // Read display name from the identity service — now the single source of truth.
  const agentDisplayName = officeIdentityService.get().assistant.name;
  try {
    const agentIdentity = await bootstrapAgentIdentity(agentDisplayName, pool, logger);
    agentIdentityContactId = agentIdentity.contactId;
    logger.info({ contactId: agentIdentityContactId }, 'Agent self-identity ready');
  } catch (err) {
    // Non-fatal: warn and continue. Three things degrade:
    // 1. entity_enrichment default='agent' will return no results
    // 2. The coordinator's ${agent_contact_id} prompt placeholder will be empty
    // 3. Interactive entity-context lookups for "you"/"your" will fail to resolve
    logger.warn({ err }, 'Agent self-identity bootstrap failed — entity_enrichment default=agent will not resolve; coordinator system prompt ${agent_contact_id} will be empty');
  }

  // Principal contact resolution — the single source of truth for principal identity (#1049).
  //
  // findContactBySystemRole('principal') replaces the former CEO_PRIMARY_EMAIL env-var
  // bootstrap. The principal contact is created by the in-app onboarding wizard (#771);
  // this block only *resolves* it once at startup and derives the runtime identity values
  // used downstream:
  //   - principalEmail        → principal notifiers,
  //                             email adapter, approval notifications
  //   - principalIdentities   → runtime prompt injection + outbound recipient check,
  //                             Drive grants to the principal raised to writer, and the
  //                             PiiRedactor bypass (only when the principal is the send's sole
  //                             recipient: principalIsSoleRecipient, #2312)
  //
  // A missing principal is NOT fatal here: the readiness check below converts it into
  // setup-required mode so the operator can finish onboarding via the web UI. That keeps
  // the env-var-unset and fresh-setup paths identical (principalEmail = '', no bypass),
  // which is exactly the dual-path inconsistency #1049 removes.
  //
  // principalIdentities is a shared mutable array (never reassigned) so console / agent
  // identity writes can hot-reload it in place (#1514) — OutboundGateway, ExecutionLayer,
  // AgentRuntime and the MCP tool handlers all hold a reference to this same array.
  //
  // principalEmail is a mutable holder (never replaced) for the same reason: EmailAdapter,
  // notifiers, and ApprovalTrigger read `.current` at use time so binding an email identity
  // post-boot updates the notification target without restart.
  let principalContact: Contact | null = null;
  const principalIdentities: ChannelIdentity[] = [];
  // Empty string when there is no principal or no verified email (fresh setup, Signal-only).
  // Downstream consumers already treat '' as "absent" — the same contract the old unset
  // CEO_PRIMARY_EMAIL had.
  const principalEmail: PrincipalEmailRef = { current: '' };
  // Designated primary (contacts.primary_email), not the first verified email.
  // Same mutable-holder pattern so the prompt block sees a post-boot update (#1950).
  const principalPrimaryEmail: PrincipalPrimaryEmailRef = { current: null };
  // Name, preferred name, title and pronouns, refreshed with the identities (#2226).
  const principalProfile: PrincipalProfileRef = { current: null };
  // The principal's stored home timezone, refreshed with the identities. Inbox triage reads
  // it through usableTimezone(); the boot-time principalContact copy went stale on an edit.
  const principalTimezone: { current: string | null } = { current: null };
  /**
   * The principal's notification address: the designated primary when it is a verified, active
   * email identity, otherwise the first verified email. Read live, so a post-boot bind applies.
   * One reader for the gateway's notifications and the adapters that resolve their own recipient.
   */
  const principalNotificationEmail = (): string | undefined =>
    findPrimaryEmailIdentity(principalIdentities, principalPrimaryEmail.current)?.channelIdentifier
    ?? (principalEmail.current || undefined);
  // The operator (#2710): their contact, and their notification address read on use. Warmed
  // here so the database_unavailable notice — the one raised while the settings read is
  // failing — still knows who the operator is (the lookup keeps the last address it read).
  const operatorLookup = createOperatorLookup(pool, contactService, logger);
  void operatorLookup.email();
  // The agent contact skills refuse to change the operator's contact, as they refuse the
  // principal's (maintainer decision 2026-12-12). Read from the setting itself, not the cache:
  // a failed read throws, and the skills refuse rather than guess.
  contactService.setOperatorCheck(async (contactId) => {
    const stored = await getSetting(pool, 'operator', logger);
    return stored !== undefined && isLinkedOperator(stored) && stored.contactId === contactId;
  });

  // The operator's verified, active identities (operator conversations design §8): a shared array
  // the outbound gateway reads to treat a reply to the operator alone like one to the principal
  // alone. Refreshed when the operator or their identities change, and retried after a failed read.
  const operatorIdentityState = createOperatorIdentities({ lookup: operatorLookup, contacts: contactService, logger });
  const operatorIdentities = operatorIdentityState.identities;
  const refreshOperatorIdentities = operatorIdentityState.refresh;
  operatorIdentityHotReload.onChanged = operatorIdentityState.onContactIdentitiesChanged;
  /** remember() plus an identity refresh: every operator write goes through this. */
  const operatorWrites = {
    contactId: () => operatorLookup.contactId(),
    email: () => operatorLookup.email(),
    remember: (setting: Parameters<typeof operatorLookup.remember>[0], email?: string) => {
      operatorLookup.remember(setting, email);
      void refreshOperatorIdentities();
    },
  };

  // Monotonic guard against overlapping refreshes (#1514). onIdentitiesChanged is
  // fire-and-forget, so two mutations in quick succession (e.g. add + verify, or a
  // merge racing a direct link) can start two refreshes; if their DB reads settle out
  // of order the stale one would clobber the fresher state. Each refresh claims a
  // generation and discards its result if a newer refresh has since started.
  let refreshGeneration = 0;

  async function refreshPrincipalIdentities(): Promise<void> {
    if (!principalContact) {
      principalIdentities.length = 0;
      principalEmail.current = '';
      principalPrimaryEmail.current = null;
      principalProfile.current = null;
      principalTimezone.current = null;
      return;
    }
    const myGeneration = ++refreshGeneration;
    // Same verified + active filter the test-mode stack uses (#1966).
    const snapshot = await readPrincipalIdentitySnapshot(contactService, principalContact.id);
    // A newer refresh started while this one awaited the DB — its result is fresher,
    // so drop ours rather than overwrite the shared array/holder with a stale snapshot.
    if (myGeneration !== refreshGeneration) return;
    principalIdentities.length = 0;
    principalIdentities.push(...snapshot.identities);
    principalEmail.current =
      principalIdentities.find((id) => id.channel === 'email')?.channelIdentifier ?? '';
    principalPrimaryEmail.current = snapshot.primaryEmail;
    principalProfile.current = snapshot.profile;
    principalTimezone.current = snapshot.timezone;
    // The prompt builder drops an unmatched primary and an empty identity set quietly
    // (it must never render an unverified address or a complete-set claim over
    // nothing), so every agent's prompt changes with no signal. Say so here instead.
    for (const gap of principalIdentitySnapshotGaps(snapshot)) {
      logger.warn({ contactId: principalContact.id, identityCount: principalIdentities.length }, gap);
    }
    logger.info(
      {
        contactId: principalContact.id,
        identityCount: principalIdentities.length,
        hasEmail: !!principalEmail.current,
      },
      'Principal identities refreshed',
    );
  }

  // Map timezone labels stored before writes were normalized ("Eastern Time - Toronto" →
  // America/Toronto). Before the principal is read, so the copy below is the repaired one.
  // Not fatal: the principal's timezone readers (triage, minutes, activity) fall back to
  // config.timezone through usableTimezone(). Per-row failures are logged inside; this catch
  // only sees the initial read failing, in which case nothing was changed.
  try {
    await repairStoredTimezones(pool, logger);
  } catch (err) {
    logger.error(
      { err },
      'Contact timezone repair could not read contacts at startup; no timezone was changed. It retries on the next boot',
    );
  }

  try {
    principalContact = await contactService.findContactBySystemRole('principal');
    if (principalContact) {
      // Self-heal capability metadata (role/system_role/tier/kind) in case an older writer
      // left the row at migration-055 defaults. Idempotent — a no-op when already canonical.
      // Preserved from the deleted ceo-bootstrap path. Fatal on failure (repairPrincipalMetadata
      // rethrows): a mis-tiered principal means trust gates like the PII-redaction bypass may
      // silently not apply, which is worse than refusing to boot.
      await repairPrincipalMetadata(principalContact.id, pool, logger);

      await refreshPrincipalIdentities();

      logger.info(
        { contactId: principalContact.id, kgNodeId: principalContact.kgNodeId, hasEmail: !!principalEmail.current },
        'Principal identity resolved',
      );
    } else {
      logger.info('No principal contact found — startup will enter setup-required mode (complete onboarding at /setup).');
    }
  } catch (err) {
    // This catch spans findContactBySystemRole, getContactWithIdentities, AND
    // repairPrincipalMetadata — any of which throwing is fatal (a mis-resolved or
    // mis-tiered principal is worse than booting with trust gates that may not apply).
    // Don't assert a single root cause; the env-var bootstrap this replaces was
    // non-fatal, so this is a deliberate fail-closed change.
    logger.fatal(
      { err },
      "Failed to resolve or repair the principal contact at startup — inspect the principal row " +
        "(contacts WHERE system_role = 'principal') and verify migration 035 (add_system_role) is applied",
    );
    process.exit(1);
  }

  // Wire hot-reload so post-boot identity mutations update the shared cache (#1514).
  principalIdentityHotReload.contactId = principalContact?.id ?? null;
  principalIdentityHotReload.refresh = refreshPrincipalIdentities;

  // Email channel — optional. Accounts are managed via the console (email_accounts table,
  // migration 064). Grants live in the vault under channel.email.<name>.nylas_grant_id.
  // One NylasClient is constructed per account (needed by OutboundGateway's client map).
  // EmailAdapters are constructed further below, after OutboundGateway is ready,
  // and started after the dispatcher is registered to avoid dropping inbound messages.
  const emailAccountsRepo = new EmailAccountsRepo(pool);
  const resolvedEmailAccounts = await resolveEmailAccounts(emailAccountsRepo, secretsService, logger);
  const nylasClientMap = new Map<string, NylasClient>();

  if (!config.nylasApiKey) {
    if (resolvedEmailAccounts.length > 0) {
      logger.warn('NYLAS_API_KEY not set — email channel disabled despite accounts being configured');
    } else {
      logger.warn('NYLAS_API_KEY not set — email channel disabled');
    }
  } else if (resolvedEmailAccounts.length === 0) {
    logger.warn('No email accounts resolved — email channel disabled. Add an account via the console (Settings → Channels → Email).');
  } else {
    for (const account of resolvedEmailAccounts) {
      nylasClientMap.set(account.name, new NylasClient(config.nylasApiKey, account.nylasGrantId, logger, undefined, nylasApiUri(config.nylasRegion)));
    }
    logger.info(
      { accounts: [...nylasClientMap.keys()] },
      `Email channel: ${nylasClientMap.size} account(s) configured`,
    );
  }

  // Keep a reference to the first client for backward-compat code paths that
  // still use a single-client assumption (e.g. the health service's email canary).
  const primaryNylasClient = nylasClientMap.values().next().value as NylasClient | undefined;

  // EmailAdapters are built later (post-gateway) and stored here.
  const emailAdapters: EmailAdapter[] = [];

  // Signal channel — optional, requires SIGNAL_SOCKET_PATH and SIGNAL_PHONE_NUMBER.
  // SignalRpcClient is constructed here so it can be passed to OutboundGateway (the gateway
  // needs it for outbound Signal sends). SignalAdapter is started further below, after the
  // gateway is constructed and the dispatcher is registered.
  // Ordering matters: dispatcher must be registered before any adapter starts, so inbound
  // messages never arrive without a subscriber (same rule as EmailAdapter).
  let signalRpcClient: SignalRpcClient | undefined;
  let signalAdapter: SignalAdapter | undefined;
  if (config.signalSocketPath && config.signalPhoneNumber) {
    signalRpcClient = new SignalRpcClient({
      socketPath: config.signalSocketPath,
      accountNumber: config.signalPhoneNumber,
      logger,
    });
    // SignalAdapter is constructed further below, after OutboundGateway is available.
    // Note: phone number intentionally omitted from the log — it's PII and would land
    // in any log aggregation pipeline. The socket path is sufficient for diagnostics.
    logger.info({ socketPath: config.signalSocketPath }, 'Signal RPC client created');
  } else {
    // Point operators at the canonical config path first: the console writes
    // channel.signal.socket_path / channel.signal.phone_number to the vault (#1140).
    // SIGNAL_SOCKET_PATH / SIGNAL_PHONE_NUMBER env remain only as back-compat fallbacks.
    logger.warn('Signal socket path or phone number not configured — Signal channel disabled. Set them in the console (Settings → Channels → Signal), or via the SIGNAL_SOCKET_PATH / SIGNAL_PHONE_NUMBER env fallbacks.');
  }

  // Slack channel — optional, requires channel.slack.bot_token + channel.slack.app_token.
  // SlackClient is constructed here for OutboundGateway; SlackAdapter starts after dispatcher.
  let slackClient: SlackClient | undefined;
  let slackAdapter: SlackAdapter | undefined;
  if (config.slackBotToken && config.slackAppToken) {
    slackClient = new SlackClient({
      botToken: config.slackBotToken,
      appToken: config.slackAppToken,
      logger,
    });
    logger.info('Slack client created (Socket Mode)');
  } else {
    logger.warn('Slack bot token or app token not configured — Slack channel disabled. Set them in the console (Settings → Channels → Slack), or via SLACK_BOT_TOKEN / SLACK_APP_TOKEN env fallbacks.');
  }

  // SMS channel — optional, requires channel.sms.api_key + from_number + webhook_public_key.
  // SmsClient is constructed here for OutboundGateway; SmsAdapter starts after dispatcher.
  // Webhook bridge is always created so HttpAdapter can mount the Telnyx route; the
  // adapter installs the handler on start() when the channel is enabled.
  const smsWebhookBridge = new SmsWebhookBridge();
  const voiceSessionBridge = new VoiceSessionBridge();
  const voiceSessionStore = new VoiceSessionStore(pool);
  // Recover abandoned voice_sessions rows even when voice stays disabled this
  // boot (lost credentials / toggled off) so starting/active rows do not linger.
  {
    const abandoned = await voiceSessionStore.markAbandonedOnRestart();
    if (abandoned > 0) {
      logger.warn({ count: abandoned }, 'Marked abandoned voice sessions failed on startup');
    }
  }
  let smsClient: SmsClient | undefined;
  let smsAdapter: SmsAdapter | undefined;
  let voiceAdapter: VoiceAdapter | undefined;
  // Hoisted so the Signal voice-call bridge (#1672) can reuse the same
  // VoiceRuntime instance. NOTE: this is assigned only inside the voice-adapter
  // construction block below, which is gated on the LiveKit credentials — so
  // today enabling Signal voice calls also requires the LiveKit voice channel
  // to be configured, even though Signal calls carry audio over PulseAudio and
  // never open a LiveKit room. Constructing VoiceRuntime outside that gate
  // (LiveKit only for the console transport) is a possible follow-up.
  let voiceRuntimeRef: VoiceRuntime | undefined;
  // Assigned once the onboarding turn context exists (after the voice runtime is built).
  let onboardingTurnContextForVoice: OnboardingTurnContextSource | undefined;
  // Batch STT/TTS for text-channel voice notes (#1597). Needs Deepgram + Cartesia
  // (+ voice id) only — not LiveKit. Signal/Slack inbound (#1600) injects this
  // into the adapters; outbound voice notes (#1601) will too.
  let speechMediaService: SpeechMediaService | undefined;
  // Built once and shared by voice notes and the voice runtime (#2470).
  const ttsSide = config.voiceTtsProvider?.trim().toLowerCase() === 'local' ? 'local' : 'cartesia';
  const readSpokenVoiceNow = async (): Promise<string | undefined> => {
    const [saved, previous] = await Promise.all([
      secretsService.get('channel.voice.tts_voice'),
      secretsService.get('channel.voice.cartesia_voice_id'),
    ]);
    // The vault only. The boot config came from the same keys, so falling back
    // to it would bring back a voice that was deleted since.
    return voiceForProvider(ttsSide, { ttsVoice: saved, cartesiaVoiceId: previous });
  };
  // Per sentence only. The voice list reads the vault directly, and a save forgets this.
  const readSpokenVoice = rememberVoice(readSpokenVoiceNow);
  const speech = createSpeechProviders({
    sttProvider: config.voiceSttProvider,
    ttsProvider: config.voiceTtsProvider,
    deepgramApiKey: config.voiceDeepgramApiKey,
    cartesiaApiKey: config.voiceCartesiaApiKey,
    cartesiaVoiceId: voiceForProvider(ttsSide, {
      ttsVoice: config.voiceTtsVoice,
      cartesiaVoiceId: config.voiceCartesiaVoiceId,
    }),
    speechServiceUrl: config.speechServiceUrl,
    resolveVoice: readSpokenVoice,
  }, logger);
  if (config.smsApiKey && config.smsFromNumber && config.smsWebhookPublicKey) {
    smsClient = new SmsClient({
      apiKey: config.smsApiKey,
      fromNumber: config.smsFromNumber,
      webhookPublicKey: config.smsWebhookPublicKey,
      logger,
    });
    logger.info('SMS client created (Telnyx Messaging)');
  } else {
    logger.warn('SMS Telnyx credentials not fully configured — SMS channel disabled. Set them in the console (Settings → Channels → SMS); Telnyx credentials are vault-only (no env fallback).');
  }

  // Transcription and synthesis are separate: a missing TTS still leaves voice notes transcribed.
  if (speech.batchStt) {
    speechMediaService = new SpeechMediaService({
      stt: speech.batchStt,
      ...(speech.batchTts ? { tts: speech.batchTts } : {}),
      logger,
    });
    logger.info(
      { stt: speech.selection.stt, tts: speech.selection.tts, missing: speech.missing },
      speech.batchTts
        ? 'Speech media service ready (batch STT/TTS for voice notes)'
        : 'Speech media service ready for transcription; text-to-speech is not configured',
    );
  } else {
    logger.warn(
      { stt: speech.selection.stt, tts: speech.selection.tts, missing: speech.missing },
      'Speech providers incomplete — batch STT/TTS unavailable. '
      + 'Choose providers under Settings → Channels → Voice.',
    );
  }

  if (
    config.voiceLivekitUrl &&
    config.voiceLivekitApiKey &&
    config.voiceLivekitApiSecret &&
    speech.stt &&
    speech.tts
  ) {
    logger.info(
      { hasVoiceModelOverride: config.voiceModel !== undefined, stt: speech.selection.stt, tts: speech.selection.tts },
      'Voice credentials configured (LiveKit + STT/TTS)',
    );
  } else {
    logger.warn(
      { stt: speech.selection.stt, tts: speech.selection.tts, missing: speech.missing },
      'Voice credentials not fully configured — voice channel disabled. Set LiveKit and the selected speech providers in the console (Settings → Channels → Voice); credentials are vault-only (no env fallback).',
    );
  }

  // Calendar router (#2475, D7) — operates as the principal, not as Curia's mailbox.
  // RSVP is first-person: Nylas/Google records the response of the attendee whose
  // identity matches the authenticated grant. So every calendar call goes through one of the
  // principal's OWN mailbox grants — the mailbox the calendar belongs to — never Curia's
  // mailbox grant, which made Curia a third-party delegate and Google rejected RSVPs with
  // `omittedAttendeesSpecified` (#1217). The router reads the grant per call, so a replaced
  // grant or a new default applies without a restart.
  //
  // Fail closed: without a Nylas key or a principal contact at boot there is no router and the
  // calendar tools are held back (a calendar skill called anyway returns a clean "not configured"
  // result). With them, the tools are enrolled even before a mailbox is added, and each call
  // answers no_mailbox until one is (R95). We deliberately do NOT fall back to the email account
  // grant — that is the delegate-identity bug #1217 removed.
  // Every disabled path logs exactly once — none is silent.
  let calendarRouter: CalendarRouter | undefined;

  // Principal mailbox registry (#2475). The flat mailbox grant moves into it BEFORE the
  // resolver, calendar router and acquaintance mailbox are built, so they all read the registry;
  // the migration then deletes the retired flat keys once the registry serves the mailbox.
  // Non-fatal: a failed or deferred migration serves the flat grant as a fallback while the
  // registry is empty (setFallback is ignored once any row exists); a later retry clears it.
  const principalMailboxStore = new PrincipalMailboxStore(pool, logger);
  const mailboxPrincipalId = principalContact?.id;
  const principalMailboxes = new PrincipalMailboxes({
    store: principalMailboxStore,
    secrets: secretsService,
    apiKey: () => config.nylasApiKey,
    apiUri: () => nylasApiUri(config.nylasRegion),
    logger,
    principalEmailIdentities: mailboxPrincipalId
      ? async () => {
          const found = await contactService.getContactWithIdentities(mailboxPrincipalId);
          return (found?.identities ?? [])
            .filter((i) => i.channel === 'email' && i.verified && i.status === 'active')
            .map((i) => i.channelIdentifier);
        }
      : undefined,
  });
  // Curia's own account grants (F5/F6): never registered as, or added as, a principal mailbox.
  const curiaAccountGrantIds = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (const a of await emailAccountsRepo.list()) {
      const g = (await secretsService.get(emailAccountGrantSecretName(a.name)))?.trim();
      if (g) ids.push(g);
    }
    return ids;
  };
  // The same migration is retried on the health-canary tick while the fallback is active (#2475).
  const retryMailboxMigration = config.nylasApiKey
    ? (() => {
        const nylasApiKey = config.nylasApiKey;
        const principalId = principalContact?.id;
        return () => migrateFlatPrincipalMailbox({
          store: principalMailboxStore,
          secrets: secretsService,
          lookupGrant: (grantId) => new NylasClient(nylasApiKey, grantId, logger, undefined, nylasApiUri(config.nylasRegion)).getGrant(),
          isVerifiedPrincipalEmail: principalId
            ? async (address) => {
                const found = await contactService.getContactWithIdentities(principalId);
                return (found?.identities ?? []).some((i) =>
                  i.channel === 'email' && i.verified && i.status === 'active' &&
                  i.channelIdentifier.trim().toLowerCase() === address);
              }
            : undefined,
          curiaAccountAddresses: async () => (await emailAccountsRepo.list()).map(a => a.selfEmail),
          curiaAccountGrantIds,
          onDeferred: (reason) => principalMailboxes.setPendingMigrationReason(reason),
          logger,
        });
      })()
    : undefined;
  // The legacy send-level key is reconciled after every migration run (B1, S-I1): here at boot
  // (the config store exists later; flushed there) and in the health retry.
  let sendingKeyStore: SendingConfigStore | undefined;
  const sendingKeyRename = {
    setStore: (st: typeof sendingKeyStore) => { sendingKeyStore = st; },
    // Without an API key there is no migration to run, but the key is still reconciled at flush.
    run: renameSendingKeyAfterMigration({
      migrate: retryMailboxMigration ?? (async () => 'nothing' as const),
      mailboxes: () => principalMailboxes.list(),
      isFallbackActive: () => principalMailboxes.isFallbackActive(),
      store: () => sendingKeyStore,
      logger,
    }),
  };
  if (retryMailboxMigration) {
    try {
      const outcome = await sendingKeyRename.run();
      if (outcome === 'deferred') {
        await principalMailboxes.serveFlatFallback(FALLBACK_MAILBOX_ID);
      } else {
        principalMailboxes.setFallback(null);
      }
    } catch (err) {
      // Class and status only for a Nylas error, which can carry the grant id (R20); the
      // message of any other error (database, vault) is what the operator needs.
      logger.warn(
        err instanceof Error && !mayCarryGrantId(err) ? { ...grantSafeErrorFields(err), errMessage: err.message } : grantSafeErrorFields(err),
        'Principal mailbox migration failed; serving the flat grant until it succeeds',
      );
      principalMailboxes.setPendingMigrationReason(migrationFailureReason(err));
      try {
        await principalMailboxes.serveFlatFallback(FALLBACK_MAILBOX_ID);
      } catch (readErr) {
        logger.error({ err: readErr }, 'Could not read the flat grant for the mailbox fallback');
      }
    }
  } else {
    // No Nylas key, so no migration runs; the retired flat keys still go once the registry
    // serves the mailbox (never throws, logs its own failure).
    await retireFlatMailboxKeys({ store: principalMailboxStore, secrets: secretsService, logger });
  }

  // R63: a live row under the reserved fallback id predates the reservation; say so once at boot.
  try {
    warnIfFallbackIdIsLive((await principalMailboxStore.listLive()).map((m) => m.id), logger);
  } catch (err) {
    logger.warn({ err }, 'Could not check the principal mailbox registry for the reserved fallback id');
  }

  // Console management of the registry (#2475). Needs the principal contact (identity writes);
  // without one the process is in setup-required mode and the routes are not mounted.
  // Without a Nylas API key the routes still list and remove, but add and test answer 503.
  const principalMailboxApiKey = config.nylasApiKey;
  // Live Nylas key and region (vault, then env), shared with sign-in readiness (#2361). The admin's
  // grant lookup reads through them so a key saved after boot works for hosted sign-in (R7).
  const nylasSignInReaders = createNylasSignInReaders({ secrets: secretsService, env: process.env, logger });
  // The key and region the mailboxes are served with. A live key or region that differs reads
  // restart_required (R11): sign-in readiness, the callback, and the admin's add and reconnect
  // (through liveGrantLookup, before anything is written) all wait for one restart.
  const nylasBoot = { apiKey: config.nylasApiKey, region: config.nylasRegion };
  const liveGrantLookup = createLiveGrantLookup({
    ...nylasSignInReaders,
    boot: nylasBoot,
    lookup: (apiKey, apiUri, grantId) => new NylasClient(apiKey, grantId, logger, undefined, apiUri).getGrant(),
  });
  const mailboxCalendarHooks = principalContact && principalMailboxApiKey
    ? createMailboxCalendarHooks({
        contacts: contactService,
        principalContactId: principalContact.id,
        calendarClient: (mailboxId) => principalMailboxes.calendarClient(mailboxId),
        logger,
      })
    : undefined;
  // The calendar side of a mailbox that came in other than through the console (#2475). Runs at
  // boot after the flat migration, and again after a deferred migration succeeds at runtime
  // (BR-m6). Never throws: each step logs its own failure and retries on the next run.
  //  1. Calendars registered before they belonged to a mailbox are the default mailbox's (R3).
  //     While the deferred-migration fallback is served there is no registry row to reference
  //     (the column is a foreign key), so the backfill waits for the migration; the router sends
  //     unassigned calendars through the sole live mailbox meanwhile.
  //  2. Every live mailbox has a registered home calendar (R103), the migrated one included, so
  //     the principal's agenda never silently leaves an account out.
  const calendarCatchUp = async (): Promise<void> => {
    let fallbackActive = true;
    try {
      fallbackActive = await principalMailboxes.isFallbackActive();
      const backfillTo = fallbackActive ? null : ((await principalMailboxes.defaultMailbox())?.id ?? null);
      await backfillCalendarMailboxes(pool, backfillTo, logger);
    } catch (err) {
      // Deliberately non-fatal: unassigned calendars still route through the sole live mailbox,
      // and the idempotent backfill retries on the next run.
      logger.error({ err }, 'Calendar mailbox backfill failed; calendars stay unassigned until the next boot');
    }
    if (!mailboxCalendarHooks || !principalContact || fallbackActive) return;
    const principalId = principalContact.id;
    await registerMissingHomeCalendars({
      liveMailboxes: () => principalMailboxStore.listLive(),
      hasHome: async (mailboxId) => (await contactService.getPrimaryCalendar(principalId, mailboxId)) !== null,
      registerHome: (mailboxId, label) => mailboxCalendarHooks.registerHome(mailboxId, label),
      logger,
    });
  };
  // Bounded at boot: the catch-up reads each mailbox's calendars from Nylas, whose requests can
  // each wait out a long default timeout during an outage. Boot waits at most this long, then
  // goes on while the catch-up finishes in the background (it is idempotent and never throws;
  // what it leaves undone is retried at the next boot or deferred-migration retry).
  const CALENDAR_CATCHUP_BOOT_BUDGET_MS = 15_000;
  const catchUp = calendarCatchUp().catch((err: unknown) => {
    logger.error({ ...grantSafeErrorFields(err) }, 'Calendar catch-up failed; retried at the next boot');
  });
  let catchUpTimer: NodeJS.Timeout | undefined;
  const budget = new Promise<'timeout'>((resolve) => {
    catchUpTimer = setTimeout(() => resolve('timeout'), CALENDAR_CATCHUP_BOOT_BUDGET_MS);
    catchUpTimer.unref();
  });
  if ((await Promise.race([catchUp.then(() => 'done' as const), budget])) === 'timeout') {
    logger.warn({ budgetMs: CALENDAR_CATCHUP_BOOT_BUDGET_MS }, 'Calendar catch-up is still running; startup continues and it finishes in the background');
  }
  clearTimeout(catchUpTimer);

  const principalMailboxAdmin = principalContact
    ? new PrincipalMailboxAdmin({
        store: principalMailboxStore,
        secrets: secretsService,
        contacts: contactService,
        principalContactId: principalContact.id,
        curiaAccountAddresses: async () => (await emailAccountsRepo.list()).map(a => a.selfEmail),
        // F6: a principal mailbox may never reuse one of Curia's own account grants.
        curiaAccountGrantIds,
        // Read live (R7): the sign-in callback adds through this admin with a key saved after boot.
        lookupGrant: liveGrantLookup,
        isFallbackActive: () => principalMailboxes.isFallbackActive(),
        // Scoped inbox rules on removal (task 27). The working-docs repo is built further down;
        // the adapter reads it only when a removal runs, after boot.
        rulesDoc: createRulesDoc({
          read: (path) => workingDocsRepo.read(path),
          update: (path, params) => workingDocsRepo.update(path, params),
          create: (params) => workingDocsRepo.create(params),
          append: (path, params) => workingDocsRepo.append(path, params),
        }, logger),
        forgetLegacySendLevel: async () => { if (sendingKeyStore) await dropLegacyDefaultKey(sendingKeyStore, logger); else logger.warn('Mailbox removal: the sending-level store is not ready yet, so the legacy default send-level key was not checked'); },
        // Home calendar on add, calendars in the removal preview, disconnected on removal (#2475, D7).
        calendars: mailboxCalendarHooks,
        onRemoved: mailboxCalendarHooks ? [mailboxCalendarHooks.onRemoved] : [],
        logger,
      })
    : undefined;

  // The same condition the test-mode stack uses (calendarRouterEnabled), so they agree.
  const routerPrincipal = calendarRouterEnabled({ hasNylasApiKey: Boolean(config.nylasApiKey), hasPrincipalContact: Boolean(principalContact) })
    ? principalContact
    : null;
  if (!routerPrincipal) {
    if (!config.nylasApiKey) {
      // Calendar shares the Nylas API key with email; its absence is already reported as a
      // warning by the email-channel bootstrap above. Logged at debug here to keep this path
      // non-silent without duplicating that warning for the common "no Nylas at all" case.
      logger.debug('Calendar disabled — no Nylas API key configured');
    } else {
      // Setup-required mode: no principal to own the home calendars yet.
      logger.warn('Calendar disabled — no principal contact yet; finish setup, then restart, to enable calendar');
    }
  } else {
    calendarRouter = new CalendarRouter({
      mailboxes: principalMailboxes.forCalendarRouter(),
      contacts: contactService,
      principalContactId: routerPrincipal.id,
      logger,
    });
    // The router reads the registry and each mailbox's grant per call, so the calendar tools
    // are enrolled whenever it exists: a mailbox added later works without a restart, and
    // until then each tool answers that no principal mailbox is connected (no_mailbox).
    logger.info("Calendar router initialized (each calendar goes through the principal's mailbox it belongs to)");
    // Diagnostics only. A DB or decrypt failure THROWS; log it at `error` with the real cause —
    // a wrong SECRET_ENCRYPTION_KEY breaks every secret, and must not read as "no mailbox".
    try {
      const defaultMailbox = await principalMailboxes.defaultMailbox();
      if (!defaultMailbox) {
        logger.warn(
          "No principal mailbox is connected yet, so calendar tools have no calendar to use. Add one in the console under Settings → Behaviour → Email & Calendar (no restart needed); RSVP/holds/events run as the principal.",
        );
      } else {
        await principalMailboxes.credentials(defaultMailbox.id);
      }
    } catch (err) {
      logger.error(
        { err },
        'Failed to read the default principal mailbox grant; calendar calls through it fail until it is fixed. Check the database and SECRET_ENCRYPTION_KEY (a wrong key breaks all secrets, not just calendar).',
      );
    }
  }

  // Browser service — warm Chromium for the web-browser skill. With BROWSER_CDP_URL it
  // attaches to the browser container and never fails start() (it reconnects in the
  // background). Without it, Chrome launches in-process; if that fails (no browser or
  // Xvfb installed), Curia boots normally and web-browser calls return an error.
  let browserService: BrowserService | undefined;
  try {
    const browserConfig = yamlConfig.browser;
    browserService = new BrowserService({
      logger,
      sessionTtlMs: browserConfig?.sessionTtlMs ?? 1_800_000, // 30 min — see BrowserServiceOptions
      sweepIntervalMs: browserConfig?.sweepIntervalMs ?? 120_000,
      profileDir: browserConfig?.profileDir,
      channel: browserConfig?.channel,
      // Optional egress proxy (e.g. a residential home-network exit) so the browser doesn't
      // present a datacenter IP to anti-bot systems. Empty in core; set per-deployment.
      proxy: browserConfig?.proxy,
      locale: browserConfig?.locale,
      languages: browserConfig?.languages,
      settleCapMs: browserConfig?.settleCapMs,
      maxSessions: browserConfig?.maxSessions,
      // Align the browser timezone with the principal's configured timezone.
      timezone: config.timezone,
      cdpEndpoint: config.browserCdpUrl,
    });
    await browserService.start();
    logger.info('Browser service started');
  } catch (err) {
    logger.warn({ err }, 'Browser service failed to start — web-browser skill will be unavailable');
    // Clean up any partially started resources (e.g., Xvfb spawned before Chromium launch failed).
    // Without this, xvfbProcess stays alive for the duration of the app even though the
    // browser service never came up. stop() is safe to call after a failed start().
    if (browserService) {
      await browserService.stop().catch((stopErr: unknown) => {
        logger.error({ err: stopErr }, 'Error cleaning up partially started browser service');
      });
    }
    browserService = undefined;
  }

  // Tool registry — loads all tools from the skills/ directory (flat + nested).
  // Tools are the invocation atoms; agents invoke them via the LLM tool-use API
  // through the execution layer. Skill bundles are a separate SkillRegistry.
  const toolRegistry = new ToolRegistry(config.timezone);
  const skillRegistry = new SkillRegistry();
  const skillsDir = path.resolve(import.meta.dirname, '../skills');
  const agentsDir = path.resolve(import.meta.dirname, '../agents');

  // --- Registry: discover everything on disk (lenient), reconcile the core set,
  // then load+register ONLY enabled tools/skills/agents. (Spec: skill/agent registry, #541.)
  let toolDiscovery: ToolDiscovery[];
  let skillBundleDiscovery: ReturnType<typeof discoverSkillManifests>;
  let agentDiscovery: AgentDiscovery[];
  try {
    toolDiscovery = discoverToolManifests(skillsDir, logger);
    skillBundleDiscovery = discoverSkillManifests(skillsDir, logger);
    agentDiscovery = discoverAgentManifests(agentsDir);
  } catch (err) {
    logger.fatal({ err }, 'Failed to discover tools/skills/agents on disk');
    process.exit(1);
  }

  const toolRegistryRepo = new RegistryRepo(pool, 'tool_registry');
  const agentRegistryRepo = new RegistryRepo(pool, 'agent_registry');
  const skillRegistryRepo = new RegistryRepo(pool, 'skill_registry');

  // Load the trusted fresh-install core set. The file MUST exist and be valid —
  // a missing file would silently leave nothing enrolled on a fresh DB, so treat
  // absence as a fatal misconfiguration rather than defaulting to empty.
  let registryDefaults: RegistryDefaults;
  try {
    registryDefaults = loadRegistryDefaults(path.resolve(import.meta.dirname, '../config/registry-defaults.yaml'));
  } catch (err) {
    logger.fatal({ err }, 'Failed to read config/registry-defaults.yaml');
    process.exit(1);
  }

  // An install set up before the operator was a contact holds { name, email }: link it once,
  // before the registries reconcile, so diagnostics (enabled by the link) loads on this boot.
  // Non-fatal: until it succeeds, notices still reach the stored address and nobody is treated
  // as the operator. It retries on the next boot.
  try {
    await linkLegacyOperatorAtBoot({
      pool,
      operators: createOperatorContactPort({
        contacts: contactService,
        enable: bootEnableOperatorEntry({
          bundleMembers: bundleMembersFromDiscovery(skillBundleDiscovery),
          enableBundle: (name, members) => new BundleCascadeRepo(pool, logger).enableBundle(name, members, OPERATOR_LINK_ACTOR),
          enableAgent: async (name) => (await agentRegistryRepo.installAndEnable(name, OPERATOR_LINK_ACTOR)) ?? agentRegistryRepo.enable(name, OPERATOR_LINK_ACTOR),
        }),
        logger,
      }),
      lookup: operatorWrites,
      logger,
    });
  } catch (err) {
    logger.error({ err }, 'operator: linking the operator to a contact failed at boot; it retries on the next boot');
  }
  await refreshOperatorIdentities();
  subscribeOperatorMerge(bus, { pool, lookup: operatorWrites, logger });

  // A Tavily key saved under the old checklist name reaches web-search on this boot (#2409).
  // Non-fatal: a vault hiccup leaves the old key unused (#2445), not Curia down.
  try {
    await migrateLegacyTavilyKey(secretsService, logger);
  } catch (err) {
    logger.warn({ err }, 'Tavily key migration failed; check vault connectivity. A key saved under the old name is unused until this succeeds or tavily_api_key is set');
  }

  try {
    await reconcileRegistries({
      toolRepo: toolRegistryRepo,
      agentRepo: agentRegistryRepo,
      skillRepo: skillRegistryRepo,
      toolManifests: toolManifestsFromDiscovery(toolDiscovery),
      agentDiscoveryNames: new Set(agentDiscovery.map(d => d.name)),
      skillDiscoveryNames: new Set(skillBundleDiscovery.map(d => d.name)),
      // Enabled bundles enroll their member tools, subject to each tool's own gates (#1974).
      bundleMembers: bundleMembersFromDiscovery(skillBundleDiscovery),
      secrets: secretsService,
      // Calendar tools are held back until the calendar client exists (Nylas key + the
      // principal grant, resolved above), so they don't sit in contacts/meeting-debrief
      // tool lists failing closed. Gated on the BUILT client rather than vault key names
      // because the key resolves from three sources (channel key, env, legacy key).
      // entityMemory is deliberately not listed: the memory-* and setup-* tools are enabled
      // without an embedding source and fail closed when entity memory is off.
      unavailableCapabilities: new Set(calendarRouter ? [] : ['calendarRouter']),
      defaults: registryDefaults,
      logger,
    });
  } catch (err) {
    logger.fatal({ err }, 'Registry reconciliation failed');
    process.exit(1);
  }

  // Ghost warnings: a registry row whose files are gone never loads.
  // One listRows() call per table; used for both ghost scan and enabled-name set.
  let toolRows: RegistryRow[];
  try {
    toolRows = await toolRegistryRepo.listRows();
  } catch (err) {
    logger.fatal({ err }, 'Failed to read tool_registry rows after reconciliation');
    process.exit(1);
  }
  const toolDiscNames = new Set(toolDiscovery.map(d => d.name));
  for (const row of toolRows) {
    if (!toolDiscNames.has(row.name)) {
      logger.warn({ tool: row.name }, 'registry: enabled/installed tool has no files on disk (ghost); not loaded');
    }
  }
  const enabledToolNames = new Set(toolRows.filter(r => r.enabled).map(r => r.name));
  try {
    const toolCount = await loadToolsFromDirectory(toolDiscovery, toolRegistry, logger, enabledToolNames);
    logger.info({ toolCount }, 'Tools loaded');
  } catch (err) {
    // Fail hard on tool loading errors — a broken tool.json or handler should
    // not silently degrade the system to no-tools mode. Consistent with how we
    // handle missing DATABASE_URL and ANTHROPIC_API_KEY.
    logger.fatal({ err }, 'Failed to load tools');
    process.exit(1);
  }

  // Skill (bundle) lifecycle — load enabled SKILL.md bundles, then wrap orphan
  // tools as synthetic singleton skills so pinned_skills always resolves via SkillRegistry.
  let skillBundleRows: RegistryRow[];
  try {
    skillBundleRows = await skillRegistryRepo.listRows();
  } catch (err) {
    logger.fatal({ err }, 'Failed to read skill_registry rows after reconciliation');
    process.exit(1);
  }
  const skillBundleDiscNames = new Set(skillBundleDiscovery.map(d => d.name));
  for (const row of skillBundleRows) {
    if (!skillBundleDiscNames.has(row.name)) {
      logger.warn({ skill: row.name }, 'registry: enabled/installed skill bundle has no SKILL.md on disk (ghost); not loaded');
    }
  }
  const enabledSkillBundleNames = new Set(skillBundleRows.filter(r => r.enabled).map(r => r.name));
  try {
    const skillCount = loadSkillsFromDiscovery(
      skillBundleDiscovery,
      skillRegistry,
      logger,
      enabledSkillBundleNames,
    );
    logger.info({ skillCount }, 'Skill bundles loaded');
  } catch (err) {
    logger.fatal({ err }, 'Failed to load skill bundles');
    process.exit(1);
  }

  // ── MCP server registry ────────────────────────────────────────────────────
  // Auto-installs all declared servers; auto-enables those whose required secrets resolve.
  // Drives the /api/registry/mcp/* routes and gates which servers loadMcpServers spawns.
  // Must run before loadMcpServers so the enabled set is ready to filter which servers start.
  const mcpRegistryRepo = new McpRegistryRepo(pool);
  const mcpConfig = loadSkillsConfig(configDir);
  // skillDeclaredKeys is populated after registryService is built (below). Using a mutable
  // binding + closure lets McpRegistryService call the getter at uninstall time (not at
  // startup), so the value is always current even though registryService is constructed later.
  let skillDeclaredKeys: string[] = [];
  const mcpRegistryService = new McpRegistryService(
    mcpRegistryRepo,
    mcpConfig.servers ?? [],
    secretsService,
    () => skillDeclaredKeys,
    logger,
  );

  let enabledMcpServers = new Set<string>();
  try {
    await reconcileMcpRegistry({ service: mcpRegistryService, servers: mcpConfig.servers ?? [], logger });
    enabledMcpServers = await mcpRegistryService.enabledServerNames();
  } catch (err) {
    logger.fatal({ err }, 'MCP server registry reconciliation failed');
    process.exit(1);
  }
  // ───────────────────────────────────────────────────────────────────────────

  // MCP server connections — connects to each server in config/skills.yaml,
  // discovers tools via tools/list, and registers them in the tool registry
  // alongside local tools. Agents don't know or care which kind they're using.
  //
  // Connection failures are warn-not-crash: a missing MCP server shouldn't
  // take down the system. The failed server's tools are simply not available
  // until the next restart.
  let mcpSessions: McpSession[] = [];
  let mcpProjectedTools = new Map<string, string[]>();
  let mcpServerStatuses = new Map<string, McpServerLoadStatus>();
  let mcpFixedInputs = new Map<string, Record<string, string>>();
  try {
    const mcpLoad = await loadMcpServers(
      configDir, toolRegistry, logger, secretsService, enabledMcpServers, principalIdentities,
    );
    mcpSessions = mcpLoad.sessions;
    mcpProjectedTools = mcpLoad.projectedTools;
    mcpServerStatuses = mcpLoad.serverStatuses;
    mcpFixedInputs = mcpLoad.fixedInputs;
  } catch (err) {
    // Malformed skills.yaml or unexpected loader error — degrade gracefully rather
    // than crashing. The startup validator catches schema violations, but a YAML
    // parse error after the validator runs would otherwise crash here.
    // Per-server errors (connection failures, missing fixed_inputs env vars) are
    // handled inside loadMcpServers and skip the affected server only.
    logger.error({ err }, 'MCP bootstrap failed; continuing without MCP tools');
  }
  if (mcpSessions.length > 0) {
    logger.info({ mcpServers: mcpSessions.map(s => s.serverId) }, 'MCP servers connected');
  }
  const mcpUnhealthy = [...mcpServerStatuses.entries()].filter(([, s]) => s.status !== 'ok');
  if (mcpUnhealthy.length > 0) {
    logger.error(
      {
        servers: mcpUnhealthy.map(([name, s]) => ({
          name,
          status: s.status,
          reason: s.status === 'unavailable' ? s.reason : undefined,
        })),
      },
      'One or more enabled MCP servers failed to load tools — /api/health will report degraded',
    );
  }

  // ADR-032: each connected MCP server projects a skill into SkillRegistry so
  // agents can pin `google-workspace` (etc.) instead of listing every MCP tool.
  // Must run before synthetic singletons so projected members are not re-wrapped.
  const mcpDescriptions = new Map(
    (mcpConfig.servers ?? [])
      .filter((s): s is typeof s & { description: string } => typeof s.description === 'string' && s.description.trim() !== '')
      .map((s) => [s.name, s.description.trim()]),
  );
  const mcpSkillCount = registerMcpProjectedSkills(
    mcpProjectedTools,
    skillRegistry,
    logger,
    skillsDir,
    mcpDescriptions,
  );
  if (mcpSkillCount > 0) {
    logger.info({ mcpSkillCount }, 'MCP servers projected as skills');
  }

  // Wrap any tool (native orphan or MCP) that no real skill owns as a synthetic
  // singleton skill so pinned_skills always resolves through SkillRegistry.
  const syntheticCount = registerSyntheticSingletonSkills(toolRegistry, skillRegistry, logger);
  logger.info({ syntheticCount }, 'Synthetic singleton skills registered');

  // Agent registry — tracks all running agents for delegation and listing.
  const agentRegistry = new AgentRegistry();

  // Agents: ghost warnings, then keep only ENABLED, healthy agent configs.
  // agentsDir + agentDiscovery are already populated above (in the registry block).
  let agentRows: RegistryRow[];
  try {
    agentRows = await agentRegistryRepo.listRows();
  } catch (err) {
    logger.fatal({ err }, 'Failed to read agent_registry rows after reconciliation');
    process.exit(1);
  }
  const agentDiscNames = new Set(agentDiscovery.map(d => d.name));
  for (const row of agentRows) {
    if (!agentDiscNames.has(row.name)) {
      logger.warn({ agent: row.name }, 'registry: enabled/installed agent has no files on disk (ghost); not loaded');
    }
  }
  const enabledAgentNames = new Set(agentRows.filter(r => r.enabled).map(r => r.name));
  let agentConfigs: AgentYamlConfig[];
  try {
    agentConfigs = [];
    for (const disc of agentDiscovery) {
      if (!enabledAgentNames.has(disc.name)) continue;
      if (!disc.config) {
        throw new Error(`Enabled agent '${disc.name}' has an invalid config: ${disc.error ?? 'unknown error'}`);
      }
      agentConfigs.push(disc.config);
    }
    logger.info({ agents: agentConfigs.map(c => c.name) }, 'Agent configs loaded');
  } catch (err) {
    logger.fatal({ err }, 'Failed to load agent configs');
    process.exit(1);
  }

  // Outbound content filter — extracts distinctive marker phrases from the
  // coordinator's persona config and uses them to detect prompt leakage in
  // outbound emails. Markers are derived dynamically so they stay in sync
  // as the persona evolves.
  //
  // @TODO: The current marker extraction only covers persona fields (display_name,
  // title, tone). It does NOT extract markers from the full system prompt text,
  // which contains many more distinctive instruction phrases. Extracting arbitrary
  // sentences would risk false positives, so this gap is intentionally left for
  // the Stage 2 LLM-as-judge to cover. When Stage 2 is implemented, revisit
  // whether additional deterministic markers should be extracted from the prompt.
  // Look up by name (not role) — agent YAML files use `name: coordinator` as the
  // canonical identifier. Role is an optional field and may not match "coordinator"
  // if the config uses a different role value (e.g., "chief-of-staff").
  const coordinatorConfig = agentConfigs.find(c => c.name === 'coordinator');

  // Extract agent persona from the identity service — the single source of truth
  // for the agent's identity. Used by skills (via ToolContext.agentPersona) so
  // templates and outbound-facing code never hardcode the agent's name or title.
  const officeIdentity = officeIdentityService.get();
  const agentPersona: AgentPersona = {
    displayName: officeIdentity.assistant.name,
    title: officeIdentity.assistant.title,
    emailSignature: officeIdentity.assistant.emailSignature || undefined,
  };
  logger.info({ displayName: agentPersona.displayName, title: agentPersona.title }, 'Agent persona loaded from office identity service');

  // Keep agentPersona in sync with hot-reloaded identity changes.
  // ExecutionLayer holds a reference to the agentPersona object (not a snapshot),
  // so mutating its properties in-place propagates to all future skill invocations —
  // skills always see the current name/title/signature without any restart.
  bus.subscribe('config.change', 'system', (event) => {
    const configEvent = event as ConfigChangeEvent;
    if (configEvent.payload.config_type === 'office_identity') {
      const updated = officeIdentityService.get();
      agentPersona.displayName = updated.assistant.name;
      agentPersona.title = updated.assistant.title;
      agentPersona.emailSignature = updated.assistant.emailSignature || undefined;
      logger.info({ displayName: agentPersona.displayName }, 'Agent persona updated from identity hot-reload');
    }
  });

  // The EscalationJudge answers band gating's brief (#2159) for band Gate C in the execution
  // layer and for the gateway's send review. A failed review never reads as a pass.
  let escalationJudge: EscalationJudge | undefined;
  try {
    escalationJudge = buildEscalationJudge({
      yaml: yamlConfig.escalation?.judge,
      modelRegistry,
      providerRegistry,
      bus,
      logger,
    });
  } catch (err) {
    if (!(err instanceof EscalationJudgeConfigError)) throw err;
    logger.fatal(err.detail, err.message);
    process.exit(1);
  }

  // Logged at boot so the live policy is visible; band with no working judge is logged at error.
  checkBandGatingReady(escalationJudge, logger, yamlConfig.autonomy?.gating);

  let outboundFilter: OutboundContentFilter | undefined;
  if (coordinatorConfig) {
    // Extract exfiltration markers from BOTH the office identity (name, constraints,
    // preferences — injected into the prompt at runtime) AND the coordinator's raw
    // system prompt template (the provenance/never-name-internals/transfer-ownership
    // instructions — the highest-value exfiltration target). Deriving from the live
    // prompt means the markers track any operator customization instead of drifting
    // from a hardcoded guess.
    // Trigger guidance moved out of the prompt into injected blocks and tool results is
    // scanned too (#1959), so a rule does not lose coverage by moving to its trigger.
    // Every SKILL.md body + text reference an agent can list or activate (#2764).
    const skillTexts: string[] = [];
    for (const skill of skillRegistry.list()) {
      if (skill.synthetic) continue;
      const body = skill.manifest.instructions?.trim();
      if (body) skillTexts.push(body);
      const refs = skill.manifest.references ?? [];
      const assets = skill.manifest.assets ?? [];
      if (skill.dir && refs.length > 0) {
        for (const ref of refs) {
          const loaded = readSkillResource(skill.dir, ref, { references: refs, assets });
          if (loaded.ok && loaded.content.trim()) skillTexts.push(loaded.content);
        }
      }
    }
    const systemPromptMarkers = [
      ...extractPromptExfiltrationMarkers(
        officeIdentity,
        coordinatorConfig.system_prompt,
        TRIGGER_GUIDANCE_MARKER_SOURCES,
      ),
      ...extractSkillBodyMarkers(skillTexts),
    ];
    // Canary: with markers now derived from the identity AND the coordinator prompt,
    // an empty list means extraction produced nothing — either the identity has no
    // name/constraints and the prompt is empty, or extraction broke. Either way the
    // system-prompt-fragment rule is silently disabled, so warn loudly. (The static
    // fallback markers that previously kept this array non-empty — masking this exact
    // condition — were removed because they matched no real prompt text.)
    if (systemPromptMarkers.length === 0) {
      logger.warn('No system prompt markers extracted — system-prompt-fragment rule will not detect prompt leakage. Check that the office identity has a name configured and the coordinator system prompt is non-empty.');
    }
    // Stage 2 LLM judge (issue #547). Constructed only when enabled. Routes through a
    // model→provider router so any registered model works. The judge model is validated
    // against the registry here so a typo fails fast at startup.
    let outboundJudge: OutboundLlmJudge | undefined;
    // Defaults and the timeout floor live in resolveOutboundJudgeConfig, shared with test mode.
    let judgeSettings: OutboundJudgeSettings;
    try {
      judgeSettings = resolveOutboundJudgeConfig(yamlConfig.filter, (detail, message) => logger.warn(detail, message));
    } catch (err) {
      if (!(err instanceof OutboundConfigError)) throw err;
      logger.fatal(err.detail, err.message);
      process.exit(1);
    }
    if (judgeSettings.enabled) {
      const judgeConfig: JudgeConfig = { ...judgeSettings, enabled: true };
      if (!modelRegistry.isKnownModel(judgeConfig.model)) {
        logger.fatal(
          { model: judgeConfig.model },
          'filter.llmJudge.model is not in the model registry — fix config (default.yaml or local.yaml)',
        );
        process.exit(1);
      }
      const judgeProviderName = modelRegistry.getProvider(judgeConfig.model);
      if (!judgeProviderName || !providerRegistry.has(judgeProviderName)) {
        logger.fatal(
          { model: judgeConfig.model, provider: judgeProviderName },
          'filter.llmJudge.model maps to a provider that is not registered — set the corresponding API key or change the model',
        );
        process.exit(1);
      }
      // Dedicated stateless router instance for the judge (avoids depending on the
      // infra LLM router which is constructed later in bootstrap).
      const judgeRouter = new LLMProviderRouter(modelRegistry, providerRegistry);
      outboundJudge = new OutboundLlmJudge(judgeRouter, judgeConfig, bus, logger, modelRegistry);
      logger.info({ model: judgeConfig.model, failMode: judgeConfig.failMode }, 'Outbound Stage 2 LLM judge enabled');
    } else {
      logger.info('Outbound Stage 2 LLM judge disabled via config (filter.llmJudge.enabled=false)');
    }

    outboundFilter = buildOutboundContentFilter({
      systemPromptMarkers,
      judge: outboundJudge,
      logger,
    });
  }
  // PII scrubbing for LLM-facing error strings — loads extra patterns from
  // config/default.yaml pii.extra_patterns and injects them into classify.ts.
  // An invalid extra pattern is treated as fatal: the operator's intent was to
  // protect a specific PII type and silently ignoring their config would mean
  // that data flows unredacted to the LLM without any warning.
  //
  // extraPatterns is also passed to PiiRedactor below for outbound redaction
  // (outbound redaction reuses the same custom patterns as the inbound scrubber).
  const piiPatternEntries = yamlConfig.pii?.extra_patterns ?? [];
  let extraPatterns: PiiPattern[] = [];
  if (piiPatternEntries.length > 0) {
    // Errors here are intentionally not caught — parseExtraPiiPatterns throws on
    // invalid regex or missing fields, which is treated as a startup-blocking misconfiguration.
    extraPatterns = parseExtraPiiPatterns(
      piiPatternEntries,
      path.join(configDir, 'default.yaml'),
    );
    setErrorPiiPatterns(extraPatterns);
  }
  const extraPiiPatternCount = extraPatterns.length;

  // Outbound PII redactor — sits between the agent response and the channel
  // adapter. Strips PII from outbound messages based on channel policy before
  // content validation or delivery. The principal bypass is handled structurally
  // via the principal contact UUID match (resolved above via
  // findContactBySystemRole('principal'), #1049), not a trust-level config field.
  // Config defaults: enabled=true, default='block'.
  //
  // Must be constructed BEFORE OutboundGateway, which receives it as a constructor arg.
  let piiRedactor: PiiRedactor;
  let outboundRedactionConfig: OutboundRedactionSettings;
  try {
    // Shared with test mode: defaults, and an unknown `default` warned and read as 'block'.
    outboundRedactionConfig = resolveOutboundRedactionConfig(yamlConfig.pii, (detail, message) => logger.warn(detail, message));
    piiRedactor = new PiiRedactor({
      config: outboundRedactionConfig,
      bus,
      logger,
      extraPatterns, // same patterns used by the inbound scrubber
    });
  } catch (err) {
    logger.fatal({ err }, 'Failed to initialize PiiRedactor — check pii.outbound_redaction config');
    process.exit(1);
  }
  logger.info(
    { enabled: outboundRedactionConfig.enabled },
    'Outbound PII redactor initialized',
  );

  // ActionLogRepo — used by OutboundGateway (autonomy gate logging, draft-linkage) and
  // later by ApprovalTriggerService and AutonomyScoringPass. Instantiated here so it
  // can be passed to the gateway at construction time.
  const actionLogRepo = new ActionLogRepo(pool, logger);
  const auditLogRepo = new AuditLogRepo(pool, logger);
  // Read-only ops/agent-state reads for the (opt-in) diagnostics agent — #1356.
  const diagnosticsRepo = new DiagnosticsRepo(pool, logger);

  // TaskRepo — used by task-create, task-list, task-update, task-complete skills.
  const workingDocsRepo = new WorkingDocsRepo(pool, logger);
  // Who Curia contacted for a task (#2312): tools write it, and a task's rows close when it ends.
  const taskOutreachRepo = new TaskOutreachRepo(pool);
  // The principal's own company is never an outreach org domain, on either side (#2312).
  const outreachNonOrgDomains = principalOrgDomainSet(yamlConfig.security?.principal_org_domains ?? []);
  // Outbound context bridge — delegation-aware context registry for
  // specialist-initiated outbound. Requires pool (Postgres).
  // Constructed before TaskRepo (an ended task releases its task-wake bindings, #2592),
  // VoiceRuntime (so voice turns can inject active entries — #1594) and Scheduler
  // (startup + daily cleanup).
  const outboundContextService = pool
    ? new OutboundContextService(pool, logger, {
        defaultExpiryHours: yamlConfig.contextBridge?.defaultExpiryHours,
        explicitExpiryHours: yamlConfig.contextBridge?.explicitExpiryHours,
        channelDefaultExpiryHours: yamlConfig.contextBridge?.channelDefaultExpiryHours,
      })
    : undefined;
  const taskRepo = new TaskRepo(pool, bus, logger, config.timezone, workingDocsRepo, taskOutreachRepo, outboundContextService);
  // #2322: parked agendas and the post-call pipeline share this store. An agenda whose owner
  // task has ended is not pending (#2918), so it never preloads onto a later, unrelated call.
  const agendaStore = new AgendaStore(workingDocsRepo, logger, { ownerTaskEnded: ownerTaskEndedVia(taskRepo) });
  // The principal's yes or no on a personal-data ask, per thread (#2312): approve/deny write
  // it, band review reads it. A yes on a strongly linked thread learns the requester onto the outreach row.
  const disclosureDecisionsRepo = new DisclosureDecisionsRepo(pool);
  const disclosureDecisions = new DisclosureDecisionRecorder({ repo: disclosureDecisionsRepo, taskOutreachRepo, logger });
  const taskOutreach = new TaskOutreachService(taskOutreachRepo, {
    principalIdentities,
    selfEmails: resolvedEmailAccounts.map(a => a.selfEmail),
    selfPhones: [config.signalPhoneNumber, config.smsFromNumber].filter((n): n is string => typeof n === 'string' && n !== ''),
    lookupTask: taskLookupFrom(taskRepo),
    nonOrgDomains: outreachNonOrgDomains,
    log: logger,
  });

  // principalContact + principalIdentities were resolved once near the top of bootstrap
  // (see the "Principal contact resolution" block above, #1049). They are reused here for
  // the outbound gateway recipient check and the readiness gate — no redundant DB query.
  //
  // Note: a missing principal does NOT degrade — the readiness check below
  // converts it into a fatal startup error with a searchable `check: principal-contact`
  // log line and aborts boot. No separate warn here; that would duplicate the
  // readiness error and misleadingly imply degraded operation. The empty-string
  // fallback for ${principal_contact_id} in src/agents/loader.ts is therefore
  // pure defense-in-depth — unreachable while the readiness gate stands.

  // --- Startup readiness checks ---
  // All checks must pass before the system accepts inbound messages.
  // See docs/specs/09-contacts-and-identity.md § Principal Contact Resolution
  const readinessChecks = [
    {
      name: 'principal-contact',
      // Reuse the principalContact already loaded above — no redundant DB query.
      check: async () => principalContact
        ? { ready: true as const }
        : { ready: false as const, reason: 'No contact with system_role=principal exists. Run setup to configure the principal user.' },
    },
  ];
  const readinessReport = await runReadinessChecks(readinessChecks);

  // setup-required mode: if every readiness failure is a recoverable-by-setup
  // one (today only `principal-contact`), keep the process running with just the
  // dispatcher + HTTP adapter so the operator can complete the onboarding wizard
  // via the web UI (issue #771 / #766). The wizard's POST /api/setup/principal
  // creates the principal contact; the next restart picks it up and brings
  // email/Signal up. Any failure NOT in the allow-list remains fatal.
  //
  // Encode this as `.every(...)` over an explicit allow-list — not as a
  // failures.length===1 check — so the moment a second readiness check is
  // added, partial setup-required mode doesn't silently disappear if both
  // checks fail. Any new check needs to be deliberately added to the allow-list
  // before it counts as recoverable-by-in-app-flow.
  const RECOVERABLE_BY_SETUP: ReadonlySet<string> = new Set(['principal-contact']);
  const setupRequiredAtBoot =
    !readinessReport.ready &&
    readinessReport.failures.length > 0 &&
    readinessReport.failures.every((f) => RECOVERABLE_BY_SETUP.has(f.name));

  if (!readinessReport.ready && !setupRequiredAtBoot) {
    for (const failure of readinessReport.failures) {
      logger.error({ check: failure.name, reason: failure.reason }, 'Startup readiness check failed');
    }
    throw new Error(`Startup readiness failed: ${readinessReport.failures.map((f) => f.name).join(', ')}`);
  }
  if (setupRequiredAtBoot) {
    // Single banner log line — the operator's main signal that the system isn't fully live.
    // External adapters skipped below; HTTP stays up to serve the onboarding wizard.
    //
    // Log the setup path only, not a fully-qualified URL: the process binds to 0.0.0.0
    // on `httpPort`, and the operator-facing origin (localhost vs Docker host vs
    // production hostname) is environment-dependent and not knowable here.
    logger.warn(
      { setupPath: '/setup', httpPort: config.httpPort },
      'SETUP-REQUIRED mode: no principal contact found. External channels (email/Signal) are NOT running. Open the wizard at the /setup path on this host, complete onboarding, then restart this process to bring external channels online.',
    );
  } else {
    logger.info('All startup readiness checks passed');
  }

  // ── Channel registry ───────────────────────────────────────────────────────
  // Decide which channels start, from DB lifecycle state + resolvable credentials.
  // Reconcile runs before OutboundGateway so inbound and outbound share one gate.
  // Credentials resolve vault-first, then env, then config (multi-account email).
  const channelRegistryRepo = new ChannelRegistryRepo(pool);

  const channelCredentialStatusFn = async (descriptor: ChannelDescriptor) => {
    const status = await channelCredentialStatus(
      { secrets: secretsService, logger },
      descriptor,
    );
    if (descriptor.name !== 'email' || !status.requiredResolvable) return status;
    // Email also needs a mailbox: at least one enabled email account whose grant resolves,
    // which is exactly what the adapter boots from (#2409). Read live rather than from the
    // boot snapshot, so an account added in the console satisfies Enable without a restart.
    const accounts = await resolveEmailAccounts(emailAccountsRepo, secretsService, logger);
    return { ...status, requiredResolvable: accounts.length > 0 };
  };

  try {
    await reconcileChannelRegistry({
      repo: channelRegistryRepo,
      catalog: CHANNEL_CATALOG,
      logger,
    });
  } catch (err) {
    logger.fatal({ err }, 'Channel registry reconciliation failed');
    process.exit(1);
  }

  // Compute the set of channels that should actually start this boot: enabled in the DB
  // AND credentials currently resolvable. Non-toggleable channels (http/cli) always start.
  const channelRows = await channelRegistryRepo.listRows();
  const enabledByName = new Map(channelRows.map(r => [r.name, r.enabled]));
  const channelShouldStart = new Set<string>();
  for (const descriptor of CHANNEL_CATALOG) {
    if (!descriptor.isToggleable) { channelShouldStart.add(descriptor.name); continue; }
    if (!enabledByName.get(descriptor.name)) continue;
    const status = await channelCredentialStatusFn(descriptor);
    if (status.requiredResolvable) {
      channelShouldStart.add(descriptor.name);
    } else {
      // Enabled but credentials no longer resolve: warn and skip — never crash (spec §7).
      logger.warn({ channel: descriptor.name }, 'channel enabled but required credentials missing; not starting');
    }
  }

  // Service backing /api/registry/channels/* (delete wired for uninstall vault cleanup).
  const channelRegistryService = new ChannelRegistryService(
    channelRegistryRepo,
    CHANNEL_CATALOG,
    channelCredentialStatusFn,
    secretsService,
  );
  // ───────────────────────────────────────────────────────────────────────────

  // Outbound gateway — single choke-point for all outbound external communication.
  // Runs blocked-contact checks and content filtering before any message leaves Curia.
  // Clients are gated on channelShouldStart so disabled/uninstalled channels cannot egress.
  const vapidSetup = await loadVapidSetup(secretsService, config.appOrigin, logger);
  const webPush = new WebPushService({
    pool,
    sender: vapidSetup.sender,
    logger,
    configured: vapidSetup.configured,
    publicKey: vapidSetup.publicKey,
    memory,
  });
  logVapidReadiness(logger, config.appOrigin, vapidSetup);

  let outboundGateway: OutboundGateway | undefined;
  const registryGatedOutbound = gateOutboundClientsForRegistry(
    channelShouldStart,
    nylasClientMap,
    signalRpcClient,
    config.signalPhoneNumber,
    slackClient,
    smsClient,
  );
  const hasAnyOutboundClient = hasRegistryGatedOutboundClient(registryGatedOutbound);
  // Defense-in-depth for setup-required mode: even though inbound email/Signal
  // adapters are skipped (so no inbound traffic should be triggering outbound
  // replies), the OutboundGateway is also used by notifiers (suspension, recovery,
  // approval) and skills that send directly. Skipping the gateway construction
  // here closes those non-reply send paths too — there is no email/Signal/Slack/SMS
  // egress at all until the operator completes setup and restarts.
  if (setupRequiredAtBoot && hasAnyOutboundClient) {
    logger.warn(
      'SETUP-REQUIRED mode: outbound gateway NOT initialized — no email/Signal/Slack/SMS egress (notifiers, autonomy alerts) until restart',
    );
  }
  const exportControlsConfig = resolveExportControls(yamlConfig);
  const exportControlService = new ExportControlService(pool, exportControlsConfig, logger);

  // Contact IDs resolved in a conversation, re-read from the contact row on
  // each later turn (#1818). The coordinator records and re-injects them.
  // The gateway reads the same store so a send in that turn sees identities
  // the turn just resolved. Specialists are not wired: they run in a fresh
  // delegate conversation, and begin() would arm the gate with an empty set.
  const principalNames = [principalContact?.displayName, principalContact?.preferredName]
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '');
  const conversationEntities = ConversationEntityState.createWithPostgres(pool, logger, principalNames);

  // Band gating's send review (#2159). The evidence is what the drafting turn looked up.
  const sendEvidence = new SendEvidenceCollector({
    auditLogRepo,
    taskRepo,
    // A task-less reply-to-outreach link reads its originator from the outreach row (#2312).
    taskOutreachRepo,
    // The principal's earlier answers on this thread (#2312).
    disclosureDecisionsRepo,
    // Read per call: principal identities hot-reload in place (#1514).
    principalBlock: () => formatWhoYouServeBlock(principalIdentities, principalPrimaryEmail.current, principalProfile.current),
    logger,
  });
  const bandReview = new BandSendReview({
    judge: escalationJudge,
    // The principal's own domains never make a recipient a link's counterparty (#2312).
    nonOrgDomains: outreachNonOrgDomains,
    evidence: sendEvidence,
    limiter: new FailOpenLimiter(),
    // Once, when unreviewed sends pass the hourly cap: sends now hold until the reviewer
    // answers again. Never throws — the review holds the send either way.
    onLimiterTripped: async () => {
      const to = principalEmail.current;
      if (!outboundGateway || !to) {
        logger.error('band review: fail-open cap tripped, and there is no gateway or principal email to tell — sends are holding');
        return;
      }
      try {
        const result = await outboundGateway.send({
          channel: 'email',
          to,
          subject: 'Curia: sends are waiting for review',
          body: 'The message reviewer failed on more than 5 sends in the last hour, so Curia is holding sends for your approval until it recovers.',
        }, { isSystemNotification: true, skipNotificationOnBlock: true });
        if (!result.success) {
          logger.error({ reason: result.blockedReason }, 'band review: could not tell the principal that sends are holding');
        }
      } catch (err) {
        logger.error({ err }, 'band review: could not tell the principal that sends are holding');
      }
    },
    // Current tier, for a trusted contact's authority to direct a disclosure (#2312). A
    // missing contact is no authority; a throw is caught by the review and treated the same.
    contactTier: async (contactId) => (await contactService.getContact(contactId))?.tier ?? null,
    logger,
  });

  if ((hasAnyOutboundClient || vapidSetup.configured) && outboundFilter && !setupRequiredAtBoot) {
    const outboundQueue = new OutboundQueueRepo(pool);
    // Channels that implement Channel.supportsOutboundQueue register readiness
    // probes here (client-backed) or via setOutboundQueueReadiness after the
    // adapter exists (SMS start/stop). Voice / http / cli intentionally omit.
    const outboundQueueReadiness = new Map<string, () => boolean>();
    if (registryGatedOutbound.signalClient) {
      const signal = registryGatedOutbound.signalClient;
      outboundQueueReadiness.set('signal', () => signal.isConnected());
    }
    if (registryGatedOutbound.slackClient) {
      const slack = registryGatedOutbound.slackClient;
      outboundQueueReadiness.set('slack', () => slack.isConnected());
    }
    // The ceo_inbox/sending level lives in the config store (#2474). No knowledge graph: no
    // reader, and the gateway uses the default level (on_request).
    const sendLevelStore = entityMemory ? new ConfigStore(entityMemory, logger) : undefined;
    const defaultMailboxId = async (): Promise<string> => {
      const def = await principalMailboxes.defaultMailbox();
      if (!def) throw new Error('No default principal mailbox');
      return def.id;
    };
    // The pre-#2475 `default` send-level key is renamed to the migrated mailbox, or dropped once it
    // is gone (renameSendingKeyAfterMigration: B1, S-I1); at boot that waits for this store.
    sendingKeyRename.setStore(sendLevelStore);
    await sendingKeyRename.run.flush();
    outboundGateway = new OutboundGateway({
      nylasClients: registryGatedOutbound.nylasClients,
      // Each mailbox's own address, so the gateway can tell the principal's mailbox
      // from Curia's own (prompt trim PR 6).
      emailAccountAddresses: new Map(resolvedEmailAccounts.map(a => [a.name, a.selfEmail])),
      // By reference: identity hot-reload mutates it in place, so the next email signs
      // with the edited signature.
      agentPersona,
      signalClient: registryGatedOutbound.signalClient,
      signalPhoneNumber: registryGatedOutbound.signalPhoneNumber,
      slackClient: registryGatedOutbound.slackClient,
      smsClient: registryGatedOutbound.smsClient,
      webPush,
      contactService,
      contentFilter: outboundFilter,
      bus,
      // principalIdentities loaded from the DB at startup — used by isPrincipalRecipient()
      // to bypass the autonomy gate for agent-to-principal communications.
      principalIdentities,
      // The operator's verified identities (operator conversations design §8), refreshed in place.
      operatorIdentities,
      conversationEntities,
      identityGate: resolveIdentityGateMode(yamlConfig.filter),
      logger,
      autonomyService,
      piiRedactor,
      // Wire action log repo so the gateway can write autonomy_action_log rows on
      // gated sends and support two-step draft linkage (#435).
      actionLogRepo,
      confidencePipeline,
      exportControlService,
      outboundQueue,
      outboundQueueReadiness,
      bandReview,
      // The principal's directing message for the Stage 2 judge (scenario 34d).
      sendEvidence,
      // Caps immediate relays to the principal per outside contact (#1320).
      relayBudget: new RelayBudget({ perHour: resolveRelayBudgetConfig(yamlConfig.autonomy).perHour }),
      // Sends from the principal's own mailbox (#2474). Its own entry, never in nylasClients;
      // the grant is read per call so a re-sign-in applies without a restart.
      principalMailbox: createPrincipalMailboxResolver({ mailboxes: principalMailboxes, logger, apiUri: () => nylasApiUri(config.nylasRegion) }),
      // The mailboxes a principal draft may be found in (#2475, D6); the send level is that mailbox's own.
      principalMailboxIds: async () => (await principalMailboxes.list()).map((m) => m.id),
      principalEmailAddresses: () => principalMailboxes.principalEmailAddresses(),
      mailboxAddress: async (id) => (await principalMailboxes.list()).find((m) => m.id === id)?.address,
      mailboxLabel: async (id) => (await principalMailboxes.list()).find((m) => m.id === id)?.label,
      ...(sendLevelStore
        ? { readSendLevel: createSendLevelReader({ get: (ns, k) => sendLevelStore.get(ns, k), logger, liveMailboxes: () => principalMailboxes.list() }) }
        : {}),
      // Provenance rows from before #2475 carry no mailbox and belong to the default mailbox.
      defaultMailboxId,
      draftProvenance: new DraftProvenance(auditLogRepo, logger, undefined, defaultMailboxId, async () => (await principalMailboxes.list()).map((m) => m.id)),
      sendLedger: new PrincipalSendLedger(workingDocsRepo, logger),
      // System notices go to the operator when one is set and to the principal otherwise;
      // the notification type decides which (#2710).
      notificationRecipients: {
        principalEmail: principalNotificationEmail,
        operatorEmail: operatorLookup.email,
        // Deliverable only once the primary ('curia') adapter has subscribed (its start() runs
        // after the health service). Checked in the gateway, so every caller gets the same answer.
        canDeliver: () => emailAdapters.some((a) => a.deliversNotifications()),
      },
    });
    outboundGateway.start();
    logger.info({
      emailAccounts: registryGatedOutbound.nylasClients ? [...registryGatedOutbound.nylasClients.keys()] : [],
      hasSignal: !!registryGatedOutbound.signalClient,
      hasSlack: !!registryGatedOutbound.slackClient,
      hasSms: !!registryGatedOutbound.smsClient,
      hasWebPush: vapidSetup.configured,
      queueableChannels: [...outboundQueueReadiness.keys()],
      channelShouldStart: [...channelShouldStart],
    }, 'Outbound gateway initialized');
  }

  if (vapidSetup.configured && !outboundFilter && !setupRequiredAtBoot) {
    logger.warn('Outbound gateway NOT initialized — phone push is configured but the content filter is not ready');
  } else if (nylasClientMap.size > 0 && !outboundFilter) {
    // Nylas clients are available but outboundFilter is missing (no coordinator config found).
    // Email skills will be unavailable because they check ctx.outboundGateway before sending.
    logger.warn('Outbound gateway NOT initialized — outboundFilter not ready (coordinator config missing?). Outbound send skills will be unavailable.');
  } else if ((nylasClientMap.size > 0 || signalRpcClient || slackClient || smsClient) && !hasAnyOutboundClient) {
    logger.info(
      { channelShouldStart: [...channelShouldStart] },
      'Outbound gateway NOT initialized — toggleable channels with credentials are disabled or uninstalled in the registry',
    );
  }

  // Built before the email adapters so a same-thread follow-up can be released
  // at the dispatcher's decision. The shipped config turns this on; an absent field stays off.
  const turnInjection = resolveTurnInjectionConfig(yamlConfig.dispatch);
  const turnLanes = new TurnLanes({
    enabled: turnInjection.enabled,
    maxInjectionsPerTurn: turnInjection.maxInjectionsPerTurn,
    extraRoundsPerInjection: turnInjection.extraRoundsPerInjection,
    laneWaitTimeoutMs: turnInjection.laneWaitTimeoutMs,
    logger,
  });
  logger.info({ enabled: turnInjection.enabled }, 'Turn lanes initialized');
  // One registry shared by every AgentRuntime (#2588).
  const turnActivity = new TurnActivityRegistry({ logger, selfEmails: resolvedEmailAccounts.map(a => a.selfEmail) });

  // Construct one EmailAdapter per resolved account (but don't start any yet —
  // adapters must not poll until the dispatcher is registered, otherwise inbound.message
  // events have no subscriber and are permanently dropped because each adapter advances
  // its own high-water mark on poll).
  if (outboundGateway && channelShouldStart.has('email')) {
    const emailAdaptersBefore = emailAdapters.length;
    // Every mailbox the agent owns is suppressed as an inbound sender across ALL adapters,
    // so an email from one owned account into another isn't processed as a third-party message
    // (and so the agent never reacts to its own sends). The union is the same for each adapter.
    const ownedMailboxAddresses = resolvedEmailAccounts.map(a => a.selfEmail);
    for (const account of resolvedEmailAccounts) {
      if (!nylasClientMap.has(account.name)) continue; // skip accounts with no client (NYLAS_API_KEY missing)

      emailAdapters.push(new EmailAdapter({
        accountId: account.name,
        bus,
        logger,
        outboundGateway,
        contactService,
        pollingIntervalMs: config.nylasPollingIntervalMs,
        selfEmail: account.selfEmail,
        suppressedSenderEmails: ownedMailboxAddresses,
        contactCreationMaxPerMessage: yamlConfig.contact_creation_limits?.max_per_message ?? 10,
        contactCreationMaxPerHour: yamlConfig.contact_creation_limits?.max_per_hour ?? 100,
        // default.yaml is 4. Applying it here matches the neighbouring limits,
        // so a config that omits the key still boots with a cap (#2254).
        maxConcurrentTurns: yamlConfig.channels?.email?.max_concurrent_turns ?? 4,
        timezone: config.timezone,
        // Persist the poll high-water mark so restarts resume from where we left off
        // rather than silently dropping messages that arrived during downtime (#846).
        configStore: entityMemory ? new ConfigStore(entityMemory, logger) : undefined,
        // Replay this account's unacknowledged inbound.message rows before the
        // first poll, so a deploy cannot leave write-ahead mail behind the watermark.
        unacknowledgedInbound: auditLogger,
        turnLanes,
      }));
    }
    // Divergence guard (#964): the registry gate marked email enabled + resolvable, yet no
    // adapter constructed — the runtime config has no usable Nylas client. This is the silent
    // no-op the channel-vault fix exists to prevent; it can still arise if a transient vault
    // read error hit applyChannelVaultSecrets but not the gate's independent read. Surface it
    // loudly instead of booting a dead channel, rather than letting the gate and runtime disagree.
    if (emailAdapters.length === emailAdaptersBefore) {
      logger.warn('channel email is enabled + resolvable but no Nylas client is configured at runtime; no email adapter constructed — check vault/env credentials and restart');
    } else {
      // Any started email account keeps the channel ready for queue flush (#1380).
      outboundGateway.setOutboundQueueReadiness(
        'email',
        () => emailAdapters.some((a) => a.isOutboundReady()),
      );
    }
  }

  // The most dangerous email config: adapter(s) are live but the principal has no usable
  // (verified + active) email, so the first inbound email from the principal is not matched
  // to their contact and is held as provisional. Surface at error for log aggregators.
  // Lives here (not in the principal-resolution block) because adapter activeness is only
  // known after this point.
  if (emailAdapters.length > 0 && principalContact && !principalEmail.current) {
    logger.error(
      { contactId: principalContact.id },
      'Email adapter(s) active but the principal has no verified active email — inbound email from the principal WILL be held as provisional until an email identity is bound',
    );
  }

  // Construct the Signal adapter (but don't start it yet — same ordering rule as email:
  // dispatcher must be registered first so inbound.message always has a subscriber).
  if (outboundGateway && signalRpcClient && config.signalPhoneNumber && channelShouldStart.has('signal')) {
    signalAdapter = new SignalAdapter({
      bus,
      logger,
      rpcClient: signalRpcClient,
      outboundGateway,
      contactService,
      phoneNumber: config.signalPhoneNumber,
      speechMediaService,
    });
  } else if (outboundGateway && channelShouldStart.has('signal') && (!signalRpcClient || !config.signalPhoneNumber)) {
    // Divergence guard (#964): same silent-no-op class as the email block above — the gate
    // says signal should start but its runtime client/credentials (socket path or phone
    // number) are absent from config, so no adapter was constructed. Warn instead of skipping
    // silently. (Only reachable outside setup-required mode, where outboundGateway is set.)
    logger.warn('channel signal is enabled + resolvable but its runtime client/credentials are missing (socket path or phone number); no Signal adapter constructed — check vault/env credentials and restart');
  }

  // Construct the Slack adapter (same ordering rule: after gateway, before start).
  if (outboundGateway && slackClient && channelShouldStart.has('slack')) {
    slackAdapter = new SlackAdapter({
      bus,
      logger,
      client: slackClient,
      outboundGateway,
      contactService,
      allowedChannelIds: yamlConfig.channels?.slack?.allowed_channel_ids,
      speechMediaService,
    });
  } else if (outboundGateway && channelShouldStart.has('slack') && !slackClient) {
    logger.warn('channel slack is enabled + resolvable but its runtime client/credentials are missing (bot token or app token); no Slack adapter constructed — check vault/env credentials and restart');
  }

  // Construct the SMS adapter (after gateway; webhook handler installed on start).
  if (outboundGateway && smsClient && channelShouldStart.has('sms')) {
    smsAdapter = new SmsAdapter({
      bus,
      logger,
      client: smsClient,
      outboundGateway,
      contactService,
      webhookBridge: smsWebhookBridge,
    });
    // SMS readiness tracks adapter start/stop (no persistent socket) (#1380).
    outboundGateway.setOutboundQueueReadiness('sms', () => smsAdapter!.isOutboundReady());
  } else if (outboundGateway && channelShouldStart.has('sms') && !smsClient) {
    logger.warn('channel sms is enabled + resolvable but its runtime client/credentials are missing (api key, from number, or webhook public key); no SMS adapter constructed — check vault/env credentials and restart');
  }

  // Construct the Voice adapter (HTTP session handler installed on start).
  if (
    channelShouldStart.has('voice') &&
    config.voiceLivekitUrl &&
    config.voiceLivekitApiKey &&
    config.voiceLivekitApiSecret &&
    speech.stt &&
    speech.tts
  ) {
    // Voice turns use the 'fast' tier by default (ADR-037 §3), overridable via
    // channels.voice.model. Need both a provider that exposes stream() and a
    // registry entry advertising streaming+tools (#1553) — OpenRouter's
    // stream() alone does not prove the resolved model can duplex or tool-call.
    // Capability check runs BEFORE resolveProviderForModel so an unknown voice
    // override warns and disables voice instead of process.exit(1) (#1553 review).
    const voiceModel = config.voiceModel ?? modelRouter.resolve('fast').model;
    // The override's small-cap check lives here, not with the early one, so it stops boot
    // only when the voice adapter will actually start (#2224). Without an override, voice
    // runs on the fast tier, which the early check covers.
    if (config.voiceModel) {
      const voiceViolations = smallCapThinkingViolations([voiceModelSlot(config.voiceModel)], modelRegistry);
      if (voiceViolations.length > 0) {
        logger.fatal({ violations: voiceViolations }, `Model cannot turn thinking off on a small-cap call site — ${voiceViolations.join(' ')}`);
        process.exit(1);
      }
    }
    const voiceCaps = evaluateVoiceModelCapabilities(
      voiceModel,
      modelRegistry.getModel(voiceModel)?.capabilities,
    );
    if (!voiceCaps.ok) {
      logger.warn(
        {
          voiceModel,
          missingCapabilities: voiceCaps.missing,
          unknownModel: voiceCaps.unknownModel,
        },
        'Voice channel enabled but the resolved model lacks required capabilities '
        + `(${voiceCaps.missing.join(', ')}); voice adapter not started. `
        + 'Remap channels.voice.model / the fast tier to a model with streaming and tools.',
      );
    } else {
      const voiceBaseProvider = resolveProviderForModel(voiceModel, 'VoiceRuntime');
      if (typeof voiceBaseProvider.stream !== 'function') {
        logger.warn(
          { voiceModel, provider: voiceBaseProvider.id },
          'Voice channel enabled but the resolved LLM provider does not support stream(); '
          + 'voice adapter not started. Remap channels.voice.model / the fast tier to a streaming provider.',
        );
      } else {
      // Wrap in telemetry so voice turns emit llm.call cost events like every other path.
      const voiceLlmProvider = new TelemetryLlmProvider(voiceBaseProvider, bus, logger, 'voice-turn', modelRegistry);
      // Curia's own end of the call joins over the internal signaling URL (the
      // compose-network address, or LIVEKIT_INTERNAL_URL for a host-run Curia). The
      // browser-facing URL (config.voiceLivekitUrl) still gates enabling voice (above)
      // and is what VoiceAdapter hands browsers, but the runtime never dials it: inside
      // a container `ws://localhost:7880` is the container itself (#2357).
      const voiceLivekitUrl = liveKitJoinUrl(config.voiceLivekitManagementUrl);
      const voiceRuntime = new VoiceRuntime({
        // Voice runs its own turn loop, so the coordinator never sees a call's turns: tell
        // onboarding the principal spoke on 'voice' (#2862). The context is created later
        // (it needs the task repo), so the closure reads it at call time.
        onPrincipalTurn: async (now) => { await onboardingTurnContextForVoice?.recordTurn(now, 'voice'); },
        // The dispatcher skips voice before it registers relayed sign-in codes (#2017); the
        // dispatcher is built later, so the closure reads it at call time.
        trackSpokenCodes: (utterance, conversationId) => dispatcher.trackSpokenCodes(utterance, conversationId),
        bus,
        logger,
        sessionStore: voiceSessionStore,
        stt: speech.stt,
        tts: speech.tts,
        llm: voiceLlmProvider,
        model: voiceModel,
        livekitUrl: voiceLivekitUrl,
        createTransport: ({ token, livekitUrl, callerIdentity }) =>
          new LiveKitRoomSession({ url: livekitUrl, token, callerIdentity, logger }),
        workingMemory: memory,
        maxUtteranceBytes: yamlConfig.channels?.max_message_bytes ?? 102_400,
        turnHoldMs: yamlConfig.channels?.voice?.turn_hold_ms,
        speculativeTurnStart: yamlConfig.channels?.voice?.speculative_turn_start,
        firstClauseMinWords: yamlConfig.channels?.voice?.first_clause_min_words,
        bargeInOnSpeechStart: yamlConfig.channels?.voice?.barge_in_on_speech_start,
        bargeInSpeechStartMinDbfs: yamlConfig.channels?.voice?.barge_in_speech_start_min_dbfs,
        // Same per-turn date/timezone grounding the coordinator gets — without it
        // "tomorrow / next week" is un-anchored for every voice tool call (#1551).
        timezone: config.timezone,
        // Cross-channel outbound-context bridge — voice bypasses the dispatcher,
        // so VoiceRuntime reads getActive() itself (#1594).
        outboundContextService,
        // Read once per principal call (#2363): voice builds its own prompt, so
        // the coordinator's pinned priorities never reach it otherwise.
        readPriorities: async () => {
          const doc = await workingDocsRepo.read(PRIORITIES_PATH);
          // Check the body, not the OKF text: toOkf always writes frontmatter, so an
          // empty document would otherwise still get a priorities block.
          if (!doc || doc.body.trim() === '') return null;
          return workingDocsRepo.toOkf(doc);
        },
        deleteRoom: async (roomName) => {
          await deleteVoiceRoom(
            {
              // RoomService must hit LiveKit on the internal network — not the
              // browser-facing signaling URL (ADR-037 / #1555).
              livekitManagementUrl: config.voiceLivekitManagementUrl,
              apiKey: config.voiceLivekitApiKey!,
              apiSecret: config.voiceLivekitApiSecret!,
            },
            roomName,
          );
        },
        // Tools + coordinator context providers are late-bound via
        // voiceRuntime.configureTools() after the coordinator is registered
        // (ExecutionLayer + pinned tools + agent registry exist then).
      });
      voiceRuntimeRef = voiceRuntime;
      logger.info({ voiceModel }, 'Voice runtime constructed (streaming provider + model capabilities ok)');

      voiceAdapter = new VoiceAdapter({
        bus,
        logger,
        sessionBridge: voiceSessionBridge,
        sessionStore: voiceSessionStore,
        livekitUrl: config.voiceLivekitUrl,
        livekitApiKey: config.voiceLivekitApiKey,
        livekitApiSecret: config.voiceLivekitApiSecret,
        voiceModel: config.voiceModel,
        voiceRuntime,
        // #2359: console and PWA calls load the parked agenda like Signal calls.
        agendaStore,
      });
      }
    }
  } else if (channelShouldStart.has('voice')) {
    logger.warn(
      { stt: speech.selection.stt, tts: speech.selection.tts, missing: speech.missing },
      'channel voice is enabled + resolvable but runtime credentials are missing (LiveKit or the selected speech providers); no Voice adapter constructed — check vault credentials and restart',
    );
  }

  // Signal voice calls (#1672): bridge signal-cli callEvents into VoiceRuntime.
  // Dark by default — requires the flag, the Signal RPC client, the voice
  // runtime, the shared Pulse socket path, AND the Signal channel toggle
  // (channelShouldStart), same as every other adapter gates its egress.
  // Without this last check a disabled/uninstalled Signal channel could
  // still answer and bridge voice calls.
  let signalCallBridge: SignalCallBridge | undefined;
  if (config.signalVoiceCallsEnabled) {
    if (signalRpcClient && voiceRuntimeRef && config.signalPulseSocketPath && channelShouldStart.has('signal')) {
      signalCallBridge = new SignalCallBridge({
        bus,
        logger,
        rpcClient: signalRpcClient,
        contactResolver,
        voiceRuntime: voiceRuntimeRef,
        sessionStore: voiceSessionStore,
        agendaStore,
        pulseServer: config.signalPulseSocketPath,
        maxCallSeconds: config.signalVoiceMaxCallSeconds,
        principalMaxCallSeconds: config.signalVoicePrincipalMaxCallSeconds,
        channelPolicies: authConfig!.channelPolicies,
      });
      // Constructed here (needs voiceRuntimeRef), but NOT started here: start()
      // subscribes to call events and would answer a call. It must run after
      // the dispatcher + configureTools wiring (below) so an answered call has
      // coordinator tools, and it must respect setup-required mode like every
      // other adapter. Started down beside the other channel adapters.
      logger.info(
        { maxCallSeconds: config.signalVoiceMaxCallSeconds, principalMaxCallSeconds: config.signalVoicePrincipalMaxCallSeconds },
        'Signal voice-call bridge constructed',
      );
    } else {
      logger.warn(
        {
          hasSignalRpc: !!signalRpcClient,
          // False here usually means the voice channel isn't fully configured —
          // most often missing LiveKit creds, since VoiceRuntime is built inside
          // the LiveKit-gated block (see the voiceRuntimeRef note above).
          hasVoiceRuntime: !!voiceRuntimeRef,
          // Named for what it actually is: the CONFIG VALUE being present, not the
          // socket being alive. Conflating those is what let curia-deploy#221 run for
          // hours with a dead audio stack and a green dashboard. Liveness now has its
          // own probe — the `signal_voice` check in /api/health (#1760).
          hasPulseSocketPath: !!config.signalPulseSocketPath,
          hasSignalChannel: channelShouldStart.has('signal'),
        },
        'SIGNAL_VOICE_CALLS_ENABLED is set but prerequisites are missing (needs the Signal channel + the full voice channel incl. LiveKit/Deepgram/Cartesia + the Pulse socket path); Signal voice calls disabled',
      );
    }
  }

  // Scheduler — Postgres-backed job scheduler for cron and one-shot tasks.
  // SchedulerService is the shared service; Scheduler is the polling loop.
  // Constructed early so it can be passed to ExecutionLayer and HttpAdapter.
  const schedulerService = new SchedulerService(pool, bus, logger, config.timezone);

  // Build the drift detector if enabled in config. Requires the LLM provider
  // (already created above). If enabled but no provider is available, the config
  // is still valid — drift checks will simply never trigger.
  // The 'fast' tier is used for drift checks — they're concise JSON judgments at 200
  // tokens, and boot keeps fast on a model that can turn thinking off (#2224). On the
  // standard tier a reasoning model returned no verdict, which reads as no drift.
  let driftDetector: DriftDetector | undefined;
  if (yamlConfig.intentDrift?.enabled !== false) {
    // Resolve effective drift config with defaults.
    const driftConfig: DriftConfig = {
      enabled: yamlConfig.intentDrift?.enabled ?? true,
      checkEveryNBursts: yamlConfig.intentDrift?.checkEveryNBursts ?? 1,
      minConfidenceToPause: yamlConfig.intentDrift?.minConfidenceToPause ?? 'high',
      model: modelRouter.resolve('fast').model,
    };
    // Resolve the provider from the registry so remapping 'fast' to an
    // OpenRouter model routes drift checks through OpenRouterProvider. (#646)
    const driftProvider = new TelemetryLlmProvider(resolveProviderForModel(driftConfig.model, 'DriftDetector'), bus, logger, 'drift-detector', modelRegistry);
    driftDetector = new DriftDetector(driftProvider, driftConfig, logger);
    logger.info({ driftConfig }, 'Intent drift detection enabled');
  } else {
    logger.info('Intent drift detection disabled via config');
  }

  // Dream engine — background KG maintenance (spec 17 / issue #27).
  // Defaults are intentionally conservative: daily cadence, 5% archive threshold,
  // 180-day slow-decay half-life, 21-day fast-decay half-life.
  const decayConfig: DecayConfig = {
    intervalMs: yamlConfig.dreaming?.decay?.intervalMs ?? 86_400_000,
    archiveThreshold: yamlConfig.dreaming?.decay?.archiveThreshold ?? 0.05,
    halfLifeDays: {
      permanent: null,
      slow_decay: yamlConfig.dreaming?.decay?.halfLifeDays?.slow_decay ?? 180,
      fast_decay: yamlConfig.dreaming?.decay?.halfLifeDays?.fast_decay ?? 21,
    },
    edgeCountPercentile: yamlConfig.dreaming?.decay?.edgeCountPercentile ?? 0.95,
    edgeCountFloor: yamlConfig.dreaming?.decay?.edgeCountFloor ?? 5,
    warnHoldBackDays: yamlConfig.dreaming?.decay?.warnHoldBackDays ?? 7,
  };
  // Autonomy scoring pass — Phase 3 automatic score adjustment (issue #148).
  // Runs as a sibling DreamEngine pass alongside memory decay.
  // actionLogRepo is already instantiated above (before OutboundGateway) — reused here.
  // Resolve model tier from config (defaults to 'fast' — the scoring pass is non-interactive
  // and doesn't need a powerful model, so 'fast' is appropriate for cost efficiency).
  const scoringModelTier = yamlConfig.dreaming?.autonomy_scoring?.model_tier ?? 'fast';
  let scoringModel: string;
  try {
    scoringModel = modelRouter.resolve(scoringModelTier).model;
  } catch (err) {
    logger.fatal({ scoringModelTier, err }, 'autonomy_scoring.model_tier references an unknown model tier — cannot start');
    process.exit(1);
  }
  const scoringPassConfig: ScoringPassConfig = {
    intervalMs: yamlConfig.dreaming?.autonomy_scoring?.intervalMs ?? 86_400_000,  // default: daily
    model: scoringModel,
    batchSize: yamlConfig.dreaming?.autonomy_scoring?.batchSize ?? 50,
    minScoredActions: yamlConfig.dreaming?.autonomy_scoring?.minScoredActions ?? 30,
    halfLifeDays: yamlConfig.dreaming?.autonomy_scoring?.halfLifeDays ?? 30,
    ceoCooldownDays: yamlConfig.dreaming?.autonomy_scoring?.ceoCooldownDays ?? 7,
    errorRateThreshold: yamlConfig.dreaming?.autonomy_scoring?.errorRateThreshold ?? 0.20,
    errorRateWindowDays: yamlConfig.dreaming?.autonomy_scoring?.errorRateWindowDays ?? 90,
    unparseableAfterDays: yamlConfig.dreaming?.autonomy_scoring?.unparseableAfterDays ?? 3,
  };
  // Resolve the provider from the registry so remapping the scoring tier to an
  // OpenRouter model routes LLM-judge calls through OpenRouterProvider. (#646)
  const scoringProvider = new TelemetryLlmProvider(resolveProviderForModel(scoringModel, 'AutonomyScoringPass'), bus, logger, 'scoring-pass', modelRegistry);
  const scoringPass = new AutonomyScoringPass(actionLogRepo, autonomyService, scoringProvider, logger, scoringPassConfig);
  logger.info({ scoringPassConfig }, 'AutonomyScoringPass configured');

  // Console activity feed (#2251). The summarizer writes a one-line activity.summary
  // when a conversational job with no visible actions completes, on the fast tier so
  // each chat turn adds one cheap call; the feed reads those rows and never calls a model.
  const activitySummaryModel = modelRouter.resolve('fast').model;
  const activitySummarizer = new ActivitySummarizer({
    bus,
    llm: new TelemetryLlmProvider(resolveProviderForModel(activitySummaryModel, 'ActivitySummarizer'), bus, logger, 'activity-summarizer', modelRegistry),
    model: activitySummaryModel,
    logger,
  });
  activitySummarizer.register();
  // Learned describers (#2455, ADR-059): one fast-tier call per agent and tool with no
  // describer in code, the first time the agent uses it. The feed and the histogram
  // read the rows. Known writes are read from the registry on each request, since MCP
  // servers register their tools after this point.
  const learnedDescriberRepo = new LearnedDescriberRepo(pool);
  const knownWriteTools = () => knownWriteToolNames(toolRegistry.list());
  const describerLearner = new DescriberLearner({
    bus,
    llm: new TelemetryLlmProvider(resolveProviderForModel(activitySummaryModel, 'DescriberLearner'), bus, logger, 'describer-learner', modelRegistry),
    model: activitySummaryModel,
    repo: learnedDescriberRepo,
    toolFacts: (toolName) => {
      const tool = toolRegistry.get(toolName);
      return tool ? toolFactsFrom(tool) : null;
    },
    agentContext: (agentId) => {
      const agent = agentConfigs.find((c) => c.name === agentId);
      if (!agent) return null;
      return [agent.description, agent.system_prompt].filter((part) => typeof part === 'string' && part.trim().length > 0).join('\n\n');
    },
    logger,
  });
  describerLearner.register();
  const activityService = new ActivityService({
    auditLogRepo,
    actionLogRepo,
    contactService,
    schedulerService,
    describers: learnedDescriberRepo,
    knownWriteTools,
    officeTimezone: config.timezone,
    logger,
  });

  const llmCallArchiveRetentionDays = llmCallArchiveCfg?.hotRetentionDays ?? 90;
  const dreamEngine = new DreamEngine(
    pool,
    bus,
    logger,
    decayConfig,
    scoringPass,
    memory,
    workingDocsRepo,
    yamlConfig.documentWorkspace?.scratchTtlDays ?? DEFAULT_SCRATCH_DOC_TTL_DAYS,
    llmCallArchiveRetentionDays,
  );
  dreamEngine.setOnArchived(() => entityContextAssembler.clearCache());
  logger.info(
    {
      decayConfig,
      scratchTtlDays: yamlConfig.documentWorkspace?.scratchTtlDays ?? DEFAULT_SCRATCH_DOC_TTL_DAYS,
      scratchTtlFromConfig: yamlConfig.documentWorkspace?.scratchTtlDays !== undefined,
      llmCallArchiveEnabled: llmCallArchiveCfg?.enabled !== false,
      llmCallArchiveIncludeReasoning: llmCallArchiveCfg?.includeReasoning !== false,
      llmCallArchiveRetentionDays,
    },
    'DreamEngine configured',
  );

  // Delegated sign-in verification (#2017): the table-backed service, the in-memory code
  // tracker and the ask-channel choice. Built here, after channelShouldStart is known and
  // before the scheduler (which scrubs tracked codes from the run records it stores); also
  // handed to the execution layer for its default-deny scrub and the 'verification'
  // capability, and to the dispatcher, checkpoint and late-delegation paths below.
  // principalIdentities is the live array refreshed in place (#1514), and channelShouldStart
  // is read per call, so the ask channel follows changes without a restart.
  const verificationRuntime = createVerificationRuntime(
    pool, logger, resolveVerificationConfig(yamlConfig.verification), principalIdentities, channelShouldStart,
  );

  // principalContactId is the same value agents receive via interpolateRuntimeContext
  // below — it lets the scheduler resolve ${principal_contact_id} in job payloads at fire
  // time instead of shipping the literal token to the model (#1800).
  const scheduler = new Scheduler({
    pool,
    bus,
    logger,
    schedulerService,
    driftDetector,
    dreamEngine,
    outboundContextService,
    defaultExpectedDurationSeconds: yamlConfig.scheduler?.defaultExpectedDurationSeconds,
    maxInFlight: yamlConfig.scheduler?.maxInFlight,
    principalContactId: principalContact?.id,
    // Read at fire time, after pass-1 registration below fills the registry.
    ownsAgent: (agentId) => agentRegistry.has(agentId),
    taskRepo,
    verification: verificationRuntime,
    // A wake filed for the coordinator from inside its own delegation waits for that turn (#2858).
    turnRunning: (taskEventId) => coordinatorTurnRunning(turnActivity, taskEventId),
  });

  // SuspensionNotifier — emails the principal when a scheduled job is auto-suspended.
  // Bypasses the LLM pipeline: notifies even when Anthropic is the thing that's down.
  // Always registered when the gateway exists; ceoEmail is a live ref so a post-boot
  // email bind enables notifications without restart (#1514). Sends no-op/skip when
  // current is empty.
  if (outboundGateway) {
    const suspensionNotifier = new SuspensionNotifier({
      bus,
      outboundGateway,
      schedulerService,
      logger,
      appOrigin: config.appOrigin,
      httpPort: config.httpPort,
    });
    suspensionNotifier.register();
    if (!principalEmail.current) {
      logger.warn(
        'SuspensionNotifier registered without principal email yet — will notify once an email identity is bound',
      );
    }
  } else {
    logger.warn(
      { hasGateway: false, hasCeoEmail: !!principalEmail.current },
      'SuspensionNotifier not registered — outboundGateway absent; suspended jobs will not trigger principal email alerts',
    );
  }

  // RecoveryNotifier — emails the principal when the watchdog auto-recovers a stuck job.
  // Bypasses the LLM pipeline for the same reason as SuspensionNotifier: the LLM
  // may be the reason the job is stuck in the first place.
  // Same live-ref pattern as SuspensionNotifier (#1514).
  if (outboundGateway) {
    const recoveryNotifier = new RecoveryNotifier({
      bus,
      outboundGateway,
      schedulerService,
      logger,
      appOrigin: config.appOrigin,
      httpPort: config.httpPort,
    });
    recoveryNotifier.register();
    if (!principalEmail.current) {
      logger.warn(
        'RecoveryNotifier registered without principal email yet — will notify once an email identity is bound',
      );
    }
  } else {
    logger.warn(
      { hasGateway: false, hasCeoEmail: !!principalEmail.current },
      'RecoveryNotifier not registered — outboundGateway absent; recovered stuck jobs will not trigger principal email alerts',
    );
  }

  // DbAvailabilityMonitor — probes Postgres and emails the principal after >5 min of
  // continuous unavailability (#1381 / spec 05). LLM-free; retries notification
  // until the bus/audit path can deliver (typically on recovery).
  const dbAvailabilityMonitor = new DbAvailabilityMonitor({
    pool,
    logger,
    outboundGateway,
  });
  dbAvailabilityMonitor.start();
  if (!outboundGateway) {
    logger.warn(
      'DbAvailabilityMonitor started without outbound gateway — will log outages but cannot email principal',
    );
  } else if (!principalEmail.current) {
    logger.warn(
      'DbAvailabilityMonitor started without principal email yet — will notify once an email identity is bound',
    );
  }

  // HealthService — observability layer for liveness probes and canary jobs (#434).
  // Requires: pool, bus, logger (always available), scheduler (just constructed),
  // mcpSessions (loaded at line 926), and modelRoutingConfig (from line 393).
  // Tavily's key is a vault secret, resolved per canary run below; with none set the
  // canary reports keyless mode (#2445). Google Workspace MCP uses OAuth env vars (no credential file)
  // — pass undefined; check falls back to a session ping if path is null.
  const healthConfig = resolveHealthConfig(yamlConfig.health);
  // Outage alerts are emails: outbound.notification is delivered by an email adapter only. Without
  // one a published alert reaches no one, so the notifier is not built and the boot says so.
  const mailboxOutageAlerts = outboundGateway !== undefined && emailAdapters.length > 0;
  if (!mailboxOutageAlerts) {
    logger.warn(
      { hasGateway: outboundGateway !== undefined, emailAdapters: emailAdapters.length },
      'Principal mailbox outage alerts are off (no outbound gateway or no email adapter running); a failing mailbox shows only on the health status',
    );
  }
  // The inbox heartbeat is built after the health service; its verdict is read through this.
  const inboxTriageHealthRef: { current: (() => InboxTriageHealth) | null } = { current: null };
  const healthService = new HealthService({
    knowledgeGraphHealth,
    driftCheck: embeddingDriftCheck,
    db: pool,
    bus,
    logger,
    scheduler,
    emailAdapter: emailAdapters[0],
    nylasClient: primaryNylasClient,
    // The liveness probe lists every live mailbox's calendars through the router (#2475, SF-I4).
    // Skipped without a router, and while no mailbox is connected.
    calendarRouterProbe: calendarRouter
      ? (() => {
          const router = calendarRouter;
          return {
            liveMailboxIds: async () => (await router.liveMailboxes()).map((m) => m.id),
            listCalendars: async (mailboxId: string) => {
              await (await router.clientFor(mailboxId)).listCalendars();
            },
          };
        })()
      : undefined,
    // One canary per principal mailbox (#2475); an outage alerts the principal once per episode.
    principalMailboxes,
    mailboxOutageNotifier: mailboxOutageAlerts && outboundGateway
      ? new MailboxOutageNotifier({
          gateway: outboundGateway,
          // A "someone else" install also tells the operator, with no reconnect link. The
          // gateway addresses both notices from their notification types (#2710), and checks
          // that an adapter can deliver them before reporting a notice as published.
          hasOperator: async () => (await operatorLookup.email()) !== undefined,
          // A 7-day sign-in link for the failing mailbox (#2361). mailboxSignInService is built
          // later in boot; the canary only calls this after boot, so the reference is live then.
          mintReconnectLink: async (mailboxId, label) => {
            const address = (await principalMailboxes.list()).find((m) => m.id === mailboxId)?.address;
            if (!address) return null;
            try {
              const { url } = await mailboxSignInService.mintForOperator({
                target: 'principal',
                expectedEmail: address,
                label,
                ttlMinutes: MAX_SIGNIN_TTL_MINUTES,
              });
              return url;
            } catch (err) {
              // Sign-in not set up (no https origin, no key): keep the grant-paste wording.
              if (err instanceof MailboxSignInUnavailableError) {
                logger.info({ mailboxId, reason: err.reason }, 'Reconnect link not offered in the outage alert: sign-in is not ready');
                return null;
              }
              throw err;
            }
          },
          logger,
        })
      : undefined,
    // The health retry runs the send-level rename after a 'migrated' outcome too (R41); the
    // health service keeps it single-flight.
    // A migration that succeeds here gets the calendar catch-up boot would have run (BR-m6).
    retryMailboxMigration: retryMailboxMigration
      ? async () => {
          const outcome = await sendingKeyRename.run();
          if (outcome === 'migrated') await calendarCatchUp();
          return outcome;
        }
      : undefined,
    inboxTriageHealth: () => inboxTriageHealthRef.current?.() ?? null,
    signalRpcClient,
    browserService,
    // Pass channel health deps only when the adapter was constructed (enabled +
    // credentials) so disabled channels stay `skipped`, never `fail` (#1567).
    slackClient: slackAdapter ? slackClient : undefined,
    smsHealth: smsAdapter
      ? { isWebhookInstalled: () => smsWebhookBridge.getHandler() !== null }
      : undefined,
    // Probe whenever the environment names the service, including after this
    // boot switched to cloud, so Setup can switch back while the container is
    // still up. A cloud boot does not fail the install when nothing answers.
    speechServiceUrl: config.speechServiceUrl
      ?? ((speech.selection.stt === 'local' || speech.selection.tts === 'local')
        ? DEFAULT_SPEECH_SERVICE_URL
        : undefined),
    speechProbeRequired: speech.selection.stt === 'local' || speech.selection.tts === 'local',
    voiceLiveKit: voiceAdapter
      ? {
          listRooms: () => listVoiceRooms({
            livekitManagementUrl: config.voiceLivekitManagementUrl,
            apiKey: config.voiceLivekitApiKey!,
            apiSecret: config.voiceLivekitApiSecret!,
          }),
        }
      : undefined,
    // Gated on the BRIDGE existing, not on the config value (#1760). The bridge is
    // what carries call audio over this socket; if it was never constructed there is
    // nothing to be unhealthy about, so health reports `skipped`. Keying off
    // `config.signalPulseSocketPath` instead would report `fail` on any instance that
    // merely has the env var set — the same conflation of "configured" with "alive"
    // that let curia-deploy#221 sit green for hours.
    signalPulseSocketPath: signalCallBridge ? config.signalPulseSocketPath : undefined,
    mcpSessions,
    mcpServerStatuses,
    mcpFixedInputs,
    modelRoutingConfig,
    config: healthConfig,
    openaiApiKey: config.openaiApiKey,
    embeddingsEnabled: entityMemory !== undefined,
    // Same order as the execution layer resolves web-search's secret: vault, then env.
    resolveTavilyApiKey: async () =>
      (await secretsService.get('tavily_api_key')) || process.env.TAVILY_API_KEY || null,
  });
  await healthService.start();

  // Health canaries on their own wall-clock timer, not a scheduled_jobs row: no agent
  // owns them, so the scheduler could never fire one (#2229). Same timezone as the
  // scheduler, so health.canary_schedule reads like every other cron. Throws on an
  // invalid schedule, which fails boot.
  const canarySchedule = new CanarySchedule({
    cron: healthConfig.canarySchedule,
    timezone: config.timezone,
    runCanaries: () => healthService.runCanaries(),
    logger,
  });
  canarySchedule.start();

  // Approval delivery (#2159) — one pending approval, one channel, chosen by the agent from
  // the principal's standing preferences via deliver-approval. Absent without an outbound
  // stack (setup-required mode); approvals are then still listed in the digest.
  const approvalDelivery = outboundGateway
    ? new ApprovalDelivery({
      actionLogRepo,
      outboundGateway,
      principalIdentities,
      principalEmail,
      logger,
      webReachable: () => webPush.reachableNow(),
    })
    : undefined;
  // The gateway's own gate sites register displays too; set after construction because
  // ApprovalDelivery sends through the gateway.
  if (outboundGateway && approvalDelivery) {
    outboundGateway.setApprovalDelivery(approvalDelivery);
  } else {
    // Gate advisories still tell agents to call deliver-approval, which will fail; approvals
    // then reach the principal only as digest mentions.
    logger.warn('ApprovalDelivery not available — no outbound gateway; approvals will appear only in the digest');
  }

  // Approval trigger — creates pending_approval rows when autonomy gates block a skill
  // (ADR-018, #427). It notifies no one (#2159): it queues the request's digest mention and
  // registers the display; the agent delivers the approval with deliver-approval.
  // Constructed unconditionally — row creation does not depend on the outbound stack.
  const approvalTrigger = new ApprovalTriggerService(actionLogRepo, logger, bus, approvalDelivery);

  // Temp file store — secure tmpfs-backed storage for binary attachment handoff.
  // Skills declaring 'tempFileStore' capability get ctx.writeTempFile().
  // See docs/specs/2026-05-16-temp-attachment-store-design.md for security model.
  // Non-fatal: if the tmpfs mount is unavailable and the fallback dir can't be
  // created, we log and continue without this capability rather than aborting startup.
  let tempFileStore: TempFileStore | undefined;
  try {
    tempFileStore = new TempFileStore();
    await tempFileStore.init(logger);
  } catch (err) {
    logger.error({ err }, 'Temp file store init failed — continuing without tempFileStore capability');
    tempFileStore = undefined;
  }

  // InfraLlmService — constrained LLM access for infrastructure skills (#637).
  // Routes through ModelRouter + LLMProviderRouter for tier-aware model selection,
  // and publishes llm.call bus events for full telemetry. Exposes only classify()
  // and extract() — no raw chat(). The narrow API surface IS the security policy.
  //
  // Validate at startup that the tiers infra skills use (fast and standard)
  // are routable, giving the same fail-fast guarantee as the other three consumers.
  for (const infraTier of ['fast', 'standard'] as const) {
    const infraModel = modelRouter.resolve(infraTier).model;
    const infraProviderName = modelRegistry.getProvider(infraModel);
    if (!infraProviderName || !providerRegistry.has(infraProviderName)) {
      logger.fatal(
        { tier: infraTier, model: infraModel, provider: infraProviderName },
        `Infra skill tier '${infraTier}' maps to model '${infraModel}' whose provider is not registered — infra skills will fail at call time. `
        + 'Set the corresponding API key or remap the tier to a model with a registered provider.',
      );
      process.exit(1);
    }
  }
  const infraLlmRouter = new LLMProviderRouter(modelRegistry, providerRegistry);
  const infraLlmService = new InfraLlmService(infraLlmRouter, modelRouter, bus, logger, modelRegistry);
  // After-the-turn intent check (#2765): labels each live principal turn once it has finished,
  // for the report on whether on-demand skills load when the principal's words call for them.
  const intentChecker = new IntentChecker({
    bus,
    logger,
    infraLlm: (scope) => infraLlmService.scoped(scope),
    fastModel: () => modelRouter.resolve('fast').model,
  });
  voiceRuntimeRef?.setIntentCheck(intentChecker);

  // Execution layer — services wired here are injected per-skill based on their
  // capability-gated declarations. outboundGateway gives email skills their send path.
  // entityContextAssembler enables entity_enrichment pre-enrichment and the
  // entity-context skill. agentContactId enables entity_enrichment default='agent'.
  // infraLlmService provides constrained LLM access (classify/extract) with telemetry.
  // Bypass-ladder thresholds (#1125) — how much lineage standing a woken/derived task inherits
  // at the live autonomy score. Falls back to the module defaults (70 / 90) per field and is
  // validated here (the JSON-schema startup check only covers default.yaml, not local overrides,
  // and cannot express the derived_child >= same_task invariant). Throws → boot fails loudly.
  const bypassLadder = resolveBypassLadder(yamlConfig.autonomy?.bypass_ladder);
  // Before the execution layer so the in-flight lookup (#1858) shares the same flag as
  // the subscriber and sweep below. Wiring the lookup while those are off would let a
  // pending row block that agent in that conversation with nothing left to resolve it.
  const lateDeliveryConfig = resolveLateDeliveryConfig(yamlConfig.delegate);
  // setup-status's email task (#2409). Done only when an adapter is actually polling: the
  // adapters are built once at boot, so an account added and enabled afterwards is
  // `restart_required` (enabled + the console's Enable gate passes) until the next start.
  const emailChannelDescriptor = CHANNEL_CATALOG.find(d => d.name === 'email');
  const emailChannelStatus = (): Promise<EmailChannelStatus> => resolveEmailChannelStatus({
    // Count only adapters that are polling: setup-required mode builds adapters but never
    // starts them, and stop() clears `running` during shutdown while a turn may still run.
    runningAdapterCount: () => emailAdapters.filter((a) => a.isOutboundReady()).length,
    isEnabled: async () => (await channelRegistryRepo.getRow('email'))?.enabled ?? false,
    gatePasses: async () =>
      !!emailChannelDescriptor && (await channelCredentialStatusFn(emailChannelDescriptor)).requiredResolvable,
  });
  // ceo-inbox list/search skip Curia's own mail (#2409). Read live, so a mailbox added in the
  // console is excluded before the restart that starts polling it. Disabled accounts count:
  // they are still Curia's addresses.
  // The statement timeout matches the tools' wait (CURIA_ADDRESS_LOOKUP_TIMEOUT_MS), so a stalled read
  // is cancelled server-side too instead of holding a pool connection after they give up.
  const curiaEmailAddresses = (): Promise<string[]> =>
    emailAccountsRepo.listSelfEmails(CURIA_ADDRESS_LOOKUP_TIMEOUT_MS);
  const cardUseRepo = new CardUseRepo(pool);
  // Saved-card checkout approvals (#1358): files card-use-confirm approvals, writes the grant on
  // the principal's yes, and settles denials and expiries. Shared by the execution layer's
  // cardUse capability and the deny / expiry paths below.
  const cardUseService = new CardUseService({ repo: cardUseRepo, secrets: secretsService, approvalTrigger, bus, logger, principalTimezone: () => principalHomeTz() });
  // Triage state and cadences (#2475, D4) live in the KG-backed config store. With the knowledge
  // graph off, an in-memory store keeps triage running on default cadences, its state reset at
  // each restart, instead of no triage at all (R67). The list tool and the heartbeat share it.
  const triageConfig: Pick<ConfigStore, 'get' | 'set'> = entityMemory ? new ConfigStore(entityMemory, logger) : inMemoryTriageConfig();
  if (!entityMemory) logger.warn('Knowledge graph is off: inbox triage runs on default cadences with in-memory state until it is back');
  // The principal's home timezone, or config.timezone when it is unset or not a usable zone.
  // An invalid stored value made TriageState throw on every heartbeat tick, so triage stopped
  // silently; now it degrades to the instance zone and says so, at most hourly while it lasts,
  // so a long-lived process keeps showing the degradation rather than one line at boot.
  // Used by inbox triage and the meeting-minutes pipeline. The value is not logged: a
  // timezone label can name where the principal lives.
  const PRINCIPAL_TZ_WARN_EVERY_MS = 60 * 60_000;
  let principalTzWarnedAt = 0;
  const principalHomeTz = (): string => {
    const { zone, rejected } = usableTimezone(principalTimezone.current, config.timezone);
    const now = Date.now();
    if (rejected !== undefined && now - principalTzWarnedAt >= PRINCIPAL_TZ_WARN_EVERY_MS) {
      principalTzWarnedAt = now;
      logger.warn(
        { contactId: principalContact?.id, fallback: zone },
        "The principal's stored timezone is not a recognized zone; using the instance timezone. Set an IANA zone (e.g. America/Toronto) on the principal's contact in the console",
      );
    }
    return zone;
  };
  const triageTz = principalHomeTz;
  const triageState = new TriageState(triageConfig, triageTz, (fields, msg) => logger.warn(fields, msg));
  const triageDedupe = new TriageDedupe(pool, logger);
  const readCadences = async (ids: string[]): Promise<Record<string, Cadence>> =>
    readTriageCadences(await triageConfig.get(TRIAGE_NAMESPACE, 'triage'), ids, logger);
  // ceo-inbox-list's triage mode: cadences, state, dedupe and the start-line setter. Built once,
  // on first use by a tool that declares 'triageServices'.
  let triageServicesCache: TriageServices | undefined;
  const triageServices = (): TriageServices | undefined => {
    if (!triageServicesCache) {
      const dedupe = triageDedupe;
      triageServicesCache = {
        cadences: readCadences,
        state: triageState,
        tz: triageTz,
        dedupe: { claim: (h, f, m, n) => dedupe.claim(h, f, m, n) },
        setTriageStart: (id, at) => principalMailboxStore.setTriageStart(id, at),
      };
    }
    return triageServicesCache;
  };
  // Mailbox sign-in readiness (#2361). Reads the Nylas key and region live on every call; a key or
  // region saved or changed after boot reads restart_required until one restart (R11), since the
  // mailboxes are served with the boot values. Curia's own sign-in may use the first key on a boot
  // that had none, since it restarts Curia (#2888). It asks Nylas, so it is a network call.
  const nylasSignInReadiness = (target: SignInTarget): Promise<NylasSignInReadiness> =>
    checkNylasSignIn({ ...nylasSignInReaders, appOrigin: config.appOrigin, boot: nylasBoot, target, logger });
  // Single-use mailbox sign-in links (#2361). The principal's address comes from their designated
  // primary verified email (read at mint time, so a change applies without a restart), never from a
  // model; the link is only minted while readiness holds.
  const mailboxSignInService = new MailboxSignInService({
    pool,
    logger,
    appOrigin: config.appOrigin,
    readiness: nylasSignInReadiness,
    principalEmails: () => ({
      primary: findPrimaryEmailIdentity(principalIdentities, principalPrimaryEmail.current)?.channelIdentifier ?? null,
      all: principalIdentities.filter((i) => i.channel === 'email').map((i) => i.channelIdentifier),
    }),
    // R8: an agent-minted Curia link only while Curia has no email account at all (enabled or not).
    hasCuriaMailbox: async () => (await emailAccountsRepo.list()).length > 0,
    // R9: no principal sign-in while the flat mailbox is served as the deferred-migration fallback.
    isFallbackActive: () => principalMailboxes.isFallbackActive(),
  });
  // The hosted-auth callback (#2361): exchanges the code with the live key and region, and writes
  // through the same registries as the console. The principal side needs the principal admin, so
  // in setup-required mode a principal sign-in is refused; Curia's own mailbox still works.
  const mailboxSignInCallback = (query: MailboxSignInCallbackQuery) => handleMailboxSignInCallback(query, {
    signIn: mailboxSignInService,
    readApiKey: nylasSignInReaders.readApiKey,
    readRegion: nylasSignInReaders.readRegion,
    boot: nylasBoot,
    appOrigin: config.appOrigin,
    makeClient: (apiKey, apiUri) => new NylasAppClient({ apiKey, apiUri, logger }),
    principalStore: principalMailboxStore,
    ...(principalMailboxAdmin ? { principalAdmin: principalMailboxAdmin } : {}),
    emailAccounts: emailAccountsRepo,
    secrets: secretsService,
    bus,
    // SIGTERM, as POST /api/system/restart does: shutdown() drains the email adapters before exit,
    // and the supervisor brings the process back with Curia's new mailbox.
    scheduleRestart: (delayMs) => {
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), delayMs);
    },
    // Curia's first mailbox turns the email channel on before that restart, so the restarted
    // Curia starts it with no second, manual restart (#2888). enable() re-checks the key and a
    // mailbox, read live.
    turnOnEmailChannel: async () => {
      const row = await channelRegistryRepo.getRow('email');
      if (row?.enabled) return;
      if (!row) await channelRegistryService.install('email', 'mailbox-signin');
      await channelRegistryService.enable('email', 'mailbox-signin');
    },
    logger,
  });
  // One info line at boot when sign-in is unavailable. Fire-and-forget: boot never waits on Nylas,
  // and an unreachable Nylas is a reason to report, not an error.
  void nylasSignInReadiness('principal').then((r) => {
    if (!r.ready) logger.info({ reason: r.reason }, `mailbox sign-in unavailable: ${r.reason}`);
  }).catch((err: unknown) => {
    logger.warn({ errName: err instanceof Error ? err.name : typeof err }, 'mailbox sign-in readiness check failed at boot');
  });
  // "Sign in as Curia" for Google Workspace (#2683). The three values are read from the vault
  // live, as the MCP loader reads them at spawn (vault only, no env fallback). A sign-in schedules
  // the same graceful restart as Curia's mailbox sign-in, so the google-workspace MCP server
  // starts (or restarts) with the new token.
  const googleWorkspaceSignIn = new GoogleWorkspaceSignInService({
    pool,
    logger,
    appOrigin: config.appOrigin,
    readSettings: async () => {
      const [email, clientId, clientSecret] = await Promise.all([
        secretsService.get(WORKSPACE_SECRET_KEYS.email),
        secretsService.get(WORKSPACE_SECRET_KEYS.clientId),
        secretsService.get(WORKSPACE_SECRET_KEYS.clientSecret),
      ]);
      return { email, clientId, clientSecret };
    },
    scheduleRestart: (delayMs) => {
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), delayMs);
    },
    // A new install enrols the server off (no keys at first boot) and nothing turns it on later.
    mcpServer: {
      isEnabled: async () => (await mcpRegistryService.enabledServerNames()).has(GOOGLE_WORKSPACE_MCP_SERVER),
      enable: async () => {
        const entry = (await mcpRegistryService.list()).find((e) => e.name === GOOGLE_WORKSPACE_MCP_SERVER);
        if (entry?.state === 'uninstalled') await mcpRegistryService.install(GOOGLE_WORKSPACE_MCP_SERVER, 'google_workspace_signin');
        await mcpRegistryService.enable(GOOGLE_WORKSPACE_MCP_SERVER, 'google_workspace_signin');
      },
    },
  });
  // The Setup checklist (#2358): one computation for the console's Setup page and the setup
  // agent's setup-status tool. The catalog stays with the setup skill; it is read once.
  const setupCatalogPath = path.resolve(import.meta.dirname, '../skills/setup/tools/setup-status/catalog.yaml');
  let setupCatalog: Promise<CatalogTask[]> | undefined;
  // Filled by the startup loop below as each adapter's start() returns, so a channel reads
  // running only once it can serve: an adapter that exists but has not started (boot still
  // awaiting email's first poll, or setup-required mode, which starts none) does not count.
  const startedChannels = new Set<RouteChannel | 'signal_calls'>();
  const setupCheckDeps: SetupCheckDeps = {
    state: () => readSetupState(pool, logger),
    principal: async () => {
      const p = await contactService.findContactBySystemRole('principal');
      return p ? { displayName: p.displayName, primaryEmail: p.primaryEmail, timezone: p.timezone } : null;
    },
    identityConfigured: () => isIdentityConfigured(pool),
    emailChannelStatus,
    // The checklist's sign-in task is the principal's mailbox (the Email & calendar step).
    nylasSignInReadiness: () => nylasSignInReadiness('principal'),
    googleWorkspaceSignIn: () => googleWorkspaceSignIn.status(),
    principalMailboxReady: () => healthService.principalMailboxReady(),
    channelStatus: async (channel) => {
      if (startedChannels.has(channel)) return 'running';
      const descriptor = CHANNEL_CATALOG.find((d) => d.name === channel);
      // Same rule as email (#2409): enabled and its Enable gate passes, but not started this boot.
      if (!descriptor || !((await channelRegistryRepo.getRow(channel))?.enabled ?? false)) return 'not_configured';
      return (await channelCredentialStatusFn(descriptor)).requiredResolvable ? 'restart_required' : 'not_configured';
    },
    principalHasIdentity: async (channel) => {
      // Read live, not from the boot snapshot: the Setup page adds these before the restart.
      const p = await contactService.findContactBySystemRole('principal');
      if (!p) return false;
      const identities = await contactService.getIdentitiesForContact(p.id);
      return identities.some((i) => i.channel === channel && i.verified && i.status === 'active');
    },
    phoneAppBlocker: () => {
      if (!config.appOrigin) return 'Set APP_ORIGIN to the https address of this Curia.';
      if (installabilityWarning(config.appOrigin)) return 'The Curia app needs Curia on an https address with a real hostname.';
      return vapidSetup.configured ? null : 'Push notifications are not set up on this server.';
    },
    // Read at call time: the bridge is assigned later in boot, and is only built when calls can work.
    signalCalls: () => (!config.signalVoiceCallsEnabled ? 'disabled' : startedChannels.has('signal_calls') ? 'ready' : 'not_wired'),
    secretPresent: async (name) => (await secretsService.get(name)) !== null || !!process.env[name.toUpperCase()],
    browserReady: () => browserService?.browserContext != null,
    livekitProbe: () => probeLiveKit({ getSecret: (n) => secretsService.get(n), managementUrl: config.voiceLivekitManagementUrl, logger }),
    voiceCalls: () => {
      const model = config.voiceModel ?? modelRouter.resolve('fast').model;
      return modelRegistry.getProvider(model) === 'bedrock' ? 'bedrock' : 'available';
    },
    speechProviders: async () => {
      const [sttRaw, ttsRaw, deepgramKey, cartesiaKey, voice, previous] = await Promise.all([
        secretsService.get('channel.voice.stt_provider'),
        secretsService.get('channel.voice.tts_provider'),
        secretsService.get('channel.voice.deepgram_api_key'),
        secretsService.get('channel.voice.cartesia_api_key'),
        secretsService.get('channel.voice.tts_voice'),
        secretsService.get('channel.voice.cartesia_voice_id'),
      ]);
      const deepgram = Boolean(deepgramKey?.trim());
      const cartesia = Boolean(cartesiaKey?.trim());
      // The saved choice, not this boot's. A switch on the Voice step counts
      // before the restart. A Pocket name does not satisfy Cartesia: it would
      // be sent as a voice id and the call would fail.
      const selection = resolveSpeechSelection({
        sttProvider: sttRaw ?? undefined,
        ttsProvider: ttsRaw ?? undefined,
        deepgramConfigured: deepgram,
        cartesiaConfigured: cartesia,
      });
      const voiceKey = selection.tts === 'local' || voiceForProvider('cartesia', {
        ttsVoice: voice,
        cartesiaVoiceId: previous,
      }) !== undefined;
      const local = selection.stt === 'local' || selection.tts === 'local';
      return {
        stt: selection.stt,
        tts: selection.tts,
        service: local ? await checkSpeech(config.speechServiceUrl ?? DEFAULT_SPEECH_SERVICE_URL, logger) : null,
        deepgramKey: deepgram,
        cartesiaKey: cartesia,
        voiceKey,
      };
    },
    logger,
  };
  const setupChecklist = async (): Promise<SetupChecklist> => {
    // A failed read is not cached, so a fixed file is picked up on the next call.
    setupCatalog ??= loadCatalog(setupCatalogPath).catch((err: unknown) => {
      setupCatalog = undefined;
      throw err;
    });
    return evaluateChecklist(await setupCatalog, setupCheckDeps);
  };
  const executionLayer =new ExecutionLayer(toolRegistry, logger, { triageServices, bus, agentRegistry, contactService, outboundGateway, schedulerService, entityMemory, agentPersona, calendarRouter, entityContextAssembler, agentContactId: agentIdentityContactId, autonomyService, secretsService, principalMailboxes, cardUseRepo, cardUseService, officeIdentityService, browserService, bullpenService, approvalTrigger, escalationJudge, sendEvidence, actionLogRepo, approvalDelivery, auditLogRepo, diagnosticsRepo, taskRepo, workingDocsRepo, voiceSessions: voiceSessionStore, setupChecklist, mailboxSignIn: mailboxSignInService, curiaEmailAddresses, confidencePipeline, tempFileStore, infraLlmService, outboundContextService, taskOutreach, disclosureDecisions, exportControlService, timezone: config.timezone, selfEmail: resolvedEmailAccounts[0]?.selfEmail, selfEmails: resolvedEmailAccounts.map(a => a.selfEmail), skillOutputMaxLength: yamlConfig.skillOutput?.maxLength, skillOutputSaveThreshold: yamlConfig.skillOutput?.saveThreshold, skillOutputInlineMaxLength: yamlConfig.skillOutput?.inlineMaxLength, defaultDelegateTimeoutMs: yamlConfig.delegate?.defaultTimeoutMs, appOrigin: config.appOrigin, httpPort: config.httpPort, bypassLadder, resumableCeilings: resolveTasksConfig(yamlConfig.tasks).resumableCeilings, principalIdentities, sensitivityClassifier, skillRegistry, verification: verificationRuntime, turnActivity,       ...(lateDeliveryConfig.enabled ? { openDelegationLookup: {
    findInFlight: (targetAgent: string, originConversationId: string) =>
      findInFlightPendingDelegation(pool, { targetAgent, originConversationId }),
    acquireRunning: (params: Parameters<typeof acquireRunningDelegation>[1]) =>
      acquireRunningDelegation(pool, params),
    releaseRunning: (delegateEventId: string) => releaseRunningDelegation(pool, delegateEventId),
  } } : {}) });

  // Two-pass agent registration (src/startup/agent-assembly.ts, shared with the
  // test-mode stack and the render script — #1966):
  // Pass 1: Register all agents in the registry so specialistSummary() is complete
  //         before the Coordinator's system prompt is interpolated.
  // Pass 2: Assemble and start an AgentRuntime per agent (below).
  try {
    registerAgentRoster(agentRegistry, agentConfigs);
  } catch (err) {
    logger.fatal({ err }, 'Failed during agent registration');
    process.exit(1);
  }
  // Installed but not loaded: delegate names these as switched off, not unknown (#2885).
  agentRegistry.markNotRunning(agentDiscovery.filter((d) => !enabledAgentNames.has(d.name)).map((d) => d.name));

  // Inventory, not a misconfiguration: these specialists inherit the floor on
  // purpose. info so a healthy boot does not train operators to ignore the
  // below-floor warn underneath. (#1857)
  const missingDurationHint = agentRegistry.specialistsWithoutDurationHint();
  if (missingDurationHint.length > 0) {
    logger.info(
      { agents: missingDurationHint },
      missingDurationHintWarning(missingDurationHint),
    );
  }
  // curia-deploy pins 240000 in local.yaml, which shadows the shipped 450s floor.
  // Say so at boot — otherwise that override keeps timing out healthy specialists.
  if (isDelegateDefaultBelowFloor(yamlConfig.delegate?.defaultTimeoutMs)) {
    const configured = yamlConfig.delegate?.defaultTimeoutMs;
    logger.warn(
      {
        defaultTimeoutMs: configured ?? null,
        floorMs: DELEGATE_DEFAULT_TIMEOUT_FLOOR_MS,
      },
      `delegate.defaultTimeoutMs (${configured === undefined ? 'unset' : String(configured)}) is below the pooled-p99 floor (${DELEGATE_DEFAULT_TIMEOUT_FLOOR_MS}ms) — specialists without expected_duration_seconds will time out healthy runs`,
    );
  }

  // After pass-1 registration and before scheduler.start(). The registry holds
  // enabled agents only (agentConfigs is filtered by enabledAgentNames) and has
  // no unregister, so this predicate is fixed for the process lifetime. The bus
  // is constructed before the registry exists, which is why this is a setter
  // rather than a constructor argument. (#1898)
  bus.setAgentOwner((agentId) => agentRegistry.has(agentId));

  // Cross-validate allowed_callers in skill manifests against known agent names.
  // Must run after both skills and agents are loaded. Unknown names → hard fail.
  try {
    // Parsed configs only (enabled + disabled). A filename stem whose YAML failed
    // to parse is not a loaded agent — naming it must say the config is unparseable. (#1898)
    const knownAgentNames = new Set(
      agentDiscovery.filter(d => d.config !== null).map(d => d.name),
    );
    const unparseableAgents = new Map(
      agentDiscovery
        .filter(d => d.config === null)
        .map(d => [d.name, d.error ?? 'config failed to parse'] as const),
    );
    validateAllowedCallers(toolRegistry, knownAgentNames, unparseableAgents);
  } catch (err) {
    logger.fatal({ err }, 'allowed_callers validation failed — fix skill manifests');
    process.exit(1);
  }

  // Which agents pin each skill bundle. Read from agent manifests on disk so the
  // registry UI can flag a bundle that an agent depends on but which is not enabled —
  // the condition that silently stripped ceo-inbox's 14 tools for a month (#1724).
  const pinnedByBundle = collectPinnedByBundle(
    agentDiscovery.map(agent => ({
      name: agent.name,
      pinnedSkills: agent.config ? (agent.config.pinned_skills ?? []) : null,
      parseError: agent.error,
    })),
    logger,
  );

  // RegistryService backs the /api/registry/* routes. Seed it with the discovery
  // captured above so the UI can show uninstalled/ghost/error items, not just enabled.
  const registryService = new RegistryService(
    toolRegistryRepo,
    agentRegistryRepo,
    toolDiscovery as unknown as Discovery[],
    agentDiscovery.map(d => ({
      name: d.name,
      metadata: d.config
        ? {
            name: d.config.name,
            description: d.config.description ?? d.config.name,
            version: d.config.version ?? '0.0.0',
            role: d.config.role,
            modelTier: d.config.model?.tier,
            // Raw pinned_skills, unfiltered — the console cross-references this against
            // each bundle's members to warn before a disable strips a directly-pinned tool.
            pinnedTools: d.config.pinned_skills ?? [],
          }
        : null,
      error: d.error,
    })),
    // PR2 (#939): backs the install/enable secrets gate — a tool declaring
    // install.requires_secrets can't go live until those keys exist in the vault.
    secretsService,
    skillRegistryRepo,
    skillBundleDiscovery.map(d => ({
      name: d.name,
      metadata: d.metadata
        ? {
            name: d.metadata.name,
            description: d.metadata.description,
            version: d.metadata.version,
            tools: d.metadata.tools,
            pinnedBy: pinnedByBundle.get(d.name) ?? [],
          }
        : null,
      error: d.error,
    })),
    new BundleCascadeRepo(pool, logger),
  );

  // Wire skill-declared key names into McpRegistryService so uninstall
  // doesn't delete vault keys still needed by local skills, and so its status never previews them.
  // A tool's runtime `secrets` (read through ctx.secret()) count too, not only its install block.
  skillDeclaredKeys = [
    ...new Set([
      ...registryService.declaredSecretNames(),
      ...toolDiscovery.flatMap(d => d.manifest?.secrets ?? []),
    ]),
  ];

  // Secret-capture service (#971) — mints one-time tokens for agent-initiated secret
  // capture and redeems submitted values into the vault. Shared by the public HTTP routes
  // and the two capture skills. The system-name allowlist is a live thunk: declared skill
  // secrets ∪ channel credential keys ∪ the flat principal-mailbox keys (per-mailbox grants go through the
  // principal-mailboxes routes, which validate the grant, so they are not capturable), reusing RegistryService's exact logic + the vault
  // route's CHANNEL_CREDENTIAL_KEYS so there's a single source of truth for writable names.
  const secretCaptureService = new SecretCaptureService(pool, secretsService, {
    getAllowedSystemNames: () =>
      new Set([...registryService.declaredSecretNames(), ...channelCredentialKeys(), ...principalMailboxKeys()]),
    // The flat keys are retired (#2475): refused, as in the vault routes, except the address while
    // the deferred-migration fallback still serves it. The flat grant never (SEC-L3): only the
    // operator's vault PUT writes it.
    refuseSystemName: (name) => capturedFlatKeyRefusal(name, () => principalMailboxes.isFallbackActive()),
    logger,
  });
  // Injected after construction because the ExecutionLayer is created before registryService
  // (which the allowlist thunk depends on). Mirrors setAgentContactId's post-hoc injection.
  executionLayer.setSecretCaptureService(secretCaptureService);

  // Starting onboarding (#2360). The triage hold is written to triageConfig, the store the
  // inbox heartbeat reads it from. Built here, after registryService, and handed to the
  // ExecutionLayer for the onboarding skill's tools.
  // One state lock for the process: every read-modify-write of the onboarding run state takes it.
  const onboardingStateLock = createOnboardingStateLock(pool, logger);
  // Operator notices (#2710): one seam, bound here to the outbound gateway. The subscribers, the
  // watcher and the onboarding-progress tool all send through it, so each of the four onboarding
  // events reaches the operator by the one system-notice path.
  const operatorNotifier = createOperatorNotifier({
    taskRepo,
    logger,
    ...(outboundGateway ? { gateway: outboundGateway } : {}),
    ...(config.appOrigin ? { appOrigin: config.appOrigin } : {}),
  });
  // Curia's own addresses, boot accounts and any added since (as the inbox filter reads them).
  // The deep dive's backfill and the first conversation's suggested people share it.
  const officeAddresses = async (): Promise<string[]> => [
    ...resolvedEmailAccounts.map((a) => a.selfEmail),
    ...(await curiaEmailAddresses()),
  ];
  // The deep dive (#2362): one slow read of the principal's mail and calendar history, started on
  // Start or a mailbox connect during onboarding, resumed by the watcher and at boot.
  const deepDive: DeepDiveService = new DeepDiveService({
    configStore: triageConfig,
    stateLock: onboardingStateLock,
    mailboxes: principalMailboxes,
    workingDocsRepo,
    taskRepo,
    contactService,
    officeAddresses,
    // The backfill's knowledge-graph edges (#2885); none without a knowledge graph.
    ...(entityMemory ? {
      graph: {
        entityMemory,
        principalNodeId: async () => (await contactService.findContactBySystemRole('principal'))?.kgNodeId ?? null,
      },
    } : {}),
    // onboardingService is built below with this service; the hand-off only calls it at run time.
    onboardingService: { openSession: (parent, sessionId) => onboardingService.openSession(parent, sessionId) },
    scheduler: schedulerService,
    // Drafting calls the powerful tier through the same router and telemetry InfraLlmService uses.
    providerRouter: infraLlmRouter,
    modelRouter,
    bus,
    estimateCost: estimateCostUsd,
    modelRegistry,
    officeIdentity: officeIdentityService,
    readWorkingHours: async () => {
      const principal = await contactService.findContactBySystemRole('principal');
      return principal?.kgNodeId ? readWorkingHoursFact(pool, principal.kgNodeId) : null;
    },
    timezone: principalHomeTz,
    logger,
    notifyOperator: operatorNotifier,
  });
  const onboardingService: OnboardingService = new OnboardingService({
    pool,
    taskRepo,
    registry: registryService,
    scheduler: schedulerService,
    configStore: triageConfig,
    stateLock: onboardingStateLock,
    workingDocsRepo,
    officeAddresses,
    primaryOutboundAddress: () => resolvedEmailAccounts[0]?.selfEmail,
    // Where the reference-doc email goes: what the `principal` alias resolves to, not any connected mailbox.
    principalRecipientAddresses: async () => {
      const to = principalNotificationEmail();
      return to ? [to] : principalMailboxes.addresses();
    },
    principalName: async () => (await contactService.findContactBySystemRole('principal'))?.displayName ?? null,
    principalContactId: async () => (await contactService.findContactBySystemRole('principal'))?.id ?? null,
    principalHasIdentity: setupCheckDeps.principalHasIdentity,
    appOrigin: config.appOrigin,
    scheduleProcessExit,
    // Agents and skill bundles load only at boot: what this process lacks needs a restart.
    loadedAtBoot: (kind, name) =>
      kind === 'agent' ? agentRegistry.has(name) : kind === 'skill' ? skillRegistry.get(name) !== undefined : false,
    // triageConfig is in memory when the knowledge graph is off: Start is refused then.
    persistentStore: entityMemory !== undefined,
    logger,
    operatorNotifier,
    deepDive,
    hasPrincipalMailbox: async () => (await principalMailboxes.list()).length > 0,
  });
  executionLayer.setOnboardingService(onboardingService);
  // The deep-dive-run tool: the principal's explicit re-run, during onboarding or after it.
  executionLayer.setDeepDiveService(deepDive);
  const onboardingTurnContext = createOnboardingTurnContext({ taskRepo, configStore: triageConfig, stateLock: onboardingStateLock, logger });
  onboardingTurnContextForVoice = onboardingTurnContext;

  // Agents that pin a skill with heartbeat: true — read by the BacklogHeartbeat to
  // know which source_agent_ids it may wake (and as the fallback target list).
  const taskManagementAgents = new Set<string>();

  // Pass 2: assemble each agent (pins, SKILL.md, interpolation, model binding,
  // coordinator-only blocks) and start its runtime. All of that lives in
  // assembleAgent() so smoke, scenarios and the render script get the same agents.
  // `browserService` is a reassigned `let`; the liveness closure needs a stable binding.
  const assemblyBrowserService = browserService;
  // The contact row is enough for title, organisation, role and correspondence counts.
  // Facts and the sent-mail fill need the knowledge graph; without it the block
  // still renders and says the two notes are not stated (#2753).
  const recipientContext = new RecipientContextAssembler({
    contactService,
    ...(entityMemory ? { entityMemory } : {}),
    principalContactId: principalContact?.id ?? null,
    logger,
    infraLlm: infraLlmService,
    mailboxes: principalMailboxes,
    timezone: config.timezone,
  });
  // Who a send or draft call is addressed to, so one written without the recipient
  // block is held once and redrafted with it.
  // A reply that names no account uses the first one; the turn's message and the log count only for it.
  const primaryEmailAccountId = resolvedEmailAccounts[0]?.name;
  const sendRecipients = new SendRecipientResolver({
    contactService,
    principalContactId: principalContact?.id ?? null,
    logger,
    ...(primaryEmailAccountId
      ? { primaryAccountId: primaryEmailAccountId, inboundSender: createInboundSenderLookup(pool, primaryEmailAccountId) }
      : {}),
    selfEmails: resolvedEmailAccounts.map(a => a.selfEmail),
    // No gateway (setup-required mode): no email skill can run, so there is nothing to read.
    ...(outboundGateway
      ? { curiaMessage: (messageId: string, account?: string) => outboundGateway.getEmailMessage(messageId, account) }
      : {}),
    mailboxes: principalMailboxes,
  });
  const assemblyContext: AgentAssemblyContext = {
    logger,
    bus,
    toolRegistry,
    skillRegistry,
    agentRegistry,
    models: { modelRouter, modelRegistry, providerRegistry },
    executionLayer,
    memory,
    entityMemory,
    estimateCostUsd,
    autonomyService,
    officeIdentityService,
    securityContextBlock,
    timezone: config.timezone,
    // Email: the first account's address for agent context injection. The numbers are
    // gated on channelShouldStart like the outbound clients, so a disabled channel's
    // number is never advertised. Signal and SMS are separate fields: SMS can run on
    // a different number (Telnyx DID) from the Signal account.
    channelAccounts: {
      email: resolvedEmailAccounts[0]?.selfEmail,
      signal: registryGatedOutbound.signalPhoneNumber,
      sms: channelShouldStart.has('sms') ? config.smsFromNumber : undefined,
    },
    selfEmails: resolvedEmailAccounts.map(a => a.selfEmail),
    // Shared hot-reload array/holder (#1514) — passed by reference.
    principalIdentities,
    recipientContext,
    sendRecipients,
    principalPrimaryEmail,
    principalProfile,
    agentContactId: agentIdentityContactId,
    principalContactId: principalContact?.id,
    // Delegated sign-in verifications (#2017): coordinator and ceo-inbox get the live list
    // injected per turn. A session is alive while the browser service still holds it.
    verification: verificationRuntime,
    browserSessionAlive: assemblyBrowserService
      ? (sessionId: string) => assemblyBrowserService.getSession(sessionId) !== undefined
      : undefined,
    // Declared /shared/ documents and config keys, read fresh every turn (#2338).
    pinnedContextReader: createPinnedContextReader({
      workingDocsRepo,
      entityMemory,
      logger,
      warnChars: yamlConfig.documentWorkspace?.pinnedContextWarnChars,
    }),
    defaultDelegateTimeoutMs: yamlConfig.delegate?.defaultTimeoutMs,
    lateDelivery: {
      enabled: lateDeliveryConfig.enabled,
      ttlMinutes: lateDeliveryConfig.ttlMinutes,
      sweepIntervalMinutes: lateDeliveryConfig.sweepIntervalMinutes,
    },
    bullpenService,
    conversationEntities,
    conversationActiveSkills: new PgConversationActiveSkillsStore(pool, logger, {
      idleTtlMs: conversationActiveSkillsIdleTtlMs(
        (yamlConfig as { conversationActiveSkills?: { idleTtlHours?: number } })
          .conversationActiveSkills?.idleTtlHours,
      ),
      cap: (() => {
        const cap = (yamlConfig as { conversationActiveSkills?: { cap?: number } })
          .conversationActiveSkills?.cap;
        return typeof cap === 'number' && cap > 0 ? cap : CONVERSATION_ACTIVE_SKILLS_CAP;
      })(),
    }),
    workingDocsRepo,
    taskRepo,
    turnLanes,
    turnActivity,
    principalReach: async (tools) => {
      const configured = configuredReachChannels({
        clients: {
          signal: !!(registryGatedOutbound.signalClient && registryGatedOutbound.signalPhoneNumber),
          sms: !!registryGatedOutbound.smsClient,
          slack: !!registryGatedOutbound.slackClient,
          email: (registryGatedOutbound.nylasClients?.size ?? 0) > 0,
        },
        principalIdentities,
        principalPrimaryEmail: principalPrimaryEmail.current,
        webReachable: await webPush.reachableNow(),
      });
      const channels = reachChannelsFor(tools, new Set(configured));
      if (channels.length === 0) return null;
      return { channels };
    },
  };
  for (const agentConfig of agentConfigs) {
    let assembled: AssembledAgent;
    try {
      assembled = assembleAgent(agentConfig, assemblyContext);
    } catch (err) {
      logger.fatal(
        { err, agent: agentConfig.name, ...(err instanceof AgentAssemblyError ? err.details : {}) },
        'Agent assembly failed',
      );
      process.exit(1);
    }
    if (assembled.pinResolution.heartbeatEligible) {
      taskManagementAgents.add(agentConfig.name);
    }

    // Onboarding context for live principal turns (#2360): the coordinator only.
    new AgentRuntime(
      agentConfig.name === 'coordinator'
        ? { ...assembled.runtimeConfig, onboardingTurnContext }
        : assembled.runtimeConfig,
    ).register();

    if (assembled.toolDefs.length > 0) {
      logger.info({ agent: agentConfig.name, skills: assembled.toolDefs.map(d => d.name) }, 'Agent tools configured');
    }
  }

  // Verify we have a coordinator — the system requires exactly one.
  if (!agentRegistry.has('coordinator')) {
    logger.fatal('No coordinator agent found in agents/ directory');
    process.exit(1);
  }

  // Wire coordinator tools into VoiceRuntime so spoken turns can invoke skills
  // (#1414 AC6). ExecutionLayer still enforces autonomy / outbound gates.
  // Only advertise tools when the resolved voice model declares `tools` (#1553).
  {
    const runtime = voiceAdapter?.getRuntime();
    if (runtime) {
      const resolvedVoiceModel = config.voiceModel ?? modelRouter.resolve('fast').model;
      const voiceModelCaps = modelRegistry.getModel(resolvedVoiceModel)?.capabilities ?? [];
      if (!voiceModelCaps.includes('tools')) {
        logger.warn(
          { voiceModel: resolvedVoiceModel },
          'Voice runtime started without tool wiring — resolved model lacks tools capability',
        );
      } else {
      // Voice's own tool list (#1968), not the coordinator's pin set: those 73
      // definitions rode every spoken round. It includes the voice-only async
      // off-ramp (#1614 / ADR-038), which is NOT a coordinator pin — the
      // coordinator is the async destination and must not advertise it.
      // Voice-only spoken phrasing on shared tools (#2379).
      const voiceToolDefs = withVoiceSpokenNotes(toolRegistry.toToolDefinitions([...VOICE_TOOL_NAMES]));
      const missingVoiceTools = VOICE_TOOL_NAMES.filter(name => !voiceToolDefs.some(d => d.name === name));
      if (missingVoiceTools.length > 0) {
        logger.warn({ missingVoiceTools }, 'Voice tools not registered; spoken turns run without them');
      }
      runtime.configureTools({
        resolveVoiceTools: () => voiceToolDefs,
        // Coordinator context providers for spoken-turn brain parity (#1551).
        // Per-turn closures so identity hot-reloads take effect on the next
        // spoken turn, same as AgentRuntime's preamble injection.
        identityBlock: () => officeIdentityService.compileSystemPromptBlock(),
        // Roster gated on actual specialists so the delegation guidance never
        // ships alongside a "No specialist agents..." placeholder.
        specialistRoster: () =>
          agentRegistry.listSpecialists().length > 0 ? agentRegistry.specialistSummary() : null,
        invokeTool: async (call, ctx) => {
          // Use the per-session resolved caller from VoiceCallerContext (#1598).
          // liveTurn and originator come from the shared stampOriginator derivation —
          // one source of truth for the elevated gate instead of the prior literals.
          const { caller: sessionCaller } = ctx;
          // CallerContext.role is a job role ('ceo', 'cfo', …), not systemRole.
          // Prefer the resolved senderContext.role when available.
          const executionCaller = {
            contactId: sessionCaller.originator.contactId,
            role: sessionCaller.senderContext.resolved
              ? sessionCaller.senderContext.role
              : null,
            channel: 'voice',
          };
          // Identifier provenance (#2061): the caller's spoken turns are stored under the
          // coordinator in this conversation, as a text turn's are.
          const identifierSources = createIdentifierSources({
            index: sharedIdentifierSourceIndex,
            sourceConversation: ctx.conversationId,
            personTurns: { conversationId: ctx.conversationId, agentId: 'coordinator' },
            memory,
            logger,
          });
          // Before the call, as a text turn does (#2498): fail closed when unrecorded.
          let provenanceBefore: ProvenanceRecording | null = null;
          try {
            provenanceBefore = recordAgentInputBeforeCall(executionLayer, sharedIdentifierSourceIndex, ctx.conversationId, call.name, call.input);
          } catch (err) {
            logger.warn({ err, toolName: call.name }, 'identifier provenance: could not record voice agent input — result will not count as a source');
          }
          // tool.invoke / tool.result around the call, as a text turn records them (#1968).
          const result = await invokeVoiceToolAudited({
            bus,
            call,
            conversationId: ctx.conversationId,
            sessionId: ctx.sessionId,
            turnEventId: ctx.turnEventId,
            invoke: (invokeEventId) => executionLayer.invoke(call.name, call.input, executionCaller, {
              agentId: 'coordinator',
              channelId: 'voice',
              conversationId: ctx.conversationId,
              taskEventId: ctx.sessionId,
              parentEventId: invokeEventId,
              liveTurn: sessionCaller.liveTurn,
              turnDateResolveResults: ctx.turnDateResolveResults,
              taskMetadata: {
                originator: sessionCaller.originator,
                voiceSessionId: ctx.sessionId,
              },
              identifierSources,
              // Only the hand-off waits on the call; a cancelled turn ends that wait and its
              // reply is forwarded instead (#2428). Other tools keep their own timing.
              ...(call.name === 'async-offramp' && ctx.signal ? { inputSignal: ctx.signal } : {}),
            }),
          });
          // The call's action record (#2922), as a text turn builds it (#2914): from the
          // input with tracked sign-in codes scrubbed, since only the execution layer's copy was (#2017).
          // A hand-off result the execution layer's size cap collapsed to a truncated string has lost
          // its status and its action lines: record it as still running, never as done.
          const recorded = call.name === 'async-offramp' && result.success && typeof result.data === 'string'
            ? { success: true, data: { accepted: true, mode: 'now', still_working: true } }
            : result;
          const actionLine = turnActionLine(call.name, verificationRuntime.tracker.scrubDeep(call.input), recorded) ?? undefined;
          if (result.success) {
            const data = result.data;
            try {
              if (provenanceBefore) {
                recordSourceAfterCall(executionLayer, sharedIdentifierSourceIndex, ctx.conversationId, call.name, call.input, data, provenanceBefore);
              }
            } catch (err) {
              logger.warn({ err, toolName: call.name }, 'identifier provenance: could not record a voice source-tool result');
            }
            // The coordinator's action record is the system's, not the spoken model's: it can
            // hold ids, paths and recipients the spoken result leaves out, and the bridge also
            // serves non-principal callers. Record each line, then keep `actions` out of `content`.
            let spoken = data;
            const coordinatorLines: string[] = [];
            if (call.name === 'async-offramp' && data !== null && typeof data === 'object' && !Array.isArray(data)) {
              const { actions, ...rest } = data as Record<string, unknown>;
              spoken = rest;
              if (Array.isArray(actions)) {
                for (const line of actions) {
                  if (typeof line !== 'string') continue;
                  const clean = sanitizeActionText(verificationRuntime.tracker.scrubDeep(line));
                  if (clean) coordinatorLines.push(`coordinator did: ${clean}`);
                }
              }
            }
            const content = typeof spoken === 'string'
              ? spoken
              : JSON.stringify(spoken ?? { ok: true });
            return {
              content,
              ...(actionLine && { actionLine }),
              ...(coordinatorLines.length > 0 && { moreActionLines: coordinatorLines }),
            };
          }
          return {
            content: result.error ?? `Tool '${call.name}' failed`,
            is_error: true,
            ...(actionLine && { actionLine }),
          };
        },
      });
      }
    }
  }

  // Load declarative schedules from agent YAML configs and start the scheduler loop.
  // Runs after agent registration so all agents are known when jobs are upserted.
  await scheduler.loadDeclarativeJobs(agentConfigs);
  // Recover any jobs left stuck in 'running' from a prior crash before the
  // poll loop starts. This handles the "crash between claim and dispatch" failure mode.
  // Non-fatal: a transient DB error here should not crash startup since the watchdog
  // will retry the same recovery in 5 minutes.
  try {
    await scheduler.recoverStuckJobs();
  } catch (err) {
    // Non-fatal: watchdog will retry in 5 minutes.
    logger.error({ err }, 'Startup stuck-job recovery failed — watchdog will retry in 5 minutes');
  }
  // Autonomous task execution: the deterministic hourly heartbeat that wakes idle/stale
  // tasks. Reads the tasks table, writes one-shot scheduled_jobs rows; the scheduler
  // dispatches them. See docs/specs/19-tasks-and-backlog.md §5 The BacklogHeartbeat.
  const tasksConfig = resolveTasksConfig(yamlConfig.tasks);
  const backlogHeartbeat = new BacklogHeartbeat({
    pool,
    logger,
    schedulerService,
    eligibleAgents: taskManagementAgents,
    intervalMinutes: tasksConfig.heartbeatIntervalMinutes,
    maxWakesPerTick: tasksConfig.heartbeatMaxWakesPerTick,
    idleThresholdHours: tasksConfig.idleThresholdHours,
    staleWaitThresholdHours: tasksConfig.staleWaitThresholdHours,
  });

  backlogHeartbeat.start();

  // Inbox heartbeat (#2475, D4): replaces ceo-inbox's hourly triage cron. Code only, no model
  // call: every 15 minutes it wakes ceo-inbox only when a due mailbox has unread mail. It runs
  // with or without the knowledge graph (triageConfig falls back to memory, R67); not in
  // setup-required mode (no principal mailbox is connected yet). Its health shows as
  // principal_mailbox_triage.
  // Drains the old cron flow created would run beside the heartbeat's own (BR-C2): close them
  // once, before the first tick. Idempotent, so it runs every boot.
  if (agentRegistry.has('ceo-inbox')) {
    try {
      await closeLegacyInboxDrains(taskRepo, logger);
    } catch (err) {
      logger.error({ err }, 'Could not close legacy inbox-drain tasks; one may run beside the heartbeat drain until the next boot');
    }
  }
  // Periodic play suggestions (#2875): one long-lived coordinator task per instance, seeded once.
  // Fail-open: without it Curia only stops suggesting plays, so boot carries on and retries next boot.
  if (agentRegistry.has('coordinator')) {
    try {
      await ensurePlaySuggestionsTask(taskRepo, logger);
    } catch (err) {
      logger.error({ err }, 'Could not seed the play-suggestions task; retrying on the next boot');
    }
  }
  let inboxHeartbeat: InboxHeartbeat | undefined;
  if (!setupRequiredAtBoot && agentRegistry.has('ceo-inbox')) {
    inboxHeartbeat = new InboxHeartbeat({
      mailboxes: principalMailboxes,
      // Read per tick so a console edit takes effect without a restart.
      cadences: readCadences,
      state: triageState,
      // One cheap first-page list per due mailbox, kept by the triage list's own rule (BR-I3):
      // Curia's own unread mail is never triaged, so it must not wake a model run either.
      hasUnreadSince: unreadCandidateProbe({
        client: (mailboxId) => principalMailboxes.gatewayClient(mailboxId),
        curiaEmails: async () => {
          const boot = resolvedEmailAccounts.map((a) => a.selfEmail.toLowerCase());
          try {
            return new Set([...boot, ...(await curiaEmailAddresses()).map((e) => e.toLowerCase())]);
          } catch (err) {
            logger.warn({ err }, 'InboxHeartbeat: email accounts lookup failed; probing with the addresses from startup');
            return new Set(boot);
          }
        },
        logger,
      }),
      taskRepo,
      scheduler: schedulerService,
      tz: triageTz,
      logger,
      // Onboarding triage hold (#2360). A missing key is no hold. triageConfig is the config store,
      // or an in-memory stand-in when the knowledge graph is off; onboarding refuses to start then
      // (no_persistent_store), so the stand-in never holds a hold that a restart would drop.
      held: () => isTriageHeld(triageConfig, logger),
      sweepDedupe: () => triageDedupe.sweep(),
      sentObserveFailing: async (ids) => {
        const failing: string[] = [];
        for (const id of ids) {
          const n = Number((await triageConfig.get(TRIAGE_NAMESPACE, sentObserveFailedRunsKey(id))) ?? '0') || 0;
          if (n >= SENT_OBSERVE_FAILED_RUNS_LIMIT) failing.push(id);
        }
        return failing;
      },
      // The sent pass runs as two direct skill calls, no agent turn (#2960).
      runSentPass: makeRunSentPass(executionLayer, logger),
      runSentCompletion: makeRunSentCompletion(executionLayer, logger),
      // One email a day when triage pauses at the ceiling (R67); the same path as the outage alert.
      notifyCeiling: async (batches) => {
        // The gateway resolves the address and checks that an adapter can deliver it, returning
        // false when not, so the heartbeat retries rather than reporting a notice nobody got
        // (#2710). Asking first keeps a hopeless retry from writing an audit row every minute.
        if (!outboundGateway || !outboundGateway.canDeliverNotifications()) return false;
        return outboundGateway.sendNotification({
          notificationType: 'inbox_triage_paused',
          subject: 'Curia paused inbox triage for today',
          body: [
            `Curia triaged ${batches} batches of your mail today, its daily limit, so it has stopped until midnight.`,
            '',
            'Unread mail waits in your inbox and is triaged from midnight. A sudden flood of mail is the usual cause.',
          ].join('\n'),
        });
      },
    });
    inboxHeartbeat.start();
    const hb = inboxHeartbeat;
    inboxTriageHealthRef.current = () => hb.health();
  } else {
    logger.warn({ setupRequired: setupRequiredAtBoot, ceoInbox: agentRegistry.has('ceo-inbox') }, 'Inbox heartbeat NOT started: principal inbox triage is off until restart');
  }

  const resumableContinuationSubscriber = new ResumableContinuationSubscriber({
    pool,
    bus,
    logger,
    schedulerService,
    taskRepo,
    eligibleAgents: taskManagementAgents,
    continuationDelaySeconds: tasksConfig.resumableContinuationSeconds,
    resumableCeilings: tasksConfig.resumableCeilings,
  });
  resumableContinuationSubscriber.start();

  const planFrontierSubscriber = new PlanFrontierSubscriber({
    pool,
    bus,
    logger,
    schedulerService,
    taskRepo,
    eligibleAgents: taskManagementAgents,
    continuationDelaySeconds: tasksConfig.resumableContinuationSeconds,
    resumableCeilings: tasksConfig.resumableCeilings,
  });
  planFrontierSubscriber.start();

  // A task that ends closes the agendas it owns (#2918).
  new AgendaOwnerCloser({ bus, logger, store: agendaStore }).start();

  // The Google OAuth client id on the Nylas Google connector, read with the live key; undefined when
  // unknown. Shared by the onboarding blocked-sign-in notice and the sign-in resume subscriber.
  const googleOAuthClientId = async (): Promise<string | undefined> => {
    const apiKey = await nylasSignInReaders.readApiKey();
    if (!apiKey) return undefined;
    const apiUri = nylasApiUri(await nylasSignInReaders.readRegion());
    const connectors = await new NylasAppClient({ apiKey, apiUri, logger }).listConnectors();
    return connectors.find((c) => c.provider === 'google')?.clientId;
  };

  // Onboarding (#2360): pairing, mailbox connection and blocked sign-ins wake the onboarding program.
  new OnboardingSubscribers({
    bus,
    taskRepo,
    scheduler: schedulerService,
    configStore: triageConfig,
    stateLock: onboardingStateLock,
    logger,
    notifyOperator: operatorNotifier,
    googleClientId: googleOAuthClientId,
    deepDive,
  }).start();

  // Onboarding watcher (#2360): greeting follow-ups, the idle nudge and the expired-invitation notice.
  // A tick with no open onboarding task is one query, so installs that never onboard see nothing.
  const onboardingWatcher = new OnboardingWatcher({
    taskRepo,
    scheduler: schedulerService,
    configStore: triageConfig,
    stateLock: onboardingStateLock,
    logger,
    notifyOperator: operatorNotifier,
    readInvitation: () => readCurrentInvitationTiming(pool),
    nextSessionBooked: (taskId, now) =>
      isNextSessionBooked({ pool, listPendingAgendas: (at) => agendaStore.listPending(at) }, taskId, now),
    deepDive,
  });

  // Agendas tied to a calendar event follow it (#2360): moved, cancelled, about to start, missed.
  // General meetings infrastructure; runs only when a calendar can be read.
  let agendaEventSync: AgendaEventSync | undefined;
  if (calendarRouter) {
    const router = calendarRouter;
    agendaEventSync = new AgendaEventSync({
      store: agendaStore,
      getEvent: (calendarId, eventId) => readAgendaEvent(router, calendarId, eventId),
      // The owner id comes from agenda frontmatter, which the console can edit: wakeAgendaOwner
      // wakes only an open coordinator task, never an arbitrary one.
      wakeOwner: (taskId, note) => wakeAgendaOwner({ taskRepo, scheduler: schedulerService, logger }, taskId, note),
      logger,
    });
    agendaEventSync.start();
  }

  let meetingRecovery: MeetingPipelineRecovery | undefined;
  if (workingDocsRepo) {
    const deliverableKgPromotionSubscriber = new DeliverableKgPromotionSubscriber({
      bus,
      taskRepo,
      workingDocsRepo,
      executionLayer,
      config: resolveKgPromotionConfig(yamlConfig.documentWorkspace?.kgPromotion),
      logger,
    });
    deliverableKgPromotionSubscriber.start();

    const minutesPipeline = new MinutesPipeline({
      sessionStore: voiceSessionStore,
      workingMemory: memory,
      repo: workingDocsRepo,
      agendaStore,
      llm: infraLlmService.scoped({ toolName: 'meeting-minutes' }),
      taskRepo,
      contactService,
      bus,
      timezone: principalHomeTz,
      hasActiveWake: (taskId) => taskHasPendingWake(pool, taskId),
      scrub: (text) => verificationRuntime.tracker.scrubDeep(text),
      logger,
    });
    new MeetingSessionEndedSubscriber({ bus, pipeline: minutesPipeline, logger, sessionStore: voiceSessionStore }).start();
    new MinutesReadySubscriber({
      bus,
      taskRepo,
      schedulerService,
      logger,
      pool,
      hasActiveWake: (taskId) => taskHasPendingWake(pool, taskId),
      appOrigin: config.appOrigin,
      httpPort: config.httpPort,
    }).start();
    meetingRecovery = new MeetingPipelineRecovery({
      sessionStore: voiceSessionStore,
      agendaStore,
      repo: workingDocsRepo,
      pipeline: minutesPipeline,
      logger,
    });
  }

  // Deferred-delegation routing is registered with the scheduler below, after
  // the dispatcher exists. The poll loop starts only once that registrar is set.

  // Log the scrubber status after the logger is available (patterns are loaded at module
  // init time, before pino exists, so any load-time failures are deferred to here).
  const missingBuiltInPatterns = getMissingBuiltInPatterns();
  if (missingBuiltInPatterns.length > 0) {
    // Library version drift — one or more built-in PII pattern types were not found
    // in openredaction. These PII types will NOT be scrubbed from
    // LLM-facing error messages. Log at error so alerting catches this.
    logger.error(
      { missingPatterns: missingBuiltInPatterns },
      'PII scrubber: built-in pattern types missing from openredaction — check library version',
    );
  }
  logger.info(
    { builtInPatterns: getBuiltInPatternCount(), extraPatterns: extraPiiPatternCount },
    'PII scrubber active',
  );

  // Layer 1 inbound injection scanner — extra patterns come from the already-merged
  // config (default.yaml + local.yaml, see loadYamlConfig()) so operator overrides in
  // local.yaml actually take effect (#1397). A broken custom pattern warns and the
  // built-in defaults still protect. createInboundScanner keeps that try around the
  // parse only.
  const injectionScanner = createInboundScanner(yamlConfig, logger);

  // Parse trust scorer weights from config (security.trust_score section in default.yaml).
  // Falls back to DEFAULT_TRUST_WEIGHTS (0.4/0.4/0.2) if the section is absent.
  const trustScoreConfig = yamlConfig.security?.trust_score;
  const trustScorerWeights: TrustScorerWeights | undefined = trustScoreConfig ? {
    channelWeight: trustScoreConfig.channel_weight ?? 0.4,
    contactWeight: trustScoreConfig.contact_weight ?? 0.4,
    maxRiskPenalty: trustScoreConfig.max_risk_penalty ?? 0.2,
  } : undefined;

  // Rate limiter — enforces global and per-sender message rate limits at the dispatch layer.
  // Constructed from config/default.yaml dispatch.rate_limit section; falls back to safe defaults
  // if the section is absent (same pattern as other optional dispatch config).
  const rateLimitConfig = yamlConfig.dispatch?.rate_limit;
  const rateLimiterWindowMs = rateLimitConfig?.window_ms ?? 60_000;
  const rateLimiterMaxPerSender = rateLimitConfig?.max_per_sender ?? 15;
  const rateLimiterMaxGlobal = rateLimitConfig?.max_global ?? 100;
  const rateLimiter = new RateLimiter({
    windowMs: rateLimiterWindowMs,
    maxPerSender: rateLimiterMaxPerSender,
    maxGlobal: rateLimiterMaxGlobal,
  });
  logger.info(
    { windowMs: rateLimiterWindowMs, maxPerSender: rateLimiterMaxPerSender, maxGlobal: rateLimiterMaxGlobal },
    'Dispatch rate limiter initialized',
  );

  // 7. Dispatcher — subscribes to inbound.message + agent.response.
  // Registered after the coordinator so agent.task already has a handler
  // when the dispatcher fans the first inbound message out.
  // Content filter, externalChannels, and ceoNotification are now handled by OutboundGateway.
  // The Dispatcher only routes — it no longer contains any filter or scan logic directly.
  const dispatcher = new Dispatcher({
    bus,
    logger,
    // Operator conversations design §2: who the operator is, cached; fails closed.
    operatorContactId: () => operatorLookup.contactId(),
    contactResolver,
    channelPolicies: authConfig?.channelPolicies,
    injectionScanner,
    rateLimiter,
    pool,
    // A content-block rewrite is told what its drafting turn already did (#2615).
    auditLogRepo,
    conversationCheckpointDebounceMs: yamlConfig.dispatch?.conversationCheckpointDebounceMs,
    trustScorerWeights,
    maxMessageBytes: yamlConfig.channels?.max_message_bytes ?? 102_400,
    confidencePipeline,
    contactService,
    selfEmail: resolvedEmailAccounts[0]?.selfEmail,
    outboundContextService,
    approvalTrigger,
    bullpenService,
    principalIdentities,
    // Absent without a contact service (nothing to elevate). Without the principal's Nylas
    // grant only the org-domain rule applies; with no org domains configured, only the
    // mailbox rule does.
    principalAcquaintance: contactService
      ? {
          check: new PrincipalAcquaintanceCheck({
            orgDomains: yamlConfig.security?.principal_org_domains ?? [],
            principalEmails: () =>
              principalIdentities.filter((id) => id.channel === 'email').map((id) => id.channelIdentifier),
            // Every live mailbox, resolved per call so a replaced grant applies without a restart.
            mailbox: config.nylasApiKey ? new MultiPrincipalMailbox(principalMailboxes, logger, undefined, undefined, () => nylasApiUri(config.nylasRegion)) : undefined,
            logger,
          }),
          contacts: contactService,
        }
      : undefined,
    principalBacklog: createPrincipalBacklogSource(pool, actionLogRepo),
    verification: verificationRuntime,
    turnLanes,
    // A non-principal email that replies to Curia's outreach arrives linked to its task
    // (#2312). Webmail, form, tenant and private-suffix hosts are excluded by
    // isNonOrgDomain inside the matcher; this set adds the principal's own domains.
    outreachMatcher: new OutreachMatcher({
      repo: taskOutreachRepo,
      // One scope for the process: the matcher's model check runs outside any skill call.
      infraLlm: infraLlmService.scoped({ toolName: 'outreach-matcher' }),
      logger,
      nonOrgDomains: outreachNonOrgDomains,
      taskStatus: (id) => taskRepo.getTask(id).then((t) => t?.status ?? null),
    }),
    taskProgress: taskRepo,
    intentCheck: intentChecker,
  });
  dispatcher.register();
  // Deferred delegations wake in the originating conversation (#1893). The
  // dispatcher never saw that task arrive, so the reply needs a routing entry.
  scheduler.setExternalRoutingRegistrar(
    (taskEventId, routing) => dispatcher.registerExternalTaskRouting(taskEventId, routing),
  );
  // Hand-off recovery (#2588): a correction the person was told was passed on, which then
  // did not reach that work, is re-run as a synthetic turn on the handing conversation. Its
  // reply needs a routing entry like the late-delegation wake's.
  const handoffRecovery = new HandoffRecoveryPublisher({
    bus,
    logger,
    scrubText: (text) => verificationRuntime.tracker.scrubText(text),
    registerRouting: (taskEventId, routing) => dispatcher.registerExternalTaskRouting(taskEventId, routing),
  });
  turnActivity.setHandoffRecoverer(handoffRecovery.recover);
  // Arm the poll only after the registrar is set. The first tick is one interval
  // later; starting the clock earlier lets a boot that overruns that interval
  // fire a due retry whose reply has no dispatcher routing.
  scheduler.start();
  logger.info('Scheduler started');

  // Reaction → approval mapper (#1479): channel-agnostic inbound.reaction handling.
  // Registered after ExecutionLayer so approve can re-invoke the blocked skill.
  const reactionIntentsConfig = yamlConfig.autonomy?.reaction_intents;
  const reactionApprovalMapper = new ReactionApprovalMapper({
    bus,
    logger,
    actionLogRepo,
    contactService,
    executionLayer,
    principalIdentities,
    disclosureDecisions,
    cardUse: cardUseService,
    reactionIntents: {
      approve: reactionIntentsConfig?.approve ?? [...DEFAULT_REACTION_INTENTS.approve],
      reject: reactionIntentsConfig?.reject ?? [...DEFAULT_REACTION_INTENTS.reject],
    },
  });
  reactionApprovalMapper.register();

  // Spot-check binder (#2159): records which delivered message (and email thread) carried a
  // digest's spot-check set, so a numbered reply resolves against the right digest, and marks
  // the bound set's rows sampled. It needs the KG-backed config store (where the sets live),
  // the gateway (to read an email's thread id) and the action log. principalIdentities is the
  // live, hot-reloaded array (only the principal's digests are bound), so it is passed even
  // when empty at boot; registerSpotCheckBinder warns when anything else is missing.
  registerSpotCheckBinder({ bus, entityMemory, outboundGateway, actionLogRepo, principalIdentities, logger });

  // Resume-after-capture subscriber (#972) — listens for secret.captured (published by the
  // capture endpoint on a successful redeem) and re-enters the originating agent with a synthetic
  // agent.task so it can continue what it was blocked on. Wired AFTER the dispatcher so it can
  // seed routing for the synthetic task via registerExternalTaskRouting — without that the agent's
  // resumed reply would find no routing entry and never reach the user.
  const secretCaptureResumeSubscriber = new SecretCaptureResumeSubscriber(
    bus,
    logger,
    (taskEventId, routing) => dispatcher.registerExternalTaskRouting(taskEventId, routing),
  );
  secretCaptureResumeSubscriber.start();

  // Resume-after-sign-in (#2361): mailbox_signin.finished → a synthetic agent.task in the
  // conversation the link came from. admin_blocked also notifies the principal with the Google
  // client id to trust, read from the Nylas Google connector with the live key.
  const mailboxSignInResumeSubscriber = new MailboxSignInResumeSubscriber({
    bus,
    logger,
    registerRouting: (taskEventId, routing) => dispatcher.registerExternalTaskRouting(taskEventId, routing),
    googleClientId: googleOAuthClientId,
    ...(outboundGateway
      ? {
          notifier: {
            gateway: outboundGateway,
          },
        }
      : {}),
  });
  mailboxSignInResumeSubscriber.start();

  // Resume-after-card-decision (#1358): re-enters the agent parked mid-checkout when the
  // principal answers a card-use confirmation outside the requesting conversation.
  const cardUseBacklog = createPrincipalBacklogSource(pool);
  const cardUseResumeSubscriber = new CardUseResumeSubscriber(
    bus,
    logger,
    (taskEventId, routing) => dispatcher.registerExternalTaskRouting(taskEventId, routing),
    (conversationId) => cardUseBacklog.conversationTasks!(conversationId),
  );
  cardUseResumeSubscriber.start();

  // Late delegation delivery (#1799): a delegate wait that times out abandons a specialist that
  // keeps running. The subscriber opens a durable handle at timeout, and when the specialist
  // finally responds it re-enters the ORIGINATING agent in its original conversation with the
  // result — so the follow-up steps that died with the timed-out turn actually run — then closes
  // the escalation review task. The sweep covers what an in-process subscriber cannot: a response
  // that landed while we were down (recovered from audit_log), an actor that died mid-delivery,
  // and a handle whose specialist never delivered at all.
  //
  // Wired AFTER the dispatcher for the same reason as the secret-capture resume above: a woken
  // agent's reply needs a routing entry seeded via registerExternalTaskRouting, or the dispatcher
  // finds none for a task it never saw arrive and drops it.
  let lateDelegationSweep: LateDelegationSweep | undefined;
  if (lateDeliveryConfig.enabled) {
    // Every registered agent, not just the heartbeat-eligible ones: the question here is only
    // whether a wake would reach a live subscriber.
    const knownAgents = new Set(agentRegistry.list().map((a) => a.name));
    const registerLateWakeRouting = (
      taskEventId: string,
      routing: Parameters<typeof dispatcher.registerExternalTaskRouting>[1],
    ): void => dispatcher.registerExternalTaskRouting(taskEventId, routing);

    const lateDelegationSubscriber = new LateDelegationSubscriber({
      pool,
      bus,
      logger,
      taskRepo,
      ttlMinutes: lateDeliveryConfig.ttlMinutes,
      maxResultChars: lateDeliveryConfig.maxResultChars,
      timezone: config.timezone,
      knownAgents,
      registerRouting: registerLateWakeRouting,
      verification: verificationRuntime,
    });
    lateDelegationSubscriber.start();

    lateDelegationSweep = new LateDelegationSweep({
      pool,
      bus,
      logger,
      taskRepo,
      intervalMinutes: lateDeliveryConfig.sweepIntervalMinutes,
      ttlMinutes: lateDeliveryConfig.ttlMinutes,
      maxResultChars: lateDeliveryConfig.maxResultChars,
      timezone: config.timezone,
      knownAgents,
      registerRouting: registerLateWakeRouting,
      verification: verificationRuntime,
    });
    lateDelegationSweep.start();
  } else {
    logger.warn(
      'delegate.lateDelivery.enabled is false — late specialist responses will be orphaned, and in-flight duplicate protection is off (#1799, #1858)',
    );
  }

  // Approval expiry — marks pending approvals past expires_at as expired and queues a digest
  // item for each (#2013, #2159). Deterministic, so it runs as a system interval rather than
  // the hourly coordinator turn it replaced.
  const approvalExpirySweep = new ApprovalExpirySweep({
    actionLogRepo,
    bus,
    // Safety net: approvals no agent delivered within 15 minutes go out once by email.
    approvalDelivery,
    cardUse: cardUseService,
    logger,
    intervalMinutes: resolveApprovalExpiryConfig(yamlConfig.autonomy).sweepIntervalMinutes,
  });
  approvalExpirySweep.start();

  // Weekly fallback digest (#2159) — report items wait for the principal's digest job. With
  // no such job (or a broken one) they would wait forever, so once the oldest is a week old
  // this sends a plain summary itself. Needs the KG-backed config store for its marker.
  const reportFallbackConfig = resolveReportFallbackConfig(yamlConfig.autonomy);
  const reportFallbackDigest = entityMemory
    ? new ReportFallbackDigest({
      queue: new ReportQueue({ auditLogRepo, configStore: new ConfigStore(entityMemory, logger), logger }),
      outboundGateway,
      ceoEmail: principalEmail,
      logger,
      maxAgeDays: reportFallbackConfig.maxAgeDays,
      checkIntervalHours: reportFallbackConfig.checkIntervalHours,
      timezone: config.timezone,
      // Same sampler wiring as the list-spot-checks tool; the binder above ties the delivered
      // summary back to the set it draws.
      spotChecks: new SpotCheckSampler({
        actionLogRepo,
        store: new SpotCheckStore(new ConfigStore(entityMemory, logger), logger),
        logger,
        ...(outboundGateway ? { describeEmail: describeEmailVia(outboundGateway) } : {}),
      }),
    })
    : undefined;
  if (reportFallbackDigest) {
    reportFallbackDigest.start();
  } else {
    // Without entity memory the digest tools can't keep a marker either, so queued notices
    // would reach no one. Loud, not a warning.
    logger.error('ReportFallbackDigest not started — no entity memory for its marker; queued notices will not reach the principal');
  }

  // Conversation checkpoint processor — System Layer subscriber that runs background
  // memory skills (extract-relationships, etc.) at end of each conversation.
  const checkpointProcessor = new ConversationCheckpointProcessor(
    bus, executionLayer, pool, logger, authConfig?.channelPolicies, verificationRuntime, auditLogRepo,
  );
  checkpointProcessor.register();

  // Recover calls that died before minutes.ready. Fire-and-forget so boot
  // does not wait on the minutes model (#2322).
  if (meetingRecovery) {
    void meetingRecovery.sweep(new Date()).catch((err: unknown) => {
      logger.error({ err }, 'meeting pipeline: startup sweep failed');
    });
  }

  // BullpenDispatcher — routes agent.discuss → agent.task for inter-agent Bullpen discussions.
  // The origin-turn lookup shares the late-delivery flag with the running claim
  // it reads. That claim is not written when late delivery is off, so the lookup
  // stays unwired too. (#1917)
  const bullpenDispatcher = new BullpenDispatcher(
    bus,
    logger,
    bullpenService,
    agentRegistry,
    lateDeliveryConfig.enabled
      ? {
          findRunning: (targetAgent, originAgentIds) =>
            findRunningOriginTurns(pool, { targetAgent, originAgentIds }),
        }
      : undefined,
  );
  bullpenDispatcher.register();

  // HTTP API channel — started BEFORE channel adapters so the health check endpoint
  // is available immediately. Channel adapters (email, Signal) run their initial
  // poll synchronously and block on agent task processing; starting HTTP last meant
  // the health check fired during a multi-minute catch-up and marked the container
  // unhealthy before the API was even bound. All HTTP adapter dependencies (bus,
  // pool, services, registries) are fully initialized by this point.
  // Resolve retention snapshot once at boot for the read-only Memory settings API (#1376).
  // Editing these values still requires a config change + restart.
  const memoryRetention = resolveMemoryRetentionSnapshot(yamlConfig);

  // Read-only system snapshot for the console System settings page (#1376).
  // Version comes from the root package.json (resolved at runtime relative to the
  // built module — same createRequire pattern the console's vite config uses).
  const appPackage = createRequire(import.meta.url)('../package.json') as { version: string };
  const systemSnapshot = resolveSystemSnapshot({
    version: appPackage.version,
    nodeVersion: process.version,
    timezone: config.timezone,
    bootedAt: bootStartedAt,
    modelRouting: modelRoutingConfig,
  });

  const briefingGateway = outboundGateway;
  const briefingService = new BriefingService({
    pool,
    actionLogRepo,
    taskRepo,
    contactService,
    executionLayer,
    disclosureDecisions,
    cardUse: cardUseService,
    deleteMailboxDraft: briefingGateway
      ? (account, draftId) => briefingGateway.deleteMailboxDraft(account, draftId)
      : undefined,
    loadHeldDraft: briefingGateway
      ? (account, draftId) => briefingGateway.readHeldDraft(account, draftId)
      : undefined,
    bus,
    activity: activityService,
    knownWriteTools,
    officeTimezone: config.timezone,
    logger,
  });
  // The home's tiles read a cached model; keep it warm only when the console is served.
  if (config.webAppBootstrapSecret) briefingService.startWarming();

  const httpAdapter = new HttpAdapter({
    bus,
    logger,
    pool,
    agentRegistry,
    port: config.httpPort,
    apiToken: config.apiToken,
    webAppBootstrapSecret: config.webAppBootstrapSecret,
    appOrigin: config.appOrigin,
    agentNames: agentConfigs.map(c => c.name),
    toolNames: toolRegistry.list().map(s => s.manifest.name),
    refusePeer: (address) => browserService?.isBrowserContainerAddress(address) ?? false,
    schedulerService,
    identityService: officeIdentityService,
    speechPreview: speech.batchTts
      ? {
          provider: speech.selection.tts === 'local' ? 'local' : 'cartesia',
          selectedVoice: () => readSpokenVoiceNow(),
          speak: (opts) => speech.batchTts!.synthesizeToFile(opts),
          assistantName: () => officeIdentityService.get().assistant.name,
        }
      : undefined,
    onVaultSecretChanged: (name) => {
      if (name === 'channel.voice.tts_voice' || name === 'channel.voice.cartesia_voice_id') {
        readSpokenVoice.forget();
      }
    },
    speechSelection: async () => {
      const [sttRaw, ttsRaw, deepgramKey, cartesiaKey] = await Promise.all([
        secretsService.get('channel.voice.stt_provider'),
        secretsService.get('channel.voice.tts_provider'),
        secretsService.get('channel.voice.deepgram_api_key'),
        secretsService.get('channel.voice.cartesia_api_key'),
      ]);
      // What this install will run, not the raw rows. Nothing stored plus a
      // cloud key is cloud, which is what the Voice step's radio must show.
      const selection = resolveSpeechSelection({
        sttProvider: sttRaw ?? undefined,
        ttsProvider: ttsRaw ?? undefined,
        deepgramConfigured: Boolean(deepgramKey?.trim()),
        cartesiaConfigured: Boolean(cartesiaKey?.trim()),
      });
      return { stt: selection.stt, tts: selection.tts };
    },
    contactService,
    nodeMergeService,
    autonomyService,
    registryService,
    channelRegistryService,
    mcpRegistryService,
    secretsService,
    secretCaptureService,
    // Keep the cached operator current after a console or Setup save (#2710).
    onOperatorChanged: (operator, email) => operatorWrites.remember(operator, email),
    // Setup and the console link the operator to a contact and turn on diagnostics, which loads
    // at the next restart (agents load at boot).
    operatorContacts: createOperatorContactPort({
      contacts: contactService,
      enable: (kind, name) => registryService.installAndEnable(kind, name, OPERATOR_LINK_ACTOR),
      logger,
    }),
    mailboxSignIn: {
      service: mailboxSignInService,
      readiness: nylasSignInReadiness,
      readApiKey: nylasSignInReaders.readApiKey,
      callback: mailboxSignInCallback,
      boot: nylasBoot,
    },
    googleWorkspaceSignIn,
    // The list is mounted even when Setup creates the principal after boot (#2909). Writes
    // stay off until `admin` exists, which needs that principal at startup.
    principalMailboxConsole: {
      mailboxes: principalMailboxes,
      store: principalMailboxStore,
      ...(principalMailboxAdmin
        ? {
            admin: principalMailboxAdmin,
            ...(principalMailboxApiKey
              ? { lookupGrant: (grantId: string) => new NylasClient(principalMailboxApiKey, grantId, logger, undefined, nylasApiUri(config.nylasRegion)).getGrant() }
              : {}),
          }
        : {}),
    },
    principalFallbackActive: () => principalMailboxes.isFallbackActive(),
    livePrincipalMailboxIds: async () => (await principalMailboxStore.listLive()).map((m) => m.id),
    setupRequiredAtBoot,
    setupChecklist,
    onboardingService,
    deepDiveService: deepDive,
    bootStartedAt,
    processStartedAt: healthService.startedAtIso,
    // Powers POST /api/setup/suggest-name (wizard starter-name suggestion, #799).
    infraLlmService,
    // Powers principal profile endpoints in setup routes (#392). Undefined when
    // entity memory is off (no usable embedding source, ADR-051); individual
    // endpoints handle the absent case in Tasks 3–5.
    entityMemory,
    // Powers GET /api/health with real probes and canary state (#434).
    healthService,
    auditLogRepo,
    activityFeed: activityService,
    briefing: briefingService,
    taskRepo,
    smsWebhookBridge,
    memoryRetention,
    // Console Memory → Documents (#1821, #1822).
    workingDocsRepo,
    documentsEditMaxBytes: yamlConfig.documentWorkspace?.consoleEditMaxBytes,
    system: systemSnapshot,
    // POST /api/system/restart (#1765) — SIGTERM so the graceful shutdown()
    // handler registered below runs. Docker `restart: unless-stopped` brings
    // the process back; no Docker socket is mounted.
    scheduleShutdown: () => {
      process.kill(process.pid, 'SIGTERM');
    },
    voiceSessionBridge,
    webPush,
  });

  try {
    await httpAdapter.start();
  } catch (err) {
    logger.fatal({ err }, 'Failed to start HTTP API');
    process.exit(1);
  }

  // Graceful shutdown — stop accepting new input first, then close connections.
  // Accepts exitCode so startup-failure teardown can exit(1) while SIGTERM/SIGINT
  // exit(0). Defined before channel adapter startup so that a failure in
  // adapter.start() (after HTTP has already bound) can call shutdown(1) and ensure
  // the HTTP server, pool, and other already-started resources are closed cleanly.
  const shutdown = async (exitCode = 0) => {
    logger.info('Shutting down...');
    // Parallel so several mailboxes share one drain budget. A sequential stop
    // waits 5s per hung account and can outlast Docker's default 10s grace
    // before Signal, Slack, and the pool close (#2254).
    await Promise.allSettled(emailAdapters.map(async (adapter) => {
      try {
        await adapter.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping email adapter during shutdown');
      }
    }));
    if (signalCallBridge) {
      try {
        // Stop before signalAdapter/voiceAdapter: the bridge shares the Signal
        // RPC client with signalAdapter (which disconnects the socket below)
        // and owns any live call, so it must hang up and tear down its
        // VoiceRuntime session while the socket is still connected.
        await signalCallBridge.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping Signal voice-call bridge during shutdown');
      }
    }
    if (signalAdapter) {
      try {
        await signalAdapter.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping Signal adapter during shutdown');
      }
    }
    if (slackAdapter) {
      try {
        await slackAdapter.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping Slack adapter during shutdown');
      }
    }
    if (smsAdapter) {
      try {
        await smsAdapter.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping SMS adapter during shutdown');
      }
    }
    if (voiceAdapter) {
      try {
        await voiceAdapter.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping Voice adapter during shutdown');
      }
    }
    try {
      await officeIdentityService.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping office identity file watcher during shutdown');
    }
    try {
      await httpAdapter.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping HTTP API during shutdown');
    }
    briefingService.stopWarming();
    try {
      scheduler.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping scheduler during shutdown');
    }
    try {
      backlogHeartbeat.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping backlog heartbeat during shutdown');
    }
    try {
      onboardingWatcher.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping onboarding watcher during shutdown');
    }
    try {
      agendaEventSync?.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping agenda event sync during shutdown');
    }
    try {
      inboxHeartbeat?.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping inbox heartbeat during shutdown');
    }
    if (lateDelegationSweep) {
      try {
        lateDelegationSweep.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping late delegation sweep during shutdown');
      }
    }
    try {
      canarySchedule.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping health canary schedule during shutdown');
    }
    try {
      approvalExpirySweep.stop();
      reportFallbackDigest?.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping approval expiry sweep during shutdown');
    }
    if (browserService) {
      try {
        await browserService.stop();
      } catch (err) {
        logger.error({ err }, 'Error stopping browser service during shutdown');
      }
    }
    // Close MCP server connections — each session owns a spawned process (stdio)
    // or an open HTTP connection (SSE) that must be released before exit.
    for (const session of mcpSessions) {
      try {
        await session.close();
      } catch (err) {
        logger.error({ err, server: session.serverId }, 'Error closing MCP session during shutdown');
      }
    }
    // Clear pending checkpoint timers before closing the pool — prevents in-flight
    // fireCheckpoint calls from querying a closed pool during shutdown.
    try {
      dispatcher.close();
    } catch (err) {
      logger.error({ err }, 'Error clearing checkpoint timers during shutdown');
    }
    // Stop DB probes before closing the pool so the last SELECT 1 isn't racing end().
    try {
      dbAvailabilityMonitor.stop();
    } catch (err) {
      logger.error({ err }, 'Error stopping DB availability monitor during shutdown');
    }
    // Purge temp files and stop the sweep timer before exit.
    if (tempFileStore) {
      try {
        await tempFileStore.shutdown();
      } catch (err) {
        logger.error({ err }, 'Error shutting down temp file store during shutdown');
      }
    }
    // The lock's client is checked out, and pool.end() waits for every checked-out client.
    try {
      await releaseInstanceLock();
    } catch (err) {
      logger.error({ err }, 'Error releasing the instance lock during shutdown');
    }
    // A background summarization pass may still be inside its LLM call. Wait
    // for it to persist before pool.end(), or the persist fails and logs a
    // failure log on every deploy (#2266).
    try {
      await memory.drainSummarization();
    } catch (err) {
      logger.error({ err }, 'Error draining working-memory summarization during shutdown');
    }
    // Release the bundled model's ONNX session before process.exit(): exiting with a live
    // onnxruntime-node session can abort in its native teardown (exit 134), turning a clean
    // shutdown into a crash. Placed after the summarization drain so nothing that may still
    // embed is cut off. A no-op for an endpoint; close() logs its own errors, never throws.
    await embeddingService?.close();
    try {
      await pool.end();
    } catch (err) {
      logger.error({ err }, 'Error closing database pool during shutdown');
    }
    process.exit(exitCode);
  };

  process.on('SIGTERM', () => void shutdown());
  // Handle SIGINT unconditionally here rather than inside CliAdapter.start().
  // Previously SIGINT was only caught when the CLI adapter was running; with
  // the TTY guard above, non-TTY (Docker/production) deployments had no SIGINT
  // handler and would terminate uncleanly without draining the DB pool, stopping
  // the scheduler, or gracefully closing the HTTP server.
  process.on('SIGINT', () => void shutdown());

  // Start channel adapters AFTER the dispatcher is registered so inbound.message events
  // always have a subscriber. Starting before registration would drop messages arriving
  // during the startup window (each adapter advances its own high-water mark on poll,
  // so dropped messages are never retried).
  //
  // Wrapped in try/catch: if a channel adapter throws after HTTP has already bound,
  // shutdown() cleans up the HTTP server, pool, scheduler, and other started resources
  // before the process exits. Without this, the error propagates to main().catch which
  // calls process.exit(1) without any teardown.
  //
  // Skipped entirely in setup-required mode — without a principal contact there is no
  // recipient policy, no autonomy-bypass identity match, and no sane fallback for
  // received messages. The operator restarts after completing setup to bring these up.
  try {
    if (!setupRequiredAtBoot) {
      for (const adapter of emailAdapters) {
        await adapter.start();
      }
      if (emailAdapters.length > 0) {
        logger.info({ count: emailAdapters.length }, 'Email channel adapter(s) started');
      }
    } else if (emailAdapters.length > 0) {
      logger.warn(
        { count: emailAdapters.length },
        'SETUP-REQUIRED mode: skipping email adapter startup — restart after setup to enable',
      );
    }

    // SignalAdapter.start() connects to the signal-cli socket and registers the inbound listener.
    // If signal-cli is not yet running (e.g., cold start with both containers starting simultaneously),
    // the RPC client's exponential backoff will retry until the socket is available.
    if (signalAdapter && !setupRequiredAtBoot) {
      await signalAdapter.start();
      startedChannels.add('signal');
      logger.info('Signal channel adapter started');
    } else if (signalAdapter && setupRequiredAtBoot) {
      logger.warn('SETUP-REQUIRED mode: skipping Signal adapter startup — restart after setup to enable');
    }

    if (slackAdapter && !setupRequiredAtBoot) {
      await slackAdapter.start();
      startedChannels.add('slack');
      logger.info('Slack channel adapter started');
    } else if (slackAdapter && setupRequiredAtBoot) {
      logger.warn('SETUP-REQUIRED mode: skipping Slack adapter startup — restart after setup to enable');
    }

    if (smsAdapter && !setupRequiredAtBoot) {
      await smsAdapter.start();
      startedChannels.add('sms');
      logger.info('SMS channel adapter started');
    } else if (smsAdapter && setupRequiredAtBoot) {
      logger.warn('SETUP-REQUIRED mode: skipping SMS adapter startup — restart after setup to enable');
    }

    if (voiceAdapter && !setupRequiredAtBoot) {
      await voiceAdapter.start();
      startedChannels.add('voice');
      logger.info('Voice channel adapter started');
    } else if (voiceAdapter && setupRequiredAtBoot) {
      logger.warn('SETUP-REQUIRED mode: skipping Voice adapter startup — restart after setup to enable');
    }

    // Signal voice-call bridge (#1672): started here, alongside the other
    // adapters and after dispatcher.register() + voiceRuntime.configureTools(),
    // so an answered call has coordinator tools — and gated on setup-required
    // like every other channel (no principal/tools/gateway exist in that mode,
    // so answering a call would be answering with nobody home).
    if (signalCallBridge && !setupRequiredAtBoot) {
      signalCallBridge.start();
      startedChannels.add('signal_calls');
      logger.info('Signal voice-call bridge started');
    } else if (signalCallBridge && setupRequiredAtBoot) {
      logger.warn('SETUP-REQUIRED mode: skipping Signal voice-call bridge startup — restart after setup to enable');
    }
  } catch (err) {
    logger.fatal({ err }, 'Fatal error during channel adapter startup — invoking shutdown');
    await shutdown(1);
  }

  // Needs a started email adapter to deliver through. If the previous run hung, this sends the
  // one notice about it (#2270).
  void reportPreviousHang({ recordPath: HANG_RECORD_PATH, gateway: outboundGateway, logger, timezone: config.timezone });

  // The onboarding watcher and the deep dive's boot resume start after the email adapters, so a
  // run they resume that fails at once can still email its failure notice.
  onboardingWatcher.start();
  // A scanning/drafting run at boot was orphaned by the restart (Start may schedule one): resume it.
  void deepDive.resumeAtBoot().catch((err: unknown) => {
    logger.error({ err }, 'deep-dive: boot resume failed; the watcher retries once the run looks stalled');
  });

  // Historical Signal 1:1 and SMS senders. Migration 090 only stamps seven
  // days inside the boot transaction; older null rows would mark those
  // threads shared. Batched and idempotent, and not awaited — a large table
  // must not delay listen. The next start continues anything left null.
  if (!setupRequiredAtBoot) {
    void backfillDirectChannelSenders(pool, logger).catch((err) => {
      logger.error(
        { err },
        'Direct-channel sender backfill failed — long-lived Signal and SMS replies stay hidden until the next start',
      );
    });
  }

  // 8. CLI channel — only started when stdin is an interactive TTY (i.e., local dev).
  // In Docker / production, stdin is closed or a pipe: readline receives EOF
  // immediately and would fire onExit, triggering shutdown before any work is done.
  // Guarding on isTTY means the HTTP API and email channel handle all production
  // input while the CLI remains available for local development sessions.
  if (process.stdin.isTTY) {
    const cli = new CliAdapter(bus, logger, () => void shutdown());
    // start() is async but performs only synchronous setup (no awaits), so the readline
    // interface is ready for prompt() immediately below. Attach a .catch() so a setup
    // failure (e.g. an unauthorized bus.subscribe) is logged and shut down fatally rather
    // than surfacing as an unhandled promise rejection.
    void cli.start().catch((err) => {
      logger.fatal({ err }, 'CLI adapter failed to start — invoking shutdown');
      void shutdown(1);
    });
    // Print welcome directly to stdout (logger writes to curia.log in dev mode)
    process.stdout.write('\nCuria is ready. Type a message, /quit to exit, or Ctrl+C.\n\n');
    cli.prompt();
  }
}
// Pre-logger fallback — if main() throws during config loading (before the
// proper logger is constructed), pino may not be initialized. We create a
// minimal error-level logger here so fatal startup errors are still structured
// JSON rather than an unhandled exception dumped to stderr.
const fallbackLogger = createLogger('error');
main().catch((err) => {
  fallbackLogger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
