import { randomUUID } from 'node:crypto';
import type { ErrorType } from '../errors/types.js';
import type { ContactTier, DedupConfidence, SystemRole, TierElevationReason, TrustLevel } from '../contacts/types.js';
import type { Sensitivity, NodeType } from '../memory/types.js';
import type { ActionRisk, ApprovalVia } from '../skills/types.js';
import type { CardBrand } from '../secrets/structured-secret-schema.js';
import type { CaptureOrigin } from '../secrets/secret-capture-service.js';
import type { ReasoningEffort } from '../agents/llm/sampling-options.js';
import type { ReasoningWatchdogRecord } from '../agents/llm/reasoning-watchdog.js';
import type { MailboxSignInOutcome } from '../nylas/signin-outcome.js';

// -- Base event shape --
// Every event on the bus shares these fields; parentEventId forms the causal chain.

interface BaseEvent {
  id: string;
  timestamp: Date;
  parentEventId?: string;
}

// -- Layer type --
// Describes which architectural layer produced the event.

export type Layer = 'channel' | 'dispatch' | 'agent' | 'execution' | 'system';

// -- Event payloads --

interface InboundMessagePayload {
  conversationId: string;
  channelId: string;
  /** Which named account received this message (e.g. "curia", "joseph").
   *  Set by the channel adapter; used by the dispatcher to route replies back
   *  to the same account. Absent for channels without multi-account support
   *  (Signal, CLI). */
  accountId?: string;
  senderId: string;
  content: string;
  metadata?: Record<string, unknown>;
}

/**
 * Channel-agnostic reaction signal (emoji on a prior outbound/inbound message).
 * Adapters normalize platform reaction events into this shape; emoji→intent
 * mapping (e.g. 👍 → approve) lives in dispatch/approval — never in adapters.
 */
