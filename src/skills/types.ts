// types.ts — type definitions for the skill system.
//
// Skills are Curia's extension mechanism — how agents interact with the
// outside world. These types define the contract between skills and the
// execution layer. Skills implement ToolHandler; the execution layer
// provides ToolContext and expects ToolResult.

import type { Logger } from '../logger.js';

/**
 * The risk level of a skill's actions, expressed as the minimum autonomy score
 * required before the skill may run without explicit principal approval.
 *
 * Named labels map to score thresholds:
 *   none     →  0  — read-only, no side effects (always safe)
 *   low      → 60  — internal state writes (memory, contacts)
 *   medium   → 70  — outbound communications
 *   high     → 80  — calendar writes, commitments on behalf of principal
 *   critical → 90  — financial / destructive / irreversible
 *
 * A raw number (0–100) may be used for precision (e.g. 75 for a skill that
 * should unlock just above approval-required but below spot-check).
 * Numbers outside [0, 100] produce a validation error at skill load time.
 */
export type ActionRisk = 'none' | 'low' | 'medium' | 'high' | 'critical' | number;

/**
 * Skill manifest shape — loaded from tool.json files in each skill directory.
 * Declares what the skill does, what it needs, and its security classification.
 */
import type { SetupChecklist } from '../setup/checklist.js';

/** Whether the email channel is polling a mailbox (#2409); one of the Setup checklist's inputs. */
export type EmailChannelStatus = 'running' | 'restart_required' | 'not_configured';
/** Principal mailbox setup (#2475). `ready`: a live mailbox passed its canary. `pending`: no live
 *  mailbox passed. No restart state: calendar reads each mailbox's grant per call. */
export type PrincipalMailboxReadiness = 'ready' | 'pending';

