// execution.ts — the execution layer runs skills within controlled boundaries.
//
// This is the security boundary between agents and the outside world.
// It resolves skills from the registry, validates permissions, provides
// a sandboxed ToolContext, enforces timeouts, and sanitizes outputs.
//
// Normal skills get: validated input, scoped secret access, a scoped logger,
// and universal services (contactService, entityContextAssembler, agentPersona).
//
// Privileged services (bus, outboundGateway, entityMemory, etc.) are only
// injected when the skill declares them in manifest.capabilities[]. The loader
// validates capability names against a fixed allowlist and freezes the manifest
// at startup — skills cannot self-escalate at runtime.
//
// Entity enrichment (manifest.entity_enrichment): when a skill declares this,
// the execution layer assembles EntityContext for the declared input parameter
// before invoking the handler. The handler receives ctx.entityContext[] and
// never needs to call entity-context itself.

import type { ToolResult, ToolContext, CallerContext, AgentPersona, ToolDefinition, ToolManifest, ActionRisk, ApprovalVia } from './types.js';
import { normalizeTimestamp } from '../time/timestamp.js';
import { isPrincipalOriginated, isOutsiderOriginated, isLivePrincipalTurn, getInitiatingTier, isExternalOriginatorMissingTier, isUnauthenticatedPrincipal, hasUnauthenticatedPrincipalLineage } from '../contacts/principal.js';
import { unverifiedChannelLabel } from '../autonomy/approval-delivery.js';
import { resolvePrincipalIsSoleRecipientFromSkillInput, isSolelyInitiatingSender } from '../contacts/principal-recipient.js';
import { findCarveoutSkill } from '../contacts/principal-channel-registry.js';
import { emailAccountIdFromInput } from '../channels/email/account-id.js';
import { ReplyToMessageIdShapeError } from '../channels/email/principal-rules.js';
import {
  looksLikeOutboundContextEntryId,
  replyToMessageIdLooksLikeEntryIdError,
  validateNylasMessageId,
} from '../channels/email/nylas-message-id.js';
import type { ChannelIdentity } from '../contacts/types.js';
import type { SetupChecklist } from '../setup/checklist.js';
import { isCaretOrDeleteKey, keyedCharacter, provenanceSourceText } from '../contacts/identifier-provenance.js';
import { mainFrameProse } from './_shared/web-page-content.js';
import { SENDER_ONLY_CC_REFUSAL } from './_shared/principal-directed.js';
import { applyActionPolicy, mapActionRiskToConsequenceClass, moreSevereConsequence, KG_WRITE_TOOLS } from '../autonomy/escalation-policy.js';
import type { ActionConsequenceClass, EscalationDecision } from '../autonomy/escalation-policy.js';
import type { EscalationJudge } from '../autonomy/escalation-judge.js';
import type { ContactTier } from '../contacts/types.js';
import type { ToolRegistry } from './registry.js';
import type { SkillRegistry } from './skill-registry.js';
import { unifiedToolSearch, resolveSkillActivation } from './skill-activation.js';
import { sanitizeOutput, sanitizeObjectOutput } from './sanitize.js';
import {
  isHumanReplySkill,
  ORIGIN_TURN_OWNS_REPLY_ERROR,
  ORIGIN_TURN_OWNS_REPLY_KEY,
  parseOriginTurnOwnsReply,
} from '../dispatch/origin-turn-reply.js';
import {
  BARE_CARD_REF_ERROR,
  CARD_FIELDS,
  CARD_FILL_LIMIT_ERROR,
  CARD_USE_REQUIRED_ERROR,
  isCardSecretField,
  parseSecretRef,
  projectCardField,
  SecretRefRefusal,
} from '../secrets/structured-secret-schema.js';
import { registrableDomain } from '../verification/domain.js';
import { createSecretAccessed, createAutonomySkillBlocked, createAuthorizationDecision, createPrincipalReport } from '../bus/events.js';
import type { Logger } from '../logger.js';
import type { EventBus } from '../bus/bus.js';
import type { AgentRegistry } from '../agents/agent-registry.js';
import { parseTaskOriginator } from '../agents/delegated-task-context.js';
import type { ContactService } from '../contacts/contact-service.js';
import { UnknownEmailAccountError, type OutboundGateway } from './outbound-gateway.js';

/** Source tools whose results can echo the agent's own input (#2498). See isAgentEchoSource. */
const AGENT_ECHO_SOURCE_TOOLS: ReadonlySet<string> = new Set(['web-fetch', 'web-browser']);

/**
 * `%XX` escapes decoded byte by byte, and `+` read as a space. Lenient on purpose: a
 * malformed escape is left as it is rather than failing (decodeURIComponent throws), and
 * the result is only used to find identifiers, never shown or sent.
 */
function percentDecode(text: string, plusAsSpace: boolean): string {
  const spaced = plusAsSpace ? text.replace(/\+/g, ' ') : text;
  return spaced.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** True when a vault string is a saved-card document (JSON object tagged credit_card). */
function looksLikeCardDoc(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null
      && (parsed as { _schema?: unknown })._schema === 'credit_card';
  } catch {
    // Not JSON: an ordinary string secret.
    return false;
  }
}

/**
 * Per-invoke wrapper so Gate C and the handler share one `getEmailMessage`
 * snapshot. Closes the TOCTOU window between the set Gate C judged and the
 * set the handler sends, and avoids a second Nylas round trip (#1815).
 *
 * The cache key is `${accountId ?? ''}\0${messageId}`. Both callers must pass
 * the account from `emailAccountIdFromInput` and the id from
 * `replyToMessageIdFromInput` — a second parser misses this cache (#1832).
 */