interface InboundReactionPayload {
  conversationId: string;
  channelId: string;
  /** Platform sender id (Slack U…, Signal ACI, …). Resolve via contacts/tier. */
  senderId: string;
  /** Emoji shortcode or unicode without surrounding colons (e.g. "thumbsup"). */
  emoji: string;
  /** Provider message id of the reacted-to message (Slack ts, …). */
  targetMessageId: string;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskPayload {
  agentId: string;
  conversationId: string;
  channelId: string;
  /** Propagated from the originating inbound.message — identifies which email account
   *  to reply from. Absent for Signal, CLI, and other single-account channels. */
  accountId?: string;
  senderId: string;
  content: string;
  metadata?: Record<string, unknown>;
  /** Live-principal-turn signal (#1126). A DISTINCT top-level field — deliberately NOT part of
   *  `metadata` — so it can never be swept into a persisted row by a skill that forwards the
   *  metadata bag (jobs/tasks/bullpen copy `originator` by name; they don't see this field).
   *  Stamped `true` ONLY by the dispatcher on a fresh principal inbound, and forwarded by the
   *  `delegate` skill across a SYNCHRONOUS delegation (so a specialist acting inside the principal's
   *  live turn inherits it). Structurally absent from every wake, scheduler fire, and persisted
   *  task — those construct their own agent.task without it. The elevated-skill gate requires it. */
  liveTurn?: boolean;
  /** Live-turn grant (#2495). Set by `async-offramp` on work the principal directed on a voice
   *  call, and forwarded by `delegate` alongside `liveTurn`. While the grant is active
   *  (src/autonomy/live-turn-grants.ts) `liveTurn` counts; once it lapses (the call's wait
   *  returned, the call ended, or it never was live) it does not, and an elevated tool asks
   *  the principal to confirm instead of failing. A distinct top-level field for the same
   *  reason as `liveTurn`: a skill forwarding the metadata bag must not carry it. */
  liveTurnGrantId?: string;
  /** Synthetic-turn signal (#1892). Like `liveTurn`, a DISTINCT top-level field rather than a
   *  `metadata` key, so a skill forwarding the metadata bag cannot set it by accident. Stamped
   *  `true` when an internal producer re-enters an agent with a brief Curia wrote to itself,
   *  rather than a person's message. The runtime forwards it to `working_memory.synthetic`,
   *  where contact recall reads it to tell Curia's own row apart from an unattributed human
   *  message. Absent means "a person said this", which is the fail-closed reading — a
   *  mislabelled human turn would drop its conversation from the shared-conversation check
   *  and leak that person's words into another contact's recall. */
  syntheticTurn?: boolean;
  /** When this turn's caller will stop waiting, epoch ms (#2371). Like `liveTurn`, a DISTINCT
   *  top-level field rather than a `metadata` key, so a skill forwarding the metadata bag
   *  cannot copy a stale deadline into another task. Set by the `delegate` skill (dispatch time
   *  plus the resolved wait) and by the scheduler (fire time plus the slot timeout). The runtime
   *  hands it to the LLM call as `options.deadlineAt`, where the reasoning watchdog positions
   *  its time trigger against it. It never cancels the turn; turns stay non-cancellable.
   *  Absent means no deadline is known. */
  turnDeadlineAt?: number;
  /** Resolved sender context from the contact resolver. Undefined if contacts not configured. */
  senderContext?: import('../contacts/types.js').InboundSenderContext;
  /** Original task intent for persistent scheduler tasks. Undefined for one-shot and direct tasks.
   *  Injected into effectiveSystemPrompt by the runtime to prevent multi-burst drift. */
  intentAnchor?: string;
  /** Computed message trust score (0.0–1.0). Present when trust scoring is configured.
   *  Combines channel trust, contact confidence, and content risk signal.
   *  Not present on tasks created without a contact resolver (e.g. bullpen tasks). */
  messageTrustScore?: number;
  /** Expected duration hint from the scheduler, in seconds. Set when the originating
   *  scheduled_job has an explicit expected_duration_seconds value. The runtime uses this
   *  to automatically widen the delegate skill timeout for long-running scheduled tasks.
   *  Absent for interactive tasks (direct messages, bullpen, etc.). */
  expectedDurationSeconds?: number;
  /**
   * When set, this turn may call only these tools (#1951). A distinct top-level
   * field, like `syntheticTurn`, so a skill that forwards the metadata bag
   * cannot set or drop it. The scheduler's task-wake disposition follow-up
   * sets it to the task tools so that turn cannot repeat the wake's sends.
   * An empty list means no tools at all (#2615): the dispatcher's content-block
   * rewrite turn edits its blocked draft and must not act again.
   * Absent means the agent's normal tool set.
   */
  toolAllowlist?: string[];
  /**
   * Trigger guidance for this turn (#1959): which blocks of
   * src/agents/prompts/turn-guidance.ts apply, set by the dispatcher from what it already
   * knows about the inbound (principal or not, outbound context injected, email, CC'd).
   * The runtime renders them at the head of the user message for this turn only. They are
   * never part of `content`, so working memory and every other reader of the content stay
   * free of them. Absent means none.
   */
  turnGuidance?: import('../agents/prompts/turn-guidance.js').TurnGuidanceKey[];
  /**
   * The Setup page step the operator has open (#2358), on a setup guide turn only. Like
   * `turnGuidance`, the runtime renders it into this turn's user message and never into
   * `content`. Re-validated there: the payload crossed the bus. Absent means none.
   */
  setupStep?: string;
  /**
   * What is waiting on the principal (prompt trim PR 7): set by the dispatcher on a live
   * principal turn when anything is. The runtime renders it as the backlog line at the end
   * of the turn guidance (src/agents/prompts/backlog-line.ts); like `turnGuidance`, it is
   * never part of `content`. Absent means nothing is waiting, or the count failed.
   */
  principalBacklog?: import('../agents/prompts/backlog-line.js').PrincipalBacklogCounts;
  /**
   * The approvals the principal has been shown and not answered (#2333): set by the
   * dispatcher on a live principal turn when there are any, newest first, the one replied
   * to on its email thread marked. The runtime renders them with the turn guidance
   * (src/agents/prompts/awaiting-answers.ts); never part of `content`.
   */
  awaitingAnswers?: import('../agents/prompts/awaiting-answers.js').AwaitingAnswer[];
  /**
   * The open Curia-owned tasks created in this conversation (#2742): set by the dispatcher on
   * a live principal turn when there are any. The runtime renders them with the turn guidance
   * (src/agents/prompts/conversation-tasks.ts); never part of `content`.
   */
  conversationTasks?: import('../agents/prompts/conversation-tasks.js').ConversationTask[];
  /**
   * What a blocked reply's drafting turn already did (#2615): set by the dispatcher on its
   * content-block rewrite, from that turn's tool results. The runtime renders it into the
   * turn's prompt (src/agents/prompts/prior-turn-actions.ts); never part of `content`, so the
   * tool output is not stored in working memory and replayed into later turns.
   */
  priorTurnActions?: import('../agents/prompts/prior-turn-actions.js').PriorTurnActions;
}

/** Coarse failure reason propagated on agent.response when isError is true.
 *  Lets delegation consumers (e.g. the delegate skill) report the real cause
 *  instead of confabulating an external timeout or generic error. */
export type AgentResponseFailureReason =
  | 'maxTurns'
  | 'maxConsecutiveErrors'
  | 'tool_error'
  | 'api_error'
  | 'blocked'
  | 'timeout';

interface AgentResponsePayload {
  agentId: string;
  conversationId: string;
  content: string;
  // Set to true when the agent encountered an unrecoverable error and the content
  // is a generic fallback message rather than a real response. Consumers (e.g. the
  // delegate skill) should treat this as a failure rather than a usable result.
  isError?: boolean;
  /** Structured error type from the originating AgentError. Present when isError is true
   *  and the runtime had a classified failure (budget exhaustion, LLM error, etc.). */
  errorType?: ErrorType;
  /** Coarse failure reason for planner consumption. Present when isError is true and
   *  the runtime could determine the cause (see AgentResponseFailureReason). */
  reason?: AgentResponseFailureReason;
  /** Whether retrying the same delegation may succeed. Mirrors AgentError.retryable. */
  retryable?: boolean;
  // Names of skills invoked during the task (in call order, may contain duplicates).
  // Populated by the agent runtime's tool-use loop. Present on end-of-loop responses
  // (including `isError: true` fallbacks); absent on early-bail `sendErrorResponse`
  // paths where the runtime never entered / finished the loop.
  skillsCalled?: string[];
  /**
   * Skills whose successful call sent a message or calendar notification to someone, in
   * call order (see `isMessageSend` in src/agents/message-sends.ts). Set on responses that
   * end the tool-use loop without an error; absent on paused and `isError` responses.
   * `[]` means the task sent nothing. The delegate skill reports it to the caller so
   * composed text is not mistaken for a send (#2055).
   */
  sends?: string[];
  /**
   * Distinct skills the live-principal-turn gate refused during the task, in call order
   * (`gate` on the tool result, #2494), capped. Set beside `sends`, only when there was one.
   * The delegate skill uses it to report a decline's cause from code: a permission refusal
   * the principal can lift, not a missing capability.
   */
  gateRefusals?: string[];
  /**
   * Contact ids the task's own contact tools returned (`contactIdsInToolResult`, #2881), in
   * first-seen order, capped. Set beside `sends`, only when there was one. The delegate skill
   * passes them to the delegating agent as `lookedUpContactIds`, so its recipient block can
   * show them before it writes. Read from tool results, never from the reply text.
   */
  lookedUpContactIds?: string[];
  /**
   * The channel of the agent.task this answers. Set on responses that carry reply text:
   * the end of the tool-use loop and the delegation-failure reply, not the structured
   * clarification pause. The dispatcher reads it to tell a scheduler turn, whose reply
   * text has no route to anyone, from other unrouted responses such as bullpen and
   * delegation (#2091).
   */
  channelId?: string;
  /**
   * Skills that returned `{ success: false }` during the tool-use loop.
   * Populated alongside `skillsCalled` so the scheduler can persist visibility
   * into `last_run_context` without flipping job health (#1830). Absent when
   * no tool failed. Same presence rule as `skillsCalled`: set on end-of-loop
   * responses (including `isError: true`), absent on early-bail error responses.
   * Capped to distinct skill names (first failure wins); further failures are
   * counted in `failedSkillsOmitted`.
   */
  failedSkills?: Array<{ name: string; error: string }>;
  /** Count of tool failures not represented in `failedSkills` (cap overflow / duplicates). */
  failedSkillsOmitted?: number;
  /**
   * Skills the model activated during this turn (`by: model`, #2764). The scheduler
   * appends them to `last_run_context.activatedSkillsRuns` so later fires can
   * pre-activate what recent runs used (`by: job-learned`). Absent when none.
   */
  activatedSkills?: string[];
  /**
   * The task's action record (#2914): one code-built line per side-effecting tool call,
   * capped, the same lines stored on its working-memory turn. Set on any response of a task
   * that made such calls, error and pause responses included, and only when there was one.
   * The delegate skill hands them to the coordinator so its own record of the delegation says
   * what the specialist did.
   */
  actions?: string[];
  /**
   * Set by the agent runtime when it detects a no-reply sentinel (or a near-miss)
   * in the model output. Dispatch honours this the same way it honours the
   * in-band `NO_REPLY` token. Other `agent.response` subscribers (scheduler,
   * resumable-continuation) must not parse `content` for the token — read this
   * flag, and treat blank `content` as "nothing to summarise". See #1732.
   */
  suppressDelivery?: boolean;
  /**
   * A note for the principal, cut out of a response that goes to someone else
   * (<note_for_principal>, #1990, prompt trim PR 5). `content` never contains it. The
   * dispatcher delivers it to the principal, whatever happens to the relay itself.
   * Absent when the response carries no note.
   */
  principalNote?: string;
}

interface OutboundMessagePayload {
  conversationId: string;
  channelId: string;
  /** Which named account should send this reply. Propagated from the inbound routing
   *  table so the email adapter uses the same account that received the original message.
   *  Absent for Signal, CLI, and other single-account channels. */
  accountId?: string;
  content: string;
  /**
   * The external recipient this message is addressed to (e.g. email address or phone
   * number). Set by the dispatcher from the inbound routing table (senderId of the
   * original inbound message). Used by the dispatcher to detect thread-originated trust:
   * if a reply arrives from a provisional/unknown sender, we check for a prior outbound
   * to that same address in this conversation before deciding whether to hold the message.
   *
   * Absent for non-reply outbound paths where no inbound routing entry exists.
   */
  recipientId?: string;
  /** The agent.task event ID that originated this outbound message.
   *  Stamped by the dispatcher for traceability and action_log context. */
  taskEventId?: string;
  /**
   * When true, the email adapter saves the content as a draft instead of sending.
   * Set by the dispatcher after content-filter retries are exhausted (#1355).
   */
  contentBlockSalvage?: boolean;
  /**
   * True when the principal approved this exact text (#2159). Set only by the
   * dispatcher-relay skill, which approve-action re-invokes. Adapters send it as
   * humanApproved, so band review does not hold an approved reply a second time.
   */
  principalApproved?: boolean;
  /**
   * The principal note the dispatcher cut from this reply and queued for the principal
   * (#2312). The adapter hands it to the gateway so the send review counts it as evidence
   * that Curia told the principal; it is never part of the outbound text.
   */
  reportedToPrincipal?: string;
  /**
   * True when the turn this replies to was started by a message that matched the principal on
   * a channel that did not prove it (a forged email From, an SMS; GHSA-p49r-jqh2-v668). Set
   * only by the dispatcher from the task's stamped originator. Adapters hand it to the gateway,
   * which marks any approval the reply's hold raises as unverified.
   */
  requesterUnverified?: boolean;
}

// OutboundDeliveredPayload — emitted by OutboundGateway after a successful
// wire-level dispatch (Nylas send, signal-cli send, or Nylas drafts.send).
// This is the canonical "content left the system to a human recipient"
// audit signal. Every successful outbound delivery emits exactly one row,
// regardless of whether the caller was the dispatcher (via a channel adapter)
// or a skill calling gateway.send() directly. See issue #729.
interface OutboundDeliveredPayload {
  /** Channel that carried the message — matches OutboundSendRequest.channel. */
  channel: 'signal' | 'email' | 'slack' | 'sms' | 'web';
  /** External recipient identifier: E.164 (signal 1:1), base64 group ID
   *  (signal group), email address, Slack conversation id (D…/C…), or
   *  `principal` for the phone app. */
  recipientId: string;
  /** Resolved during the gateway's blocked-contact check (Step 1). Absent
   *  when no contact record existed for the recipient at send time —
   *  promoteOrCreateRecipientContact() runs after dispatch, so v1 does not
   *  resolve twice. */
  recipientContactId?: string;
  /** Message body that went on the wire, or its redacted copy when personal data
   *  the review authorized went out raw: this event never carries the values
   *  (#2312). Applies to send() and sendEmailDraft() alike. */
  content: string;
  /** Conversation ID when available (dispatcher-routed and skill-invoked
   *  sends initiated from a coordinator task both have one). */
  conversationId?: string;
  /** Originating agent.task event ID, when available. */
  taskEventId?: string;
  /** Provider message ID — Nylas message ID for email, Slack `ts`, or
   *  signal-cli send timestamp (stringified) for Signal. */
  messageId?: string;
  /** Email only: the provider thread the message went out on (#2333), which a reply joins. */
  threadId?: string;
  /** Bulk-export audit fields (#201) — populated when attachments leave the system. */
  exportAudit?: {
    destination: string;
    items: Array<{ nodeId?: string; label: string; sensitivity: string }>;
    toolName?: string;
    agentId?: string;
  };
  /** Personal details that went out as written (authorized by the band review, or a draft
   *  the principal directed), by label and field, never the values (#2312). `content` is the
   *  redacted body and cannot show a quote's, so this does. */
  disclosed?: Array<{ label: string; field: 'body' | 'subject' | 'quote' }>;
}

// OutboundFailedPayload — the gateway dispatched a send and the channel's provider refused it,
// or the send could not be queued (#2575): a failure after the policy checks passed. Refusals
// before dispatch are not this event; a transient failure that was queued for retry is not a
// failure. The mirror of outbound.delivered.
interface OutboundFailedPayload {
  channel: 'signal' | 'email' | 'slack' | 'sms';
  /** Same identifier outbound.delivered would have carried. */
  recipientId: string;
  conversationId?: string;
  taskEventId?: string;
  /** The provider's or client's reason, with personal data scrubbed. Never the message body. */
  reason: string;
}

// ExportDeliveredPayload — emitted by ExecutionLayer after a successful MCP
// bulk-record export (Drive/Sheets). Mirrors outbound.delivered for non-channel sinks.
interface ExportDeliveredPayload {
  toolName: string;
  agentId?: string;
  taskEventId?: string;
  conversationId?: string;
  destination: string;
  items: Array<{ nodeId?: string; label: string; sensitivity: string }>;
  maxSensitivity: string;
}

// OutboundPiiRedactedPayload — emitted by the dispatch layer (via PiiRedactor)
// when PII is redacted from an outbound message before delivery. The message is
// still sent (with redacted content); this event provides an audit trail.
// No subscriber initially — available for future audit UI and alerting rules.
interface OutboundPiiRedactedPayload {
  channelId: string;
  recipientId: string;
  conversationId: string;
  redactions: Array<{
    patternLabel: string;     // e.g. "credit_card"
    replacedWith: string;     // e.g. "[REDACTED: CREDIT_CARD]"
  }>;
}

// OutboundBlockedPayload — emitted by the dispatch layer's content filter when an outbound
// message is blocked before delivery. `findings` lists each rule that triggered and why,
// providing an audit trail for security review and incident response.
interface OutboundBlockedPayload {
  blockId: string;
  conversationId: string;
  channelId: string;
  content: string;         // the blocked content (stored for forensics)
  recipientId: string;     // the intended external recipient that was protected
  reason: string;          // human-readable summary of why the message was blocked
  findings: Array<{ rule: string; detail: string }>;
}

// OutboundSuppressedDuplicatePayload — emitted by the dispatch layer when an agent.response
// would have produced an outbound.message, but a human-facing reply skill (email-reply or
// email-send) already fired successfully during the same task. The agent.response payload
// is preserved in audit_log; only the wire-level send is suppressed. See #847.
interface OutboundSuppressedDuplicatePayload {
  routingTaskId: string;   // agent.task event ID whose routing entry triggered the suppression
  agentId: string;
  conversationId: string;
  reason: 'human_reply_already_sent';
}

// OutboundNoReplyPayload — emitted by the dispatch layer when an agent.response would have
// produced an outbound.message, but the agent explicitly declined to reply (entire content
// is the NO_REPLY sentinel). Distinct from outbound.suppressed_duplicate: nothing was sent
// on this turn, whereas the reply-lock fires after a human-facing skill already succeeded.
// See #1732.
interface OutboundNoReplyPayload {
  /** agent.task event ID whose routing entry was skipped (no outbound.message). */
  routingTaskId: string;
  /** Agent that produced the response whose delivery was suppressed. */
  agentId: string;
  conversationId: string;
  channelId: string;
  /**
   * `agent_declined` = exact `NO_REPLY` on a normal turn.
   * `content_block_abandoned` = exact `NO_REPLY` on the rewrite path.
   * `empty_response` = whitespace-only content (a blank email is not a reply).
   * `ambiguous_decline` = near-miss sentinel (fenced token plus prose, or the
   * token appearing as a standalone word) — send suppressed, draft salvaged.
   * `auto_generated` = inbound was message-derived auto-generated mail and the
   * agent produced relay text instead of declining; the dispatcher suppressed
   * delivery and recorded the narrated body on `abandonedContent` so audit can
   * distinguish preamble compliance (`agent_declined`) from backstop catches
   * (#1734). Agent always ran — `routingTaskId` / `agentId` are real.
   * `scheduler_undelivered` = a scheduler-channel turn ended with reply text instead
   * of declining. Nothing routes a scheduler turn's reply anywhere, so the text
   * reached no one, whatever else the turn sent; it is kept on `abandonedContent` (#2091).
   */
  reason: 'agent_declined' | 'content_block_abandoned' | 'empty_response' | 'ambiguous_decline' | 'auto_generated' | 'scheduler_undelivered';
  /** Raw text preserved for recoverability (blocked draft, near-miss body,
   *  narrated auto-gen reply caught by the relay backstop, or an undelivered
   *  scheduler-turn reply). */
  abandonedContent?: string;
}

// Who a system notification is for (#2710, ADR-068). Exactly one audience per notification
// type, fixed in NOTIFICATION_AUDIENCES (src/notifications/audience.ts): callers state what
// happened, never who to tell.
//
// `operator` is the person who set Curia up, when that was not the principal — an EA, an IT
// person, a technical friend. They are told, never talked with: no replies are acted on, and
// they hold no contact, tier, role or approval rights. An install with no operator set routes
// operator notices to the principal, so a "Myself" install behaves as it always has.
// `principal` is the person Curia works for.
export type NotificationAudience = 'operator' | 'principal';

// The notification-type union. Each member's audience is declared in NOTIFICATION_AUDIENCES,
// which is a `Record` over this union — a new type with no chosen audience fails typecheck.
//
//   - 'blocked_content': no longer emitted (#2159: block notices go to the digest queue); kept for historical audit rows
//   - 'contact_rate_limited': principal alert that contact auto-creation was throttled due to rate limits
//   - 'approval_requested':   principal alert that an autonomy gate blocked a skill and approval is needed
//   - 'approval_expired':     no longer emitted (#2159: expiries go to the digest queue); kept for historical audit rows
//   - 'schedule_suspended': operator alert that a scheduled job was auto-suspended after consecutive failures (#538)
//   - 'schedule_recovered': operator alert that a stuck job was auto-recovered (reset to pending or suspended) (#207)
//   - 'learning_proposal':  principal alert surfacing a learning-digest item (voice-guide proposal or sent-mail
//                           task-completion undo/confirm) event-driven when produced, after #1464 removed
//                           the scheduled digest that used to surface them (#1466)
//   - 'database_unavailable': operator alert that Postgres has been unreachable for >5 minutes (#1381)
//   - 'hang_restart':       operator alert that the main thread hung and the watchdog restarted Curia (#2270)
//   - 'principal_mailbox_outage': principal alert that a principal mailbox failed its health canary, with the
//                           sign-in link only they can use (#2475)
//   - 'mailbox_outage': operator alert that a principal mailbox failed its health canary, carrying no
//                           reconnect link and no address (#2710)
//   - 'inbox_triage_paused': principal alert that inbox triage hit its daily batch ceiling; once a day (#2475)
//   - 'mailbox_signin_admin_blocked': operator alert that a Google Workspace admin policy blocked a
//                           hosted mailbox sign-in, naming the OAuth client id to trust (#2361)
//   - 'mailbox_signin_blocked': operator alert, during onboarding, that a Workspace admin policy blocked the
//                           principal mailbox sign-in (#2360; carried by the onboarding notice, #2710)
//   - 'greeting_unanswered', 'invitation_expired', 'web_search_failed': operator alerts raised while the
//                           onboarding program runs (#2360; carried by the onboarding notice, #2710)
//   - 'deep_dive_failed':   operator alert that the onboarding deep dive (history scan) failed (#2362)
//   - 'deep_dive_delivery_failed': operator alert that the deep dive's drafts were written but could not be
//                           handed to the principal (ready note, wake, or Google Doc copy failed) (#2362)
//   - 'principal_note':     no longer emitted (#2159: notes go to the digest queue); kept for historical audit rows
export type NotificationType =
  | 'blocked_content'         // no longer emitted (#2159); kept for historical audit rows
  | 'contact_rate_limited'
  | 'approval_requested'
  | 'approval_expired'        // no longer emitted (#2159); kept for historical audit rows
  | 'schedule_suspended'      // scheduled job auto-suspended after consecutive failures (#538)
  | 'schedule_recovered'      // stuck job auto-recovered after exceeding timeout threshold (#207)
  | 'learning_proposal'       // learning-digest item surfaced event-driven when produced (#1466)
  | 'database_unavailable'  // Postgres unreachable beyond escalation threshold (#1381)
  | 'hang_restart'            // main thread hung; the watchdog restarted the process (#2270)
  | 'principal_mailbox_outage' // a principal mailbox failed its health canary; once per outage (#2475)
  | 'mailbox_outage'          // the same outage, told to the operator without the reconnect link (#2710)
  | 'inbox_triage_paused'      // inbox triage hit its daily batch ceiling; once a local day (#2475)
  | 'mailbox_signin_admin_blocked' // a Workspace admin policy blocked a mailbox sign-in (#2361)
  | 'greeting_unanswered'     // onboarding: the principal never answered the greeting (#2360)
  | 'invitation_expired'      // onboarding: the app invitation link expired unused (#2360)
  | 'web_search_failed'       // onboarding: web search failed during the homework (#2360)
  | 'mailbox_signin_blocked'  // onboarding: a Workspace admin policy blocked the sign-in (#2360)
  | 'deep_dive_failed'        // onboarding: the deep dive's history scan failed (#2362)
  | 'deep_dive_delivery_failed' // onboarding: the deep dive's drafts could not be handed over (#2362)
  | 'principal_note';       // no longer emitted (#2159); kept for historical audit rows

// OutboundNotificationPayload — published by the dispatch layer (via OutboundGateway.sendNotification)
// when a system-level alert needs to be sent. Routing through the bus ensures the notification
// goes through the same safety pipeline as regular outbound messages, closing the prior direct
// dispatchEmail() bypass. See #206.
//
// The gateway resolves the address from the notification type (#2710): the payload carries the
// resolved `recipient` and the `audience` it came from, so a reader can see which of the two
// rules placed the notice. Callers never name a recipient.
export interface OutboundNotificationPayload {
  notificationType: NotificationType;
  /** The resolved address: the operator's when the type is operator-routed and one is set,
   *  otherwise the principal's. Never both — a notice is sent to exactly one of them. */
  recipient: string;
  /** The audience table's answer for this type, which is what chose `recipient`. */
  audience: NotificationAudience;
  subject: string;
  body: string;
  /** Present for blocked_content notifications — links back to the outbound.blocked event. */
  blockId?: string;
  /** Channel of the original blocked or held message (e.g. 'email', 'signal'). */
  originalChannel?: string;
  /** Intended recipient of the original blocked or held message. */
  originalRecipientId?: string;
}

/** What a caller of `OutboundGateway.sendNotification` states: what happened, not who to tell. */
export type OutboundNotificationRequest = Omit<OutboundNotificationPayload, 'recipient' | 'audience'>;

// OutboundNotificationUndeliveredPayload — published by the dispatch layer when a system
// notification could not be addressed, so nothing was published for delivery (#2710). This is
// the audit row for a notice nobody received: the address was missing (no principal email
// bound yet, usually), and the policy is to log and audit rather than fall back to the other
// audience. It carries the type and the audience only — never the subject or the body.
export interface OutboundNotificationUndeliveredPayload {
  notificationType: NotificationType;
  /** Which side of NOTIFICATION_AUDIENCES the missing address came from. */
  audience: NotificationAudience;
  /**
   * Why the notice reached nobody:
   *   - `no_recipient`: no address to send it to (no operator and no bound principal email).
   *   - `publish_failed`: the bus refused the publish.
   *   - `delivery_unavailable`: no email adapter that delivers notifications is subscribed yet,
   *     so a publish would reach no one.
   */
  reason: 'no_recipient' | 'publish_failed' | 'delivery_unavailable';
}

interface ToolInvokePayload {
  agentId: string;
  conversationId: string;
  toolName: string;
  input: Record<string, unknown>;
  taskEventId: string;  // traces back to the agent.task that triggered this
}

interface ToolResultPayload {
  agentId: string;
  conversationId: string;
  toolName: string;
  /**
   * Skill/tool outcome. Failure may carry `errorType` (e.g. IDENTITY_MISMATCH #1854)
   * so audit_log can query structured classifications without parsing prose in `error`.
   */
  result:
    | { success: true; data: unknown }
    | {
        success: false;
        error: string;
        errorType?: ErrorType;
      };
  durationMs: number;
  /**
   * Principal conversation when this skill ran inside a delegated specialist
   * (#1860). Reply-lock matches it so a specialist send can suppress the
   * coordinator's relay. Absent on direct-coordinator calls.
   */
  originConversationId?: string;
  /**
   * `agent.task` id whose relay this send may lock (#1860). For a specialist
   * this is the coordinator task that delegated, not the specialist's own task.
   * Absent on publishers that predate the field; the dispatcher then scans.
   */
  routingTaskId?: string;
}

// Agent error payload — published by the agent runtime when an error occurs
// that the user needs to know about (budget exceeded, unrecoverable failure, etc.)
interface AgentErrorPayload {
  agentId: string;
  conversationId: string;
  errorType: ErrorType;
  source: string;
  message: string;
  retryable: boolean;
  context: Record<string, unknown>;
}

// AgentDiscussPayload — emitted by the agent layer when a Bullpen message is posted.
// `participants` is the full thread membership; `mentionedAgentIds` is the subset
// that BullpenDispatcher will create tasks for (may be empty for broadcast messages).
interface AgentDiscussPayload {
  threadId: string;
  messageId: string;           // DB row ID — for audit traceability
  topic: string;               // denormalized for SSE display without a DB hit
  senderAgentId: string;
  participants: string[];      // all thread participants
  mentionedAgentIds: string[]; // subset that get reply-expected tasks (empty = broadcast)
  content: string;
  /** True when the reply closed the thread atomically (close_after: true). BullpenDispatcher
   *  uses this to deliver a read-and-act wake without inviting an in-thread reply. */
  threadClosed?: boolean;
  /** TaskOriginator of the task that published this discuss event. Forwarded by
   *  BullpenDispatcher into the resulting agent.task metadata so that skills invoked
   *  during bullpen work can pass the elevated-skill gate for principal-authorized tasks. */
  originator?: import('../contacts/types.js').TaskOriginator;
  /** Channel of the task that posted (e.g. "scheduler", "bullpen", "internal"). A scheduled
   *  run is never a delegation's turn, so BullpenDispatcher gives its post no #1917
   *  reply-ownership stamp (#2822). Absent on events from older publishers. */
  senderChannelId?: string;
}

// Contact event payloads — emitted by the dispatch layer during contact resolution (Contacts Phase A).

interface ContactResolvedPayload {
  contactId: string;
  displayName: string;
  role: string | null;
  kgNodeId: string | null;
  // 'verified' means the contact has been confirmed via an authoritative source (e.g. KG match);
  // 'unverified' means the identity was inferred but not confirmed.
  verificationStatus: 'verified' | 'unverified';
  channel: string;
  channelIdentifier: string;
}

interface ContactUnknownPayload {
  channel: string;
  senderId: string;
  /** Channel trust level — required for trust score audit trail. */
  channelTrustLevel: 'low' | 'medium' | 'high';
  /** Computed message trust score for this unknown sender's message. */
  messageTrustScore: number;
  /** Routing decision applied to this unknown sender — mirrors the configured per-channel policy. */
  routingDecision: 'allow' | 'ignore';
}

// contact.duplicate_detected — published when a newly-created contact scores above
// the 'certain' threshold against an existing contact. Fires non-blocking from
// ContactService.createContact() when a DedupService is wired.
interface ContactDuplicateDetectedPayload {
  newContactId: string;
  probableMatchId: string;
  confidence: DedupConfidence;
  reason: string;
}

// contact.merged — published when two contacts have been successfully merged.
interface ContactMergedPayload {
  primaryContactId: string;
  secondaryContactId: string;
  mergedAt: Date;
  /** Why the contacts were merged — set by the dedup scan's automatic merges (#2493). */
  reason?: string;
  /** Who decided the merge, e.g. 'dedup-scan'. Absent for an agent or console merge. */
  mergedBy?: string;
}

// activity.summary — published by ActivitySummarizer (src/activity/summarizer.ts) once a
// conversational job with no visible actions completes (#2251). The console activity feed
// reads it back from audit_log, so the feed itself never calls a model. parentEventId is the
// job's agent.task id, which is how the feed finds it.
interface ActivitySummaryPayload {
  agentId: string;
  conversationId: string;
  /** The agent.task event id the summary describes (also the event's parentEventId). */
  taskEventId: string;
  /** Short past-tense phrase: "provided two essay ideas". Never a quote of the conversation. */
  summary: string;
}

// minutes.ready — the meetings pipeline finished a call's transcript and minutes (#2322).
// System publishes and subscribes only. The structuring subscriber creates one coordinator task.
interface MinutesReadyPayload {
  minutesRef: string;
  sessionId: string;
  conversationId: string;
  sources: Array<'principal' | 'routine' | 'coordinator' | 'ad_hoc'>;
  sensitivity: 'internal' | 'confidential' | 'shareable';
  /** Whether the follow-up sends a recap, and why (#2347). See MinutesRecap in src/meetings/types.ts. */
  recap: 'requested' | 'topic_covered' | 'not_earned' | 'unknown';
  /**
   * What the call's own tool calls did, one code-built action line each (#2914,
   * #2922), oldest first. The follow-up must not redo these. Empty when nothing ran.
   */
  callActions: string[];
  /**
   * True when the session's trusted mark says the caller was the verified principal
   * (#2922). The follow-up acts on after-call requests and promises only then.
   */
  principalCall: boolean;
}

// minutes.pipeline_failed — a transcript, minutes, settle, or structuring step failed (#2322).
// Publishing is the audit trail. Agendas stay recoverable by the startup sweep.
interface MinutesPipelineFailedPayload {
  sessionId: string;
  stage: 'transcript' | 'minutes' | 'settle' | 'structuring';
  error: string;
}

// kg.nodes_merged — published by NodeMergeService after the principal merges two
// knowledge-graph nodes from the console (#2233). Committed state only: the publish runs
// after COMMIT. This is an audit record of what the merge decided, not an undo log: the
// absorbed node survives as an archived tombstone with properties.merged_into, but dropped
// facts, collapsed edges and merged-away contact rows are deleted and cannot be restored
// from this payload.
interface KgNodesMergedPayload {
  /** Duplicated at the top level for audit field extraction (target_id). */
  survivorId: string;
  absorbedId: string;
  survivor: { id: string; type: string; label: string };
  absorbed: { id: string; type: string; label: string };
  resultLabel: string;
  crossType: boolean;
  /** Null when no contact changed. survivingContactId is null for an organization re-point. */
  contactMerge: {
    survivingContactId: string | null;
    mergedContactIds: string[];
    repointedContactIds: string[];
  } | null;
  summary: {
    factsMoved: number;
    factsCollapsed: number;
    edgesMoved: number;
    edgesCollapsed: number;
    edgesDropped: number;
    conflictsResolved: number;
    contactReferencesRepointed: number;
  };
  /** Every resolution as applied, defaults filled in. */
  resolutions: {
    label: string;
    properties: Record<string, string>;
    facts: Record<string, string>;
    nearDuplicateFacts: Record<string, string>;
    contactFields: Record<string, string>;
    authOverrides: Record<string, string>;
    acknowledgements: string[];
  };
  /**
   * Principal trust audit: when the surviving contact is the principal, every folded
   * identity that became a principal identity, as "channel: identifier". Empty otherwise.
   */
  principalIdentitiesTransferred: string[];
  /**
   * Principal trust audit: the principal's primary_email / primary_phone the merge wrote a
   * new value into (filled, or replaced by a resolved conflict), with that value. Empty
   * unless the surviving contact is the principal.
   */
  principalPrimaryFieldsFilled: { primary_email?: string; primary_phone?: string };
  /** The console originator (resolveConsoleOriginator); null when no principal resolved. */
  actor: import('../contacts/types.js').TaskOriginator | null;
  mergedAt: string;
}

// contact.elevated — published when a contact is automatically promoted from 'unknown' to 'known'.
// Fired by ContactService.elevateTierToKnown() on success via the onContactElevated callback.
interface ContactElevatedPayload {
  contactId: string;
  reason: TierElevationReason;
}

// MessageRejectedPayload — emitted by the dispatch layer when a message is rejected
// due to an unknown_sender: ignore policy (or a blocked sender). The conversationId
// is included so the HTTP adapter can immediately resolve the pending response
// with an error rather than hanging until the 120-second timeout.
interface MessageRejectedPayload {
  conversationId: string;
  channelId: string;
  senderId: string;
  /** Why the message was rejected — used by the HTTP adapter to select the status code.
   * 'message_too_large' is set when the message body exceeds the configured size limit.
   * 'global_rate_limited' / 'sender_rate_limited' are set when rate limits are exceeded. */
  reason: 'unknown_sender' | 'blocked_sender' | 'message_too_large' | 'global_rate_limited' | 'sender_rate_limited';
  /** UTF-8 byte size of the rejected message content. Present when reason is 'message_too_large'. */
  size?: number;
  /** Configured max_message_bytes limit at the time of rejection. Present when reason is 'message_too_large'. */
  limit?: number;
}

// Memory event payloads — used for the knowledge graph audit trail (Phase 6).
// `source` is a structured provenance string (e.g. "agent:coordinator/task:task-1/channel:cli").

interface MemoryStorePayload {
  agentId: string;
  conversationId: string;
  nodeId: string;
  nodeType: string;
  label: string;
  source: string;
  /** Sensitivity level assigned to the node at creation time (#200). */
  sensitivity: Sensitivity;
}

interface MemoryQueryPayload {
  agentId: string;
  conversationId: string;
  queryType: string; // 'entity' | 'search' | 'facts'
  queryParams: Record<string, unknown>;
  resultCount: number;
}

// Schedule event payloads — emitted by the scheduler (system layer) for audit trail.

interface ScheduleCreatedPayload {
  jobId: string;
  agentId: string;
  cronExpr: string | null;
  runAt: string | null;
  taskPayload: Record<string, unknown>;
  createdBy: string;
}

interface ScheduleFiredPayload {
  jobId: string;
  agentId: string;
  agentTaskId: string | null;
}

/**
 * The coarse class of a job's last failure, for notices that an operator reads (#2710). The
 * message itself can be the agent's own response text, so it is never sent to the operator:
 * the class says what went wrong and the console link carries the detail.
 */
export type JobErrorClass = 'timeout' | 'llm_failure' | 'tool_failure' | 'other';

interface ScheduleSuspendedPayload {
  jobId: string;
  agentId: string;
  /**
   * The failure message, stored for the audit trail and the console. It may be model-written
   * text (the scheduler falls back to the agent's response when no agent.error arrived), so an
   * operator-routed notice must not carry it (#2710, ADR-068) — it carries `lastErrorClass`.
   */
  lastError: string;
  /** Coarse class of `lastError`, for operator notices. Absent on events written before #2710. */
  lastErrorClass?: JobErrorClass;
  consecutiveFailures: number;
}

interface ScheduleRecoveredPayload {
  jobId: string;
  agentId: string;
  /** ISO timestamp when the job entered 'running' state. Null if pre-migration. */
  runStartedAt: string | null;
  /** Computed timeout threshold that was exceeded, in seconds. */
  timeoutSeconds: number;
  /** Value of consecutive_failures after incrementing for this recovery. */
  consecutiveFailures: number;
  /** True if the job was suspended rather than reset to pending. */
  suspended: boolean;
  /**
   * True when recovery armed a deferred_wake_at instead of re-firing immediately.
   * Absent on events written before this field existed.
   */
  rearmed?: boolean;
}

interface ScheduleDriftPausedPayload {
  jobId: string;
  agentId: string;
  agentTaskId: string;
  intentAnchor: string;
  taskPayload: Record<string, unknown>;
  lastRunSummary: string | null;
  verdict: {
    drifted: boolean;
    reason: string;
    confidence: 'high' | 'medium' | 'low';
  };
}

// ConfigChangePayload — emitted by the System layer whenever a config object changes.
// Currently only used by OfficeIdentityService (config_type: 'office_identity').
// The diff_summary is a human-readable description of what changed; it is not machine-parseable.
interface ConfigChangePayload {
  config_type: string;          // e.g. 'office_identity'
  version: number;              // new version number
  previous_version: number;     // previous version number (0 if this is the first)
  changed_by: string;           // 'wizard' | 'api' | 'system_default' | 'file_load' (legacy)
  note?: string;                // optional human-readable reason
  diff_summary: string;         // human-readable summary of what changed
}

// SystemRestartPayload — operator-initiated graceful process restart from the
// console System page (#1765). Lands in audit_log via the write-ahead hook.
interface SystemRestartPayload {
  /** ISO timestamp of the process being shut down. */
  bootedAt: string;
  /** Who triggered it — 'operator' for the console Restart control. */
  initiatedBy: string;
}

// OperatorSessionPayload — a console session was created, paired, or ended, or
// every other device was signed out (#2341). Audit-only. Never carries the token
// or its hash.
//
// Destructive actions are two-stage, like document.console_action. `requested`
// is published before the row is deleted. `completed` follows a successful
// delete. `failed` means the delete threw and the session is still alive.
export interface OperatorSessionPayload {
  /** invite and cancel_invite mint and stop a phone app invitation link (#2412). */
  action: 'login' | 'logout' | 'revoke' | 'sign_out_others' | 'pair' | 'invite' | 'cancel_invite';
  /** `completed` for login. Destructive actions use all three stages. */
  stage: 'requested' | 'completed' | 'failed';
  /** A console session, or the bootstrap-secret header with no cookie. */
  initiatedBy: 'session' | 'bootstrap_secret';
  /** sessions.id of the actor. Absent when initiatedBy is bootstrap_secret. */
  actorSessionId?: string;
  /** Public sessions.id of the session being ended or created. */
  sessionId?: string;
  kind?: 'browser' | 'paired_device';
  /** Device label at the time of the action. */
  name?: string;
  /** How many sessions sign_out_others ended or attempted. */
  revokedCount?: number;
  /** sessions.id values sign_out_others targeted. */
  revokedSessionIds?: string[];
  /** The other credential on this pairing code was already redeemed. */
  secondCredential?: boolean;
  /** The phone paired from an invitation link rather than a QR code (#2412). */
  invitation?: boolean;
}

// DocumentConsoleActionPayload — the principal changed or bulk-read the OKF working-
// document store from the console Documents page (#1822, #1823). Audit-only: nothing
// subscribes to act on it. The store holds sensitive personal content, so an export is
// audited like a write.
//
// Each edit is recorded in two stages, like tool.invoke / tool.result. `requested` is
// published BEFORE the store is touched, and the console refuses the change if it cannot
// be recorded — so no mutation exists without a durable audit row. `completed` follows a
// successful write. A `requested` with no matching `completed` is a change that was not
// made (a version conflict, a reused path, or a failure).
interface DocumentConsoleActorFields {
  /** The console session is principal-only (see console-originator.ts). */
  initiatedBy: 'principal';
  channel: 'console';
}

interface DocumentConsoleRequestedPayload extends DocumentConsoleActorFields {
  stage: 'requested';
  action: 'create' | 'update' | 'archive' | 'restore';
  /** Store path of the document to act on. */
  path: string;
  /** Row id, when the target row is known up front (not for create). */
  documentId: string | null;
  /** Version the change is conditioned on, when it has one. */
  baseVersion: number | null;
  /** Serialized OKF size of the new content, for create/update. */
  byteSize: number | null;
}

interface DocumentConsoleCompletedPayload extends DocumentConsoleActorFields {
  stage: 'completed';
  action: 'create' | 'update' | 'archive' | 'restore';
  /** Store path of the document acted on. */
  path: string;
  /** working_documents row id. */
  documentId: string;
  /** Document version after the action. */
  version: number;
  /** Serialized OKF size after the action. */
  byteSize: number;
}

interface DocumentConsoleExportPayload extends DocumentConsoleActorFields {
  action: 'export';
  /** Path prefix exported — `/` for the whole workspace. */
  scope: string;
  includeArchived: boolean;
  documentCount: number;
  /** Sum of the exported documents' serialized OKF sizes. */
  byteTotal: number;
}

interface DocumentConsoleImportPayload extends DocumentConsoleActorFields {
  /** Two-stage like edits: `requested` carries the plan's counts, `completed` what landed. */
  stage: 'requested' | 'completed';
  action: 'import';
  /** `bundle` for a zip, or the target path for a single-document upload. */
  scope: string;
  created: number;
  updated: number;
  unchanged: number;
  conflicts: number;
  /** Planned writes that errored; the rest of the import still landed. */
  failed: number;
  skipped: number;
  /** Serialized OKF bytes written. */
  byteTotal: number;
}

type DocumentConsoleActionPayload =
  | DocumentConsoleRequestedPayload
  | DocumentConsoleCompletedPayload
  | DocumentConsoleExportPayload
  | DocumentConsoleImportPayload;

// LlmCallPayload — emitted by the agent runtime after every LLM API call completes.
// Provides model provenance, token accounting, timing, and content fingerprints for audit.
// Spec 10 (audit log hardening): required by NIST AI 600-1, EU AI Act Article 12, OWASP LLM10.
// Multiple llm.call events may share the same agent.task parent (one per LLM round-trip in
// multi-turn tool-use loops).
interface LlmCallPayload {
  agentId: string;
  conversationId: string;
  // Model provenance — what was requested vs. what actually ran (provider may alias)
  requestedModel: string;       // e.g. 'claude-sonnet-4-6'
  actualModel: string;          // from the API response (may differ if provider aliases)
  provider: string;             // 'anthropic' | 'openai' | 'ollama'
  // Token accounting
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache on this call. 0 when not applicable. */
  cacheCreationInputTokens: number;
  /** Tokens served from the prompt cache on this call. 0 when not applicable. */
  cacheReadInputTokens: number;
  estimatedCostUsd: number;     // computed from all four token types at call time
  // Timing
  latencyMs: number;
  // Upstream correlation — enables cross-referencing with the provider's own audit logs
  providerRequestId: string;    // Anthropic: response.id (msg_xxx body field); OpenAI: response.id
  // Content fingerprints — SHA-256 of full prompt/response (not raw content;
  // full prompts/responses go in llm_call_archive, see spec 10)
  promptHash: string;
  responseHash: string;
  /**
   * Sampling temperature actually sent on the provider request.
   * `null` means the caller left it unset (provider default). Optional for
   * test fixtures; every `createLlmCall` site in `src/` sets it. Making this
   * required (`temperature: number | null`) is a follow-up so absent vs. null
   * cannot become ambiguous in audit_log.
   */
  temperature?: number | null;
  /**
   * Reasoning tokens the provider reported, a subset of `outputTokens`.
   * `null` when the provider reported no count. Optional for test fixtures,
   * like `temperature` (ADR-048).
   */
  reasoningTokens?: number | null;
  /**
   * Reasoning effort sent on the provider request. `null` means the request
   * sent none, so the provider default applied.
   */
  reasoningEffort?: ReasoningEffort | null;
  /**
   * Upstream endpoint that served an OpenRouter call (OpenRouter's `provider`
   * field, e.g. 'DeepSeek' or 'CoreWeave'). `null` for other providers.
   */
  upstreamProvider?: string | null;
  /**
   * Passed-back reasoning blocks the provider dropped from this request because
   * the request prefix changed (ADR-048 §1, prefix guard). 0 when none.
   */
  reasoningBlocksDropped?: number;
  /**
   * Requests sent for this call, counting retries. `null` where the provider
   * does not count them (only OpenRouter chat() does today, #1915).
   */
  attempts?: number | null;
  /**
   * Time spent on failed attempts and the backoff after each; `latencyMs` minus
   * this is the attempt that succeeded. `null` where `attempts` is.
   */
  failedAttemptsMs?: number | null;
  /**
   * Set when the reasoning watchdog stopped a call and made a forced attempt
   * (#2371); `null` otherwise.
   */
  reasoningWatchdog?: ReasoningWatchdogRecord | null;
}

// ModelFallbackEngagedPayload — emitted by the agent runtime when the primary
// model for a tier returns NOT_FOUND and execution is re-routed to the fallback
// tier's model (#813). Visible in audit_log for operator alerting and post-incident
// analysis without requiring a grep across pino logs.
interface ModelFallbackEngagedPayload {
  agentId: string;
  conversationId: string;
  /** Capability tier whose primary model failed. 'unknown' only when tier was not configured. */
  tier: 'fast' | 'standard' | 'powerful' | 'unknown';
  /** Primary model that returned NOT_FOUND. */
  failedModel: string;
  /** Fallback model being attempted. */
  fallbackModel: string;
  /** Error type that triggered the fallback — currently always NOT_FOUND. */
  reason: 'NOT_FOUND';
}

// ContextBudgetPayload — emitted by the agent runtime after assembling context
// for each LLM call. Reports per-tier token estimates, budget utilization, and
// which tiers were dropped. Co-located with llm.call events in audit_log for
// correlating budget utilization with actual token usage.
// Design: docs/specs/01-memory-system.md § Context Budget
interface ContextBudgetPayload {
  agentId: string;
  conversationId: string;
  model: string;
  contextWindow: number;
  responseReserve: number;
  availableBudget: number;
  totalUsed: number;
  utilizationPct: number;
  tiers: Array<{
    name: string;
    estimatedTokens: number;
    included: boolean;
    droppedReason?: 'budget_exceeded' | 'empty';
  }>;
  historyTurnsTotal: number;
  historyTurnsIncluded: number;
}

/**
 * How a skill's body and member tools entered the turn (#2764).
 * `model` = skill-activate; the rest are code pre-activation paths.
 * `trigger` is reserved for #2765 (scheduling guidance skill) — no runtime
 * caller yet; do not invent one here.
 */
export type SkillActivationBy =
  | 'model'
  | 'wake'
  | 'job'
  | 'job-learned'
  | 'bullpen'
  | 'conversation'
  | 'onboarding'
  | 'trigger';

export const SKILL_ACTIVATION_BY: readonly SkillActivationBy[] = [
  'model',
  'wake',
  'job',
  'job-learned',
  'bullpen',
  'conversation',
  'onboarding',
  'trigger',
] as const;

// SkillActivatedPayload — one skill whose tools/instructions entered the turn.
// Written by every activation path so scenario checks and the #2765 intent check
// can see code pre-activation as well as skill-activate. Ids and labels only.
interface SkillActivatedPayload {
  agentId: string;
  skill: string;
  by: SkillActivationBy;
  taskEventId: string;
  conversationId: string;
}

// Intent labels the after-the-turn intent check can give a live principal turn (#2765).
// A closed list: each label but `none` names an on-demand skill whose need shows in the
// principal's own words. Grow it only alongside the check's prompt and evaluation set.
export const INTENT_LABELS = ['scheduling', 'none'] as const;
export type IntentLabel = (typeof INTENT_LABELS)[number];

// IntentCheckedPayload — the intent check's labels for one live principal turn (#2765).
// Ids and labels only, never the message text. Whether the turn activated the matching
// skill is in skill.activated (same taskEventId), so agreement is computed by the report.
interface IntentCheckedPayload {
  /** The agent.task the turn ran as; on voice, the turn's inbound.message. */
  taskEventId: string;
  conversationId: string;
  channelId: string;
  labels: IntentLabel[];
  /** The model that labelled the turn. */
  model: string;
}

// SecretAccessedPayload — emitted by the execution layer whenever a skill calls ctx.secret().
// Records which skill accessed which secret, from which agent/task — never the secret value.
// This is the primary audit trail for secrets isolation (spec 06, Secrets Isolation).
interface SecretAccessedPayload {
  toolName: string;
  secretName: string;     // the declared key name — never the resolved value
  agentId?: string;       // agent that invoked the skill
  taskEventId?: string;   // causal chain: the agent.task that triggered this invocation
  // Where the value was resolved from. Optional for backward compatibility; lets the
  // audit trail show migration progress as secrets move from env to the vault (#542).
  source?: 'vault' | 'env';
  // True when the secret was resolved dynamically by reference (ctx.resolveSecretRef,
  // #973) rather than via a manifest-declared ctx.secret() call. Distinguishes the
  // two access paths in the audit trail. Absent/false for declared-secret access.
  byReference?: boolean;
  // Saved-card field that was resolved (e.g. 'number', 'expiry_mm_yy'). The name only,
  // never the value (#1358). Absent for whole-secret reads.
  secretField?: string;
}

// SecretChangedPayload — the principal set or removed a vault secret from the console
// Secrets page (#2453), or edited the sign-in details (login URL / username) of a `user.*`
// secret (`details`). Audit-only:
// nothing subscribes to act on it. Carries the key NAME and what happened — NEVER a value.
//
// The `nylas_*` actions (#2361) record console actions taken WITH a vault credential rather than
// on a secret's value: `nylas_region` writes the region setting (secretName is that key),
// `nylas_callback` and `nylas_connector` use the Nylas API key (secretName is its key name) to
// register the sign-in callback / create the Google connector. No value of any kind is carried.
//
// Two-stage, like document.console_action and operator.session. `requested` is published
// BEFORE the vault is touched, and the console refuses the change if it cannot be recorded.
// `completed` follows a successful write. There is no `failed` stage: a vault write that
// throws may still have committed, so a `requested` with no `completed` is a change that did
// not happen or whose outcome is unknown — never one known to have happened.
interface SecretChangedPayload {
  secretName: string;
  action: 'set' | 'delete' | 'details' | 'nylas_region' | 'nylas_callback' | 'nylas_connector';
  stage: 'requested' | 'completed';
  /** A console session, the bootstrap-secret header with no cookie, or a single-use hosted
   *  sign-in link redeemed at the Nylas callback (#2361: Curia's own mailbox grant). */
  initiatedBy: 'session' | 'bootstrap_secret' | 'signin_callback';
  /** sessions.id of the actor. Absent unless initiatedBy is session. */
  actorSessionId?: string;
  /** A delete that went ahead although an enabled component requires the key. */
  force?: boolean;
  /** The enabled components that require the key — what a forced delete broke. */
  affected?: { kind: string; name: string }[];
}

// PrincipalMailboxChangedPayload — the principal added, relabelled, re-granted, made default or
// removed one of their Gmail mailboxes from the console (#2475). Audit-only: nothing subscribes
// to act on it. Carries the mailbox id and what was asked — NEVER a grant id or an address.
//
// Two-stage, like secret.changed: `requested` is published BEFORE the change and the console
// refuses the change if it cannot be recorded; `completed` follows success. A refusal or a
// throw leaves `requested` alone: not done, or outcome unknown.
interface PrincipalMailboxChangedPayload {
  mailboxId: string;
  action: 'add' | 'relabel' | 'set_default' | 'replace_grant' | 'remove';
  stage: 'requested' | 'completed';
  /** A console session, the bootstrap-secret header with no cookie, or a single-use hosted
   *  sign-in link redeemed at the Nylas callback (#2361; no session, the link is the capability). */
  initiatedBy: 'session' | 'bootstrap_secret' | 'signin_callback';
  /** sessions.id of the actor. Absent unless initiatedBy is session. */
  actorSessionId?: string;
  /** remove: whether the principal still owns the address. */
  stillOwned?: boolean;
  /** remove: what was asked of the mailbox's scoped inbox rules (the rules rewrite). */
  rules?: 'delete' | 'rescope';
  /** remove with rules 'rescope': the mailbox the rules move to. */
  rulesRescopeTo?: string;
  /** remove, completed: cleanup steps that did not finish (e.g. inbox_rules). */
  cleanupIncomplete?: string[];
  /** completed: the change committed but a follow-up copy is pending. */
  warning?: boolean;
}

// PrincipalMailboxConnectedPayload — the first-ever principal mailbox registry row was created
// through Nylas hosted sign-in (#2361). It does not fire for a reconnect or a second mailbox; those
// end in mailbox_signin.finished. Audit-only. Carries the mailbox id — NEVER a grant id or an address.
interface PrincipalMailboxConnectedPayload {
  mailboxId: string;
  /**
   * The sign-in link came from a conversation the principal started, and mailbox_signin.finished
   * resumes it (resumesPrincipalConversation): that turn acknowledges the connection, so the
   * onboarding program does not wake a second one (#2885). Absent: nothing resumes.
   */
  resumesConversation?: true;
}

// PairingInvitationRedeemedPayload — a phone redeemed the phone app invitation link (#2360). Carries
// the invitation id and the device's display name — NEVER the token or the session cookie.
interface PairingInvitationRedeemedPayload {
  invitationId: string;
  deviceName: string;
}

// MailboxSignInFinishedPayload — a hosted sign-in ended, whatever the outcome (#2361). A resume
// subscriber turns it into a synthetic agent.task so the agent that asked for the sign-in can
// continue. Carries the outcome and routing context — NEVER a grant id or an address. The origin
// fields mirror SecretCapturedPayload and are round-tripped opaquely; all are optional because a
// sign-in started from the console has no agent to resume.
interface MailboxSignInFinishedPayload {
  /** Whose mailbox the sign-in was for: the principal's, or Curia's own. */
  target: 'principal' | 'curia';
  outcome: MailboxSignInOutcome;
  /** The principal mailbox id, when the sign-in resolved one. Never an address. */
  mailboxId?: string;
  /** True when Curia's own mailbox was connected and the process exits in a few seconds to pick it
   *  up. The resume subscriber then does not resume the agent (the turn would be cut by the exit);
   *  the console's done page tells the operator instead. Absent means no restart. */
  restartScheduled?: boolean;
  conversationId?: string;
  channelId?: string;
  agentId?: string;
  taskEventId?: string;   // originating agent.task event id — threaded as parentEventId on resume
  originator?: Record<string, unknown>;  // TaskOriginator that started the chain (preserved on resume)
  /** Base64 delegate resume_token, as on secret.captured. Carries no secret. */
  resumeToken?: string;
}

// SecretCapturedPayload — emitted when a user submits a value to a one-time capture link and
// it is redeemed into the vault (#972). Carries the secret NAME/label and the routing context
// needed to re-enter the originating agent — NEVER the value. The resume subscriber turns this
// into a synthetic agent.task so the blocked agent can continue. originator is round-tripped
// opaquely (it is the TaskOriginator JSONB stored on the token at mint time).
interface SecretCapturedPayload {
  secretName: string;     // the resolved vault key (e.g. 'user.aeroplan_password') — never the value
  label: string | null;   // human-friendly label shown on the form
  // Routing context captured at mint time from ToolContext. All optional: a token minted
  // outside an agent context (or before #972) has no routable origin and is simply not resumed.
  conversationId?: string;
  agentId?: string;
  channelId?: string;
  taskEventId?: string;   // originating agent.task event id — threaded as parentEventId on resume
  resumeIntent?: string;  // NL description of what the agent was trying to do
  originator?: Record<string, unknown>;  // TaskOriginator that started the chain (preserved on resume)
  /** Base64 delegate resume_token (#995). Present only for a delegated-specialist-minted link;
   *  carries no secret value. The resume subscriber decodes it to recover the specialist name and
   *  instructs the coordinator to re-delegate with it. */
  resumeToken?: string;
}

// -- Saved-card use (#1358) --
//
// card_use.requested: the agent asked to pay with a saved card; an approval is pending. Carries
// brand and last four (public fields), never the number or CVV.
// card_use.decided: the request resolved (approved, denied or expired). `resume` says whether
// the originating conversation must be re-entered (false only when approve-action answered
// inside the requesting conversation, whose result already tells the agent to continue).
// `origin` is the routing captured at request time, the same shape a capture link carries.
export interface CardUseRequestedPayload {
  requestId: string;
  secretName: string;
  siteDomain: string;
  /** Top level so the audit logger indexes the row by conversation. */
  conversationId?: string;
  amount: string;
  brand: CardBrand;
  last4: string;
  label?: string;
}

export interface CardUseDecidedPayload {
  requestId: string;
  secretName: string;
  siteDomain: string;
  conversationId?: string;
  /** 'failed': the principal approved but the replay failed before a grant was written. */
  decision: 'approved' | 'denied' | 'expired' | 'failed';
  via?: ApprovalVia;
  resume: boolean;
  origin: CaptureOrigin;
  purpose: string;
}

// -- Late delegation (#1799) --
//
// A delegate wait that times out leaves the specialist running: it finishes later and
// publishes an agent.response nothing consumes (#1288 keeps the run alive by design).
// These two events make that lifecycle observable and correlatable. `delegation.timed_out`
// carries the one key that identifies the eventual response — the delegate agent.task event
// id the specialist stamps as its parentEventId — plus the originating routing needed to act
// on it. `delegation.late_resolved` records what was ultimately done with the late response.
//
// Field naming is deliberate: `agentId` and `conversationId` describe the ORIGINATING
// (delegating) agent and conversation, because AuditLogger derives source_id from agentId and
// the indexed conversation_id column from conversationId. That is what links a late response
// back to the conversation or scheduled job that asked for the work.

/** How a pending delegation handle was ultimately resolved (#1799). */
export type LateDelegationResolution =
  /** Late result was delivered back to the originating agent (Phase 2). */
  | 'delivered'
  /** Late result recorded on the escalation review task for a human to act on. */
  | 'annotated_result'
  /** The specialist ultimately failed — recorded, nothing to deliver. */
  | 'annotated_error'
  /** Originator was itself a delegated specialist on an internal channel — nowhere to deliver. */
  | 'annotated_unroutable'
  /** A human already closed the review task; their intervention wins. */
  | 'annotated_review_closed'
  /** The specialist came back asking a question, not with a result. */
  | 'annotated_clarification'
  /** The specialist paused mid-task; the resumable continuation path owns it. */
  | 'annotated_paused'
  /** Nothing arrived before the handle expired — the work was lost. */
  | 'abandoned_ttl';

/** What happened to the escalation review task while resolving the handle (#1799). */
export type LateDelegationReviewOutcome =
  | 'closed'
  | 'annotated'
  | 'no_review_task'
  | 'review_task_terminal'
  | 'update_failed';

// DelegationTimedOutPayload — published by the agent layer (runtime) when a delegate wait
// ends with the specialist still running. A timer expiry is escalated to the principal
// backlog first. An interrupted wait (a same-contact follow-up queued on the turn) is not
// a failure and opens no review task. The LateDelegationSubscriber turns either into a
// durable handle; `cause` does not change that handle.
interface DelegationTimedOutPayload {
  /** The delegate agent.task event id — the specialist stamps it as parentEventId on its
   *  eventual agent.response, so it is the correlation key for the whole mechanism. */
  delegateEventId: string;
  /** Throwaway conversation the delegated specialist ran in (delegate-<uuid>). */
  delegateConversationId: string;
  /** The specialist that was delegated to. */
  targetAgent: string;
  /** The raw `task` input as passed to the delegate skill — rebuilds delegationKey(). */
  delegateTask: string;
  /** The delegating agent (audit source_id). */
  agentId: string;
  /** The delegating conversation (indexed audit conversation_id). */
  conversationId: string;
  /** Channel of the originating turn — 'scheduler', 'signal', 'internal', … */
  channelId: string;
  /** Sender of the originating agent.task. */
  senderId: string;
  /** The originating agent.task event id. */
  originTaskEventId: string;
  /** TaskOriginator of the originating turn, forwarded opaquely so a later resume can
   *  restore lineage rather than fabricate one. */
  originator?: Record<string, unknown>;
  /** principal review task created by the escalation. Absent when task-create failed. */
  reviewTaskId?: string;
  /** The delegate wait that elapsed, in ms — sets the handle's TTL floor. */
  waitTimeoutMs?: number;
  /**
   * Why the wait ended. `wait_timeout` is the delegate timer. `interrupted` is a
   * queued same-contact follow-up; the specialist keeps running and nothing is
   * escalated. Callers may omit it: `createDelegationTimedOut` fills `wait_timeout`.
   */
  cause?: 'wait_timeout' | 'interrupted';
}

// DelegationLateResolvedPayload — published by the system layer when a pending delegation
// handle reaches a terminal state, whether the late response was delivered, recorded for a
// human, or never arrived. Every branch emits one so suppressed and abandoned outcomes are
// queryable in audit_log rather than living only in logs.
interface DelegationLateResolvedPayload {
  delegateEventId: string;
  targetAgent: string;
  resolution: LateDelegationResolution;
  reviewTaskOutcome: LateDelegationReviewOutcome;
  /** The delegating agent (audit source_id). */
  agentId: string;
  /** The delegating conversation (indexed audit conversation_id). */
  conversationId: string;
  reviewTaskId?: string;
  /** The late agent.response that resolved the handle. Absent for abandoned_ttl. */
  lateResponseEventId?: string;
  /** The wake agent.task published back to the originator (Phase 2 / 'delivered' only). */
  wakeTaskEventId?: string;
  /** Short machine-readable note for the non-delivered branches. */
  note?: string;
}

// AuthorizationDecisionPayload — published when an authorization gate decides
// allow / deny / escalate (#1379, spec 09). Emitted by the dispatch layer after
// AuthorizationService.evaluate (Gate-1 + three-layer check) and by the
// execution layer for Gate C (contact-tier gate). Flows to audit_log via the
// write-ahead bus hook like every other system event.
interface AuthorizationDecisionPayload {
  /** Primary decision for this check. */
  decision: 'allow' | 'deny' | 'escalate';
  /** Which gate produced the decision. */
  gate: 'authorization' | 'gate_c';
  /** Contact under evaluation (absent when originator tier is unresolved). */
  contactId?: string;
  role?: string | null;
  /** Contact capability tier at decision time (or 'unresolved' for Gate C #1059). */
  tier: ContactTier | 'unresolved';
  channel?: string;
  channelTrust?: TrustLevel;
  /** Skill name (Gate C) or omitted for the multi-permission AuthorizationService snapshot. */
  action?: string;
  /** Full AuthorizationService lists — present when gate === 'authorization'. */
  allowed?: string[];
  denied?: string[];
  escalate?: string[];
  trustBlocked?: string[];
  /** Human-readable summary for audit UI / queries. */
  subjectSummary: string;
  agentId?: string;
  taskEventId?: string;
  /**
   * Conversation this decision applies to (ADR-034 Gate C / #1733).
   * Preferred correlation key when consumers cannot rely on taskEventId alone
   * (e.g. dispatcher relay suppression when a reply skill ran under a
   * different task id than the coordinator routing entry).
   */
  conversationId?: string;
  /**
   * Count of resolved outbound recipients at Gate C decision time (#1815).
   * Absent when recipients could not be resolved (fail-closed / no parser),
   * and when Gate C skipped resolution because the third-party axis cannot
   * change the decision (e.g. trusted / unknown / blocked).
   */
  recipientCount?: number;
}

// AutonomySkillBlockedPayload — published by the execution layer when a skill
// invocation is blocked because the live autonomy score is below the skill's
// action_risk threshold. Advisory-only — the agent receives a { success: false }
// result and can escalate to the principal.
interface AutonomySkillBlockedPayload {
  toolName: string;
  actionRisk: ActionRisk;
  currentScore: number;
  requiredScore: number;
  agentId?: string;
  taskEventId?: string;
}

// AutonomySendBlockedPayload — published by the outbound gateway when an outbound
// send is blocked because the live autonomy score is below 70. The agent receives
// a { success: false, blockedReason } result.
interface AutonomySendBlockedPayload {
  channel: string;
  currentScore: number;
  requiredScore: number;
  agentId?: string;
  taskEventId?: string;
}

// AutonomyRelayDeferredPayload — published by the outbound gateway when a relay to the
// principal that an outside contact caused was over that contact's relay budget and went to
// the digest instead (#1320). Names the originator, never the message.
export interface AutonomyRelayDeferredPayload {
  originatorContactId: string;
  /** The originator's tier; a missing tier is reported as 'unknown'. */
  tier: ContactTier;
  channel: string;
  conversationId?: string;
  taskEventId?: string;
  /** Whether the once-per-window "holding them for your digest" line went out with it. */
  noticeSent: boolean;
}

// HumanDecisionPayload — emitted by the dispatch layer when a human approves, denies, or
// reviews an agent action. Captures the full decision context for compliance and audit.
// Spec 10 (audit log hardening): required by EU AI Act Article 14, HITL audit standards.
// Used for: outbound email approval gates, unknown-sender decisions, elevated skill approvals,
// and any future human-in-the-loop gate. Timeout decisions use decision: 'timeout'.
interface HumanDecisionPayload {
  // What was decided
  decision: 'approve' | 'deny' | 'dismiss' | 'modify' | 'escalate' | 'timeout';
  // Who decided
  deciderId: string;            // sender ID of the human who made the decision
  deciderChannel: string;       // channel through which the decision was made
  // What they were deciding on
  subjectEventId: string;       // audit event ID of the action that required human review
  subjectSummary: string;       // human-readable description of what was being decided
  // Decision context
  contextShown: string[];       // list of information items presented to the human
  rationale?: string;           // optional: reason provided by the human
  // Timing — presentedAt/decidedAt captures time-to-decide for compliance analysis
  presentedAt: Date;            // when the decision was presented to the human
  decidedAt: Date;              // when the human responded (or timeout fired)
  // What would have happened without intervention
  defaultAction: string;        // 'block' | 'allow' | 'queue' — system's default if no response
  // Autonomy context
  autonomyTier?: string;        // which autonomy tier was in effect (e.g., 'unknown_sender')
}


// Task event payloads — emitted by TaskRepo (execution layer) when task lifecycle
// operations complete. Breaking change: these types expand the BusEvent union.

// task.created — published when a new task is inserted via task-create skill.
interface TaskCreatedPayload {
  taskId: string;
  title: string;
  owner: string;
  source: string;
  sourceAgentId: string | null;
  agentId: string;
}

// task.updated — published when a task's fields are changed via task-update skill.
// previousStatus and newStatus are both included when a status transition occurred.
interface TaskUpdatedPayload {
  taskId: string;
  previousStatus: string;
  newStatus?: string;          // present when the status field changed
  progressNote?: string;       // present when a progress_note was appended
  agentId: string | null;
}

// task.completed — published when a task is set to done via task-complete skill.
interface TaskCompletedPayload {
  taskId: string;
  completionNote?: string;
  agentId: string | null;
}

// task.resumable_throughput — emitted when a resumable task pauses mid-work (#1264).
// Derived telemetry from progress.resumable + progress.resumableCircuit for audit trails.
interface TaskResumableThroughputPayload {
  taskId: string;
  agentId: string;
  done: number;
  total: number;
  lastSliceUnits: number;
  iterationCount: number;
  stallCount: number;
  totalCostUsd: number;
  startedAt: string;
  estimateAvailable: boolean;
  unitsPerSlice: number | null;
  unitsPerWallclockMinute: number | null;
  costPerUnit: number | null;
  etaSlices: number | null;
  etaWallclockMinutes: number | null;
}

// -- Discriminated union --
// The `type` field is the discriminant; `sourceLayer` records which layer emitted the event.

export interface InboundMessageEvent extends BaseEvent {
  type: 'inbound.message';
  sourceLayer: 'channel';
  payload: InboundMessagePayload;
}

export interface InboundReactionEvent extends BaseEvent {
  type: 'inbound.reaction';
  sourceLayer: 'channel';
  payload: InboundReactionPayload;
}

export interface AgentTaskEvent extends BaseEvent {
  type: 'agent.task';
  sourceLayer: 'dispatch';
  payload: AgentTaskPayload;
}

/**
 * Where a same-contact follow-up was drained into the host turn (#2018).
 * `round:N` is the 0-based tool-loop round. `exit` is the draft that had
 * not been sent yet.
 */
export type InjectionDrainPoint = 'turn_start' | 'exit' | `round:${number}`;

const INJECTION_DRAIN_POINT_RE = /^round:(0|[1-9]\d*)$/;

export function isInjectionDrainPoint(value: string): value is InjectionDrainPoint {
  return value === 'turn_start' || value === 'exit' || INJECTION_DRAIN_POINT_RE.test(value);
}

/**
 * A follow-up was drained into a live turn (#2018).
 *
 * No message body. The text stays in working_memory, attributed to
 * `senderContactId`. This event only records that the drain happened, so
 * one contact's words cannot ride into another turn's audit row.
 * `parentEventId` is `inboundEventId`. `hostTaskEventId` is the audit `task_id`.
 */
interface AgentTaskInputInjectedPayload {
  hostTaskEventId: string;
  inboundEventId: string;
  conversationId: string;
  agentId: string;
  drainPoint: InjectionDrainPoint;
  senderContactId: string;
}

export interface AgentTaskInputInjectedEvent extends BaseEvent {
  type: 'agent.task.input_injected';
  sourceLayer: 'agent';
  payload: AgentTaskInputInjectedPayload;
}

export interface AgentResponseEvent extends BaseEvent {
  type: 'agent.response';
  sourceLayer: 'agent';
  payload: AgentResponsePayload;
}

export interface OutboundMessageEvent extends BaseEvent {
  type: 'outbound.message';
  sourceLayer: 'dispatch';
  payload: OutboundMessagePayload;
}

// OutboundDeliveredEvent — published by OutboundGateway from the dispatch
// layer (the gateway lives under src/skills/ but its bus operations run
// with dispatch-layer permission, same as outbound.blocked). System layer
// subscribes for audit logging; no channel-layer subscriber by design.
export interface OutboundDeliveredEvent extends BaseEvent {
  type: 'outbound.delivered';
  sourceLayer: 'dispatch';
  payload: OutboundDeliveredPayload;
}

// OutboundFailedEvent — published by OutboundGateway (dispatch layer) when a dispatched send
// fails (#2575). System subscribes for audit; dispatch for dispatcher-relay's outcome watcher.
export interface OutboundFailedEvent extends BaseEvent {
  type: 'outbound.failed';
  sourceLayer: 'dispatch';
  payload: OutboundFailedPayload;
}

export interface ExportDeliveredEvent extends BaseEvent {
  type: 'export.delivered';
  sourceLayer: 'execution';
  payload: ExportDeliveredPayload;
}

// OutboundBlockedEvent — published by the dispatch layer when the content filter
// intercepts and blocks an outbound message. Channel adapters subscribe to this so
// they can surface a failure signal to the user (e.g., "message could not be sent").
// System layer subscribes for audit logging and security monitoring.
export interface OutboundBlockedEvent extends BaseEvent {
  type: 'outbound.blocked';
  sourceLayer: 'dispatch';
  payload: OutboundBlockedPayload;
}

// OutboundJudgePayload — Stage-2 LLM audience-leak judge decision (#1911).
// Emitted for every outbound that reaches the Stage-2 decision point so a skip,
// pass, block, and fail-open/fail-closed delivery are distinguishable in audit_log
// without correlating llm.call rows or container logs.
export type OutboundJudgeOutcome =
  | 'judged_pass'
  | 'judged_block'
  | 'skipped_principal_sole'
  // A system notice addressed to the operator, whose job is Curia's own status (#2885).
  | 'skipped_operator_notice'
  // A reply addressed only to the principal and/or the operator (operator conversations design §8).
  | 'skipped_operator_sole'
  | 'failed_open'
  | 'failed_closed';

/** Machine-readable cause — keeps queries off free-text `reason`. */
export type OutboundJudgeReasonCode =
  | 'audience_leak'
  | 'unreachable'
  | 'unparseable';

interface OutboundJudgePayload {
  conversationId: string;
  channelId: string;
  /**
   * Stage-2 decision.
   * `failed_open` = unreachable/malformed + deliver (split/open).
   * `failed_closed` = unreachable + block (closed) — not a model verdict.
   */
  outcome: OutboundJudgeOutcome;
  /** Configured failMode at decision time (absent on a skip). */
  failMode?: 'split' | 'open' | 'closed';
  /** Stable discriminator for non-skip outcomes. Absent on a skip. */
  reasonCode?: OutboundJudgeReasonCode;
  /** Short non-sensitive reason (rule name / truncated cause). Never quotes body. */
  reason?: string;
}

// OutboundJudgeEvent — published by the dispatch-layer Stage-2 judge after each
// decision (including explicit skips). System layer gets it via write-ahead audit.
export interface OutboundJudgeEvent extends BaseEvent {
  type: 'outbound.judge';
  sourceLayer: 'dispatch';
  payload: OutboundJudgePayload;
}

// OutboundPiiRedactedEvent — published by the dispatch layer when PII is redacted from
// an outbound message before delivery. The message is still sent (with redacted content).
// No subscriber initially — event is available for future audit UI and alerting rules.
export interface OutboundPiiRedactedEvent extends BaseEvent {
  type: 'outbound.pii_redacted';
  sourceLayer: 'dispatch';
  payload: OutboundPiiRedactedPayload;
}

// OutboundSuppressedDuplicateEvent — published by the dispatch layer when handleAgentResponse
// would produce an outbound.message but the reply-lock flag is set (a human-facing reply skill
// already succeeded during the same task). Provides a full audit trail without triggering
// a duplicate send. See #847.
export interface OutboundSuppressedDuplicateEvent extends BaseEvent {
  type: 'outbound.suppressed_duplicate';
  sourceLayer: 'dispatch';
  payload: OutboundSuppressedDuplicatePayload;
}

// OutboundNoReplyEvent — published by the dispatch layer when handleAgentResponse honours
// the NO_REPLY sentinel instead of publishing outbound.message. System layer subscribes
// for audit logging. See #1732.
export interface OutboundNoReplyEvent extends BaseEvent {
  type: 'outbound.no_reply';
  sourceLayer: 'dispatch';
  payload: OutboundNoReplyPayload;
}

// OutboundNotificationEvent — published by the dispatch layer when a system-level principal
// notification needs to be sent (blocked-content alert, group-held alert, etc.).
// Channel adapters subscribe to route it through the outbound safety pipeline.
// System layer subscribes for audit logging and security monitoring.
export interface OutboundNotificationEvent extends BaseEvent {
  type: 'outbound.notification';
  sourceLayer: 'dispatch';
  payload: OutboundNotificationPayload;
}

// OutboundNotificationUndeliveredEvent — published by the dispatch layer when a system
// notification had no address to go to, so nothing reached anyone (#2710). System layer
// subscribes for the audit row; no channel adapter must ever see it, because there is no
// message in it to deliver.
export interface OutboundNotificationUndeliveredEvent extends BaseEvent {
  type: 'outbound.notification_undelivered';
  sourceLayer: 'dispatch';
  payload: OutboundNotificationUndeliveredPayload;
}

export interface ToolInvokeEvent extends BaseEvent {
  type: 'tool.invoke';
  sourceLayer: 'agent';
  payload: ToolInvokePayload;
}

export interface ToolResultEvent extends BaseEvent {
  type: 'tool.result';
  // sourceLayer is 'execution' because the result logically comes from the execution layer,
  // even though the agent layer publishes it on behalf (execution layer has no bus access in Phase 3).
  sourceLayer: 'execution';
  payload: ToolResultPayload;
}

export interface AgentErrorEvent extends BaseEvent {
  type: 'agent.error';
  sourceLayer: 'agent';
  payload: AgentErrorPayload;
}

export interface AgentDiscussEvent extends BaseEvent {
  type: 'agent.discuss';
  sourceLayer: 'agent';
  payload: AgentDiscussPayload;
}

// Contact events — emitted during contact resolution. Normally fired by the dispatch
// layer, but can also be emitted by the execution layer (e.g. contact-register skill
// for agents that read channels directly without going through the dispatcher).
// contact.resolved fires when a sender maps to a known contact; contact.unknown fires when no match is found.

export interface ContactResolvedEvent extends BaseEvent {
  type: 'contact.resolved';
  sourceLayer: 'dispatch' | 'execution';
  payload: ContactResolvedPayload;
}

export interface ContactUnknownEvent extends BaseEvent {
  type: 'contact.unknown';
  sourceLayer: 'dispatch';
  payload: ContactUnknownPayload;
}

export interface ContactDuplicateDetectedEvent extends BaseEvent {
  type: 'contact.duplicate_detected';
  sourceLayer: 'dispatch';
  payload: ContactDuplicateDetectedPayload;
}

export interface ContactMergedEvent extends BaseEvent {
  type: 'contact.merged';
  sourceLayer: 'dispatch';
  payload: ContactMergedPayload;
}

export interface ContactElevatedEvent extends BaseEvent {
  type: 'contact.elevated';
  sourceLayer: 'dispatch';
  payload: ContactElevatedPayload;
}

export interface MessageRejectedEvent extends BaseEvent {
  type: 'message.rejected';
  sourceLayer: 'dispatch';
  payload: MessageRejectedPayload;
}


// Memory events — emitted by the agent layer whenever the knowledge graph is written to or queried.
// These form the audit trail for memory operations (Phase 6).

export interface MemoryStoreEvent extends BaseEvent {
  type: 'memory.store';
  sourceLayer: 'agent';
  payload: MemoryStorePayload;
}

export interface MemoryQueryEvent extends BaseEvent {
  type: 'memory.query';
  sourceLayer: 'agent';
  payload: MemoryQueryPayload;
}

// memory.decay_warning — emitted by DreamEngine (system layer) when an important
// KG node is flagged for principal re-confirmation before archival (#280).
// "important" = high sensitivity (confidential/restricted) OR high edge-count (top p95, floor 5).
export interface MemoryDecayWarningPayload {
  nodeId: string;
  nodeType: NodeType;
  label: string;
  confidence: number;
  sensitivity: Sensitivity;
  edgeCount: number;
  /** Why this node was flagged as important. */
  reason: 'high_sensitivity' | 'high_connectivity' | 'both';
}

export interface MemoryDecayWarningEvent extends BaseEvent {
  type: 'memory.decay_warning';
  sourceLayer: 'system';
  payload: MemoryDecayWarningPayload;
}

export interface ScheduleCreatedEvent extends BaseEvent {
  type: 'schedule.created';
  sourceLayer: 'system';
  payload: ScheduleCreatedPayload;
}

export interface ScheduleFiredEvent extends BaseEvent {
  type: 'schedule.fired';
  sourceLayer: 'system';
  payload: ScheduleFiredPayload;
}

export interface ScheduleSuspendedEvent extends BaseEvent {
  type: 'schedule.suspended';
  sourceLayer: 'system';
  payload: ScheduleSuspendedPayload;
}

export interface ScheduleRecoveredEvent extends BaseEvent {
  type: 'schedule.recovered';
  sourceLayer: 'system';
  payload: ScheduleRecoveredPayload;
}

export interface ScheduleDriftPausedEvent extends BaseEvent {
  type: 'schedule.drift_paused';
  sourceLayer: 'system';
  payload: ScheduleDriftPausedPayload;
}

export interface ConfigChangeEvent extends BaseEvent {
  type: 'config.change';
  sourceLayer: 'system';
  payload: ConfigChangePayload;
}

export interface SystemRestartEvent extends BaseEvent {
  type: 'system.restart';
  sourceLayer: 'system';
  payload: SystemRestartPayload;
}

export interface OperatorSessionEvent extends BaseEvent {
  type: 'operator.session';
  sourceLayer: 'system';
  payload: OperatorSessionPayload;
}

export interface DocumentConsoleActionEvent extends BaseEvent {
  type: 'document.console_action';
  sourceLayer: 'system';
  payload: DocumentConsoleActionPayload;
}

export interface ActivitySummaryEvent extends BaseEvent {
  type: 'activity.summary';
  sourceLayer: 'system';
  payload: ActivitySummaryPayload;
}

export interface MinutesReadyEvent extends BaseEvent {
  type: 'minutes.ready';
  sourceLayer: 'system';
  payload: MinutesReadyPayload;
}

export interface MinutesPipelineFailedEvent extends BaseEvent {
  type: 'minutes.pipeline_failed';
  sourceLayer: 'system';
  payload: MinutesPipelineFailedPayload;
}

export interface KgNodesMergedEvent extends BaseEvent {
  type: 'kg.nodes_merged';
  sourceLayer: 'system';
  payload: KgNodesMergedPayload;
}

/**
 * Full redacted LLM I/O for the `llm_call_archive` table. Carried on
 * `llm.call` as a non-persisted top-level field — AuditLogger omits it from
 * `audit_log.payload` while still writing the side table (spec 10).
 */
export interface LlmCallArchiveContent {
  prompt: unknown;
  response: unknown;
  toolDefinitions?: unknown;
}

// LlmCallEvent — published by the agent layer after every LLM API call.
// parentEventId references the agent.task that triggered it.
export interface LlmCallEvent extends BaseEvent {
  type: 'llm.call';
  sourceLayer: 'agent';
  payload: LlmCallPayload;
  /**
   * Non-persisted archive payload. Not part of `payload` so AuditLogger can
   * omit it from the bus/`audit_log` JSON while still writing the side table.
   */
  archive?: LlmCallArchiveContent;
}

// LlmErrorEvent — published by TelemetryLlmProvider and AgentRuntime on every
// failed LLM call (response.type === 'error'). Used by HealthService to maintain
// the per-tier outcome tracker without making billed probe calls.
interface LlmErrorPayload {
  agentId: string;
  conversationId: string;
  /** Model that was requested — used by HealthService to reverse-map to a tier. */
  requestedModel: string;
  provider: string;
  errorType: string;
  parentEventId: string;
  /**
   * Set when the reasoning watchdog stopped the call and its forced attempt then
   * failed (`forcedOutcome: 'error'`, #2371); absent otherwise. Successful forced
   * attempts are recorded on llm.call instead.
   */
  reasoningWatchdog?: ReasoningWatchdogRecord;
}

export interface LlmErrorEvent extends BaseEvent {
  type: 'llm.error';
  sourceLayer: 'agent';
  payload: LlmErrorPayload;
}

export function createLlmError(
  payload: LlmErrorPayload,
): LlmErrorEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'llm.error',
    sourceLayer: 'agent',
    payload,
    parentEventId: payload.parentEventId,
  };
}