export interface ToolManifest {
  name: string;
  description: string;
  version: string;
  /** "normal" = auto-approvable; "elevated" = requires human approval on first use */
  sensitivity: 'normal' | 'elevated';
  /** Action risk: the minimum autonomy score required to invoke this skill without
   *  explicit principal approval. Required on all new manifests — Phase 2 will enforce this
   *  at load time (ToolRegistry.register will reject manifests that omit it).
   *  See ActionRisk for the named label → score mapping. */
  action_risk: ActionRisk;
  /** JSON Schema-ish description of expected inputs */
  inputs: Record<string, string>;
  /** JSON Schema-ish description of outputs */
  outputs: Record<string, string>;
  /** Declared capabilities — validated at load time */
  permissions: string[];
  /** Env var names the skill needs access to via ctx.secret() */
  secrets: string[];
  /** Per-invocation timeout in ms. Default 30000. */
  timeout: number;
  /** Declares which privileged ToolContext services this skill needs.
   *  Only known capability names are accepted — the loader validates against
   *  a fixed allowlist at startup and rejects unknown names.
   *  The manifest is frozen after loading — capabilities cannot be mutated at runtime.
   *
   *  Valid capabilities: bus, agentRegistry, outboundGateway,
   *  schedulerService, entityMemory, calendarRouter, principalMailboxes, autonomyService,
   *  officeIdentityService, browserService, bullpenService, toolSearch,
   *  actionLogRepo, auditLogRepo, executionLayer, confidencePipeline, tempFileStore, infraLlm, outboundContext,
   *  taskRepo, workingDocs, secretCapture, cardUse, secretResolver, userSecretIndex, taskOutreach, disclosureDecisions,
   *  voiceSessions, setupChecklist, mailboxSignIn, curiaEmailAddresses, onboardingService, deepDiveService.
   *
   *  Services NOT listed here (contactService, entityContextAssembler, agentPersona)
   *  are universal — available to every skill without declaration. */
  capabilities?: string[];
  /** Capabilities the skill uses when the deployment has them and works without
   *  (#2024). Same names as `capabilities`; injected when the service is configured,
   *  skipped otherwise, and never a reason to refuse the call. A name may not appear
   *  in both lists. Frozen after loading like `capabilities`. */
  optional_capabilities?: string[];
  /** Declares that the execution layer should automatically assemble entity context
   *  before invoking this skill's handler. The assembled EntityContext[] is injected
   *  into ctx.entityContext so the handler doesn't need to call entity-context directly.
   *
   *  param:    the input key containing the list of contact/entity IDs to enrich.
   *  default:  what to use when that input is not provided:
   *              'caller' → ctx.caller.contactId
   *              'agent'  → the seeded agent contactId (ctx.agentContactId)
   */
  entity_enrichment?: {
    param: string;
    default: 'caller' | 'agent';
  };
  /** Optional list of agent names allowed to invoke this skill.
   *  Omitted or empty = unrestricted (any agent or system layer may invoke).
   *  'system' is a reserved name for system-layer invocations (checkpoint processor,
   *  scheduler) where no agentId is present.
   *  Validated at load time against known agent names — typos fail at startup. */
  allowed_callers?: string[];
  /** Optional declarative install block (spec: skill/agent registry, #541).
   *  PR2 (#939) defines `requires_secrets`: the vault keys that must be configured
   *  before this skill can be installed or enabled. This is the install/enable GATE,
   *  distinct from the top-level `secrets` field above (the runtime allowlist that
   *  ctx.secret() reads from) — they overlap often but answer different questions. */
  install?: {
    /** Vault secret keys that must exist before install/enable. Enforced by RegistryService. */
    requires_secrets?: string[];
    /** Vault secret keys the skill works without but improves with (#2445), mapped to a
     *  one-line note on what each adds. Never gates install/enable; the console offers them
     *  as optional and the vault write allowlist accepts them. */
    optional_secrets?: Record<string, string>;
  };
  /** Reserved uninstall block — PARSED BUT INERT. PR3 (config) will define its contents. */
  uninstall?: Record<string, unknown>;
  /** When true, this skill's output bypasses ONLY the broad generic-long-hex secret scrub in
   *  sanitize.ts (the structured credential patterns — API keys, JWT/Bearer, AWS — still apply).
   *  For skills whose output legitimately carries a high-entropy hex capability token that must
   *  reach the LLM to be relayed (e.g. the secret-capture one-time links). Tag-stripping and
   *  truncation still apply. Gated at registration to skills declaring the 'secretCapture'
   *  capability. Default false/undefined. */
  skip_secret_redaction?: boolean;
  /** When true, this skill's successful output is source text for identifier provenance
   *  (#2061, ADR-047): an email address or number in it may be stored as a verified contact
   *  identity when an agent enters it. Only for skills whose output is data they read (a web
   *  page, a document, a mail listing), never text a model wrote (`delegate`, `bullpen`).
   *  Default false/undefined. */
  provenance_source?: boolean;
}

/**
 * Minimal caller identity passed through the execution layer.
 * Used for elevated-skill gate checks and audit fields (e.g., grantedBy).
 * Intentionally lean — no KG facts, no authorization result.
 */
export interface CallerContext {
  /** 'primary-user' for CLI, actual contact ID otherwise */
  contactId: string;
  /** 'ceo', 'cfo', null, etc. */
  role: string | null;
  /** Originating channel: 'cli', 'email', 'signal', etc. */
  channel: string;
}

/**
 * The agent persona — display name, title, and optional email signature.
 * Sourced from the coordinator's persona config in agents/coordinator.yaml.
 * Universal (not capability-gated) so templates and outbound-facing skills
 * can reference the agent's identity without
 * hardcoding it.
 */
export interface AgentPersona {
  displayName: string;
  title: string;
  /** Full email signature block. If not set, skills should construct a
   *  default from displayName + title. */
  emailSignature?: string;
}

/** How the principal's approval reached an approval replay (#1358). */
export type ApprovalVia = 'coordinator' | 'reaction' | 'console';

/**
 * The sandboxed context passed to every skill invocation.
 * Skills cannot access the bus, database, or filesystem directly —
 * they receive inputs through ctx.input and return outputs via ToolResult.
 */