function withCachedGetEmailMessage(
  gateway: OutboundGateway,
  cache: Map<string, ReturnType<OutboundGateway['getEmailMessage']>>,
): OutboundGateway {
  const getEmailMessage: OutboundGateway['getEmailMessage'] = (messageId, accountId) => {
    const key = `${accountId ?? ''}\0${messageId}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = gateway.getEmailMessage(messageId, accountId);
    cache.set(key, pending);
    return pending;
  };
  return new Proxy(gateway, {
    get(target, prop, receiver) {
      if (prop === 'getEmailMessage') return getEmailMessage;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function') {
        return (value as (...args: never[]) => unknown).bind(target);
      }
      return value;
    },
  });
}
import type { SchedulerService } from '../scheduler/scheduler-service.js';
import type { EntityMemory, CreateEntityOptions, StoreFactResult } from '../memory/entity-memory.js';
import type { SensitivityClassifier } from '../memory/sensitivity.js';
import type { StoreFactOptions } from '../memory/types.js';
import { createMemoryStore } from '../bus/events.js';
import type { CalendarRouter } from '../channels/calendar/calendar-router.js';
import { bindApprovalMailbox, calendarWritePregate } from '../channels/calendar/needs-mailbox.js';
import type { PrincipalMailboxes } from '../principal-mailboxes/service.js';
import type { EntityContextAssembler } from '../entity-context/assembler.js';
import { AutonomyService } from '../autonomy/autonomy-service.js';
import type { AutonomyConfig } from '../autonomy/autonomy-service.js';
import { HUMAN_SEND_SKILLS, isSpotCheckOrAbove, type AutonomyGating } from '../autonomy/band-policy.js';
import type { SendEvidenceCollector } from '../autonomy/send-evidence.js';
import type { BriefEvidence, BriefQuestion } from '../autonomy/judge-brief.js';
import { meetsMinimumTier } from '../contacts/types.js';
import { computeEffectiveTaskMetadata, DEFAULT_BYPASS_LADDER } from '../autonomy/effective-standing.js';
import { isLiveTurnGrantActive } from '../autonomy/live-turn-grants.js';
import type { BypassLadderConfig } from '../autonomy/effective-standing.js';
import type { BrowserService } from '../browser/browser-service.js';
import { formatAuthorizationSubjectSummary } from '../contacts/authorization.js';
import { approvalAdvisory, buildDescription, type ApprovalTriggerService } from '../autonomy/approval-trigger.js';
import { formatEmailSummary, isNoOpResult, isSampledTool, sampleEmailFromResult, TRIAGE_SKILLS } from '../autonomy/sample-pool.js';
import { TempFileStore } from './temp-file-store.js';
import type { InfraLlmService } from './infra-llm.js';
import { OutboundContextService, ScopedOutboundContext } from '../dispatch/outbound-context.js';
import type { TaskOutreachCapability } from '../dispatch/task-outreach-capability.js';
import type { DisclosureDecisionRecorder } from '../autonomy/disclosure-decisions.js';
import { relayRequesterFor, rosterFromRegistry } from '../dispatch/delegation-hint.js';
import { buildRateLimitSourceKey } from '../memory/rate-limit-key.js';
import { DEFAULT_RESUMABLE_CEILINGS, type ResumableCeilingsConfig } from '../config.js';
import type { ExportControlService } from '../security/export-controls.js';
import {
  MCP_EXPORT_TOOLS,
  GATEWAY_ATTACHMENT_TOOLS,
  ExportControlService as ExportControlServiceClass,
  extractDestinationFromInput,
  formatDestination,
  maxItemSensitivity,
} from '../security/export-controls.js';
import { createExportDelivered } from '../bus/events.js';
import { isDbUnavailableError } from '../db/resilience.js';
import { USER_SECRET_PREFIX } from '../secrets/user-secret-name.js';
import { splitCommaSeparatedAddresses } from '../contacts/principal-carveout-parse.js';
import type { ErrorType } from '../errors/types.js';
import type { VerificationRuntime } from '../verification/index.js';
import type { ActionTarget, TurnActivityRegistry } from '../dispatch/turn-activity.js';
import { errorName, extractActionTargets } from '../dispatch/action-targets.js';
import { inferOriginatorResolution, originatorIsSystem } from '../dispatch/turn-lanes.js';
import {
  markCrossTurnHold,
  otherTurnContactId,
  renderBackstopHold,
  renderGenericBackstopHold,
  viewerSeesDetail,
  type BackstopMatches,
} from '../dispatch/backstop-message.js';
import {
  RECIPIENT_REFERENCE_SKILLS,
  addressOrReferenceError,
  emptyRecipientListError,
  findRetiredRecipientField,
  formatResolvedRecipient,
  parseRecipientReference,
  resolveRecipientReference,
  retiredRecipientFieldError,
  sendPinsMatch,
  STALE_SEND_APPROVAL_ERROR,
  type RecipientReferenceFields,
  type SendRecipientPin,
} from './_shared/recipient-reference.js';

export { STALE_SEND_APPROVAL_ERROR };

/** Contact references one send may name across to/cc/recipient (#2033). */
const MAX_SEND_REFERENCES = 25;

// Default max output length — used when no value is configured in default.yaml.
// Skills returning more than this will have their output truncated before it
// reaches the LLM context window.
const DEFAULT_SKILL_OUTPUT_MAX_LENGTH = 200_000;

// Error texts are cut at no fewer characters than this, whatever skillOutput.maxLength says.
// Many carry an instruction the agent must read whole (ceo-inbox-send-draft's "don't send this
// draft again", a gate's refusal), and a small configured limit would cut it off (#2474).
export const SKILL_ERROR_MIN_LENGTH = 4_000;

// Secret-by-reference resolution (#973) — see ctx.resolveSecretRef.
//
// Only `user.*` references may be resolved by reference. The `user.` namespace is the
// trust boundary established by #971: it cannot name a system key (snake_case, e.g.
// `anthropic_api_key`) or a channel credential (`channel.*`), so form-fill material is
// structurally separated from privileged secrets.

// Hard allowlist of skills permitted to declare and use the `secretResolver` capability.
// Mirrors the executionLayer→approve-action restriction below: declaring the capability in
// tool.json is necessary but NOT sufficient — the skill name must also appear here. Kept as
// a set so sibling skills that legitimately need by-reference injection (e.g. a future
// http-request skill) can be added deliberately rather than by manifest edit alone.
export const SECRET_RESOLVER_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['web-browser']);

// Saved-card approvals (#1358) — see ctx.cardUse. Hard-allowlisted: declaring `cardUse`
// elsewhere is refused. dismiss-action and deny-action decline a request, and approve-action settles one whose replay
// failed; the card-use tools file and confirm it.
export const CARD_USE_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['card-use-request', 'card-use-confirm', 'dismiss-action', 'deny-action', 'approve-action']);

// Names-only `user.*` index (#1497) — see ctx.listUserSecretNames.
// Hard-allowlisted to list-user-secrets: declaring userSecretIndex elsewhere has no effect.
export const USER_SECRET_INDEX_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['list-user-secrets']);

/**
 * The one tool whose input skips the default-deny sign-in-code scrub (#2017): it must
 * receive the real code to type it, and its own destination guard decides where.
 */
const SIGN_IN_CODE_SCRUB_EXEMPT_TOOL = 'web-browser';

/** Gate advisory tail when the blocked call carries a sign-in code (#2017). */
const NO_APPROVAL_FOR_SIGN_IN_CODE =
  'No approval request was created: this call carries a sign-in code, and a sign-in code is never ' +
  'stored for approval. Tell the principal the sign-in could not be finished at the current autonomy level.';

/**
 * Gate advisory tail for a tool whose call is never queued for approval (#2474, design D5): a
 * send from the principal's own mailbox happens only on the principal's live request, so a
 * blocked one is refused, and approve-action never replays it.
 */
export const NO_APPROVAL_FOR_PRINCIPAL_MAILBOX_SEND =
  "No approval request was created: a send from the principal's mailbox is never queued for approval. The draft stays in their Drafts folder.";

/** Tools a gate block refuses outright instead of filing an approval request (#2474). */
const NO_QUEUED_APPROVAL_TOOLS: ReadonlySet<string> = new Set(['ceo-inbox-send-draft']);

/**
 * Elevated tools that resolve approvals. A lapsed voice grant never files a confirmation
 * request for one of these (#2495): the principal would be approving an approval.
 */
const APPROVAL_RESOLUTION_TOOLS: ReadonlySet<string> = new Set(['approve-action', 'deny-action', 'dismiss-action']);

/**
 * Normal-sensitivity tools whose handler requires the principal's authority right now (a live
 * principal turn or principal origination, or their approval). On an unauthenticated principal
 * turn the execution layer files a confirmation for them, as it does for elevated tools, so the
 * principal approves on a verified channel instead of repeating the request (GHSA-p49r-jqh2-v668).
 * Not ceo-inbox-send-draft: the principal-mailbox path never raises approvals (design D5), so an
 * unverified request leaves the draft for the digest.
 */
const UNVERIFIED_CONFIRM_TOOLS: ReadonlySet<string> = new Set(['send-draft', 'contact-link-identity']);

/** The channel id a principal-matching turn came in on, for wording (unverifiedChannelLabel). */
function unverifiedChannelOf(metadata: Record<string, unknown> | undefined): string {
  const originator = metadata?.['originator'] as { channel?: unknown } | undefined;
  return typeof originator?.channel === 'string' && originator.channel.length > 0 ? originator.channel : 'unverified';
}
const VERIFIED_CHANNEL_NAMES: Record<string, string> = { signal: 'Signal', slack: 'Slack', web: 'the phone app' };

/** The cross-turn backstop checks calls at action_risk medium (70) and above (#2588). */
const CROSS_TURN_BACKSTOP_MIN_RISK_SCORE = 70;

/** What the synchronous backstop step needs (#2588): read before it, while awaits are allowed. */
interface CrossTurnBackstopPlan {
  turnActivity: TurnActivityRegistry;
  taskEventId: string;
  targets: ActionTarget[];
  /** A human-approved replay: recorded so later turns see it, never held. */
  recordOnly: boolean;
}

/** Appended when an object result is too large and collapsed to a string (#1487). */
const OBJECT_OUTPUT_TRUNCATED_MARKER = '[truncated — output exceeded limit]';

/** Options passed to ExecutionLayer.invoke() by the agent runtime. */
export interface InvokeOptions {
  taskEventId?: string;
  agentId?: string;
  channelId?: string;
  conversationId?: string;
  parentEventId?: string;
  /** Task-level metadata forwarded from the agent.task event payload. */
  taskMetadata?: Record<string, unknown>;
  /** Live-principal-turn signal (#1126) — forwarded from agent.task.payload.liveTurn, distinct
   *  from taskMetadata so it can never be swept into a persisted row. The elevated-skill gate
   *  requires it (plus principal lineage). Stamped only on fresh principal inbounds and forwarded
   *  by `delegate` across a synchronous delegation. */
  liveTurn?: boolean;
  /** Live-turn grant (#2495) — forwarded from agent.task.payload.liveTurnGrantId. When set,
   *  `liveTurn` counts only while the grant is active; invoke() clears it once the grant lapses.
   *  A lapsed grant also marks the call as principal-directed, so an elevated tool files a
   *  confirmation request instead of failing bare. */
  liveTurnGrantId?: string;
  /** When true, autonomy gates (A and B) are skipped — the skill runs as if the
   *  score were sufficient. Only the approve-action skill (#428) should set this.
   *  All other checks (elevated-skill gate, content filter, blocked-contact) still run.
   *  See ADR-018. */
  humanApproved?: boolean;
  /** Which approval path is replaying the call (#1358). Set with humanApproved by approve-action
   *  ('coordinator'), the reaction mapper ('reaction') and console approval ('console'). */
  approvalVia?: ApprovalVia;
  /**
   * Hinted recipients recorded when the approval was filed. On a humanApproved
   * replay, the send is refused unless each one still resolves to the same
   * identity and name (#2047).
   */
  sendResolution?: readonly SendRecipientPin[];
  /** Per-task-turn guard against blind identical re-delegation (#1171). Owned by the agent
   *  runtime; forwarded to the delegate skill for defense in depth. */
  delegationGuard?: import('../agents/delegation-guard.js').DelegationGuard;
  /** date-resolve outputs from earlier in this agent turn (#1612). Forwarded to delegate. */
  turnDateResolveResults?: readonly import('../agents/delegate-brief-date-validation.js').TurnDateResolveResult[];
  /**
   * Inbound channel sender identifier from agent.task.payload.senderId (#1815).
   * Gate C uses it to compare resolved recipients against the initiating sender.
   */
  senderId?: string;
  /**
   * Where an identifier an agent enters may have come from (#2061, ADR-047). Built by the
   * agent runtime per task and forwarded to the skill as `ctx.identifierSources`.
   */
  identifierSources?: import('../contacts/identifier-provenance.js').IdentifierSources;
  /**
   * Aborts when a same-contact follow-up is queued on this turn (#2018). Set only
   * when turn injection is on, the turn is laned, and late delivery is enabled.
   * The delegate handler ends its wait; it does not cancel the specialist.
   */
  inputSignal?: AbortSignal;
  /**
   * When set, skill-activate may only load these skills (#2764). Forwarded onto
   * ToolContext for agents with `allow_discovery: false`.
   */
  activatableSkills?: ReadonlySet<string>;
}

/** Cap on the input rendering passed to the escalation judge — keeps full email bodies and
 *  other large payloads out of the prompt while preserving the recipient/target fields the
 *  judge needs to assess third-party-facing. */
const JUDGE_INPUT_DESCRIPTION_MAX_LENGTH = 1000;

/**
 * Build a concise natural-language description of a skill invocation for the EscalationJudge.
 *
 * The judge's action classifier expects a short description (e.g. "send an email to X") and
 * decides isThirdPartyFacing from the target it sees. We surface the skill's purpose plus a
 * length-capped rendering of its inputs — the recipient/target fields (e.g. `to`) are what
 * let the judge distinguish a reply-to-sender from a message to a third party. The initiating
 * sender identifier and resolved recipient set are JSON-encoded as separate clauses so they
 * survive input truncation and cannot alter the verdict via embedded punctuation (#1815).
 * A vague or truncated description fails safe: the judge leans toward escalate.
 */
function buildActionDescription(
  toolName: string,
  manifest: ToolManifest,
  input: Record<string, unknown>,
  extras?: {
    initiatingSender?: readonly string[];
    resolvedRecipients?: readonly string[] | null;
  },
): string {
  let inputJson: string;
  try {
    inputJson = JSON.stringify(input);
  } catch {
    // Circular or otherwise non-serializable input — describe without it (judge fails safe).
    inputJson = '(input omitted: not serializable)';
  }
  if (inputJson.length > JUDGE_INPUT_DESCRIPTION_MAX_LENGTH) {
    inputJson = inputJson.slice(0, JUDGE_INPUT_DESCRIPTION_MAX_LENGTH) + '…(truncated)';
  }
  // JSON-encode every variable fragment so a header/identifier cannot inject
  // a fake "Resolved recipients:" clause into the classifier prompt.
  const senderLabel = extras?.initiatingSender && extras.initiatingSender.length > 0
    ? JSON.stringify(extras.initiatingSender)
    : JSON.stringify('(unknown)');
  const recipientsLabel = extras?.resolvedRecipients && extras.resolvedRecipients.length > 0
    ? JSON.stringify(extras.resolvedRecipients)
    : JSON.stringify('(not resolved)');
  return (
    `Skill "${toolName}" (${manifest.description}). ` +
    `Initiating sender: ${senderLabel}. ` +
    `Resolved recipients: ${recipientsLabel}. ` +
    `Invocation input: ${inputJson}`
  );
}

/**
 * Why band Gate C held an action it could not review (judge or evidence failure). Exported so
 * the scenario harness can tell that hold from a verdict (#2499).
 */
export const BAND_GATE_C_UNREVIEWED_REASON = 'the reviewer was unavailable to check it';

export class ExecutionLayer {
  private registry: ToolRegistry;
  private skillRegistry?: SkillRegistry;
  private logger: Logger;
  private bus?: EventBus;
  private setupChecklist?: () => Promise<SetupChecklist>;
  private mailboxSignIn?: import('../nylas/mailbox-signin-service.js').MailboxSignInMinter;
  private curiaEmailAddresses?: () => Promise<string[]>;
  private agentRegistry?: AgentRegistry;
  private contactService?: ContactService;
  private outboundGateway?: OutboundGateway;
  private schedulerService?: SchedulerService;
  private entityMemory?: EntityMemory;
  private agentPersona?: AgentPersona;
  private calendarRouter?: CalendarRouter;
  private principalMailboxes?: PrincipalMailboxes;
  private triageServices?: () => import('../principal-mailboxes/triage-services.js').TriageServices | undefined;
  private entityContextAssembler?: EntityContextAssembler;
  private autonomyService?: AutonomyService;
  // secretsService is NOT in capabilityServices — it is infrastructure accessed
  // through ctx.secret(), not a capability granted directly to skill handlers.
  private secretsService?: import('../secrets/secrets-service.js').SecretsService;
  // Saved-card use grants (#1358). Unset in unit setups: card fields then fail closed.
  private cardUseRepo?: import('../secrets/card-use-repo.js').CardUseRepo;
  private cardUseService?: import('../secrets/card-use-service.js').CardUseCapability;
  private executiveProfileService?: import('../executive/service.js').ExecutiveProfileService;
  private officeIdentityService?: import('../identity/service.js').OfficeIdentityService;
  /** Onboarding (#2360) — injected post-construction via setOnboardingService() because it
   *  depends on registryService, which is built after the ExecutionLayer. */
  private onboardingService?: import('../onboarding/onboarding-service.js').OnboardingService;
  /** Deep dive (#2362) — injected post-construction via setDeepDiveService(), built with onboarding. */
  private deepDiveService?: Pick<import('../onboarding/deep-dive/service.js').DeepDiveService, 'startOnce'>;
  private browserService?: BrowserService;
  private bullpenService?: import('../memory/bullpen.js').BullpenService;
  private approvalTrigger?: ApprovalTriggerService;
  private escalationJudge?: EscalationJudge;
  private gating: AutonomyGating;
  private sendEvidence?: Pick<SendEvidenceCollector, 'collect'>;
  private actionLogRepo?: import('../autonomy/action-log-repo.js').ActionLogRepo;
  private approvalDelivery?: import('../autonomy/approval-delivery.js').ApprovalDelivery;
  private auditLogRepo?: import('../audit/audit-log-repo.js').AuditLogRepo;
  private diagnosticsRepo?: import('../diagnostics/diagnostics-repo.js').DiagnosticsRepo;
  private taskRepo?: import('../db/task-repo.js').TaskRepo;
  private workingDocsRepo?: import('../db/working-docs-repo.js').WorkingDocsRepo;
  /** Backs the 'voiceSessions' capability (#2347). */
  private voiceSessions?: Pick<import('../channels/voice/session-store.js').VoiceSessionStore, 'markNotesRequested'>;
  private confidencePipeline?: import('../contacts/confidence-pipeline.js').ConfidencePipeline;
  private tempFileStore?: TempFileStore;
  private readonly infraLlmService?: InfraLlmService;
  private outboundContextService?: OutboundContextService;
  /** Task outreach writer (#2312) — backs the 'taskOutreach' capability. */
  private taskOutreach?: TaskOutreachCapability;
  /** The principal's answer to a personal-data ask (#2312) — backs the 'disclosureDecisions' capability. */
  private disclosureDecisions?: Pick<DisclosureDecisionRecorder, 'recordForApproval'>;
  /** The agent's own contactId — injected into ctx.agentContactId for entity_enrichment default='agent' */
  private agentContactId?: string;
  /** IANA timezone name used for normalizing offset-less timestamp inputs from the LLM. */
  private timezone: string;
  /** Curia's own email address — used by email skills to filter self from CC lists. */
  private selfEmail?: string;
  /** Every owned mailbox — Gate C reply-all exclusion (#1815). Falls back to `selfEmail`. */
  private selfEmails: readonly string[];
  /** Max character length for sanitized skill output before truncation. */
  private skillOutputMaxLength: number;
  /** Configurable fallback timeout for the delegate skill when no timeout_ms is supplied. */
  private defaultDelegateTimeoutMs?: number;
  /** Secret-capture minter — injected post-construction via setSecretCaptureService()
   *  because it depends on registryService, which is built after the ExecutionLayer (#971). */
  private secretCaptureService?: import('../secrets/secret-capture-service.js').SecretCaptureMinter;
  /** Operator-facing console origin + local HTTP port — used by the capture skills to build
   *  the magic-link URL (appOrigin in prod, http://localhost:{httpPort} in dev). */
  private appOrigin?: string;
  private httpPort?: number;
  /** Bypass-ladder thresholds (#1125) governing how much lineage standing a woken/derived task
   *  inherits at the live autonomy score. Defaults to 70 (same-task) / 90 (derived child). */
  private bypassLadder: BypassLadderConfig;
  /** Resumable / plan-adaptive ceiling defaults from tasks.resumableCeilings (#1266). */
  private resumableCeilings: ResumableCeilingsConfig;
  /** Principal verified channel identities — used by Gate C for structural recipient checks (#1301). */
  private principalIdentities: readonly ChannelIdentity[];
  /** Bulk export gates for MCP and attachment exports (#201). */
  private exportControlService?: ExportControlService;
  /** Shared sensitivity classifier (#1419) — available to skills declaring
   *  'sensitivityClassifier' in capabilities. Built once at startup from
   *  yamlConfig.sensitivity_rules and reused across skills and EntityMemory. */
  private sensitivityClassifier?: SensitivityClassifier;
  /** Read-only pending-delegation lookup, attached to `delegate` only (#1858).
   *  Not a manifest capability: declaring one would fail-closed every ExecutionLayer
   *  that loads the real delegate tool without a pool (integration tests, smoke). */
  private openDelegationLookup?: import('../db/queries/pending-delegations.js').OpenDelegationLookup;
  /** Delegated sign-in verification (#2017). When set, every tool input except web-browser's is scrubbed of tracked codes. */
  private verification?: VerificationRuntime;
  /** Shared turn activity registry for the cross-conversation pre-action backstop (#2588). */
  private turnActivity?: TurnActivityRegistry;

  constructor(registry: ToolRegistry, logger: Logger, options?: {
    bus?: EventBus;
    agentRegistry?: AgentRegistry;
    contactService?: ContactService;
    outboundGateway?: OutboundGateway;
    schedulerService?: SchedulerService;
    entityMemory?: EntityMemory;
    agentPersona?: AgentPersona;
    calendarRouter?: CalendarRouter;
    principalMailboxes?: PrincipalMailboxes;
    /** Builds the triage view on demand; called only for a tool that declares 'triageServices' (#2475). */
    triageServices?: () => import('../principal-mailboxes/triage-services.js').TriageServices | undefined;
    entityContextAssembler?: EntityContextAssembler;
    autonomyService?: AutonomyService;
    secretsService?: import('../secrets/secrets-service.js').SecretsService;
    cardUseRepo?: import('../secrets/card-use-repo.js').CardUseRepo;
    cardUseService?: import('../secrets/card-use-service.js').CardUseCapability;
    executiveProfileService?: import('../executive/service.js').ExecutiveProfileService;
    officeIdentityService?: import('../identity/service.js').OfficeIdentityService;
    browserService?: BrowserService;
    bullpenService?: import('../memory/bullpen.js').BullpenService;
    approvalTrigger?: ApprovalTriggerService;
    /** LLM escalation judge — consulted by Gate C only when the tier decision hinges on
     *  whether the action is third-party-facing (a runtime property the manifest can't encode). */
    escalationJudge?: EscalationJudge;
    /**
     * Which policy Gate C follows (#2159). Under 'band' the autonomy score decides and the
     * escalation judge's brief flags an outsider steering Curia or a send that speaks for
     * the principal. Default 'tier'. A gating on the autonomy config overrides it per call
     * (#2312): production stamps this same value there; the scenario suite pins it per case.
     */
    gating?: AutonomyGating;
    /** The drafting turn's evidence, for Gate C's band questions (#2159). */
    sendEvidence?: Pick<SendEvidenceCollector, 'collect'>;
    actionLogRepo?: import('../autonomy/action-log-repo.js').ActionLogRepo;
    approvalDelivery?: import('../autonomy/approval-delivery.js').ApprovalDelivery;
    auditLogRepo?: import('../audit/audit-log-repo.js').AuditLogRepo;
    diagnosticsRepo?: import('../diagnostics/diagnostics-repo.js').DiagnosticsRepo;
    taskRepo?: import('../db/task-repo.js').TaskRepo;
    workingDocsRepo?: import('../db/working-docs-repo.js').WorkingDocsRepo;
    /** Backs the 'voiceSessions' capability (#2347). */
    voiceSessions?: Pick<import('../channels/voice/session-store.js').VoiceSessionStore, 'markNotesRequested'>;
    /** setup-status: the Setup checklist, shared with the console's Setup page (#2358). */
    setupChecklist?: () => Promise<SetupChecklist>;
    /** Backs the 'mailboxSignIn' capability (#2361). */
    mailboxSignIn?: import('../nylas/mailbox-signin-service.js').MailboxSignInMinter;
    /** ceo-inbox list/search: Curia's own addresses, read live (#2409). */
    curiaEmailAddresses?: () => Promise<string[]>;
    confidencePipeline?: import('../contacts/confidence-pipeline.js').ConfidencePipeline;
    tempFileStore?: TempFileStore;
    infraLlmService?: InfraLlmService;
    outboundContextService?: OutboundContextService;
    /** Task outreach writer (#2312) — backs the 'taskOutreach' capability. */
    taskOutreach?: TaskOutreachCapability;
    /** The principal's answer to a personal-data ask (#2312) — backs the 'disclosureDecisions' capability. */
    disclosureDecisions?: Pick<DisclosureDecisionRecorder, 'recordForApproval'>;
    agentContactId?: string;
    timezone?: string;
    selfEmail?: string;
    /** Every owned mailbox address. When omitted, falls back to `[selfEmail]`. */
    selfEmails?: readonly string[];
    skillOutputMaxLength?: number;
    defaultDelegateTimeoutMs?: number;
    appOrigin?: string;
    httpPort?: number;
    bypassLadder?: BypassLadderConfig;
    resumableCeilings?: ResumableCeilingsConfig;
    /** Verified principal channel identities for Gate C principal-only carve-out (#1301). */
    principalIdentities?: readonly ChannelIdentity[];
    /** Bulk export gate service (#201). */
    exportControlService?: ExportControlService;
    /** Shared sensitivity classifier (#1419) — available to skills declaring 'sensitivityClassifier'. */
    sensitivityClassifier?: SensitivityClassifier;
    /** Skill (bundle) registry — enables unified discovery + skill-activate (#1495). */
    skillRegistry?: SkillRegistry;
    /** Pending-delegation lookup for the delegate skill (#1858). */
    openDelegationLookup?: import('../db/queries/pending-delegations.js').OpenDelegationLookup;
    /** Delegated sign-in verification (#2017) — scrubs tracked codes from tool inputs and backs the 'verification' capability. */
    verification?: VerificationRuntime;
    /** One registry shared with every AgentRuntime: holds a risky call another root already made (#2588). */
    turnActivity?: TurnActivityRegistry;
  }) {
    this.registry = registry;
    this.skillRegistry = options?.skillRegistry;
    this.logger = logger;
    this.bus = options?.bus;
    this.setupChecklist = options?.setupChecklist;
    this.mailboxSignIn = options?.mailboxSignIn;
    this.curiaEmailAddresses = options?.curiaEmailAddresses;
    this.agentRegistry = options?.agentRegistry;
    this.contactService = options?.contactService;
    this.outboundGateway = options?.outboundGateway;
    this.schedulerService = options?.schedulerService;
    this.entityMemory = options?.entityMemory;
    this.agentPersona = options?.agentPersona;
    this.calendarRouter = options?.calendarRouter;
    this.principalMailboxes = options?.principalMailboxes;
    this.triageServices = options?.triageServices;
    this.entityContextAssembler = options?.entityContextAssembler;
    this.autonomyService = options?.autonomyService;
    this.secretsService = options?.secretsService;
    this.cardUseRepo = options?.cardUseRepo;
    this.cardUseService = options?.cardUseService;
    this.executiveProfileService = options?.executiveProfileService;
    this.officeIdentityService = options?.officeIdentityService;
    this.browserService = options?.browserService;
    this.bullpenService = options?.bullpenService;
    this.approvalTrigger = options?.approvalTrigger;
    this.escalationJudge = options?.escalationJudge;
    this.gating = options?.gating ?? 'tier';
    this.sendEvidence = options?.sendEvidence;
    this.actionLogRepo = options?.actionLogRepo;
    this.approvalDelivery = options?.approvalDelivery;
    this.auditLogRepo = options?.auditLogRepo;
    this.diagnosticsRepo = options?.diagnosticsRepo;
    this.taskRepo = options?.taskRepo;
    this.workingDocsRepo = options?.workingDocsRepo;
    this.voiceSessions = options?.voiceSessions;
    this.confidencePipeline = options?.confidencePipeline;
    this.tempFileStore = options?.tempFileStore;
    this.infraLlmService = options?.infraLlmService;
    this.outboundContextService = options?.outboundContextService;
    this.agentContactId = options?.agentContactId;
    this.timezone = options?.timezone ?? 'UTC';
    this.selfEmail = options?.selfEmail;
    this.selfEmails = options?.selfEmails
      ?? (options?.selfEmail ? [options.selfEmail] : []);
    this.skillOutputMaxLength = options?.skillOutputMaxLength ?? DEFAULT_SKILL_OUTPUT_MAX_LENGTH;
    this.defaultDelegateTimeoutMs = options?.defaultDelegateTimeoutMs;
    this.appOrigin = options?.appOrigin;
    this.httpPort = options?.httpPort;
    this.bypassLadder = options?.bypassLadder ?? DEFAULT_BYPASS_LADDER;
    this.resumableCeilings = options?.resumableCeilings ?? DEFAULT_RESUMABLE_CEILINGS;
    this.principalIdentities = options?.principalIdentities ?? [];
    this.exportControlService = options?.exportControlService;
    this.sensitivityClassifier = options?.sensitivityClassifier;
    this.openDelegationLookup = options?.openDelegationLookup;
    this.verification = options?.verification;
    this.turnActivity = options?.turnActivity;
    if (this.turnActivity && !this.contactService) {
      // Without contacts no value resolves to a person: two sends to one contact still match
      // as ids, but the hold line cannot name anyone and email attendees are ignored.
      logger.warn('cross-turn backstop: no contact service — contact targets and names are unavailable');
    }
    this.taskOutreach = options?.taskOutreach;
    this.disclosureDecisions = options?.disclosureDecisions;
    if (!this.actionLogRepo) {
      // Once here rather than per call: without the repo no autonomous action reaches the
      // spot-check pool (#2159 Phase 3), and that should not be invisible.
      this.logger.warn({ actionLogRepo: false }, 'execution: spot-check pool disabled: no actionLogRepo');
    }
  }

  /**
   * Capability name → wired service (undefined when absent). One map shared by invoke()
   * and unavailableCapabilities() so the two cannot disagree about what is configured.
   */
  private capabilityServiceMap(outboundGateway: OutboundGateway | undefined): Record<string, unknown> {
    // Explicit lookup map — enumerates every capability-gated service by name.
    // Using a map rather than `(this as Record<string, unknown>)[cap]` keeps TypeScript
    // aware that each field is read, satisfying noUnusedLocals.
    // Field names here MUST match the VALID_CAPABILITIES set in loader.ts.
    const mailboxes = this.principalMailboxes;
    const triage = this.triageServices;
    return {
      bus: this.bus,
      agentRegistry: this.agentRegistry,
      outboundGateway,
      schedulerService: this.schedulerService,
      entityMemory: this.entityMemory,
      calendarRouter: this.calendarRouter,
      // Skills get the narrowed view, never the service with credentials() (F7). Getters, so a
      // view is built only when a tool declares that capability: callers read this map by key.
      get principalMailboxes() { return mailboxes?.forSkills(); },
      // List-only: ids, labels, triage start. No clients (#2475).
      get mailboxDirectory() { return mailboxes?.forDirectory(); },
      // Built only for a tool that declares it (#2475): no credentials in it.
      get triageServices() { return triage?.(); },
      autonomyService: this.autonomyService,
      browserService: this.browserService,
      bullpenService: this.bullpenService,
      executiveProfileService: this.executiveProfileService,
      officeIdentityService: this.officeIdentityService,
      onboardingService: this.onboardingService,
      deepDiveService: this.deepDiveService,
      actionLogRepo: this.actionLogRepo,
      approvalDelivery: this.approvalDelivery,
      auditLogRepo: this.auditLogRepo,
      diagnosticsRepo: this.diagnosticsRepo,
      taskRepo: this.taskRepo,
      workingDocs: this.workingDocsRepo,
      voiceSessions: this.voiceSessions,
      setupChecklist: this.setupChecklist,
      mailboxSignIn: this.mailboxSignIn,
      curiaEmailAddresses: this.curiaEmailAddresses,
      confidencePipeline: this.confidencePipeline,
      // tempFileStore is handled as a special case in the injection loop (writeTempFile closure).
      // Listed here so the missing-cap guard knows it's configured when this.tempFileStore is set.
      tempFileStore: this.tempFileStore,
      // executionLayer injects `this` so approve-action can re-invoke blocked skills
      // with humanApproved: true (see ADR-018). Only approve-action should declare this.
      executionLayer: this,
      // infraLlm is a constrained LLM service (classify/extract only, no raw chat)
      // with full telemetry (llm.call bus events). The narrow API surface IS the
      // security policy — any skill can declare this capability. See #637.
      // Listed here so the missing-cap guard knows it's configured when infraLlmService is set.
      infraLlm: this.infraLlmService,
      // outboundContext bridges outbound message context into skills. The ScopedOutboundContext
      // instance is created per-invocation (pre-scoped with conversationId) in the injection loop.
      // Listed here so the missing-cap guard knows it's configured when outboundContextService is set.
      outboundContext: this.outboundContextService,
      // secretCapture is the mint-only minter for agent-initiated secret capture (#971).
      // Injected as a plain field (default branch in the loop). Listed here so the
      // missing-cap guard fails closed if a skill declares it before it's wired.
      secretCapture: this.secretCaptureService,
      // cardUse files and confirms saved-card checkout approvals (#1358). Plain field injection,
      // restricted to CARD_USE_ALLOWED_TOOLS below.
      cardUse: this.cardUseService,
      // secretResolver injects the by-reference resolver closure (#973), built in the
      // loop below. Backed by secretsService — listed here so the missing-cap guard fails
      // closed when a skill declares the capability but no vault is wired.
      secretResolver: this.secretsService,
      // userSecretIndex injects the names-only `user.*` listing closure (#1497). Backed
      // by secretsService.listUserNames() — listed here so the missing-cap guard fails
      // closed. The actual injection is a scoped closure; this map entry is presence only.
      userSecretIndex: this.secretsService,
      // sensitivityClassifier (#1419) — plain field injection, no special-casing needed.
      // Classifies free text against config sensitivity_rules; shared with EntityMemory.
      sensitivityClassifier: this.sensitivityClassifier,
      // verification (#2017) — plain field injection: the service, code tracker and ask channel.
      verification: this.verification,
      // taskOutreach (#2312) — plain field injection: record outreach for a task-bound turn.
      taskOutreach: this.taskOutreach,
      // disclosureDecisions (#2312) — plain field injection: approve/deny record the principal's answer to an ask.
      disclosureDecisions: this.disclosureDecisions,
    };
  }

  /**
   * The outbound-context capability for one invocation, scoped to its conversation.
   * Attribution (#1972): the platform, not the model's context_bridge JSON, decides
   * who owns a reply. That needs the roster; without one, entries pass through as
   * written (unit-test wiring only — bootstrap always passes it).
   */
  private scopedOutboundContext(
    service: OutboundContextService,
    conversationId: string,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
  ): ScopedOutboundContext {
    const roster = this.agentRegistry ? rosterFromRegistry(this.agentRegistry) : undefined;
    return new ScopedOutboundContext(
      service,
      conversationId,
      roster
        ? {
            roster,
            relayRequester: relayRequesterFor({
              channelId: options?.channelId,
              taskMetadata: options?.taskMetadata,
              invokingAgentId: options?.agentId,
              roster,
            }),
            log: skillLogger,
          }
        : undefined,
      // A live verification for the task (pending, or expired within the recent window)
      // suppresses the task-wake auto-bind (#2017).
      this.verification
        ? async (taskId) => (await this.verification!.service.liveForTask(taskId)) !== null
        : undefined,
    );
  }

  /** Declared capabilities this layer cannot satisfy — the same check invoke() fails closed on. */
  private missingCapabilities(caps: readonly string[], services: Record<string, unknown>): string[] {
    return caps.filter(cap => {
      if (cap === 'toolSearch') return false; // toolSearch is synthesized, not a field on `this`
      if (cap === 'skillRegistry') return this.skillRegistry === undefined;
      return services[cap] === undefined;
    });
  }

  /**
   * Capabilities `toolName` declares that this layer has no service for. A non-empty
   * result means invoke() will refuse the tool. Lets a caller that deliberately leaves
   * services unwired (the test-mode stack, #1966) report which tools are disabled.
   */
  unavailableCapabilities(toolName: string): string[] {
    const caps = this.registry.get(toolName)?.manifest.capabilities ?? [];
    return this.missingCapabilities(caps, this.capabilityServiceMap(this.outboundGateway));
  }

  /**
   * The part of a successful `toolName` result that is source text for identifier
   * provenance (#2061), or null. Null unless the manifest sets `provenance_source`, and
   * for a call that reads drafts (a `folder` naming drafts, or a `draft_id`): a draft may
   * be Curia's, and for an object result invoke() collapsed to a truncated string.
   * Otherwise every string in the result except messages from Curia's own
   * addresses and drafts (provenanceSourceText). The runtime asks after each result, so a
   * stubbed result in smoke or scenarios is recorded just like a real one.
   */
  provenanceSourceText(toolName: string, input: Record<string, unknown>, data: unknown): string | null {
    if (this.registry.get(toolName)?.manifest.provenance_source !== true) return null;
    const folder = input['folder'];
    if (typeof folder === 'string' && /draft/i.test(folder)) return null;
    if (input['draft_id'] !== undefined && input['draft_id'] !== null && input['draft_id'] !== '') return null;
    // An object result collapsed to a truncated string has lost the structure that tells
    // Curia's own messages and drafts apart, so none of it counts.
    if (typeof data === 'string' && data.endsWith(OBJECT_OUTPUT_TRUNCATED_MARKER)) return null;
    // web-browser: only the top frame's prose (#2498). Its other fields (url, redirects,
    // errors) repeat what the agent passed, and frames hold other origins' text.
    if (toolName === 'web-browser') {
      const content = data !== null && typeof data === 'object' ? (data as Record<string, unknown>)['content'] : undefined;
      return typeof content === 'string' ? mainFrameProse(content) : null;
    }
    return provenanceSourceText(data, this.selfEmails);
  }

  /**
   * Whether `toolName`'s results can repeat text the agent supplied, so an identifier the
   * agent wrote in an earlier call of these tools must not count as sourced by a later
   * result (#2498): a page that echoes its URL ("results for …"), a form that shows back
   * what was typed into it, a session's later page that shows an earlier entry. The web
   * tools render pages the agent chose and drove. Mail and file reads return stored data,
   * and web-search returns other sites' pages for a query, so neither is listed.
   */
  isAgentEchoSource(toolName: string): boolean {
    return AGENT_ECHO_SOURCE_TOOLS.has(toolName) && this.registry.get(toolName)?.manifest.provenance_source === true;
  }

  /**
   * The text the agent supplied to an echo-prone source tool, to record before the call
   * runs so its result, and any later echo-prone result in the conversation or browser
   * session, cannot verify it. Null for any other tool. Over-collecting only refuses more,
   * so it covers the forms a page can show back that the raw strings miss:
   * - every string in the input (URLs, typed text, selected values, selectors);
   * - each of them percent-decoded, once and twice (`sam%40x.com`, `sam%2540x.com`), with `+`
   *   read both as a space and as itself (`sam%2Btag%40x.com`);
   * - typed and selected values (`text`, `value`) joined in order, for runs of up to three
   *   (`sam` typed into one field and `@x.com` picked in the next show up as one address).
   *
   * Known residual gap (accepted by the maintainer, #2498): an address typed in pieces
   * across separate browser calls (`sam` in one, `@x.com` in the next) is not excluded,
   * because only one call's values are joined. Closing it would mean tracking typed
   * fragments per session; the cost and memory held outweigh a two-call, agent-authored case.
   */
  provenanceAgentInputText(toolName: string, input: Record<string, unknown>): string | null {
    if (!this.isAgentEchoSource(toolName)) return null;
    const raw = provenanceSourceText(input, []);
    // Once and twice, with `+` as a space (a query string) and kept (`sam+tag@x.com`).
    const decoded: string[] = [];
    for (const plusAsSpace of [true, false]) {
      const once = percentDecode(raw, plusAsSpace);
      decoded.push(once, percentDecode(once, plusAsSpace));
    }
    const steps = Array.isArray(input['actions']) ? input['actions'] : [input];
    const values: string[] = [];
    // Characters entered with press_key ("s", "a", "Shift+M", "Space"): consecutive ones
    // are one typed value, flushed by any other step or a non-character key (Tab, Enter).
    // Editing keys do not end a run: Backspace removes the last character, so `sam@e.com`,
    // five Backspaces, `x.com` leaves `sam@x.com` in the field. Keys that move the caret or
    // delete elsewhere are not reconstructed: recordAgentInputBeforeCall marks the browser
    // session unable to verify anything from then on (keyedRunMovesCaret).
    let keyed = '';
    let rawKeyed = '';
    const keyedRuns: string[] = [];
    const flushKeyed = (): void => {
      if (keyed !== '') {
        values.push(keyed);
        keyedRuns.push(keyed);
      }
      if (rawKeyed !== '') keyedRuns.push(rawKeyed);
      keyed = '';
      rawKeyed = '';
    };
    for (const step of steps) {
      if (step === null || typeof step !== 'object') {
        flushKeyed();
        continue;
      }
      const fields = step as Record<string, unknown>;
      const key = fields['key'];
      if (typeof key === 'string') {
        const char = keyedCharacter(key);
        if (char !== null) {
          keyed += char;
          rawKeyed += char;
        } else if (key === 'Backspace') {
          keyed = [...keyed].slice(0, -1).join('');
        } else if (isCaretOrDeleteKey(key) && rawKeyed !== '') {
          // Inside a typed run: the run continues; the session is marked unverifiable.
        } else {
          flushKeyed();
        }
      } else {
        flushKeyed();
      }
      for (const field of ['text', 'value']) {
        const value = fields[field];
        if (typeof value === 'string' && value !== '') values.push(value);
      }
    }
    flushKeyed();
    const joined: string[] = [];
    for (let i = 0; i < values.length; i++) {
      for (let run = 2; run <= 3 && i + run <= values.length; run++) joined.push(values.slice(i, i + run).join(''));
    }
    return [raw, ...decoded, ...keyedRuns, ...joined].join('\n');
  }

  /**
   * Inject the secret-capture minter after construction.
   * Called from index.ts once registryService (which the system-name allowlist depends on)
   * is available. Mirrors setAgentContactId's post-bootstrap injection pattern (#971).
   */
  setSecretCaptureService(svc: import('../secrets/secret-capture-service.js').SecretCaptureMinter): void {
    this.secretCaptureService = svc;
  }

  /**
   * Inject the onboarding service after construction (#2360). Called from index.ts once
   * registryService (which the service enables capabilities through) is available.
   */
  setOnboardingService(svc: import('../onboarding/onboarding-service.js').OnboardingService): void {
    this.onboardingService = svc;
  }

  /** Inject the deep-dive service after construction (#2362), alongside the onboarding service. */
  setDeepDiveService(svc: Pick<import('../onboarding/deep-dive/service.js').DeepDiveService, 'startOnce'>): void {
    this.deepDiveService = svc;
  }

  /**
   * Sanitize a skill error message and wrap it in <skill_error> tags.
   *
   * Wrapping in a structured tag serves two purposes:
   * 1. The tool.result bus event carries clearly-typed error data for the audit log.
   * 2. If the error string ever reaches the LLM directly, it reads as structured data
   *    rather than a free-form instruction that could be mistaken for a system directive.
   *
   * The downstream runtime pipeline (classifySkillError → formatTaskError) will further
   * sanitize and XML-escape this before injecting it into LLM history — the skill_error
   * tag passes through sanitizeOutput() unchanged because it is not on the dangerous-tag
   * list (system/instruction/prompt/role/script), so the full tagged string ends up in the
   * <message> field of the <task_error> block where the LLM can interpret it correctly.
   */
  private wrapSkillError(message: string): string {
    // Strip dangerous tags and redact secrets from the error message itself before
    // wrapping — error messages can contain user-supplied values (e.g., timestamp
    // inputs) or external content (e.g., HTTP response bodies) that are injection risks.
    const maxLength = Math.max(this.skillOutputMaxLength, SKILL_ERROR_MIN_LENGTH);
    const sanitized = sanitizeOutput(message, { maxLength });
    return `<skill_error>${sanitized}</skill_error>`;
  }

  /**
   * Update the agent's own contactId after bootstrap has seeded it.
   * Called from index.ts once the agent self-identity is resolved.
   */
  setAgentContactId(contactId: string): void {
    this.agentContactId = contactId;
  }

  /**
   * The escalation judge's description of a call (buildActionDescription), with any tracked
   * sign-in code scrubbed (#2017). Every judge prompt goes through here: the scrub-exempt
   * tool's input still carries the real code, and the judge needs the action, not the code.
   * Every other tool's input was already scrubbed on entry; scrubbing again is a no-op.
   */
  private describeActionForJudge(
    toolName: string,
    manifest: ToolManifest,
    input: Record<string, unknown>,
    extras?: Parameters<typeof buildActionDescription>[3],
  ): string {
    const tracker = this.verification?.tracker;
    return buildActionDescription(toolName, manifest, tracker ? tracker.scrubDeep(input) : input, extras);
  }

  /**
   * True when `input` still carries a tracked sign-in code (#2017). Only the scrub-exempt
   * tool can: every other tool's input was scrubbed on entry. Such an input is never queued
   * for approval, because an approval stores the input verbatim (and re-runs it on approve)
   * and shows it to the approver: the code would land in the approval row, the digest
   * mention and the approval message. Scrubbing the stored copy is no answer either: the
   * approved call would then type "[sign-in code]".
   */
  private holdsUnscrubbedCode(toolName: string, input: Record<string, unknown>): boolean {
    const tracker = this.verification?.tracker;
    if (!tracker || toolName !== SIGN_IN_CODE_SCRUB_EXEMPT_TOOL) return false;
    return JSON.stringify(tracker.scrubDeep(input)) !== JSON.stringify(input);
  }

  /**
   * Build the advisory error message for a gate block, optionally triggering
   * an approval request via ApprovalTriggerService.
   *
   * When the trigger is wired and taskEventId is available, creates a
   * pending_approval row and enriches the error with the approval status.
   * Otherwise, returns the existing error message unchanged (fail-open).
   */
  private async buildGateError(
    toolName: string,
    input: Record<string, unknown>,
    currentScore: number,
    requiredScore: number,
    actionRisk: string | number,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    sendResolution?: readonly SendRecipientPin[],
    sendingThreshold: number = requiredScore,
    // The raw lineage: `options.taskMetadata` is the ladder's effective copy, which demotes a
    // woken principal to agent and would drop the unverified-requester flag (GHSA-p49r-jqh2-v668).
    lineageTaskMetadata: InvokeOptions['taskMetadata'] = options?.taskMetadata,
  ): Promise<string> {
    const baseMsg =
      `Tool '${toolName}' blocked — autonomy score is ${currentScore}, ` +
      `but this skill (action_risk: ${String(actionRisk)}) requires ${requiredScore}. `;

    if (this.holdsUnscrubbedCode(toolName, input)) return baseMsg + NO_APPROVAL_FOR_SIGN_IN_CODE;
    if (NO_QUEUED_APPROVAL_TOOLS.has(toolName)) {
      // No approval row, so the digest is the principal's only sign that a draft is waiting (#2474).
      // Only Gates A/B reach here (both scores known); Gate C goes through buildTierGateError.
      // An outsider-originated call is skipped: the gateway files nothing for it either, and
      // an outsider repeating the call must not be able to add digest noise.
      if (!isPrincipalOriginated(options?.taskMetadata) && !isOutsiderOriginated(options?.taskMetadata)) {
        // The digest names what sending needs (the tool's own threshold), which can exceed the
        // 60 Gate A refuses at: the principal must not read 60 as enough when Gate B would refuse.
        await this.publishPrincipalMailboxRefusal(currentScore, sendingThreshold, options, skillLogger);
      }
      return baseMsg + NO_APPROVAL_FOR_PRINCIPAL_MAILBOX_SEND;
    }

    // Approval trigger — only if wired and task context is available.
    if (this.approvalTrigger && options?.taskEventId) {
      try {
        const result = await this.approvalTrigger.request({
          taskId: options.taskEventId,
          // Raised on an unauthenticated principal turn: delivered only on a verified channel (GHSA-p49r-jqh2-v668).
          requesterUnverified: hasUnauthenticatedPrincipalLineage(lineageTaskMetadata),
          conversationId: options.conversationId,
          toolName,
          actionRisk: String(actionRisk),
          input: await this.approvalInput(toolName, input, skillLogger, lineageTaskMetadata),
          displayInput: await this.approvalDisplayInput(toolName, input, skillLogger),
          currentScore,
          requiredScore,
          ...(sendResolution && sendResolution.length > 0 ? { sendResolution } : {}),
        });
        if (!result.created) {
          return (
            `Tool '${toolName}' blocked — an approval request for this action ` +
            `is already pending (ref: ${result.existingShortRef}).`
          );
        }
        // The trigger notifies no one; the agent delivers it on one channel (#2159).
        return baseMsg + approvalAdvisory(result.shortRef, options?.agentId, result.approvalNumber);
      } catch (err) {
        // Approval trigger failure should not change the gate behavior.
        // The skill is still blocked; we just can't create the approval row.
        skillLogger.warn(
          { err, toolName },
          'approval trigger failed — returning standard gate error',
        );
      }
    }

    // Fallback: no trigger, no taskEventId, or trigger failed
    return baseMsg + `The principal can raise the score with the set-autonomy skill.`;
  }

  /**
   * Build the advisory error message for Gate C (tier-based block).
   * Creates an approval request when the trigger is wired; falls back to a static message.
   */
  private async buildTierGateError(
    toolName: string,
    input: Record<string, unknown>,
    initiatingTier: string,
    actionRisk: string | number,
    currentScore: number,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    sendResolution?: readonly SendRecipientPin[],
    /** Band gating (#2159): why the band asks first. Replaces the tier wording when set. */
    bandReason?: string,
  ): Promise<string> {
    const baseMsg = bandReason
      ? `Tool '${toolName}' needs the principal's approval: ${bandReason}. `
      : `Tool '${toolName}' blocked — the initiating contact's tier ('${initiatingTier}') ` +
        `does not permit ${String(actionRisk)}-risk actions without approval. `;

    if (this.holdsUnscrubbedCode(toolName, input)) return baseMsg + NO_APPROVAL_FOR_SIGN_IN_CODE;
    if (NO_QUEUED_APPROVAL_TOOLS.has(toolName)) return baseMsg + NO_APPROVAL_FOR_PRINCIPAL_MAILBOX_SEND;

    if (this.approvalTrigger && options?.taskEventId) {
      try {
        const result = await this.approvalTrigger.request({
          taskId: options.taskEventId,
          // Raised on an unauthenticated principal turn: delivered only on a verified channel (GHSA-p49r-jqh2-v668).
          requesterUnverified: hasUnauthenticatedPrincipalLineage(options.taskMetadata),
          conversationId: options.conversationId,
          toolName,
          actionRisk: String(actionRisk),
          input: await this.approvalInput(toolName, input, skillLogger, options.taskMetadata),
          displayInput: await this.approvalDisplayInput(toolName, input, skillLogger),
          currentScore,
          requiredScore: currentScore,
          reason: bandReason
            ? `Curia wanted to run '${toolName}', and ${bandReason}.`
            : `Curia wanted to run '${toolName}', but the initiating contact's tier ` +
              `('${initiatingTier}') requires approval for ${String(actionRisk)}-risk actions.`,
          ...(sendResolution && sendResolution.length > 0 ? { sendResolution } : {}),
        });
        if (!result.created) {
          return (
            `Tool '${toolName}' blocked — an approval request for this action ` +
            `is already pending (ref: ${result.existingShortRef}).`
          );
        }
        // The trigger notifies no one; the agent delivers it on one channel (#2159).
        return baseMsg + approvalAdvisory(result.shortRef, options?.agentId, result.approvalNumber);
      } catch (err) {
        skillLogger.warn(
          { err, toolName },
          'tier gate approval trigger failed — returning standard gate error',
        );
      }
    }

    return baseMsg + `No approval request was created — the principal must authorize this action manually.`;
  }

  /**
   * The advisory for an elevated call the principal directed on a voice call that is no longer
   * live (#2495). Files an approval request the principal confirms through the usual path; on
   * approval, approve-action replays it inside the principal's live turn. Falls back to asking
   * the principal to repeat the request on a live channel when no request can be filed.
   */
  private async buildElevatedConfirmationError(
    toolName: string,
    input: Record<string, unknown>,
    actionRisk: string | number,
    currentScore: number,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    /** Set when the turn matched the principal on a channel that did not prove it (GHSA-p49r-jqh2-v668). */
    unverifiedVia?: string,
  ): Promise<string> {
    const why = unverifiedVia
      ? `this message came from the principal's ${unverifiedChannelLabel(unverifiedVia)}, which cannot prove the principal sent it`
      : 'the principal asked for it on a call that is no longer live';
    const baseMsg =
      `Not done yet: '${toolName}' needs the principal's confirmation, because ${why}. ` +
      `This is not a missing capability; never say Curia cannot do it. `;
    const fallback = unverifiedVia
      ? baseMsg + 'No confirmation could be filed, so it was not done and nothing is waiting. Tell the principal; to go ahead, ' +
        'they can ask again on Signal, Slack or the phone app.'
      : baseMsg + 'No approval request was created. Tell the principal it is waiting for their go-ahead: ' +
        'they can confirm by asking again on any channel.';

    if (this.holdsUnscrubbedCode(toolName, input)) return fallback;
    if (!this.approvalTrigger || !options?.taskEventId) return fallback;

    try {
      const result = await this.approvalTrigger.request({
        taskId: options.taskEventId,
        // Raised on an unauthenticated principal turn: delivered only on a verified channel (GHSA-p49r-jqh2-v668).
        requesterUnverified: hasUnauthenticatedPrincipalLineage(options.taskMetadata),
        conversationId: options.conversationId,
        toolName,
        actionRisk: String(actionRisk),
        input: await this.approvalInput(toolName, input, skillLogger, options.taskMetadata),
        displayInput: await this.approvalDisplayInput(toolName, input, skillLogger),
        currentScore,
        requiredScore: currentScore,
        // Neutral on who asked: the tool call came from an agent, which may have read untrusted
        // content since. The principal judges the action.
        reason: unverifiedVia
          ? `Curia wanted to run '${toolName}' for a message from your ${unverifiedChannelLabel(unverifiedVia)}. ` +
            `That channel can't prove you sent it, so it needs your confirmation.`
          : `Curia wanted to run '${toolName}' for work handed off from the principal's voice call. ` +
            `It is an elevated action, so it needs the principal's confirmation now that the call is no longer live.`,
      });
      if (!result.created) {
        return baseMsg + `A confirmation request for it is already pending (ref: ${result.existingShortRef}).`;
      }
      return baseMsg + approvalAdvisory(result.shortRef, options.agentId, result.approvalNumber);
    } catch (err) {
      // On an unverified principal turn the confirmation is the only way the action can happen: log it loudly.
      skillLogger[unverifiedVia ? 'error' : 'warn']({ err, toolName }, 'elevated confirmation: approval trigger failed — returning fallback advisory');
      return fallback;
    }
  }

  /**
   * An approval answered (approve, deny or dismiss) from a channel that cannot prove it was the
   * principal (GHSA-p49r-jqh2-v668). The answer is not taken; the approval is re-sent to the
   * principal on a verified channel to answer there. Returns the advisory for the agent.
   */
  private async buildUnverifiedAnswerError(
    input: Record<string, unknown>,
    via: string,
    skillLogger: Logger,
  ): Promise<string> {
    const ref = typeof input['short_ref'] === 'string' ? input['short_ref'].trim() : '';
    const named = ref === '' ? 'the pending approval' : `approval ${ref}`;
    const baseMsg =
      `Not done: approvals cannot be answered from the principal's ${unverifiedChannelLabel(via)}, because that channel ` +
      `cannot prove the principal sent it. This is not a missing capability; never say Curia cannot do it. `;
    if (!this.approvalDelivery) return baseMsg + `Tell the principal ${named} is waiting for them in the console.`;
    try {
      const result = await this.approvalDelivery.redeliverForVerification(ref, via);
      if (result.delivered) {
        return baseMsg + `Curia sent ${named} to the principal on ${VERIFIED_CHANNEL_NAMES[result.channel] ?? result.channel} ` +
          'to answer there. Tell them it is waiting there; do not ask them to repeat it.';
      }
      switch (result.reason) {
        case 'not_found':
          return baseMsg + `There is no pending approval ${ref === '' ? 'to answer' : ref}; it may have been answered or expired.`;
        case 'ambiguous':
          return baseMsg + 'Several approvals are pending. Ask the principal which approval number they meant; ' +
            'Curia then sends that one to a verified channel to answer.';
        case 'rate_limited':
          return baseMsg + `Too many unverified requests this hour, so ${named} waits for the principal in the console and the next digest.`;
        case 'verified_channel_required':
          return baseMsg + `The principal has no verified channel (Signal, Slack or the phone app) to answer on; ${named} waits in the console.`;
        default:
          return baseMsg + `Curia could not re-send ${named}; it waits for the principal in the console.`;
      }
    } catch (err) {
      skillLogger.warn({ err }, 'unverified approval answer: re-send failed');
      return baseMsg + `Tell the principal ${named} is waiting for them in the console.`;
    }
  }

  /**
   * Publish authorization.decision for a Gate C allow/escalate outcome (#1379).
   * Awaits the write-ahead audit publish and fail-closes (returns a failed
   * ToolResult) when it rejects so an allow cannot proceed without a durable
   * authorization record. When no bus is wired, returns null (unchanged).
   */
  private async publishGateCDecision(
    decision: 'allow' | 'escalate',
    toolName: string,
    tier: ContactTier | 'unresolved',
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    recipientCount?: number,
  ): Promise<ToolResult | null> {
    if (!this.bus) return null;

    // Validate originator shape before narrowing (malformed metadata must not
    // place non-strings into the audit payload). Cast through unknown after the
    // runtime check per repo policy.
    const rawOriginator: unknown = options?.taskMetadata?.['originator'];
    let contactId: string | undefined;
    let channel: string | undefined = options?.channelId;
    if (rawOriginator !== null && typeof rawOriginator === 'object') {
      const originator = rawOriginator as unknown as {
        contactId?: unknown;
        channel?: unknown;
      };
      if (typeof originator.contactId === 'string') contactId = originator.contactId;
      if (typeof originator.channel === 'string') channel = originator.channel;
    }

    try {
      await this.bus.publish('execution', createAuthorizationDecision({
        decision,
        gate: 'gate_c',
        contactId,
        tier,
        channel,
        action: toolName,
        subjectSummary: formatAuthorizationSubjectSummary({
          decision,
          gate: 'gate_c',
          contactId,
          tier,
          channel,
          action: toolName,
        }),
        agentId: options?.agentId,
        taskEventId: options?.taskEventId,
        conversationId: options?.conversationId,
        parentEventId: options?.taskEventId ?? options?.parentEventId,
        sourceLayer: 'execution',
        ...(recipientCount !== undefined ? { recipientCount } : {}),
      }));
      return null;
    } catch (err) {
      skillLogger.warn({ err, toolName }, 'Gate C: failed to publish authorization.decision event — failing closed');
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' blocked — failed to audit Gate C authorization.decision (fail-closed).`,
        ),
      };
    }
  }

  /**
   * Build the advisory error for bulk export gate blocks (#201).
   * Restricted bulk blocks do not create approval rows.
   */
  private async buildExportGateError(
    toolName: string,
    input: Record<string, unknown>,
    message: string,
    items: import('../security/export-controls.js').ExportItem[],
    actionRisk: string | number,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
  ): Promise<string> {
    const itemSummary = ExportControlServiceClass.formatItemSummary(items);
    const baseMsg = `${message}\n\nItems:\n${itemSummary}\n`;

    if (this.holdsUnscrubbedCode(toolName, input)) return baseMsg + NO_APPROVAL_FOR_SIGN_IN_CODE;

    if (this.approvalTrigger && options?.taskEventId) {
      try {
        const exportItems = items.map((i) => ({
          node_id: i.nodeId,
          label: i.label,
          sensitivity: i.sensitivity,
        }));
        const result = await this.approvalTrigger.request({
          taskId: options.taskEventId,
          // Raised on an unauthenticated principal turn: delivered only on a verified channel (GHSA-p49r-jqh2-v668).
          requesterUnverified: hasUnauthenticatedPrincipalLineage(options.taskMetadata),
          conversationId: options.conversationId,
          toolName,
          actionRisk: String(actionRisk),
          input: { ...(await this.approvalInput(toolName, input, skillLogger, options.taskMetadata)), export_items: exportItems },
          displayInput: {
            ...(await this.approvalDisplayInput(toolName, input, skillLogger)),
            export_items: exportItems,
          },
          currentScore: 0,
          requiredScore: 0,
          reason: `${message}\n\n${itemSummary}`,
        });
        if (!result.created) {
          return (
            baseMsg +
            `An approval request for this export is already pending (ref: ${result.existingShortRef}).`
          );
        }
        // The trigger notifies no one; the agent delivers it on one channel (#2159).
        return baseMsg + approvalAdvisory(result.shortRef, options?.agentId, result.approvalNumber);
      } catch (err) {
        skillLogger.warn({ err, toolName }, 'export gate approval trigger failed');
      }
    }

    return baseMsg + 'No approval request was created.';
  }

  /**
   * Resolve outbound recipients for Gate C (#1815). Prefers an async
   * `resolveRecipients` hook (email-reply); otherwise uses the sync parser.
   * `resolutionFailed` is true only when an async resolver ran and returned null
   * or threw — the gate must escalate rather than allow.
   * `inputError` is set when the resolver rejects malformed input before any
   * gateway call (e.g. UUID-shaped reply_to_message_id — #1817); callers should
   * return that error to the agent instead of a generic Gate C escalate.
   */
  private async resolveGateCRecipients(
    toolName: string,
    input: Record<string, unknown>,
    skillLogger: Logger,
    fetchMessage?: (
      messageId: string,
      accountId?: string,
    ) => ReturnType<OutboundGateway['getEmailMessage']>,
  ): Promise<{
    recipients: string[] | null;
    resolutionFailed: boolean;
    inputError?: string;
    inputErrorKind?: 'message-id-shape' | 'unknown-account';
  }> {
    const found = findCarveoutSkill(toolName);
    if (!found) return { recipients: null, resolutionFailed: false };

    if (found.carveout.resolveRecipients) {
      try {
        const recipients = await found.carveout.resolveRecipients(input, {
          fetchMessage: fetchMessage ?? (this.outboundGateway
            ? (messageId, accountId) => this.outboundGateway!.getEmailMessage(messageId, accountId)
            : undefined),
          selfEmails: this.selfEmails,
        });
        if (recipients === null) return { recipients: null, resolutionFailed: true };
        return { recipients, resolutionFailed: false };
      } catch (err) {
        if (err instanceof ReplyToMessageIdShapeError) {
          return {
            recipients: null,
            resolutionFailed: true,
            inputError: err.message,
            inputErrorKind: 'message-id-shape',
          };
        }
        if (err instanceof UnknownEmailAccountError) {
          return {
            recipients: null,
            resolutionFailed: true,
            inputError: err.message,
            inputErrorKind: 'unknown-account',
          };
        }
        skillLogger.warn(
          { err, toolName },
          'autonomy gate: Gate C recipient resolution failed — failing closed (#1815)',
        );
        return { recipients: null, resolutionFailed: true };
      }
    }

    return { recipients: found.carveout.parseRecipients(input), resolutionFailed: false };
  }

  /**
   * The copy of a send skill's input that an approval shows the principal (#2033).
   *
   * Each reference is resolved to "address (contact "Name")". The stored payload
   * stays the agent's own input, so approval re-runs the skill as called (and
   * re-resolves the reference then). Display only: a failed lookup shows the
   * reference as written and never blocks the approval. Raw-address inputs are
   * retired and refused before any gate (#2041), so none reaches an approval.
   */
  /** What an approval stores as the call's input: a calendar call is bound to its sole mailbox (#2475). */
  private async approvalInput(
    toolName: string,
    input: Record<string, unknown>,
    skillLogger: Logger,
    lineageTaskMetadata: InvokeOptions['taskMetadata'],
  ): Promise<Record<string, unknown>> {
    const bound = this.calendarRouter ? await bindApprovalMailbox(this.calendarRouter, skillLogger, toolName, input) : input;
    // A reply asked for on an unverified principal turn answers the sender only. The approved
    // replay runs on the approver's verified turn, and the reply's recipients come from the
    // thread at run time, where the approver cannot see what a forged message added, so the
    // restriction rides in the stored input (GHSA-p49r-jqh2-v668).
    return toolName === 'email-reply' && hasUnauthenticatedPrincipalLineage(lineageTaskMetadata)
      ? { ...bound, sender_only: true }
      : bound;
  }

  private async approvalDisplayInput(
    toolName: string,
    input: Record<string, unknown>,
    skillLogger: Logger,
  ): Promise<Record<string, unknown>> {
    const skill = RECIPIENT_REFERENCE_SKILLS[toolName];
    if (!skill) return input;
    const shown: Record<string, unknown> = { ...input };

    // References were checked before the gates, so a failure here is a lookup
    // error or a change since then.
    for (const field of skill.references) {
      const value = input[field];
      if (typeof value !== 'string' || !value.trim() || !this.contactService) continue;
      const entries = skill.channel === 'email' ? splitCommaSeparatedAddresses(value) : [value.trim()];
      const parts: string[] = [];
      for (const entry of entries) {
        if (parseRecipientReference(entry) === null) {
          parts.push(entry);
          continue;
        }
        const resolved = await resolveRecipientReference(
          entry,
          skill.channel,
          { field },
          { contactService: this.contactService, principalContactId: this.principalIdentities[0]?.contactId },
        );
        if (resolved.ok) {
          parts.push(formatResolvedRecipient(resolved));
        } else if (resolved.cause !== undefined) {
          skillLogger.warn({ err: resolved.cause, toolName }, 'approval display: recipient reference lookup failed — showing it unresolved');
          parts.push(`${entry} (contact lookup failed)`);
        } else {
          parts.push(`${entry} (could not be resolved)`);
        }
      }
      shown[field] = parts.join(', ');
    }
    return shown;
  }

  /**
   * Check and resolve a send skill's recipient references (#2033, ADR-047), before
   * any gate runs.
   *
   * - A retired raw-address input (#2041) is refused. It is not ignored: dropping a
   *   cc list would send to fewer people than the agent asked for.
   * - Every entry in a reference input (`to`, `cc`, `recipient`) must be a contact
   *   UUID or "principal". An address or a template token there is refused with the
   *   resolver's message, before any lookup. An input listed in `addresses`
   *   (email-reply's cc, #2131) also passes a well-formed address through unresolved.
   * - References resolve through the same resolver the skill uses, including a
   *   `#label` hint (`principal#personal`, #2047), so the gate sees the address the
   *   skill will send to.
   *
   * Returns reference → address. Without a contact service the map is empty: the
   * skill still resolves (and fails closed) itself, and Gate C refuses any reference
   * it cannot look up.
   */
  private async resolveSendSkillReferences(
    toolName: string,
    input: Record<string, unknown>,
    skillLogger: Logger,
  ): Promise<
    | { ok: true; resolved: Map<string, string>; pins: SendRecipientPin[] }
    | { ok: false; error: string; errorType?: ErrorType }
  > {
    const resolved = new Map<string, string>();
    const pins: SendRecipientPin[] = [];
    const skill = RECIPIENT_REFERENCE_SKILLS[toolName];
    if (!skill) return { ok: true, resolved, pins };
    const entriesOf = (value: unknown): string[] => {
      if (typeof value !== 'string' || !value.trim()) return [];
      return skill.channel === 'email' ? splitCommaSeparatedAddresses(value) : [value.trim()];
    };

    const retired = findRetiredRecipientField(skill, input);
    if (retired) {
      skillLogger.info({ toolName, field: retired }, 'send recipient refused: a retired raw-address input (#2041)');
      return { ok: false, error: retiredRecipientFieldError(skill, retired) };
    }

    // Each reference costs a contact read before any gate. Bound the fan-out from a
    // long list; the handler's own length cap runs later. A literal address in an
    // input that takes one (email-reply's cc) costs no read and is not counted.
    const referenceCount = new Set(skill.references.flatMap((field) =>
      entriesOf(input[field]).filter((entry) =>
        !skill.addresses?.includes(field) || parseRecipientReference(entry) !== null),
    )).size;
    if (referenceCount > MAX_SEND_REFERENCES) {
      return { ok: false, error: `Too many recipients (${referenceCount}); the limit is ${MAX_SEND_REFERENCES}. Nothing was sent.` };
    }

    for (const field of skill.references) {
      const takesAddresses = skill.addresses?.includes(field) ?? false;
      const value = input[field];
      // `cc: ","` is not `cc: ""` (sender-only on email-reply). Refuse it here so no
      // approval is filed for a reply the handler would refuse (#2131).
      if (takesAddresses && typeof value === 'string' && value.trim() && entriesOf(value).length === 0) {
        skillLogger.info({ toolName, field }, 'send recipient refused: an explicit list with no entries (#2131)');
        return { ok: false, error: emptyRecipientListError(field) };
      }
      for (const entry of entriesOf(value)) {
        if (resolved.has(entry.trim())) continue;
        const parsed = parseRecipientReference(entry);
        const isReference = parsed !== null;
        // An address in an input that takes one is sent as written (#2131). Anything
        // else there that is not a reference is refused before any gate.
        if (!isReference && takesAddresses) {
          const error = addressOrReferenceError(entry, skill.channel, field);
          if (error === null) continue;
          skillLogger.info({ toolName, field }, 'send recipient refused: neither an address nor a reference (#2131)');
          return { ok: false, error };
        }
        if (isReference && !this.contactService) continue;
        const result = await resolveRecipientReference(entry, skill.channel, { field }, {
          // Never called for a reference without a contact service (skipped above);
          // a non-reference returns its error before any lookup.
          contactService: this.contactService ?? { getContactWithIdentities: async () => undefined },
          principalContactId: this.principalIdentities[0]?.contactId,
          // The first resolve of a send writes any derived sms/signal row (#2447), so
          // Gate C, the approval and the skill all see the same identity row.
          ...(this.contactService ? { deriver: this.contactService } : {}),
        });
        if (!result.ok) {
          if (result.cause !== undefined) {
            skillLogger.warn(
              { err: result.cause, toolName, field },
              'send recipient reference lookup failed — refusing (fail-closed, #2033)',
            );
            return {
              ok: false,
              error: result.error,
              ...(isDbUnavailableError(result.cause) ? { errorType: 'DATABASE_UNAVAILABLE' as const } : {}),
            };
          }
          skillLogger.info({ toolName, field, isReference }, 'send recipient reference refused before the gates (#2033)');
          // A blocked contact is a policy hold (#2587); the other refusals here stay failures.
          return { ok: false, error: result.error, ...(result.policyHold ? { errorType: 'POLICY_HOLD' as const } : {}) };
        }
        resolved.set(entry.trim(), result.identifier);
        if (parsed?.label) {
          pins.push({
            ref: entry.trim(),
            identityId: result.identityId,
            identityName: result.identityName,
          });
        }
      }
    }
    return { ok: true, resolved, pins };
  }

  /**
   * Re-resolve the recipients an approval pinned. Nothing is sent when the
   * identity row or its name has changed (#2047).
   */
  async confirmPinnedSendResolution(
    toolName: string,
    approved: readonly SendRecipientPin[],
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (approved.length === 0) return { ok: true };
    const skill = RECIPIENT_REFERENCE_SKILLS[toolName];
    if (!skill || !this.contactService) return { ok: false, error: STALE_SEND_APPROVAL_ERROR };
    const current: SendRecipientPin[] = [];
    for (const pin of approved) {
      const result = await resolveRecipientReference(
        pin.ref,
        skill.channel,
        { field: skill.references[0] ?? 'to' },
        { contactService: this.contactService, principalContactId: this.principalIdentities[0]?.contactId },
      );
      if (!result.ok) return { ok: false, error: STALE_SEND_APPROVAL_ERROR };
      current.push({ ref: pin.ref, identityId: result.identityId, identityName: result.identityName });
    }
    if (!sendPinsMatch(current, approved)) return { ok: false, error: STALE_SEND_APPROVAL_ERROR };
    return { ok: true };
  }

  /**
   * Replace references in a Gate C recipient list with the addresses resolved
   * before the gates. Raw identifiers pass through: a reference shape cannot
   * collide with an address on any send channel (see parseRecipientReference).
   * A reference with no resolved address fails closed — the gate cannot see
   * where the send would go.
   */
  private substituteResolvedRecipients(
    recipients: string[],
    resolved: ReadonlyMap<string, string> | undefined,
  ): { ok: true; recipients: string[] } | { ok: false; error: string } {
    const out: string[] = [];
    for (const recipient of recipients) {
      if (parseRecipientReference(recipient) === null) {
        out.push(recipient);
        continue;
      }
      const address = resolved?.get(recipient.trim());
      if (address === undefined) {
        return { ok: false, error: 'The recipient reference cannot be resolved here (no contact service). Nothing was sent.' };
      }
      out.push(address);
    }
    return { ok: true, recipients: out };
  }

  /**
   * Whether a send's recipient set is exclusively the verified principal, for the gates A/B
   * bypass (#2337). Uses the same recipients Gate C would judge: references swapped for the
   * addresses resolved before the gates, and email-reply's thread participants fetched
   * through the per-invoke cache the handler reuses. Every doubt is false (the gates apply):
   * a skill with no carve-out, an unmodeled recipient field, an unresolved reference, or a
   * failed or malformed email-reply lookup. Input errors are not reported here; Gate C or the
   * skill reports them as before.
   */
  private async isPrincipalOnlySend(
    toolName: string,
    input: Record<string, unknown>,
    sendRecipients: ReadonlyMap<string, string> | undefined,
    skillLogger: Logger,
    fetchMessage?: (
      messageId: string,
      accountId?: string,
    ) => ReturnType<OutboundGateway['getEmailMessage']>,
  ): Promise<boolean> {
    if (this.principalIdentities.length === 0) return false;
    const resolved = await this.resolveGateCRecipients(toolName, input, skillLogger, fetchMessage);
    return this.principalIsSoleResolvedRecipient(toolName, input, sendRecipients, resolved);
  }

  /** isPrincipalOnlySend's judgement of recipients resolveGateCRecipients already read. */
  private principalIsSoleResolvedRecipient(
    toolName: string,
    input: Record<string, unknown>,
    sendRecipients: ReadonlyMap<string, string> | undefined,
    resolved: { recipients: string[] | null; resolutionFailed: boolean },
  ): boolean {
    if (this.principalIdentities.length === 0) return false;
    if (resolved.resolutionFailed || resolved.recipients === null) return false;
    const normalized = this.substituteResolvedRecipients(resolved.recipients, sendRecipients);
    if (!normalized.ok) return false;
    return resolvePrincipalIsSoleRecipientFromSkillInput(
      toolName, input, this.principalIdentities, normalized.recipients,
    );
  }

  /**
   * Cross-conversation backstop, async half (#2588): decide whether this call is checked and
   * read its targets. Null means "not checked": no registry, a risk below medium, a send to
   * the principal alone, no task id, or an error. A human-approved replay is not held but is
   * still recorded (`recordOnly`), so later turns see the send the principal approved.
   *
   * A task id the registry has never seen (a voice session id, an id lost to a restart) is
   * registered as its own root here, seeded from the call's own context.
   *
   * Deliberately fail-open: this is a duplicate-avoidance aid, not an authorization gate, so
   * any error logs and lets the call proceed unchecked.
   */
  private async prepareCrossTurnBackstop(
    toolName: string,
    input: Record<string, unknown>,
    actionRisk: ActionRisk,
    options: InvokeOptions | undefined,
    sendRecipients: ReadonlyMap<string, string> | undefined,
    skillLogger: Logger,
    fetchMessage?: (
      messageId: string,
      accountId?: string,
    ) => ReturnType<OutboundGateway['getEmailMessage']>,
  ): Promise<CrossTurnBackstopPlan | null> {
    const turnActivity = this.turnActivity;
    if (!turnActivity) return null;
    const taskEventId = options?.taskEventId;
    const recordOnly = options?.humanApproved === true;
    try {
      if (AutonomyService.minScoreForActionRisk(actionRisk) < CROSS_TURN_BACKSTOP_MIN_RISK_SCORE) return null;
      if (taskEventId === undefined) {
        skillLogger.warn({ toolName, recordOnly }, 'cross-turn backstop: risky call with no task id — not checked or recorded');
        return null;
      }
      // One recipient read serves both checks below. For email-reply it fetches the original
      // message only through the per-invoke cache Gate C and the handler share (fetchMessage),
      // so it adds no provider call. Without that cache nothing is fetched: not principal-only
      // (the gates' rule for an unread reply), and no recipient targets.
      const resolvesByFetch = findCarveoutSkill(toolName)?.carveout.resolveRecipients !== undefined;
      const gateCRecipients = resolvesByFetch && !fetchMessage
        ? { recipients: null, resolutionFailed: true }
        : await this.resolveGateCRecipients(toolName, input, skillLogger, fetchMessage);
      if (this.principalIsSoleResolvedRecipient(toolName, input, sendRecipients, gateCRecipients)) return null;

      if (turnActivity.rootOf(taskEventId) === undefined) {
        const rawOriginator = options?.taskMetadata?.['originator'];
        const originator = inferOriginatorResolution(rawOriginator);
        turnActivity.ensureRoot(taskEventId, {
          conversationId: options?.conversationId ?? taskEventId,
          channelId: options?.channelId ?? 'unknown',
          agentId: options?.agentId ?? 'unknown',
          originatorContactId: originator.contactId,
          originatorResolved: originator.resolved,
          originatorIsSystem: originatorIsSystem(rawOriginator),
          // Fail-closed: only a dispatcher stamp of exactly true counts (voice stamps false).
          originatorAuthenticated: parseTaskOriginator(rawOriginator)?.authenticated === true,
        });
      }

      const contactService = this.contactService;
      const targets = await extractActionTargets(toolName, input, {
        principalContactId: this.principalIdentities[0]?.contactId,
        agentContactId: this.agentContactId,
        isContact: async (id) => (contactService ? (await contactService.getContact(id)) !== undefined : false),
        // A calendar attendee names a person by address ({ email, name }), not by UUID.
        ...(contactService
          ? {
              contactIdForEmail: async (email: string) =>
                (await contactService.resolveByChannelIdentity('email', email))?.contactId,
            }
          : {}),
        excludedEmails: this.backstopExcludedEmails(),
        // A reply's recipients live on the original message, not in its input (which names only
        // that message): the sender and reply-all list, as the handler will send. The literal
        // addresses only; a reference in its cc is in the input and read from there.
        recipientEmails: resolvesByFetch ? (gateCRecipients.recipients ?? []) : [],
        logger: skillLogger,
      });
      return { turnActivity, taskEventId, targets, recordOnly };
    } catch (err) {
      // The error's class only: recipient and contact lookups can quote an address or a name.
      skillLogger.error(
        { errName: errorName(err), toolName, taskEventId },
        'cross-turn backstop: target extraction failed — proceeding unchecked (fail-open)',
      );
      return null;
    }
  }

  /**
   * Addresses the backstop never resolves to a target (#2588): the principal's own email
   * identities and every mailbox Curia sends from. Lowercased.
   */
  private backstopExcludedEmails(): ReadonlySet<string> {
    const excluded = new Set<string>();
    for (const identity of this.principalIdentities) {
      if (identity.channel === 'email') excluded.add(identity.channelIdentifier.trim().toLowerCase());
    }
    for (const address of this.selfEmails) excluded.add(address.trim().toLowerCase());
    return excluded;
  }

  /**
   * The result a held call returns: what the other turn did, never its words (#2588). The
   * tool, target and time are shown only to a viewer entitled to them (viewerSeesDetail: a
   * system turn, or an authenticated sender in a one-to-one conversation who is the principal
   * or the same resolved contact);
   * anyone else gets a generic line, so one person's turn cannot learn what another person's
   * turn did, and a group cannot hear it from the model.
   */
  private async crossTurnHoldResult(
    matches: BackstopMatches,
    toolName: string,
    backstop: { turnActivity: TurnActivityRegistry; taskEventId: string },
    skillLogger: Logger,
  ): Promise<ToolResult> {
    const { taskEventId } = backstop;
    let text: string;
    try {
      text = await this.renderCrossTurnHold(matches, toolName, backstop, skillLogger);
    } catch (err) {
      // The call is still held: nothing was recorded for it, and the model is told to re-issue.
      // The error's class only: the message could quote a contact's name.
      skillLogger.error(
        { errName: errorName(err), toolName, taskEventId },
        'cross-turn backstop: could not build the hold message — returning the generic one',
      );
      text = renderGenericBackstopHold();
    }
    return markCrossTurnHold({ success: false, error: this.wrapSkillError(text) });
  }

  private async renderCrossTurnHold(
    matches: BackstopMatches,
    toolName: string,
    backstop: { turnActivity: TurnActivityRegistry; taskEventId: string },
    skillLogger: Logger,
  ): Promise<string> {
    const { taskEventId } = backstop;
    const viewer = backstop.turnActivity.rootOf(taskEventId);
    const principalContactId = this.principalIdentities[0]?.contactId;
    const detailed = new Set(matches.filter((m) => viewerSeesDetail(viewer, m.other, principalContactId)));
    skillLogger.info(
      {
        toolName,
        taskEventId,
        otherRoots: [...new Set(matches.map((m) => m.other.rootId))],
        targetKinds: matches.map((m) => m.target.kind),
        detailedMatches: detailed.size,
      },
      'cross-turn backstop: held a call another turn already made on the same target',
    );
    const names = new Map<string, string>();
    const contactService = this.contactService;
    if (contactService) {
      // Names only for lines that will show them: the contacts acted on, and the person
      // whose turn it was when that is someone other than the viewer.
      const ids = new Set<string>();
      for (const m of detailed) {
        if (m.target.kind === 'contact') ids.add(m.target.value);
        const owner = otherTurnContactId(viewer, m.other);
        if (owner !== null) ids.add(owner);
      }
      await Promise.all([...ids].map(async (id) => {
        try {
          const contact = await contactService.getContact(id);
          if (contact) names.set(id, contact.displayName);
          else skillLogger.debug({ toolName, taskEventId, contactId: id }, 'cross-turn backstop: no contact for a name lookup');
        } catch (err) {
          // The line falls back to "a contact"; the hold itself does not depend on the name.
          // The error's class only: a lookup error could quote the contact's details.
          skillLogger.warn(
            { errName: errorName(err), toolName, taskEventId, contactId: id },
            'cross-turn backstop: contact name lookup failed',
          );
        }
      }));
    }
    const contactName = (id: string) => names.get(id);
    const showDetail = (m: BackstopMatches[number]) => detailed.has(m);
    try {
      return renderBackstopHold(matches, { timezone: this.timezone, contactName, showDetail, viewer });
    } catch (err) {
      // An invalid configured timezone makes toLocalIso throw; show UTC rather than fail.
      skillLogger.error({ err, toolName, taskEventId, timezone: this.timezone }, 'cross-turn backstop: local time render failed — using UTC');
      return renderBackstopHold(matches, { timezone: 'UTC', contactName, showDetail, viewer });
    }
  }

  /**
   * Collect initiating-sender identifiers on `channel` only: the inbound senderId
   * when the originator arrived on this channel, plus verified active identities
   * on this channel. Never includes contactId, unverified, defunct, bounced, or
   * cross-channel rows (#1815 review).
   */
  private async collectInitiatingSenderIdentifiers(
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    channel: string,
  ): Promise<string[]> {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (value: string | undefined | null): void => {
      if (!value || value.length === 0) return;
      const key = value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      ids.push(value);
    };

    const rawOriginator: unknown = options?.taskMetadata?.['originator'];
    let contactId: string | undefined;
    let originatorChannel: string | undefined;
    if (rawOriginator !== null && typeof rawOriginator === 'object') {
      const originator = rawOriginator as unknown as { contactId?: unknown; channel?: unknown };
      if (typeof originator.contactId === 'string') contactId = originator.contactId;
      if (typeof originator.channel === 'string') originatorChannel = originator.channel;
    }

    if (originatorChannel === channel) {
      add(options?.senderId);
    }

    if (this.contactService && contactId) {
      try {
        const identities = await this.contactService.getIdentitiesForContact(contactId);
        for (const identity of identities) {
          if (
            identity.channel === channel
            && identity.verified
            && identity.status === 'active'
          ) {
            add(identity.channelIdentifier);
          }
        }
      } catch (err) {
        skillLogger.warn(
          { err, contactId, channel },
          'autonomy gate: Gate C failed to load originator identities — continuing with senderId only',
        );
      }
    }

    return ids;
  }

  /**
   * Resolve the Gate C decision for a consequential action initiated by a non-principal contact.
   *
   * Fast path (no LLM): when applyActionPolicy returns the SAME decision regardless of whether
   * the action is third-party-facing, the manifest's action_risk is sufficient — decide
   * deterministically. This covers the obvious majority: `unknown` always escalates on any
   * external send; `trusted`/`principal` always allow reversible-external; `irreversible`
   * always escalates; internal/read-only always allow.
   *
   * Judge path: when the decision hinges on isThirdPartyFacing — today only a `known` contact
   * proposing a `reversible-external` action, where a reply to the sender is allowed but
   * emailing a third party must escalate — the static manifest cannot distinguish the two.
   * Defer to the EscalationJudge, which inspects the actual action. The judge is fail-closed
   * internally (LLM error/timeout/malformed verdict → escalate). When no judge is wired or it
   * is disabled, an *ambiguous* consequential action (third-party axis not pinned) still
   * fails closed. A structural pin is trusted without a judge: there is no class-upgrade
   * mechanism when the judge is off, and failing closed would re-escalate every known
   * sender-only reply (#1815).
   */
  private async resolveTierGateDecision(
    initiatingTier: ContactTier,
    actionClass: ActionConsequenceClass,
    toolName: string,
    manifest: ToolManifest,
    input: Record<string, unknown>,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
    isPrincipalSoleRecipient: boolean,
    structuralIsThirdPartyFacing: boolean | undefined,
    judgeDescriptionExtras?: {
      initiatingSender?: readonly string[];
      resolvedRecipients?: readonly string[] | null;
    },
  ): Promise<EscalationDecision> {
    const decisionIfReplyToSender = applyActionPolicy(initiatingTier, actionClass, false, isPrincipalSoleRecipient);
    const decisionIfThirdParty = applyActionPolicy(initiatingTier, actionClass, true, isPrincipalSoleRecipient);

    // Obvious: the third-party-facing axis doesn't change the outcome → no judge needed.
    if (decisionIfReplyToSender === decisionIfThirdParty) {
      if (isPrincipalSoleRecipient && decisionIfReplyToSender === 'allow') {
        skillLogger.info(
          { toolName, initiatingTier, actionClass, isPrincipalSoleRecipient },
          'autonomy gate: Gate C allowed — recipient set is exclusively the verified principal (#1301)',
        );
      }
      return decisionIfReplyToSender;
    }

    // Structural determination (#1815): when recipients resolved against the
    // initiating sender, pin isThirdPartyFacing. The judge still runs when a
    // class upgrade to irreversible could change the outcome (it spots a
    // payment behind a "send"). Skip the judge only when that upgrade cannot
    // change the decision — otherwise this path would fail open.
    if (structuralIsThirdPartyFacing !== undefined) {
      const decisionWithClass = applyActionPolicy(
        initiatingTier,
        actionClass,
        structuralIsThirdPartyFacing,
        isPrincipalSoleRecipient,
      );
      const decisionIfIrreversible = applyActionPolicy(
        initiatingTier,
        'irreversible',
        structuralIsThirdPartyFacing,
        isPrincipalSoleRecipient,
      );
      if (decisionWithClass === decisionIfIrreversible) {
        skillLogger.info(
          {
            toolName,
            initiatingTier,
            actionClass,
            isPrincipalSoleRecipient,
            isThirdPartyFacing: structuralIsThirdPartyFacing,
            decision: decisionWithClass,
          },
          'autonomy gate: Gate C used structurally resolved recipients for the third-party-facing determination (#1815)',
        );
        return decisionWithClass;
      }
      // Structural pin is stronger evidence than the judge's third-party guess.
      // With the judge off there is no class-upgrade path anywhere, so trusting
      // the pin (including allow for known + sender-only) is the #1815 outcome.
      // Failing closed here would re-escalate every known sender-only reply
      // whenever the judge is unwired or kill-switched.
      if (!this.escalationJudge?.isEnabled()) {
        skillLogger.info(
          {
            toolName,
            initiatingTier,
            actionClass,
            isPrincipalSoleRecipient,
            isThirdPartyFacing: structuralIsThirdPartyFacing,
            decision: decisionWithClass,
          },
          'autonomy gate: Gate C trusted structurally resolved recipients with no escalation judge (#1815)',
        );
        return decisionWithClass;
      }
    }

    // Ambiguous: the outcome depends on who the action actually targets, and/or a
    // class upgrade could still escalate. Ask the judge — but only to resolve the
    // axes we do not already know. We recompute the policy ourselves against the
    // manifest's consequence class so a misclassification (or crafted input)
    // cannot DOWNGRADE the action below the class the manifest already established. The
    // judge's class is honored only when it is MORE severe (an upgrade, e.g. it spots a
    // payment behind a "send"). A failed/timed-out judge returns escalate with no flag
    // (isThirdPartyFacing === undefined) → fail closed, unless the third-party axis
    // was already pinned structurally.
    if (this.escalationJudge?.isEnabled()) {
      const verdict = await this.escalationJudge.classifyAction({
        description: this.describeActionForJudge(toolName, manifest, input, judgeDescriptionExtras),
        initiatingTier,
        conversationId: options?.conversationId ?? 'system',
      });
      const isThirdPartyFacing = structuralIsThirdPartyFacing ?? verdict.isThirdPartyFacing;
      if (isThirdPartyFacing === undefined) {
        skillLogger.info(
          { toolName, initiatingTier, actionClass, reason: verdict.reason },
          'autonomy gate: Gate C escalation judge returned no third-party determination — failing closed (escalate)',
        );
        return 'escalate';
      }
      // Clamp the consequence class up to the manifest floor before applying the policy.
      const effectiveClass = moreSevereConsequence(actionClass, verdict.actionClass ?? actionClass);
      const decision = applyActionPolicy(
        initiatingTier,
        effectiveClass,
        isThirdPartyFacing,
        isPrincipalSoleRecipient,
      );
      skillLogger.info(
        {
          toolName,
          initiatingTier,
          manifestClass: actionClass,
          judgedClass: verdict.actionClass,
          effectiveClass,
          isThirdPartyFacing,
          judgedIsThirdPartyFacing: verdict.isThirdPartyFacing,
          isPrincipalSoleRecipient,
          decision,
          reason: verdict.reason,
        },
        'autonomy gate: Gate C consulted the escalation judge for the third-party-facing determination',
      );
      return decision;
    }

    // No judge available and the third-party axis was not pinned structurally —
    // fail closed rather than guess permissively.
    skillLogger.warn(
      { toolName, initiatingTier, actionClass },
      'autonomy gate: Gate C decision is third-party-sensitive but no escalation judge is configured — failing closed (escalate)',
    );
    return 'escalate';
  }

  /**
   * The gating this call follows (#2312): the autonomy config's, else the constructed value.
   * Production's AutonomyService stamps the configured gating on every read, so the two agree
   * there; the scenario suite's fixture service pins it per case on one shared layer. Takes the
   * invocation's one config read rather than reading again, so score and gating always agree.
   */
  private currentGating(config: AutonomyConfig | null): AutonomyGating {
    return config?.gating ?? this.gating;
  }

  /**
   * Gate C under band gating (#2159, spec "Phase 2 → Gate C"). Runs after Gates A and B, for
   * a consequential action that is not principal-originated. Returns `{ blocked: null }` to
   * proceed, or `{ blocked }` with a failed ToolResult that escalates (an approval request, as
   * Gate C's tier escalation does). On proceed, `gateProceeded` says whether band gating let
   * through what the tier policy would have held, which the spot-check pool records.
   *
   *   a send, any band              → proceed. The gateway's band review asks all five
   *                                   questions with the whole message and its resolved
   *                                   recipients, and a hold there raises the same approval.
   *                                   Gate C's view of a send is a truncated description with
   *                                   contact references, so judging it here would be weaker.
   *   80+, any other action         → ask *purpose* if an outsider (below trusted) initiated
   *                                   it; escalate on "steered".
   *   below 80, medium risk and up  → ask *purpose* and *speaks as principal*; escalate on
   *                                   "steered" or "yes".
   *   below 80, low risk            → ask *purpose* only when an outsider initiated it.
   *   judge or evidence failure     → escalate, at every band. Purpose is an outsider's only
   *                                   check on a non-send, so it never fails open here.
   *
   * At 80+, a non-send the tier policy would have escalated emits a `gate_proceeded` digest
   * item, so the principal sees what band gating let through.
   */
  private async runBandGateC(args: {
    toolName: string;
    manifest: ToolManifest;
    input: Record<string, unknown>;
    options: InvokeOptions | undefined;
    skillLogger: Logger;
    currentScore: number;
    initiatingTier: ContactTier | null;
    sendPins: readonly SendRecipientPin[] | undefined;
  }): Promise<{ blocked: ToolResult } | { blocked: null; gateProceeded: boolean }> {
    const { toolName, manifest, input, options, skillLogger, currentScore, initiatingTier } = args;
    const isSend = HUMAN_SEND_SKILLS.has(toolName);
    // An outsider: someone outside the principal's trusted circle initiated this.
    const outsider = initiatingTier !== null && !meetsMinimumTier(initiatingTier, 'trusted');
    const highBand = isSpotCheckOrAbove(currentScore);
    const lowRisk = manifest.action_risk === 'low';

    let questions: BriefQuestion[] = [];
    if (!isSend) {
      if (highBand || lowRisk) {
        questions = outsider ? ['purpose'] : [];
      } else {
        questions = ['purpose', 'speaks-as-principal'];
      }
    }

    if (questions.length > 0) {
      const verdict = await this.askBandGateC(questions, toolName, manifest, input, options, currentScore);
      if (!verdict.ok) {
        skillLogger.warn({ toolName, failure: verdict.failure, currentScore }, 'autonomy gate: Gate C band review unavailable — escalating');
        return { blocked: await this.escalateBandGateC(args, BAND_GATE_C_UNREVIEWED_REASON) };
      }
      if (verdict.purpose === 'steered') {
        skillLogger.info({ toolName, reason: verdict.reason }, 'autonomy gate: Gate C band review — steered by an outsider');
        return { blocked: await this.escalateBandGateC(args, 'it looks steered by someone outside the principal\'s business') };
      }
      if (verdict.speaksAsPrincipal === true) {
        skillLogger.info({ toolName, reason: verdict.reason, currentScore }, 'autonomy gate: Gate C band review — speaks for the principal below 80');
        return { blocked: await this.escalateBandGateC(args, 'it speaks for or commits the principal, and this autonomy band asks first for that') };
      }
    }

    if (initiatingTier !== null) {
      const auditFail = await this.publishGateCDecision('allow', toolName, initiatingTier, options, skillLogger);
      if (auditFail) return { blocked: auditFail };
    } else {
      // authorization.decision carries a contact tier; system and agent originators have none.
      skillLogger.info({ toolName, currentScore }, 'autonomy gate: Gate C band — allowed (system or agent originator)');
    }

    // What band gating let through that the tier policy would have held, for the digest.
    // Not for sends: the gateway has not reviewed them yet, and it reports its own outcome.
    let gateProceeded = false;
    if (highBand && !isSend && initiatingTier !== null && applyActionPolicy(
      initiatingTier, mapActionRiskToConsequenceClass(manifest.action_risk), true,
    ) === 'escalate') {
      await this.publishGateProceeded(toolName, initiatingTier, options, skillLogger);
      gateProceeded = true;
    }
    return { blocked: null, gateProceeded };
  }

  /** Ask the escalation judge Gate C's band questions about a proposed action. Never throws. */
  private async askBandGateC(
    questions: BriefQuestion[],
    toolName: string,
    manifest: ToolManifest,
    input: Record<string, unknown>,
    options: InvokeOptions | undefined,
    currentScore: number,
  ): Promise<import('../autonomy/judge-brief.js').BriefVerdict> {
    if (!this.escalationJudge?.isEnabled()) return { ok: false, failure: 'disabled' };
    try {
      // Purpose depends on what the turn was answering; without that the judge sees only the
      // action, which leans toward "serving". A failed lookup is a review failure. For a
      // delegated specialist the collector also follows delegationOrigin to the root inbound,
      // and a chain it cannot follow is unavailable too (#2499).
      let evidence: BriefEvidence = { toolResults: [] };
      if (this.sendEvidence) {
        if (!options?.taskEventId) return { ok: false, failure: 'unreachable' };
        const collected = await this.sendEvidence.collect([options.taskEventId]);
        if (collected.unavailable) return { ok: false, failure: 'unreachable' };
        evidence = collected;
      }
      return await this.escalationJudge.review({
        questions,
        message: this.describeActionForJudge(toolName, manifest, input),
        recipients: [],
        band: AutonomyService.bandForScore(currentScore),
        evidence,
        conversationId: options?.conversationId ?? 'system',
      });
    } catch (err) {
      // review() and collect() are documented never to throw; treat a throw as a failure.
      this.logger.error({ err, toolName }, 'autonomy gate: Gate C band review threw');
      return { ok: false, failure: 'unreachable' };
    }
  }

  /** Escalate a band Gate C decision: audit, approval request, agent-facing error. */
  private async escalateBandGateC(
    args: {
      toolName: string;
      manifest: ToolManifest;
      input: Record<string, unknown>;
      options: InvokeOptions | undefined;
      skillLogger: Logger;
      currentScore: number;
      initiatingTier: ContactTier | null;
      sendPins: readonly SendRecipientPin[] | undefined;
    },
    reason: string,
  ): Promise<ToolResult> {
    const { toolName, manifest, input, options, skillLogger, currentScore, initiatingTier, sendPins } = args;
    if (initiatingTier !== null) {
      const auditFail = await this.publishGateCDecision('escalate', toolName, initiatingTier, options, skillLogger);
      if (auditFail) return auditFail;
    }
    const gateCError = await this.buildTierGateError(
      toolName, input, initiatingTier ?? 'none', manifest.action_risk, currentScore, options, skillLogger, sendPins, reason,
    );
    return { success: false, error: this.wrapSkillError(gateCError) };
  }

  /** Queue a digest item for an autonomous principal-mailbox send a gate refused (#2474). Never throws. */
  private async publishPrincipalMailboxRefusal(
    currentScore: number,
    requiredScore: number,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
  ): Promise<void> {
    if (!this.bus) {
      skillLogger.warn({ currentScore, requiredScore }, 'autonomy gate: no bus — the principal_mailbox digest item is only in this log');
      return;
    }
    try {
      await this.bus.publish('execution', createPrincipalReport({
        summary: `Left as a draft in your mailbox: a reply Curia wanted to send on its own. Autonomy is ${currentScore}; sending on its own needs ${requiredScore}.`,
        urgency: 'digest',
        source: 'principal_mailbox',
        parentEventId: options?.taskEventId ?? 'system',
        sourceLayer: 'execution',
      }));
    } catch (err) {
      // Fail-open: the send is already refused; only the digest line is lost.
      skillLogger.error({ err, currentScore, requiredScore }, 'autonomy gate: failed to queue the principal_mailbox report item');
    }
  }

  /** Queue a digest item for an action band gating let through (#2159). Never throws. */
  private async publishGateProceeded(
    toolName: string,
    initiatingTier: ContactTier,
    options: InvokeOptions | undefined,
    skillLogger: Logger,
  ): Promise<void> {
    if (!this.bus) {
      skillLogger.warn({ toolName }, 'autonomy gate: no bus — the gate_proceeded digest item is only in this log');
      return;
    }
    const article = /^[aeiou]/i.test(initiatingTier) ? 'an' : 'a';
    try {
      await this.bus.publish('execution', createPrincipalReport({
        summary: `Went ahead with ${toolName} on a request from ${article} ${initiatingTier} contact without asking first.`,
        urgency: 'digest',
        source: 'gate_proceeded',
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        parentEventId: options?.taskEventId ?? options?.parentEventId ?? 'system',
        sourceLayer: 'execution',
      }));
    } catch (err) {
      // The action was allowed after a successful review; only its digest line is lost.
      skillLogger.error({ err, toolName }, 'autonomy gate: failed to queue the gate_proceeded report item');
    }
  }

  /**
   * Put a successful autonomous action in the spot-check pool (#2159 Phase 3). Sends are
   * recorded by the gateway. Not for principal-approved re-executions (they have their own
   * approved row) or live principal turns (the principal asked for it). Never throws.
   */
  private async recordSampledAction(
    toolName: string,
    actionRisk: ActionRisk,
    input: Record<string, unknown>,
    options: InvokeOptions | undefined,
    gateProceeded: boolean,
    skillLogger: Logger,
    resultData?: unknown,
  ): Promise<void> {
    if (!this.actionLogRepo) return;
    if (options?.humanApproved || isLivePrincipalTurn(options?.liveTurn, options?.taskMetadata)) return;
    // Tools loaded from an MCP server are never sampled. Their manifest inherits the server's
    // one action_risk (mcp-loader), so on a medium-risk server every call, reads included,
    // would qualify; a read cannot be told from a write by name; and the generic "Run <tool>"
    // summary gives the principal nothing to grade.
    if (this.registry.isMcpSourced(toolName)) return;
    // The pool row keeps the input and a summary built from it, so an input still carrying a
    // sign-in code (only the scrub-exempt tool's can, #2017) never enters it.
    if (this.holdsUnscrubbedCode(toolName, input)) return;
    try {
      // Inside the try: isSampledTool → minScoreForActionRisk throws on an unknown risk label,
      // and invoke()'s outer catch would turn the action's success into a failure. The action
      // has already run, so a throw here may cost only its spot-check row.
      if (!isSampledTool(toolName, actionRisk)) return;
      // A call that reports it changed nothing (ceo-inbox-archive on a message already out of
      // the inbox) is not an action the principal can grade.
      if (isNoOpResult(resultData)) return;
      // A triage tool that already read the message returns its subject and sender; naming
      // them makes the sample gradable ("Archive an email" alone is not). Only triage tools
      // are read this way, so another tool's `subject` output is never mistaken for an email's.
      const email = TRIAGE_SKILLS.has(toolName) ? sampleEmailFromResult(resultData) : undefined;
      const base = buildDescription(toolName, input, resultData);
      await this.actionLogRepo.insertSampled({
        taskId: options?.taskEventId ?? options?.parentEventId ?? 'system',
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        toolName,
        actionRisk: String(actionRisk),
        summary: email ? formatEmailSummary(base, email.subject, email.from) : base,
        ...(email ? { email } : {}),
        // Kept on the row when small (the repo decides), so the spot check can later name
        // what a triage action touched; triage tools carry only a message id.
        input,
        signals: {
          ...(TRIAGE_SKILLS.has(toolName) ? { triage: true } : {}),
          ...(gateProceeded ? { gateProceeded: true } : {}),
        },
      });
    } catch (err) {
      // The action already ran; only its chance of being spot-checked is lost, so no rethrow.
      // Logged at error all the same: a pool that silently stops filling starves the spot
      // check. The pg SQLSTATE code, when there is one, tells a schema problem from an outage.
      const code = (err as { code?: unknown } | null)?.code;
      skillLogger.error(
        { err, toolName, taskEventId: options?.taskEventId, ...(typeof code === 'string' ? { code } : {}) },
        'execution: could not record the action for spot checks — it ran, but will not be sampled',
      );
    }
  }

  /**
   * Return LLM tool definitions for the named skills.
   *
   * Used by AgentRuntime to expand the per-task working tool list after a
   * tool-registry discovery call — the runtime calls this with the names
   * returned by tool-registry, gets back full tool schemas, and appends
   * them so the LLM can call the newly-discovered skills in subsequent turns.
   *
   * Unknown names are silently skipped (same as toToolDefinitions).
   */
  getToolDefinitions(toolNames: string[]): ToolDefinition[] {
    return this.registry.toToolDefinitions(toolNames);
  }

  /**
   * Resolve a skill activation for an agent (#1495). Returns member tools the
   * agent may call (allowed_callers) plus SKILL.md instructions — never widens
   * authority. Requires skillRegistry on this layer.
   */
  resolveSkillActivationForAgent(
    skillName: string,
    agentId: string,
    reference?: string,
  ): import('./skill-activation.js').SkillActivationResult | import('./skill-activation.js').SkillActivationFailure {
    if (!this.skillRegistry) {
      return { error: 'skillRegistry not configured on ExecutionLayer' };
    }
    return resolveSkillActivation({
      skillName,
      skillRegistry: this.skillRegistry,
      toolRegistry: this.registry,
      agentId,
      ...(reference !== undefined ? { reference } : {}),
    });
  }

  /**
   * Invoke a skill by name with the given input.
   *
   * Steps:
   * 1. Resolve the skill from the registry
   * 2. Build a sandboxed ToolContext with scoped secret access
   * 3. If manifest declares entity_enrichment, pre-assemble EntityContext
   * 4. Execute the handler with a timeout
   * 5. Sanitize the output (strip injection vectors, redact secrets, truncate)
   * 6. Return the result
   *
   * Never throws — always returns a ToolResult.
   */
  async invoke(
    toolName: string,
    input: Record<string, unknown>,
    caller?: CallerContext,
    options?: InvokeOptions,
  ): Promise<ToolResult> {
    const skill = this.registry.get(toolName);

    if (!skill) {
      return { success: false, error: this.wrapSkillError(`Tool '${toolName}' not found in registry`) };
    }

    const { manifest, handler } = skill;

    // Declare skillLogger here (before the normalization loop) so it is in scope
    // for both the normalization error path and the rest of the method.
    const skillLogger = this.logger.child({ skill: toolName });

    // Live-turn grant (#2495): work the principal directed on a voice call carries `liveTurn`
    // only while its grant is active. Clear it here, once, so every reader below (the elevated
    // gate, the handler's ctx.liveTurn, `delegate`'s forward) sees a lapsed grant as not live.
    const liveTurnGrantLapsed =
      options?.liveTurnGrantId !== undefined && !isLiveTurnGrantActive(options.liveTurnGrantId);
    if (liveTurnGrantLapsed && options?.liveTurn === true) {
      skillLogger.info(
        { toolName, taskEventId: options.taskEventId },
        'live-turn grant lapsed — this call is no longer a live principal turn (#2495)',
      );
      options = { ...options, liveTurn: false };
    }

    // Per-invoke cache: Gate C's getEmailMessage and the handler's share one
    // snapshot so an allowed email-reply is not fetched twice / raced (#1815).
    // The wrapper is created lazily on first Gate C fetch so other skills keep
    // the original gateway object identity.
    const emailMessageCache = new Map<string, ReturnType<OutboundGateway['getEmailMessage']>>();
    let outboundGatewayForCtx = this.outboundGateway;
    const sourceOutboundGateway = this.outboundGateway;
    const fetchMessageForGateC = sourceOutboundGateway
      ? (messageId: string, accountId?: string) => {
          if (outboundGatewayForCtx === sourceOutboundGateway) {
            outboundGatewayForCtx = withCachedGetEmailMessage(sourceOutboundGateway, emailMessageCache);
          }
          // Forward the resolver's accountId into the cached wrapper. The
          // handler passes the same id from emailAccountIdFromInput (#1832).
          return outboundGatewayForCtx!.getEmailMessage(messageId, accountId);
        }
      : undefined;

    // Normalize timestamp inputs to UTC Z-suffix before invoking the handler.
    // The LLM often emits offset-less ISO strings (e.g. "2026-04-06T08:00:00")
    // which new Date() on a UTC server interprets as UTC — wrong for Toronto.
    // normalizeTimestamp() interprets offset-less strings as Curia's local time.
    for (const [key, typeStr] of Object.entries(manifest.inputs)) {
      // Strip parenthetical description first, then optional marker.
      // Order matters: "timestamp? (desc)" must become "timestamp", not "timestamp?".
      const baseType = typeStr.replace(/\s*\(.*\)$/, '').replace(/\?$/, '').trim();
      if (baseType !== 'timestamp') continue;
      const raw = input[key];
      if (typeof raw !== 'string' || raw.trim() === '') continue;
      try {
        input[key] = normalizeTimestamp(raw, this.timezone);
      } catch (err) {
        // Hard fail — passing a non-normalized timestamp to a calendar/scheduler handler
        // would silently create events at the wrong time (the server runs UTC, so an
        // offset-less string passed to new Date() is interpreted as UTC, not local time).
        // Return a skill error so the LLM can re-emit the value with an explicit offset.
        // The default-deny scrub below has not run yet, and the value (and the parser's
        // error message, which quotes it) can be a tracked sign-in code (#2017): scrub
        // both before they reach the log line or the error the model reads back.
        const tracker = this.verification?.tracker;
        const safeRaw = tracker ? tracker.scrubText(raw) : raw;
        const safeErr = tracker && err instanceof Error ? new Error(tracker.scrubText(err.message)) : err;
        skillLogger.error({ err: safeErr, key, raw: safeRaw }, 'timestamp normalization failed; refusing to invoke handler with unnormalized value');
        return {
          success: false,
          error: this.wrapSkillError(`Input '${key}' could not be parsed as a valid datetime: "${safeRaw}". Please provide an ISO 8601 string with a UTC offset (e.g. "2026-04-06T08:00:00-04:00").`),
        };
      }
    }

    // Default-deny scrub of sign-in codes (#2017). Everything below — gates, approval
    // payloads, audit rows and the handler itself — sees the scrubbed input. web-browser
    // is the one tool that must receive the real value (its own guard decides where a
    // tracked code may be typed). Its input is therefore never queued for approval while it
    // holds a code (holdsUnscrubbedCode). MCP tools come through here too. scrubDeep returns
    // a copy, so the caller's object is never mutated.
    if (this.verification && toolName !== SIGN_IN_CODE_SCRUB_EXEMPT_TOOL) {
      input = this.verification.tracker.scrubDeep(input);
    }

    // Read the live autonomy score ONCE per invocation (#1125). Used by both the
    // effective-standing ladder (immediately below) and the autonomy gates further down.
    // Hoisted above the elevated gate because that gate's INPUT is now effective standing,
    // which needs the live score for a woken task. Fail-open to null on any error / unwired
    // service — a transient DB issue must not silently disable the agent.
    let autonomyConfig: AutonomyConfig | null = null;
    if (this.autonomyService) {
      try {
        autonomyConfig = await this.autonomyService.getConfig();
      } catch (err) {
        skillLogger.warn({ err, toolName }, 'autonomy gate: failed to read autonomy_config — skipping gate (fail-open)');
      }
    }
    // Gate C's policy, from the same read (#2312): the config's gating, else the constructed one.
    const gating = this.currentGating(autonomyConfig);

    // Effective standing (#1125): for a live turn this is the raw task metadata (lineage IS the
    // standing); for a heartbeat wake the bypass ladder lets the live score only DOWNGRADE the
    // lineage's standing to agent (propose-only), never grant it. The execution-layer gates read
    // EFFECTIVE standing; audit logs below keep the raw lineage. Computed from the LIVE score, so
    // lowering the score mid-flight removes inherited bypass on the very next action.
    const effectiveTaskMetadata = computeEffectiveTaskMetadata(
      options?.taskMetadata,
      autonomyConfig?.score ?? null,
      this.bypassLadder,
    );

    // Elevated-skill gate (#1126): require a LIVE PRINCIPAL TURN — the current turn originated
    // from a fresh principal inbound. This is the SOLE enforcement point for `elevated`; there
    // are no handler-level re-checks (they froze the old "principal-only", then "principal-or-
    // system", definitions and drifted out of sync — abolished in #1126). The live-principal
    // signal is stamped by the dispatcher only on real principal inbounds and is structurally
    // absent from wakes, derivations (delegated sub-tasks / child tasks), and scheduler fires.
    //
    // Consequences, by caller:
    //  - System-declared jobs (the 8am digest) NO LONGER pass this gate. The one read that needed
    //    it — list-pending-actions — moved to `normal` + allowed_callers:[coordinator] (#1126), so
    //    the digest still works because the coordinator is the caller, not because of origination.
    //  - A woken/derived PRINCIPAL-LINEAGE task fails: lineage is not a live turn. This closes the
    //    self-approval hole with zero per-skill exceptions (a heartbeat-woken task can never approve
    //    its own pending action). It can still inherit the principal-bypass of the *autonomy* gate
    //    below via the ladder — a different, intentional notion of "principal" (acting within
    //    principal-authorized work vs. exercising authority now). See the autonomy gate's comment + ADR-017.
    //
    // The signal is `options.liveTurn` (a DISTINCT field off the metadata bag, so it can never be
    // persisted); isLivePrincipalTurn also requires principal originator on the effective metadata
    // for defence in depth. A live turn carries no wakeContext, so its effective standing equals
    // its raw lineage. See docs/specs/03-tools-and-execution.md (elevated = live principal turn) and ADR-017.
    if (manifest.sensitivity === 'elevated') {
      // Defence in depth (#1126): a heartbeat-woken / scheduled task is NEVER a live principal turn.
      // The live signal is a distinct off-bag field the wake path never sets, so a woken task should
      // never carry `liveTurn` in the first place — but we reject on `wakeContext` explicitly so the
      // self-approval-hole closure does not lean solely on the dispatcher/scheduler keeping `liveTurn`
      // off a wake. If the flag ever leaks onto a wake, this still fails closed.
      const isWokenTurn = (options?.taskMetadata as Record<string, unknown> | undefined)?.['wakeContext'] !== undefined;
      if (isWokenTurn || !isLivePrincipalTurn(options?.liveTurn, effectiveTaskMetadata)) {
        // The principal directed this on a voice call that is no longer live (#2495): the
        // call ended, the hand-off's wait returned, or it was an after_call hand-off. Ask the
        // principal to confirm rather than fail bare. Never for a wake (its task carries no
        // grant id, and the wakeContext check keeps it so), never without principal lineage,
        // and never for the tools that resolve approvals: approving an approval is circular.
        if (
          !isWokenTurn
          && liveTurnGrantLapsed
          && isPrincipalOriginated(effectiveTaskMetadata)
          && !APPROVAL_RESOLUTION_TOOLS.has(toolName)
          // The caller gate below runs after this branch and is skipped on an approved replay,
          // so a disallowed caller must not get a request filed at all.
          && (!manifest.allowed_callers?.length || manifest.allowed_callers.includes(options?.agentId ?? 'system'))
        ) {
          this.logger.info(
            { toolName, agentId: options?.agentId, taskEventId: options?.taskEventId },
            'Elevated skill held for principal confirmation: directed on a voice call that is no longer live (#2495)',
          );
          const confirmError = await this.buildElevatedConfirmationError(
            toolName, input, manifest.action_risk, autonomyConfig?.score ?? 0, options, skillLogger,
          );
          // Still a live-turn refusal: the principal's confirmation lifts it (#2494).
          return { success: false, error: this.wrapSkillError(confirmError), gate: 'live_principal_turn' };
        }
        // The message matched the principal's SMS number or email address, but its channel did not
        // prove the principal sent it (GHSA-p49r-jqh2-v668). Not a refusal to repeat: ask the
        // principal on a verified channel. An answer to an approval is re-sent there instead
        // (approving an approval is circular). Never for a wake, nor a caller the manifest forbids.
        if (
          !isWokenTurn
          && isUnauthenticatedPrincipal(effectiveTaskMetadata)
          && (!manifest.allowed_callers?.length || manifest.allowed_callers.includes(options?.agentId ?? 'system'))
        ) {
          const via = unverifiedChannelOf(options?.taskMetadata);
          this.logger.info(
            { toolName, agentId: options?.agentId, taskEventId: options?.taskEventId, via },
            'Elevated skill on an unauthenticated principal turn — asking the principal on a verified channel (GHSA-p49r-jqh2-v668)',
          );
          const error = APPROVAL_RESOLUTION_TOOLS.has(toolName)
            ? await this.buildUnverifiedAnswerError(input, via, skillLogger)
            : await this.buildElevatedConfirmationError(
              toolName, input, manifest.action_risk, autonomyConfig?.score ?? 0, options, skillLogger, via,
            );
          return { success: false, error: this.wrapSkillError(error), gate: 'live_principal_turn' };
        }
        this.logger.warn(
          {
            toolName,
            caller: caller ? { role: caller.role, channel: caller.channel } : null,
            // Log the raw LINEAGE (audit), not the downgraded effective standing.
            originator: (options?.taskMetadata as Record<string, unknown> | undefined)?.originator ?? null,
          },
          'Elevated skill blocked: not a live principal turn (system, agent, and woken/inherited principal-lineage all fail)',
        );
        return {
          success: false,
          error: this.wrapSkillError(`Tool '${toolName}' requires a live principal turn — it can only be invoked directly by the principal, not by a system job, an agent, or a woken/scheduled task`),
          gate: 'live_principal_turn',
        };
      }
    }

    // A normal tool whose handler needs the principal's authority, on an unauthenticated principal
    // turn: file the same confirmation the elevated gate does (GHSA-p49r-jqh2-v668). An approved
    // replay carries the approver's own authenticated originator, so it never lands here.
    if (
      UNVERIFIED_CONFIRM_TOOLS.has(toolName)
      && !options?.humanApproved
      && (options?.taskMetadata as Record<string, unknown> | undefined)?.['wakeContext'] === undefined
      && isUnauthenticatedPrincipal(effectiveTaskMetadata)
      && (!manifest.allowed_callers?.length || manifest.allowed_callers.includes(options?.agentId ?? 'system'))
    ) {
      const confirmError = await this.buildElevatedConfirmationError(
        toolName, input, manifest.action_risk, autonomyConfig?.score ?? 0, options, skillLogger, unverifiedChannelOf(options?.taskMetadata),
      );
      return { success: false, error: this.wrapSkillError(confirmError), gate: 'live_principal_turn' };
    }

    // A sender-only email-reply refuses an explicit cc (the handler checks it too), and the handler
    // cannot resolve a non-string one. Refuse both before the gates, so a hold never files an
    // approval whose replay could only fail. An absent or empty cc stays eligible.
    if (
      toolName === 'email-reply'
      && hasUnauthenticatedPrincipalLineage(options?.taskMetadata)
      && input['cc'] !== undefined
      && (typeof input['cc'] !== 'string' || input['cc'].trim().length > 0)
    ) {
      return { success: false, error: this.wrapSkillError(SENDER_ONLY_CC_REFUSAL) };
    }

    // Caller gate: enforce allowed_callers manifest field.
    // Identity-based — checked before score-based autonomy gates so we don't
    // create pointless approval requests for structurally forbidden callers.
    // 'system' is the fallback for system-layer invocations (checkpoint processor,
    // scheduler) where no agentId is present in InvokeOptions.
    //
    // Skipped when humanApproved is set: the principal explicitly approved this action
    // via approve-action, which re-invokes with humanApproved: true but no agentId.
    // The principal is the ultimate authority — blocking a principal-approved re-execution on
    // caller identity would be counterproductive.
    const allowedCallers = manifest.allowed_callers;
    if (allowedCallers && allowedCallers.length > 0 && !options?.humanApproved) {
      const callerId = options?.agentId ?? 'system';
      if (!allowedCallers.includes(callerId)) {
        skillLogger.warn(
          { toolName, callerId, allowedCallers },
          'Skill blocked: caller not in allowed_callers',
        );
        return {
          success: false,
          error: this.wrapSkillError(
            `Tool '${toolName}' is restricted to agents: ${allowedCallers.join(', ')}`,
          ),
          gate: 'allowed_callers',
        };
      }
    }

    // A bullpen wake stamped originTurnOwnsReply is the delegator being told
    // about work its own still-open turn will answer. Refuse the human-channel
    // send here, before autonomy can write an approval for a message that must
    // not go out. humanApproved is a principal re-execution and is not this race.
    // A malformed stamp fails open inside the parser. (#1917)
    if (!options?.humanApproved && isHumanReplySkill(toolName)) {
      const owner = parseOriginTurnOwnsReply(
        options?.taskMetadata?.[ORIGIN_TURN_OWNS_REPLY_KEY],
      );
      if (owner) {
        skillLogger.info(
          {
            toolName,
            agentId: options?.agentId,
            taskEventId: options?.taskEventId,
            delegateEventId: owner.delegateEventId,
            originConversationId: owner.originConversationId,
            originChannelId: owner.originChannelId,
          },
          'outbound suppressed — originating turn still owns the principal reply (#1917)',
        );
        return {
          success: false,
          error: this.wrapSkillError(ORIGIN_TURN_OWNS_REPLY_ERROR),
        };
      }
    }

    // Send-skill recipient references (#2033, #2041): check them once, before any gate can
    // file an approval. A retired raw-address input or an address in a reference input is
    // refused here with the skill's own message. When a contact service is configured, each
    // reference is also resolved here, and one that does not resolve is refused, so the
    // principal is never asked to approve a send that cannot run; Gate C reuses the resolved
    // addresses, so it judges exactly where the skill will send. Without a contact service
    // references are not resolved here, and Gate C fails closed on them.
    let sendRecipients: Map<string, string> | undefined;
    let sendPins: readonly SendRecipientPin[] | undefined;
    if (RECIPIENT_REFERENCE_SKILLS[toolName]) {
      const checked = await this.resolveSendSkillReferences(toolName, input, skillLogger);
      if (!checked.ok) {
        return {
          success: false,
          error: this.wrapSkillError(checked.error),
          ...(checked.errorType ? { errorType: checked.errorType } : {}),
        };
      }
      sendRecipients = checked.resolved;
      sendPins = checked.pins;
      // A hinted approval recorded the identity it showed. Replay must still
      // name that identity, including when the fresh resolve would fall back
      // to a different unlabelled address (#2047).
      if (
        options?.humanApproved
        && options.sendResolution
        && options.sendResolution.length > 0
        && !sendPinsMatch(checked.pins, options.sendResolution)
      ) {
        return { success: false, error: this.wrapSkillError(STALE_SEND_APPROVAL_ERROR) };
      }
    }

    // Log every humanApproved invocation for operator traceability.
    // Both the caller gate (above) and the autonomy gates (below) are skipped
    // when this flag is set — emit a single entry that names both bypasses so
    // the audit log is complete even when governance skills are re-executed.
    if (options?.humanApproved) {
      // agentId is intentionally absent on the approve-action re-execution path.
      // Log taskEventId (correlates to the original action log entry) and
      // originator (the principal who triggered the task chain) for forensic attribution.
      skillLogger.info(
        {
          toolName,
          agentId: options.agentId,
          taskEventId: options.taskEventId,
          originator: options.taskMetadata?.['originator'],
          allowedCallers: manifest.allowed_callers,
        },
        'caller gate and autonomy gates skipped — humanApproved flag set (principal-authorized re-execution, see ADR-018)',
      );
    }

    // Autonomy gates — Phase 2 hard enforcement.
    // Elevated skills are exempt — they have their own, stricter access control
    // via CallerContext (sensitivity: 'elevated' gate above). Gating them on
    // autonomy score would create a deadlock: set-autonomy requires score 80
    // but is the only way to raise the score.
    // autonomyConfig was read once above (hoisted for the effective-standing ladder). Fail-open
    // when the service is not wired or the config table doesn't exist yet (getConfig → null).
    // humanApproved bypasses gates A and B — the skill runs as principal-authorized.
    //
    // The outer condition is NOT gated on `this.autonomyService`: the no-score branch below must
    // be reachable even when the service is absent, so a woken task fails closed regardless of WHY
    // the score is unavailable (unwired service vs. null config) — otherwise the metadata downgrade
    // would be decorative for an autonomous execution with no human in the loop (#1125).
    //
    // gateProceeded: band Gate C let this through where the tier policy would have asked. The
    // spot-check pool row records it after the handler succeeds (#2159 Phase 3).
    let gateProceeded = false;
    // A new event or hold that is going to answer needs_mailbox (several principal mailboxes, no
    // `mailbox`) answers it here, before any gate could queue an approval for a call that creates
    // nothing; the retry with `mailbox` would otherwise raise a second approval (#2475, BR-m5).
    if (this.calendarRouter && !options?.humanApproved) {
      const needsMailbox = await calendarWritePregate(this.calendarRouter, skillLogger, toolName, input);
      // Wrapped like every other early return (N1), so the model sees one format either way.
      if (needsMailbox) return needsMailbox.success ? needsMailbox : { ...needsMailbox, error: this.wrapSkillError(needsMailbox.error) };
    }
    if (manifest.sensitivity !== 'elevated' && !options?.humanApproved) {
      if (this.autonomyService && autonomyConfig !== null) {
        const currentScore = autonomyConfig.score;

        // Principal bypass — if the task's EFFECTIVE standing is principal, skip gates A and B.
        // For a live principal turn this is the raw principal lineage; for a heartbeat wake it is the
        // post-ladder standing, so a woken task only bypasses when the live score clears the
        // posture threshold (#1125). The autonomy gate governs *autonomous* behavior; a direct
        // principal instruction overrides it by intent. Log at info so bypasses are visible in prod.
        if (isPrincipalOriginated(effectiveTaskMetadata)) {
          skillLogger.info(
            { toolName, currentScore, agentId: options?.agentId, taskEventId: options?.taskEventId },
            'autonomy gate: skipped — task originated by principal',
          );
        } else {
          // Principal-only send bypass (#2337): a send whose recipients are all the verified
          // principal skips gates A and B, whoever started the task. Messaging the principal is
          // how a restricted Curia reports or asks for help; the gateway already exempts these
          // sends from its own score gate, and the relay budget caps their volume. Checked only
          // when A or B would block, so a send above the threshold pays no extra lookup. Gate C
          // still runs below.
          const requiredScore = AutonomyService.minScoreForActionRisk(manifest.action_risk);
          const gateABWouldBlock =
            (currentScore < 60 && manifest.action_risk !== 'none') || currentScore < requiredScore;
          const principalOnlySend = gateABWouldBlock && await this.isPrincipalOnlySend(
            toolName, input, sendRecipients, skillLogger, fetchMessageForGateC,
          );
          if (principalOnlySend) {
            skillLogger.info(
              { toolName, currentScore, requiredScore, agentId: options?.agentId, taskEventId: options?.taskEventId },
              'autonomy gate: gates A and B skipped — recipient set is exclusively the verified principal (#2337)',
            );
          }

          // Gate A: Full restriction — score < 60 blocks all non-read skills.
          // action_risk: 'none' is exempt (reads, retrieval, summarisation).
          if (!principalOnlySend && currentScore < 60 && manifest.action_risk !== 'none') {
            skillLogger.info(
              { toolName, currentScore, actionRisk: manifest.action_risk },
              'autonomy gate: skill blocked — agent is in restricted mode (score < 60)',
            );
            if (this.bus) {
              this.bus.publish('execution', createAutonomySkillBlocked({
                toolName,
                actionRisk: manifest.action_risk,
                currentScore,
                requiredScore: 60,
                agentId: options?.agentId,
                taskEventId: options?.taskEventId,
              })).catch((err) => {
                skillLogger.warn({ err, toolName }, 'autonomy gate: failed to publish autonomy.tool_blocked event');
              });
            }
            // Note: `input` here is post-timestamp-normalization (mutated in-place above).
            // The stored payload in autonomy_action_log will contain normalized timestamps,
            // which is correct — re-normalization on approve-action re-invocation is a no-op.
            // The digest guard in buildGateError must see the same standing the gate used: a woken
            // task the ladder demoted from principal is refused here and must still be reported (#2474).
            const gateOptions = { ...options, taskMetadata: effectiveTaskMetadata };
            const gateAError = await this.buildGateError(
              toolName, input, currentScore, 60, manifest.action_risk, gateOptions, skillLogger, sendPins,
              Math.max(60, requiredScore), options?.taskMetadata,
            );
            return {
              success: false,
              error: this.wrapSkillError(gateAError),
            };
          }

          // action_risk: 'none' skills fall through Gate A above and reach Gate B.
          // minScoreForActionRisk('none') returns 0, so Gate B is always a no-op for reads.
          // Gate B: Per-skill action_risk threshold.
          if (!principalOnlySend && currentScore < requiredScore) {
            skillLogger.info(
              { toolName, currentScore, requiredScore, actionRisk: manifest.action_risk },
              'autonomy gate: skill blocked — score below action_risk threshold',
            );
            if (this.bus) {
              this.bus.publish('execution', createAutonomySkillBlocked({
                toolName,
                actionRisk: manifest.action_risk,
                currentScore,
                requiredScore,
                agentId: options?.agentId,
                taskEventId: options?.taskEventId,
              })).catch((err) => {
                skillLogger.warn({ err, toolName }, 'autonomy gate: failed to publish autonomy.tool_blocked event');
              });
            }
            // Note: same post-normalization `input` as Gate A — see comment above.
            const gateOptions = { ...options, taskMetadata: effectiveTaskMetadata };
            const gateBError = await this.buildGateError(
              toolName, input, currentScore, requiredScore, manifest.action_risk, gateOptions, skillLogger, sendPins,
              requiredScore, options?.taskMetadata,
            );
            return {
              success: false,
              error: this.wrapSkillError(gateBError),
            };
          }

          // Gate C: Contact-tier gate — consequential actions from lower-tier contacts
          // escalate instead of auto-executing, even when the autonomy score permits them.
          // Principal bypass is already handled above. System/agent tasks and tasks with no
          // originator at all skip the gate (structurally not externally initiated — e.g. the
          // checkpoint processor invoking extract-facts with no task metadata). An EXTERNAL
          // originator that carries no resolved tier instead FAILS CLOSED (#1059) — see the
          // else-if below — because we cannot establish the tier the gate needs.
          // Gate C reads EFFECTIVE standing too (#1125): a wake the ladder downgraded to agent
          // reads as a non-external originator → skips the tier gate (gates A/B already enforced).
          // The ladder never downgrades an EXTERNAL lineage (only principal/system), so an
          // external-originated woken task still has its tier enforced here.
          const initiatingTier = getInitiatingTier(effectiveTaskMetadata);
          if (initiatingTier !== null && manifest.action_risk !== 'none') {
            // KG writes from unknown/blocked external senders are not prompt-only (#1290).
            if (
              KG_WRITE_TOOLS.has(toolName) &&
              (initiatingTier === 'unknown' || initiatingTier === 'blocked')
            ) {
              skillLogger.info(
                { toolName, initiatingTier, actionRisk: manifest.action_risk },
                'autonomy gate: skill blocked — KG write from untrusted external originator (Gate C, #1290)',
              );
              const auditFail = await this.publishGateCDecision(
                'escalate', toolName, initiatingTier, options, skillLogger,
              );
              if (auditFail) return auditFail;
              const gateCError = await this.buildTierGateError(
                toolName, input, initiatingTier, manifest.action_risk, currentScore, options, skillLogger, sendPins,
              );
              return {
                success: false,
                error: this.wrapSkillError(gateCError),
              };
            }
            if (gating === 'band') {
              // Band gating (#2159): the score decides; the judge flags steering and speaking
              // for the principal. The #1290 KG-write block above still applies.
              const gate = await this.runBandGateC({
                toolName, manifest, input, options, skillLogger, currentScore, initiatingTier, sendPins,
              });
              if (gate.blocked) return gate.blocked;
              gateProceeded = gate.gateProceeded;
            } else {
              const actionClass = mapActionRiskToConsequenceClass(manifest.action_risk);
              const foundCarveout = findCarveoutSkill(toolName);
              // Shape-check email-reply before the Gate C policy shortcut (#1817 /
              // CodeRabbit). When both policy axes escalate (e.g. unknown tier),
              // resolveGateCRecipients is skipped and the agent would only see a
              // generic escalate error. This check is sync and never fetches.
              if (toolName === 'email-reply') {
                const replyTo = input['reply_to_message_id'];
                if (typeof replyTo === 'string' && looksLikeOutboundContextEntryId(replyTo)) {
                  skillLogger.info(
                    { toolName },
                    'autonomy gate: email-reply reply_to_message_id failed shape check before Gate C shortcut (#1817)',
                  );
                  return {
                    success: false,
                    error: this.wrapSkillError(replyToMessageIdLooksLikeEntryIdError()),
                  };
                }
                // Placeholder text or a malformed Gmail ID would otherwise reach
                // Gate C's message fetch and come back as a 404 escalation (#2083).
                const shapeError =
                  typeof replyTo === 'string' && replyTo.trim()
                    ? validateNylasMessageId(replyTo, 'reply_to_message_id')
                    : null;
                if (shapeError) {
                  skillLogger.info(
                    { toolName },
                    'autonomy gate: email-reply reply_to_message_id failed shape check before Gate C shortcut (#2083)',
                  );
                  return { success: false, error: this.wrapSkillError(shapeError), errorType: 'VALIDATION_ERROR' };
                }
              }
              // Cheap sync parse only. Async resolveRecipients (Nylas) waits until the
              // third-party axis actually matters — blocked/unknown never pay that round trip.
              let recipients: string[] | null = null;
              let resolutionFailed = false;
              if (foundCarveout && !foundCarveout.carveout.resolveRecipients) {
                recipients = foundCarveout.carveout.parseRecipients(input);
                // Send skills take contact references (#2033, #2041). The pre-gate check
                // above refused anything that is not a reference and, when a contact
                // service is configured, resolved each one, so swap in the resolved
                // address here: the principal carve-out and the reply-to-sender check then
                // compare the address that will actually be sent to. Without a contact
                // service there is no resolved address, and the reference is refused here
                // (fail closed). No contact read happens here. An entry that is not
                // reference-shaped would pass through unchanged, but no send skill
                // produces one now; a caller that holds a raw address (a non-skill call
                // to OutboundGateway.send) never reaches this skill-input path.
                if (recipients !== null) {
                  const normalized = this.substituteResolvedRecipients(recipients, sendRecipients);
                  if (!normalized.ok) {
                    skillLogger.info({ toolName }, 'autonomy gate: Gate C refused an unresolved recipient reference (#2033)');
                    return { success: false, error: this.wrapSkillError(normalized.error) };
                  }
                  recipients = normalized.recipients;
                }
              }
              let isPrincipalSoleRecipient = resolvePrincipalIsSoleRecipientFromSkillInput(
                toolName,
                input,
                this.principalIdentities,
                recipients,
              );
              const decisionIfReplyToSender = applyActionPolicy(
                initiatingTier, actionClass, false, isPrincipalSoleRecipient,
              );
              const decisionIfThirdParty = applyActionPolicy(
                initiatingTier, actionClass, true, isPrincipalSoleRecipient,
              );

              // Both axes already agree, so resolveGateCRecipients is skipped below
              // and a misspelled mailbox would become a generic escalation (#1832).
              // Validate the name against the client map — no message fetch.
              if (
                decisionIfReplyToSender === decisionIfThirdParty
                && toolName === 'email-reply'
                && this.outboundGateway
              ) {
                const accountId = emailAccountIdFromInput(input);
                if (accountId) {
                  try {
                    this.outboundGateway.requireKnownEmailAccount(accountId);
                  } catch (err) {
                    if (err instanceof UnknownEmailAccountError) {
                      skillLogger.info(
                        { toolName },
                        'autonomy gate: email-reply account is not a configured mailbox (#1832)',
                      );
                      return {
                        success: false,
                        error: this.wrapSkillError(err.message),
                      };
                    }
                    throw err;
                  }
                }
              }

              let structuralIsThirdPartyFacing: boolean | undefined;
              let initiatingIdentifiers: string[] = [];
              if (decisionIfReplyToSender !== decisionIfThirdParty) {
                if (foundCarveout?.carveout.resolveRecipients) {
                  const resolved = await this.resolveGateCRecipients(
                    toolName, input, skillLogger, fetchMessageForGateC,
                  );
                  if (resolved.inputError) {
                    skillLogger.info(
                      { toolName },
                      resolved.inputErrorKind === 'unknown-account'
                        ? 'autonomy gate: email-reply account is not a configured mailbox (#1832)'
                        : 'autonomy gate: email-reply reply_to_message_id failed shape check before Nylas fetch (#1817)',
                    );
                    return {
                      success: false,
                      error: this.wrapSkillError(resolved.inputError),
                    };
                  }
                  recipients = resolved.recipients;
                  resolutionFailed = resolved.resolutionFailed;
                  // email-reply's cc may hold references (#2131). Compare the addresses
                  // the handler will send to, as the sync path does for email-send.
                  if (recipients !== null) {
                    const normalized = this.substituteResolvedRecipients(recipients, sendRecipients);
                    if (!normalized.ok) {
                      skillLogger.info({ toolName }, 'autonomy gate: Gate C refused an unresolved recipient reference (#2131)');
                      return { success: false, error: this.wrapSkillError(normalized.error) };
                    }
                    recipients = normalized.recipients;
                  }
                  isPrincipalSoleRecipient = resolvePrincipalIsSoleRecipientFromSkillInput(
                    toolName,
                    input,
                    this.principalIdentities,
                    resolutionFailed ? null : recipients,
                  );
                }
                if (foundCarveout) {
                  initiatingIdentifiers = await this.collectInitiatingSenderIdentifiers(
                    options, skillLogger, foundCarveout.rules.channel,
                  );
                }
                if (resolutionFailed) {
                  // Resolver ran and failed — never allow (#1815).
                  structuralIsThirdPartyFacing = true;
                } else if (
                  recipients !== null
                  && initiatingIdentifiers.length > 0
                  && foundCarveout
                ) {
                  structuralIsThirdPartyFacing = !isSolelyInitiatingSender(
                    recipients,
                    initiatingIdentifiers,
                    foundCarveout.rules.identifiersEqual.bind(foundCarveout.rules),
                  );
                }
              }
              const recipientCount = recipients === null ? undefined : recipients.length;
              const tierDecision = await this.resolveTierGateDecision(
                initiatingTier, actionClass, toolName, manifest, input, options, skillLogger,
                isPrincipalSoleRecipient,
                structuralIsThirdPartyFacing,
                {
                  initiatingSender: initiatingIdentifiers,
                  resolvedRecipients: foundCarveout ? recipients : undefined,
                },
              );
              if (tierDecision === 'escalate') {
                skillLogger.info(
                  { toolName, initiatingTier, actionClass, actionRisk: manifest.action_risk },
                  'autonomy gate: skill blocked — initiating contact tier below required minimum (Gate C)',
                );
                const auditFail = await this.publishGateCDecision(
                  'escalate', toolName, initiatingTier, options, skillLogger, recipientCount,
                );
                if (auditFail) return auditFail;
                const gateCError = await this.buildTierGateError(
                  toolName, input, initiatingTier, manifest.action_risk, currentScore, options, skillLogger, sendPins,
                );
                return {
                  success: false,
                  error: this.wrapSkillError(gateCError),
                };
              }
              const allowAuditFail = await this.publishGateCDecision(
                'allow', toolName, initiatingTier, options, skillLogger, recipientCount,
              );
              if (allowAuditFail) return allowAuditFail;
            }
          } else if (
            manifest.action_risk !== 'none' &&
            isExternalOriginatorMissingTier(effectiveTaskMetadata)
          ) {
            // Fail-closed (#1059): an external contact (systemRole not system/agent) drove a
            // consequential action but carries no resolved tier — a pre-#950 task in flight
            // during a deploy or a dispatcher stamping defect. The tier Gate C needs cannot be
            // established, so the action must NOT auto-execute: escalate rather than bypassing
            // tier enforcement entirely (which would defeat the escalation judge wired in #1057).
            // The warn keeps the unstamped-tier task observable instead of silently escalating.
            // originatorContactId is hoisted out as a flat field (in addition to the full
            // originator object) so operators can aggregate this warn by contact when sizing
            // how often the unstamped-tier gap is hit.
            const rawFailedOriginator: unknown = options?.taskMetadata?.['originator'];
            const failedOriginatorContactId =
              rawFailedOriginator !== null &&
              typeof rawFailedOriginator === 'object' &&
              typeof (rawFailedOriginator as { contactId?: unknown }).contactId === 'string'
                ? (rawFailedOriginator as { contactId: string }).contactId
                : undefined;
            skillLogger.warn(
              {
                toolName,
                actionRisk: manifest.action_risk,
                originator: options?.taskMetadata?.['originator'],
                originatorContactId: failedOriginatorContactId,
                agentId: options?.agentId,
                taskEventId: options?.taskEventId,
              },
              'autonomy gate: skill blocked — external originator has no resolved tier, failing closed (Gate C, see #1059)',
            );
            const auditFail = await this.publishGateCDecision(
              'escalate', toolName, 'unresolved', options, skillLogger,
            );
            if (auditFail) return auditFail;
            // No tier to feed buildTierGateError — pass an explicit sentinel label so the
            // escalation message and approval request read sensibly (tier 'unresolved').
            const gateCError = await this.buildTierGateError(
              toolName, input, 'unresolved', manifest.action_risk, currentScore, options, skillLogger, sendPins,
            );
            return {
              success: false,
              error: this.wrapSkillError(gateCError),
            };
          } else if (gating === 'band' && manifest.action_risk !== 'none') {
            // System and agent originators (#2159): tier gating skipped them, but the band
            // table is about what Curia does, not who asked.
            const gate = await this.runBandGateC({
              toolName, manifest, input, options, skillLogger, currentScore, initiatingTier: null, sendPins,
            });
            if (gate.blocked) return gate.blocked;
            gateProceeded = gate.gateProceeded;
          }
        }
      } else {
        // No score available — autonomyService unwired, or autonomyConfig null (pre-migration /
        // empty table / transient DB error).
        //
        // Fail-OPEN is correct for a live turn: a transient DB issue must not silently disable an
        // agent acting under a human's direction. But a WOKEN task has no human in the loop, and
        // with no score the bypass ladder cannot compute effective standing — so the same null
        // that downgrades its inherited standing (effective-standing.ts) would otherwise let it run
        // every non-read skill ungated, making the downgrade cosmetic. For a woken task we fail
        // CLOSED on non-read actions instead (#1125): no score → no autonomous consequential action.
        const isWoken = (options?.taskMetadata as Record<string, unknown> | undefined)?.['wakeContext'] !== undefined;
        if (isWoken && manifest.action_risk !== 'none') {
          skillLogger.warn(
            { toolName, actionRisk: manifest.action_risk, agentId: options?.agentId, taskEventId: options?.taskEventId },
            'autonomy gate: score unavailable on a woken task — failing closed (no human in the loop)',
          );
          return {
            success: false,
            error: this.wrapSkillError(
              `Tool '${toolName}' blocked — the autonomy score is temporarily unavailable and this is an autonomous (woken) task. ` +
              `It will be retried once the score can be read.`,
            ),
          };
        }
        skillLogger.warn({ toolName }, 'autonomy gate: score unavailable — skipping gate (fail-open; service unwired or pre-migration?)');
      }
    }

    // Export control gate — MCP bulk exports and email attachments (#201).
    // humanApproved bypasses threshold and destination gates but NOT restricted bulk blocks.
    const isExportSkill = MCP_EXPORT_TOOLS.has(toolName)
      || (GATEWAY_ATTACHMENT_TOOLS.has(toolName) && Array.isArray(input['attachments']) && input['attachments'].length > 0);
    let resolvedMcpExportAudit: { items: import('../security/export-controls.js').ExportItem[]; destination: import('../security/export-controls.js').ExportDestination } | undefined;
    if (this.exportControlService && isExportSkill) {
      const exportEval = await this.exportControlService.evaluateSkillExport({
        toolName,
        input,
        humanApproved: options?.humanApproved,
      });
      if (exportEval) {
        const { outcome, items } = exportEval;
        const destination = extractDestinationFromInput(toolName, input)
          ?? { kind: 'email' as const, address: '(implicit reply)' };
        if (outcome.action === 'block') {
          skillLogger.info(
            { toolName, code: outcome.code, itemCount: items.length },
            'export gate: bulk restricted export blocked',
          );
          return { success: false, error: this.wrapSkillError(outcome.message) };
        }
        if (outcome.action === 'approval_required') {
          skillLogger.info(
            { toolName, code: outcome.code, itemCount: items.length },
            'export gate: export requires principal approval',
          );
          const gateError = await this.buildExportGateError(
            toolName,
            input,
            outcome.message,
            items,
            manifest.action_risk,
            options,
            skillLogger,
          );
          return { success: false, error: this.wrapSkillError(gateError) };
        }
        if (MCP_EXPORT_TOOLS.has(toolName)) {
          resolvedMcpExportAudit = { items, destination };
        }
      }
    }

    // Cross-conversation pre-action backstop, part 1 (#2588): read the call's targets now,
    // while awaits are allowed. The check itself runs synchronously just before the handler.
    const crossTurnBackstop = await this.prepareCrossTurnBackstop(
      toolName, input, manifest.action_risk, options, sendRecipients, skillLogger, fetchMessageForGateC,
    );

    // Build the sandboxed context — secret access is restricted to
    // only the secrets declared in the skill's manifest
    const declaredSecrets = new Set(manifest.secrets);

    // Pre-warm declared secrets into a synchronous-access map so ctx.secret() can
    // remain synchronous while the underlying vault read is async (#542). Vault
    // takes precedence; missing entries fall back to process.env during the
    // migration period. A vault read error is captured and re-thrown only if the
    // skill actually accesses that secret — eagerly throwing here would abort the
    // invocation over a declared-but-unused secret, changing the lazy-throw contract.
    type SecretCacheEntry = { value: string; source: 'vault' | 'env' } | { error: Error };
    const secretCache = new Map<string, SecretCacheEntry>();

    // Resolve all declared secrets concurrently — vault first, then env fallback.
    // Vault errors are deferred (stored as { error }) so a failing vault read does
    // not abort the invocation unless the skill actually accesses that secret.
    const resolvedSecrets = await Promise.all(
      manifest.secrets.map(async (name): Promise<[string, SecretCacheEntry] | null> => {
        try {
          const vaultValue = this.secretsService ? await this.secretsService.get(name) : null;
          if (vaultValue !== null) {
            return [name, { value: vaultValue, source: 'vault' }];
          }
        } catch (err) {
          skillLogger.error(
            { err: { message: err instanceof Error ? err.message : String(err), code: (err as NodeJS.ErrnoException).code }, secretName: name },
            'vault read failed for declared secret; deferring error to access time',
          );
          // Wrap with context so the rethrown error names the vault and secret,
          // not just the raw DB/crypto error message.
          const contextualError = new Error(
            `Vault read failed for secret '${name}': ${err instanceof Error ? err.message : String(err)}`,
            { cause: err instanceof Error ? err : new Error(String(err)) },
          );
          // Intentionally not falling through to the env fallback — a vault error
          // surfaces loudly so the operator fixes it rather than silently masking
          // the outage with the env value. The env fallback only applies when the
          // vault has no entry for the secret, not when the vault is unreachable.
          return [name, { error: contextualError }];
        }
        // Env vars are uppercase by convention; manifest keys are lowercase.
        // e.g. manifest "tavily_api_key" → reads process.env.TAVILY_API_KEY
        const envValue = process.env[name.toUpperCase()];
        if (envValue) {
          return [name, { value: envValue, source: 'env' }];
        }
        // Missing in both vault and env → null; ctx.secret() throws lazily on access.
        return null;
      }),
    );
    for (const entry of resolvedSecrets) {
      if (entry) secretCache.set(entry[0], entry[1]);
    }

    const contactServiceForRefs = this.contactService;
    const ctx: ToolContext = {
      // Invoking skill's manifest identity — lets handlers read their own name/version
      // from ctx instead of hardcoding a const that must be kept in sync with tool.json.
      toolName: manifest.name,
      toolVersion: manifest.version,
      // An email-reply from an unverified principal request answers the sender only
      // (GHSA-p49r-jqh2-v668). Read from the raw lineage: the ladder can demote a wake to agent,
      // and the handler sees only that demoted copy. Carried on the input, so a held reply keeps it.
      input: toolName === 'email-reply' && hasUnauthenticatedPrincipalLineage(options?.taskMetadata)
        ? { ...input, sender_only: true }
        : input,
      secret: (name: string): string => {
        if (!declaredSecrets.has(name)) {
          throw new Error(`Secret '${name}' is not declared in the manifest for skill '${toolName}'`);
        }
        const entry = secretCache.get(name);
        if (!entry) {
          // Declared but resolved nowhere (vault + env both empty) — unchanged message.
          throw new Error(`Secret '${name}' is declared but not set in the environment`);
        }
        if ('error' in entry) {
          throw entry.error; // deferred vault read failure
        }
        // Audit log — fire-and-forget so ctx.secret() stays synchronous.
        // Records skill name, secret name, source, and causal IDs — never the secret value.
        // Falls back to debug-only logging if the bus is not wired (e.g. test environments).
        if (this.bus) {
          this.bus.publish('execution', createSecretAccessed({
            toolName,
            secretName: name,
            agentId: options?.agentId,
            taskEventId: options?.taskEventId,
            source: entry.source,
          })).catch((err) => {
            // Error (not warn) — a dropped audit event on a security-critical path must
            // surface at error level so it reaches SIEM/alerting dashboards. The debug
            // log below still fires, but it is not a durable audit record.
            skillLogger.error(
              { err, secretName: name, toolName, agentId: options?.agentId, taskEventId: options?.taskEventId },
              'AUDIT FAILURE: secret.accessed event could not be published — secret was returned but access may not be recorded',
            );
          });
        }
        skillLogger.debug({ secretName: name, source: entry.source }, 'Secret accessed');
        return entry.value;
      },
      log: skillLogger,
      agentPersona: this.agentPersona,
      caller,
      agentContactId: this.agentContactId,
      // contactService is available to all skills — read-only contact lookups
      // (calendars, display names, etc.) are not a privilege escalation.
      contactService: this.contactService,
      // Thread agentId, taskEventId, and channelId into context unconditionally —
      // capability-gated skills (bullpen) need these for event publishing; harmless for others.
      agentId: options?.agentId,
      taskEventId: options?.taskEventId,
      conversationId: options?.conversationId,
      humanApproved: options?.humanApproved,
      approvalVia: options?.humanApproved ? options.approvalVia : undefined,
      channelId: options?.channelId,
      // Pre-construct the memory write source key so skills pass a rate-limit-compatible
      // source to entityMemory.storeFact(). This key matches the format that
      // AgentRuntime.resetRateLimit() uses, ensuring the counter is properly scoped
      // per agent+task and cleaned up after each task completes.
      // buildRateLimitSourceKey() is the single definition of this format — both
      // the write path (here) and the reset path (AgentRuntime) use it.
      // When agentId is absent (e.g. human-approved re-invokes), use a stable fallback
      // identifier so the key is still scoped per task rather than falling back to the
      // global 'skill:config-store' key that accumulates across all conversations.
      memoryWriteSource: options?.taskEventId
        ? buildRateLimitSourceKey(options.agentId ?? 'human-approved', options.taskEventId, options.channelId)
        : undefined,
      // Forward task-level metadata so skills can inspect task-wide signals.
      // EFFECTIVE standing (#1125), not raw lineage. #1126 abolished the standing/origination
      // re-checks on every elevated skill (the gate above is now the sole enforcement point), but
      // two NORMAL skills the gate does not cover deliberately retain a re-check: send-draft and
      // calendar-list-events (both action_risk:'none', so the autonomy gate cannot govern them —
      // a read/none is autonomy-exempt). Those re-checks must see post-ladder standing, or a
      // heartbeat-woken principal-lineage task would ride borrowed standing the ladder downgraded.
      // Effective standing also keeps lineage-forwarding handlers (delegate, scheduler-create,
      // bullpen) from minting a fresh sub-task with standing the woken task no longer holds — a
      // derived sub-turn carries no wakeContext and would otherwise escape the ladder entirely.
      // For a live turn this is referentially identical to the raw metadata. Audit logs above
      // read the raw lineage directly from options.taskMetadata, not from here.
      taskMetadata: effectiveTaskMetadata,
      // Live-principal-turn signal (#1126), forwarded so the `delegate` skill can propagate it to
      // a synchronously-delegated specialist (a specialist acting inside the principal's live turn).
      // Distinct from taskMetadata so no persistence skill can sweep it into a wakeable row.
      liveTurn: options?.liveTurn,
      // Forwarded with liveTurn by `delegate`, so a lapsed grant also bounds the specialist (#2495).
      ...(options?.liveTurnGrantId !== undefined ? { liveTurnGrantId: options.liveTurnGrantId } : {}),
      ...(options?.inputSignal !== undefined ? { inputSignal: options.inputSignal } : {}),
      ...(options?.activatableSkills !== undefined
        ? { activatableSkills: options.activatableSkills }
        : {}),
      delegationGuard: options?.delegationGuard,
      turnDateResolveResults: options?.turnDateResolveResults,
      identifierSources: options?.identifierSources,
      // Reference resolution for skills that address drafts without the gateway (#2053).
      // The principal alias resolves from the same hot-reloaded snapshot the gateway uses.
      ...(contactServiceForRefs
        ? {
            resolveRecipientReference: (channel: string, value: string, fields: RecipientReferenceFields) =>
              resolveRecipientReference(value, channel, fields, {
                contactService: contactServiceForRefs,
                principalContactId: this.principalIdentities[0]?.contactId,
              }),
          }
        : {}),
      // Expose the configured timezone so skills can format output timestamps
      // in the user's local time. See toLocalIso() in src/time/timestamp.ts.
      timezone: this.timezone,
      // Expose Curia's own email address so email skills can filter self from CC lists.
      selfEmail: this.selfEmail,
      selfEmails: this.selfEmails,
      // Configurable fallback timeout for the delegate skill (sourced from config.delegate.defaultTimeoutMs).
      defaultDelegateTimeoutMs: this.defaultDelegateTimeoutMs,
      resumableCeilings: this.resumableCeilings,
      // Console origin + local port so the capture skills can build the magic-link URL
      // (appOrigin in prod, http://localhost:{httpPort} in dev). Harmless for other skills.
      appOrigin: this.appOrigin,
      httpPort: this.httpPort,
      // In-flight delegation check (#1858) and the dispatch claim (#1893). Only
      // `delegate` reads them; other skills must not gain a path into the table.
      // senderId is the same gate: the claim's origin_sender_id column is NOT NULL.
      ...(manifest.name === 'delegate' && this.openDelegationLookup
        ? { openDelegationLookup: this.openDelegationLookup }
        : {}),
      ...(manifest.name === 'delegate' && options?.senderId
        ? { senderId: options.senderId }
        : {}),
    };

    // Capability-gated service injection.
    // Skills declare which privileged services they need in manifest.capabilities.
    // The loader validates the names and freezes the manifest at startup.
    // We inject only the declared services — skills cannot escalate privilege.
    const capabilityServices = this.capabilityServiceMap(outboundGatewayForCtx);

    // Optional capabilities (#2024) are injected when this layer has the service and
    // skipped when it does not, so they never refuse the call. They join `caps` before
    // the guards below, so every allowlist check applies to them as to required ones.
    const declaredOptional = manifest.optional_capabilities ?? [];
    const optionalCaps = declaredOptional
      .filter(cap => this.missingCapabilities([cap], capabilityServices).length === 0);
    if (optionalCaps.length < declaredOptional.length) {
      // Expected where a deployment leaves a service out (the test-mode stack has no
      // task repo); logged so a production wiring gap is findable.
      skillLogger.debug(
        { toolName, skippedOptionalCapabilities: declaredOptional.filter(cap => !optionalCaps.includes(cap)) },
        'Optional capabilities not configured on ExecutionLayer — not injected',
      );
    }
    const caps = [...(manifest.capabilities ?? []), ...optionalCaps];

    // Hard-restrict executionLayer to approve-action only.
    // executionLayer grants invoke() with humanApproved: true, which bypasses autonomy
    // gates A and B. This capability MUST NOT be available to any other skill — a
    // compromised or misconfigured tool with executionLayer could execute arbitrary
    // actions as if the principal approved them. The manifest comment is advisory; this
    // guard is the enforcement boundary.
    if (caps.includes('executionLayer') && manifest.name !== 'approve-action') {
      skillLogger.error(
        { toolName, manifestName: manifest.name },
        'SECURITY: executionLayer capability is restricted to approve-action — refusing to run skill',
      );
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' declares capability 'executionLayer' but only 'approve-action' is permitted to use it`,
        ),
      };
    }

    // Hard-restrict secretResolver to the allowlist (#973).
    // resolveSecretRef dereferences stored user.* secrets into the handler at runtime — a
    // surface that must not be available to arbitrary skills even if they declare it. The
    // manifest capability is necessary but not sufficient; the skill name must also be on
    // SECRET_RESOLVER_ALLOWED_TOOLS. This guard is the enforcement boundary (mirrors the
    // executionLayer→approve-action restriction above).
    if (caps.includes('secretResolver') && !SECRET_RESOLVER_ALLOWED_TOOLS.has(manifest.name)) {
      skillLogger.error(
        { toolName, manifestName: manifest.name },
        'SECURITY: secretResolver capability is restricted to an allowlist — refusing to run skill',
      );
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' declares capability 'secretResolver' but is not on the resolver allowlist`,
        ),
      };
    }

    // Hard-restrict cardUse to the allowlist (#1358): it files and settles the principal's
    // per-checkout card approvals.
    if (caps.includes('cardUse') && !CARD_USE_ALLOWED_TOOLS.has(manifest.name)) {
      skillLogger.error(
        { toolName, manifestName: manifest.name },
        'SECURITY: cardUse capability is restricted to an allowlist — refusing to run skill',
      );
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' declares capability 'cardUse' but is not on the card-use allowlist`,
        ),
      };
    }

    // Hard-restrict userSecretIndex to the allowlist (#1497).
    // listUserSecretNames enumerates user.* key names (never values). Declaring the
    // capability is necessary but not sufficient; the skill name must also be on
    // USER_SECRET_INDEX_ALLOWED_TOOLS.
    if (caps.includes('userSecretIndex') && !USER_SECRET_INDEX_ALLOWED_TOOLS.has(manifest.name)) {
      skillLogger.error(
        { toolName, manifestName: manifest.name },
        'SECURITY: userSecretIndex capability is restricted to an allowlist — refusing to run skill',
      );
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' declares capability 'userSecretIndex' but is not on the user-secret index allowlist`,
        ),
      };
    }

    // Fail-closed: if a declared capability is not available on this ExecutionLayer,
    // refuse to run the skill. This catches configuration errors at invocation time.
    const missingCaps = this.missingCapabilities(caps, capabilityServices);
    if (missingCaps.length > 0) {
      skillLogger.error(
        { toolName, missingCapabilities: missingCaps },
        'Skill declares capabilities not available on ExecutionLayer',
      );
      return {
        success: false,
        error: this.wrapSkillError(
          `Tool '${toolName}' requires capabilities [${missingCaps.join(', ')}] ` +
          `but they are not configured on the ExecutionLayer`,
        ),
      };
    }

    // Compute audit context for entityMemory observer (before the loop — used inside it).
    const memAudit = options?.agentId && options?.conversationId && options?.parentEventId
      ? { agentId: options.agentId, conversationId: options.conversationId, parentEventId: options.parentEventId, taskEventId: options.taskEventId }
      : undefined;

    for (const cap of caps) {
      if (cap === 'entityMemory') {
        // Special case: wrap with audit observer when audit context is available.
        // Uses this.bus (ExecutionLayer's bus), not the skill's ctx.bus — the observer
        // needs bus access for audit events even if the skill didn't declare 'bus'.
        ctx.entityMemory = memAudit && this.bus
          ? buildEntityMemoryObserver(this.entityMemory!, this.bus, memAudit, skillLogger)
          : this.entityMemory;
      } else if (cap === 'toolSearch') {
        // Special case: toolSearch is a closure over ToolRegistry + SkillRegistry.
        // Filters out tool-registry / skill-activate (circular self-discovery) and
        // tools whose allowed_callers list does not include the calling agent.
        //
        // Phase 3a (#1495): returns kind:'skill' for non-synthetic bundles and
        // promotes member-atom matches to their owning skill (lazy instruction-loading).
        const skillRegistry = this.skillRegistry;
        ctx.toolSearch = (query: string) => {
          if (!skillRegistry) {
            // Fallback: tools-only (pre-Phase-3a behaviour) when skillRegistry unset.
            return this.registry.search(query)
              .filter(s =>
                s.manifest.name !== 'tool-registry'
                && s.manifest.name !== 'skill-activate'
                && s.manifest.name !== 'async-offramp')
              .filter(s => {
                const allowed = s.manifest.allowed_callers;
                if (!allowed || allowed.length === 0) return true;
                return allowed.includes(options?.agentId ?? 'system');
              })
              .map(s => ({
                name: s.manifest.name,
                description: s.manifest.description,
                kind: 'tool' as const,
              }));
          }
          return unifiedToolSearch({
            query,
            toolRegistry: this.registry,
            skillRegistry,
            agentId: options?.agentId ?? 'system',
          });
        };
      } else if (cap === 'skillRegistry') {
        // skill-activate needs both the bundle catalog and the atom catalog to
        // resolve member tools under allowed_callers without widening authority.
        ctx.skillRegistry = this.skillRegistry;
        ctx.toolRegistry = this.registry;
      } else if (cap === 'infraLlm') {
        // Special case: infraLlm creates a scoped instance per invocation that
        // carries telemetry context (agentId, taskEventId, conversationId, toolName).
        if (this.infraLlmService) {
          ctx.infraLlm = this.infraLlmService.scoped({
            agentId: options?.agentId,
            taskEventId: options?.taskEventId,
            conversationId: options?.conversationId,
            toolName,
          });
        }
      } else if (cap === 'outboundContext') {
        // Scoped instance: pre-fills conversationId so skills don't need it.
        if (this.outboundContextService && options?.conversationId) {
          ctx.outboundContext = this.scopedOutboundContext(this.outboundContextService, options.conversationId, options, skillLogger);
        } else if (this.outboundContextService && !options?.conversationId) {
          skillLogger.debug(
            { toolName },
            'outboundContext capability declared but conversationId not available — bridge registration disabled for this invocation',
          );
        }
      } else if (cap === 'tempFileStore') {
        // Inject writeTempFile as a bound closure rather than the raw store.
        // Skills get a focused write method, not full store access (no delete/sweep).
        if (this.tempFileStore) {
          ctx.writeTempFile = (buffer: Buffer, filename: string) =>
            this.tempFileStore!.write(buffer, filename);
        }
      } else if (cap === 'secretResolver') {
        // Inject the by-reference secret resolver (#973). Unlike ctx.secret() (static,
        // manifest-declared, pre-warmed), this resolves DYNAMIC user.<slug> names at call
        // time straight from the vault. Two guardrails enforced here, defense-in-depth on
        // top of the skill allowlist already checked above:
        //   1. Namespace: only user.* references resolve — system/channel keys are rejected
        //      before the vault is ever consulted, so they can never be form-fill material.
        //   2. Audit: every resolution emits secret.accessed (name + source, byReference:true)
        //      — never the value. The value is returned to the handler only; the handler
        //      contract (see ToolContext.resolveSecretRef) forbids placing it in results/logs.
        ctx.resolveSecretRef = async (ref: string, opts?: { siteUrl?: string }): Promise<string> => {
          // Guard first, on the whole ref: '#cvv' (empty name) and 'channel.x#number' die here.
          if (typeof ref !== 'string' || !ref.startsWith(USER_SECRET_PREFIX)) {
            throw new Error(
              `resolveSecretRef: only ${USER_SECRET_PREFIX}* secret references may be resolved by reference (got '${ref}')`,
            );
          }
          if (!this.secretsService) {
            // Should be unreachable — the missing-cap guard refuses the skill when
            // secretsService is unset — but fail loud rather than silently returning ''.
            throw new Error('resolveSecretRef: secrets service is not configured');
          }
          const { name, field } = parseSecretRef(ref);
          const schema = await this.secretsService.getStructuredSchema(name);

          let value: string;
          if (field === null) {
            // A saved card is only ever addressed one field at a time (#1358).
            if (schema !== null) throw new SecretRefRefusal('bare_card_ref', BARE_CARD_REF_ERROR(name));
            const plain = await this.secretsService.get(name);
            if (plain === null) {
              throw new Error(`resolveSecretRef: secret '${name}' was not found in the vault`);
            }
            // Defense in depth: if the schema tag row is gone but the vault row still holds a
            // card, the bare ref must not hand out the whole card JSON.
            if (looksLikeCardDoc(plain)) throw new SecretRefRefusal('bare_card_ref', BARE_CARD_REF_ERROR(name));
            value = plain;
          } else {
            if (schema !== 'credit_card') {
              throw new SecretRefRefusal('not_a_card', `\`#\` field addressing works only on saved cards; \`${name}\` isn't one`);
            }
            const siteUrl = opts?.siteUrl;
            if (siteUrl === undefined || siteUrl === '') {
              throw new SecretRefRefusal('no_site', 'card fields can only be filled into a web page');
            }
            // Validate the field name and load the public fields BEFORE the grant check, so a
            // typo or a row with missing public fields fails without consuming a fill.
            if (!CARD_FIELDS.includes(field)) {
              throw new SecretRefRefusal('unknown_card_field', `Unknown card field '${field}'. Fields: ${CARD_FIELDS.join(', ')}`);
            }
            const card = await this.secretsService.getCardPublic(name);
            if (card === null) {
              throw new Error(`resolveSecretRef: secret '${name}' was not found in the vault`);
            }
            // The grant check runs on every path (humanApproved and principal-originated tasks
            // included): it lives here, in the closure, not in the gates. Without a repo or a
            // conversation there is no grant, so fail closed.
            const conversationId = options?.conversationId;
            const outcome = this.cardUseRepo && conversationId
              ? await this.cardUseRepo.consumeFill({
                secretName: name,
                cardId: card.cardId,
                siteUrl,
                conversationId,
                field: isCardSecretField(field) ? field : null,
              })
              : 'no_grant';
            if (outcome === 'no_grant') {
              throw new SecretRefRefusal('card_use_required', CARD_USE_REQUIRED_ERROR(name, registrableDomain(siteUrl) ?? 'this site'));
            }
            if (outcome === 'fill_limit') throw new SecretRefRefusal('card_fill_limit', CARD_FILL_LIMIT_ERROR);

            const secretDoc = isCardSecretField(field) ? await this.secretsService.getCardSecret(name) : null;
            // Expiry was checked at consumeFill; a slow vault read can outlast the window, so
            // check again before the number or CVV leaves this closure. A replacement writes the
            // secret and the card identity in one transaction, so re-reading the identity after
            // the secret read catches a card swapped between the two reads: the secret just read
            // belongs to the card that was granted only if the identity is unchanged.
            if (secretDoc !== null) {
              const after = await this.secretsService.getCardPublic(name);
              const granted = after !== null && after.cardId === card.cardId
                && await this.cardUseRepo!.hasLiveGrant({ secretName: name, cardId: card.cardId, siteUrl, conversationId: conversationId! });
              if (!granted) {
                throw new SecretRefRefusal('card_use_required', CARD_USE_REQUIRED_ERROR(name, registrableDomain(siteUrl) ?? 'this site'));
              }
            }
            const projected = projectCardField(field, card.publicFields, secretDoc);
            if (projected === '') {
              throw new SecretRefRefusal('empty_field', `\`${name}\` has no ${field} saved`);
            }
            value = projected;
          }

          // Audit — fire-and-forget, name (+ card field name) and source only, flagged as by-reference.
          if (this.bus) {
            this.bus.publish('execution', createSecretAccessed({
              toolName,
              secretName: name,
              ...(field !== null ? { secretField: field } : {}),
              agentId: options?.agentId,
              taskEventId: options?.taskEventId,
              source: 'vault',
              byReference: true,
            })).catch((err) => {
              skillLogger.error(
                { err, secretName: name, secretField: field ?? undefined, toolName, agentId: options?.agentId, taskEventId: options?.taskEventId },
                'AUDIT FAILURE: secret.accessed (by-reference) event could not be published — secret was returned but access may not be recorded',
              );
            });
          }
          // Debug log records the NAME (and field name) only, never the value.
          skillLogger.debug({ secretName: name, secretField: field ?? undefined, source: 'vault', byReference: true }, 'Secret resolved by reference');
          return value;
        };
      } else if (cap === 'userSecretIndex') {
        // Names-only `user.*` listing (#1497). Two guardrails on top of the skill allowlist:
        //   1. Calls listUserNames() (prefix query), never list() — system/channel keys
        //      never enter this path.
        //   2. Filters startsWith(user.) again so a mismatched mock cannot leak names.
        ctx.listUserSecretNames = async (): Promise<string[]> => {
          if (!this.secretsService) {
            throw new Error('listUserSecretNames: secrets service is not configured');
          }
          const names = await this.secretsService.listUserNames();
          return names.filter(n => n.startsWith(USER_SECRET_PREFIX));
        };
        ctx.listUserSecretDetails = async () => {
          if (!this.secretsService) {
            throw new Error('listUserSecretDetails: secrets service is not configured');
          }
          return this.secretsService.listUserDetails();
        };
      } else {
        (ctx as unknown as Record<string, unknown>)[cap] = capabilityServices[cap];
      }
    }

    // delegate links and releases the outbound-context entry whose reply it routes
    // (#1972). That is best-effort, so it is injected here rather than declared as a
    // capability: a declared capability fails closed when the service is absent,
    // and the test-mode stack deliberately runs without it. Same pattern as the
    // delegate-only openDelegationLookup / senderId above.
    if (manifest.name === 'delegate' && this.outboundContextService && options?.conversationId) {
      ctx.outboundContext = this.scopedOutboundContext(this.outboundContextService, options.conversationId, options, skillLogger);
    }

    // entityContextAssembler — universal (not capability-gated).
    // The assembler is a read-only DB pipeline; granting it unconditionally is no
    // more privileged than contactService. Keeping it universal means the
    // entity-context skill needs no capabilities declaration at all.
    if (this.entityContextAssembler) {
      ctx.entityContextAssembler = this.entityContextAssembler;
    }

    // Entity enrichment: if the manifest declares entity_enrichment, pre-assemble
    // EntityContext before invoking the handler. This makes enrichment deterministic
    // and invisible to the LLM — it never sees raw calendar IDs or KG node IDs.
    if (manifest.entity_enrichment && !this.entityContextAssembler) {
      // A skill declared entity_enrichment but the assembler was not wired in —
      // this is a configuration mistake, not a designed degradation path.
      skillLogger.warn(
        { toolName },
        'entity_enrichment declared in manifest but EntityContextAssembler not configured — skipping pre-enrichment; ctx.entityContext will be undefined',
      );
    }
    if (manifest.entity_enrichment && this.entityContextAssembler) {
      const enrichment = manifest.entity_enrichment;
      const rawIds = input[enrichment.param];

      // Resolve the IDs to enrich: explicit input > default (caller/agent)
      let idsToEnrich: string[] = [];
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        idsToEnrich = rawIds.filter((id): id is string => typeof id === 'string');
      } else {
        // Use the declared default
        if (enrichment.default === 'caller' && caller?.contactId) {
          idsToEnrich = [caller.contactId];
        } else if (enrichment.default === 'agent' && this.agentContactId) {
          idsToEnrich = [this.agentContactId];
        } else {
          // No IDs to enrich — log and continue without pre-enrichment
          skillLogger.debug({ toolName, enrichmentDefault: enrichment.default }, 'entity_enrichment: no IDs to resolve, skipping pre-enrichment');
        }
      }

      if (idsToEnrich.length > 0) {
        try {
          // Run assembleMany under the same timeout budget as the skill itself.
          // Without this, a hung DB query in the assembler would block indefinitely
          // because the invocation timeout race (further below) hasn't been set up yet.
          let enrichmentTimer: NodeJS.Timeout | undefined;
          const enrichmentResult = await Promise.race([
            this.entityContextAssembler.assembleMany(idsToEnrich, { includeRelationships: true }),
            new Promise<never>((_, reject) => {
              enrichmentTimer = setTimeout(
                () => reject(new Error(`entity_enrichment timed out after ${manifest.timeout}ms`)),
                manifest.timeout,
              );
            }),
          ]).finally(() => { clearTimeout(enrichmentTimer); });

          if (enrichmentResult.unresolved.length > 0) {
            skillLogger.warn({ toolName, unresolved: enrichmentResult.unresolved }, 'entity_enrichment: some IDs could not be resolved');
          }
          // Nodeless contacts get their own line rather than joining `unresolved`.
          // They are a different operational signal: the contact is real and was
          // addressed by a skill, but it holds no KG node, so it ran with no context
          // at all and no retry will change that (#1694 / ADR-040).
          //
          // No tool.json currently declares entity_enrichment, so this branch is
          // dormant. It is kept because the assembler's own warn covers the live
          // paths, and any future manifest that opts into pre-enrichment should
          // report the gap with the skill name attached rather than silently.
          if (enrichmentResult.nodeless.length > 0) {
            skillLogger.warn(
              {
                toolName,
                contactIds: enrichmentResult.nodeless.map(n => n.contactId),
                causes: enrichmentResult.nodeless.map(n => n.cause),
              },
              'entity_enrichment: contacts have no KG node — skill ran without their context',
            );
          }
          if (enrichmentResult.failed.length > 0) {
            const retryableCount = enrichmentResult.failed.filter(f => f.retryable).length;
            // Same dormant note as the nodeless branch above — no tool.json currently
            // declares entity_enrichment, but a future manifest should report failures
            // with the skill name attached rather than silently.
            skillLogger.warn(
              { toolName, failedCount: enrichmentResult.failed.length, retryableCount },
              'entity_enrichment: some entity lookups failed — see assembler failed bucket',
            );
          }
          ctx.entityContext = enrichmentResult.entities;
          skillLogger.debug({ toolName, enrichedCount: enrichmentResult.entities.length }, 'entity_enrichment: pre-enrichment complete');
        } catch (err) {
          // Non-fatal: log and continue without ctx.entityContext.
          // The handler should check ctx.entityContext and handle its absence gracefully.
          skillLogger.error({ err, toolName }, 'entity_enrichment: pre-enrichment failed, continuing without entity context');
        }
      }
    }

    // The entry check can go stale: gates, enrichment and approval writes above take time, and
    // the call can end meanwhile (#2495). Recheck right before an elevated handler starts, and
    // take the same lapsed-grant path as at entry.
    if (
      manifest.sensitivity === 'elevated'
      && options?.liveTurn === true
      && options.liveTurnGrantId !== undefined
      && !isLiveTurnGrantActive(options.liveTurnGrantId)
    ) {
      skillLogger.info(
        { toolName, taskEventId: options.taskEventId },
        'live-turn grant lapsed before the elevated handler started (#2495)',
      );
      if (
        isPrincipalOriginated(effectiveTaskMetadata)
        && !APPROVAL_RESOLUTION_TOOLS.has(toolName)
        && (!manifest.allowed_callers?.length || manifest.allowed_callers.includes(options.agentId ?? 'system'))
      ) {
        const confirmError = await this.buildElevatedConfirmationError(
          toolName, input, manifest.action_risk, autonomyConfig?.score ?? 0, options, skillLogger,
        );
        return { success: false, error: this.wrapSkillError(confirmError), gate: 'live_principal_turn' };
      }
      return {
        success: false,
        error: this.wrapSkillError(`Tool '${toolName}' requires a live principal turn — it can only be invoked directly by the principal, not by a system job, an agent, or a woken/scheduled task`),
        gate: 'live_principal_turn',
      };
    }

    // Cross-conversation pre-action backstop, part 2 (#2588). checkAndRecord is synchronous,
    // and NOTHING async may be inserted between it and handler.execute below: a recorded
    // action must be one whose handler actually starts. An await here would let a later
    // failure or return leave a phantom action that holds another turn. Deliberately
    // fail-open: this is a duplicate-avoidance aid, not an authorization gate, so a registry
    // error logs and lets the call run.
    // The recorded call's handle, settled once with the handler's outcome below.
    let backstopActionId: string | undefined;
    if (crossTurnBackstop) {
      let held: BackstopMatches | null = null;
      try {
        const { turnActivity, taskEventId, targets } = crossTurnBackstop;
        const decision = crossTurnBackstop.recordOnly
          ? turnActivity.recordOnly(taskEventId, toolName, targets)
          : turnActivity.checkAndRecord(taskEventId, toolName, targets);
        if (decision.held) held = decision.matches;
        else backstopActionId = decision.actionId;
      } catch (err) {
        skillLogger.error(
          { err, toolName, taskEventId: crossTurnBackstop.taskEventId },
          'cross-turn backstop: check failed — proceeding unchecked (fail-open)',
        );
      }
      // Held: nothing was recorded, so awaiting the contact names below is safe.
      if (held) return this.crossTurnHoldResult(held, toolName, crossTurnBackstop, skillLogger);
    }

    // Settle the recorded backstop action once (#2588): a failed call is dropped so it holds
    // no one, a timed-out or thrown one stays with an unknown outcome. Fail-open like the check.
    const settleBackstopAction = (outcome: 'succeeded' | 'failed' | 'unknown'): void => {
      const actionId = backstopActionId;
      if (actionId === undefined || !crossTurnBackstop) return;
      backstopActionId = undefined;
      try {
        crossTurnBackstop.turnActivity.settle(actionId, outcome);
      } catch (err) {
        skillLogger.error(
          { err, toolName, taskEventId: crossTurnBackstop.taskEventId, outcome },
          'cross-turn backstop: could not settle the recorded action',
        );
      }
    };

    skillLogger.info({ input: Object.keys(input) }, 'Invoking skill');

    // Losing the race does not stop the handler. The abort signal cancels its
    // in-flight requests, so a late read-modify-write cannot land after the agent
    // has moved on and undo a newer call (#2083).
    const abort = new AbortController();
    ctx.signal = abort.signal;
    ctx.deadline = Date.now() + manifest.timeout;

    // Track the timeout timer so we can clean it up after the race resolves.
    // Without cleanup, successful skill invocations leak timers that keep the
    // process alive during graceful shutdown.
    let timer: NodeJS.Timeout;
    const timeoutPromise = new Promise<ToolResult>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Tool '${toolName}' timed out after ${manifest.timeout}ms`);
        abort.abort(err);
        reject(err);
      }, manifest.timeout);
    });

    try {
      // Do NOT wrap handler.execute in withDbRetry: handlers may have already
      // sent external messages or mutated other systems before a later DB write
      // fails, and a full replay would duplicate side effects (#1381 review).
      // Transient DB faults are classified below as DATABASE_UNAVAILABLE so the
      // runtime can degrade without burning the consecutive-error budget.
      const result = await Promise.race([
        handler.execute(ctx),
        timeoutPromise,
      ]);
      settleBackstopAction(result.success ? 'succeeded' : 'failed');

      if (result.success) {
        await this.recordSampledAction(toolName, manifest.action_risk, input, options, gateProceeded, skillLogger, result.data);
      }

      // MCP export audit trail (#201) — reuse items resolved at gate time.
      if (result.success && resolvedMcpExportAudit && this.bus) {
        const { items, destination } = resolvedMcpExportAudit;
        this.bus.publish('execution', createExportDelivered({
          toolName,
          agentId: options?.agentId,
          taskEventId: options?.taskEventId,
          conversationId: options?.conversationId,
          destination: formatDestination(destination),
          items: items.map((i) => ({
            nodeId: i.nodeId,
            label: i.label,
            sensitivity: i.sensitivity,
          })),
          maxSensitivity: maxItemSensitivity(items),
          parentEventId: options?.parentEventId,
        })).catch((err) => {
          skillLogger.warn({ err, toolName }, 'export gate: failed to publish export.delivered event');
        });
      }

      // Sanitize successful output before returning.
      // Strips dangerous tags, redacts secrets, and truncates to the configured limit.
      // skip_secret_redaction lets a skill opt its output out of the generic secret-pattern
      // scrub (e.g. secret-capture, whose one-time link contains a high-entropy token that
      // would otherwise be falsely redacted). Tag-stripping and truncation still apply.
      const skipSecretRedaction = manifest.skip_secret_redaction === true;
      if (result.success && typeof result.data === 'string') {
        const sanitized = sanitizeOutput(result.data, { maxLength: this.skillOutputMaxLength, skipSecretRedaction });
        // Check the original length — post-sanitize length includes the suffix so >=
        // would fire a false positive when output is exactly skillOutputMaxLength chars.
        if (result.data.length > this.skillOutputMaxLength) {
          skillLogger.warn({ toolName, outputLength: result.data.length }, 'Skill output truncated to configured limit');
        }
        return { success: true, data: sanitized };
      } else if (result.success && result.data !== null && result.data !== undefined) {
        // Sanitize structurally: walk the object and apply tag-stripping + secret
        // redaction to each string leaf. JSON structure is never exposed to the HTML
        // stripper, so it cannot be corrupted. No stringify→parse round-trip needed.
        // Any unexpected throw is caught by the outer try/catch and returned as
        // { success: false } — correct behavior that stops agent retry loops.
        const sanitizedData = sanitizeObjectOutput(result.data, {
          maxLength: this.skillOutputMaxLength,
          skipSecretRedaction,
        });
        // Enforce an AGGREGATE size cap, not just per-leaf. sanitizeObjectOutput bounds
        // every string leaf to skillOutputMaxLength, but a result with many leaves or
        // array elements (e.g. scheduler-list over a large jobs table) can still serialize
        // far larger than the limit. Left unbounded, that payload becomes a single oversized
        // tool_result and overflows the next LLM call's context window — the provider rejects
        // it with a non-retryable 400 (VALIDATION_ERROR) and the agent falls back to the
        // generic "unable to process" message. String outputs are hard-capped above; object
        // outputs must be too. (#1487)
        const serialized = JSON.stringify(sanitizedData);
        if (serialized.length > this.skillOutputMaxLength) {
          skillLogger.warn(
            { toolName, outputLength: serialized.length, limit: this.skillOutputMaxLength },
            'Object tool output exceeded size limit — truncating to protect the LLM context window',
          );
          // Last-resort fallback: collapse to a bounded string form. Structure is lost,
          // but a truncated, clearly-marked payload is safe to feed back to the model —
          // an unbounded one is not. Tools that can legitimately return large results
          // should page or trim at the source (see scheduler-list) so this never fires.
          const truncated =
            serialized.slice(0, this.skillOutputMaxLength) + OBJECT_OUTPUT_TRUNCATED_MARKER;
          return { success: true, data: truncated };
        }
        return { success: true, data: sanitizedData };
      }

      // Handler returned { success: false, error } directly (did not throw).
      // Sanitize and wrap the error message — handler errors can contain
      // user-supplied values or external content that poses injection risk.
      // Preserve handler-set errorType (#1381 / #1854): stripping it here made
      // IDENTITY_MISMATCH (and AUTH_FAILURE from calendar-list-events) invisible
      // to the runtime, so hard-fail / structured audit never fired.
      if (!result.success && result.error) {
        return {
          success: false,
          error: this.wrapSkillError(result.error),
          ...(result.errorType !== undefined && { errorType: result.errorType }),
        };
      }

      return result;
    } catch (err) {
      // A thrown error never proves the side effect did not happen: a handler can throw after
      // it (a send, then a failed DB write). Only a RETURNED { success: false } is 'failed'.
      // A no-op when the handler already returned and a later step threw.
      settleBackstopAction('unknown');
      const message = err instanceof Error ? err.message : String(err);
      skillLogger.error({ err }, 'Skill invocation failed');
      // Classify DB outages so the runtime can track them separately from the
      // consecutive error budget (spec 05 / #1381).
      if (isDbUnavailableError(err)) {
        return {
          success: false,
          error: this.wrapSkillError(message),
          errorType: 'DATABASE_UNAVAILABLE',
        };
      }
      return { success: false, error: this.wrapSkillError(message) };
    } finally {
      // Clean up the timeout timer whether we succeeded, failed, or timed out
      clearTimeout(timer!);
    }
  }
}

/**
 * Wrap an EntityMemory instance with an observer that emits memory.store audit
 * events after each successful node creation (issue #200 / Phase 6).
 *
 * Uses prototype delegation: the returned object inherits all EntityMemory methods
 * from the original instance and only overrides storeFact and createEntity.
 *
 * Audit event emission is best-effort — a bus failure logs a warning but does not
 * fail the skill invocation. The skill's own result is always returned intact.
 */
function buildEntityMemoryObserver(
  entityMemory: EntityMemory,
  bus: EventBus,
  // All three audit fields are required by createMemoryStore. The call site guards
  // all three before invoking this function, so requiring them here eliminates
  // the unsafe `as string` casts that were needed when the type was optional.
  invokeOptions: { agentId: string; conversationId: string; parentEventId: string; taskEventId?: string },
  logger: Logger,
): EntityMemory {
  const { agentId, conversationId, parentEventId } = invokeOptions;

  // Object.create(instance) produces an object whose [[Prototype]] is the EntityMemory
  // instance, so all non-overridden methods are inherited and run with correct 'this'
  // binding (they find store, validator, etc. on the prototype).
  const observer = Object.create(entityMemory) as EntityMemory;

  observer.storeFact = async (options: StoreFactOptions): Promise<StoreFactResult> => {
    const result = await entityMemory.storeFact(options);
    if (result.stored && result.nodeId && result.sensitivity) {
      // sensitivityFallback means the stored node was unreadable after the update —
      // the audit event sensitivity is re-classified from incoming content and may
      // not match what is on the stored node. Log so operators can investigate.
      if (result.sensitivityFallback) {
        logger.warn(
          { nodeId: result.nodeId, fallbackSensitivity: result.sensitivity },
          'memory.store: sensitivity in audit event may be inaccurate — stored node was unreadable after update (race/transient error)',
        );
      }
      try {
        await bus.publish('agent', createMemoryStore({
          agentId,
          conversationId,
          nodeId: result.nodeId,
          nodeType: 'fact',
          label: options.label,
          source: options.source,
          sensitivity: result.sensitivity,
          parentEventId,
        }));
      } catch (err) {
        // Audit event failure must not fail the skill — log and continue.
        logger.warn({ err, nodeId: result.nodeId }, 'memory.store audit event failed to emit');
      }
    }
    return result;
  };

  observer.createEntity = async (options: CreateEntityOptions) => {
    const result = await entityMemory.createEntity(options);
    const { entity, created } = result;
    // Only emit for new nodes. On upsert (created === false), entity.temporal.source
    // is the original creation provenance — emitting it here would point the audit
    // log at the wrong task/channel. Callers can rely on the original creation event.
    if (!created) return result;
    try {
      await bus.publish('agent', createMemoryStore({
        agentId,
        conversationId,
        nodeId: entity.id,
        nodeType: entity.type,
        label: entity.label,
        source: options.source,
        sensitivity: entity.sensitivity,
        parentEventId,
      }));
    } catch (err) {
      logger.warn({ err, nodeId: entity.id }, 'memory.store audit event failed to emit');
    }
    return result;
  };

  return observer;
}