// ModelFallbackEngagedEvent — published when the primary tier model is unavailable
// and execution falls through to the fallback tier's model (#813).
export interface ModelFallbackEngagedEvent extends BaseEvent {
  type: 'model.fallback';
  sourceLayer: 'agent';
  payload: ModelFallbackEngagedPayload;
}

// EmbeddingCallPayload — emitted by EmbeddingService (OpenAI backend) after each
// successful embedding API call. Tracks model, token consumption, estimated cost,
// and latency. Allows embedding costs to appear in the same audit log as llm.call.
// sourceLayer 'system' because embeddings fire from infrastructure, not agent tasks.
// parentEventId is optional — embedding calls fire from KG/validator paths that
// don't always have a task event ID in scope.
interface EmbeddingCallPayload {
  /** Embedding model used — e.g. 'text-embedding-3-small'. */
  model: string;
  /** Token count from OpenAI API response usage.prompt_tokens. */
  inputTokens: number;
  /** Estimated cost in USD, computed at call time from model registry pricing. */
  estimatedCostUsd: number;
  /** Wall-clock latency for the API call in milliseconds. */
  latencyMs: number;
  /** Character count of the input text — diagnostic for oversized inputs. */
  inputTextLength: number;
}

export interface EmbeddingCallEvent extends BaseEvent {
  type: 'embedding.call';
  sourceLayer: 'system';
  payload: EmbeddingCallPayload;
}