export interface ToolContext {
  /** The invoking skill's manifest name and version (from tool.json). Populated by the
   *  execution layer at context build time so handlers never need to hardcode their own
   *  version — it stays in sync with tool.json automatically. */
  toolName: string;
  toolVersion: string;
  /** Validated input matching the manifest's inputs declaration */
  input: Record<string, unknown>;
  /** Scoped secret access — only secrets declared in the manifest are accessible */
  secret(name: string): string;
  /** Scoped pino child logger */
  log: Logger;
  /** Bus access — available to skills declaring 'bus' in capabilities */
  bus?: import('../bus/bus.js').EventBus;
  /** Agent registry — available to skills declaring 'agentRegistry' in capabilities */
  agentRegistry?: import('../agents/agent-registry.js').AgentRegistry;
  /** Contact service — available to all skills for caller-scoped lookups
   *  (e.g., resolving a caller's registered calendars, looking up contacts).
   *  Populated whenever the ExecutionLayer has a contactService instance. */
  contactService?: import('../contacts/contact-service.js').ContactService;
  /**
   * The Setup checklist with each task's live status and setup_complete (#2358), the same
   * computation the console's Setup page reads. Injected for skills that declare optional
   * capability `setupChecklist`.
   */
  setupChecklist?: () => Promise<SetupChecklist>;
  /**
   * Mint-only mailbox sign-in links (#2361), for skills declaring `mailboxSignIn`. It yields a URL
   * and an expiry; there is no method that returns a grant or a token row.
   */
  mailboxSignIn?: import('../nylas/mailbox-signin-service.js').MailboxSignInMinter;
  /**
   * Curia's own mailbox addresses, read from the email accounts table at call time
   * (#2409) — unlike `selfEmails`, which is fixed at boot. Injected for skills that
   * declare optional capability `curiaEmailAddresses`.
   */
  curiaEmailAddresses?: () => Promise<string[]>;
  /** Contact confidence scoring pipeline — available to skills declaring 'confidencePipeline'
   *  in capabilities. Skills that modify trust-related data (trust level, identity pairings)
   *  should declare this capability and fire scoring signals through it. */
  confidencePipeline?: import('../contacts/confidence-pipeline.js').ConfidencePipeline;
  /** Outbound gateway — available to skills declaring 'outboundGateway' in capabilities.
   *  All external communication (email, future Signal/Telegram) goes through the gateway,
   *  which enforces contact blocked checks and content filtering. */
  outboundGateway?: import('./outbound-gateway.js').OutboundGateway;
  /** Principal mailbox registry and per-mailbox clients — available to skills declaring 'principalMailboxes'.
   *  Narrowed (F7): no member returns credentials, an API key or a grant id. The clients it hands
   *  out still hold them internally (the ceo-inbox client in # fields; the SDK client in its own
   *  config), so skills never receive credentials from the capability, but it is not a sandbox. */
  principalMailboxes?: import('../principal-mailboxes/service.js').SkillPrincipalMailboxes;
  /** The live mailboxes' ids, labels and triage starts only (#2475) — for skills declaring
   *  'mailboxDirectory' that name mailboxes but never read mail. */
  mailboxDirectory?: import('../principal-mailboxes/service.js').MailboxDirectory;
  /** Triage cadences, state, dedupe store and start-line setter (#2475, D4) — for skills declaring
   *  'triageServices'. No credentials, clients or grant ids. */
  triageServices?: import('../principal-mailboxes/triage-services.js').TriageServices;
  /** Scheduler service — available to skills declaring 'schedulerService' in capabilities */
  schedulerService?: import('../scheduler/scheduler-service.js').SchedulerService;
  /** Entity memory (knowledge graph) — available to skills declaring 'entityMemory' in capabilities.
   *  Provides semantic search, entity CRUD, and fact storage for skills that
   *  need to read or write long-term knowledge (templates, preferences, etc.). */
  entityMemory?: import('../memory/entity-memory.js').EntityMemory;
  /** Agent persona — display name, title, and email signature from the
   *  coordinator's persona config. Universal (not capability-gated)
   *  so templates can reference the agent's identity without hardcoding it. */
  agentPersona?: AgentPersona;
  /** Calendar router (#2475, D7) — available to skills declaring 'calendarRouter' in capabilities.
   *  Resolves each calendar to the principal mailbox it belongs to and hands back that mailbox's
   *  Nylas calendar client. Holds no credentials of its own (it reads the registry's narrowed
   *  view); the clients it returns hold their grant internally, as before. */
  calendarRouter?: import('../channels/calendar/calendar-router.js').CalendarRouter;
  /** Bullpen service — available to skills declaring 'bullpenService' in capabilities for inter-agent discussion threads */
  bullpenService?: import('../memory/bullpen.js').BullpenService;
  /** ID of the agent invoking this skill — injected by the execution layer */
  agentId?: string;
  /** ID of the originating agent.task event — for causal chain tracing in event payloads */
  taskEventId?: string;
  /** Conversation ID from the originating task event. Used by skills that need to
   *  thread this through to other system events (e.g. outbound delivery audit). */
  conversationId?: string;
  /** True when re-invoked after principal approval via approve-action (ADR-018, #201). */
  humanApproved?: boolean;
  /** Which approval path replayed this call (#1358). Set only alongside humanApproved. */
  approvalVia?: ApprovalVia;
  /** Channel ID from the originating task event (e.g. "http", "internal", "signal").
   *  Used with agentId and taskEventId to construct the memory write source key. */
  channelId?: string;
  /** Inbound sender id from the originating task (#1893). `delegate` writes it onto
   *  the dispatch claim; other skills do not receive it. */
  senderId?: string;
  /** Pre-constructed source key for entityMemory.storeFact() calls, matching the
   *  format that AgentRuntime.resetRateLimit() uses: `agent:{id}/task:{id}/channel:{id}`.
   *  Skills writing to entity memory should use this as the `source` parameter so the
   *  per-task rate limit counter is correctly scoped and reset after each task. */
  memoryWriteSource?: string;
  /** Caller identity — populated from the task event's sender context.
   *  Guaranteed to be defined for elevated skills (execution layer rejects without it).
   *  Available but optional for normal skills. */
  caller?: CallerContext;
  /** Entity context assembler — available to all skills (universal, not capability-gated).
   *  Used by the entity-context skill to assemble EntityContext payloads on demand.
   *  Also used by the execution layer for entity_enrichment pre-enrichment. */
  entityContextAssembler?: import('../entity-context/assembler.js').EntityContextAssembler;
  /** Pre-assembled entity context — populated automatically by the execution layer
   *  when the skill's manifest declares entity_enrichment. Skills that declare
   *  entity_enrichment receive this instead of calling entity-context themselves. */
  entityContext?: import('../entity-context/types.js').EntityContext[];
  /** The agent's own contactId — used by entity_enrichment when default is 'agent'.
   *  Seeded at bootstrap and injected by the execution layer. */
  agentContactId?: string;
  /** Autonomy service — available to skills declaring 'autonomyService' in capabilities.
   *  Manages the global autonomy score (get-autonomy, set-autonomy). */
  autonomyService?: import('../autonomy/autonomy-service.js').AutonomyService;
  /** Office identity service — available to skills declaring 'officeIdentityService' in capabilities.
   *  Manages the Curia instance identity including behavioral preferences. */
  officeIdentityService?: import('../identity/service.js').OfficeIdentityService;
  /** Onboarding service (#2360) — available to skills declaring 'onboardingService' in capabilities.
   *  Starts onboarding, opens playbook sessions and reads the playbook, principal name and state. */
  onboardingService?: import('../onboarding/onboarding-service.js').OnboardingService;
  /** Deep dive (#2362) — available to skills declaring 'deepDiveService' in capabilities.
   *  Starts a re-run of the mail and calendar history read. */
  deepDiveService?: Pick<import('../onboarding/deep-dive/service.js').DeepDiveService, 'startOnce'>;
  /** Browser service — available to skills declaring 'browserService' in capabilities.
   *  Provides a warm Playwright Chromium instance with session management.
   *  Skills use this to interact with JS-rendered pages and web forms. */
  browserService?: import('../browser/browser-service.js').BrowserService;
  /** Search tools and skills by keyword. Used by tool-registry (Phase 3a unified discovery). */
  toolSearch?: (query: string) => Array<{
    name: string;
    description: string;
    /** 'tool' (atom) or 'skill' (bundle). Omitted → treat as tool. */
    kind?: 'tool' | 'skill';
  }>;
  /** Skill (bundle) registry — available to tools declaring 'skillRegistry' in capabilities.
   *  Used by skill-activate for Tier-2 activation (#1495). */
  skillRegistry?: import('./skill-registry.js').SkillRegistry;
  /** Atom tool catalog — injected alongside skillRegistry for activation resolution.
   *  Not a separate capability; accompanies skillRegistry. */
  toolRegistry?: import('./registry.js').ToolRegistry;
  /**
   * When set, skill-activate may only load these skills (#2764). Set for agents with
   * `allow_discovery: false` (their listed pin set). Absent when discovery is on, so the
   * model can activate anything resolveSkillActivation accepts. Code pre-activation never
   * goes through this field.
   */
  activatableSkills?: ReadonlySet<string>;
  /** Arbitrary task-level metadata forwarded from the agent.task event payload.
   *  Skills that do not need it can ignore this field entirely. */
  taskMetadata?: Record<string, unknown>;
  /** Live-principal-turn signal (#1126) — true when the current turn originated from a fresh
   *  principal inbound (directly, or via a SYNCHRONOUS delegation that forwarded it). Distinct
   *  from taskMetadata so it is never persisted. `delegate` reads this (to forward it to a
   *  synchronously-delegated specialist), and send skills read it through
   *  isPrincipalDirectedSend() (#1870); other skills can ignore it.
   *  The elevated-skill gate is the main consumer, in the execution layer. */
  liveTurn?: boolean;
  /** Live-turn grant id (#2495) from agent.task.payload.liveTurnGrantId. `delegate` forwards it
   *  with `liveTurn`. By the time a skill sees it, the execution layer has already cleared
   *  `liveTurn` if the grant lapsed. */
  liveTurnGrantId?: string;
  /** IANA timezone name (e.g. "America/Toronto") for formatting user-facing timestamps.
   *  Populated from the global config timezone. Skills returning timestamps for display
   *  should use toLocalIso() with this value rather than returning raw UTC strings. */
  timezone?: string;
  /** Curia's own email address — used by email skills to filter self from CC lists. */
  selfEmail?: string;
  /** Every owned mailbox — used by email-reply to exclude Curia from reply-all CC. */
  selfEmails?: readonly string[];
  /** Action log repo — available to skills declaring 'actionLogRepo' in capabilities.
   *  Provides read/write access to the autonomy_action_log table for approval lifecycle
   *  management. Used by approve-action, deny-action, dismiss-action, list-pending-actions. */
  actionLogRepo?: import('../autonomy/action-log-repo.js').ActionLogRepo;
  /** Sends one pending approval on one chosen channel (#2159). Declared by deliver-approval. */
  approvalDelivery?: import('../autonomy/approval-delivery.js').ApprovalDelivery;
  /** Audit log repo — available to skills declaring 'auditLogRepo' in capabilities. */
  auditLogRepo?: import('../audit/audit-log-repo.js').AuditLogRepo;
  /** Diagnostics read repo — available to skills declaring 'diagnosticsRepo' in capabilities.
   *  Read-only access to the operational + agent-state tables (scheduled_jobs, held_messages,
   *  autonomy_action_log, outbound_context, working_memory) for the diagnostics agent (#1356). */
  diagnosticsRepo?: import('../diagnostics/diagnostics-repo.js').DiagnosticsRepo;
  /** Task repo — available to skills declaring 'taskRepo' in capabilities.
   *  Provides CRUD access to the tasks table and manages linked wake-up scheduled_jobs rows.
   *  Used by task-create, task-list, task-update, task-complete. */
  taskRepo?: import('../db/task-repo.js').TaskRepo;
  /** Working document repo — available to skills declaring 'workingDocs' in capabilities.
   *  OKF-serialized document workspace backed by Postgres (#1208). */
  workingDocs?: import('../db/working-docs-repo.js').WorkingDocsRepo;
  /** Voice session store, narrowed to the notes mark (#2347) — available to skills declaring
   *  'voiceSessions'. meeting-notes-start writes the mark itself so the audited tool result
   *  says whether the call is really marked. */
  voiceSessions?: Pick<import('../channels/voice/session-store.js').VoiceSessionStore, 'markNotesRequested'>;
  /** Execution layer — available to skills declaring 'executionLayer' in capabilities.
   *  Allows re-invocation of skills with humanApproved bypass. Only approve-action (#428)
   *  should declare this capability; it is sensitivity: "elevated" (principal-only). */
  executionLayer?: import('./execution.js').ExecutionLayer;
  /** Temp file store — available to skills declaring 'tempFileStore' in capabilities.
   *  Writes binary buffers to a secure tmpfs mount and returns file:// URLs for
   *  MCP tools that accept file paths. Used by email download skills to hand off
   *  attachment bytes to Google Drive uploads without corruption. */
  writeTempFile?(buffer: Buffer, filename: string): Promise<string>;
  /** Constrained LLM access — available to skills declaring 'infraLlm' in capabilities.
   *  Provides classify() and extract() operations routed through the ModelRouter
   *  with full telemetry (llm.call bus events). Does NOT expose raw chat().
   *  The narrow API surface is the security policy: any skill can declare this
   *  capability, but all it gets is classification and extraction, not arbitrary
   *  LLM access. See #637. */
  infraLlm?: import('./infra-llm.js').InfraLlm;
  /** Outbound context bridge — available to skills declaring 'outboundContext' in capabilities.
   *  Provides a narrow surface (register + release) for managing outbound context bridge entries.
   *  Pre-scoped with conversationId by the execution layer. */
  outboundContext?: import('../dispatch/outbound-context.js').OutboundContextCapability;
  /** Task outreach (#2312) — available to skills declaring 'taskOutreach'. Records who Curia
   *  contacted for a task so their reply can find it; writes only on a task-bound turn. */
  taskOutreach?: import('../dispatch/task-outreach-capability.js').TaskOutreachCapability;
  /** Disclosure decisions (#2312) — available to skills declaring 'disclosureDecisions'. Records
   *  the principal's yes or no when an approval carrying a personal-data ask is resolved. */
  disclosureDecisions?: Pick<import('../autonomy/disclosure-decisions.js').DisclosureDecisionRecorder, 'recordForApproval'>;
  /** Configurable fallback timeout for specialist delegations when the runtime injects no
   *  valid timeout_ms (the model cannot supply one since #1797; the runtime derives it from
   *  expected durations). Sourced from config.delegate.defaultTimeoutMs. Relevant to the
   *  delegate skill only. */
  defaultDelegateTimeoutMs?: number;
  /** Resumable / plan-adaptive ceiling defaults from tasks.resumableCeilings (#1266). */
  resumableCeilings?: import('../config.js').ResumableCeilingsConfig;
  /** Secret-capture minter — available to skills declaring 'secretCapture' in capabilities.
   *  Mints one-time tokenized links for agent-initiated secret capture (#971). Deliberately
   *  a MINT-ONLY surface: there is no method that returns a stored secret value, so the
   *  "LLM never sees secrets" guarantee is structural rather than prompt-enforced. */
  secretCapture?: import('../secrets/secret-capture-service.js').SecretCaptureMinter;
  /** Saved-card use (#1358) — available to skills declaring 'cardUse' that are on the
   *  execution-layer allowlist. Files and confirms the principal's per-checkout approval;
   *  no method returns card material. */
  cardUse?: import('../secrets/card-use-service.js').CardUseCapability;
  /** Resolve a `user.*` secret by reference at runtime — available only to skills declaring
   *  'secretResolver' in capabilities AND on the execution-layer allowlist (#973). Unlike
   *  ctx.secret() (which is restricted to manifest-declared static names), this resolves
   *  DYNAMIC `user.<slug>` names chosen per activity. Guardrails: only `user.*` references
   *  resolve (system/channel keys are rejected); each call emits secret.accessed (name only,
   *  byReference: true). The returned value is for runtime use only — handlers MUST NOT place
   *  it in ToolResult.data, error strings, or logs. */
  resolveSecretRef?: (ref: string, opts?: { siteUrl?: string }) => Promise<string>;
  // Saved cards (#1358): a card is addressed one field at a time ("user.visa#number"); a bare
  // card ref is refused. Card fields also need `opts.siteUrl` (the page being filled) and a
  // card-use grant for that site's domain; each number/CVV fill consumes the grant.
  /** List `user.*` vault key names (never values, never other namespaces) — available only
   *  to skills declaring 'userSecretIndex' in capabilities AND on the execution-layer
   *  allowlist (#1497). Backed by SecretsService.listUserNames(), not list(). */
  listUserSecretNames?: () => Promise<string[]>;
  /** Non-secret sign-in details (login URL, username) per `user.*` key (#2201). Granted with
   *  listUserSecretNames under the same 'userSecretIndex' capability and allowlist. */
  listUserSecretDetails?: () => Promise<Map<string, import('../secrets/user-secret-details.js').UserSecretDetails>>;
  /** Operator-facing origin of the console (e.g. "https://curia.example.com"), used by the
   *  capture skills to build the magic-link URL. Undefined in local dev — fall back to
   *  http://localhost:{httpPort}. Sourced from config.appOrigin. */
  appOrigin?: string;
  /** Local HTTP port the SPA is served on, used as the dev fallback origin when appOrigin
   *  is unset. Sourced from config.httpPort. */
  httpPort?: number;
  /** Per-task-turn guard against blind identical re-delegation (#1171). Populated by the
   *  agent runtime and read by the delegate skill. */
  delegationGuard?: import('../agents/delegation-guard.js').DelegationGuard;
  /** Read-only check for an unresolved timed-out delegation in this conversation (#1858).
   *  Set by the execution layer on `delegate` only, from the process pool. Absent when no
   *  pool is wired (unit tests, smoke) — the handler then cannot see open handles. */
  openDelegationLookup?: import('../db/queries/pending-delegations.js').OpenDelegationLookup;
  /** date-resolve outputs from earlier in this agent turn (#1612). Populated by the runtime
   *  / voice bridge and read by the delegate skill for brief validation. */
  turnDateResolveResults?: readonly import('../agents/delegate-brief-date-validation.js').TurnDateResolveResult[];
  /** Shared sensitivity classifier — available to skills declaring 'sensitivityClassifier'.
   *  Classifies free text against config sensitivity_rules. */
  sensitivityClassifier?: import('../memory/sensitivity.js').SensitivityClassifier;
  /** Delegated sign-in verification (#2017) — available to skills declaring 'verification'.
   *  Use `verification.listActive()` / `verification.close()`, not the raw service's, so the
   *  code tracker's TTL stays in step with the table. */
  verification?: import('../verification/index.js').VerificationRuntime;
  /** Where an identifier an agent enters may have come from (#2061, ADR-047): the messages
   *  people sent in this task's conversation and the results of source tools read in it.
   *  Set by the agent runtime and the voice bridge; absent on calls outside a task (approval
   *  replays). Read
   *  through `identifierHasSource()` in `src/skills/_shared/identifier-source.ts`. */
  identifierSources?: import('../contacts/identifier-provenance.js').IdentifierSources;
  /**
   * Aborts when a same-contact follow-up is queued on this turn (#2018). Distinct
   * from `signal`, which is this call's own timeout. Set on `delegate` only when
   * turn injection and late delivery are both enabled. An abort ends the wait
   * and leaves the specialist running.
   */
  inputSignal?: AbortSignal;
  /** Aborted when this call hits its manifest timeout. The execution layer stops
   *  waiting at that point, but the handler keeps running: pass this to network
   *  requests so they are cancelled too (#2083). Set on every invocation. */
  signal?: AbortSignal;
  /** Epoch milliseconds at which this call times out. With `signal`, satisfies
   *  CallBudget (src/util/call-budget.ts). Set on every invocation. */
  deadline?: number;
  /** Resolve a recipient reference (a contact UUID or `principal`, optional `#label`) to
   *  the address on that contact's verified, active identity for `channel` (#2053,
   *  ADR-047). The same resolver as OutboundGateway.resolveRecipientReference, without
   *  the outboundGateway capability: for skills that address a draft rather than send.
   *  Set whenever the ExecutionLayer has a contactService. Fails closed. */
  resolveRecipientReference?: (
    channel: string,
    value: string,
    fields: import('./_shared/recipient-reference.js').RecipientReferenceFields,
  ) => Promise<import('./_shared/recipient-reference.js').RecipientResolution>;
}