// EmbeddingErrorEvent — published by the embedding backend on failure.
// Used by HealthService to track embedding service health.
// No parentEventId — embedding calls fire from KG/validator paths that
// don't always have an agent.task event ID in scope.
interface EmbeddingErrorPayload {
  model: string;
  errorType: string;
}

export interface EmbeddingErrorEvent extends BaseEvent {
  type: 'embedding.error';
  // sourceLayer 'system' because embedding errors fire from infrastructure paths
  // (same as EmbeddingCallEvent) — not from agent tasks.
  sourceLayer: 'system';
  payload: EmbeddingErrorPayload;
}

export function createEmbeddingError(
  payload: EmbeddingErrorPayload,
): EmbeddingErrorEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'embedding.error',
    sourceLayer: 'system',
    payload,
  };
}

// ContextBudgetEvent — published by the agent layer after assembling context for each LLM call.
// parentEventId references the agent.task that triggered it.
export interface ContextBudgetEvent extends BaseEvent {
  type: 'context.budget';
  sourceLayer: 'agent';
  payload: ContextBudgetPayload;
}

// SkillActivatedEvent — published by the agent layer when a skill's tools/instructions
// enter the turn (#2764). parentEventId is the agent.task.
export interface SkillActivatedEvent extends BaseEvent {
  type: 'skill.activated';
  sourceLayer: 'agent';
  payload: SkillActivatedPayload;
}

// IntentCheckedEvent — published by the system layer's intent check after a live principal
// turn has replied (#2765). parentEventId is the turn's taskEventId.
export interface IntentCheckedEvent extends BaseEvent {
  type: 'intent.checked';
  sourceLayer: 'system';
  payload: IntentCheckedPayload;
}

// HumanDecisionEvent — published by the dispatch layer when a human resolves an approval gate.
// parentEventId references the event (e.g., outbound.message, message.held) that triggered the gate.
export interface HumanDecisionEvent extends BaseEvent {
  type: 'human.decision';
  sourceLayer: 'dispatch';
  payload: HumanDecisionPayload;
}

// AuthorizationDecisionEvent — published when Gate-1 / AuthorizationService / Gate C decides.
// sourceLayer is 'dispatch' for contact-resolution auth checks, 'execution' for Gate C.
// parentEventId traces to the inbound.message (dispatch) or agent.task (execution) that triggered it.
export interface AuthorizationDecisionEvent extends BaseEvent {
  type: 'authorization.decision';
  sourceLayer: 'dispatch' | 'execution';
  payload: AuthorizationDecisionPayload;
}

// SecretAccessedEvent — published by the execution layer for every ctx.secret() call.
// Goes through the write-ahead audit logger like all bus events, giving a durable
// record of which skill accessed which secret without the value ever leaving the process.
export interface SecretAccessedEvent extends BaseEvent {
  type: 'secret.accessed';
  sourceLayer: 'execution';
  payload: SecretAccessedPayload;
}