/**
 * Discriminated union for skill results.
 * Skills NEVER throw — they return success or failure as a value.
 * This makes error handling explicit and prevents unhandled exceptions
 * from propagating through the execution layer.
 *
 * `errorType` is optional and additive (#1381): when the execution layer
 * classifies a thrown failure (e.g. DATABASE_UNAVAILABLE), it attaches the
 * type so the runtime can track DB outages separately from the consecutive
 * error budget. Handlers may omit it — absence means a generic SKILL_ERROR.
 */
export type ToolResult =
  | {
      success: true;
      data: unknown;
      /**
       * Set by the execution layer when `data` is a head-plus-pointer preview of a large
       * result (#2877): the full sanitized result, for the runtime's own consumers
       * (provenance, skill activation, audit attribution). Never sent to the model.
       * Handlers do not set it.
       */
      runtimeData?: unknown;
    }
  | {
      success: false;
      error: string;
      /** Structured classification when known (e.g. DATABASE_UNAVAILABLE). */
      errorType?: import('../errors/types.js').ErrorType;
      /**
       * Set by the execution layer when one of its access gates refused the call before
       * the handler ran (#2494). The tool exists and works; this caller or turn may not
       * use it. Handlers do not set it.
       */
      gate?: ToolGate;
    };

/**
 * An execution-layer gate that refused a call (#2494). `live_principal_turn`: an elevated
 * tool outside a live principal turn. `allowed_callers`: an agent the manifest does not list.
 * `autonomy`: Gate A or B refused the call on the autonomy score (restricted mode or below the
 * skill's action_risk threshold).
 */