// DelegationTimedOutEvent — published by the agent layer: the runtime owns the escalation
// decision and already holds the originating routing, and it stays database-free (spec 06
// Layer 3 containment) by handing persistence to a system-layer subscriber (#1799).
export interface DelegationTimedOutEvent extends BaseEvent {
  type: 'delegation.timed_out';
  sourceLayer: 'agent';
  payload: DelegationTimedOutPayload;
}

// DelegationLateResolvedEvent — published by the system layer (LateDelegationSubscriber /
// sweep) when a pending delegation handle is resolved (#1799).
export interface DelegationLateResolvedEvent extends BaseEvent {
  type: 'delegation.late_resolved';
  sourceLayer: 'system';
  payload: DelegationLateResolvedPayload;
}

// DelegationRequesterContextPayload — published by the agent runtime when a delegated
// specialist task renders (or drops) the harness identity block (#1859, ADR-045).
// Records the evidence the prompt was given so a past relay can be reconstructed
// from audit_log without replaying the prompt. parentEventId is the specialist
// agent.task id, which is also delegateEventId and taskId.
interface DelegationRequesterContextPayload {
  /** Specialist agent.task id — the delegation this evidence belongs to. */
  delegateEventId: string;
  /** Same id, so audit_log.task_id is populated. */
  taskId: string;
  agentId: string;
  conversationId: string;
  contactId: string | null;
  channel: string | null;
  systemRole: SystemRole | null;
  /** Null when no named tier was rendered. See tierPresent. */
  tier: ContactTier | null;
  /** True when the identity block included a tier line. */
  tierPresent: boolean;
  /**
   * True when the delegated-specialist addendum was inserted into the prompt.
   * False when the context budget dropped it.
   */
  delegatedAddendumApplied: boolean;
  /**
   * The requester was flagged as the operator (operator conversations design). Absent on rows
   * written before it existed.
   */
  isOperator?: boolean;
}

export interface DelegationRequesterContextEvent extends BaseEvent {
  type: 'delegation.requester_context';
  sourceLayer: 'agent';
  payload: DelegationRequesterContextPayload;
}

// DelegationPrincipalNotePayload — published by the agent runtime when a delegation-failure
// reply written for an outside sender also carried a note for the principal (#1990). The
// note is cut out of the reply, so this row is its record whether or not a review task
// was logged to carry it too. parentEventId is the coordinator's agent.task.
interface DelegationPrincipalNotePayload {
  agentId: string;
  conversationId: string;
  /** The agent the failed delegation went to. */
  targetAgent: string;
  /** The delegation failure reason ('timeout', 'blocked', …). */
  reason: string;
  /** The note, sanitized, on one line, bounded. Never shown to the sender. */
  note: string;
  /** Whether a review task was logged for this failure. */
  followUpLogged: boolean;
  /** The review task logged for this failure; null when none was logged (or its id was unreadable). */
  reviewTaskId: string | null;
  /** True when the note was also added to that review task. False when there was none, or the update failed. */
  addedToReviewTask: boolean;
  /** Whether the sender got the model's reply or the deterministic fallback. */
  replyVia: 'model' | 'fallback';
}

export interface DelegationPrincipalNoteEvent extends BaseEvent {
  type: 'delegation.principal_note';
  sourceLayer: 'agent';
  payload: DelegationPrincipalNotePayload;
}

// PrincipalReportPayload — an item for the principal's next digest (#2159): something Curia
// did on the principal's behalf, a notice (a note cut from a reply, a blocked send), or an
// approval waiting or expired. Recorded in audit_log only; ReportQueue reads it back for
// the digest and the weekly fallback. Never delivered on its own — the digest carries it.
export type PrincipalReportUrgency = 'digest' | 'now';
/** What produced the item. Agents use 'agent'; system paths name themselves. */
export type PrincipalReportSource =
  | 'agent'
  | 'principal_note'
  | 'blocked_content'
  | 'approval_pending'
  | 'approval_expired'
  | 'gate_proceeded'       // band gating let through an action the tier action table would have held (#2159)
  | 'sent_without_review'  // the judge was unavailable at 80+, so the send went out unreviewed (#2159)
  | 'claim_trimmed'        // no longer emitted (#2312: Curia never cuts text); kept for historical audit rows
  | 'relay_deferred'       // an outside contact used up their relay budget; the relay waits here (#1320)
  | 'principal_mailbox'    // Curia sent, or left as a draft, a reply from the principal's own mailbox on its own (#2474)
  | 'relay_failed';        // a relayed reply nobody approved was refused by the channel's provider (#2575)
export interface PrincipalReportPayload {
  /** One or two sentences, written for the principal. */
  summary: string;
  /** 'now' marks an item the principal was also pinged about directly. */
  urgency: PrincipalReportUrgency;
  source: PrincipalReportSource;
  /** The thread or task this concerns, when there is one. */
  conversationId?: string;
  /** e.g. a console task URL. */
  link?: string;
  /** The approval's short_ref, for approval_* items. */
  actionShortRef?: string;
}

export interface PrincipalReportEvent extends BaseEvent {
  type: 'principal.report';
  sourceLayer: 'dispatch' | 'system' | 'execution';
  payload: PrincipalReportPayload;
}

export interface SecretChangedEvent extends BaseEvent {
  type: 'secret.changed';
  sourceLayer: 'system';
  payload: SecretChangedPayload;
}

export interface PrincipalMailboxChangedEvent extends BaseEvent {
  type: 'principal_mailbox.changed';
  sourceLayer: 'system';
  payload: PrincipalMailboxChangedPayload;
}

export interface PrincipalMailboxConnectedEvent extends BaseEvent {
  type: 'principal_mailbox.connected';
  sourceLayer: 'system';
  payload: PrincipalMailboxConnectedPayload;
}

// PairingInvitationRedeemedEvent — published by the pairing route (trusted system infra) after a phone
// signs in with an invitation link (#2360), so a system subscriber can follow up once the phone is paired.
export interface PairingInvitationRedeemedEvent extends BaseEvent {
  type: 'pairing.invitation_redeemed';
  sourceLayer: 'system';
  payload: PairingInvitationRedeemedPayload;
}

// MailboxSignInFinishedEvent — published by the sign-in callback (trusted system infra) when a
// hosted sign-in ends (#2361). parentEventId traces to the originating agent.task. Never carries
// a grant id or an address.
export interface MailboxSignInFinishedEvent extends BaseEvent {
  type: 'mailbox_signin.finished';
  sourceLayer: 'system';
  payload: MailboxSignInFinishedPayload;
}

// SecretCapturedEvent — published by the capture endpoint (trusted system infra) when a
// one-time link is redeemed (#972). sourceLayer 'system' because the capture endpoint
// self-authorizes via the token and writes to the vault, like the scheduler emitting its
// own events. parentEventId traces to the originating agent.task. Never carries the value.
export interface SecretCapturedEvent extends BaseEvent {
  type: 'secret.captured';
  sourceLayer: 'system';
  payload: SecretCapturedPayload;
}

// CardUseRequestedEvent — published when a card-use request is filed (#1358). No card number.
export interface CardUseRequestedEvent extends BaseEvent {
  type: 'card_use.requested';
  sourceLayer: 'execution';
  payload: CardUseRequestedPayload;
}

// CardUseDecidedEvent — published when a card-use request resolves (#1358). Task 6's
// subscriber resumes the originating conversation from it.
export interface CardUseDecidedEvent extends BaseEvent {
  type: 'card_use.decided';
  sourceLayer: 'execution';
  payload: CardUseDecidedPayload;
}

// AutonomyToolBlockedEvent — execution layer blocked a skill invocation
// due to insufficient autonomy score.
export interface AutonomyToolBlockedEvent extends BaseEvent {
  type: 'autonomy.tool_blocked';
  sourceLayer: 'execution';
  payload: AutonomySkillBlockedPayload;
}

// AutonomySendBlockedEvent — outbound gateway blocked a send due to
// insufficient autonomy score (< 70).
export interface AutonomySendBlockedEvent extends BaseEvent {
  type: 'autonomy.send_blocked';
  sourceLayer: 'dispatch';
  payload: AutonomySendBlockedPayload;
}

// AutonomyRelayDeferredEvent — the gateway held a relay to the principal for the digest
// because its outside originator was over the relay budget (#1320).
export interface AutonomyRelayDeferredEvent extends BaseEvent {
  type: 'autonomy.relay_deferred';
  sourceLayer: 'dispatch';
  payload: AutonomyRelayDeferredPayload;
}

interface ConversationCheckpointPayload {
  conversationId: string;
  agentId: string;
  channelId: string;
  /** ISO timestamp — turns created after this point are included. Empty string on first checkpoint. */
  since: string;
  /** ISO timestamp of the newest turn in this batch. Used as the new watermark value
   *  in conversation_checkpoints.last_checkpoint_at; avoids advancing the watermark past
   *  turns that arrived between the DB read and the upsert. */
  through: string;
  /** Ordered chronologically (oldest first). Contains only turns since `since`. */
  turns: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface ConversationCheckpointEvent extends BaseEvent {
  type: 'conversation.checkpoint';
  sourceLayer: 'dispatch';
  payload: ConversationCheckpointPayload;
}

// CheckpointExtractionSkippedPayload — emitted by the checkpoint processor when
// extract-facts / extract-relationships are skipped due to untrusted sender policy (#1290).
interface CheckpointExtractionSkippedPayload {
  conversationId: string;
  agentId: string;
  channelId: string;
  channelTrust: TrustLevel;
  firstExternalTier: ContactTier | null;
  skills: string[];
  reason: 'untrusted_sender';
}

export interface CheckpointExtractionSkippedEvent extends BaseEvent {
  type: 'checkpoint.extraction_skipped';
  sourceLayer: 'system';
  payload: CheckpointExtractionSkippedPayload;
}

// Task lifecycle events — emitted by TaskRepo (execution layer).
export interface TaskCreatedEvent extends BaseEvent {
  type: 'task.created';
  sourceLayer: 'execution';
  payload: TaskCreatedPayload;
}

export interface TaskUpdatedEvent extends BaseEvent {
  type: 'task.updated';
  sourceLayer: 'execution';
  payload: TaskUpdatedPayload;
}

export interface TaskCompletedEvent extends BaseEvent {
  type: 'task.completed';
  sourceLayer: 'execution';
  payload: TaskCompletedPayload;
}


export interface TaskResumableThroughputEvent extends BaseEvent {
  type: 'task.resumable_throughput';
  sourceLayer: 'system';
  payload: TaskResumableThroughputPayload;
}

interface VoiceSessionStartedPayload {
  sessionId: string;
  conversationId: string;
  livekitRoom: string;
}

export interface VoiceSessionStartedEvent extends BaseEvent {
  type: 'voice.session.started';
  sourceLayer: 'channel';
  payload: VoiceSessionStartedPayload;
}

/**
 * Turn-taking counts for one voice session (#2240), so the fragment rate can be
 * compared across deploys from audit_log. Absent when no runtime owned the session.
 * `utterances` = `turns` + `joinedUtterances`, less any utterance the caller was
 * still finishing at hang-up or that exceeded the size cap.
 */
export interface VoiceSessionTurnStats {
  /** Speech-to-text end-of-speech signals that carried words. */
  utterances: number;
  /**
   * User turns that reached an outcome — a reply, an error, or a hang-up. A turn
   * cancelled before any audio and carried into the next one is not counted.
   */
  turns: number;
  /** Assistant turns (or user-turn preambles) cancelled because the caller spoke over them. */
  bargeInCancels: number;
  /** Utterances folded into another utterance's turn instead of reaching their own outcome. */
  joinedUtterances: number;
  /**
   * Replies that said something was done or sent in a turn that called no tool (#2428).
   * Nothing on a call can act without a tool, so each one is very likely false.
   */
  unbackedCompletionClaims: number;
}

interface VoiceSessionEndedPayload {
  sessionId: string;
  conversationId: string;
  reason: string;
  durationMs?: number;
  turnStats?: VoiceSessionTurnStats;
}

export interface VoiceSessionEndedEvent extends BaseEvent {
  type: 'voice.session.ended';
  sourceLayer: 'channel';
  payload: VoiceSessionEndedPayload;
}

// ChannelPollEvent — emitted by EmailAdapter after each successful Nylas poll cycle.
// Provides an observable heartbeat: if channel.poll stops appearing in the audit log,
// the adapter has stalled. One event per poll regardless of whether messages were found.
interface ChannelPollPayload {
  accountId: string;
  /** Channel identifier — always 'email' for this event. */
  channel: 'email';
  /**
   * Messages returned by Nylas this cycle.
   * `fetched = processed + sum(skipped)`. Mail left for a later poll is
   * `skipped.deferred`, so a write-ahead retry or a mid-poll stop still
   * satisfies the equality.
   */
  fetched: number;
  /**
   * Messages whose `inbound.message` write-ahead succeeded this cycle,
   * including ones still queued for a free slot. Subscriber delivery is not
   * awaited. A later delivery failure is logged and stays in this count; it
   * is not moved into `skipped.failed` (#2254).
   * `fetched = processed + sum(skipped)`.
   */
  processed: number;
  /** Per-filter skip breakdown. */
  skipped: {
    sent_folder: number;
    recently_sent: number;
    self: number;
    excluded: number;
    /**
     * Threw before handoff and will not be retried (conversion, contact
     * extraction, or write-ahead past its retry budget).
     */
    failed: number;
    /**
     * Left for a later poll: the message whose write-ahead will be retried,
     * the unvisited tail behind it, or mail this poll dropped because the
     * adapter had stopped.
     */
    deferred: number;
    /**
     * Already written ahead in this process (replay, or an earlier poll).
     * Counted so the watermark can move past it without delivering it again.
     */
    already_staged: number;
  };
  /** High-water mark value (epoch seconds) after this poll cycle. */
  lastSeenAt: number;
  /** Wall-clock time from fetch start through handoff, in milliseconds. Not the agent turn (#2254). */
  durationMs: number;
}

export interface ChannelPollEvent extends BaseEvent {
  type: 'channel.poll';
  sourceLayer: 'channel';
  payload: ChannelPollPayload;
}

// ChannelStalledEvent — emitted by EmailAdapter when no successful poll has completed
// within 5 × pollingIntervalMs. Fired at most once per adapter lifecycle (until restart).
// No self-heal — surfacing the stall is the fix.
interface ChannelStalledPayload {
  accountId: string;
  /** Channel identifier — always 'email' for this event. */
  channel: 'email';
  /** Epoch ms of the last successful poll, or null if the adapter never completed a poll. */
  lastSuccessfulPollAt: number | null;
  /** The stall threshold that was exceeded: 5 × pollingIntervalMs. */
  stallThresholdMs: number;
}

export interface ChannelStalledEvent extends BaseEvent {
  type: 'channel.stalled';
  sourceLayer: 'channel';
  payload: ChannelStalledPayload;
}

// ChannelDisconnectedEvent — adapter lost its transport and cannot deliver (#1380).
interface ChannelDisconnectedPayload {
  /** Channel name (e.g. 'signal'). */
  channel: string;
  /** Optional human-readable reason for operators. */
  reason?: string;
}

export interface ChannelDisconnectedEvent extends BaseEvent {
  type: 'channel.disconnected';
  sourceLayer: 'channel';
  payload: ChannelDisconnectedPayload;
}

// ChannelReconnectEvent — adapter transport is live again; flush outbound_queue (#1380).
interface ChannelReconnectPayload {
  /** Channel name (e.g. 'signal'). */
  channel: string;
}

export interface ChannelReconnectEvent extends BaseEvent {
  type: 'channel.reconnect';
  sourceLayer: 'channel';
  payload: ChannelReconnectPayload;
}

export type BusEvent =
  | InboundMessageEvent
  | InboundReactionEvent
  | AgentTaskEvent
  | AgentTaskInputInjectedEvent
  | AgentResponseEvent
  | OutboundMessageEvent
  | ToolInvokeEvent
  | ToolResultEvent
  | AgentErrorEvent          // Error recovery: structured error events for audit and user notification
  | AgentDiscussEvent        // Bullpen: inter-agent discussion message
  | MemoryStoreEvent      // Phase 6: knowledge graph write audit
  | MemoryQueryEvent      // Phase 6: knowledge graph read audit
  | MemoryDecayWarningEvent  // #280: DreamEngine flags important node for principal re-confirmation
  | ContactResolvedEvent  // Contacts Phase A: sender matched to a known contact
  | ContactUnknownEvent   // Contacts Phase A: sender has no contact record
  | ContactDuplicateDetectedEvent   // Dedup: new contact matches an existing one
  | ContactMergedEvent              // Dedup: two contacts have been merged
  | ContactElevatedEvent            // #951: automatic tier elevation from unknown → known
  | MessageRejectedEvent  // Unknown sender policy: message rejected, signals HTTP adapter to return 403
  | OutboundBlockedEvent  // Outbound content filter: message blocked before delivery (#38)
  | OutboundJudgeEvent    // Stage-2 LLM judge decision (pass/block/skip/failed_open|closed) (#1911)
  | OutboundDeliveredEvent // Outbound delivery: wire-level send succeeded (#729)
  | OutboundFailedEvent    // Outbound delivery: the provider refused a dispatched send (#2575)
  | ExportDeliveredEvent   // MCP bulk export: Drive/Sheets record export succeeded (#201)
  | OutboundPiiRedactedEvent // Outbound PII redaction: PII scrubbed before delivery (#249)
  | OutboundSuppressedDuplicateEvent  // #847: duplicate reply suppressed by reply-lock
  | OutboundNoReplyEvent              // #1732: agent declined to reply (NO_REPLY sentinel)
  | OutboundNotificationEvent // System notifications routed through safety pipeline (#206)
  | OutboundNotificationUndeliveredEvent // A system notification had no address; audit only (#2710)
  | ScheduleCreatedEvent   // Scheduler: job created
  | ScheduleFiredEvent     // Scheduler: job fired
  | ScheduleSuspendedEvent   // Scheduler: job auto-suspended
  | ScheduleRecoveredEvent   // Scheduler: stuck job auto-recovered
  | ScheduleDriftPausedEvent  // Scheduler: job paused due to intent drift detection
  | ConfigChangeEvent        // System: config object changed (office identity, etc.)
  | SystemRestartEvent       // System: operator-initiated process restart (#1765)
  | OperatorSessionEvent     // System: console session paired, revoked, or ended (#2341)
  | DocumentConsoleActionEvent // System: principal edited the document store from the console (#1822)
  | KgNodesMergedEvent       // Console: two knowledge-graph nodes merged (#2233)
  | ActivitySummaryEvent     // System: one-line summary of a finished conversational job (#2251)
  | MinutesReadyEvent        // System: a call's minutes are written (#2322)
  | MinutesPipelineFailedEvent // System: meeting transcript, minutes, settle, or structuring failed (#2322)
  | ConversationCheckpointEvent // Checkpoint pipeline: Dispatch fires after inactivity window
  | CheckpointExtractionSkippedEvent // Checkpoint pipeline: KG extraction skipped for trust policy (#1290)
  | LlmCallEvent             // Spec 10: LLM API call provenance (model, tokens, cost, hashes)
  | LlmErrorEvent            // #434: failed LLM call — used by HealthService for tier health tracking
  | ModelFallbackEngagedEvent  // #813: primary tier model unavailable, routing to fallback tier
  | ContextBudgetEvent        // #24: context budget utilization per LLM call
  | SkillActivatedEvent       // #2764: skill body + tools entered the turn (by path)
  | IntentCheckedEvent        // #2765: after-the-turn intent labels for a live principal turn
  | HumanDecisionEvent       // Spec 10: human-in-the-loop decision record (approve/deny/etc.)
  | AuthorizationDecisionEvent // Spec 09 / #1379: authorization gate allow/deny/escalate audit
  | SecretAccessedEvent      // Spec 06: secrets isolation audit trail (name only, never value)
  | SecretChangedEvent       // #2453: console set/delete of a vault secret (name only, never value)
  | PrincipalMailboxChangedEvent // #2475: console add/relabel/default/grant/remove of a principal mailbox
  | PrincipalMailboxConnectedEvent // #2361: a mailbox connected through Hosted Auth (id only)
  | PairingInvitationRedeemedEvent // #2360: a phone redeemed the invitation link (id + device name)
  | MailboxSignInFinishedEvent // #2361: a hosted sign-in ended (outcome + routing, never a grant id)
  | SecretCapturedEvent      // #972: one-time capture link redeemed (name/routing only, never value)
  | CardUseRequestedEvent    // #1358: saved-card use requested (brand/last4/site/amount, never the number)
  | CardUseDecidedEvent      // #1358: saved-card use approved, denied or expired
  | DelegationTimedOutEvent     // #1799: delegate wait timed out, specialist possibly still running
  | DelegationLateResolvedEvent // #1799: a late specialist response was delivered, recorded, or lost
  | DelegationRequesterContextEvent // #1859: identity evidence rendered into a delegated specialist prompt
  | DelegationPrincipalNoteEvent // #1990: a sender reply's note for the principal, kept out of the reply
  | PrincipalReportEvent     // #2159: an item for the principal's digest (report queue)
  | AutonomyToolBlockedEvent  // Autonomy Phase 2: skill blocked by action_risk gate
  | AutonomySendBlockedEvent   // Autonomy Phase 2: outbound send blocked by score < 70 gate
  | AutonomyRelayDeferredEvent // #1320: a relay to the principal went to the digest (relay budget)
  | EmbeddingCallEvent         // #654: embedding API call cost telemetry
  | EmbeddingErrorEvent        // #434: failed embedding call — used by HealthService for health tracking
  | TaskCreatedEvent           // Tasks v1: task created via task-create skill (#835)
  | TaskUpdatedEvent           // Tasks v1: task fields updated via task-update skill (#835)
  | TaskCompletedEvent         // Tasks v1: task set to done via task-complete skill (#835)
  | TaskResumableThroughputEvent // #1264: resumable pause throughput telemetry
  | VoiceSessionStartedEvent    // #1414: voice channel session lifecycle
  | VoiceSessionEndedEvent      // #1414: voice channel session lifecycle
  | ChannelPollEvent           // #846: email adapter poll heartbeat (one per cycle)
  | ChannelStalledEvent        // #846: email adapter stall detection (fire-once per lifecycle)
  | ChannelDisconnectedEvent   // #1380: channel transport lost
  | ChannelReconnectEvent;     // #1380: channel transport restored — flush outbound queue

// Convenience alias for use in handler maps / switch statements.
export type EventType = BusEvent['type'];

// -- Factory functions --
// Factories assign UUIDs and timestamps so callers never need to provide them.

export function createInboundMessage(
  payload: InboundMessagePayload,
  parentEventId?: string,
): InboundMessageEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'inbound.message',
    sourceLayer: 'channel',
    payload,
    parentEventId,
  };
}

export function createInboundReaction(
  payload: InboundReactionPayload,
  parentEventId?: string,
): InboundReactionEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'inbound.reaction',
    sourceLayer: 'channel',
    payload,
    parentEventId,
  };
}

export function createAgentTask(
  // parentEventId is required for agent.task — every task must trace back to a trigger event.
  payload: AgentTaskPayload & { parentEventId: string },
): AgentTaskEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'agent.task',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createAgentTaskInputInjected(
  payload: AgentTaskInputInjectedPayload,
): AgentTaskInputInjectedEvent {
  if (!isInjectionDrainPoint(payload.drainPoint)) {
    throw new Error('agent.task.input_injected: invalid drainPoint');
  }
  for (const field of ['hostTaskEventId', 'inboundEventId', 'conversationId', 'agentId', 'senderContactId'] as const) {
    // A non-string with a `.length` (an object carrying message text) must
    // not be copied onto the audit event.
    if (typeof payload[field] !== 'string' || payload[field].length === 0) {
      throw new Error(`agent.task.input_injected: ${field} is required`);
    }
  }
  // Copy field by field. A caller that spreads a wider object (a message,
  // a task payload) must not be able to put that text on the audit event.
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'agent.task.input_injected',
    sourceLayer: 'agent',
    payload: {
      hostTaskEventId: payload.hostTaskEventId,
      inboundEventId: payload.inboundEventId,
      conversationId: payload.conversationId,
      agentId: payload.agentId,
      drainPoint: payload.drainPoint,
      senderContactId: payload.senderContactId,
    },
    parentEventId: payload.inboundEventId,
  };
}