export type ToolGate = 'live_principal_turn' | 'allowed_callers' | 'autonomy';

/**
 * Interface that all skill handlers implement.
 * The execute method receives a sandboxed ToolContext and returns a ToolResult.
 */
export interface ToolHandler {
  execute(ctx: ToolContext): Promise<ToolResult>;
}

/**
 * Internal registry entry — combines manifest metadata with the loaded handler.
 * The registry stores these; the execution layer looks them up by name.
 */
export interface RegisteredTool {
  manifest: ToolManifest;
  handler: ToolHandler;
  /**
   * Raw MCP input schema from the MCP server's tools/list response.
   * Present only for MCP-sourced tools. When set, toToolDefinitions() uses this
   * directly instead of parsing manifest.inputs via the shorthand notation —
   * preserving the full JSON Schema fidelity from the MCP server's documentation.
   */
  mcpInputSchema?: ToolDefinition['input_schema'];
  /**
   * The MCP server's behaviour hints for this tool, when it sent any. Display
   * only: the activity feed reads them to tell a read from a write (ADR-059).
   * Autonomy never does, since a server can claim anything about its own tools.
   */
  mcpAnnotations?: McpToolAnnotations;
}

/** The MCP `annotations` hints the activity feed reads (MCP spec, tools/list). */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

/**
 * Tool definition format expected by LLM providers (Anthropic, OpenAI).
 * Generated from ToolManifest data so agents never need to know the
 * internal manifest format.
 *
 * Defined here (not in provider.ts) because it's the canonical shared type
 * between the skill registry and the LLM provider layer.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  // input_schema is a JSON Schema object. Properties are typed as Record<string, unknown>
  // to accommodate both the simple shorthand used by local skills and the full JSON Schema
  // objects returned by MCP servers (which may include allOf, oneOf, pattern, enum, etc.).
  // required is optional because MCP tools may omit it for parameter-less tools.
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}