export function createAgentResponse(
  // parentEventId is required — responses must reference the task that prompted them.
  payload: AgentResponsePayload & { parentEventId: string },
): AgentResponseEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'agent.response',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundMessage(
  // parentEventId is required — outbound messages must trace back to the response that generated them.
  payload: OutboundMessagePayload & { parentEventId: string },
): OutboundMessageEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.message',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundDelivered(
  // parentEventId is optional — dispatcher-routed sends pass the
  // outbound.message event ID; skill-invoked sends omit it (the taskEventId
  // field in the payload preserves the audit chain).
  payload: OutboundDeliveredPayload & { parentEventId?: string },
): OutboundDeliveredEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.delivered',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundFailed(
  // parentEventId as for createOutboundDelivered: the outbound.message id on a dispatcher route.
  payload: OutboundFailedPayload & { parentEventId?: string },
): OutboundFailedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.failed',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createExportDelivered(
  payload: ExportDeliveredPayload & { parentEventId?: string },
): ExportDeliveredEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'export.delivered',
    sourceLayer: 'execution',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundBlocked(
  // parentEventId is required — every blocked event must trace back to the agent.response that was intercepted.
  payload: OutboundBlockedPayload & { parentEventId: string },
): OutboundBlockedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.blocked',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundJudge(
  // parentEventId is optional — skill-invoked sends may lack a dispatch parent;
  // conversationId + channelId in the payload still correlate the decision.
  payload: OutboundJudgePayload & { parentEventId?: string },
): OutboundJudgeEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.judge',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundPiiRedacted(
  // parentEventId is optional — PII redaction events may trace back to the outbound.message
  // that triggered the redaction, but this link is advisory rather than required.
  payload: OutboundPiiRedactedPayload & { parentEventId?: string },
): OutboundPiiRedactedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.pii_redacted',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundSuppressedDuplicate(
  // parentEventId is required — suppression must trace back to the agent.response that was
  // suppressed, mirroring the causal position outbound.message would have occupied.
  payload: OutboundSuppressedDuplicatePayload & { parentEventId: string },
): OutboundSuppressedDuplicateEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.suppressed_duplicate',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundNoReply(
  // parentEventId is required — the no-reply occupies the same causal slot outbound.message
  // would have, tracing back to the agent.response that declined delivery. See #1732.
  payload: OutboundNoReplyPayload & { parentEventId: string },
): OutboundNoReplyEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.no_reply',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundNotification(
  // parentEventId is optional — blocked_content notifications should pass the outbound.blocked
  // event's ID for traceability; other notification types may omit it.
  payload: OutboundNotificationPayload & { parentEventId?: string },
): OutboundNotificationEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.notification',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createOutboundNotificationUndelivered(
  payload: OutboundNotificationUndeliveredPayload,
  parentEventId?: string,
): OutboundNotificationUndeliveredEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'outbound.notification_undelivered',
    sourceLayer: 'dispatch',
    payload,
    parentEventId,
  };
}

export function createToolInvoke(
  // parentEventId is required — every skill invocation must trace back to the agent.task that triggered it.
  payload: ToolInvokePayload & { parentEventId: string },
): ToolInvokeEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'tool.invoke',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createToolResult(
  // parentEventId is required — results must reference the tool.invoke event they respond to.
  payload: ToolResultPayload & { parentEventId: string },
): ToolResultEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'tool.result',
    sourceLayer: 'execution',
    payload: rest,
    parentEventId,
  };
}

export function createAgentError(
  // parentEventId is required — error events must trace back to the task that triggered them.
  payload: AgentErrorPayload & { parentEventId: string },
): AgentErrorEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'agent.error',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createAgentDiscuss(
  // parentEventId is required — every discuss event must trace back to the agent.task that triggered it.
  payload: AgentDiscussPayload & { parentEventId: string },
): AgentDiscussEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'agent.discuss',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createMemoryStore(
  // parentEventId is required — every memory write must trace back to the agent.task that triggered it.
  payload: MemoryStorePayload & { parentEventId: string },
): MemoryStoreEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'memory.store',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createMemoryQuery(
  // parentEventId is required — every memory read must trace back to the agent.task that triggered it.
  payload: MemoryQueryPayload & { parentEventId: string },
): MemoryQueryEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'memory.query',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createMemoryDecayWarning(
  payload: MemoryDecayWarningPayload & { parentEventId?: string },
): MemoryDecayWarningEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'memory.decay_warning',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createContactResolved(
  // parentEventId is required — every resolution must trace back to the triggering event.
  // sourceLayer defaults to 'dispatch' for the normal pipeline; pass 'execution' when
  // emitting from a skill (e.g. contact-register for agents that bypass the dispatcher).
  payload: ContactResolvedPayload & { parentEventId: string; sourceLayer?: 'dispatch' | 'execution' },
): ContactResolvedEvent {
  const { parentEventId, sourceLayer = 'dispatch', ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'contact.resolved',
    sourceLayer,
    payload: rest,
    parentEventId,
  };
}

export function createContactUnknown(
  // parentEventId is required — unknown-contact signals must trace back to the inbound event.
  payload: ContactUnknownPayload & { parentEventId: string },
): ContactUnknownEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'contact.unknown',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createContactDuplicateDetected(
  payload: ContactDuplicateDetectedPayload & { parentEventId?: string },
): ContactDuplicateDetectedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'contact.duplicate_detected',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createContactMerged(
  payload: ContactMergedPayload & { parentEventId?: string },
): ContactMergedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'contact.merged',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createContactElevated(
  payload: ContactElevatedPayload & { parentEventId?: string },
): ContactElevatedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'contact.elevated',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createMessageRejected(
  // parentEventId is required — rejection events must trace back to the inbound event.
  payload: MessageRejectedPayload & { parentEventId: string },
): MessageRejectedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'message.rejected',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createScheduleCreated(
  payload: ScheduleCreatedPayload & { parentEventId?: string },
): ScheduleCreatedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'schedule.created',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createScheduleFired(
  payload: ScheduleFiredPayload & { parentEventId?: string },
): ScheduleFiredEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'schedule.fired',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createScheduleSuspended(
  payload: ScheduleSuspendedPayload & { parentEventId?: string },
): ScheduleSuspendedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'schedule.suspended',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createScheduleRecovered(
  payload: ScheduleRecoveredPayload & { parentEventId?: string },
): ScheduleRecoveredEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'schedule.recovered',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createScheduleDriftPaused(
  payload: ScheduleDriftPausedPayload & { parentEventId?: string },
): ScheduleDriftPausedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'schedule.drift_paused',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createConfigChange(
  payload: ConfigChangePayload & { parentEventId?: string },
): ConfigChangeEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'config.change',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createConversationCheckpoint(
  payload: ConversationCheckpointPayload,
): ConversationCheckpointEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    sourceLayer: 'dispatch',
    type: 'conversation.checkpoint',
    payload,
  };
}

export function createCheckpointExtractionSkipped(
  payload: CheckpointExtractionSkippedPayload,
): CheckpointExtractionSkippedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    sourceLayer: 'system',
    type: 'checkpoint.extraction_skipped',
    payload,
  };
}

export function createLlmCall(
  // parentEventId is required — every LLM call must trace back to the agent.task that triggered it.
  // archive is optional and never persists into audit_log.payload.
  payload: LlmCallPayload & { parentEventId: string; archive?: LlmCallArchiveContent },
): LlmCallEvent {
  const { parentEventId, archive, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'llm.call',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
    ...(archive !== undefined ? { archive } : {}),
  };
}

export function createModelFallbackEngaged(
  payload: ModelFallbackEngagedPayload & { parentEventId: string },
): ModelFallbackEngagedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'model.fallback',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createContextBudget(
  payload: ContextBudgetPayload & { parentEventId: string },
): ContextBudgetEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'context.budget',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createSkillActivated(
  payload: SkillActivatedPayload & { parentEventId: string },
): SkillActivatedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'skill.activated',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createIntentChecked(payload: IntentCheckedPayload): IntentCheckedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'intent.checked',
    sourceLayer: 'system',
    payload,
    parentEventId: payload.taskEventId,
  };
}

export function createHumanDecision(
  // parentEventId is required — every decision must trace back to the event that triggered the gate.
  payload: HumanDecisionPayload & { parentEventId: string },
): HumanDecisionEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'human.decision',
    sourceLayer: 'dispatch',
    payload: rest,
    parentEventId,
  };
}

export function createAuthorizationDecision(
  // parentEventId traces to inbound.message (dispatch) or agent.task (execution).
  // sourceLayer defaults to 'dispatch'; pass 'execution' for Gate C.
  payload: AuthorizationDecisionPayload & {
    parentEventId?: string;
    sourceLayer?: 'dispatch' | 'execution';
  },
): AuthorizationDecisionEvent {
  const { parentEventId, sourceLayer = 'dispatch', ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'authorization.decision',
    sourceLayer,
    payload: rest,
    parentEventId,
  };
}

export function createSecretAccessed(
  payload: SecretAccessedPayload,
  parentEventId?: string,
): SecretAccessedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'secret.accessed',
    sourceLayer: 'execution',
    payload,
    parentEventId,
  };
}

export function createSecretChanged(payload: SecretChangedPayload): SecretChangedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'secret.changed',
    sourceLayer: 'system',
    payload,
  };
}

export function createPrincipalMailboxChanged(payload: PrincipalMailboxChangedPayload): PrincipalMailboxChangedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'principal_mailbox.changed',
    sourceLayer: 'system',
    payload,
  };
}

export function createPrincipalMailboxConnected(
  payload: PrincipalMailboxConnectedPayload,
  parentEventId?: string,
): PrincipalMailboxConnectedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'principal_mailbox.connected',
    sourceLayer: 'system',
    payload,
    parentEventId,
  };
}

export function createPairingInvitationRedeemed(
  payload: PairingInvitationRedeemedPayload,
  parentEventId?: string,
): PairingInvitationRedeemedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'pairing.invitation_redeemed',
    sourceLayer: 'system',
    payload,
    parentEventId,
  };
}

export function createMailboxSignInFinished(
  payload: MailboxSignInFinishedPayload,
  parentEventId?: string,
): MailboxSignInFinishedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'mailbox_signin.finished',
    sourceLayer: 'system',
    payload,
    parentEventId,
  };
}

export function createSecretCaptured(
  payload: SecretCapturedPayload,
  parentEventId?: string,
): SecretCapturedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'secret.captured',
    sourceLayer: 'system',
    payload,
    parentEventId,
  };
}

export function createCardUseRequested(
  payload: CardUseRequestedPayload,
  parentEventId?: string,
): CardUseRequestedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'card_use.requested',
    sourceLayer: 'execution',
    payload,
    parentEventId,
  };
}

export function createCardUseDecided(
  payload: CardUseDecidedPayload,
  parentEventId?: string,
): CardUseDecidedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'card_use.decided',
    sourceLayer: 'execution',
    payload,
    parentEventId,
  };
}

export function createDelegationTimedOut(
  payload: DelegationTimedOutPayload,
  parentEventId?: string,
): DelegationTimedOutEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'delegation.timed_out',
    sourceLayer: 'agent',
    payload: {
      ...payload,
      cause: payload.cause ?? 'wait_timeout',
    },
    parentEventId,
  };
}

export function createDelegationLateResolved(
  payload: DelegationLateResolvedPayload,
  parentEventId?: string,
): DelegationLateResolvedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'delegation.late_resolved',
    sourceLayer: 'system',
    payload,
    parentEventId,
  };
}

export function createDelegationRequesterContext(
  // parentEventId is the specialist agent.task — the delegation being attested.
  payload: DelegationRequesterContextPayload & { parentEventId: string },
): DelegationRequesterContextEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'delegation.requester_context',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createDelegationPrincipalNote(
  // parentEventId is the coordinator's agent.task — the turn whose reply carried the note.
  payload: DelegationPrincipalNotePayload & { parentEventId: string },
): DelegationPrincipalNoteEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'delegation.principal_note',
    sourceLayer: 'agent',
    payload: rest,
    parentEventId,
  };
}

export function createPrincipalReport(
  // sourceLayer is the publishing layer: dispatch for the dispatcher, gateway and report
  // tools; system for interval jobs such as the approval expiry sweep; execution for Gate C
  // under band gating (#2159).
  payload: PrincipalReportPayload & { parentEventId: string; sourceLayer: 'dispatch' | 'system' | 'execution' },
): PrincipalReportEvent {
  const { parentEventId, sourceLayer, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'principal.report',
    sourceLayer,
    payload: rest,
    parentEventId,
  };
}

export function createAutonomySkillBlocked(
  payload: AutonomySkillBlockedPayload,
  parentEventId?: string,
): AutonomyToolBlockedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'autonomy.tool_blocked',
    sourceLayer: 'execution',
    payload,
    parentEventId,
  };
}

export function createAutonomySendBlocked(
  payload: AutonomySendBlockedPayload,
  parentEventId?: string,
): AutonomySendBlockedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'autonomy.send_blocked',
    sourceLayer: 'dispatch',
    payload,
    parentEventId,
  };
}

export function createAutonomyRelayDeferred(
  payload: AutonomyRelayDeferredPayload,
  parentEventId?: string,
): AutonomyRelayDeferredEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'autonomy.relay_deferred',
    sourceLayer: 'dispatch',
    payload,
    parentEventId,
  };
}

export function createEmbeddingCall(
  // parentEventId is optional — embedding calls fire from KG/validator paths that
  // don't always have an agent.task event ID in scope.
  payload: EmbeddingCallPayload & { parentEventId?: string },
): EmbeddingCallEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'embedding.call',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createTaskCreated(
  payload: TaskCreatedPayload & { parentEventId?: string },
): TaskCreatedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'task.created',
    sourceLayer: 'execution',
    payload: rest,
    parentEventId,
  };
}

export function createTaskUpdated(
  payload: TaskUpdatedPayload & { parentEventId?: string },
): TaskUpdatedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'task.updated',
    sourceLayer: 'execution',
    payload: rest,
    parentEventId,
  };
}

export function createTaskCompleted(
  payload: TaskCompletedPayload & { parentEventId?: string },
): TaskCompletedEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'task.completed',
    sourceLayer: 'execution',
    payload: rest,
    parentEventId,
  };
}

export function createTaskResumableThroughput(
  payload: TaskResumableThroughputPayload & { parentEventId?: string },
): TaskResumableThroughputEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'task.resumable_throughput',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createVoiceSessionStarted(payload: VoiceSessionStartedPayload): VoiceSessionStartedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'voice.session.started',
    sourceLayer: 'channel',
    payload,
  };
}

export function createVoiceSessionEnded(payload: VoiceSessionEndedPayload): VoiceSessionEndedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'voice.session.ended',
    sourceLayer: 'channel',
    payload,
  };
}

export function createChannelPoll(payload: ChannelPollPayload): ChannelPollEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'channel.poll',
    sourceLayer: 'channel',
    payload,
  };
}

export function createChannelStalled(payload: ChannelStalledPayload): ChannelStalledEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'channel.stalled',
    sourceLayer: 'channel',
    payload,
  };
}

export function createChannelDisconnected(
  payload: ChannelDisconnectedPayload,
): ChannelDisconnectedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'channel.disconnected',
    sourceLayer: 'channel',
    payload,
  };
}

export function createChannelReconnect(payload: ChannelReconnectPayload): ChannelReconnectEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'channel.reconnect',
    sourceLayer: 'channel',
    payload,
  };
}

export function createSystemRestart(payload: SystemRestartPayload): SystemRestartEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'system.restart',
    sourceLayer: 'system',
    payload,
  };
}

export function createOperatorSession(payload: OperatorSessionPayload): OperatorSessionEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'operator.session',
    sourceLayer: 'system',
    payload,
  };
}

export function createDocumentConsoleAction(payload: DocumentConsoleActionPayload): DocumentConsoleActionEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'document.console_action',
    sourceLayer: 'system',
    payload,
  };
}

export function createActivitySummary(
  payload: ActivitySummaryPayload & { parentEventId: string },
): ActivitySummaryEvent {
  const { parentEventId, ...rest } = payload;
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'activity.summary',
    sourceLayer: 'system',
    payload: rest,
    parentEventId,
  };
}

export function createMinutesReady(payload: MinutesReadyPayload): MinutesReadyEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'minutes.ready',
    sourceLayer: 'system',
    payload,
  };
}

export function createMinutesPipelineFailed(payload: MinutesPipelineFailedPayload): MinutesPipelineFailedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'minutes.pipeline_failed',
    sourceLayer: 'system',
    payload,
  };
}

export function createKgNodesMerged(payload: KgNodesMergedPayload): KgNodesMergedEvent {
  return {
    id: randomUUID(),
    timestamp: new Date(),
    type: 'kg.nodes_merged',
    sourceLayer: 'system',
    payload,
  };
}

