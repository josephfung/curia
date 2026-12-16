// outbound-gateway.ts — single choke-point for all outbound external communication.
//
// All sends from Curia to the outside world MUST pass through this gateway.
// This ensures consistent enforcement of:
//   1. Blocked contact check
//   2. Content filter
//
// Design intent: fail-open on infra errors. If the contact DB is unavailable
// we log a warning and proceed rather than silently blocking legitimate sends.
// The alternative (fail-closed on DB error) would cause Curia to go silent
// whenever the DB hiccups, which is worse than a rare false negative on the
// blocked-contact check.
//
// Adding a new channel:
//   1. Add `src/channels/<name>/outbound-request.ts` and contribute
//      `extractRecipients` on that channel's `principal-rules.ts` (ADR-035) —
//      recipient projection for principal tagging needs no gateway edit.
//   2. Re-export the new request variant into OutboundSendRequest below
//      (public API union) and add the channel client to OutboundGatewayConfig.
//   3. Add a private dispatch<Channel>() method and a branch in send() to call it.
//   The blocked-contact check and content filter in send() are channel-agnostic and
//   run for all channels before dispatch. Principal identity compare + Gate C
//   carve-out live on PrincipalChannelRules (ADR-034).

import { randomUUID } from 'node:crypto';
import type { NylasClient, NylasMessage, NylasFolder, ListMessagesOptions, SendEmailOptions, AttachmentContent } from '../channels/email/nylas-client.js';
import { deleteHeldDraft, findHeldDraft } from '../channels/email/held-draft.js';
import { quoteParticipants } from './_shared/reply-quote.js';
import { readAttachmentFiles, MAX_ATTACHMENT_BYTES, type OutboundAttachmentInput } from './_shared/read-attachments.js';
import type { EmailRecipientSource, EmailSendRequest } from '../channels/email/outbound-request.js';
import type { WebOutboundRequest } from '../channels/web/outbound-request.js';
import { orderFallbackChannels, type FallbackChannel } from '../agents/principal-reach.js';
import { findPrimaryEmailIdentity } from '../agents/principal-contact-block.js';
import type { SignalOutboundRequest } from '../channels/signal/outbound-request.js';
import type { SlackOutboundRequest } from '../channels/slack/outbound-request.js';
import type { SmsOutboundRequest } from '../channels/sms/outbound-request.js';
import type { SignalRpcClient } from '../channels/signal/signal-rpc-client.js';
import type { SlackClient } from '../channels/slack/slack-client.js';
import type { SmsClient } from '../channels/sms/sms-client.js';
import { TelnyxSendError } from '../channels/sms/sms-client.js';
import { TELNYX_ERROR_OPTED_OUT } from '../channels/sms/types.js';
import type { ContactService } from '../contacts/contact-service.js';
import { classifyEmailSender } from '../contacts/contact-service.js';
import type { ContactTier, ChannelIdentity, TaskOriginator } from '../contacts/types.js';
import {
  isPrincipalIdentity,
  computePrincipalIsSoleRecipient,
  computePrivilegedSoleAudience,
  isOperatorIdentity,
} from '../contacts/principal-recipient.js';
import { findPrincipalChannelRules } from '../contacts/principal-channel-registry.js';
import type { ProjectedRecipient } from '../contacts/principal-channel-rules.js';
import type { OutboundContentFilter, FilterFinding, FilterRecipient } from '../dispatch/outbound-filter.js';
import type { DetectedPii, PiiRedactor } from '../dispatch/pii-redactor.js';
import type { BriefDetectedItem } from '../autonomy/judge-brief.js';
import type { EventBus } from '../bus/bus.js';
import type { Logger } from '../logger.js';
import { createOutboundBlocked, createOutboundDelivered, createOutboundFailed, createOutboundNotification, createOutboundNotificationUndelivered, createAutonomySendBlocked, createAutonomyRelayDeferred, createPrincipalReport } from '../bus/events.js';
import type { ChannelReconnectEvent } from '../bus/events.js';
import { AutonomyService, type AutonomyConfig } from '../autonomy/autonomy-service.js';
import { markdownToMrkdwn } from '../format/markdown-to-mrkdwn.js';
import { isPlainTextChannel, toPlainChatText } from '../format/plain-chat-text.js';
import type { ActionLogRepo } from '../autonomy/action-log-repo.js';
import { approvalAdvisory, buildApprovalDeliveryWake, generateShortRef, readApprovalNumber, type ApprovalWakeAsk } from '../autonomy/approval-trigger.js';
import { enrichGatewayApprovalPayload } from '../autonomy/approval-notification.js';
import type { ApprovalDelivery } from '../autonomy/approval-delivery.js';
import { budgetedOriginator, type RelayBudget } from '../autonomy/relay-budget.js';
import { principalDirectiveFrom, type SendEvidenceCollector } from '../autonomy/send-evidence.js';
import { isUuid } from '../util/uuid.js';
import {
  BAND_RULES, describePiiLabels, plainReviewReasons, type BandReviewAsk, type BandReviewReport, type BandReviewSignals, type BandSendReview,
  type DraftAuthor,
} from '../dispatch/band-send-review.js';
import type { NotificationAudience, OutboundNotificationRequest, OutboundNotificationUndeliveredPayload } from '../bus/events.js';
import type { NotificationRecipientDeps } from '../notifications/recipients.js';
import { resolveNotificationRecipient } from '../notifications/recipients.js';
import { notificationAudience } from '../notifications/audience.js';
import { askPreamble, displayName, normalizeCounterparty, type DisclosureAsk } from '../autonomy/disclosure-decisions.js';
import { markdownToHtml } from '../format/markdown-to-html.js';
import { bodyEndsWithSignature, emailSignatureHtml, emailSignatureText } from '../channels/email/signature.js';
import type { AgentPersona } from './types.js';
import { detectPii, scrubPii } from '../pii/scrubber.js';
import type { ExportControlService } from '../security/export-controls.js';
import {
  ExportControlService as ExportControlServiceClass,
  extractDestinationFromEmailRequest,
  formatDestination,
} from '../security/export-controls.js';
import { OutboundQueueFullError, type OutboundQueueRepo } from './outbound-queue-repo.js';
import type { ExportItem } from '../security/export-controls.js';
import type { ConversationEntityState } from '../entity-context/conversation-entities.js';
import { blankExactPhrases, describeUnresolvedIdentity, emailLocalNameTokens } from '../agents/resolved-entities.js';
import type { IdentityGateMode } from '../config.js';
import type { ErrorType } from '../errors/types.js';
import { grantSafeErrorFields } from '../principal-mailboxes/error-fields.js';
import { judgeHolders } from '../principal-mailboxes/locate-holder.js';
import type { PrincipalMailboxResolver } from '../channels/email/principal-mailbox-resolver.js';
import { DEFAULT_MAILBOX, SendLevelDegradedError, type SendLevel, type SendLevelReader } from './principal-send/send-level.js';
import { isPrincipalDirectedMailboxSend, type SendAuthorityInput } from './principal-send/authority.js';
import { dropOwnIdentityItems, quoteHeaderParticipants, splitReplyQuote } from './principal-send/own-text.js';
import { PROVENANCE_LOOKBACK_DAYS, draftKey, type CuriaDraftWrites, type DraftProvenance } from './principal-send/draft-provenance.js';
import type { LimitStopReason, PrincipalSendEntry, PrincipalSendLedger } from './principal-send/send-ledger.js';
import {
  AUTONOMOUS_DAILY_CAP, AUTONOMOUS_DAILY_CAP_WINDOW_MS, AUTONOMOUS_MAX_COPIED_EVIDENCE, AUTONOMOUS_THREAD_COOLDOWN_MS, checkAutonomousLimits, conversationIdsOf, newlyCopied, repliedToLatest,
  type AutonomousLimitRefusal,
} from './principal-send/autonomous-limits.js';
import { hasSystemLineage, isOutsiderOriginated, hasUnauthenticatedPrincipalLineage } from '../contacts/principal.js';
import {
  mailboxDraftLabel, quoteItemsToReview, quoteProblem, replyOrigin, threadMessageProof, threadTextSeenByAll,
  type QuoteProblem, type ThreadMessageProof,
} from './principal-send/quote-proof.js';
import { hasFinancialDetails } from './principal-send/financial-details.js';
import { htmlToText } from '../channels/email/html-to-text.js';
import type { CopiedParty, SendStakes } from '../autonomy/judge-brief.js';
import { meetsMinimumTier } from '../contacts/types.js';
import type { CallBudget } from '../util/call-budget.js';
import { nylasMessageFailure } from '../channels/email/nylas-message-id.js';
import { normalizeForComparison, parseSenderVerified } from '../channels/email/message-converter.js';
import {
  PRINCIPAL_RECIPIENT_ALIAS,
  parseRecipientReference,
  resolveRecipientReference,
  type RecipientReferenceFields,
  type RecipientResolution,
} from './_shared/recipient-reference.js';

// ---------------------------------------------------------------------------
// Public types — request variants owned by channel packages; re-exported here
// so existing callers keep a stable import path (public API surface).
// ---------------------------------------------------------------------------

export type { EmailSendRequest } from '../channels/email/outbound-request.js';
export type { SignalOutboundRequest } from '../channels/signal/outbound-request.js';
export type { SlackOutboundRequest } from '../channels/slack/outbound-request.js';
export type { SmsOutboundRequest } from '../channels/sms/outbound-request.js';
export type { WebOutboundRequest } from '../channels/web/outbound-request.js';

// Re-export so callers can construct attachment lists without importing from read-attachments directly.
export type { OutboundAttachmentInput };

/**
 * Discriminated union of all supported outbound send requests.
 * Variants live in `src/channels/<name>/outbound-request.ts`; re-export the new
 * variant into this union when adding a channel (delivery dispatch still needs
 * a gateway branch — recipient projection for principal tagging does not).
 *
 * Note: OutboundSendRequest is a public API surface — adding a new variant is
 * backwards-compatible, but changing existing field names or types is a breaking
 * change that must be called out in CHANGELOG.md.
 */
export type OutboundSendRequest =
  | EmailSendRequest
  | SignalOutboundRequest
  | SlackOutboundRequest
  | SmsOutboundRequest
  | WebOutboundRequest;

// Re-export the old name as an alias so existing callers don't break.
// Previously OutboundSendRequest was a single interface (email-only). Now it's a
// discriminated union. Callers that typed a variable as OutboundSendRequest and
// passed it to send() continue to work unchanged — the union is a superset.
// This alias exists purely for documentation; the type itself is unchanged in
// terms of what email callers already do.
export type { OutboundSendRequest as OutboundEmailSendRequest };

/**
 * Queue JSON is untyped. Only the exact `email_participant` opt-in counts;
 * any other value, including rows queued before #2071, fails closed.
 * The display name is used only for that opt-in's duplicate check.
 */
function emailProvenanceFromPayload(payload: EmailSendRequest): {
  source?: EmailRecipientSource;
  displayName?: string;
} {
  if (payload.recipientSource !== 'email_participant') return {};
  const rawName = payload.recipientDisplayName;
  const displayName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined;
  return {
    source: 'email_participant',
    ...(displayName ? { displayName } : {}),
  };
}

export interface OutboundSendResult {
  success: boolean;
  messageId?: string;
  /** The provider's thread for a sent email (#2333): a reply to it arrives on this thread. */
  threadId?: string;
  /** Human-readable reason when success is false */
  blockedReason?: string;
  /**
   * Phone-app delivery (#2341). `fallback` means the subscription is dead, the
   * push service rejected the setup, or a push was not accepted after a short
   * retry, and the caller should use the next channel. `unavailable` means no
   * phone is subscribed, or the thread could not be saved.
   */
  webDelivery?: 'delivered' | 'visible' | 'fallback' | 'unavailable' | 'unconfigured';
  webDeliveryDetail?: string;
  /**
   * Content-filter rule name(s) that triggered a block (e.g. `llm-judge-audience-leak`).
   * Populated by both `send()` (#1051) and `sendEmailDraft()` (#1158) when the content
   * filter rejects the send, giving the agent's tool loop the specific rule category so
   * it can address the root cause and retry. Rule names only — never the (potentially
   * sensitive) finding detail.
   *
   * Optional because non-filter block paths (blocked recipient, autonomy gate, client
   * misconfiguration) set `blockedReason` without a rule set — callers must treat absence
   * as "no rule info available".
   */
  blockedRules?: string[];
  /**
   * Recipients of a blocked send that match no contact, or only an unverified
   * identity (#2033). Set only on filter blocks, and only when the contact lookup
   * succeeded; `blockedReason` already carries the agent-facing note.
   */
  unmatchedRecipients?: string[];
  /**
   * PII redactions that changed what was sent (#2312): the pattern label and which field it hit.
   * Labels only, never the matched values. Set only on a successful send (dispatched, queued or
   * held for the digest) where redaction changed something; absent otherwise.
   */
  redactions?: Array<{ label: string; field: 'body' | 'subject' }>;
  /** The body as delivered. Set with `redactions`, or when Signal/SMS plain-text conversion changed it; send skills use it for outbound context. */
  sentContent?: string;
  /** The email subject as delivered. Set with `redactions` on email sends; skills return it in place of the input subject. */
  sentSubject?: string;
  /** True when the autonomy gate blocked this send */
  gated?: boolean;
  /**
   * Set when a policy guard held or refused the send as designed (#2587): an autonomy or band
   * hold, a principal-send refusal, a blocked or no-reply recipient, an unresolved identity, the
   * content filter or export controls. Send skills turn it into `errorType: 'POLICY_HOLD'` so the
   * console counts the job as "held for you", not as a hiccup. Never set when a guard could not
   * run (a lookup failed, the review is down, a client error): those are real failures.
   */
  policyHold?: true;
  /** Short reference for the action_log row (e.g. 'a3f7c12b'). Present when gated is true. */
  actionRef?: string;
  /**
   * True when the send was durably queued because the channel transport was down (#1380).
   * `success` is still true — the message was accepted for later delivery, not dropped.
   */
  queued?: boolean;
  /**
   * When success is false, hints that the failure is transport/availability related
   * and the gateway may enqueue for later retry on queueable channels (#1380).
   * Permanent failures (opt-out, validation) must leave this unset/false.
   */
  queueable?: boolean;
  /**
   * True when the relay budget held this send for the principal's digest instead of sending
   * it (#1320). `success` is true: the message is kept, and the caller must not re-send it
   * another way.
   */
  deferredToDigest?: boolean;
}

/** Result from createEmailDraft() — extends send result with the Nylas draft ID. */
export interface OutboundDraftResult extends OutboundSendResult {
  /** Nylas draft ID when success is true. */
  draftId?: string;
  /**
   * The draft's subject and body as Nylas stored them, when success is true (#2312). An
   * approval of the draft stores them so send-draft can match the replay to what was shown.
   */
  draft?: { subject: string; body: string };
}

export interface OutboundGatewayConfig {
  /**
   * Map of accountId → NylasClient, one entry per configured email account.
   * The gateway uses this map to route email sends and draft creations to the
   * correct Nylas grant. The first entry in the map is treated as the primary
   * account and is used for system notifications (e.g. blocked-content alerts).
   *
   * Optional — gateway can be initialised with only Signal (signalClient) if
   * email is not configured.
   *
   * TODO: If non-Nylas email backends are added in future, replace this map with
   * an AccountManager abstraction that can hold heterogeneous client types and
   * abstract over the underlying send/draft/list APIs per account.
   */
  nylasClients?: Map<string, NylasClient>;

  /**
   * Each email account's own address (`email_accounts.self_email`), by account name.
   * isPrincipalMailbox() reads it to tell the principal's mailbox from Curia's own
   * (prompt trim PR 6). Absent in tests and boots without email, where no mailbox
   * counts as the principal's.
   */
  emailAccountAddresses?: ReadonlyMap<string, string>;

  /**
   * The assistant's persona, held by reference so a hot-reloaded identity edit applies
   * to the next email. Its signature is added to every email the gateway sends or
   * drafts, except system notifications and mail from the principal's own mailbox
   * (prompt trim PR 6). Absent: no signature.
   */
  agentPersona?: AgentPersona;

  /**
   * signal-cli RPC client for Signal sends. Optional — gateway can be initialized
   * with only email (nylasClient) if Signal is not configured.
   */
  signalClient?: SignalRpcClient;

  /**
   * The agent's Signal phone number in E.164 format — used as the `account` param in
   * signal-cli RPC calls. Required when signalClient is provided.
   */
  signalPhoneNumber?: string;

  /**
   * Slack Socket Mode / Web API client. Optional — only when Slack channel is enabled.
   */
  slackClient?: SlackClient;

  /**
   * Telnyx SMS client. Optional — only when SMS channel is enabled.
   */
  smsClient?: SmsClient;

  /** Phone-app push (#2341). Absent in tests and when the app is not configured. */
  webPush?: import('../channels/web/push-service.js').WebPushService;

  contactService: ContactService;
  contentFilter: OutboundContentFilter;
  bus: EventBus;

  /**
   * Cached channel identities of the principal contact (the human Curia serves).
   * Loaded at startup from the database. Used by isPrincipalRecipient() to
   * determine whether an outbound message is directed at the principal —
   * principal-bound messages bypass the autonomy gate.
   *
   * When empty (no principal contact exists), the principal bypass does not fire.
   */
  principalIdentities?: ChannelIdentity[];

  /**
   * The operator's verified, active channel identities (operator conversations design §8): a
   * shared array the boot code refreshes when the operator or their identities change. A send
   * addressed only to these and the principal is a private audience for the content filter,
   * judge, band review and redactor. Never widens the autonomy exemption.
   */
  operatorIdentities?: ChannelIdentity[];

  /**
   * Conversation-scoped resolved contacts (#1818). When set, a send to a
   * non-principal recipient is blocked if the body has an unconfirmed-name
   * hedge, or an unresolved name next to an invitation or attendance cue.
   * Other names are not blocked. Absent in tests and in boots that have no
   * database — the gate is skipped.
   */
  conversationEntities?: ConversationEntityState;

  /**
   * Kill switch for the identity gate (#1818). `enforce` blocks, `shadow`
   * logs the block and sends, `off` does not inspect the text. Default
   * `enforce` when omitted, including in tests.
   */
  identityGate?: IdentityGateMode;

  logger: Logger;

  /**
   * Autonomy service — used to enforce the outbound gate at the 'medium' risk
   * threshold (currently 70, derived from AutonomyService.minScoreForActionRisk).
   * When the live score is below the threshold, send() blocks the dispatch and
   * returns an advisory. Optional — when absent, the gate is skipped (fail-open).
   */
  autonomyService?: AutonomyService;

  /**
   * PII redactor — applied between the blocked-contact check (Step 1) and the
   * content filter (Step 2). Strips PII from the message body based on channel
   * policy and recipient trust level before content validation runs.
   *
   * Fail-closed: if the redactor throws, send() blocks the message and publishes
   * outbound.blocked. We must never deliver unredacted content through a broken
   * redactor.
   *
   * Optional — when absent, content passes through to the content filter unchanged.
   * This preserves backwards compatibility with callers that pre-date PII redaction.
   */
  piiRedactor?: PiiRedactor;

  /**
   * Action log repository — used to write pending_approval rows when the autonomy
   * gate blocks a send. Enables the two-step draft-fallback pattern: the gateway
   * creates an action_log entry on gate, then the channel adapter links the draft
   * ID after creating the fallback artifact.
   *
   * Optional — when absent, gated sends still return { gated: true } but no
   * action_log row is written and no actionRef is assigned.
   */
  actionLogRepo?: ActionLogRepo;

  /**
   * Contact confidence scoring pipeline. When provided, fires message_sent after
   * every successful outbound send. Replaces the setTrustLevel('high') band-aid.
   */
  confidencePipeline?: import('../contacts/confidence-pipeline.js').ConfidencePipeline;

  /**
   * Bulk export gate service (#201) — enforces item-count threshold, destination
   * allowlisting, and restricted sensitivity ceiling on email attachments.
   */
  exportControlService?: ExportControlService;

  /**
   * Durable outbound queue for disconnected / unavailable channels (#1380).
   * Channels that opt in via `Channel.supportsOutboundQueue` are registered in
   * `outboundQueueReadiness`; post-policy sends are persisted while not ready
   * (or when dispatch returns `queueable: true`) and flushed on `channel.reconnect`.
   */
  outboundQueue?: OutboundQueueRepo;
  /**
   * Readiness probes for queueable channels, keyed by channel name (`signal`,
   * `slack`, `sms`, `email`, …). Built at bootstrap from each adapter's `isOutboundReady`
   * (or the underlying client). Absent channels are never auto-queued.
   */
  outboundQueueReadiness?: ReadonlyMap<string, () => boolean>;

  /**
   * The band review (#2159): a send that passes the content filter is reviewed by it (the
   * escalation judge's brief) before dispatch. `releaseHeld` is called when a repeated
   * block's hold raised no approval, so an identical retry is not told one is waiting.
   * Absent (tests and scripts that build a bare gateway): personal details are redacted
   * and nothing else reviews the send; the constructor logs that at warn.
   */
  bandReview?: Pick<BandSendReview, 'review'> & Partial<Pick<BandSendReview, 'releaseHeld'>>;
  /**
   * Reads the principal's directing message for a principal-directed send, for the content
   * filter's Stage 2 judge (scenario 34d). The same collector band review reads. Absent: no
   * directive is read, so Stage 2 releases nothing (fail-closed).
   */
  sendEvidence?: Pick<SendEvidenceCollector, 'collect'>;
  /**
   * Caps the immediate messages to the principal that one outside contact can cause (#1320).
   * Absent: no cap.
   */
  relayBudget?: RelayBudget;

  /**
   * The principal's own mailbox (the ceo-inbox grant), resolved per call (#2474). Its own entry,
   * never in `nylasClients`: registered there, finalizeRecipientSet would drop the principal from
   * every audience and send-draft could find these drafts. Absent or null: sendPrincipalDraft
   * refuses (fail-closed).
   */
  principalMailbox?: PrincipalMailboxResolver;
  /**
   * The live principal mailbox ids sendPrincipalDraft may look for a draft in (#2475, D6).
   * Absent: just the default mailbox (below). An id outside this list is refused, never defaulted.
   */
  principalMailboxIds?: () => Promise<readonly string[]>;
  /**
   * The default mailbox's id (#2475): the only mailbox when `principalMailboxIds` is absent.
   * Absent: `default`, the pre-registry send-level key.
   */
  defaultMailboxId?: () => Promise<string>;
  /** The ceo_inbox/sending level per mailbox (#2474). Absent: on_request, the default. */
  readSendLevel?: SendLevelReader;
  /**
   * Which principal-mailbox drafts Curia wrote or edited (#2474). Absent: every draft reads as
   * Curia's on a principal-directed send, and an autonomous send is refused (not_curia_draft).
   */
  draftProvenance?: Pick<DraftProvenance, 'createdByCuria' | 'editedByCuria' | 'curiaWritesInTask'>;
  /**
   * Per-send markers sent-observe skips (#2474, design D8), the autonomous thread cooldown (D4.6)
   * and the daily cap (final fixes A4). Absent: no markers, and an autonomous send is refused
   * (no_send_ledger).
   */
  sendLedger?: Pick<PrincipalSendLedger, 'recordSending' | 'recordSent' | 'recordHeld' | 'recentForThread' | 'recentForConversation' | 'recentAutonomousSends' | 'sentForDraft' | 'heldForDraft' | 'list' | 'recordLimitStop' | 'limitStopsSince'>;
  /**
   * Every address that is the principal's: live mailbox addresses plus verified, active email
   * identities, lowercase (PrincipalMailboxes.principalEmailAddresses, #2475). Absent: the
   * identities alone, and no "other" addresses. Throws → an autonomous send is refused.
   */
  principalEmailAddresses?: () => Promise<readonly string[]>;
  /** A mailbox's own address, or undefined when unknown (the single-mailbox fallback has none read). */
  mailboxAddress?: (mailboxId: string) => Promise<string | undefined>;
  /** A mailbox's label for the principal ("Work"), or undefined when unknown (#2475, Task 19). */
  mailboxLabel?: (mailboxId: string) => Promise<string | undefined>;
  /**
   * Where system notifications go (#2710, ADR-068). The gateway reads the notification type's
   * audience from NOTIFICATION_AUDIENCES and asks this for that person's address: the operator
   * when it is operator-routed and an operator is set, the principal otherwise. Absent: a
   * notification has no address, so nothing is sent and the miss is audited — never a guess.
   */
  notificationRecipients?: NotificationRecipientDeps;
}

/**
 * Why sendPrincipalDraft did not confirm a send (#2474). Each code's text is
 * PRINCIPAL_SEND_REFUSALS[code]. Every code but send_unconfirmed left the draft unsent;
 * send_unconfirmed's outcome is unknown (the send call failed after it was made).
 */
export type PrincipalSendRefusal =
  | 'mailbox_unavailable' | 'unknown_mailbox' | 'ambiguous_mailbox' | 'setting_off' | 'not_requested' | 'approval_replay'
  | 'not_found' | 'lookup_failed' | 'no_recipients' | 'principal_only' | 'review_hold' | 'draft_changed'
  | 'send_unconfirmed'
  // An autonomous send (PR 2, design D4): Curia sending on its own under the routine / all levels.
  | 'outsider_originated' | 'no_band_review' | 'no_send_ledger' | 'thread_unreadable' | AutonomousLimitRefusal
  // The final fix wave (#2474 PR 2): origin allowlist (A9), latest-message binding (A5), bank
  // and card backstop (A3). The daily cap (A4) is an AutonomousLimitRefusal.
  | 'origin_unknown' | 'not_latest_message' | 'financial_details'
  // Cross-mailbox (#2475 Task 18): the principal's addresses could not be read.
  | 'principal_addresses_unreadable'
  // The task's draft writes could not be read (#2475 SF3): a failure to check, not not_curia_draft.
  | 'provenance_unreadable'
  // The contacts behind the thread's senders or the copied recipients could not be read (#2589).
  | 'contacts_unreadable'
  // An earlier autonomous send of this draft was held for the principal (#2591): it is theirs now.
  | 'already_held';

/** How a limit refusal's agent-facing text starts (R47): the cue ceo-inbox's triage summary lists apart. */
export const LIMIT_CUE = 'Waiting (limit): ';

/** How every autonomous refusal ends: the principal still has the draft. */
const STILL_A_DRAFT = ' Nothing was sent; the draft is still in their Drafts folder.';

/** What the agent relays for each refusal (#2474). review_hold's is the suffix after the review's reason. */
export const PRINCIPAL_SEND_REFUSALS: Record<PrincipalSendRefusal, string> = {
  mailbox_unavailable: "The principal's mailbox isn't connected, so nothing was sent.",
  unknown_mailbox: "That isn't one of the principal's connected mailboxes (it may have been removed), so nothing was sent.",
  ambiguous_mailbox: 'That draft ID exists in more than one of the principal\'s mailboxes, so nothing was sent. Say which account it is in and try again.',
  setting_off: "Sending from the principal's mailbox is turned off (setting ceo_inbox/sending). Nothing was sent; the draft is still in their Drafts folder.",
  not_requested: "Curia sends from the principal's mailbox only when the principal asks on a live turn. Nothing was sent; the draft is still in their Drafts folder.",
  approval_replay: "Sends from the principal's mailbox are never approved from a queue. Nothing was sent; the principal can send the draft from their mail app or ask Curia to.",
  not_found: "That draft isn't in the principal's Drafts folder any more (sent, deleted or replaced). Nothing was sent.",
  lookup_failed: "Couldn't read the draft from the principal's mailbox just now. Nothing was sent.",
  no_recipients: 'That draft has no recipients. Nothing was sent.',
  principal_only: "That draft is addressed only to the principal. Curia doesn't send it; they can send it from their mail app.",
  review_hold: ' Nothing was sent; the draft is still in their Drafts folder.',
  draft_changed: 'The draft changed while Curia was checking it. Nothing was sent; read the latest version and ask the principal again.',
  send_unconfirmed: "The send to the principal's mailbox didn't confirm, so it may or may not have gone out. Check the principal's Sent folder before sending again.",
  outsider_originated: `This work started from someone outside, so Curia won't send from the principal's mailbox on its own.${STILL_A_DRAFT}`,
  no_band_review: `The send review isn't running, so Curia won't send from the principal's mailbox on its own.${STILL_A_DRAFT}`,
  no_send_ledger: `The send record isn't available, so Curia won't send from the principal's mailbox on its own.${STILL_A_DRAFT}`,
  thread_unreadable: `Couldn't read the thread to check who's on it, so Curia didn't send on its own.${STILL_A_DRAFT}`,
  not_curia_draft: `Curia sends on its own only a reply it drafted in this same pass.${STILL_A_DRAFT}`,
  provenance_unreadable: `Couldn't check who wrote the draft, so Curia didn't send on its own.${STILL_A_DRAFT}`,
  contacts_unreadable: `Couldn't look up who's on the thread, so Curia didn't send on its own.${STILL_A_DRAFT}`,
  draft_changed_since_curia: `The draft changed after Curia wrote it, so Curia left it for the principal.${STILL_A_DRAFT}`,
  not_a_reply: `Curia sends on its own only replies on an existing thread.${STILL_A_DRAFT}`,
  mailing_list: `The thread is a mailing list, so Curia didn't reply on its own.${STILL_A_DRAFT}`,
  // Without the limit's detail; recipientNotOnThread names who.
  principal_address_recipient: `The reply is addressed to the principal's other email address, so Curia didn't send it on its own.${STILL_A_DRAFT}`,
  reply_to_principal_address: `The reply answers mail from the principal's other email address, so Curia didn't send it on its own.${STILL_A_DRAFT}`,
  principal_addresses_unreadable: `Couldn't check the principal's email addresses, so Curia didn't send on its own.${STILL_A_DRAFT}`,
  recipient_not_on_thread: `The reply goes to someone who isn't genuinely on the thread.${STILL_A_DRAFT}`,
  too_many_recipients: `The reply goes to more than five people, so Curia left it for the principal.${STILL_A_DRAFT}`,
  has_attachments: `The reply has attachments, so Curia left it for the principal.${STILL_A_DRAFT}`,
  // Limits lead with a fixed cue the triage summary keys on (R47); never "held", which reads as a judgement.
  thread_cooldown: `${LIMIT_CUE}Curia already dealt with a reply on this thread in the last day.${STILL_A_DRAFT}`,
  daily_cap: `${LIMIT_CUE}Curia already sent ${AUTONOMOUS_DAILY_CAP} replies on its own in the last day, its daily limit.${STILL_A_DRAFT}`,
  origin_unknown: `Curia couldn't confirm this work came from its own inbox check, so it didn't send on its own.${STILL_A_DRAFT}`,
  not_latest_message: `The reply doesn't answer the latest message on its thread, so Curia didn't send it on its own.${STILL_A_DRAFT}`,
  financial_details: `It contains bank or card details, which Curia never sends on its own.${STILL_A_DRAFT}`,
  already_held: `This draft was already held for the principal, so it's theirs to send. Don't send or edit it again.${STILL_A_DRAFT}`,
};

/** How every principal-facing digest reason ends (#2474 final fixes A12). */
const IN_YOUR_DRAFTS = "It's in your Drafts.";

/**
 * Refusals whose stop files a "Left as a draft" digest item (not_found and lookup_failed lead
 * differently). already_held files none: the hold that came first already told the principal (#2591).
 */
type DigestRefusal = Exclude<PrincipalSendRefusal,
  'mailbox_unavailable' | 'unknown_mailbox' | 'ambiguous_mailbox' | 'setting_off' | 'not_requested' | 'approval_replay' | 'send_unconfirmed' | 'not_found' | 'lookup_failed'
  | 'already_held'>;

/**
 * What the principal's digest item says for each refusal (#2474 final fixes A12, final review
 * M1): PRINCIPAL_SEND_REFUSALS is written for the agent ("their Drafts folder"), and
 * report-fallback-digest renders an item verbatim. Second person, ending "It's in your Drafts."
 */
export const PRINCIPAL_SEND_DIGEST_REASONS: Record<DigestRefusal, string> = {
  no_recipients: `The draft has no recipients. ${IN_YOUR_DRAFTS}`,
  principal_only: `The draft is addressed only to you. ${IN_YOUR_DRAFTS}`,
  // A review hold's own reason is used; this is the fallback.
  review_hold: `Held for you. ${IN_YOUR_DRAFTS}`,
  draft_changed: `The draft changed while Curia was checking it, so it wasn't sent. ${IN_YOUR_DRAFTS}`,
  outsider_originated: `This work started from someone outside, so Curia didn't send it on its own. ${IN_YOUR_DRAFTS}`,
  origin_unknown: `Curia couldn't confirm this work came from its own inbox check, so it didn't send it on its own. ${IN_YOUR_DRAFTS}`,
  no_band_review: `The send review isn't running, so Curia didn't send it on its own. ${IN_YOUR_DRAFTS}`,
  no_send_ledger: `Curia couldn't check its send log. ${IN_YOUR_DRAFTS}`,
  thread_unreadable: `Curia couldn't read the thread to check who's on it, so it didn't send on its own. ${IN_YOUR_DRAFTS}`,
  not_curia_draft: `Curia sends on its own only a reply it drafted in this same pass. ${IN_YOUR_DRAFTS}`,
  provenance_unreadable: `Curia couldn't check who wrote the draft. ${IN_YOUR_DRAFTS}`,
  contacts_unreadable: `Curia couldn't look up who's on the thread. ${IN_YOUR_DRAFTS}`,
  draft_changed_since_curia: `The draft changed after Curia wrote it, so Curia left it for you. ${IN_YOUR_DRAFTS}`,
  not_a_reply: `Curia sends on its own only replies on an existing thread. ${IN_YOUR_DRAFTS}`,
  mailing_list: `The thread is a mailing list, so Curia didn't reply on its own. ${IN_YOUR_DRAFTS}`,
  principal_address_recipient: `Not sent on its own: it was addressed to your other email address. ${IN_YOUR_DRAFTS}`,
  reply_to_principal_address: `Not sent on its own: it replies to mail from your other email address. ${IN_YOUR_DRAFTS}`,
  principal_addresses_unreadable: `Curia couldn't check your email addresses. ${IN_YOUR_DRAFTS}`,
  recipient_not_on_thread: `The reply goes to someone who isn't genuinely on the thread. ${IN_YOUR_DRAFTS}`,
  too_many_recipients: `The reply goes to more than five people, so Curia left it for you. ${IN_YOUR_DRAFTS}`,
  has_attachments: `The reply has attachments, so Curia left it for you. ${IN_YOUR_DRAFTS}`,
  thread_cooldown: `Curia already replied or held a reply on this thread in the last day. ${IN_YOUR_DRAFTS}`,
  daily_cap: `Curia already sent ${AUTONOMOUS_DAILY_CAP} replies on its own in the last day, its daily limit. ${IN_YOUR_DRAFTS}`,
  not_latest_message: `The reply doesn't answer the latest message on its thread, so Curia didn't send it on its own. ${IN_YOUR_DRAFTS}`,
  financial_details: `It contains bank or card details, which Curia never sends on its own. ${IN_YOUR_DRAFTS}`,
};

/** The "Tried to send" digest item's reason (#2474 final fixes A12): send_unconfirmed, for the principal. */
const SEND_UNCONFIRMED_DIGEST = "The send didn't confirm, so it may or may not have gone out. Check your Sent folder before sending it again.";

/**
 * An autonomous reply to a message that copied more people than band review can be shown (#2589):
 * a large group email is the principal's to answer.
 */
const COPIED_TOO_MANY_REASON = `The message it answers copies more than ${AUTONOMOUS_MAX_COPIED_EVIDENCE} people, so Curia left it for the principal.${STILL_A_DRAFT}`;

/** An autonomous reply whose quote is not a thread message every recipient received (final fixes A10). */
const QUOTE_MISMATCH_REASON = `Its quoted text doesn't match the thread.${STILL_A_DRAFT}`;

/** The most people a quote refusal names before counting the rest: the text stays short. */
const QUOTE_MAX_NAMED = 3;

/**
 * Why a quote failed its proof, as the agent is told (#2590). The quoted text being on the thread
 * but not on a message every recipient received is a different cause from text found nowhere, and
 * naming who points the principal at the real reason. "Couldn't confirm", not "didn't receive":
 * receivedBy counts only receipt the mailbox can vouch for, so a real Cc from an unknown sender
 * reads as unconfirmed (#2591 review).
 */
export function quoteProblemReason(problem: QuoteProblem): string {
  if (problem.kind === 'not-in-thread') return QUOTE_MISMATCH_REASON;
  // Everyone got the text, but on different messages (PR #2625 review): naming anyone would be wrong.
  if (problem.kind === 'not-received-together') return `It quotes text no single message sent to every recipient held.${STILL_A_DRAFT}`;
  const named = problem.missing.slice(0, QUOTE_MAX_NAMED);
  const rest = problem.missing.length - named.length;
  const who = rest > 0
    ? `${named.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`
    : named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}` : named[0]!;
  return `Curia couldn't confirm that ${who} received the message it quotes.${STILL_A_DRAFT}`;
}

/**
 * What the agent is told when the review bounced an autonomous reply (#2474 addendum R3): the
 * findings ask for a rewrite, but a bounce is final here and the prompt says not to retry.
 */
const AUTONOMOUS_BOUNCE_REASON = `The send review stopped this reply, and the stop is final: don't edit it or send it again. The principal will see why in their digest.${STILL_A_DRAFT}`;

function isDigestRefusal(refusal: PrincipalSendRefusal): refusal is DigestRefusal {
  return Object.prototype.hasOwnProperty.call(PRINCIPAL_SEND_DIGEST_REASONS, refusal);
}

/**
 * A stop's agent-facing reason as the principal reads it (#2474 final fixes A12): its lead
 * paragraph only (a check stop appends notes for the drafter after a blank line, such as how to
 * address a recipient), the STILL_A_DRAFT tail swapped for "It's in your Drafts.", and the
 * principal named as "you". For reasons with no fixed digest text: a review hold, a check stop, a
 * reason naming its detail.
 */
function principalFacing(reason: string): string {
  const own = reason.endsWith(STILL_A_DRAFT) ? reason.slice(0, -STILL_A_DRAFT.length) : reason;
  const voiced = own.split(/\n\s*\n/)[0]!.trim()
    .replace(/\bThe principal's\b/g, 'Your').replace(/\bthe principal's\b/g, 'your')
    .replace(/\bThe principal\b/g, 'You').replace(/\bthe principal\b/g, 'you');
  return `${/[.!?…]$/.test(voiced) ? voiced : `${voiced}.`} ${IN_YOUR_DRAFTS}`;
}

/**
 * Why a draft was first held, in plain words about the principal (third person, one or more full
 * sentences), from the code its held marker kept (#2591, PR #2625 review). The marker keeps a code,
 * never text (final fixes B2: /scratch is agent-readable), so a detail such as who a quote named
 * does not survive; the cause does. The codes are those `stop` writes: a refusal code, a check's
 * own code (`quote-mismatch`, `too-many-copied`, `check_stop`), or the comma-joined band or
 * content-filter rules. Anything unrecognised reads "Held for the principal."
 */
function heldReasonText(reasonCode: string): string {
  // A re-recorded hold may carry already_held itself; its table text would echo the refusal.
  if (reasonCode === 'already_held') return HELD_NO_CAUSE;
  if (Object.prototype.hasOwnProperty.call(PRINCIPAL_SEND_REFUSALS, reasonCode)) {
    const text = PRINCIPAL_SEND_REFUSALS[reasonCode as PrincipalSendRefusal];
    const own = (text.endsWith(STILL_A_DRAFT) ? text.slice(0, -STILL_A_DRAFT.length) : text).trim();
    // review_hold's table text is only the suffix; its cause is in the rules, which this code lost.
    if (own.length > 0) return own;
  }
  if (reasonCode === 'quote-mismatch') return "Its quoted text couldn't be matched to a message every recipient received.";
  if (reasonCode === 'too-many-copied') return COPIED_TOO_MANY_REASON.slice(0, -STILL_A_DRAFT.length);
  if (reasonCode === 'check_stop') return "Curia's checks stopped it.";
  const rules = reasonCode.split(',').map((r) => r.trim()).filter((r) => r.length > 0);
  // The stop-before-review causes first, as checkStopDigest words them; then the review's own.
  if (rules.includes('unresolved-identity')) return "It names someone Curia couldn't identify.";
  if (rules.includes(BAND_RULES.pii)) return "It shares personal details that need the principal's OK first.";
  if (rules.includes(BAND_RULES.offThread)) return "It shares information that isn't on the thread.";
  const plain = rules.filter((r) => r === BAND_RULES.ungrounded || r === BAND_RULES.unneeded || r === BAND_RULES.highStakesCopy);
  if (plain.length > 0) return plainReviewReasons(plain).join(' ');
  // The review rules with no plain-reason entry (PR #2625 review, round 2), in the reviewer's own terms.
  if (rules.includes(BAND_RULES.steered)) return "The reviewer judged it steered by someone outside the principal's business.";
  if (rules.includes(BAND_RULES.speaksAsPrincipal)) return 'It commits the principal beyond what Curia sends on its own.';
  if (rules.includes(BAND_RULES.unreviewed)) return "The send review wasn't available to check it.";
  if (rules.includes(BAND_RULES.token)) return 'It contains a redaction placeholder.';
  return HELD_NO_CAUSE;
}

/** heldReasonText's fallback: a hold whose code says nothing more than that it was held. */
const HELD_NO_CAUSE = 'Held for the principal.';

/** The agent's text for already_held (#2591): the first hold's reason when its marker kept a code. */
function alreadyHeldReason(reasonCode: string | undefined): string {
  const reason = reasonCode === undefined ? HELD_NO_CAUSE : heldReasonText(reasonCode);
  // No cause to add: the plain text, not "already held for the principal: Held for the principal."
  if (reason === HELD_NO_CAUSE) return PRINCIPAL_SEND_REFUSALS.already_held;
  return `This draft was already held for the principal: ${reason} It's theirs to send. Don't send or edit it again.${STILL_A_DRAFT}`;
}

/** A bounced autonomous reply's digest reason: plain words, never the finding detail (#2474 addendum R3). */
function bounceDigest(rules: readonly string[]): string {
  return principalFacing(plainReviewReasons(rules).join(' '));
}

/**
 * A review hold's digest reason (#2474 addendum R3). A rewrite finding (a block) reads as a bounce;
 * a personal-data hold's text speaks of a turn the principal never had, and leads with a fixed
 * sentence. Every other hold's reason is already written for the principal.
 */
function reviewHoldDigest(rules: readonly string[], held: string): string {
  const first = rules[0];
  if (first === BAND_RULES.pii) return `It shares personal details that need your OK first. ${IN_YOUR_DRAFTS}`;
  if (first === BAND_RULES.ungrounded || first === BAND_RULES.unneeded || first === BAND_RULES.token) return bounceDigest(rules);
  return principalFacing(held);
}

/** The content filter's finding when the filter itself threw (fail-closed). */
const FILTER_ERROR_RULE = 'filter-error';

/** The digest reason for a stop before the review: the contact check, identity gate, redactor or content filter. */
function checkStopDigest(result: OutboundSendResult): string {
  const rules = result.blockedRules ?? [];
  const said = result.blockedReason === 'Recipient is blocked' ? 'One of the recipients is blocked.'
    : rules.includes('unresolved-identity') ? "It names someone Curia couldn't identify."
      : result.blockedReason?.startsWith('pii_redactor_error') ? "Curia couldn't check it for personal details."
        : rules.includes(FILTER_ERROR_RULE) ? "Curia's content check failed to run."
        : rules.length > 0 ? "Curia's content check stopped it."
          : "Curia's checks stopped it.";
  return `${said} ${IN_YOUR_DRAFTS}`;
}

/**
 * The task lineage that may send from the principal's mailbox on Curia's own (#2474 final fixes
 * A9, security review B3). The inbox heartbeat (every 15 minutes, no model call) creates the drain task
 * stamped `systemRole: 'system'` (makeSystemOriginator); that task can be downgraded to
 * `'agent'` by the bypass ladder (computeEffectiveTaskMetadata), and the gateway reads the
 * effective metadata. The RAW lineage must be `system`: either still `system`, or `agent` with
 * `ladderedFrom: 'system'` (the ladder's record of what it demoted). A genuine `agent` lineage
 * (e.g. an inbound from an agent-role contact) and a principal lineage demoted to `agent` both
 * refuse, so a lower score never grants more than a higher one. No metadata or no originator
 * also refuses (fail closed), as does principal lineage on a task that is not a live turn (a
 * live one is principal-directed and never reaches this check).
 */
export function isAutonomousSendOrigin(taskMetadata: Record<string, unknown> | undefined): boolean {
  return hasSystemLineage(taskMetadata);
}

/** recipient_not_on_thread's text, naming who (the limit's detail). */
function recipientNotOnThread(detail: string): string {
  return `The reply goes to someone who isn't genuinely on the thread (${detail}).${STILL_A_DRAFT}`;
}

/**
 * The most thread messages an autonomous send reads (#2474, design D4.3). A full page is refused:
 * the first page may not hold every participant.
 */
const AUTONOMOUS_THREAD_READ_LIMIT = 50;

/** Why a send did not go out, as the principal reads it (#2475, Task 19). */
export type RefusalKind = 'limit' | 'judgement' | 'other';

/**
 * The refusals that are only a limit (#2475, D6): the daily cap and the thread cooldown (a
 * cooldown from the same conversation in another mailbox is reported as `thread_cooldown` too).
 * Exactly these two: the principal reads them as "Curia would have sent it". Every other
 * refusal about the reply stays judgement; OTHER_REFUSALS are operational (a lookup failed, a
 * mailbox is missing or unreadable, a setting) and are neither.
 */
export const LIMIT_REFUSALS: ReadonlySet<PrincipalSendRefusal> = new Set<PrincipalSendRefusal>(['daily_cap', 'thread_cooldown']);

const OTHER_REFUSALS: ReadonlySet<PrincipalSendRefusal> = new Set<PrincipalSendRefusal>([
  'mailbox_unavailable', 'unknown_mailbox', 'ambiguous_mailbox', 'setting_off', 'not_requested', 'approval_replay',
  'not_found', 'lookup_failed', 'send_unconfirmed', 'no_send_ledger', 'thread_unreadable', 'principal_addresses_unreadable', 'no_band_review',
  'provenance_unreadable', 'contacts_unreadable',
]);

/**
 * Which principal-send refusals are a policy hold (#2587): the rule worked and left the draft for
 * the principal, so the console shows "held for you", not a hiccup. `false` is a failure to send
 * or to check (a mailbox missing, a lookup or ledger unavailable, the review not running, a race)
 * and still counts as a hiccup. A Record, so a new refusal must be classified to compile.
 */
const POLICY_HOLD_REFUSALS: Record<PrincipalSendRefusal, boolean> = {
  // Operational: something was missing, unreadable or raced.
  mailbox_unavailable: false,
  unknown_mailbox: false,
  ambiguous_mailbox: false,
  not_found: false,
  lookup_failed: false,
  no_recipients: false,
  draft_changed: false,
  send_unconfirmed: false,
  no_band_review: false,
  no_send_ledger: false,
  thread_unreadable: false,
  principal_addresses_unreadable: false,
  provenance_unreadable: false,
  // #2589: a contact lookup failed, not a rule; it counts as a hiccup like the reads above.
  contacts_unreadable: false,
  // The principal's own settings, and deliberate send rules.
  setting_off: true,
  not_requested: true,
  approval_replay: true,
  principal_only: true,
  review_hold: true,
  outsider_originated: true,
  origin_unknown: true,
  not_latest_message: true,
  financial_details: true,
  // The autonomous limits (D4): each is a rule that held the reply for the principal.
  not_curia_draft: true,
  draft_changed_since_curia: true,
  not_a_reply: true,
  principal_address_recipient: true,
  reply_to_principal_address: true,
  recipient_not_on_thread: true,
  too_many_recipients: true,
  mailing_list: true,
  has_attachments: true,
  thread_cooldown: true,
  daily_cap: true,
  // #2591: the earlier hold stands; refusing a repeat attempt is the rule working.
  already_held: true,
};

/** Whether a principal-send refusal is a policy hold rather than a failure (#2587). */
export function isPolicyHoldRefusal(refusal: PrincipalSendRefusal): boolean {
  return POLICY_HOLD_REFUSALS[refusal];
}

/** `result` marked as a policy hold (#2587). Used at each guard that refuses by design. */
function asPolicyHold<T extends OutboundSendResult>(result: T): T {
  return { ...result, policyHold: true };
}

/** `result` without the policy-hold mark: the guard could not run, so it is a failure (#2587). */
function withoutPolicyHold<T extends OutboundSendResult>(result: T): T {
  const failure = { ...result };
  delete failure.policyHold;
  return failure;
}

/**
 * Whether any finding records a check that could not run rather than a judgement (#2587): a
 * filter stage or the judge failed, the reviewer was unavailable, a tier was unresolvable. The
 * block still stands; it is just a failure on the console, not a policy hold.
 */
function findingsUnjudged(findings: readonly FilterFinding[]): boolean {
  return findings.some((f) => f.unjudged === true || f.rule === FILTER_ERROR_RULE);
}

/**
 * A content-filter block (#1051, #1158). A policy hold (#2587) only when the filter actually
 * judged the message; a stage that threw or a judge that was unavailable is a failure.
 */
function contentFilterBlock(blockedReason: string, findings: readonly FilterFinding[]): OutboundSendResult {
  const result: OutboundSendResult = { success: false, blockedReason, blockedRules: findings.map((f) => f.rule) };
  return findingsUnjudged(findings) ? result : asPolicyHold(result);
}

/** limit, other, or judgement (the default for a refusal about the reply itself). */
export function refusalKindOf(refusal: PrincipalSendRefusal): RefusalKind {
  if (LIMIT_REFUSALS.has(refusal)) return 'limit';
  return OTHER_REFUSALS.has(refusal) ? 'other' : 'judgement';
}

/**
 * The first daily-cap stop in a rolling 24h files this notice (digest items are immutable). It
 * names the reply that hit the limit (SF10), with the mailbox when there are several. The limits are
 * checked before the reply itself is (latest message, financial details, band review), so no limit
 * text says the reply was otherwise ready to send.
 */
function dailyLimitNotice(what: string, where: string): string {
  return `Reached the daily limit of ${AUTONOMOUS_DAILY_CAP} replies Curia sends on its own. Waiting because of the daily limit: ${what}${where}. Later replies it would have sent wait in your Drafts too, until you send them or the limit resets.`;
}

/** sendPrincipalDraft's result (#2474). */
/** sendPrincipalDraft's options (#2474). */
export interface PrincipalDraftSendOptions {
  authority: SendAuthorityInput;
  taskEventId?: string;
  conversationId?: string;
  /** The mailbox to send from: the only one asked for the draft. Absent: the one holding it. */
  mailbox?: string;
}

export interface PrincipalDraftSendResult extends OutboundSendResult {
  /** Nothing was sent and the draft is still in the principal's Drafts folder. */
  leftAsDraft?: true;
  refusal?: PrincipalSendRefusal;
  /**
   * Why it was not sent, for the principal's triage summary (#2475, Task 19): `limit` (the daily
   * cap or the thread cooldown, nothing about the reply itself), `judgement` (Curia's own call on
   * the reply), `other` (a failure, an off setting or a missing mailbox). Set with `refusal`.
   */
  refusalKind?: RefusalKind;
  /** On success: every non-principal recipient, lowercased. */
  to?: string[];
  subject?: string;
  /** On success: the mailbox the draft was sent from, as resolved here (a named one or the holder). */
  mailboxId?: string;
}

/** One send's autonomy config read (#2312). `failed`: the read threw (`error`); config is then null. */
interface AutonomyRead {
  config: AutonomyConfig | null;
  failed: boolean;
  error?: unknown;
}

/** What a band hold replays on approval: the same shape as reExecRecipe (#2159). */
interface SendRecipe {
  toolName: string;
  partialPayload?: Record<string, unknown>;
  description: string;
  /** Used instead of `description` when the hold is a personal-data ask (#2312). */
  askDescription?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns a redacted form of a recipient identifier safe to write to logs.
 * Keeps the first 3 and last 3 characters so the log entry is still useful for
 * debugging (e.g. "joh***com" for an email, "+12***444" for a phone) without
 * logging the full address.
 *
 * Examples:
 *   "joe@example.com"  → "joe***com"
 *   "+14155552671"     → "+14***671"
 *   "abc"              → "***"        (too short — redact fully)
 */
function redactId(value: string): string {
  if (value.length <= 6) return '***';
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

/**
 * A relay originator's contact id, safe for logs (#1320). An unresolved sender's id is its raw
 * address or number (stampOriginator), so it is redacted like any other recipient id.
 */
function loggableContactId(contactId: string): string {
  return isUuid(contactId) ? contactId : redactId(contactId);
}

/**
 * Whether a send belongs to a turn an unverified principal match started (GHSA-p49r-jqh2-v668):
 * its originator says so, or, for a relayed reply with no originator, the dispatcher's flag.
 */
function unverifiedRequester(options: { originator?: TaskOriginator; requesterUnverified?: boolean } | undefined): boolean {
  return options?.requesterUnverified === true || hasUnauthenticatedPrincipalLineage({ originator: options?.originator });
}

/** Every To address of an email request, primary first (#2273). */
function emailToAddresses(request: EmailSendRequest): string[] {
  return [request.to, ...(request.additionalTo ?? [])];
}

/**
 * The once-per-window relay-budget notice (#1320), addressed exactly as the held relay was:
 * same channel, account and principal address, with the body replaced and any threading or
 * attachments dropped, so nothing of the held message rides along.
 */
function relayNoticeRequest(request: OutboundSendRequest, text: string, subject: string): OutboundSendRequest {
  switch (request.channel) {
    case 'email':
      return { channel: 'email', to: request.to, subject, body: text, ...(request.accountId ? { accountId: request.accountId } : {}) };
    case 'slack':
      return { channel: 'slack', slackChannelId: request.slackChannelId, ...(request.slackUserId ? { slackUserId: request.slackUserId } : {}), message: text };
    case 'sms':
      return { channel: 'sms', recipient: request.recipient, message: text };
    case 'web':
      return { channel: 'web', recipient: 'principal', message: text };
    case 'signal':
      return { channel: 'signal', ...(request.recipient ? { recipient: request.recipient } : {}), message: text };
  }
}

/**
 * Build a principal-safe summary of WHY an outbound message was blocked, for the
 * principal notification body. The summary gives the principal something actionable without
 * re-leaking the offending content into their mailbox (and through the email
 * provider that carries the notification).
 *
 * Per-finding policy, keyed on the rule name:
 *   - Stage-2 LLM judge findings (rule prefix `llm-judge-`) carry an ABSTRACT,
 *     redaction-safe detail by construction: the judge prompt forbids quoting the
 *     offending value. Their detail is therefore safe to surface, and it is exactly
 *     the "judge's reason" the principal needs to understand the block.
 *   - Stage-1 deterministic-rule findings (`secret-pattern`, `internal-structure`,
 *     `system-prompt-fragment`) and any other rule can have the matched fragment
 *     embedded in their detail (a secret, an internal marker). For those we surface ONLY the rule name — never the
 *     detail. This preserves the existing "no sensitive content in the notification"
 *     invariant for the deterministic stage.
 */
/**
 * The reasons of a hold a bounce or block outranked (#2333), as sentences to append when nobody
 * can rewrite the send (a saved draft, a relayed reply), so they still apply. Rule details only.
 */
function heldBesideNote(heldBeside: readonly FilterFinding[] | undefined): string {
  return (heldBeside ?? []).map((f) => ` ${f.detail.replace(/^Held for the principal: /, 'Also, ')}`).join('');
}

function buildBlockReasonSummary(findings: Array<{ rule: string; detail: string }>): string {
  if (findings.length === 0) return 'Content filter (no rule detail available)';
  return findings
    .map((f) => {
      // principal-note-markup's detail is fixed text that tells the agent where the note goes.
      // A band bounce's detail quotes the agent's own sentences, which it needs to fix the
      // message (#2159); it never carries a matched secret or a third party's data.
      const showDetail = (
        f.rule.startsWith('llm-judge-')
        || f.rule === 'principal-note-markup'
        || f.rule === BAND_RULES.ungrounded
        || f.rule === BAND_RULES.unneeded
        // Labels and fixed text only, never values (#2312): the drafter needs them to rewrite.
        || f.rule === BAND_RULES.pii
        || f.rule === BAND_RULES.token
      ) && f.detail;
      return showDetail ? `${f.rule}: ${f.detail}` : f.rule;
    })
    .join('\n');
}

/**
 * A blocked send's recipient that the contact lookup could not tie to a confirmed
 * address (#2033): no contact at all, or a match on an unverified identity only.
 * The second covers a mistyped address that was delivered once before: the gateway
 * recorded it as an unverified `outbound_recipient` contact, and it must not stop
 * counting as suspect from then on.
 */
export interface UnmatchedRecipient {
  identifier: string;
  reason: 'no-contact' | 'unverified';
}

/**
 * Agent-facing note for a blocked send whose recipient matches no contact (#2033).
 *
 * Block reasons describe the content, so an agent with a mistyped address edits
 * the message until it passes. On 2026-10-07 that loop delivered principal-facing
 * content to an invented domain on the fifth try. Naming the recipient points the
 * agent at the address first.
 */
export function formatUnmatchedRecipientNote(unmatched: readonly UnmatchedRecipient[]): string {
  const sentence = (ids: string[], verbOne: string, verbMany: string, rest: string) =>
    ids.length === 0 ? '' : `${ids.join(', ')} ${ids.length === 1 ? verbOne : verbMany} ${rest} `;
  const none = unmatched.filter((u) => u.reason === 'no-contact').map((u) => u.identifier);
  const unverified = unmatched.filter((u) => u.reason === 'unverified').map((u) => u.identifier);
  return (
    'Recipient check: ' +
    sentence(none, 'matches', 'match', 'no known contact.') +
    sentence(unverified, 'matches', 'match', 'only an unverified contact address, one nobody has confirmed.') +
    `The block may be about who this is going to, not what it says. Check the recipient before you rewrite ` +
    `the message. To reach a known person, send by their contact ID, or "${PRINCIPAL_RECIPIENT_ALIAS}" for ` +
    'the principal, instead of typing an address.'
  );
}

/**
 * The recipient lines of the principal's "outbound message blocked" FYI, marking
 * any recipient that matches no contact (#2033). The 2026-10-07 FYIs read as
 * content problems while the address was the problem.
 */
function unmatchedRecipientNotificationLines(intended: string, unmatched: readonly UnmatchedRecipient[]): string[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const label = (u: UnmatchedRecipient) => (u.reason === 'no-contact' ? 'matches no known contact' : 'unverified contact address');
  const forIntended = unmatched.find((u) => same(u.identifier, intended));
  const others = unmatched.filter((u) => !same(u.identifier, intended));
  return [
    `Intended recipient: ${intended}${forIntended ? ` (${label(forIntended)})` : ''}`,
    ...(others.length > 0
      ? [`Other recipients to check: ${others.map((u) => `${u.identifier} (${label(u)})`).join(', ')}`]
      : []),
  ];
}

/**
 * A pending-approval payload for display, minus recipient fields that hold a
 * contact reference (#2033). The caller fills those from the resolved request,
 * so the principal approves a send to an address, not to a bare contact UUID.
 * The stored payload keeps the reference; approval re-resolves it.
 */
function withoutRecipientReferences(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(([key, value]) => {
      if (typeof value !== 'string') return true;
      // to / recipient hold one reference; cc holds a list that may mix them in.
      if (key === 'to' || key === 'recipient') return parseRecipientReference(value) === null;
      if (key === 'cc') return !value.split(',').some((entry) => parseRecipientReference(entry) !== null);
      return true;
    }),
  );
}

/** Node.js network-error `code` values that indicate a transient, retryable failure. */
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
]);

/**
 * True when an error carries a **structured** signal that it is transient/retryable —
 * an HTTP status of 408/429/5xx (`statusCode`/`status`) or a Node network-error `code` —
 * independent of its message text. Callers OR this with a message-regex fallback so a
 * retryable failure is not misclassified as permanent just because the provider only
 * stringified it (#1380 review). Auth/validation (4xx other than 408/429) is not matched.
 */
export function hasTransientErrorSignal(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { statusCode?: unknown; status?: unknown; code?: unknown };
  const status = typeof e.statusCode === 'number' ? e.statusCode
    : typeof e.status === 'number' ? e.status
      : undefined;
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return true;
  return typeof e.code === 'string' && TRANSIENT_ERROR_CODES.has(e.code);
}

/**
 * A named mailbox is not in the configured Nylas client map.
 * Gate C returns this message to the agent instead of escalating (#1832).
 */
export class UnknownEmailAccountError extends Error {
  readonly accountId: string | undefined;

  // No clients at all is a configuration problem, not a misspelled name: say so.
  constructor(accountId: string | undefined, available: readonly string[]) {
    super(
      available.length === 0
        ? 'no email account is configured'
        : `unknown account '${accountId ?? 'primary'}'; available: [${available.join(', ')}]`,
    );
    this.name = 'UnknownEmailAccountError';
    this.accountId = accountId;
  }
}

// How a spot-check summary names each kind of send (#2159 Phase 3), e.g. 'Emailed dana@example.com'.
const SENT_VERB: Record<OutboundSendRequest['channel'], string> = {
  email: 'Emailed', signal: 'Sent a Signal message to', sms: 'Texted', slack: 'Sent a Slack message to', web: 'Sent a phone message to',
};
// A recipient whose contact is younger than this counts as a first contact (#2159 Phase 3).
/** A send failure reason that leaves the outcome unknown: the provider may have delivered it (#2575). */
const UNCONFIRMED_SEND_REASON = /timed? ?out|succeeded but response lacked|response missing timestamp/i;

const FIRST_CONTACT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** What the spot-check pool needs to know about a send's primary recipient. */
interface FirstContactProbe {
  /** A person (an address or a DM), not a group or channel id. */
  person: boolean;
  /** The contact Step 1 resolved, or undefined when none matched. */
  contactId: string | undefined;
  /** Step 1's contact lookup threw, so contactId says nothing. */
  lookupFailed: boolean;
}
/** Which mailbox a draft send goes out from, and what it is recorded as (#2474). */
interface DraftSendProfile {
  mailbox: 'curia' | 'principal';
  /** Recorded on the sent action and named in reports. */
  toolName: string;
  /** Principal mailbox only: who wrote the draft. */
  author?: DraftAuthor;
  /** Principal mailbox only: Curia sending on its own (#2474 PR 2), past the D4 limits. */
  autonomous?: true;
  /** Autonomous only: the highest stakes the sending level lets go without asking. */
  stakesCeiling?: SendStakes;
  /** Autonomous only: the message the reply answers, as the review's origin evidence. */
  origin?: { content: string; at?: string; senderVerified: boolean };
  /**
   * Autonomous only: the thread's non-draft messages. A quote's item is exempt from review only
   * when one of them proves the recipients already had it (quoteItemsToReview; security: the
   * draft body is model-written, so a quote marker in it proves nothing).
   */
  threadMessages?: readonly ThreadMessageProof[];
  /**
   * Autonomous only: the messages every non-principal recipient received, as text, for band
   * review's off-thread question (design D10).
   */
  threadText?: ReadonlyArray<{ at?: string; text: string }>;
  /**
   * Autonomous only (#2589): the answered message's sender and the people it newly copied who
   * this reply goes to, for band review's high-stakes-copy question.
   */
  copied?: { sender: CopiedParty | null; newlyCopied: readonly CopiedParty[] };
}
/** sendEmailDraft's options, passed through to the draft checks unchanged. */
interface DraftSendOptions {
  humanApproved?: boolean;
  principalDirected?: boolean;
  /** The principal approved this draft as written (an approval replay): sent intact (#2312). */
  principalApproved?: boolean;
  /**
   * This call is an approval replay (ctx.humanApproved), as opposed to send-draft's standing
   * `humanApproved: true`, which it sets on every call. No live turn to read the principal's
   * Stage 2 directive from (CR-3).
   */
  approvalReplay?: boolean;
  conversationId?: string;
  taskEventId?: string;
  parentEventId?: string;
  /** What to replay on approval if band review holds this draft (#2159). */
  holdRecipe?: SendRecipe;
}
/**
 * checkDraftSend's verdict: a result that stops the send, or what Steps 3–4 need. The redacted
 * copies and detected items ride along because the audit events must never see raw values (#2312).
 */
type DraftCheckOutcome =
  // held: a principal-mailbox review hold (#2474), its reason. The draft stays; nothing is queued.
  // bounced: the review sent it back to the drafter for one rewrite (not final).
  | { result: OutboundSendResult; held?: string; bounced?: true }
  | {
    proceed: {
      recipient: FirstContactProbe;
      band: { report?: BandReviewReport; signals?: BandReviewSignals };
      detectedItems: BriefDetectedItem[];
      redactedBody: string;
      redactedSubject: string;
      /** The draft's full envelope (To + CC + BCC), or the primary recipient alone. */
      envelope: string[];
      principalIsSoleRecipient: boolean;
    };
  };
/** First line, at most 80 characters: enough to recognise the message on a phone. */
function truncatePreview(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

// The question an ask's approval opens with (#2312); approval delivery rebuilds it from the row.
export { askPreamble };

/**
 * An ask's approval shows any other reason it was held beside the question (#2312): a hold for
 * speaking as the principal below 80 keeps the ask (band-send-review.ts, combine).
 */
function alsoHeld(findings: readonly FilterFinding[]): string[] {
  const other = findings.filter((f) => f.rule !== BAND_RULES.pii);
  return other.length > 0 ? [`Also held by the send review: ${other.map((f) => f.detail).join(' ')}`] : [];
}

/**
 * A personal-data ask as a relayed reply's coordinator wake states it (#2312): human labels and
 * the requester, plus the email it answers so the holding reply can thread under it.
 */
function wakeAskFor(request: OutboundSendRequest, ask: BandReviewAsk): ApprovalWakeAsk {
  const replyTo = request.channel === 'email' && request.replyToMessageId
    ? { messageId: request.replyToMessageId, ...(request.accountId ? { account: request.accountId } : {}) }
    : undefined;
  return { details: describePiiLabels(ask.labels), requester: normalizeCounterparty(ask.requester), ...(replyTo ? { replyTo } : {}) };
}

// ---------------------------------------------------------------------------
// OutboundGateway
// ---------------------------------------------------------------------------

/**
 * Refusal for a send through a Curia email account bound to the principal's own mailbox (#2474).
 * Curia sends from that mailbox only through the ceo-inbox principal-mailbox path.
 */
export const PRINCIPAL_MAILBOX_ACCOUNT_REFUSAL =
  "This email account is the principal's own mailbox. Curia sends from it only through the ceo-inbox specialist, so nothing was sent.";

/**
 * Refusal when the principal's addresses could not be read to check a Curia account (#2475 SF1):
 * the account may or may not be theirs, so nothing is sent, and the reason says so rather than
 * claiming it is the principal's mailbox.
 */
export const MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL =
  "Couldn't verify the sending account just now; nothing was sent; retry shortly.";

export class OutboundGateway {
  /** All configured email accounts: accountId → NylasClient. */
  private readonly nylasClients: Map<string, NylasClient>;
  /**
   * The primary NylasClient — first entry in nylasClients, used for system
   * notifications (blocked-content principal alerts) when no accountId is specified.
   */
  private readonly primaryNylasClient: NylasClient | undefined;
  private readonly signalClient?: SignalRpcClient;
  private readonly signalPhoneNumber?: string;
  private readonly slackClient?: SlackClient;
  private readonly smsClient?: SmsClient;
  private readonly webPush?: import('../channels/web/push-service.js').WebPushService;
  private readonly contactService: ContactService;
  private readonly contentFilter: OutboundContentFilter;
  private readonly bus: EventBus;
  private readonly principalIdentities: ChannelIdentity[];
  private readonly operatorIdentities: ChannelIdentity[];
  private readonly emailAccountAddresses: ReadonlyMap<string, string>;
  private readonly agentPersona?: AgentPersona;
  private readonly conversationEntities?: ConversationEntityState;
  private readonly identityGate: IdentityGateMode;
  private readonly log: Logger;
  private readonly autonomyService?: AutonomyService;
  private readonly piiRedactor?: PiiRedactor;
  private readonly actionLogRepo?: ActionLogRepo;
  /** Set after construction (setApprovalDelivery) — ApprovalDelivery sends through this gateway. */
  private approvalDelivery?: Pick<ApprovalDelivery, 'registerDisplay'>;
  private readonly confidencePipeline?: import('../contacts/confidence-pipeline.js').ConfidencePipeline;
  private readonly exportControlService?: ExportControlService;
  private readonly outboundQueue?: OutboundQueueRepo;
  private readonly outboundQueueReadiness: Map<string, () => boolean>;
  private readonly bandReview?: Pick<BandSendReview, 'review'> & Partial<Pick<BandSendReview, 'releaseHeld'>>;
  private readonly sendEvidence?: Pick<SendEvidenceCollector, 'collect'>;
  private readonly relayBudget?: RelayBudget;
  private readonly principalMailbox?: PrincipalMailboxResolver;
  private readonly principalMailboxIds?: () => Promise<readonly string[]>;
  private readonly defaultMailboxId?: () => Promise<string>;
  private readonly readSendLevel?: SendLevelReader;
  private readonly principalEmailAddressLookup?: () => Promise<readonly string[]>;
  private readonly mailboxAddressLookup?: (mailboxId: string) => Promise<string | undefined>;
  private readonly mailboxLabelLookup?: (mailboxId: string) => Promise<string | undefined>;
  private readonly draftProvenance?: OutboundGatewayConfig['draftProvenance'];
  private readonly sendLedger?: OutboundGatewayConfig['sendLedger'];
  private readonly notificationRecipients?: NotificationRecipientDeps;
  private flushInFlight = new Set<string>();
  /** Backoff timers for HTTP channels that queued on a transient failure (#1380). */
  private flushRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(config: OutboundGatewayConfig) {
    this.nylasClients = config.nylasClients ?? new Map();
    this.primaryNylasClient = this.nylasClients.values().next().value;
    this.signalClient = config.signalClient;
    this.signalPhoneNumber = config.signalPhoneNumber;
    this.slackClient = config.slackClient;
    this.smsClient = config.smsClient;
    this.webPush = config.webPush;
    this.contactService = config.contactService;
    this.contentFilter = config.contentFilter;
    this.bus = config.bus;
    this.principalIdentities = config.principalIdentities ?? [];
    this.operatorIdentities = config.operatorIdentities ?? [];
    this.emailAccountAddresses = config.emailAccountAddresses ?? new Map();
    this.agentPersona = config.agentPersona;
    this.conversationEntities = config.conversationEntities;
    this.identityGate = config.identityGate ?? 'enforce';
    this.log = config.logger.child({ component: 'outbound-gateway' });
    this.autonomyService = config.autonomyService;
    this.piiRedactor = config.piiRedactor;
    this.actionLogRepo = config.actionLogRepo;
    this.confidencePipeline = config.confidencePipeline;
    this.exportControlService = config.exportControlService;
    this.outboundQueue = config.outboundQueue;
    this.outboundQueueReadiness = new Map(config.outboundQueueReadiness ?? []);
    this.bandReview = config.bandReview;
    this.sendEvidence = config.sendEvidence;
    this.relayBudget = config.relayBudget;
    this.principalMailbox = config.principalMailbox;
    this.principalMailboxIds = config.principalMailboxIds;
    this.defaultMailboxId = config.defaultMailboxId;
    this.readSendLevel = config.readSendLevel;
    this.principalEmailAddressLookup = config.principalEmailAddresses;
    this.mailboxAddressLookup = config.mailboxAddress;
    this.mailboxLabelLookup = config.mailboxLabel;
    this.draftProvenance = config.draftProvenance;
    this.sendLedger = config.sendLedger;
    this.notificationRecipients = config.notificationRecipients;
    if (!this.bandReview) {
      // The band review is the send's disclosure review (#2159); without it, sends go out
      // with only the content filter's integrity rules. Warn, not error: test mode's no-send
      // gateway is built without one on purpose. Production always wires it (src/index.ts).
      this.log.warn('outbound-gateway: no band review wired — sends get no disclosure review');
    }
    if (!this.actionLogRepo) {
      // Once here rather than per send: without the repo no autonomous send reaches the
      // spot-check pool (#2159 Phase 3), and that should not be invisible.
      this.log.warn({ actionLogRepo: false }, 'outbound-gateway: spot-check pool disabled: no actionLogRepo');
    }
  }

  /**
   * Channels that can take a web-send fallback, configured clients only, in the
   * default order. Standing preferences are not parsed.
   */
  configuredFallbackChannels(): FallbackChannel[] {
    const configured: FallbackChannel[] = [];
    if (this.signalClient && this.signalPhoneNumber) configured.push('signal');
    if (this.smsClient) configured.push('sms');
    if (this.slackClient) configured.push('slack');
    if (this.nylasClients.size > 0) configured.push('email');
    return orderFallbackChannels(configured);
  }

  /**
   * Register or replace a channel's outbound-queue readiness probe (#1380).
   * Called when an adapter that sets `supportsOutboundQueue` is constructed —
   * SMS readiness depends on adapter start/stop, which happens after gateway boot.
   */
  setOutboundQueueReadiness(channel: string, isReady: () => boolean): void {
    this.outboundQueueReadiness.set(channel, isReady);
  }

  /**
   * Subscribe to `channel.reconnect` so queued messages flush when a transport
   * comes back (#1380). Call once after construction.
   */
  start(): void {
    if (!this.outboundQueue) return;
    this.bus.subscribe('channel.reconnect', 'system', (event) => {
      const e = event as ChannelReconnectEvent;
      void this.flushChannel(e.payload.channel).catch((err) => {
        this.log.error({ err, channel: e.payload.channel }, 'outbound-gateway: queue flush failed');
      });
    });
    this.log.info('Outbound gateway queue flush subscriber registered');
  }

  /**
   * Send an outbound message through the gateway pipeline.
   *
   * Pipeline steps (channel-agnostic):
   *   0. Autonomy gate — score below 'medium' risk threshold blocks all autonomous sends
   *      (skipped when options.humanApproved or options.isSystemNotification is true)
   *   1. Contact blocked check
   *   2. Content filter (fail-closed)
   *   3. Channel dispatch (email → Nylas, signal → signal-cli RPC)
   *
   * @param options.skipNotificationOnBlock  When true, suppress the principal notification
   *   if the content filter blocks this message. Used by the EmailAdapter's
   *   outbound.notification subscriber to break the recursion cycle: without this
   *   guard, a broken content filter (crash → fail-closed) would trigger
   *   send → block → sendNotification → EmailAdapter → send → block → ... infinitely.
   * @param options.humanApproved  When true, skip Step 0 (autonomy gate) only.
   *   The principal is explicitly in the loop. All other safety checks (blocked-contact,
   *   content filter) run normally. See ADR-017.
   * @param options.isSystemNotification  When true, skip Step 0 (autonomy gate) only.
   *   Used for infrastructure alerts sent TO the principal (e.g. approval_requested,
   *   blocked_content). These must never be silenced by the same gate they report on —
   *   if the score is too low to send autonomously, the principal still needs to know about it.
   *   All other safety checks (blocked-contact, content filter) run normally.
   * @param options.recipientSource  Provenance for a contact this send creates (#2071).
   *   Applies to the email To only. Default `outbound_recipient` (unverified), so a
   *   caller that does not set it fails closed. `email-reply` passes
   *   `email_participant` only when To was copied from a From header that is not
   *   an owned mailbox and that passed SPF, DKIM, and DMARC. The gateway cannot
   *   infer that from `replyToMessageId`: `email-send` sets it too. A likely
   *   duplicate still records `outbound_recipient`.
   * @param options.recipientDisplayName  From display name for that duplicate check.
   *   Omitted when the header has no real name. Not sent to the provider.
   */
  async send(
    request: OutboundSendRequest,
    options?: {
      skipNotificationOnBlock?: boolean;
      humanApproved?: boolean;
      isSystemNotification?: boolean;
      /**
       * Who a system notice is for (NOTIFICATION_AUDIENCES), as the outbound.notification event
       * carries it (#2885). With `isSystemNotification` and `operator`, an email to that one
       * address skips the Stage 2 audience-leak judge: the operator is the audience for Curia's
       * own status. Ignored on any other send; every other check still runs.
       */
      systemNoticeAudience?: NotificationAudience;
      /**
       * The pending approval this send is (#2744). A queued send stores it, and the flush
       * binds the provider message id to that row, so a reaction resolves it without the
       * body carrying an approval number. Ignored on a direct send: the caller binds that.
       */
      approvalActionLogId?: number;
      /** Task event ID for action_log traceability. */
      taskEventId?: string;
      /** Conversation ID for action_log context. */
      conversationId?: string;
      /** Parent bus event ID for the outbound.delivered audit row. Dispatcher-routed
       *  sends pass the outbound.message event ID; skill-invoked sends omit it. */
      parentEventId?: string;
      /**
       * Re-execution recipe for the pending_approval lifecycle.
       *
       * Channel adapters opt in to the two-step draft-fallback pattern by providing
       * this object. When present and the send is gated, the gateway writes a
       * pending_approval row using these values so approve-action can invoke the
       * correct skill with the correct payload on principal approval.
       *
       * When absent, no pending_approval row is written and the send returns
       * { gated: true } without an actionRef. Adapters without a re-execution
       * path (e.g. Signal today) simply omit this field.
       */
      /**
       * True when no agent turn is waiting on this send — a dispatcher-relayed reply (#2159).
       * A held approval then wakes the coordinator to deliver it, since nobody reads the
       * blocked result's advisory.
       */
      postTurn?: boolean;
      /** The principal note cut from this relayed reply and queued for the principal: judge evidence (#2312). */
      reportedToPrincipal?: string;
      reExecRecipe?: {
        /** Registered skill name to invoke on approval (e.g. 'send-draft'). */
        toolName: string;
        /**
         * Partial payload to store in the action_log row. May be incomplete at gate
         * time (e.g. draft_id not yet known). Callers fill in missing fields via
         * linkGatedAction() after creating the fallback artifact.
         */
        partialPayload?: Record<string, unknown>;
        /**
         * Human-readable description of the blocked action. Used in the action_log
         * row (visible via list-pending-actions) and the principal notification body.
         */
        description: string;
        /** Used instead of `description` when band review holds the send as a personal-data ask (#2312). */
        askDescription?: string;
      };
      /** Export gate context for attachment bulk-export audit and approval (#201). */
      exportContext?: {
        toolName: string;
        agentId?: string;
        exportItems?: unknown;
      };
      /**
       * Provenance for a contact this send creates when the recipient has none.
       * Email To only. Omitted means `outbound_recipient` (#2071).
       */
      recipientSource?: EmailRecipientSource;
      /**
       * From display name, used only when `recipientSource` is `email_participant`.
       * An address is not a name; omit it and the duplicate check is identifier-only.
       */
      recipientDisplayName?: string;
      /**
       * The principal directed this send. Send skills compute it with
       * isPrincipalDirectedSend(). It narrows the band review to grounding (#2159) and lets
       * the Stage 2 judge read the principal's directive (scenario 34d); every other check
       * still runs. Omitted means not directed (#1870).
       */
      principalDirected?: boolean;
      /**
       * What to replay on approval if band review holds this send (#2159). Same shape as
       * reExecRecipe; used only by the band hold. Falls back to reExecRecipe when absent.
       */
      holdRecipe?: SendRecipe;
      /**
       * Who started the work this send belongs to: the task's originator, which send skills
       * pass through. Used only by the relay budget (#1320). Omitted: never budgeted.
       */
      originator?: TaskOriginator;
      /**
       * The send belongs to a turn an unverified principal match started (GHSA-p49r-jqh2-v668), for a
       * caller with no originator to pass: a relayed reply, which the dispatcher flags. Any hold it
       * raises is marked so, as for an unauthenticated principal originator.
       */
      requesterUnverified?: boolean;
    },
  ): Promise<OutboundSendResult> {
    // Signal and SMS show markdown and em dashes literally (#2886), so the message becomes plain
    // text before anything reads it: the redactor, the content filter, the band review and the
    // audit all see exactly what goes out, and a removed marker cannot fuse text they would
    // have caught (`555-**867**-5309`). The model's own text is kept for the prompt-marker
    // rule alone, whose markers keep their dashes.
    let promptMarkerSource: string | undefined;
    // The email test only narrows the type to a request with `message`.
    if (request.channel !== 'email' && isPlainTextChannel(request.channel)) {
      const plain = toPlainChatText(request.message);
      if (plain !== request.message) {
        promptMarkerSource = request.message;
        request = { ...request, message: plain };
      }
    }

    // Closes the second outbound surface (#2474, design D1): a send through an account bound to
    // the principal's own mailbox would bypass the principal-mailbox send path. Runs before every
    // other step so nothing is gated, recorded or published for it. Fail-closed: a refusal sends nothing.
    // One exception: a system notification whose only recipient is the principal (review-cap notice,
    // emailPrincipal, approval email). It goes from the principal's mailbox to the principal and reaches
    // no third party, and refusing it would silence the alarm bell when the primary account is theirs.
    // A system notification with anyone else on it is still refused.
    // Checked on the raw projection, not isPrincipalRecipient(): that drops Curia's own mailboxes, and
    // here the principal's address is the account's own, which would leave it with no recipient at all.
    const principalOnlyNotice = options?.isSystemNotification === true && request.channel === 'email'
      && (() => {
        const projected = this.projectRecipients(request);
        return projected.length > 0 && projected.every((r) => r.principalEligible && this.isPrincipalOnChannel('email', r.identifier));
      })();
    if (request.channel === 'email' && !principalOnlyNotice) {
      const refusal = await this.principalAccountRefusal(request.accountId);
      if (refusal !== null) {
        this.log.warn(
          { accountId: request.accountId, unverified: refusal === MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL },
          'outbound-gateway: send refused — account is (or may be) the principal\'s own mailbox (#2474)',
        );
        // A verified principal account is the rule working (#2587); an unverifiable one is a
        // failure to check, so it stays a hiccup.
        return refusal === MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL
          ? { success: false, blockedReason: refusal }
          : asPolicyHold({ success: false, blockedReason: refusal });
      }
    }

    // ------------------------------------------------------------------
    // Step 0: Autonomy gate — score below 'medium' threshold blocks all outbound sends
    // ------------------------------------------------------------------
    // Belt-and-suspenders for medium+ skills: even if the execution layer
    // allowed the skill, the gateway independently blocks the actual send
    // when the score is too low. Fail-open if the service is not wired
    // or the config table is missing.
    // One read per send (#2312): this gate and the band review's score share it.
    const autonomy = await this.readAutonomy();
    if (this.autonomyService && options?.humanApproved) {
      // principal is explicitly in the loop — autonomy gate does not apply. Log the bypass
      // so operators can trace every humanApproved send in the log stream. See ADR-017.
      this.log.info(
        { channel: request.channel },
        'outbound-gateway: autonomy gate skipped — humanApproved flag set (principal-authorized action, see ADR-017)',
      );
    } else if (this.autonomyService && options?.isSystemNotification) {
      // Infrastructure alert to the principal — gate must not silence its own alarm bell.
      // A notification about a blocked action still needs to reach the principal regardless
      // of the score that caused the block. All other safety checks still run below.
      this.log.info(
        { channel: request.channel },
        'outbound-gateway: autonomy gate skipped — isSystemNotification flag set (infrastructure alert to one of the two people Curia notifies)',
      );
    } else if (this.autonomyService && this.isPrincipalRecipient(request)) {
      // Agent-to-principal communication — the autonomy gate must not silence
      // the agent's ability to communicate with its oversight authority. Gating
      // principal-bound messages reduces oversight rather than improving it.
      // All other safety checks (blocked-contact, content filter, PII redaction)
      // still run below.
      this.log.info(
        { channel: request.channel },
        'outbound-gateway: autonomy gate skipped — recipient is principal (agent-to-principal communication)',
      );
    } else if (this.autonomyService) {
      // Fail-open on config read only — getConfig() failure must not block sends.
      // The action_log DB write is kept outside this try/catch so a DB error there
      // does NOT cause fail-open; the send stays blocked even if we can't write the row.
      const autonomyConfig = autonomy.config;
      if (autonomy.failed) {
        // DB error — fail-open. Log at warn so anomalies are visible in alerting.
        this.log.warn(
          { err: autonomy.error, channel: request.channel },
          'outbound-gateway: autonomy gate failed to read config — proceeding without gate (fail-open)',
        );
      }

      const sendThreshold = AutonomyService.minScoreForActionRisk('medium');
      if (autonomyConfig !== null && autonomyConfig.score < sendThreshold) {
        this.log.info(
          { channel: request.channel, currentScore: autonomyConfig.score, sendThreshold },
          `outbound-gateway: send blocked by autonomy gate — score < ${sendThreshold}`,
        );
        this.bus.publish('dispatch', createAutonomySendBlocked({
          channel: request.channel,
          currentScore: autonomyConfig.score,
          requiredScore: sendThreshold,
        }, options?.parentEventId)).catch((err) => {
          this.log.warn(
            { err, channel: request.channel },
            'outbound-gateway: failed to publish autonomy.send_blocked event',
          );
        });

        // Two-step draft-fallback: channel adapters opt in by passing reExecRecipe.
        // When present, write a pending_approval row so approve-action can invoke the
        // correct skill on principal approval. DB failure must NOT cause fail-open — the send
        // stays blocked even if the row can't be written (actionRef will be absent).
        let raised: { shortRef: string; approvalNumber: number | null } | undefined;
        if (options?.taskEventId && options?.reExecRecipe) {
          raised = await this.raiseSendApproval(
            request,
            options.reExecRecipe,
            { taskEventId: options.taskEventId, conversationId: options.conversationId, postTurn: options.postTurn, requesterUnverified: unverifiedRequester(options) },
            [`Autonomy score: ${autonomyConfig.score} (threshold: ${sendThreshold})`],
          );
        }

        if (raised) {
          return asPolicyHold({
            success: false,
            gated: true,
            actionRef: raised.shortRef,
            blockedReason: `Autonomy score ${autonomyConfig.score} is below send threshold ${sendThreshold}. ${approvalAdvisory(raised.shortRef, undefined, raised.approvalNumber)}`,
          });
        }

        const refused: OutboundSendResult = {
          success: false,
          gated: true,
          blockedReason:
            `Autonomy score is ${autonomyConfig.score} — direct sends require a score of at least ${sendThreshold}. ` +
            `Use createEmailDraft() for drafts, or ask the principal to raise the score with set-autonomy.`,
        };
        // An approval was attempted and could not be recorded (#2587): the principal is never
        // asked, so this is a failure, a hiccup. With no recipe there was nothing to raise: a hold.
        const approvalFailed = Boolean(options?.taskEventId && options?.reExecRecipe);
        return approvalFailed ? refused : asPolicyHold(refused);
      }
    }

    // Derive a stable recipient identifier for the blocked-contact check and logging.
    // Email: the To address. Signal: phone number (1:1) or base64 group ID.
    // Slack: prefer the peer user id (U…); fall back to conversation id only for logging.
    // SMS: peer E.164. Web: the reserved principal alias.
    const recipientId = request.channel === 'email'
      ? request.to
      : request.channel === 'slack'
        ? (request.slackUserId ?? request.slackChannelId)
        : request.channel === 'sms' || request.channel === 'web'
          ? request.recipient
          : (request.recipient ?? request.groupId ?? '');

    // The message body field differs between channel types.
    const messageBody = request.channel === 'email' ? request.body : request.message;

    // ------------------------------------------------------------------
    // Step 0.5: No-reply / automated recipient guard (email only, #1302)
    // ------------------------------------------------------------------
    // A no-reply address is a dead end: replying there is undeliverable, and it was a
    // recurring source of mis-addressed sends — the coordinator narrating principal-
    // directed status ("pending approval on your end") back down an automated-
    // notification thread, auto-routed to the noreply@ sender (#1302).
    //
    // This is a *recipient* problem, not a *content* problem: the address cannot be
    // fixed by rewriting, so we hard-block (like the Step-1 blocked-contact check
    // below) rather than returning a rewrite-and-retry reason to the agent — which
    // would only invite futile retries against an immutable recipient. We still record
    // an outbound.blocked audit event so the suppression is visible, but we deliberately
    // do NOT send the principal an FYI (these automated notifications are routine; a per-drop
    // alert would be noise — the audit log is the record).
    //
    // Predicate: block only when EVERY recipient classifies as automated (no deliverable
    // human anywhere on the envelope). A normal send that merely CCs a noreply address
    // still reaches its human recipients and is not blocked. Signal is exempt —
    // recipients are phone numbers / group IDs, where "no-reply" has no meaning.
    if (request.channel === 'email') {
      const emailRecipients = this.buildFilterRecipients(request).recipients;
      if (
        emailRecipients.length > 0 &&
        emailRecipients.every((r) => classifyEmailSender(r.email) === 'automated')
      ) {
        this.log.warn(
          { channel: request.channel, recipientId: redactId(recipientId), rule: 'no-reply-recipient' },
          'outbound-gateway: send blocked — all recipients are no-reply/automated addresses',
        );
        const blockId = `block_${randomUUID()}`;
        try {
          // scrubPii() because we run before Step 1.5 PII redaction — the audit event
          // must never carry raw PII, matching the fail-closed redactor-error path below.
          await this.bus.publish('dispatch', createOutboundBlocked({
            blockId,
            conversationId: options?.conversationId ?? '',
            channelId: request.channel,
            content: scrubPii(messageBody),
            recipientId,
            reason: 'no_reply_recipient',
            findings: [{ rule: 'no-reply-recipient', detail: 'All recipients classify as automated/no-reply; message not deliverable' }],
            parentEventId: options?.parentEventId ?? '',
          }));
        } catch (publishErr) {
          this.log.warn(
            { publishErr, blockId },
            'outbound-gateway: failed to publish outbound.blocked event for no-reply recipient — message is still blocked',
          );
        }
        // Terse, terminal result — no blockedRules (that field is the content filter's
        // "here is what to rewrite" affordance; omitting it signals a non-fixable
        // recipient problem, discouraging retry loops).
        return asPolicyHold({ success: false, blockedReason: 'Recipient is a no-reply/automated address; message not deliverable' });
      }
    }

    // ------------------------------------------------------------------
    // Step 1: Contact blocked check + trust level capture
    // ------------------------------------------------------------------
    // Resolve the recipient to a known contact. If they are explicitly blocked
    // by the principal, reject immediately without touching the transport layer or filter.
    // We also capture the contact's tier here for the band review (it weighs an outsider
    // steering Curia) — no extra DB call needed.
    //
    // Fail-open on DB errors: an infra failure should not silently prevent
    // sending. We warn so the anomaly is visible in logs/alerting.
    let recipientTier: ContactTier = 'unknown';
    // Set when the lookup threw, so the band review can tell an outage-caused 'unknown'
    // tier from a genuinely unknown recipient (#1870).
    let recipientTierUnresolved = false;
    let recipientContactId: string | undefined;
    let recipientIdentityVerified = false;
    // The contact record's name, for an ask's wording only (#2312).
    let recipientName: string | undefined;
    try {
      const contact = await this.contactService.resolveByChannelIdentity(request.channel, recipientId);
      if (contact !== null) {
        // Use tier for the blocked check (issue #945); tier='blocked' == old status='blocked'.
        if (contact.tier === 'blocked') {
          this.log.warn(
            { channel: request.channel, recipientId: redactId(recipientId), contactId: contact.contactId },
            'outbound-gateway: send blocked — recipient is blocked',
          );
          return asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' });
        }
        // Capture tier for the band review, and the contact UUID for the
        // audit and delivery events (the PII redactor no longer uses it for a principal bypass).
        recipientTier = contact.tier;
        recipientContactId = contact.contactId;
        recipientIdentityVerified = contact.verified === true;
        recipientName = contact.displayName;
      }
    } catch (err) {
      // DB or service error — log at warn and proceed.
      // recipientTier stays 'unknown', which is the safe/conservative fallback; the band
      // review is told the lookup failed.
      recipientTierUnresolved = true;
      this.log.warn(
        { err, channel: request.channel, recipientId: redactId(recipientId) },
        'outbound-gateway: contact resolution failed, proceeding without blocked check',
      );
    }

    // The rest of the envelope (further To, CC): a blocked contact anywhere on
    // it is refused, not only the primary (#2273). Fail-open, as above.
    // Every resolved person recipient's tier, for the band review's ask (#2312).
    const recipientTiers: Record<string, ContactTier> = {};
    // Contact ids for link coverage, from verified identities only (#2312): an unverified
    // address on a linked contact must not count as that contact.
    const recipientContactIds: Record<string, string> = {};
    if (recipientContactId !== undefined && recipientIdentityVerified) recipientContactIds[normalizeCounterparty(recipientId)] = recipientContactId;
    if (!recipientTierUnresolved && recipientContactId !== undefined) recipientTiers[normalizeCounterparty(recipientId)] = recipientTier;
    const blockedOther = await this.findBlockedRecipient(
      request.channel,
      this.personRecipients(request).filter((id) => id.toLowerCase() !== recipientId.toLowerCase()),
      { failClosed: false, tiers: recipientTiers, contactIds: recipientContactIds },
    );
    if (blockedOther?.kind === 'blocked') {
      this.log.warn(
        { channel: request.channel, recipientId: redactId(blockedOther.identifier), contactId: blockedOther.contactId },
        'outbound-gateway: send blocked — a recipient is blocked',
      );
      return asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' });
    }

    // After Step 1 so a blocked recipient is reported as blocked, not as an
    // unresolved identity (#1818).
    const identityBlock = await this.blockForUnresolvedIdentity({
      request,
      messageBody,
      recipientId,
      options,
    });
    if (identityBlock) {
      // Its reason names "an external recipient", never which one (#2033).
      return this.withUnmatchedRecipientNote(
        identityBlock,
        await this.findUnmatchedRecipients(request.channel, this.personRecipients(request)),
      );
    }

    // ------------------------------------------------------------------
    // Step 1.25: Bulk export controls — attachments only (#201)
    // ------------------------------------------------------------------
    let exportAuditItems: ExportItem[] | undefined;
    if (
      this.exportControlService
      && request.channel === 'email'
      && request.attachments
      && request.attachments.length > 0
    ) {
      const rawExportItems = Array.isArray(options?.exportContext?.exportItems)
        ? options.exportContext.exportItems as Array<Record<string, unknown>>
        : undefined;
      const exportEval = await this.exportControlService.evaluateGatewayAttachments({
        attachments: request.attachments.map((a) => ({
          filename: a.filename,
          nodeId: a.nodeId,
          sensitivity: a.sensitivity,
        })),
        destination: extractDestinationFromEmailRequest(request.to),
        exportItems: rawExportItems?.map((e) => ({
          node_id: typeof e['node_id'] === 'string' ? e['node_id'] : undefined,
          label: typeof e['label'] === 'string' ? e['label'] : undefined,
          sensitivity: typeof e['sensitivity'] === 'string' ? e['sensitivity'] : undefined,
        })),
        humanApproved: options?.humanApproved,
      });

      if (exportEval) {
        const { outcome, items } = exportEval;

        if (outcome.action === 'block') {
          this.log.warn(
            { channel: request.channel, recipientId: redactId(recipientId), code: outcome.code },
            'outbound-gateway: export blocked — restricted bulk export',
          );
          return this.withUnmatchedRecipientNote(
            asPolicyHold({ success: false, blockedReason: outcome.message }),
            await this.findUnmatchedRecipients(request.channel, this.personRecipients(request)),
          );
        }

        if (outcome.action === 'approval_required') {
          this.log.info(
            { channel: request.channel, code: outcome.code, itemCount: items.length },
            'outbound-gateway: export requires principal approval',
          );
          const itemSummary = ExportControlServiceClass.formatItemSummary(items);
          let actionRef: string | undefined;
          let rowId: number | undefined;
          if (this.actionLogRepo && options?.taskEventId && options?.reExecRecipe) {
            const recipe = options.reExecRecipe;
            const candidateRef = generateShortRef();
            try {
              rowId = await this.actionLogRepo.insert({
                taskId: options.taskEventId,
                conversationId: options.conversationId ?? undefined,
                toolName: recipe.toolName,
                actionRisk: 'medium',
                outcome: 'pending_approval',
                shortRef: candidateRef,
                description: recipe.description,
                payload: recipe.partialPayload ?? {},
                ...(unverifiedRequester(options) ? { requesterUnverified: true } : {}),
                expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
              });
              actionRef = candidateRef;
            } catch (err) {
              this.log.error({ err }, 'outbound-gateway: failed to write export-gate action_log row');
            }
          }
          // As at the score gate (raiseSendApproval): the number insert() allocated, read back
          // by row id (#2159 Phase 3). actionRef and rowId are set together.
          const approvalNumber = actionRef && this.actionLogRepo && rowId !== undefined
            ? await readApprovalNumber(this.actionLogRepo, rowId, this.log)
            : null;
          // As at the score gate: no notification (#2159); the agent delivers it.
          if (actionRef && options?.reExecRecipe) {
            this.approvalDelivery?.registerDisplay(actionRef, {
              preamble: outcome.message,
              payload: {
                ...withoutRecipientReferences(options.reExecRecipe.partialPayload ?? {}),
                // The display shows the resolved addresses; the stored payload keeps the references.
                ...(request.channel === 'email'
                  ? { to: emailToAddresses(request).join(', '), ...(request.cc && request.cc.length > 0 ? { cc: request.cc.join(', ') } : {}) }
                  : {}),
                export_items: items.map((i) => ({ node_id: i.nodeId, label: i.label, sensitivity: i.sensitivity })),
              },
              extraLines: [`Items:\n${itemSummary}`],
              approvalNumber,
            });
            // actionRef is set only after an insert that required taskEventId, so it is present.
            await this.queueApprovalMention(actionRef, options.reExecRecipe.description, options.taskEventId ?? options.parentEventId ?? '', options.conversationId ?? undefined);
          }
          const held: OutboundSendResult = {
            success: false,
            gated: true,
            actionRef,
            blockedReason: `${outcome.message}\n\n${itemSummary}${actionRef ? `\n\n${approvalAdvisory(actionRef, undefined, approvalNumber)}` : ''}`,
          };
          // As at the score gate (#2587): an approval that was attempted and not recorded is a
          // failure, since nobody will be asked. No recipe means nothing to raise: a hold.
          const approvalFailed = Boolean(options?.taskEventId && options?.reExecRecipe) && actionRef === undefined;
          return approvalFailed ? held : asPolicyHold(held);
        }

        if (outcome.action === 'allow') {
          exportAuditItems = items;
        }
      }
    }

    // ------------------------------------------------------------------
    // Step 1.5: PII redaction — strip PII from message body before the content
    // filter sees it. This ensures the filter operates on clean content and that
    // any PII-containing message that slips past detection doesn't reach the wire.
    //
    // Fail-closed: if the redactor throws, block the message. Sending unredacted
    // PII through a broken redactor is worse than dropping the message.
    //
    // Optional: when piiRedactor is not configured, redactedBody == messageBody
    // and the pipeline behaves identically to the pre-redaction behaviour.
    // Built once and reused by Step 2: the redactor's principal bypass keys on the same
    // sole-recipient computation as the content filter (#2312).
    //
    // The band review (#2312), not the redactor, decides each disclosure. When the review will
    // run, the PII is detected, the filter gets a redacted copy, and the message goes out as
    // written only if the review authorizes every item. An approved replay (humanApproved)
    // goes out intact: the principal approved this exact message. Otherwise (a system
    // notice, the principal alone, no review wired) the redacted copy is sent.
    const { recipients, principalIncluded, principalIsSoleRecipient, privilegedSoleAudience } = this.buildFilterRecipients(request);
    // The principal and/or the operator, nobody else (operator conversations design §8): band
    // review and redaction treat it like the principal alone. The operator already reads the
    // database these replies describe. principalIsSoleRecipient itself is not widened: the
    // autonomy exemption and the principal carve-outs still need the principal alone.
    const privateAudience = principalIsSoleRecipient || privilegedSoleAudience;
    const bandReviewRuns = this.bandReview !== undefined
      && !options?.isSystemNotification && !options?.humanApproved && !privateAudience;
    const sendIntact = options?.humanApproved === true;
    // The redacted copy: what the content filter and the audit events see. When no review
    // runs it is also what is sent; under band review it never goes on the wire.
    let redactedBody = messageBody;
    // Email subjects can contain PII just as the body can — track a separate
    // variable so we can pass the cleaned subject to dispatchEmail() below.
    let redactedSubject: string | undefined = request.channel === 'email' ? request.subject : undefined;
    // What goes on the wire. The redacted copy, except under band review, where it stays raw.
    let sendBody = messageBody;
    let sendSubject = redactedSubject;
    // The personal data the band review rules on (#2312), `P1…` in order body, subject, quote.
    const detectedItems: BriefDetectedItem[] = [];
    // Labels of what the redactor changed, reported on the send result (#2312).
    const appliedRedactions: NonNullable<OutboundSendResult['redactions']> = [];
    // An approved replay's quoted thread holds details the principal was not shown (#2312).
    let dropIntactQuote = false;
    if (this.piiRedactor && sendIntact) {
      this.log.info(
        { channel: request.channel },
        'outbound-gateway: PII detection skipped — an approved send goes out as the principal approved it',
      );
      // Sent as written, but the content filter and the audit events still get redacted copies.
      redactedBody = this.redactedCopy(messageBody, request.channel, recipientId);
      if (request.channel === 'email' && request.subject) redactedSubject = this.redactedCopy(request.subject, 'email', recipientId);
      // The approval showed the body and subject. A reply's quote is rebuilt at send time and was
      // never shown, so personal details in it go out only after a review: here, without it.
      // Unless everyone it reaches was on the quoted message, as for a reviewed send.
      if (request.channel === 'email' && request.htmlQuote && !(await this.quoteIsExempt(request, recipients))) {
        try {
          dropIntactQuote = this.piiRedactor.detect(request.htmlQuote, 'email', { recipientId, principalIsSoleRecipient: privateAudience }).length > 0;
        } catch (err) {
          this.log.warn({ err }, 'outbound-gateway: PII redactor threw scanning an approved reply\'s quote — sending without it');
          dropIntactQuote = true;
        }
        if (dropIntactQuote) this.log.info('outbound-gateway: approved reply sent without its quoted message — the quote has details the approval did not show');
      }
    } else if (this.piiRedactor && bandReviewRuns) {
      const redactor = this.piiRedactor;
      const quoteExempt = request.channel === 'email' && request.htmlQuote ? await this.quoteIsExempt(request, recipients) : false;
      try {
        const ctx = { recipientId, principalIsSoleRecipient: privateAudience };
        const detectIn = (text: string | undefined, field: BriefDetectedItem['field']): DetectedPii[] => {
          if (!text) return [];
          const found = redactor.detect(text, request.channel, ctx);
          for (const item of found) {
            detectedItems.push({ id: `P${detectedItems.length + 1}`, label: item.label, text: item.matched, field });
          }
          return found;
        };
        const bodyItems = detectIn(messageBody, 'body');
        const subjectItems = request.channel === 'email' ? detectIn(request.subject, 'subject') : [];
        // Quoted history shown back to people who were on it is not a disclosure (#2312): the
        // quote's items are ruled only when someone on this send was not on the quoted message.
        if (request.channel === 'email' && request.htmlQuote) {
          if (quoteExempt) {
            this.log.debug({ channel: request.channel }, 'outbound-gateway: quote not reviewed — every recipient was on the quoted message');
          } else {
            detectIn(request.htmlQuote, 'quote');
          }
        }
        // audit: false — nothing is redacted on the wire, so no outbound.pii_redacted.
        redactedBody = redactor.apply(messageBody, bodyItems, request.channel, ctx, { audit: false }).content;
        if (request.channel === 'email' && request.subject) {
          redactedSubject = redactor.apply(request.subject, subjectItems, request.channel, ctx, { audit: false }).content;
        }
      } catch (err) {
        return this.blockForRedactorError(err, request, messageBody, recipientId, options);
      }
    } else if (this.piiRedactor) {
      // No band review wired (a gateway built without one): redact. An email's quoted thread is
      // not scanned or redacted here: that is the pre-#2312 behavior. Band review covers quotes above.
      try {
        const redactionResult = await this.piiRedactor.redact(
          messageBody,
          request.channel,
          { recipientId, principalIsSoleRecipient: privateAudience },
        );
        redactedBody = redactionResult.content;
        for (const r of redactionResult.redactions) {
          appliedRedactions.push({ label: r.patternLabel, field: 'body' });
        }
        // Redact the subject too — same channel policy applies.
        if (request.channel === 'email' && request.subject) {
          const subjectResult = await this.piiRedactor.redact(
            request.subject,
            request.channel,
            { recipientId, principalIsSoleRecipient: privateAudience },
          );
          redactedSubject = subjectResult.content;
          for (const r of subjectResult.redactions) {
            appliedRedactions.push({ label: r.patternLabel, field: 'subject' });
          }
        }
      } catch (err) {
        return this.blockForRedactorError(err, request, messageBody, recipientId, options);
      }
      sendBody = redactedBody;
      sendSubject = redactedSubject;
    }

    // ------------------------------------------------------------------
    // Step 2: Content filter
    // ------------------------------------------------------------------
    // Fail-closed: if the filter throws for any reason, treat the message as blocked.
    // A crashing filter is a security anomaly — better to miss a send than let
    // potentially dangerous content through an unchecked pipeline.
    let filterPassed = false;
    let filterFindings: Array<{ rule: string; detail: string }> = [];

    try {
      const filterResult = await this.contentFilter.check({
        content: redactedBody,
        ...(redactedSubject ? { subject: redactedSubject } : {}),
        // Only the prompt-marker rule reads it; it reports a fingerprint, never text (#2886).
        ...(promptMarkerSource !== undefined ? { promptMarkerSource } : {}),
        // The field name is email-centric but the semantics are "the intended recipient
        // identifier": a Signal send passes the phone number or group id.
        recipientEmail: recipientId,
        conversationId: '',
        channelId: request.channel,
        principalDirected: options?.principalDirected === true,
        // send()'s humanApproved is set only on an approval replay (ctx.humanApproved).
        ...(await this.principalDirectiveOption(options, principalIsSoleRecipient, options?.humanApproved === true)),
        recipients,
        principalIncluded,
        principalIsSoleRecipient,
        privilegedSoleAudience,
        // An operator notice to the operator alone (#2885): Stage 2 skips it, nothing else does.
        ...(options?.isSystemNotification === true && options.systemNoticeAudience === 'operator'
          && request.channel === 'email' && recipients.length === 1 && !principalIncluded
          ? { operatorNotice: true }
          : {}),
      });
      filterPassed = filterResult.passed;
      filterFindings = filterResult.findings;
    } catch (err) {
      // Filter crash — treat as blocked with a synthetic finding
      this.log.warn(
        { err, channel: request.channel, recipientId: redactId(recipientId) },
        'outbound-gateway: content filter threw — treating as blocked (fail-closed)',
      );
      filterPassed = false;
      filterFindings = [{ rule: FILTER_ERROR_RULE, detail: 'Content filter threw an unexpected error' }];
    }

    if (!filterPassed) {
      // Build a human-readable reason from just the rule names (not the full detail
      // which may contain sensitive data fragments that triggered the rule).
      const ruleNames = filterFindings.map((f) => f.rule).join('; ');
      this.log.warn(
        { channel: request.channel, recipientId: redactId(recipientId), rules: ruleNames },
        'outbound-gateway: outbound message blocked by content filter',
      );

      const blockId = `block_${randomUUID()}`;
      // Full reason string (with detail) goes into the bus event for forensics/audit,
      // NOT into any user-facing or notification surface.
      const fullReason = filterFindings.map((f) => `${f.rule}: ${f.detail}`).join('; ');
      // Principal-safe reason for the principal notification: surfaces the judge's abstract
      // reason but never a Stage-1 finding's (potentially sensitive) detail. See
      // buildBlockReasonSummary for the per-rule policy.
      const reasonSummary = buildBlockReasonSummary(filterFindings);
      // Recipients that match no contact (#2033). The judge reasons about content
      // only, so without this the agent rewrites the body to a wrong address.
      const unmatched = await this.findUnmatchedRecipients(request.channel, this.personRecipients(request));

      // Publish the blocked event for audit logging and downstream consumers.
      // Capture the event so we can link the outbound.notification to it via parentEventId.
      // Use redactedBody so the audit event itself does not contain unredacted PII.
      const blockedEvent = createOutboundBlocked({
        blockId,
        conversationId: options?.conversationId ?? '',
        channelId: request.channel,
        content: redactedBody,
        recipientId,
        reason: fullReason,
        findings: filterFindings,
        parentEventId: options?.parentEventId ?? '',
      });
      try {
        await this.bus.publish('dispatch', blockedEvent);
      } catch (publishErr) {
        this.log.warn(
          { publishErr, blockId },
          'outbound-gateway: failed to publish outbound.blocked event — message is still blocked',
        );
      }

      // Queue an FYI for the principal's digest (#2159). Block notices used to be emailed
      // on their own; they are informational (#1051) — the agent already has the reason and
      // may rewrite and retry — so they wait for the digest like other notices.
      //
      // skipNotificationOnBlock is still honoured: the EmailAdapter sets it when delivering a
      // system notification, and a blocked notification must not report itself (#206).
      if (!options?.skipNotificationOnBlock) {
        await this.queueBlockReport(
          [
            `Outbound ${request.channel} message blocked by the content filter. The agent was told why and may rewrite it and retry.`,
            `Reason: ${reasonSummary}`,
            ...unmatchedRecipientNotificationLines(recipientId, unmatched),
            `Block ${blockId}; audit event ${blockedEvent.id}.`,
          ].join('\n'),
          options?.conversationId,
          blockedEvent.id,
        );
      } else {
        // A system notification's own delivery was blocked (e.g. the filter is in a broken
        // state). The principal will not hear about this block; the audit log has it.
        this.log.error(
          { blockId, channel: request.channel },
          'outbound-gateway: notification delivery was blocked by content filter — recursion guard active, principal will NOT receive this alert',
        );
      }
      // Surface the principal-safe reason summary and the rule name(s) to the
      // caller (#1051). reasonSummary (computed above via buildBlockReasonSummary)
      // obeys the same per-rule safety contract as the principal notification — it only
      // includes an LLM-judge finding's abstract detail, never a Stage-1 rule's
      // matched fragment. Surfacing it here gives the agent's tool-use loop enough
      // signal to rewrite the message and retry organically; blockedRules carries
      // the specific rule category (rule names only) so it can fix the root cause.
      return this.withUnmatchedRecipientNote(
        contentFilterBlock(reasonSummary, filterFindings),
        unmatched,
      );
    }

    // ------------------------------------------------------------------
    // Step 2.4: Relay budget (#1320)
    // ------------------------------------------------------------------
    // An outside contact can only cause so many immediate messages to the principal. Sends to
    // the principal alone skip the band review below, so this is the only limit on them. Over
    // budget, the relay goes to the digest. Runs after the content filter, so blocked content is
    // never queued and the digest gets redacted text. An email with attachments is never held:
    // a digest item carries text only, so the files would be lost.
    const carriesAttachments = request.channel === 'email' && (request.attachments?.length ?? 0) > 0;
    const relayOriginator = principalIsSoleRecipient && this.relayBudget && !carriesAttachments
      ? budgetedOriginator(options)
      : null;
    // The originator whose slot this send took. Given back below if the send then fails, so a
    // relay that never reached the principal doesn't count against the contact.
    let relaySlot: string | null = null;
    if (relayOriginator) {
      if (this.relayBudget!.tryAcquire(relayOriginator.contactId) === 'allowed') {
        relaySlot = relayOriginator.contactId;
      } else {
        const deferred = await this.deferRelay(request, redactedBody, redactedSubject, relayOriginator, options);
        // No withRedactions here: deferral needs principalIsSoleRecipient, which is also the
        // redactor's bypass, so nothing was redacted.
        if (deferred) return deferred;
        // The digest item could not be recorded: deliver after all. Noise beats a lost message.
      }
    } else if (
      principalIsSoleRecipient && this.relayBudget && !options?.originator && options?.taskEventId
      && !options.isSystemNotification && !options.humanApproved && !options.principalDirected && !options.postTurn
    ) {
      // A skill send (it has a task, and it isn't an adapter relay or a system notice) with no
      // originator. Every send skill should pass one; without it the budget can't count this send.
      this.log.warn(
        { channel: request.channel, taskEventId: options.taskEventId },
        'outbound-gateway: send to the principal alone has no originator — the relay budget cannot count it',
      );
    }

    // ------------------------------------------------------------------
    // Step 2.5: Band review (#2159) — the escalation judge's brief.
    // ------------------------------------------------------------------
    // Skipped for system notifications, for sends the principal approved (they read this
    // exact message), and for the principal alone (nobody else reads it).
    let bandReport: BandReviewReport | undefined;
    let bandSignals: BandReviewSignals | undefined;
    // The review would stop the send only for the quote's details: it goes without the quote.
    let dropQuote = false;
    if (bandReviewRuns) {
      // People in the finalized set (Curia's own addresses dropped; a group or channel id is
      // still not an audience member), so `recipients` and `principalRecipients` agree. A group
      // send has no person recipients, so the review names the group id instead. A send that
      // addresses only Curia itself is still reviewed (fail closed), with no outside audience.
      const people = new Set(this.personRecipients(request).map((p) => p.toLowerCase()));
      const reviewRecipients = recipients.map((r) => r.email).filter((id) => people.has(id.toLowerCase()));
      const outcome = await this.runBandReview({
        request,
        autonomy,
        // The message as written: the review rules on the raw detected items it contains.
        content: sendBody,
        auditContent: redactedBody,
        recipients: reviewRecipients.length > 0 || people.size > 0 ? reviewRecipients : [recipientId],
        principalRecipients: recipients.filter((r) => r.isPrincipal).map((r) => r.email),
        detectedItems,
        recipientTier,
        recipientTiers,
        ...(Object.keys(recipientContactIds).length > 0 ? { recipientContactIds } : {}),
        ...(recipientName ? { requester: { id: recipientId, name: recipientName } } : {}),
        ...(sendSubject !== undefined ? { subject: sendSubject } : {}),
        options,
      });
      if (outcome.result) return outcome.result;
      bandReport = outcome.report;
      bandSignals = outcome.signals;
      dropQuote = outcome.dropQuote !== undefined;
    }

    // Spot-check pool (#2159 Phase 3): a send Curia made on its own. Not a system notice, a
    // send the principal approved or directed, or a message to the principal alone.
    const sampled = !options?.isSystemNotification && !options?.humanApproved
      && options?.principalDirected !== true && !principalIsSoleRecipient;
    const sampleArgs = {
      channel: request.channel,
      toolName: options?.exportContext?.toolName ?? `${request.channel}-send`,
      recipientLabel: this.personRecipients(request).join(', ') || recipientId,
      recipient: {
        // A Signal group or Slack channel is never a first contact: no contact stands for it.
        person: recipientId.length > 0
          && this.personRecipients(request).some((id) => id.toLowerCase() === recipientId.toLowerCase()),
        contactId: recipientContactId,
        lookupFailed: recipientTierUnresolved,
      },
      band: { report: bandReport, signals: bandSignals },
      options,
    };

    // ------------------------------------------------------------------
    // Step 3: Channel dispatch + contact promotion
    // ------------------------------------------------------------------
    // After a successful send, promote the recipient contact from provisional →
    // confirmed (or create one if none exists). The act of sending is the principal's
    // implicit trust confirmation — replies from this person should never be held.
    //
    // IMPORTANT: pass sendBody here, not request.body / request.message.
    // The dispatch methods read the body/message field from the request object
    // they receive — if we pass the original `request`, the unredacted content
    // reaches Nylas / signal-cli even though redactedBody was computed above.
    // sendBody is raw under band review, which authorized every detected item, and on a band
    // approved replay, which the principal approved as written (#2312).
    //
    // The spot-check preview is the redacted copy whenever the wire is raw: a sample row is
    // not where a disclosure the review authorized should be repeated (#2312).
    // Only the review fills detectedItems; naming it here keeps a future path that detects
    // without reviewing from sending raw behind a redacted audit copy.
    const rawOnWire = bandReviewRuns && detectedItems.length > 0;
    // The outbound.delivered content never carries raw values: the redacted copy whenever the
    // wire may be raw (#2312), an intact replay's included.
    const auditBody = redactedBody;
    // What the review let go out raw, by label: the audit's record of the disclosure.
    const disclosed = rawOnWire
      ? { disclosed: detectedItems.filter((i) => !(dropQuote && i.field === 'quote')).map(({ label, field }) => ({ label, field })) }
      : {};
    if (request.channel === 'email') {
      // Provenance lives on the request so a queued payload keeps it. Only send()
      // options set it; a value already on the request is dropped. dispatchEmail
      // copies named provider fields, so Nylas never sees these (#2071).
      const toSend: EmailSendRequest = { ...request, body: sendBody, subject: sendSubject };
      delete toSend.recipientSource;
      delete toSend.recipientDisplayName;
      // Quoted history, not the agent's text: dropping it is not a cut (#2312).
      if (dropQuote || dropIntactQuote) {
        delete toSend.htmlQuote;
        delete toSend.quoteParticipants;
      }
      this.signEmail(toSend, options?.isSystemNotification === true);
      if (options?.recipientSource === 'email_participant') {
        toSend.recipientSource = 'email_participant';
        const fromName = options.recipientDisplayName?.trim();
        if (fromName) toSend.recipientDisplayName = fromName;
      }
      const result = await this.dispatchOrEnqueue(
        toSend,
        () => this.dispatchEmail(toSend),
        options?.isSystemNotification === true,
        options?.approvalActionLogId,
      );
      if (result.success && !result.queued) {
        // A system notice is Curia reporting its own trouble, not correspondence (#2710,
        // ADR-068): recording its recipient as a contact would give the operator a tier and let
        // their mail clear the unknown-sender hold — they are told, never talked with. The
        // principal is already a contact, so principal-routed notices are unaffected.
        // A To copied from Curia's own message has not written to us (#2273).
        if (toSend.toFromOwnMessage !== true && options?.isSystemNotification !== true) {
          await this.promoteOrCreateRecipientContact(
            'email',
            recipientId,
            toSend.recipientSource,
            toSend.recipientDisplayName,
          );
        }
        await this.publishDelivered({
          channel: 'email',
          recipientId,
          recipientContactId,
          // Redacted when the review sent details raw: the audit event never carries them (#2312).
          content: rawOnWire || sendIntact ? this.redactedCopy(toSend.body, 'email', recipientId) : toSend.body,
          conversationId: options?.conversationId,
          taskEventId: options?.taskEventId,
          messageId: result.messageId,
          ...(result.threadId ? { threadId: result.threadId } : {}),
          parentEventId: options?.parentEventId,
          ...disclosed,
          ...(exportAuditItems && exportAuditItems.length > 0
            ? {
              exportAudit: {
                destination: formatDestination(extractDestinationFromEmailRequest(request.to)),
                items: exportAuditItems,
                toolName: options?.exportContext?.toolName,
                agentId: options?.exportContext?.agentId,
              },
            }
            : {}),
        });
        if (sampled) {
          await this.recordSentAction({
            ...sampleArgs,
            preview: rawOnWire || sendIntact ? (redactedSubject || redactedBody) : (toSend.subject || toSend.body),
          });
        }
      }
      if (bandReport && result.success) await this.publishBandReport(bandReport, options);
      if (!result.success) await this.publishFailed({ channel: 'email', recipientId, reason: result.blockedReason }, options);
      if (relaySlot && !result.success) this.relayBudget!.release(relaySlot);
      return this.withRedactions(result, appliedRedactions, toSend.body, toSend.subject);
    }

    if (request.channel === 'slack') {
      const toSend = { ...request, message: sendBody };
      const result = await this.dispatchOrEnqueue(toSend, () => this.dispatchSlack(toSend), options?.isSystemNotification === true, options?.approvalActionLogId);
      // Contact resolution uses slackUserId (U…) when provided; inbound auto-creates
      // contacts from Slack user ids. Skip promoteOrCreate on conversation ids.
      if (result.success && !result.queued) {
        await this.publishDelivered({
          channel: 'slack',
          recipientId,
          recipientContactId,
          content: auditBody,
          conversationId: options?.conversationId,
          taskEventId: options?.taskEventId,
          messageId: result.messageId,
          parentEventId: options?.parentEventId,
          ...disclosed,
        });
        if (sampled) await this.recordSentAction({ ...sampleArgs, preview: redactedBody });
      }
      if (bandReport && result.success) await this.publishBandReport(bandReport, options);
      if (!result.success) await this.publishFailed({ channel: 'slack', recipientId, reason: result.blockedReason }, options);
      if (relaySlot && !result.success) this.relayBudget!.release(relaySlot);
      return this.withRedactions(result, appliedRedactions, sendBody);
    }

    if (request.channel === 'sms') {
      const toSend = { ...request, message: sendBody };
      const result = await this.dispatchOrEnqueue(toSend, () => this.dispatchSms(toSend), options?.isSystemNotification === true, options?.approvalActionLogId);
      if (result.success && !result.queued) {
        await this.promoteOrCreateRecipientContact('sms', request.recipient);
        await this.publishDelivered({
          channel: 'sms',
          recipientId,
          recipientContactId,
          content: auditBody,
          conversationId: options?.conversationId,
          taskEventId: options?.taskEventId,
          messageId: result.messageId,
          parentEventId: options?.parentEventId,
          ...disclosed,
        });
        if (sampled) await this.recordSentAction({ ...sampleArgs, preview: redactedBody });
      }
      if (bandReport && result.success) await this.publishBandReport(bandReport, options);
      if (!result.success) await this.publishFailed({ channel: 'sms', recipientId, reason: result.blockedReason }, options);
      if (relaySlot && !result.success) this.relayBudget!.release(relaySlot);
      return this.withRedactions(result, appliedRedactions, sendBody, undefined, promptMarkerSource !== undefined);
    }

    if (request.channel === 'web') {
      const delivery = this.webPush
        ? await this.webPush.deliver(sendBody)
        : { outcome: 'unconfigured' as const, detail: 'The phone app is not available on this Curia.' };
      let result: OutboundSendResult;
      if ('detail' in delivery) {
        result = {
          success: false,
          webDelivery: delivery.outcome,
          blockedReason: delivery.detail,
          webDeliveryDetail: delivery.detail,
        };
      } else {
        result = { success: true, webDelivery: delivery.outcome };
      }
      if (result.success) {
        await this.publishDelivered({
          channel: 'web',
          recipientId,
          recipientContactId,
          content: auditBody,
          conversationId: options?.conversationId,
          taskEventId: options?.taskEventId,
          parentEventId: options?.parentEventId,
          ...disclosed,
        });
        if (sampled) await this.recordSentAction({ ...sampleArgs, preview: redactedBody });
      }
      if (bandReport && result.success) await this.publishBandReport(bandReport, options);
      if (relaySlot && !result.success) this.relayBudget!.release(relaySlot);
      return this.withRedactions(result, appliedRedactions, sendBody);
    }

    {
      const toSend: SignalOutboundRequest = { ...request, message: sendBody };
      const result = await this.dispatchOrEnqueue(toSend, () => this.dispatchSignal(toSend), options?.isSystemNotification === true, options?.approvalActionLogId);
      // Only promote for 1:1 Signal sends — group sends use a groupId, not an individual
      // phone number. Creating a contact for a group token would pollute the contacts table
      // and would not help with inbound replies (which come from member numbers, not the group ID).
      if (result.success && !result.queued && request.recipient) {
        await this.promoteOrCreateRecipientContact('signal', request.recipient);
      }
      // Emit the audit event for all successful Signal sends (both 1:1 and group).
      // messageId is the signal-cli send timestamp — correlates with reaction targetTimestamp (#1479).
      if (result.success && !result.queued) {
        await this.publishDelivered({
          channel: 'signal',
          recipientId,
          recipientContactId,
          content: auditBody,
          conversationId: options?.conversationId,
          taskEventId: options?.taskEventId,
          messageId: result.messageId,
          parentEventId: options?.parentEventId,
          ...disclosed,
        });
        if (sampled) await this.recordSentAction({ ...sampleArgs, preview: redactedBody });
      }
      if (bandReport && result.success) await this.publishBandReport(bandReport, options);
      if (!result.success) await this.publishFailed({ channel: 'signal', recipientId, reason: result.blockedReason }, options);
      if (relaySlot && !result.success) this.relayBudget!.release(relaySlot);
      return this.withRedactions(result, appliedRedactions, sendBody, undefined, promptMarkerSource !== undefined);
    }
  }

  /**
   * Attach what redaction changed to a successful send result (#2312), and the delivered body
   * of a Signal or SMS send that went out as converted plain text (#2886), so the send skills
   * store what the recipient saw. Failures carry nothing: nothing reached the recipient, so
   * there is no delivered content to report.
   */
  private withRedactions(
    result: OutboundSendResult,
    applied: NonNullable<OutboundSendResult['redactions']>,
    sentContent: string,
    sentSubject?: string,
    converted = false,
  ): OutboundSendResult {
    if (!result.success || (applied.length === 0 && !converted)) return result;
    return {
      ...result,
      ...(applied.length > 0 ? { redactions: [...applied] } : {}),
      sentContent,
      ...(sentSubject !== undefined ? { sentSubject } : {}),
    };
  }

  /**
   * A redacted copy of sent text for an audit event (#2312): what tier redaction would have
   * sent, never published as a redaction. Without a redactor, or if it throws, the best-effort
   * scrubber stands in: the audit must not carry values.
   */
  private redactedCopy(text: string, channel: string, recipientId: string): string {
    if (!this.piiRedactor) return scrubPii(text);
    try {
      const ctx = { recipientId };
      return this.piiRedactor.apply(text, this.piiRedactor.detect(text, channel, ctx), channel, ctx, { audit: false }).content;
    } catch (err) {
      this.log.warn({ err, channel }, 'outbound-gateway: PII redactor threw building an audit copy — scrubbing it instead');
      return scrubPii(text);
    }
  }

  /**
   * The content filter's `principalDirective` for this send (scenario 34d): the principal's own
   * directing message, so the Stage 2 judge can release identifiers and financial details that
   * message asks to send. Read only for a principal-directed send that reaches a third party
   * (the judge skips a principal-only send, so reading would be wasted).
   *
   * Fail-closed and non-throwing: no collector, no drafting turn, a failed read, or a turn that
   * is not a live principal turn with a readable message all return {} (Stage 2 releases
   * nothing, as before) with a warn, so a principal-directed block can be traced to it.
   *
   * An approval replay (`replay`) returns {} at once with a debug log (CR-3): it is
   * principal-directed (isPrincipalDirectedSend counts humanApproved) but is not a live turn, so
   * there is no message to read. Collecting would cost an audit read and warn on every replay.
   * The release is withheld there too, which is as before: the principal approved this message,
   * and the replay still runs the content filter like any send.
   *
   * TODO(#2312 follow-up): band review (Step 2.5) collects evidence for the same turn again.
   * Its collect() scope differs (prior bounced turns, decision scope), so sharing the result
   * would mean threading a pre-collected value through BandSendReview; one extra audit read
   * per principal-directed send was judged cheaper than that coupling.
   */
  private async principalDirectiveOption(
    options: { principalDirected?: boolean; taskEventId?: string } | undefined,
    principalIsSoleRecipient: boolean,
    replay: boolean,
  ): Promise<{ principalDirective?: string }> {
    if (options?.principalDirected !== true || principalIsSoleRecipient) return {};
    if (replay) {
      this.log.debug({ taskEventId: options.taskEventId }, 'outbound-gateway: approval replay has no live turn — Stage 2 judge gets no directive');
      return {};
    }
    if (!this.sendEvidence) {
      this.log.warn('outbound-gateway: principal-directed send but no evidence collector wired — Stage 2 judge gets no directive');
      return {};
    }
    if (!options.taskEventId) {
      this.log.warn('outbound-gateway: principal-directed send has no drafting turn — Stage 2 judge gets no directive');
      return {};
    }
    try {
      const read = principalDirectiveFrom(await this.sendEvidence.collect([options.taskEventId]));
      if (!read.ok) {
        this.log.warn(
          { taskEventId: options.taskEventId, reason: read.reason },
          'outbound-gateway: principal\'s directing message not usable — Stage 2 judge gets no directive',
        );
        return {};
      }
      // The one branch that lets Stage 2 release what the principal asked for: logged (never the
      // text) so a released identifier can be traced to a directed judgement, not a judge miss.
      this.log.info(
        { taskEventId: options.taskEventId, directiveChars: read.text.length },
        'outbound-gateway: Stage 2 judge runs with the principal\'s directive',
      );
      return { principalDirective: read.text };
    } catch (err) {
      // collect() is documented never to throw; guard anyway so a throw cannot block the send
      // for the wrong reason. Failing here only withholds the release.
      this.log.warn(
        { err, taskEventId: options.taskEventId },
        'outbound-gateway: reading the principal\'s directing message threw — Stage 2 judge gets no directive',
      );
      return {};
    }
  }

  /**
   * Step 1.5's fail-closed path: the PII redactor threw, so the message is blocked. Sending
   * unredacted PII through a broken redactor is worse than dropping the message.
   */
  private async blockForRedactorError(
    err: unknown,
    request: OutboundSendRequest,
    messageBody: string,
    recipientId: string,
    options: { conversationId?: string; parentEventId?: string } | undefined,
  ): Promise<OutboundSendResult> {
    this.log.error(
      { err, channel: request.channel, recipientId: redactId(recipientId) },
      'outbound-gateway: PiiRedactor threw — blocking message (fail-closed)',
    );
    const blockId = `block_${randomUUID()}`;
    try {
      await this.bus.publish('dispatch', createOutboundBlocked({
        blockId,
        conversationId: options?.conversationId ?? '',
        channelId: request.channel,
        // scrubPii() as a safety fallback — the redactor itself failed, so we apply
        // a best-effort scrub before writing anything to the audit log. This ensures
        // no raw PII leaks into the audit trail even on a redactor failure path.
        content: scrubPii(messageBody),
        recipientId,
        reason: 'pii_redactor_error',
        findings: [{ rule: 'pii_redactor_error', detail: 'PiiRedactor threw an unexpected error' }],
        parentEventId: options?.parentEventId ?? '',
      }));
    } catch (publishErr) {
      this.log.warn(
        { publishErr, blockId },
        'outbound-gateway: failed to publish outbound.blocked event for PII redactor error',
      );
    }
    return this.withUnmatchedRecipientNote(
      { success: false, blockedReason: 'pii_redactor_error' },
      await this.findUnmatchedRecipients(request.channel, this.personRecipients(request)),
    );
  }

  /** Whether this channel is registered for durable queueing (#1380). */
  private isQueueableChannel(channel: string): boolean {
    return !!this.outboundQueue && this.outboundQueueReadiness.has(channel);
  }

  /** Transport ready for wire dispatch; unknown channels are treated as ready. */
  private isChannelOutboundReady(channel: string): boolean {
    const probe = this.outboundQueueReadiness.get(channel);
    return probe ? probe() : true;
  }

  /**
   * Dispatch immediately, or enqueue when the channel opted into outbound
   * queueing and is currently unavailable (#1380).
   */
  private async dispatchOrEnqueue(
    request: OutboundSendRequest,
    dispatch: () => Promise<OutboundSendResult>,
    systemNotification = false,
    approvalActionLogId?: number,
  ): Promise<OutboundSendResult> {
    if (this.isQueueableChannel(request.channel) && !this.isChannelOutboundReady(request.channel)) {
      return this.enqueueInsteadOfDrop(request, systemNotification, approvalActionLogId);
    }
    const result = await dispatch();
    if (
      !result.success
      && result.queueable
      && this.isQueueableChannel(request.channel)
    ) {
      const queued = await this.enqueueInsteadOfDrop(request, systemNotification, approvalActionLogId);
      // A send whose outcome is unknown (timed out, or accepted without an id) may have been
      // delivered. If the queue then refuses it too, the queue's reason would read as a definite
      // failure: keep the original unconfirmed result so publishFailed stays silent (#2575).
      if (!queued.success && UNCONFIRMED_SEND_REASON.test(result.blockedReason ?? '')) {
        return result;
      }
      // HTTP channels (SMS) may stay "ready" while the provider is briefly down —
      // schedule a flush retry since no socket reconnect event will fire.
      if (queued.queued && this.isChannelOutboundReady(request.channel)) {
        this.scheduleFlushRetry(request.channel);
      }
      return queued;
    }
    return result;
  }

  /** Retry flush after a transient queueable failure with no disconnect event. */
  private scheduleFlushRetry(channel: string, delayMs = 30_000): void {
    if (this.flushRetryTimers.has(channel)) return;
    const timer = setTimeout(() => {
      this.flushRetryTimers.delete(channel);
      void this.flushChannel(channel).catch((err) => {
        this.log.error({ err, channel }, 'outbound-gateway: scheduled queue flush failed');
      });
    }, delayMs);
    // Don't keep the process alive solely for a flush retry.
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.flushRetryTimers.set(channel, timer);
  }

  /**
   * Persist a post-policy send for later delivery (#1380).
   * Returns success+queued so callers do not treat a durable queue as a drop.
   */
  private async enqueueInsteadOfDrop(
    request: OutboundSendRequest,
    systemNotification = false,
    approvalActionLogId?: number,
  ): Promise<OutboundSendResult> {
    if (!this.outboundQueue) {
      return { success: false, blockedReason: 'Outbound queue not configured' };
    }
    try {
      const { id } = await this.outboundQueue.enqueue(request, {
        systemNotification,
        ...(typeof approvalActionLogId === 'number' ? { approvalActionLogId } : {}),
      });
      this.log.info(
        { channel: request.channel, queueId: id },
        'outbound-gateway: channel disconnected — message queued for reconnect flush',
      );
      return { success: true, queued: true, messageId: id };
    } catch (err) {
      if (err instanceof OutboundQueueFullError) {
        this.log.warn({ channel: request.channel }, err.message);
        return { success: false, blockedReason: err.message };
      }
      this.log.error({ err, channel: request.channel }, 'outbound-gateway: failed to enqueue message');
      return { success: false, blockedReason: 'Failed to queue message while channel disconnected' };
    }
  }

  /**
   * Flush pending queue rows for a channel after reconnect (#1380).
   * Delete + audit each successful send immediately — external dispatch cannot
   * roll back, so an all-or-nothing DELETE after the loop would duplicate-deliver
   * earlier rows on the next flush. Stop on first failure; later rows stay queued.
   */
  async flushChannel(channel: string): Promise<{ flushed: number; skipped: boolean }> {
    if (!this.outboundQueue) return { flushed: 0, skipped: true };
    if (this.flushInFlight.has(channel)) {
      return { flushed: 0, skipped: true };
    }
    this.flushInFlight.add(channel);
    try {
      if (!this.isChannelOutboundReady(channel)) {
        this.log.debug({ channel }, 'outbound-gateway: flush skipped — still unavailable');
        return { flushed: 0, skipped: true };
      }

      const pending = await this.outboundQueue.listPending(channel);
      if (pending.length === 0) return { flushed: 0, skipped: false };

      let flushed = 0;
      for (const row of pending) {
        let result: OutboundSendResult;
        if (row.payload.channel === 'signal') {
          result = await this.dispatchSignal(row.payload);
        } else if (row.payload.channel === 'slack') {
          result = await this.dispatchSlack(row.payload);
        } else if (row.payload.channel === 'sms') {
          result = await this.dispatchSms(row.payload);
        } else if (row.payload.channel === 'email') {
          result = await this.dispatchEmail(row.payload);
        } else {
          result = { success: false, blockedReason: `Unknown channel in queue: ${row.channel}` };
        }

        if (!result.success) {
          this.log.warn(
            { channel, queueId: row.id, blockedReason: result.blockedReason },
            'outbound-gateway: flush stopped — remaining rows stay queued for next reconnect',
          );
          // Transient provider outage — try again later without waiting for a socket event.
          if (result.queueable) {
            this.scheduleFlushRetry(channel);
          }
          break;
        }

        // External send already happened — delete this row before the next dispatch.
        await this.outboundQueue.deleteByIds([row.id]);

        // Before the delivered event: its subscriber also binds from the body, and the first
        // binding wins. The id names the approval that was queued, which a forged line in the
        // body must not replace (#2744).
        await this.bindFlushedApproval(row.approvalActionLogId, row.payload.channel, result.messageId, result.threadId);

        const sent = row.payload.channel === 'email'
          ? row.payload.body
          : row.payload.message;
        // A queued row may hold details the band review authorized raw: the audit event always
        // gets a redacted copy (#2312), so it never carries them.
        const content = this.redactedCopy(sent, row.payload.channel, row.recipient);
        // A queued system notice must not create a contact (#2710): the flag travelled with the
        // row, so the flush path treats it exactly like the direct one.
        if (!row.systemNotification) {
          if (row.payload.channel === 'signal' && row.payload.recipient) {
            await this.promoteOrCreateRecipientContact('signal', row.payload.recipient);
          } else if (row.payload.channel === 'sms') {
            await this.promoteOrCreateRecipientContact('sms', row.payload.recipient);
          } else if (row.payload.channel === 'email' && row.payload.toFromOwnMessage !== true) {
            const provenance = emailProvenanceFromPayload(row.payload);
            await this.promoteOrCreateRecipientContact(
              'email',
              row.payload.to,
              provenance.source,
              provenance.displayName,
            );
          }
        }

        await this.publishDelivered({
          channel: row.payload.channel,
          recipientId: row.recipient,
          content,
          messageId: result.messageId,
          // A queued approval email binds its thread from this (#2333): reaction-approval-mapper.
          ...(result.threadId ? { threadId: result.threadId } : {}),
        });
        flushed += 1;
      }

      this.log.info(
        { channel, flushed, pending: pending.length },
        'outbound-gateway: queue flush complete',
      );
      return { flushed, skipped: false };
    } finally {
      this.flushInFlight.delete(channel);
    }
  }

  /**
   * Bind a queued approval to the message the flush just sent (#2744). Signal and Slack
   * reactions key on the provider message id. An approval email is answered on its thread.
   * A direct send binds itself; this is only the path that did not have the provider id yet.
   */
  private async bindFlushedApproval(
    actionLogId: number | undefined,
    channel: string,
    messageId: string | undefined,
    threadId: string | undefined,
  ): Promise<void> {
    if (actionLogId == null || !this.actionLogRepo) return;
    try {
      if (messageId && (channel === 'signal' || channel === 'slack')) {
        await this.actionLogRepo.bindDeliveryMessage(actionLogId, channel, messageId);
      }
      if (threadId && channel === 'email') {
        await this.actionLogRepo.bindDeliveryMessage(actionLogId, 'email-thread', threadId);
      }
    } catch (err) {
      // The message is already on its way. A reply still resolves the approval.
      this.log.warn(
        { err, actionLogId, channel },
        'outbound-gateway: queued approval was sent, but binding the message failed — a reply still works',
      );
    }
  }

  /**
   * Publish a system notification event to the bus so it routes through the standard
   * outbound safety pipeline (content filter + blocked-contact check) via the
   * EmailAdapter's outbound.notification subscriber.
   *
   * This replaces the former direct dispatchEmail() calls that bypassed the content
   * filter. The notification body is always a hardcoded template (no LLM-generated
   * content) addressed to one of the two people Curia tells about its own trouble, so
   * the filter will always pass.
   *
   * The recipient is resolved here, from the notification type (#2710, ADR-068): callers
   * state what happened and never name an address. An operator-routed type goes to the
   * operator when one is set and to the principal otherwise; a principal-routed type always
   * goes to the principal. When there is no address at all, nothing is sent to anyone else:
   * the miss is logged at error level and audited, because a fallback to the other person
   * would break the no-duplication rule.
   *
   * Returns whether the notice was published for delivery. False means it reached no one:
   * either there was no address (audited), or the bus refused the publish (logged). Neither
   * throws — a notifier must not fail the operation it is reporting on.
   */
  async sendNotification(
    request: OutboundNotificationRequest,
    parentEventId?: string,
  ): Promise<boolean> {
    const audience = notificationAudience(request.notificationType);

    // Nothing can deliver a publish right now: an email adapter subscribes to
    // outbound.notification when it starts, and until then the event reaches no one. Checked
    // here, once, so every caller gets the same answer instead of each one re-checking (#2710).
    if (!this.canDeliverNotifications()) {
      this.log.warn(
        { notificationType: request.notificationType, audience },
        'outbound-gateway: no adapter delivers notifications yet — the notice is not published',
      );
      await this.auditUndeliveredNotification(request.notificationType, 'delivery_unavailable', parentEventId);
      return false;
    }

    let recipient: string | null = null;
    try {
      recipient = this.notificationRecipients
        ? (await resolveNotificationRecipient(request.notificationType, this.notificationRecipients))?.email ?? null
        : null;
    } catch (err) {
      // Resolving reads the operator setting and the live principal email; either can throw
      // (a closed pool, a refresh mid-flight). That is still "no address", not a crash path.
      this.log.error(
        { err, notificationType: request.notificationType, audience },
        'outbound-gateway: could not resolve a notification recipient',
      );
      recipient = null;
    }

    if (!recipient) {
      this.log.error(
        { notificationType: request.notificationType, audience },
        'outbound-gateway: no address for a system notification — nothing sent, and nothing sent to the other person',
      );
      await this.auditUndeliveredNotification(request.notificationType, 'no_recipient', parentEventId);
      return false;
    }

    try {
      await this.bus.publish(
        'dispatch',
        createOutboundNotification({ ...request, recipient, audience, parentEventId }),
      );
      return true;
    } catch (err) {
      // Non-fatal — the original block/hold is already recorded. Log so the anomaly
      // is visible in alerting but do not throw; the caller's primary operation (block
      // or hold) has already completed successfully.
      this.log.error(
        { err, notificationType: request.notificationType, audience },
        'outbound-gateway: failed to publish outbound.notification event',
      );
      // A notice nobody will receive: audit the miss too, so the failure is visible in the log an
      // operator reads. The bus may be the broken part; that attempt failing is logged as well.
      await this.auditUndeliveredNotification(request.notificationType, 'publish_failed', parentEventId);
      return false;
    }
  }

  /**
   * Record that a system notification had no address, so an operator can see a notice that
   * reached nobody (#2710). The audit row is the whole point: the alternative is a silent
   * drop. Best-effort by design — the bus write-ahead audit can itself fail (Postgres down is
   * the usual reason an address is missing late), and that failure is logged rather than
   * thrown, because the caller is already reporting trouble.
   */
  private async auditUndeliveredNotification(
    notificationType: OutboundNotificationRequest['notificationType'],
    reason: OutboundNotificationUndeliveredPayload['reason'],
    parentEventId?: string,
  ): Promise<void> {
    try {
      await this.bus.publish(
        'dispatch',
        createOutboundNotificationUndelivered(
          { notificationType, audience: notificationAudience(notificationType), reason },
          parentEventId,
        ),
      );
    } catch (err) {
      this.log.error(
        { err, notificationType },
        'outbound-gateway: could not audit an undelivered system notification',
      );
    }
  }

  /**
   * Whether a channel adapter that delivers notifications is subscribed right now (#2710).
   * Callers that do work before publishing — minting a sign-in link, retrying an owed notice —
   * ask first, so a notice that cannot go anywhere does not cost a link or write an audit row on
   * every retry. `sendNotification` checks it too; this is the cheap pre-check, not a substitute.
   */
  canDeliverNotifications(): boolean {
    const canDeliver = this.notificationRecipients?.canDeliver;
    if (!canDeliver) return true;
    try {
      return canDeliver();
    } catch (err) {
      this.log.warn({ err }, 'outbound-gateway: could not tell whether notifications are deliverable');
      return false;
    }
  }

  /**
   * Give the gateway the approval-delivery service (#2159). Set after construction because
   * ApprovalDelivery sends through this gateway; without it the gate sites still write rows
   * and the delivered approval renders the stored payload.
   */
  setApprovalDelivery(approvalDelivery: Pick<ApprovalDelivery, 'registerDisplay'>): void {
    this.approvalDelivery = approvalDelivery;
  }

  /**
   * Write a pending_approval row for a held send, register what the principal will be shown,
   * queue its one digest mention, and wake the coordinator for a relayed reply (#2159).
   * Nobody is notified here: the agent that tried the send delivers the approval on one
   * channel with deliver-approval. Returns the short ref and approval number (#2159 Phase 3;
   * null when the row has none), or undefined when there is no action log or the row could not
   * be written (the send stays held either way). `preamble` replaces the recipe's description
   * at the top of what the principal is shown (an ask's question, #2312); the row and its
   * digest mention keep the description. `disclosureAsk` is stored in its own column, never
   * in the replayed payload, so approving or denying the row records the principal's answer.
   * `ask` tells a relayed reply's coordinator wake that this is a personal-data request.
   */
  private async raiseSendApproval(
    request: OutboundSendRequest,
    recipe: SendRecipe,
    ctx: { taskEventId: string; conversationId?: string | null; postTurn?: boolean; requesterUnverified?: boolean },
    extraLines: string[],
    preamble?: string,
    disclosureAsk?: DisclosureAsk,
    ask?: BandReviewAsk,
  ): Promise<{ shortRef: string; approvalNumber: number | null } | undefined> {
    const actionLogRepo = this.actionLogRepo;
    if (!actionLogRepo) {
      this.log.warn({ channel: request.channel }, 'outbound-gateway: no action log wired — a held send cannot raise an approval');
      return undefined;
    }
    // Hoist candidateRef so the display registration names the row the insert wrote.
    const candidateRef = generateShortRef();
    let rowId: number;
    try {
      rowId = await actionLogRepo.insert({
        taskId: ctx.taskEventId,
        conversationId: ctx.conversationId ?? undefined,
        toolName: recipe.toolName,
        actionRisk: 'medium',
        outcome: 'pending_approval',
        shortRef: candidateRef,
        description: recipe.description,
        payload: recipe.partialPayload ?? {},
        ...(disclosureAsk ? { disclosureAsk } : {}),
        // A send an unverified principal match started: delivered only on a verified channel (GHSA-p49r-jqh2-v668).
        ...(ctx.requesterUnverified === true ? { requesterUnverified: true } : {}),
        expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
      });
    } catch (err) {
      this.log.error(
        { err, channel: request.channel, taskEventId: ctx.taskEventId },
        'outbound-gateway: failed to write action_log row for a held send — send is still blocked, actionRef will be absent',
      );
      return undefined;
    }
    // insert() allocated the number inside its transaction but returns only the id.
    const approvalNumber = await readApprovalNumber(actionLogRepo, rowId, this.log);
    // Show the principal the resolved recipients, not the stored contact references (#2033).
    const displayPayload = enrichGatewayApprovalPayload(
      withoutRecipientReferences(recipe.partialPayload ?? {}),
      request.channel === 'email'
        ? { to: emailToAddresses(request).join(', '), cc: request.cc?.join(', '), subject: request.subject, body: request.body }
        : request.channel === 'slack'
          // `recipient` is the field the approval renderer shows (#2033).
          ? { slackChannelId: request.slackChannelId, recipient: request.slackUserId ?? request.slackChannelId, message: request.message }
          : { recipient: request.recipient, message: request.message },
    );
    this.approvalDelivery?.registerDisplay(candidateRef, {
      preamble: preamble ?? recipe.description,
      payload: displayPayload,
      extraLines,
      approvalNumber,
    });
    await this.queueApprovalMention(candidateRef, recipe.description, ctx.taskEventId, ctx.conversationId ?? undefined);
    if (ctx.postTurn) {
      await this.wakeCoordinatorToDeliver(candidateRef, recipe.description, ctx.taskEventId, ask ? wakeAskFor(request, ask) : undefined);
    }
    return { shortRef: candidateRef, approvalNumber };
  }

  /**
   * Whether a send went to someone Curia has not dealt with before, for the spot-check pool
   * (#2159 Phase 3). Send skills address recipients by contact UUID (ADR-047), so a
   * first-time recipient normally already has a contact, made moments earlier by
   * contact-create. "First contact" therefore means a person recipient whose contact is
   * under a day old, or who has no contact at all. A group or channel is never one, and
   * neither is a recipient whose lookup failed: an outage is not evidence of novelty.
   * Never throws.
   */
  private async isFirstContact(recipient: FirstContactProbe): Promise<boolean> {
    if (!recipient.person || recipient.lookupFailed) return false;
    if (recipient.contactId === undefined) return true;
    try {
      const contact = await this.contactService.getContact(recipient.contactId);
      // Resolved a moment ago but gone now (merged or deleted): no contact exists, which
      // is the no-contact case above.
      if (!contact) return true;
      return Date.now() - contact.createdAt.getTime() < FIRST_CONTACT_WINDOW_MS;
    } catch (err) {
      this.log.warn(
        { err, contactId: recipient.contactId },
        'outbound-gateway: could not read the recipient contact for the spot-check first contact signal — recording it as not a first contact',
      );
      return false;
    }
  }

  /**
   * Put an autonomous send in the spot-check pool (#2159 Phase 3). Not for system notices,
   * principal-approved or principal-directed sends, or the principal alone: those are not
   * Curia acting on its own. Never throws; the send has already gone out.
   */
  private async recordSentAction(args: {
    channel: OutboundSendRequest['channel'];
    toolName: string;
    recipientLabel: string;
    preview: string;
    /** The send's primary recipient, as Step 1 resolved it; decides the firstContact signal. */
    recipient: FirstContactProbe;
    band: { report?: BandReviewReport; signals?: BandReviewSignals } | undefined;
    options: { taskEventId?: string; parentEventId?: string; conversationId?: string | null } | undefined;
  }): Promise<void> {
    if (!this.actionLogRepo) return;
    const { band } = args;
    const firstContact = await this.isFirstContact(args.recipient);
    // One review outcome per row, most telling first: an unreviewed send says more than a
    // bounce the drafter then fixed.
    const review = band?.report?.source === 'sent_without_review' ? 'unreviewed'
      : band?.signals?.bounced ? 'bounced' : undefined;
    try {
      await this.actionLogRepo.insertSampled({
        taskId: args.options?.taskEventId ?? args.options?.parentEventId ?? 'system',
        ...(args.options?.conversationId ? { conversationId: args.options.conversationId } : {}),
        toolName: args.toolName,
        actionRisk: 'medium',
        summary: `${SENT_VERB[args.channel]} ${args.recipientLabel}: "${truncatePreview(args.preview)}"`,
        signals: {
          ...(firstContact ? { firstContact: true } : {}),
          ...(band?.signals?.speaksAsPrincipal ? { speaksAsPrincipal: true } : {}),
          ...(review ? { review } : {}),
        },
      });
    } catch (err) {
      // error, like the gateway's other action_log insert failures: a pool that silently
      // stops filling starves the spot check. The pg SQLSTATE code, when there is one, tells
      // a schema problem from an outage. Not rethrown: the send has already gone out.
      const code = (err as { code?: unknown } | null)?.code;
      this.log.error(
        {
          err, channel: args.channel, toolName: args.toolName, taskEventId: args.options?.taskEventId,
          ...(typeof code === 'string' ? { code } : {}),
        },
        'outbound-gateway: could not record the send for spot checks — it went out, but will not be sampled',
      );
    }
  }

  /**
   * Step 2.5 under band gating (#2159): ask the band review, and act on its decision.
   * Returns `result` when the send must not go out (bounce, block or hold), otherwise any
   * report item to publish once it is delivered. The message itself is never changed: the
   * review sends it as written or asks the drafter to rewrite it (#2312).
   */
  private async runBandReview(args: {
    request: OutboundSendRequest;
    content: string;
    /** The send's one autonomy read (#2312): the review's score comes from it. */
    autonomy: AutonomyRead;
    /** What a bounce's outbound.blocked event carries: the redacted copy, never raw values (#2312). Defaults to content. */
    auditContent?: string;
    recipients: readonly string[];
    principalRecipients: readonly string[];
    /** The personal data detected in the send, and the primary recipient's tier (#2312). */
    detectedItems?: readonly BriefDetectedItem[];
    recipientTier?: ContactTier;
    /** Every resolved person recipient's tier, by normalized id: an ask needs each one askable (#2312). */
    recipientTiers?: Readonly<Record<string, ContactTier>>;
    /** The primary recipient's resolved contact id, by lowercased id: a link's counterparty check (#2312). */
    recipientContactIds?: Readonly<Record<string, string>>;
    /** The email subject as it will be sent: the review scans it for redaction tokens. */
    subject?: string;
    /** The primary recipient and their contact record's name: an ask names them (#2312). Display only. */
    requester?: { id: string; name: string };
    options: {
      taskEventId?: string;
      conversationId?: string | null;
      parentEventId?: string;
      postTurn?: boolean;
      reportedToPrincipal?: string;
      principalDirected?: boolean;
      holdRecipe?: SendRecipe;
      reExecRecipe?: SendRecipe;
      /** Who started the work: a hold raised for an unverified principal match is marked (GHSA-p49r-jqh2-v668). */
      originator?: TaskOriginator;
      /** A relayed reply's flag for the same (see send()). */
      requesterUnverified?: boolean;
    } | undefined;
    /**
     * False for a saved draft: its drafter cannot rewrite it, so a block holds instead, and so
     * does a bounce when it holds personal data (#2312).
     */
    editable?: boolean;
    /** A send from the principal's own mailbox, and who wrote the draft (#2474): passed to the review. */
    senderProfile?: 'principal-mailbox';
    draftAuthor?: DraftAuthor;
    /** An autonomous principal-mailbox send (#2474 PR 2): the sending level's stakes ceiling. */
    stakesCeiling?: SendStakes;
    /** An autonomous principal-mailbox send: the message the reply answers, as origin evidence. */
    origin?: { content: string; at?: string; senderVerified: boolean };
    /** An autonomous principal-mailbox send: the thread's messages, for the off-thread question. */
    threadMessages?: ReadonlyArray<{ at?: string; text: string }>;
    /** An autonomous principal-mailbox send (#2589): who the answered message newly copied, for high-stakes-copy. */
    copied?: { sender: CopiedParty | null; newlyCopied: readonly CopiedParty[] };
    /**
     * A hold, an ask or a block leaves the draft unsent and returns `held` (#2474, design D5): no
     * approval row and no digest item. The principal-mailbox path never raises approvals.
     */
    leaveDraftOnHold?: boolean;
  }): Promise<{
    result?: OutboundSendResult; report?: BandReviewReport; signals?: BandReviewSignals;
    dropQuote?: { labels: string[] };
    held?: string;
  }> {
    const { request, content, recipients, principalRecipients, options } = args;
    const score = this.bandScore(args.autonomy);
    let decision: Awaited<ReturnType<BandSendReview['review']>>;
    // Every result this returns is the review's call, so a policy hold (#2587), except when the
    // review threw: then nothing judged the send and the hold is a failure, a hiccup.
    let reviewFailed = false;
    const reviewed = (result: OutboundSendResult): OutboundSendResult => (reviewFailed ? result : asPolicyHold(result));
    const reviewInput: Parameters<BandSendReview['review']>[0] = {
      content,
      channel: request.channel,
      recipients,
      principalRecipients,
      score,
      ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options?.taskEventId ? { taskEventId: options.taskEventId } : {}),
      principalDirected: options?.principalDirected === true,
      postTurn: options?.postTurn === true,
      ...(options?.reportedToPrincipal ? { reportedToPrincipal: options.reportedToPrincipal } : {}),
      ...(args.detectedItems && args.detectedItems.length > 0 ? { detectedItems: args.detectedItems } : {}),
      ...(args.recipientTier ? { recipientTier: args.recipientTier } : {}),
      ...(args.recipientTiers ? { recipientTiers: args.recipientTiers } : {}),
      ...(args.recipientContactIds ? { recipientContactIds: args.recipientContactIds } : {}),
      ...(args.subject !== undefined ? { subject: args.subject } : {}),
      ...(args.senderProfile ? { senderProfile: args.senderProfile } : {}),
      ...(args.draftAuthor ? { draftAuthor: args.draftAuthor } : {}),
      ...(args.stakesCeiling ? { stakesCeiling: args.stakesCeiling } : {}),
      ...(args.origin ? { origin: args.origin } : {}),
      ...(args.threadMessages ? { threadMessages: args.threadMessages } : {}),
      ...(args.copied ? { copied: args.copied } : {}),
    };
    try {
      decision = await this.bandReview!.review(reviewInput);
    } catch (err) {
      // BandSendReview is not meant to throw; if it does, the send was not reviewed. Hold.
      this.log.error({ err, channel: request.channel }, 'outbound-gateway: band review threw — holding the send');
      const reason = 'Held for the principal: the send review failed.';
      decision = { kind: 'hold', reason, findings: [{ rule: BAND_RULES.unreviewed, detail: reason }] };
      reviewFailed = true;
    }
    // A review that ran but could not judge (reviewer unavailable, fail-open cap, a PII check the
    // judge failed) holds or bounces by design, yet nothing ruled on the send: a failure (#2587).
    const ruled = decision.kind === 'send' ? [] : [...decision.findings, ...('heldBeside' in decision ? decision.heldBeside ?? [] : [])];
    if (findingsUnjudged(ruled)) reviewFailed = true;
    // A send carrying a report went out fail-open, without review (BandReviewReport). If a saved
    // draft then cannot drop its quote and stays a draft, nothing judged it either (#2587).
    if (decision.kind === 'send' && decision.report !== undefined) reviewFailed = true;
    // A repeated block is recorded as held by the review (SF-4) and becomes a hold below. Where no
    // approval stands behind that hold, the review must forget it, or an identical retry would be
    // told an approval is waiting when none exists.
    const repeatedBlock = decision.kind === 'block' && decision.repeated === true;
    const releaseUnapprovedHold = (): void => {
      if (repeatedBlock) this.bandReview?.releaseHeld?.(reviewInput);
    };

    // A principal-mailbox draft stays a draft on a hold, an ask or a block (#2474, design D5): no
    // approval, so nothing can be replayed from a queue, and no digest item, since the agent tells
    // the principal on the live turn. A block is a hold here: the draft is not rewritten twice.
    if (args.leaveDraftOnHold && (decision.kind === 'hold' || decision.kind === 'block')) {
      const findings = decision.kind === 'block' ? [...decision.findings, ...(decision.heldBeside ?? [])] : decision.findings;
      const rules = [...new Set(findings.map((f) => f.rule))];
      const reason = decision.kind === 'hold'
        ? decision.reason
        : `Held for the principal: after one rewrite it still has these problems (${rules.join(', ')}).${heldBesideNote(decision.heldBeside)}`;
      this.log.info({ channel: request.channel, kind: decision.kind, rules }, 'outbound-gateway: band review held a principal-mailbox draft — left as a draft');
      // Left in Drafts with no approval (design D5): nothing is waiting on the principal.
      releaseUnapprovedHold();
      return { held: reason, result: reviewed({ success: false, blockedReason: reason, blockedRules: rules }) };
    }
    // The review would send it without its quote, but a saved draft's quote cannot be cut (#2474
    // final review S2): it stays a draft rather than go out with details not every recipient had.
    if (args.leaveDraftOnHold && decision.kind === 'send' && decision.dropQuote) {
      const reason = `Held for the principal: the quoted message below the reply holds ${describePiiLabels(decision.dropQuote.labels)} that not everyone on this send was on, and a saved draft can't be sent without its quote.`;
      this.log.info({ channel: request.channel, labels: decision.dropQuote.labels }, 'outbound-gateway: band review would drop a principal-mailbox draft\'s quote — left as a draft');
      return { held: reason, result: reviewed({ success: false, blockedReason: reason, blockedRules: [BAND_RULES.pii] }) };
    }

    // A resend of a draft whose repeated block is already held (SF-4): the principal has its
    // approval. Refused with no new approval and no digest item, so a coordinator that retries
    // the same draft cannot raise one approval per cycle.
    if (decision.kind === 'block' && decision.alreadyHeld === true) {
      const rules = [...new Set(decision.findings.map((f) => f.rule))];
      this.log.info({ channel: request.channel, rules }, 'outbound-gateway: resend of a draft already held for the principal — refused, no new approval');
      return { result: reviewed({ success: false, blockedReason: decision.reason, blockedRules: rules }) };
    }

    // A block asks the drafter to rewrite, so it needs one waiting. A dispatcher relay's
    // drafter is gone and a saved draft cannot be rewritten in place: the principal decides.
    // A repeated block (the drafter already had one on this draft) holds too: another "rewrite
    // it again" only kept a retrying coordinator looping until its turn ran out.
    if (decision.kind === 'block' && (options?.postTurn === true || args.editable === false || decision.repeated === true)) {
      // A hold the block outranked comes along (#2333): the principal sees its warning.
      const findings = [...decision.findings, ...(decision.heldBeside ?? [])];
      const rules = [...new Set(findings.map((f) => f.rule))].join(', ');
      decision = {
        kind: 'hold',
        reason: `Held for the principal: after one rewrite it still has these problems (${rules}).${heldBesideNote(decision.heldBeside)}`,
        findings,
      };
    }

    // A cold stranger's request in a saved draft (#2312): nobody is asked, as for a live send,
    // so it is not held either. Refused, with the digest note. Labels only, never values.
    if (args.editable === false && decision.kind === 'bounce' && decision.strangerRequest) {
      const { requester, labels } = decision.strangerRequest;
      const details = describePiiLabels(labels);
      // A steering hold the bounce outranked is still said (#2333).
      const beside = heldBesideNote(decision.heldBeside);
      await this.queueBlockReport(
        `${normalizeCounterparty(requester)} asked for your ${details}. Curia didn't send the saved draft that shared it.${beside}`,
        options?.conversationId ?? undefined,
        options?.taskEventId ?? options?.parentEventId ?? 'system',
      );
      return {
        result: reviewed({
          success: false,
          blockedReason: `Not sent: this saved draft shares the principal's ${details} with someone who asked for it, and nothing authorizes that. Save a version without them, or tell the principal.${beside}`,
          blockedRules: [...new Set([...decision.findings, ...(decision.heldBeside ?? [])].map((f) => f.rule))],
        }),
      };
    }

    // A saved draft with personal data in it is sent as written or not at all (#2312). A bounce
    // asks for a rewrite it cannot get, and copying the principal would change its stored
    // recipients: the principal decides either way. Rule names and labels only, never values.
    if (args.editable === false && (args.detectedItems?.length ?? 0) > 0 && decision.kind === 'bounce') {
      // A steering hold the bounce outranked comes along (#2333): the principal sees its warning.
      const findings = [...decision.findings, ...(decision.heldBeside ?? [])];
      const rules = [...new Set(findings.map((f) => f.rule))].join(', ');
      const beside = heldBesideNote(decision.heldBeside);
      decision = {
        kind: 'hold',
        reason: `Held for the principal: a saved draft can't be rewritten in place, and the review found these problems (${rules}).${beside}`,
        findings,
      };
    }

    if (decision.kind === 'send') {
      if (decision.dropQuote) {
        this.log.info({ channel: request.channel, labels: decision.dropQuote.labels }, 'outbound-gateway: band review sends without the quoted message — its details are not authorized for every recipient');
      }
      return {
        ...(decision.report ? { report: decision.report } : {}),
        ...(decision.signals ? { signals: decision.signals } : {}),
        ...(decision.dropQuote ? { dropQuote: decision.dropQuote } : {}),
      };
    }

    if (decision.kind === 'bounce') {
      // Published so the dispatcher's relay rewrite (#1355) sees it, and for audit. No block
      // report: a bounce is between Curia and its own drafter.
      const blockId = `block_${randomUUID()}`;
      try {
        await this.bus.publish('dispatch', createOutboundBlocked({
          blockId,
          conversationId: options?.conversationId ?? '',
          channelId: request.channel,
          content: args.auditContent ?? content,
          recipientId: recipients[0] ?? '',
          reason: decision.findings.map((f) => `${f.rule}: ${f.detail}`).join('; '),
          findings: decision.findings,
          parentEventId: options?.parentEventId ?? '',
        }));
      } catch (err) {
        this.log.warn({ err, blockId }, 'outbound-gateway: failed to publish outbound.blocked for a band bounce — the send is still bounced');
      }
      // Not for a principal-mailbox draft (#2474): the principal is on the live turn and the
      // agent tells them; the digest gets nothing from that path.
      if (decision.strangerRequest && !args.leaveDraftOnHold) {
        // A cold stranger asked for the principal's data: nobody can be asked, so the digest
        // says it was not shared (#2312), not that a reply went: the drafter may not rewrite.
        // Labels only, never the values.
        const { requester, labels } = decision.strangerRequest;
        await this.queueBlockReport(
          `${normalizeCounterparty(requester)} asked for your ${describePiiLabels(labels)}. Curia didn't share it.`,
          options?.conversationId ?? undefined,
          options?.taskEventId ?? options?.parentEventId ?? 'system',
        );
      }
      return {
        result: reviewed({
          success: false,
          blockedReason: buildBlockReasonSummary(decision.findings),
          blockedRules: decision.findings.map((f) => f.rule),
        }),
      };
    }

    if (decision.kind === 'block') {
      // The rewrite did not fix it. Not sent, and no outbound.blocked: on a relay it would
      // start the #1355 rewrite loop again. The drafter is told in the result; the digest
      // gets the rule labels (never the quoted sentences) so a relayed reply's block, whose
      // drafter may be gone, still reaches someone.
      const rules = decision.findings.map((f) => f.rule);
      this.log.info({ channel: request.channel, rules }, 'outbound-gateway: band review blocked the send');
      await this.queueBlockReport(
        `Outbound ${request.channel} message to ${recipients.join(', ')} was not sent: after one rewrite it still had these problems (${rules.join(', ')}).`,
        options?.conversationId ?? undefined,
        options?.taskEventId ?? options?.parentEventId ?? 'system',
      );
      return {
        result: reviewed({
          success: false,
          blockedReason: `${decision.reason}\n${buildBlockReasonSummary(decision.findings)}`,
          blockedRules: rules,
        }),
      };
    }

    // Hold. Never publish outbound.blocked here: on a relay it would start the #1355
    // rewrite loop, and this message needs the principal, not a rewrite.
    const rule = decision.findings[0]?.rule ?? BAND_RULES.unreviewed;
    const baseRecipe = options?.holdRecipe ?? options?.reExecRecipe;
    const recipe = decision.ask && baseRecipe?.askDescription ? { ...baseRecipe, description: baseRecipe.askDescription } : baseRecipe;
    this.log.info({ channel: request.channel, rule, hasRecipe: recipe !== undefined }, 'outbound-gateway: band review held the send');
    // A hold with no approval behind it reaches nobody unless it is reported: the agent may
    // be gone (a relayed reply), and nothing else records it. The digest gets it then.
    const reportUnapprovedHold = async (why: string): Promise<void> => {
      this.log.warn({ channel: request.channel, rule, why }, 'outbound-gateway: band hold raised no approval — reporting it to the digest');
      await this.queueBlockReport(
        [
          `Outbound ${request.channel} message to ${recipients.join(', ')} was held by the send review, and no approval request could be raised (${why}).`,
          `Reason: ${decision.reason}`,
        ].join('\n'),
        options?.conversationId ?? undefined,
        options?.taskEventId ?? options?.parentEventId ?? 'system',
      );
    };
    if (recipe && options?.taskEventId) {
      // An ask leads with the question; the personal-details line and the draft follow (#2312).
      const ask = decision.ask;
      // The question is worded from the stored ask, so it names the requester as a re-delivery does.
      const stored = ask ? this.disclosureAskFor(ask, options.conversationId, args.requester) : undefined;
      const raised = await this.raiseSendApproval(
        request,
        recipe,
        { taskEventId: options.taskEventId, conversationId: options.conversationId, postTurn: options.postTurn, requesterUnverified: unverifiedRequester(options) },
        ask ? alsoHeld(decision.findings) : [`Held by the send review: ${decision.reason}`],
        ask ? askPreamble({ ...ask, ...this.requesterNameFor(ask, args.requester) }) : undefined,
        stored,
        ask,
      );
      if (!raised) {
        releaseUnapprovedHold();
        await reportUnapprovedHold('the approval row could not be written');
      }
      const askGuidance = ask && raised
        ? ` This is waiting on the principal. Deliver approval ${raised.approvalNumber ?? raised.shortRef} to them now with deliver-approval on their urgent channel, then send ${normalizeCounterparty(ask.requester)} a short holding reply that doesn't include the requested details.`
        : '';
      // Held for an approval that was never recorded (#2587): the principal has nothing to act
      // on, so this is a failure. The digest report above still tells them.
      const holdOrFailure = raised ? reviewed : withoutPolicyHold;
      return {
        result: holdOrFailure({
          success: false,
          gated: true,
          ...(raised ? { actionRef: raised.shortRef } : {}),
          blockedReason: raised
            ? `${decision.reason} ${approvalAdvisory(raised.shortRef, undefined, raised.approvalNumber)}${askGuidance}`
            : `${decision.reason} No approval request could be recorded — ask the principal before sending it.`,
        }),
      };
    }
    releaseUnapprovedHold();
    await reportUnapprovedHold(recipe ? 'the send has no task to attach it to' : 'this send has no way to replay it');
    return {
      result: reviewed({ success: false, blockedReason: `${decision.reason} Ask the principal before sending it.`, blockedRules: [rule] }),
    };
  }

  /**
   * The ask as its approval row stores it (#2312), keyed by the thread the principal's answer
   * applies to. Without a conversation there is no thread to remember it for: the question is
   * still asked, but the answer decides this one send only.
   */
  /**
   * The requester's name for an ask's wording (#2312): only when it is the primary recipient's
   * own (the ask's requester), and only when it says more than the address (an auto-created
   * contact is often named by it).
   */
  private requesterNameFor(ask: BandReviewAsk, named: { id: string; name: string } | undefined): { requesterName?: string } {
    if (!named || normalizeCounterparty(named.id) !== normalizeCounterparty(ask.requester)) return {};
    const name = displayName(named.name);
    return name && name.toLowerCase() !== normalizeCounterparty(ask.requester) ? { requesterName: name } : {};
  }

  private disclosureAskFor(ask: BandReviewAsk, conversationId: string | null | undefined, named?: { id: string; name: string }): DisclosureAsk | undefined {
    if (!conversationId || ask.counterparties.length === 0) {
      this.log.warn({ labels: ask.labels, hasConversation: Boolean(conversationId) }, 'outbound-gateway: a personal-data ask has no thread or recipient to remember the answer for');
      return undefined;
    }
    return {
      conversationId,
      counterparties: ask.counterparties,
      labels: ask.labels,
      requester: normalizeCounterparty(ask.requester),
      ...(ask.outreachId ? { outreachId: ask.outreachId } : {}),
      ...(ask.taskTitle ? { taskTitle: ask.taskTitle } : {}),
      ...this.requesterNameFor(ask, named),
    };
  }

  /**
   * The autonomy config, read once per send (#2312) and shared by the autonomy gate and the
   * band review's score. Never throws: a failed read is reported in the result
   * and each user fails open or closed as it always has.
   */
  private async readAutonomy(): Promise<AutonomyRead> {
    if (!this.autonomyService) return { config: null, failed: false };
    try {
      return { config: await this.autonomyService.getConfig(), failed: false };
    } catch (err) {
      return { config: null, failed: true, error: err };
    }
  }

  /** The live score for band review, from the send's read. Unreadable counts as 0: below 80, failures hold. */
  private bandScore(autonomy: AutonomyRead): number {
    if (!this.autonomyService) return 0;
    if (autonomy.failed) {
      this.log.warn({ err: autonomy.error }, 'outbound-gateway: autonomy score unreadable for band review — reviewing as score 0');
      return 0;
    }
    if (autonomy.config === null) {
      this.log.warn('outbound-gateway: no autonomy score for band review — reviewing as score 0');
      return 0;
    }
    return autonomy.config.score;
  }

  /**
   * Publish a band report item once its send is delivered (#2159). A "sent without review"
   * item is then the only record that nothing checked the message, so if it cannot be
   * recorded the principal is emailed directly.
   */
  private async publishBandReport(
    report: BandReviewReport,
    options: { taskEventId?: string; parentEventId?: string; conversationId?: string | null } | undefined,
  ): Promise<void> {
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary: report.summary,
        urgency: 'digest',
        source: report.source,
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        parentEventId: options?.taskEventId ?? options?.parentEventId ?? 'system',
        sourceLayer: 'dispatch',
      }));
    } catch (err) {
      this.log.error({ err, source: report.source }, 'outbound-gateway: failed to record a band report item');
      if (report.source === 'sent_without_review') {
        await this.emailPrincipal('Curia: a message went out without review', report.summary);
      }
    }
  }

  /**
   * Hold an over-budget relay for the principal's digest (#1320): record the digest item, send
   * the once-per-window notice, log and audit it. Returns null when the digest item could not be
   * recorded, so the caller delivers the relay instead of losing it. Never throws.
   */
  private async deferRelay(
    request: OutboundSendRequest,
    body: string,
    subject: string | undefined,
    originator: TaskOriginator,
    options: { taskEventId?: string; parentEventId?: string; conversationId?: string } | undefined,
  ): Promise<OutboundSendResult | null> {
    const name = await this.originatorName(originator.contactId);
    const summary = [
      `Held for your digest (relay limit reached for ${name ?? 'a contact'}):`,
      ...(request.channel === 'email' && subject ? [`Subject: ${subject}`] : []),
      body,
    ].join('\n');
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary,
        urgency: 'digest',
        source: 'relay_deferred',
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        parentEventId: options?.taskEventId ?? options?.parentEventId ?? 'system',
        sourceLayer: 'dispatch',
      }));
    } catch (err) {
      this.log.error(
        { err, originatorContactId: loggableContactId(originator.contactId), channel: request.channel },
        'outbound-gateway: relay over budget, but its digest item could not be recorded — delivering it now',
      );
      return null;
    }

    // Marked only once delivered: a notice that failed is tried again on the next deferral.
    const noticeSent = this.relayBudget!.noticeDue(originator.contactId)
      ? await this.sendRelayNotice(request, name ?? 'A contact', options)
      : false;
    if (noticeSent) this.relayBudget!.markNotified(originator.contactId);
    const tier = originator.tier ?? 'unknown';
    this.log.warn(
      { originatorContactId: loggableContactId(originator.contactId), tier, channel: request.channel, count: this.relayBudget!.count(originator.contactId), noticeSent },
      'outbound-gateway: relay budget reached — relay held for the digest',
    );
    try {
      await this.bus.publish('dispatch', createAutonomyRelayDeferred({
        originatorContactId: originator.contactId,
        tier,
        channel: request.channel,
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        ...(options?.taskEventId ? { taskEventId: options.taskEventId } : {}),
        noticeSent,
      }, options?.taskEventId));
    } catch (err) {
      // The relay is already safe in the digest; only the audit row is missing.
      this.log.error({ err, originatorContactId: loggableContactId(originator.contactId) }, 'AUDIT FAILURE: autonomy.relay_deferred could not be published');
    }
    return { success: true, deferredToDigest: true };
  }

  /** The once-per-window "holding them for your digest" line (#1320). True if delivered. Never throws. */
  private async sendRelayNotice(
    request: OutboundSendRequest,
    name: string,
    options: { taskEventId?: string; conversationId?: string } | undefined,
  ): Promise<boolean> {
    const notice = relayNoticeRequest(request, `${name} has more updates. I'm holding them for your digest, or ask me for them anytime.`, `Holding updates from ${name}`);
    try {
      // A system notification: never budgeted, so this cannot recurse into another deferral.
      const result = await this.send(notice, {
        isSystemNotification: true,
        skipNotificationOnBlock: true,
        ...(options?.taskEventId ? { taskEventId: options.taskEventId } : {}),
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
      });
      if (!result.success) {
        this.log.warn({ channel: request.channel, reason: result.blockedReason }, 'outbound-gateway: relay-budget notice was not delivered');
      }
      return result.success;
    } catch (err) {
      this.log.warn({ err, channel: request.channel }, 'outbound-gateway: relay-budget notice threw');
      return false;
    }
  }

  /**
   * The originator's display name, or null when there is none or the lookup fails. Never throws.
   * An unresolved sender has no contact: stampOriginator uses its raw address as the id, and that
   * address is the best name the principal can be given.
   */
  private async originatorName(contactId: string): Promise<string | null> {
    // Trimmed before the check: isUuid() is a type guard, and narrows a non-UUID string to never.
    const raw = contactId.trim();
    if (!isUuid(contactId)) return raw || null;
    try {
      const name = (await this.contactService.getContact(contactId))?.displayName?.trim();
      return name ? name : null;
    } catch (err) {
      this.log.warn({ err, contactId }, 'outbound-gateway: could not look up the relay originator\'s name');
      return null;
    }
  }

  /** Email the principal directly, as a system notification. Never throws. */
  private async emailPrincipal(subject: string, body: string): Promise<void> {
    // The principal's designated primary email, as the `principal` recipient alias uses (#2475):
    // connecting a work mailbox adds a verified identity but must not move system notices to it.
    // The primary counts only while it is a verified, active email identity (a defunct one is no
    // longer the principal's); otherwise, or when the lookup fails, the first verified identity.
    const usable = this.principalIdentities.filter((i) => i.channel === 'email' && i.verified && i.status === 'active');
    let to: string | undefined;
    const principalId = this.principalIdentities[0]?.contactId;
    if (principalId) {
      try {
        const primary = (await this.contactService.getContact(principalId))?.primaryEmail;
        to = findPrimaryEmailIdentity(usable, primary)?.channelIdentifier;
      } catch (err) {
        this.log.warn({ err }, 'outbound-gateway: principal primary email lookup failed — using the first verified identity');
      }
    }
    to ??= usable[0]?.channelIdentifier;
    if (!to) {
      this.log.error({ subject }, 'outbound-gateway: no verified principal email to notify — the notice is only in this log');
      return;
    }
    try {
      const result = await this.send({ channel: 'email', to, subject, body }, { isSystemNotification: true, skipNotificationOnBlock: true });
      if (!result.success) {
        this.log.error({ subject, reason: result.blockedReason }, 'outbound-gateway: principal notice was not delivered');
      }
    } catch (err) {
      this.log.error({ err, subject }, 'outbound-gateway: principal notice threw');
    }
  }

  /** Wake the coordinator to deliver an approval nobody is there to deliver (#2159). Never throws. */
  private async wakeCoordinatorToDeliver(shortRef: string, description: string, taskEventId: string, ask?: ApprovalWakeAsk): Promise<void> {
    try {
      await this.bus.publish('dispatch', buildApprovalDeliveryWake(shortRef, description, taskEventId, ask));
    } catch (err) {
      this.log.error({ err, shortRef }, 'outbound-gateway: could not wake the coordinator — the expiry sweep will deliver the approval');
    }
  }

  /** Queue a gate-raised approval's one digest mention (#2159). Never throws. */
  private async queueApprovalMention(shortRef: string, description: string, taskEventId: string, conversationId: string | undefined): Promise<void> {
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary: `Waiting for your approval: ${description}`,
        urgency: 'digest',
        source: 'approval_pending',
        ...(conversationId ? { conversationId } : {}),
        actionShortRef: shortRef,
        parentEventId: taskEventId,
        sourceLayer: 'dispatch',
      }));
    } catch (err) {
      this.log.error({ err, shortRef }, 'outbound-gateway: failed to queue the approval mention — the approval still exists');
    }
  }

  /**
   * Queue a content-filter block notice for the principal's digest (#2159). The summary must
   * already obey buildBlockReasonSummary's per-rule contract: never a Stage-1 rule's matched
   * fragment. Never throws — the block itself has already happened and is in the audit log.
   */
  private async queueBlockReport(summary: string, conversationId: string | undefined, blockedEventId: string): Promise<void> {
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary,
        urgency: 'digest',
        source: 'blocked_content',
        ...(conversationId ? { conversationId } : {}),
        parentEventId: blockedEventId,
        sourceLayer: 'dispatch',
      }));
    } catch (err) {
      this.log.error(
        { err, blockedEventId },
        'outbound-gateway: failed to queue the block notice — the block is only in the audit log',
      );
    }
  }

  /**
   * Publish the canonical outbound.delivered audit event. Called from every
   * successful wire-level dispatch path. Failures here are logged but never
   * propagate — the message already went out, and we will not make the user's
   * send conditional on the audit subsystem.
   */
  private async publishDelivered(payload: {
    channel: 'signal' | 'email' | 'slack' | 'sms' | 'web';
    recipientId: string;
    recipientContactId?: string;
    content: string;
    conversationId?: string;
    taskEventId?: string;
    messageId?: string;
    threadId?: string;
    parentEventId?: string;
    exportAudit?: {
      destination: string;
      items: ExportItem[];
      toolName?: string;
      agentId?: string;
    };
    disclosed?: Array<{ label: string; field: 'body' | 'subject' | 'quote' }>;
  }): Promise<void> {
    try {
      const { exportAudit, ...rest } = payload;
      await this.bus.publish('dispatch', createOutboundDelivered({
        ...rest,
        ...(exportAudit
          ? {
            exportAudit: {
              destination: exportAudit.destination,
              items: exportAudit.items.map((i) => ({
                nodeId: i.nodeId,
                label: i.label,
                sensitivity: i.sensitivity,
              })),
              toolName: exportAudit.toolName,
              agentId: exportAudit.agentId,
            },
          }
          : {}),
      }));
    } catch (err) {
      this.log.error(
        { err, channel: payload.channel, recipientId: redactId(payload.recipientId) },
        'outbound-gateway: failed to publish outbound.delivered event — send already succeeded, audit row is missing',
      );
    }
  }

  /**
   * Audit a dispatched send the channel's provider refused (#2575), and put a relayed reply's
   * failure in the principal's digest: no turn is waiting on it, so nobody else would say so.
   * An approved relay is reported where it was approved instead (dispatcher-relay reads this
   * event: approve-action's turn, or the reaction mapper's reply), so it gets no digest item.
   * Never throws: the send has already failed.
   */
  private async publishFailed(
    payload: {
      channel: 'signal' | 'email' | 'slack' | 'sms';
      recipientId: string;
      reason: string | undefined;
    },
    options: { conversationId?: string; taskEventId?: string; parentEventId?: string; postTurn?: boolean; humanApproved?: boolean } | undefined,
  ): Promise<void> {
    // A timeout after the request was written leaves the outcome unknown: the provider may have
    // delivered it. Say nothing definite (no outbound.failed, no digest item), so dispatcher-relay
    // keeps its 'pending' result and the principal is not invited to send it twice.
    // The same holds when the provider answered success but gave no message id (Telnyx: "send
    // succeeded but response lacked data.id"; Signal: "signal-cli send: response missing timestamp"):
    // it accepted the request, so the reply may be on its way.
    if (UNCONFIRMED_SEND_REASON.test(payload.reason ?? '')) {
      this.log.warn(
        { channel: payload.channel, recipientId: redactId(payload.recipientId) },
        'outbound-gateway: send timed out or was accepted without an acknowledgement, outcome unknown: not reporting it as failed',
      );
      return;
    }
    // Nylas errors can carry the mailbox grant id in their text, which would be stored in the
    // append-only audit row: email gets a fixed description. Other providers' errors can echo the
    // destination number or address back: scrub before it is stored.
    // Capped by code point (a split surrogate pair makes the JSONB audit write fail), because it is
    // stored in the audit row and the digest summary as given.
    // Only the provider's own failure text (dispatchEmail's "Send failed: <SDK message>", the draft
    // path's "Draft send failed: ...") is replaced; the gateway's fixed local reasons (client not
    // configured, attachment error) carry no grant id and are what the principal can act on.
    // An attachment error carries the file URL and the original filename (readAttachmentFiles), which
    // must not reach the append-only audit row or the log: it gets a fixed, actionable description.
    const described = /^Attachment error:/i.test(payload.reason ?? '')
      ? 'An attachment could not be read. Reattach the file and try again.'
      : payload.channel === 'email' && /^(Draft )?send failed:/i.test(payload.reason ?? '')
        ? 'the email provider refused the send'
        : scrubPii(payload.reason ?? 'unknown error');
    const reason = Array.from(described).slice(0, 300).join('')
      // A lone surrogate already in the text (not from the cut) fails the JSONB write too.
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
    // No conversationId in the log: an SMS relay's is sms:<number>.
    this.log.warn(
      { channel: payload.channel, recipientId: redactId(payload.recipientId), reason },
      'outbound-gateway: send failed at the provider',
    );
    try {
      await this.bus.publish('dispatch', createOutboundFailed({
        channel: payload.channel,
        recipientId: payload.recipientId,
        reason,
        ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
        ...(options?.taskEventId ? { taskEventId: options.taskEventId } : {}),
        ...(options?.parentEventId ? { parentEventId: options.parentEventId } : {}),
      }));
    } catch (err) {
      this.log.error(
        { err, channel: payload.channel, recipientId: redactId(payload.recipientId) },
        'outbound-gateway: failed to publish outbound.failed event — the failed send has no audit row',
      );
    }
    if (options?.postTurn !== true || options.humanApproved === true) return;
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary: `A reply on ${payload.channel} did not go out: ${reason}`,
        urgency: 'digest',
        source: 'relay_failed',
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        parentEventId: options.taskEventId ?? options.parentEventId ?? 'system',
        sourceLayer: 'dispatch',
      }));
    } catch (err) {
      this.log.error({ err, channel: payload.channel }, 'outbound-gateway: failed to record the failed relay for the digest');
    }
  }

  /**
   * Project an outbound request onto recipient identifiers for principal checks.
   *
   * Delegates to the channel's `PrincipalChannelRules.extractRecipients` (ADR-035).
   * Unregistered channels / unrecognized shapes fail closed (empty list ⇒ no
   * principal carve-out). `isPrincipalRecipient` and `buildFilterRecipients`
   * both derive from this.
   */
  private projectRecipients(request: OutboundSendRequest): ProjectedRecipient[] {
    const rules = findPrincipalChannelRules(request.channel);
    return rules?.extractRecipients(request) ?? [];
  }

  /**
   * Resolve a send skill's recipient reference — a contact UUID or the alias
   * `principal` — to the address on that contact's verified, active identity
   * for `channel` (#2033, ADR-047). `value` may carry a `#label` hint
   * (`principal#personal`); it is part of the string, so every caller resolves
   * the same identity (#2047). Fails closed with an agent-facing error.
   *
   * The principal's contact ID comes from the hot-reloaded identity snapshot
   * (verified + active rows only), so the alias has no target when the
   * principal has no verified identity at all.
   *
   * A contact with no usable sms or signal row but a verified number on a sibling
   * phone-family channel gets a derived row written here (#2447).
   */
  async resolveRecipientReference(
    channel: string,
    value: string,
    fields: RecipientReferenceFields,
  ): Promise<RecipientResolution> {
    const result = await resolveRecipientReference(value, channel, fields, {
      contactService: this.contactService,
      principalContactId: this.principalIdentities[0]?.contactId,
      // A send resolves here, so a missing sms/signal row may be derived (#2447).
      deriver: this.contactService,
    });
    if (!result.ok && result.cause !== undefined) {
      this.log.warn(
        { err: result.cause, channel },
        'outbound-gateway: recipient reference lookup failed — send refused (fail-closed)',
      );
    }
    return result;
  }

  /**
   * Whether a quote is exempt from review (#2312): every recipient was on the quoted message,
   * by that message's own headers. The caller's `quoteParticipants` is a claim, not evidence:
   * any code holding the gateway can build a request. So the exemption holds only when the
   * message the reply answers (`replyToMessageId`), fetched here, confirms it. Anything that
   * cannot confirm (no id, no client, a failed fetch) reviews the quote: fail closed.
   */
  private async quoteIsExempt(request: EmailSendRequest, recipients: readonly FilterRecipient[]): Promise<boolean> {
    // A claim that already fails needs no fetch.
    if (!this.quoteIsRecipients(request, recipients)) return false;
    const client = request.replyToMessageId ? this.getNylasClient(request.accountId) : undefined;
    if (!client || !request.replyToMessageId) return false;
    try {
      const original = await client.getMessage(request.replyToMessageId);
      return this.quoteIsRecipients({ ...request, quoteParticipants: quoteParticipants(original) }, recipients);
    } catch (err) {
      this.log.warn({ err }, 'outbound-gateway: could not fetch the quoted message to confirm its participants — reviewing the quote');
      return false;
    }
  }

  /**
   * Whether everyone this email reaches, besides the principal, was on the message it quotes
   * (#2312): the quote then only shows them what they already had. Compared as band review
   * compares recipients. No participants recorded is never true: the quote is reviewed.
   */
  private quoteIsRecipients(request: EmailSendRequest, recipients: readonly FilterRecipient[]): boolean {
    if (!request.quoteParticipants || request.quoteParticipants.length === 0) return false;
    const participants = new Set(request.quoteParticipants.map(normalizeCounterparty));
    const people = new Set(this.personRecipients(request).map(normalizeCounterparty));
    return recipients
      .filter((r) => !r.isPrincipal && people.has(normalizeCounterparty(r.email)))
      .every((r) => participants.has(normalizeCounterparty(r.email)));
  }

  /** Recipient identifiers that name a person (never a group or conversation id). */
  private personRecipients(request: OutboundSendRequest): string[] {
    return this.projectRecipients(request)
      .filter((r) => r.principalEligible)
      .map((r) => r.identifier);
  }

  /**
   * The identifiers among `identifiers` that match no contact on `channel` (#2033).
   * Called only on a block, so ordinary sends pay no extra lookups. A lookup
   * error leaves that identifier out: the note says "matches no contact" only
   * when the lookup confirmed it.
   */
  private async findUnmatchedRecipients(channel: string, identifiers: readonly string[]): Promise<UnmatchedRecipient[]> {
    const unmatched: UnmatchedRecipient[] = [];
    const seen = new Set<string>();
    for (const identifier of identifiers) {
      const key = identifier.toLowerCase();
      if (identifier.length === 0 || seen.has(key)) continue;
      seen.add(key);
      try {
        const contact = await this.contactService.resolveByChannelIdentity(channel, identifier);
        if (contact === null) unmatched.push({ identifier, reason: 'no-contact' });
        else if (!contact.verified) unmatched.push({ identifier, reason: 'unverified' });
      } catch (err) {
        this.log.warn(
          { err, channel, recipientId: redactId(identifier) },
          'outbound-gateway: recipient lookup for the block note failed — note omits this recipient',
        );
      }
    }
    return unmatched;
  }

  /**
   * The first of `identifiers` that is a blocked contact on `channel` (#2273).
   * The primary recipient's own check also captures its tier; this covers the
   * rest of the envelope (further To, CC), so a blocked contact anywhere on it
   * is refused. On a lookup error, `failClosed` returns `lookup-failed`;
   * otherwise that identifier is logged and skipped, as the primary check does.
   * `opts.tiers`, when given, collects each resolved contact's tier by normalized
   * identifier, for the band review's ask (#2312), and `opts.contactIds` its contact id when
   * the identity is verified, for matching a linked outreach row.
   */
  private async findBlockedRecipient(
    channel: string,
    identifiers: readonly string[],
    opts: { failClosed: boolean; tiers?: Record<string, ContactTier>; contactIds?: Record<string, string> },
  ): Promise<{ kind: 'blocked'; identifier: string; contactId: string } | { kind: 'lookup-failed'; identifier: string } | null> {
    const seen = new Set<string>();
    for (const identifier of identifiers) {
      const key = identifier.toLowerCase();
      if (identifier.length === 0 || seen.has(key)) continue;
      seen.add(key);
      try {
        const contact = await this.contactService.resolveByChannelIdentity(channel, identifier);
        // Uses tier for the blocked check (issue #945); tier='blocked' == old status='blocked'.
        if (contact !== null && contact.tier === 'blocked') {
          return { kind: 'blocked', identifier, contactId: contact.contactId };
        }
        if (contact !== null) {
          if (opts.tiers) opts.tiers[normalizeCounterparty(identifier)] = contact.tier;
          if (opts.contactIds && contact.verified === true) opts.contactIds[normalizeCounterparty(identifier)] = contact.contactId;
        }
      } catch (err) {
        this.log.warn(
          { err, channel, recipientId: redactId(identifier), failClosed: opts.failClosed },
          'outbound-gateway: blocked-contact lookup failed for a non-primary recipient',
        );
        if (opts.failClosed) return { kind: 'lookup-failed', identifier };
      }
    }
    return null;
  }

  /**
   * The thread's inbound senders whose To/Cc an autonomous reply may follow (#2589, ADR-062 rule
   * 3), lowercased: a single, provider-verified From that resolves to an active, verified email
   * identity of a contact at tier known or above, read now (at send time). Only senders whose
   * copies could count are looked up. A lookup that throws propagates, and the caller refuses
   * (fail closed); a sender with no contact, or below known, is simply not in the set.
   */
  private async knownThreadSenders(thread: readonly NylasMessage[], principalAddresses: readonly string[]): Promise<Set<string>> {
    const own = new Set(principalAddresses.map((a) => normalizeForComparison(a.trim())));
    const candidates = new Set<string>();
    for (const m of thread) {
      if (m.from.length !== 1) continue;
      const from = m.from[0]!.email.trim().toLowerCase();
      if (from.length === 0 || own.has(normalizeForComparison(from)) || !parseSenderVerified(m.headers)) continue;
      candidates.add(from);
    }
    const known = new Set<string>();
    for (const address of candidates) {
      const contact = await this.contactService.resolveByChannelIdentity('email', address);
      // `verified` is false for an unverified, defunct or bounced identity: such an address
      // lends the contact's tier to no one. Only a person vouches: an organization contact is
      // raised to known on its first inbound (domain-validated), and a shared or ticketing
      // mailbox copies whatever addresses its users supply.
      const why = contact === null ? 'no contact'
        : !contact.verified ? 'identity not verified or not active'
          : contact.kind !== 'person' ? `contact kind ${contact.kind}`
            : !meetsMinimumTier(contact.tier, 'known') ? `tier ${contact.tier}`
              : null;
      if (why === null) known.add(address);
      // Not an error: the copies just don't count, and the refusal (if any) names the recipient.
      // Logged so "why didn't it reply-all?" can be answered.
      else this.log.debug({ sender: redactId(address), why }, 'outbound-gateway: thread sender does not vouch for the people they copied');
    }
    return known;
  }

  /**
   * Curia's own mailbox addresses, lowercased (#2589 security review M1): a sender who copies
   * Curia never makes it a recipient of the principal's reply, which would hand Curia's inbox a
   * principal-authored message quoting the sender's text.
   */
  private curiaAccountAddresses(): ReadonlySet<string> {
    return new Set([...this.emailAccountAddresses.values()].map((a) => a.trim().toLowerCase()));
  }

  /**
   * Someone on the message an autonomous reply answers, as band review's high-stakes-copy
   * question sees them (#2589): the address and what their contact record says. No record is
   * `contact: false`; a lookup that throws propagates (the caller refuses).
   */
  private async copiedParty(address: string): Promise<CopiedParty> {
    const email = address.trim().toLowerCase();
    // A plus-tagged alias (sam+case@) reaches the same person as the address on their record, so
    // fall back to the untagged form for the judge's facts: a General Counsel copied through an
    // alias must not read as "no record". Facts only; this never verifies or vouches for anyone,
    // and the address shown stays as written.
    const base = normalizeForComparison(email);
    const resolved = await this.contactService.resolveByChannelIdentity('email', email)
      ?? (base !== email ? await this.contactService.resolveByChannelIdentity('email', base) : null);
    if (resolved === null) return { email, contact: false };
    const record = await this.contactService.getContact(resolved.contactId);
    // A contact that resolved but can't be read (merged or deleted in between) would lose its
    // title, and a lost "General Counsel" reads as no reason to hold: refuse instead (fail closed).
    if (record === undefined) throw new Error('contact resolved but its record could not be read');
    const set = (key: 'name' | 'title' | 'organization' | 'role', value: string | null | undefined) =>
      value && value.trim().length > 0 ? { [key]: value.trim() } : {};
    return {
      email, contact: true,
      ...set('name', resolved.displayName),
      ...set('title', record?.title),
      ...set('organization', record?.organization),
      ...set('role', resolved.role),
    };
  }

  /** Append the unmatched-recipient note to a blocked result (#2033). */
  private withUnmatchedRecipientNote(
    result: OutboundSendResult,
    unmatched: readonly UnmatchedRecipient[],
  ): OutboundSendResult {
    if (unmatched.length === 0) return result;
    return {
      ...result,
      blockedReason: `${result.blockedReason ?? 'Send blocked'}\n\n${formatUnmatchedRecipientNote(unmatched)}`,
      unmatchedRecipients: unmatched.map((u) => u.identifier),
    };
  }

  /**
   * Check whether the principal (the human Curia serves) is the send's only
   * recipient, over the full projection: email To, further To and CC (#2273),
   * Signal `recipient`, Slack `slackUserId`. A principal on To with anyone else
   * on the send is not agent-to-principal communication, so the autonomy gate
   * and the identity gate still run.
   */
  private isPrincipalRecipient(request: OutboundSendRequest): boolean {
    return this.buildFilterRecipients(request).principalIsSoleRecipient;
  }

  /**
   * Publish and return an unresolved-identity block, or null when the send
   * may proceed. Shared by send() and sendEmailDraft() (#1818).
   *
   * `identityGate: off` skips the check. `shadow` logs what enforce would
   * have blocked and lets the send continue. `enforce` blocks.
   */
  private async blockForUnresolvedIdentity(args: {
    request: OutboundSendRequest;
    messageBody: string;
    recipientId: string;
    options?: {
      humanApproved?: boolean;
      isSystemNotification?: boolean;
      taskEventId?: string;
      conversationId?: string;
      parentEventId?: string;
    };
    draftId?: string;
  }): Promise<OutboundSendResult | null> {
    if (this.identityGate === 'off') return null;
    const unresolved = await this.unresolvedIdentityReason(args.request, args.options);
    if (!unresolved) return null;
    const { reason: identityReason, lookupFailed } = unresolved;
    if (this.identityGate === 'shadow') {
      this.log.warn(
        {
          channel: args.request.channel,
          recipientId: redactId(args.recipientId),
          draftId: args.draftId,
          identityGate: 'shadow',
        },
        'outbound-gateway: unresolved identity would have blocked this send',
      );
      return null;
    }
    this.log.warn(
      {
        channel: args.request.channel,
        recipientId: redactId(args.recipientId),
        draftId: args.draftId,
      },
      'outbound-gateway: send blocked — unresolved identity',
    );
    const blockId = `block_${randomUUID()}`;
    try {
      await this.bus.publish('dispatch', createOutboundBlocked({
        blockId,
        conversationId: args.options?.conversationId ?? '',
        channelId: args.request.channel,
        content: scrubPii(args.messageBody),
        recipientId: args.recipientId,
        reason: 'unresolved_identity',
        // The reason names the words and how to fix them: a relayed reply's rewrite brief shows
        // only the findings, and without the words every rewrite repeated them (#2192).
        findings: [{
          rule: 'unresolved-identity',
          detail: identityReason,
        }],
        parentEventId: args.options?.parentEventId ?? '',
      }));
    } catch (publishErr) {
      this.log.warn(
        { publishErr, blockId, draftId: args.draftId },
        'outbound-gateway: failed to publish outbound.blocked event for unresolved identity — message is still blocked',
      );
    }
    // The identity gate working as designed (#2587): the agent resolves the recipient and resends.
    // When a name lookup failed, the gate ran with fewer names than it should have: the block
    // stands (fail closed) but counts as a failure, since an outage may have caused it.
    const block: OutboundSendResult = { success: false, blockedReason: identityReason, blockedRules: ['unresolved-identity'] };
    return lookupFailed ? block : asPolicyHold(block);
  }

  /**
   * Why an external send must not go out, or null when it may proceed (#1818).
   *
   * Fail-open on three paths, on purpose:
   *   1. no conversation-entity service was wired
   *   2. the send has no taskEventId
   *   3. this task never called begin() — a specialist turn that does not
   *      track identities, or a send from outside an agent task
   * Those sends are not identity-checked. A tracked turn whose contact load
   * failed still called begin() with an empty set, so a person-shaped
   * external send on that turn fails closed. Do not flip the three skips
   * to fail-closed; that would block system and untracked sends that have
   * no resolved set.
   */
  private async unresolvedIdentityReason(
    request: OutboundSendRequest,
    options?: {
      humanApproved?: boolean;
      isSystemNotification?: boolean;
      taskEventId?: string;
    },
  ): Promise<{ reason: string; lookupFailed: boolean } | null> {
    const state = this.conversationEntities;
    if (!state) return null;
    if (options?.humanApproved || options?.isSystemNotification) return null;
    if (this.isPrincipalRecipient(request)) return null;
    const taskEventId = options?.taskEventId;
    if (!taskEventId || !state.turnIdentities.has(taskEventId)) return null;

    const covered: string[] = [...state.principalNames];
    for (const card of state.turnIdentities.get(taskEventId)) {
      covered.push(card.displayName);
      if (card.preferredName) covered.push(card.preferredName);
    }

    // Set when a name lookup below failed, so the block is reported as a failure (#2587).
    let lookupFailed = false;
    const principalId = this.principalIdentities[0]?.contactId;
    if (principalId) {
      try {
        const principal = await this.contactService.getContact(principalId);
        if (principal) {
          covered.push(principal.displayName);
          if (principal.preferredName) covered.push(principal.preferredName);
        }
      } catch (err) {
        lookupFailed = true;
        this.log.warn(
          { err },
          'outbound-gateway: principal name lookup failed — identity gate using startup names only',
        );
      }
    }

    try {
      for (const recipient of this.projectRecipients(request)) {
        covered.push(...emailLocalNameTokens(recipient.identifier));
        const contact = await this.contactService.resolveByChannelIdentity(request.channel, recipient.identifier);
        if (contact?.displayName) covered.push(contact.displayName);
      }
    } catch (err) {
      lookupFailed = true;
      this.log.warn(
        { err, channel: request.channel },
        'outbound-gateway: recipient name lookup failed — identity gate continuing without recipient names',
      );
    }

    // Curia's own name and title, as it signs a reply ("Alex Curia, Digital EA"), are not a
    // person to resolve (#2192). Exempt only in full: as covered names they would also cover a
    // guest who shares the first name ("Alex"). Live: index.ts updates it on hot-reload.
    const own = this.agentPersona ? [this.agentPersona.displayName, this.agentPersona.title] : [];
    // Subject is hedges-only. A Title Case subject must not block a clean body.
    const reason = describeUnresolvedIdentity(
      request.channel === 'email'
        ? { body: blankExactPhrases(request.body, own), subject: request.subject }
        : { body: blankExactPhrases(request.message, own) },
      covered,
    );
    return reason ? { reason, lookupFailed } : null;
  }

  /**
   * Channel-parameterized principal identity check. Must pass the channel that
   * owns the identifier (email matcher must NOT be used for Signal/Slack).
   */
  private isPrincipalOnChannel(
    channel: string,
    identifier: string | undefined | null,
  ): boolean {
    return isPrincipalIdentity(channel, identifier, this.principalIdentities);
  }

  /**
   * Build the structural recipient set for the content filter's Stage 2 judge.
   * Recipients come from `projectRecipients`; `isPrincipal` requires both
   * principalEligible and a verified identity match on that channel.
   */
  private buildFilterRecipients(request: OutboundSendRequest): {
    recipients: FilterRecipient[];
    principalIncluded: boolean;
    principalIsSoleRecipient: boolean;
    /** Every recipient is the principal or the operator (operator conversations design §8). */
    privilegedSoleAudience: boolean;
  } {
    const tagged: FilterRecipient[] = this.projectRecipients(request).map((r) => ({
      email: r.identifier,
      isPrincipal:
        r.principalEligible
        && this.isPrincipalOnChannel(request.channel, r.identifier),
      // The same eligibility as the principal: a group or conversation id is never one person.
      // Set only when true, so every other recipient's shape (and the judge's input) is unchanged.
      ...(r.principalEligible && isOperatorIdentity(request.channel, r.identifier, this.operatorIdentities)
        ? { isOperator: true }
        : {}),
    }));
    return this.finalizeRecipientSet(tagged);
  }

  /**
   * Build the structural recipient set from a flat list of recipient emails.
   * `isPrincipal` is from the principal's verified email identities
   * (`isPrincipalIdentity('email', …)`), never the contact role. Used by the
   * email draft-send path (drafts are email-only).
   */
  private buildRecipientSet(emails: string[]): {
    recipients: FilterRecipient[];
    principalIncluded: boolean;
    principalIsSoleRecipient: boolean;
    /** Every recipient is the principal or the operator (operator conversations design §8). */
    privilegedSoleAudience: boolean;
  } {
    const tagged: FilterRecipient[] = emails
      .filter((e) => e.length > 0)
      .map((email) => ({
        email,
        isPrincipal: this.isPrincipalOnChannel('email', email),
        ...(isOperatorIdentity('email', email, this.operatorIdentities) ? { isOperator: true } : {}),
      }));
    return this.finalizeRecipientSet(tagged);
  }

  /**
   * Deduplicate the tagged recipient list and compute the principal flags.
   * Dedup is by case-insensitive identifier so the same address repeated across
   * To/CC/BCC counts once — otherwise a principal listed twice (e.g. To + CC) would
   * make `principalIsSoleRecipient` false and the judge would run on an effectively
   * single-recipient principal-only send. `principalIsSoleRecipient` is true ONLY when
   * every recipient is a verified principal identity (#2312).
   */
  private finalizeRecipientSet(tagged: FilterRecipient[]): {
    recipients: FilterRecipient[];
    principalIncluded: boolean;
    principalIsSoleRecipient: boolean;
    /** Every recipient is the principal or the operator (operator conversations design §8). */
    privilegedSoleAudience: boolean;
  } {
    // Curia's own mailboxes and Signal number are not an audience: a status email addressed to
    // Curia with the principal on CC is a principal-only message, not a send to a third party.
    const ownAddresses = new Set([
      ...[...this.emailAccountAddresses.values()].map((a) => a.toLowerCase()),
      ...(this.signalPhoneNumber ? [this.signalPhoneNumber.toLowerCase()] : []),
    ]);
    const seen = new Set<string>();
    const recipients: FilterRecipient[] = [];
    for (const r of tagged) {
      const key = r.email.toLowerCase();
      if (ownAddresses.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      recipients.push(r);
    }
    const principalIncluded = recipients.some((r) => r.isPrincipal);
    const principalIsSoleRecipient = computePrincipalIsSoleRecipient(
      recipients.map((r) => ({ identifier: r.email, isPrincipal: r.isPrincipal })),
    );
    const privilegedSoleAudience = computePrivilegedSoleAudience(recipients);
    return { recipients, principalIncluded, principalIsSoleRecipient, privilegedSoleAudience };
  }

  /**
   * True when an `email_participant` opt-in may verify this address (#2071).
   * A taken identifier or a candidate (near-miss address, same or similar name)
   * withholds verification. A lookup error withholds it too. The send already
   * happened, so this never throws.
   */
  private async replyProvenanceClearsDuplicates(
    recipientId: string,
    displayName: string | undefined,
    excludeContactId?: string,
  ): Promise<boolean> {
    try {
      const dup = await this.contactService.findLikelyDuplicates({
        ...(displayName ? { displayName } : {}),
        identities: [{ channel: 'email', identifier: recipientId }],
        ...(excludeContactId ? { excludeContactId } : {}),
      });
      if (dup.taken.length > 0 || dup.candidates.length > 0) {
        this.log.info(
          {
            recipientId: redactId(recipientId),
            taken: dup.taken.length,
            candidates: dup.candidates.length,
          },
          'outbound-gateway: reply provenance withheld — address or name matches another contact',
        );
        return false;
      }
      return true;
    } catch (err) {
      this.log.warn(
        { err, recipientId: redactId(recipientId) },
        'outbound-gateway: duplicate check failed — recording the recipient unverified',
      );
      return false;
    }
  }

  /**
   * A later authenticated reply verifies an existing unverified `outbound_recipient`
   * identity in place and keeps that source (#2071). Other sources stay as they are.
   * Blocked contacts are not passed here.
   */
  private async verifyExistingReplyRecipient(
    contactId: string,
    channel: string,
    recipientId: string,
    displayName: string | undefined,
  ): Promise<void> {
    if (channel !== 'email') return;
    let identities: ChannelIdentity[];
    try {
      identities = await this.contactService.getIdentitiesForContact(contactId);
    } catch (err) {
      this.log.warn(
        { err, contactId, recipientId: redactId(recipientId) },
        'outbound-gateway: could not load identities to verify a reply recipient',
      );
      return;
    }
    const needle = recipientId.toLowerCase();
    const identity = identities.find((row) =>
      row.channel === channel
      && row.channelIdentifier.toLowerCase() === needle
      && row.source === 'outbound_recipient'
      && row.status === 'active'
      && !row.verified,
    );
    if (!identity) return;
    const clear = await this.replyProvenanceClearsDuplicates(recipientId, displayName, contactId);
    if (!clear) return;
    try {
      await this.contactService.verifyIdentity(identity.id);
      this.log.info(
        { contactId, identityId: identity.id, recipientId: redactId(recipientId) },
        'outbound-gateway: verified existing outbound_recipient identity from an authenticated reply',
      );
    } catch (err) {
      this.log.warn(
        { err, contactId, identityId: identity.id },
        'outbound-gateway: verifyIdentity failed after an authenticated reply — identity stays unverified',
      );
    }
  }

  /**
   * After a successful outbound send, ensure the recipient has a confirmed contact record.
   *
   * - If the contact exists and is provisional: promote to confirmed.
   * - If no contact record exists: create one at tier known, using the channel
   *   identifier as a placeholder display name (enrichment happens later).
   *   Provenance defaults to `outbound_recipient` (unverified). `email_participant`
   *   is recorded only when the caller opted in and the duplicate check is clear
   *   (#2033, #2040, #2071, ADR-047).
   * - An existing unverified `outbound_recipient` identity is verified in place
   *   when the caller opted in and the same check is clear. The source stays.
   * - If the contact is already confirmed or blocked: no tier change. Blocked
   *   contacts are not verified.
   *
   * Fail-open: the message was already sent, so a DB error here must not surface
   * as a send failure. Log at warn so anomalies are visible without alarming callers.
   */
  private async promoteOrCreateRecipientContact(
    channel: string,
    recipientId: string,
    recipientSource?: EmailRecipientSource,
    recipientDisplayName?: string,
  ): Promise<void> {
    // Callers and the queue read already narrowed this to the one opt-in or
    // undefined. Undefined is the unverified default (#2071).
    let source: EmailRecipientSource = recipientSource ?? 'outbound_recipient';
    const displayName = recipientDisplayName?.trim() || undefined;
    let contact;
    try {
      contact = await this.contactService.resolveByChannelIdentity(channel, recipientId);
    } catch (err) {
      this.log.warn(
        { err, channel, recipientId: redactId(recipientId) },
        'outbound-gateway: contact lookup failed after successful send — recipient may still receive holds on replies',
      );
      return;
    }

    if (contact === null) {
      // No contact record yet — create one so replies from this person are not held.
      // displayName defaults to the identifier (e.g. email address) as a placeholder
      // until the contact is enriched or the principal assigns a proper name.
      // A likely duplicate, or a duplicate check that itself fails, withholds
      // verification: the contact is still created, as unverified outbound_recipient.
      if (source === 'email_participant') {
        const clear = await this.replyProvenanceClearsDuplicates(recipientId, displayName);
        if (!clear) source = 'outbound_recipient';
      }
      let created;
      try {
        // Source is the caller's provenance, never ceo_stated (#2033). ceo_stated
        // made an invented address look principal-confirmed (the 2026-10-07 contact).
        // email_participant is only set when the caller opted in and the duplicate
        // check above was clear (#2071). Every other caller stays outbound_recipient.
        //
        // Tier: known (#2040, ADR-047). Send skills address recipients by contact
        // ID (#2041), so this branch runs only for send-draft, which needs a
        // principal-originated task, and for email-reply, whose To is the From of
        // the message being answered. Neither address was typed by an agent. The
        // unknown-tier branch below promotes an existing contact on send, so a
        // new one is treated the same. At 'unknown', Gate C would escalate every
        // external send a reply led to, a relay to the principal included.
        created = await this.contactService.createContact({
          displayName: recipientId,
          fallbackDisplayName: recipientId,
          source,
          tier: 'known',
        });
      } catch (err) {
        this.log.warn(
          { err, channel, recipientId: redactId(recipientId) },
          'outbound-gateway: createContact failed after successful send — recipient may still receive holds on replies',
        );
        return;
      }

      try {
        // outbound_recipient is not auto-verified, so that identity lands
        // unverified and a later send by contact ID fails closed until the
        // principal verifies it, an agent re-states it (#2041), or a later
        // authenticated reply verifies it in place (#2071). An inbound reply
        // does not verify it (#2040). email_participant is auto-verified, and
        // this path uses it only after the duplicate check.
        await this.contactService.linkIdentity({
          contactId: created.id,
          channel,
          channelIdentifier: recipientId,
          source,
        });
        this.log.info(
          { channel, recipientId: redactId(recipientId), contactId: created.id, source },
          source === 'email_participant'
            ? 'outbound-gateway: created known-tier contact (verified email_participant) for reply recipient'
            : 'outbound-gateway: created known-tier contact (unverified identity) for first-time outbound recipient',
        );
      } catch (err) {
        // createContact committed but linkIdentity failed — the contact exists with no
        // channel identity. resolveByChannelIdentity will still return null for this
        // sender on future lookups, so the thread-trust bypass (Fix B) will re-attempt
        // creation. Log at error so an operator can clean up the orphaned contact.
        // TODO: once ContactService exposes a deleteContact method or a transactional
        // createContactWithIdentity helper, use it here to avoid the orphan entirely.
        this.log.error(
          { err, channel, recipientId: redactId(recipientId), orphanedContactId: created.id },
          'outbound-gateway: linkIdentity failed after createContact — orphaned confirmed contact exists; manual cleanup may be needed',
        );
        return;
      }

      // Update confidence score — the message_sent signal gives the contact a
      // non-zero contactConfidence so replies clear the trust floor.
      if (this.confidencePipeline) {
        this.confidencePipeline.incrementalUpdate(created.id, { type: 'message_sent' })
          .catch(err => this.log.warn(
            { err, channel, recipientId: redactId(recipientId), contactId: created.id },
            'outbound-gateway: confidence pipeline update failed after contact creation (non-fatal)',
          ));
      }
      return;
    }

    if (contact.tier === 'blocked') {
      // Anomalous: the send proceeded despite the contact being blocked. This indicates
      // either a race (contact was blocked between the initial check and the send) or
      // a DB error on the earlier blocked-contact check that caused fail-open.
      // Log at error so this is visible in alerting — a message reached a blocked recipient.
      // Uses tier for the gate check (issue #945); tier='blocked' == old status='blocked'.
      this.log.error(
        { channel, recipientId: redactId(recipientId), contactId: contact.contactId },
        'outbound-gateway: sent message to blocked contact — blocked-contact check may have been bypassed due to DB error',
      );
      return;
    }

    if (source === 'email_participant') {
      await this.verifyExistingReplyRecipient(contact.contactId, channel, recipientId, displayName);
    }

    if (contact.tier === 'unknown') {
      // tier='unknown' == old status='provisional'. The outbound send implicitly confirms
      // this contact — we know the principal's system is reaching out to them, so they're trusted
      // enough to receive replies. Promote unknown → known via elevateTierToKnown, which
      // is a no-op for already-higher tiers (so a trusted contact is never downgraded) and
      // is non-throwing (returns false on error). Uses tier for the gate check (issue #945).
      try {
        const elevated = await this.contactService.elevateTierToKnown(contact.contactId, 'correspondence');
        if (elevated) {
          this.log.info(
            { channel, recipientId: redactId(recipientId), contactId: contact.contactId },
            'outbound-gateway: promoted unknown-tier contact to known after outbound send',
          );
        }
      } catch (err) {
        this.log.warn(
          { err, channel, recipientId: redactId(recipientId), contactId: contact.contactId },
          'outbound-gateway: elevateTierToKnown failed after successful send — recipient may still receive holds on replies',
        );
        // Do not return here — fall through to confidence update so scoring still runs
        // even if the tier promotion failed (defensive: elevateTierToKnown is non-throwing
        // in normal operation, but the catch guard is kept for safety).
      }
      // Update confidence score after promotion
      if (this.confidencePipeline) {
        this.confidencePipeline.incrementalUpdate(contact.contactId, { type: 'message_sent' })
          .catch(err => this.log.warn(
            { err, channel, recipientId: redactId(recipientId), contactId: contact.contactId },
            'outbound-gateway: confidence pipeline update failed after promotion (non-fatal)',
          ));
      }
      return;
    }

    // Already confirmed — record the outbound interaction for scoring.
    // Confirmed contacts are the busiest outbound path; omitting them would leave
    // contact_confidence stale for established correspondents.
    if (this.confidencePipeline) {
      this.confidencePipeline.incrementalUpdate(contact.contactId, { type: 'message_sent' })
        .catch(err => this.log.warn(
          { err, channel, recipientId: redactId(recipientId), contactId: contact.contactId },
          'outbound-gateway: confidence pipeline update failed for confirmed contact (non-fatal)',
        ));
    }
  }

  /**
   * Return the IDs of all configured email accounts.
   * Skills use this to iterate across accounts when the caller doesn't know
   * which account owns a resource (e.g. draft discovery in send-draft).
   */
  listAccountIds(): string[] {
    return [...this.nylasClients.keys()];
  }

  /**
   * True when `accountId` (the primary account when omitted) is a mailbox whose own
   * address is one of the principal's verified email identities. The principal's mailbox
   * belongs to ceo-inbox, so the coordinator does not draft in it (prompt trim PR 6).
   */
  isPrincipalMailbox(accountId?: string): boolean {
    // Blank selects the primary account, as getNylasClient() does.
    const name = accountId || this.nylasClients.keys().next().value;
    if (name === undefined) return false;
    const address = this.emailAccountAddresses.get(name);
    return address !== undefined && this.isPrincipalOnChannel('email', address);
  }

  /**
   * Whether the account's own address is any of the principal's addresses: every live mailbox,
   * not only the identities isPrincipalMailbox() reads (#2475, ADR-062). Tri-state (SF1): a lookup
   * that throws is `unknown`, which the caller refuses (fail closed) with a reason that says the
   * account could not be verified, never that it is the principal's. That refuses every
   * Curia-account email send while the lookup is down, which is intended: send() still lets a
   * principal-only system notice through, but sendEmailDraft has no such exemption.
   */
  private async mailboxAccountMatch(accountId?: string): Promise<'principal' | 'not' | 'unknown'> {
    if (!this.principalEmailAddressLookup) return 'not';
    const name = accountId || this.nylasClients.keys().next().value;
    const address = name === undefined ? undefined : this.emailAccountAddresses.get(name);
    if (address === undefined) return 'not';
    try {
      const mine = address.trim().toLowerCase();
      return (await this.principalEmailAddressLookup()).some((a) => a.trim().toLowerCase() === mine) ? 'principal' : 'not';
    } catch (err) {
      this.log.error({ ...grantSafeErrorFields(err), accountId }, 'outbound-gateway: principal addresses unreadable — the sending account could not be verified, refusing the send');
      return 'unknown';
    }
  }

  /** The refusal for a send through this Curia account, or null when it is not the principal's. */
  private async principalAccountRefusal(accountId?: string): Promise<string | null> {
    if (this.isPrincipalMailbox(accountId)) return PRINCIPAL_MAILBOX_ACCOUNT_REFUSAL;
    const match = await this.mailboxAccountMatch(accountId);
    if (match === 'principal') return PRINCIPAL_MAILBOX_ACCOUNT_REFUSAL;
    return match === 'unknown' ? MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL : null;
  }

  /**
   * Reject a mailbox name that is not configured, without fetching a message.
   *
   * Gate C skips recipient resolution when both policy axes already escalate
   * (unknown/blocked tier). A misspelled `account` must still surface as
   * `UnknownEmailAccountError` instead of a generic approval (#1832).
   * No clients configured is a different failure (`getEmailMessage` throws
   * "no nylasClient is configured") and is left to that path.
   */
  requireKnownEmailAccount(accountId: string): void {
    if (this.nylasClients.size === 0) return;
    if (!this.nylasClients.has(accountId)) {
      throw new UnknownEmailAccountError(accountId, this.listAccountIds());
    }
  }

  /**
   * Fetch a single email message by its Nylas message ID.
   * Read-only — no security filtering applied.
   *
   * @param messageId  Nylas message ID
   * @param accountId  Which account to query. Defaults to the primary account.
   */
  async getEmailMessage(messageId: string, accountId?: string): Promise<NylasMessage> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      if (accountId && this.nylasClients.size > 0) {
        throw new UnknownEmailAccountError(accountId, this.listAccountIds());
      }
      throw new Error('outbound-gateway: getEmailMessage called but no nylasClient is configured');
    }
    // Always request headers. Gate C and email-reply share one cached getEmailMessage,
    // and that cache drops any extra argument, so a header-less fetch first would hide
    // Authentication-Results from the reply provenance check (#2071).
    return client.getMessage(messageId, { includeHeaders: true });
  }

  /**
   * Download an email attachment's raw bytes by its Nylas attachment ID.
   * Read-only — no security filtering applied.
   *
   * @param attachmentId  Nylas attachment ID (from email-get's attachments array)
   * @param messageId     ID of the message the attachment belongs to (required by Nylas)
   * @param accountId     Which account to query. Defaults to the primary account.
   */
  async downloadEmailAttachment(
    attachmentId: string,
    messageId: string,
    accountId?: string,
  ): Promise<Buffer> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      throw new Error('outbound-gateway: downloadEmailAttachment called but no nylasClient is configured');
    }
    return client.downloadAttachment(attachmentId, messageId);
  }

  /**
   * List email messages, optionally filtered by the provided options.
   * Read-only — no security filtering applied.
   *
   * @param options    Nylas list-messages query params
   * @param accountId  Which account to query. Defaults to the primary account.
   */
  async listEmailMessages(options?: ListMessagesOptions, accountId?: string): Promise<NylasMessage[]> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      // Same split as getEmailMessage: a misspelled mailbox name is named, with the
      // configured ones, so email-get-thread can tell the model what to fix (#1957).
      if (accountId && this.nylasClients.size > 0) {
        throw new UnknownEmailAccountError(accountId, this.listAccountIds());
      }
      throw new Error('outbound-gateway: listEmailMessages called but no nylasClient is configured');
    }
    return client.listMessages(options);
  }

  /**
   * Fetch one draft by ID from a configured account, or null when that account has
   * no such draft. Read-only — no security filtering applied.
   */
  async getEmailDraft(draftId: string, accountId?: string): Promise<NylasMessage | null> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      if (accountId && this.nylasClients.size > 0) {
        throw new UnknownEmailAccountError(accountId, this.listAccountIds());
      }
      throw new Error('outbound-gateway: getEmailDraft called but no nylasClient is configured');
    }
    return client.getDraft(draftId);
  }

  /**
   * Create a Nylas draft without sending it — used as a fallback when the autonomy
   * gate blocks a direct send (score too low).
   *
   * Runs the same blocked-contact check as send() but skips the content filter
   * (the filter is designed for messages leaving Curia's control; drafts stay in the
   * mailbox until explicitly sent). The reply goes through the full pipeline when the
   * draft is eventually approved and sent.
   *
   * Drafts are created silently — no notification is sent. The principal discovers them
   * through the end-of-day Signal digest (see the scheduled digest job) or by checking
   * their Drafts folder directly.
   */
  async createEmailDraft(request: EmailSendRequest): Promise<OutboundDraftResult> {
    const recipientId = request.to;

    // ------------------------------------------------------------------
    // Blocked contact check
    // ------------------------------------------------------------------
    try {
      const contact = await this.contactService.resolveByChannelIdentity('email', recipientId);
      // Uses tier for the blocked check (issue #945); tier='blocked' == old status='blocked'.
      if (contact !== null && contact.tier === 'blocked') {
        this.log.warn(
          { channel: 'email', recipientId: redactId(recipientId), contactId: contact.contactId },
          'outbound-gateway: draft blocked — recipient is blocked',
        );
        return asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' });
      }
    } catch (err) {
      // For drafts, fail-closed on contact-resolution errors: a draft created for a
      // blocked contact could be sent by a human later, bypassing the block entirely.
      // Better to drop the draft and surface the error than to silently bypass the check.
      this.log.error(
        { err, channel: 'email', recipientId: redactId(recipientId) },
        'outbound-gateway: contact resolution failed — aborting draft to avoid bypassing block check',
      );
      return { success: false, blockedReason: 'Contact resolution failed; draft not created' };
    }

    // The rest of the envelope (#2273), fail-closed for the same reason as above.
    const blockedOther = await this.findBlockedRecipient(
      'email',
      [...(request.additionalTo ?? []), ...(request.cc ?? [])],
      { failClosed: true },
    );
    if (blockedOther?.kind === 'blocked') {
      this.log.warn(
        { channel: 'email', recipientId: redactId(blockedOther.identifier), contactId: blockedOther.contactId },
        'outbound-gateway: draft blocked — a recipient is blocked',
      );
      return asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' });
    }
    if (blockedOther?.kind === 'lookup-failed') {
      return { success: false, blockedReason: 'Contact resolution failed; draft not created' };
    }

    const toDraft: EmailSendRequest = { ...request };
    // A draft is sent as written, and an approved replay of it is not scanned again (#2312). A
    // quote that reaches someone who was not on the quoted message, with personal details in it,
    // has had no review the principal saw: the draft is saved without it.
    if (toDraft.htmlQuote && await this.quoteNeedsReview(toDraft)) {
      this.log.info('outbound-gateway: draft saved without its quoted message — the quote has personal details and reaches someone who was not on it');
      delete toDraft.htmlQuote;
      delete toDraft.quoteParticipants;
    }
    this.signEmail(toDraft, false);
    return this.dispatchEmailDraft(toDraft);
  }

  /**
   * Whether an email's quote carries personal details to someone who was not on the quoted
   * message (#2312), as send() would review them. A redactor error counts as yes (fail closed).
   */
  private async quoteNeedsReview(request: EmailSendRequest): Promise<boolean> {
    if (!request.htmlQuote || !this.piiRedactor) return false;
    const { recipients, principalIsSoleRecipient, privilegedSoleAudience } = this.buildFilterRecipients(request);
    if (await this.quoteIsExempt(request, recipients)) return false;
    try {
      return this.piiRedactor.detect(request.htmlQuote, 'email', {
        recipientId: request.to,
        principalIsSoleRecipient: principalIsSoleRecipient || privilegedSoleAudience,
      }).length > 0;
    } catch (err) {
      this.log.warn({ err }, 'outbound-gateway: PII redactor threw scanning a quote — leaving the quote out');
      return true;
    }
  }

  /**
   * Signs an email the gateway is about to send or draft by setting its signature. The
   * configured signature is the only signature block: the tool descriptions allow a closing
   * and first name but no signature block, and the gateway never edits the body the model
   * wrote (#2554). Not on system notifications (alerts and principal notes, which
   * the assistant does not write as a letter), not from the principal's own mailbox (it
   * would sign as the assistant in the principal's name), and not twice when the body is
   * nothing but the signature.
   */
  private signEmail(request: EmailSendRequest, isSystemNotification: boolean): void {
    delete request.signature;
    if (isSystemNotification) return;
    if (this.isPrincipalMailbox(request.accountId)) return;
    const signature = emailSignatureText(this.agentPersona);
    if (!signature) return;
    if (bodyEndsWithSignature(request.body, signature)) return;
    request.signature = signature;
  }

  /**
   * Send an existing Nylas draft by ID through the full safety pipeline.
   *
   * Unlike send(), which constructs a new message from scratch, this method calls
   * Nylas's drafts.send() endpoint — preserving the draft's full envelope (all To,
   * CC, BCC recipients) and removing the draft from DRAFTS after delivery.
   *
   * Safety pipeline (Steps 1–2.5 run in checkDraftSend, #2474):
   *   0. Autonomy gate — skipped when options.humanApproved is true (principal in the loop)
   *   1. Blocked-contact check on the primary To recipient
   *   1.5 PII detection on the body and subject (#2312)
   *   2. Content filter on the redacted copy of the draft body
   *   2.5 Band review
   *   3. Nylas drafts.send() dispatch — sends the actual draft, not a reconstructed copy
   *   4. Recipient contact promotion (provisional → confirmed)
   *
   * A stored draft is sent as written: it cannot be redacted in place (#2312). The band
   * review rules on each detected detail, and anything but a send holds the draft. With no
   * review to run, a draft with detected details is refused.
   *
   * @param draftId        Nylas draft ID to send
   * @param accountId      Which named account to use. Defaults to the primary account.
   * @param draftMeta      Draft content for safety checks — caller must pre-fetch the draft.
   * @param options        humanApproved: true skips Step 0 only (principal in the loop).
   *                       principalDirected: as in send() (#1870).
   *                       principalApproved: true when the principal approved this draft as
   *                       written: no PII detection, sent intact (#2312).
   */
  async sendEmailDraft(
    draftId: string,
    accountId: string | undefined,
    draftMeta: { recipientEmail: string; body: string; subject: string; allRecipients?: string[] },
    options?: DraftSendOptions,
  ): Promise<OutboundSendResult> {
    // Closes the second outbound surface (#2474, design D1); see send(). Fail-closed.
    const accountRefusal = await this.principalAccountRefusal(accountId);
    if (accountRefusal !== null) {
      this.log.warn(
        { draftId, accountId, unverified: accountRefusal === MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL },
        'outbound-gateway: draft send refused — account is (or may be) the principal\'s own mailbox (#2474)',
      );
      // As in send(): only a verified principal account is a policy hold (#2587).
      return accountRefusal === MAILBOX_ACCOUNT_UNVERIFIED_REFUSAL
        ? { success: false, blockedReason: accountRefusal }
        : asPolicyHold({ success: false, blockedReason: accountRefusal });
    }

    // ------------------------------------------------------------------
    // Step 0: Autonomy gate
    // ------------------------------------------------------------------
    // One read per draft send (#2312): this gate and the band review's score share it.
    const autonomy = await this.readAutonomy();
    if (this.autonomyService && options?.humanApproved) {
      this.log.info(
        { draftId },
        'outbound-gateway: autonomy gate skipped — humanApproved flag set (principal-authorized draft send, see ADR-017)',
      );
    } else if (
      this.autonomyService
      && this.buildRecipientSet(
        draftMeta.allRecipients && draftMeta.allRecipients.length > 0
          ? draftMeta.allRecipients
          : [draftMeta.recipientEmail],
      ).principalIsSoleRecipient
    ) {
      // Agent-to-principal: a draft whose only recipient is the principal bypasses
      // the autonomy gate. Same rationale as the send() principal bypass — see
      // isPrincipalRecipient() comment.
      this.log.info(
        { draftId, channel: 'email' },
        'outbound-gateway: autonomy gate skipped — draft recipient is principal (agent-to-principal communication)',
      );
    } else if (this.autonomyService) {
      if (autonomy.failed) {
        this.log.warn(
          { err: autonomy.error, draftId },
          'outbound-gateway: autonomy gate failed to read config — proceeding without gate (fail-open)',
        );
      }
      const autonomyConfig = autonomy.config;
      const sendThreshold = AutonomyService.minScoreForActionRisk('medium');
      if (autonomyConfig !== null && autonomyConfig.score < sendThreshold) {
        this.log.info(
          { draftId, currentScore: autonomyConfig.score, sendThreshold },
          `outbound-gateway: draft send blocked by autonomy gate — score < ${sendThreshold}`,
        );
        this.bus.publish('dispatch', createAutonomySendBlocked({
          channel: 'email',
          currentScore: autonomyConfig.score,
          requiredScore: sendThreshold,
        }, options?.parentEventId)).catch((err) => {
          this.log.warn(
            { err, draftId },
            'outbound-gateway: failed to publish autonomy.send_blocked event',
          );
        });
        return asPolicyHold({
          success: false,
          blockedReason:
            `Autonomy score is ${autonomyConfig.score} — direct sends require a score of at least ${sendThreshold}. ` +
            `Use createEmailDraft() for drafts, or ask the principal to raise the score with set-autonomy.`,
        });
      }
    }

    const profile: DraftSendProfile = { mailbox: 'curia', toolName: 'send-draft' };
    const checked = await this.checkDraftSend({ profile, draftId, draftMeta, autonomy, options });
    if ('result' in checked) return checked.result;
    const {
      recipient: draftRecipientProbe,
      band: { report: bandReport, signals: bandSignals },
      detectedItems,
      redactedBody,
      redactedSubject,
      envelope: draftEnvelope,
      principalIsSoleRecipient: draftPrincipalSole,
    } = checked.proceed;
    const { recipientEmail } = draftMeta;

    // ------------------------------------------------------------------
    // Step 3: Dispatch via Nylas drafts.send() — sends the actual draft
    // ------------------------------------------------------------------
    const nylasClient = this.getNylasClient(accountId);
    if (!nylasClient) {
      return {
        success: false,
        blockedReason: `Email client not configured for account: ${accountId ?? 'primary'}`,
      };
    }

    // The checks above read the draft as fetched, and the send is by id after a review that can
    // take seconds. Send only if the draft is still what was checked (#2312): an edit in the
    // meantime gets checked again on the next send, not sent unchecked.
    if (await this.draftChangedSinceFetch(nylasClient, draftId, draftMeta)) {
      return {
        success: false,
        blockedReason: 'The draft changed while it was being checked, so it was not sent. Send it again to check the current version.',
      };
    }

    let sentMessage: NylasMessage;
    try {
      sentMessage = await nylasClient.sendDraft(draftId);
      this.log.info(
        { messageId: sentMessage.id, draftId, accountId, recipientId: redactId(recipientEmail) },
        'outbound-gateway: draft sent successfully',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(
        { err, draftId, accountId },
        'outbound-gateway: Nylas sendDraft failed',
      );
      return { success: false, blockedReason: `Draft send failed: ${message}` };
    }

    // ------------------------------------------------------------------
    // Step 4: Contact promotion (same as send())
    // ------------------------------------------------------------------
    // No toFromOwnMessage check here, on purpose: a draft send is principal-approved,
    // and that approval is what makes its To `known` (ADR-047). It holds for the
    // adapter's gated-fallback draft of a reply to Curia's own message too (#2273).
    await this.promoteOrCreateRecipientContact('email', recipientEmail);

    // Emit the audit event — sendEmailDraft() is a genuine wire send and must
    // produce the same outbound.delivered record as send().
    await this.publishDelivered({
      channel: 'email',
      recipientId: recipientEmail,
      recipientContactId: draftRecipientProbe.contactId,
      // Never the raw values (#2312): the redacted copy, an approved draft's included.
      content: redactedBody,
      messageId: sentMessage.id,
      ...(sentMessage.threadId ? { threadId: sentMessage.threadId } : {}),
      conversationId: options?.conversationId,
      taskEventId: options?.taskEventId,
      parentEventId: options?.parentEventId,
      ...(detectedItems.length > 0 ? { disclosed: detectedItems.map(({ label, field }) => ({ label, field })) } : {}),
    });
    // Spot-check pool (#2159 Phase 3). Keyed on principalDirected, not humanApproved, for
    // the reason given at the band review in checkDraftSend: send-draft sets humanApproved on every call.
    if (options?.principalDirected !== true && !draftPrincipalSole) {
      await this.recordSentAction({
        channel: 'email',
        toolName: profile.toolName,
        recipientLabel: draftEnvelope.join(', '),
        // The redacted copy, as in send(): the draft itself when nothing was detected (#2312).
        preview: redactedSubject || redactedBody,
        recipient: draftRecipientProbe,
        band: { report: bandReport, signals: bandSignals },
        options,
      });
    }
    if (bandReport) await this.publishBandReport(bandReport, options);

    // The thread, as send() returns it (#2333): one delivery contract for both.
    return { success: true, messageId: sentMessage.id, ...(sentMessage.threadId ? { threadId: sentMessage.threadId } : {}) };
  }

  /**
   * Find the principal mailbox that holds a draft, once per send (#2475, D6). Everything the send
   * derives from the draft's mailbox (client, level, provenance key) comes from this one result,
   * so a default changing mid-send cannot split them. An explicit mailbox is the only one asked;
   * with a single live mailbox nothing is probed. An unknown or removed id is refused.
   */
  private async resolveDraftMailbox(draftId: string, explicit: string | undefined): Promise<
    | { ok: true; mailboxId: string; client: NylasClient; draft?: NylasMessage }
    | { ok: false; refusal: PrincipalSendRefusal }
  > {
    let ids: readonly string[];
    try {
      ids = this.principalMailboxIds ? await this.principalMailboxIds() : [this.defaultMailboxId ? await this.defaultMailboxId() : DEFAULT_MAILBOX];
    } catch (err) {
      // Fail closed: with no list of mailboxes nothing is sent.
      this.log.error({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: principal mailboxes could not be listed — not sending');
      return { ok: false, refusal: 'mailbox_unavailable' };
    }
    const clientFor = async (mailboxId: string): Promise<NylasClient | null> => {
      try {
        return this.principalMailbox ? await this.principalMailbox(mailboxId) : null;
      } catch (err) {
        // Fail closed: a mailbox that could not be resolved is not sent from.
        this.log.error({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: principal mailbox could not be resolved — not sending');
        return null;
      }
    };
    if (explicit !== undefined) {
      if (!ids.includes(explicit)) return { ok: false, refusal: 'unknown_mailbox' };
    } else if (ids.length === 0) {
      return { ok: false, refusal: 'mailbox_unavailable' };
    }
    const only = explicit ?? (ids.length === 1 ? ids[0]! : undefined);
    if (only !== undefined) {
      const client = await clientFor(only);
      return client ? { ok: true, mailboxId: only, client } : { ok: false, refusal: 'mailbox_unavailable' };
    }

    // Several mailboxes and none named: ask each for the draft.
    const asked = await Promise.all(ids.map(async (mailboxId) => {
      const client = await clientFor(mailboxId);
      if (!client) return { candidate: { mailboxId, client: null as NylasClient | null, draft: null as NylasMessage | null }, outcome: 'failed' as const };
      try {
        const draft = await client.getDraft(draftId);
        return { candidate: { mailboxId, client, draft }, outcome: draft ? ('hit' as const) : ('miss' as const) };
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: principal-mailbox draft read failed while locating it');
        return { candidate: { mailboxId, client, draft: null }, outcome: 'failed' as const };
      }
    }));
    const verdict = judgeHolders(asked);
    if (verdict.kind === 'ambiguous') return { ok: false, refusal: 'ambiguous_mailbox' };
    if (verdict.kind === 'not_found') {
      // A mailbox we could not ask may hold it: not a definitive "gone".
      return { ok: false, refusal: verdict.failed.length > 0 ? 'lookup_failed' : 'not_found' };
    }
    const { mailboxId, client, draft } = verdict.holder;
    return { ok: true, mailboxId, client: client!, draft: draft! };
  }

  /**
   * Send a draft from the principal's own mailbox (#2474, design D1–D6, D8, D9).
   *
   * Principal-directed (a live principal turn): the draft's checks are sendEmailDraft's
   * (checkDraftSend) with the principal-mailbox profile: the quote and the principal's own
   * identities are not disclosures, the principal's addresses are not an audience, the review runs
   * for a draft Curia wrote or edited or one with personal data, and a hold leaves the draft where
   * it is with no approval row. Every early return leaves the draft.
   *
   * Autonomous (PR 2: levels routine / all, anything not principal-directed): only a reply Curia
   * drafted in this task, past the code-enforced limits (D4), reviewed with every question and the
   * level's stakes ceiling. Every stop is final: it leaves the draft, writes a held marker (the
   * thread's cooldown) and files one digest item; a send files one too. A review bounce is final
   * here too (#2474 final fixes A1): triage never retries a refused send.
   */
  async sendPrincipalDraft(draftId: string, options: PrincipalDraftSendOptions): Promise<PrincipalDraftSendResult> {
    // One call per draft at a time (PR #2625 review). ceo-inbox-send-draft answers "outcome unknown"
    // at its deadline while the gateway call keeps running, so a later wake can call again on the
    // same draft mid-review. Without this, the second call reads no hold yet (the first writes it
    // when it stops) and can reach the send. Queued, it runs after the first and meets the hold,
    // the `sent` marker or a gone draft. In memory: Curia runs one process, and the claim lasts
    // exactly as long as the first call, timed out at the caller or not. Keyed by draft ID alone,
    // so the same ID in two mailboxes is also serialised, which only ever waits.
    const inFlight = this.principalDraftCalls.get(draftId);
    // Visible when calls queue (PR #2625 review, round 2): the wait has no cap of its own. The
    // calls it waits on are bounded by the Nylas client's and the LLM providers' timeouts.
    if (inFlight) this.log.warn({ draftId }, 'outbound-gateway: another send of this draft is in flight — waiting for it');
    const previous = inFlight ?? Promise.resolve();
    const run = previous.then(() => this.sendPrincipalDraftOnce(draftId, options));
    // The chain must survive a call that rejects; the caller still sees the rejection on `run`.
    const tail = run.then(() => undefined, () => undefined);
    this.principalDraftCalls.set(draftId, tail);
    try {
      return await run;
    } finally {
      if (this.principalDraftCalls.get(draftId) === tail) this.principalDraftCalls.delete(draftId);
    }
  }

  /** In-flight sendPrincipalDraft calls by draft ID, each the tail of that draft's queue. */
  private readonly principalDraftCalls = new Map<string, Promise<void>>();

  private async sendPrincipalDraftOnce(draftId: string, options: PrincipalDraftSendOptions): Promise<PrincipalDraftSendResult> {
    const refuse =(refusal: PrincipalSendRefusal, blockedReason: string = PRINCIPAL_SEND_REFUSALS[refusal], kind: RefusalKind = refusalKindOf(refusal)): PrincipalDraftSendResult => {
      this.log.info({ draftId, refusal, kind }, 'outbound-gateway: principal-mailbox draft not sent');
      const result: PrincipalDraftSendResult = { success: false, leftAsDraft: true, refusal, refusalKind: kind, blockedReason };
      return isPolicyHoldRefusal(refusal) ? asPolicyHold(result) : result;
    };

    // 1. The mailbox holding the draft, resolved once per call (so a re-sign-in applies at once,
    // and a default changing mid-send cannot split the client, level and provenance key). None
    // found, or none connected, fails closed.
    const located = await this.resolveDraftMailbox(draftId, options.mailbox);
    if (!located.ok) {
      // An autonomous send that cannot find its draft still reaches the principal (ADR-062), but
      // only where a level would have let it send (SF9): under on_request it is refused quietly.
      if (options.authority.humanApproved !== true && !isPrincipalDirectedMailboxSend(options.authority)
        && await this.unlocatedLevelAllowsAutonomy(options.mailbox, draftId)) {
        await this.reportUnlocatedDraft(located.refusal, draftId, options);
      }
      return refuse(located.refusal);
    }
    const mailbox = located.client;
    const mailboxId = located.mailboxId;

    // 2. The setting is read here, not by the caller, so no caller can skip it (design D3). An
    // absent reader is the default level; the reader itself turns unreadable into on_request.
    let level: SendLevel = 'on_request';
    let levelUnreadable = false;
    try {
      // The level of the mailbox that holds this draft (#2475, D6), never another's.
      if (this.readSendLevel) level = await this.readSendLevel(mailboxId);
    } catch (err) {
      // on_request: never widens autonomy, keeps principal-directed sends working. A degraded
      // read still knows a level (a stricter legacy one, an "off" kept): use it (#2587).
      if (err instanceof SendLevelDegradedError) level = err.level;
      levelUnreadable = true;
      this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send level unreadable — using on_request');
    }
    if (level === 'off') return refuse('setting_off');

    // 3. Authority. An approval replay is never a principal-directed send (design D5).
    if (options.authority.humanApproved === true) return refuse('approval_replay');
    const autonomous = !isPrincipalDirectedMailboxSend(options.authority);
    // on_request: only what the principal asks for on a live turn (design D3). Nothing to report.
    // When on_request is only the fallback for an unreadable setting, the refusal is a failure,
    // not the principal's setting at work (#2587): it stays a hiccup.
    if (autonomous && level === 'on_request') {
      const refused = refuse('not_requested');
      return levelUnreadable ? withoutPolicyHold(refused) : refused;
    }

    // From here an autonomous stop is final (design D9): a held marker and one digest item.
    let draft: NylasMessage | null = null;
    let lookedUp = false;
    // The thread's Message-IDs, once the thread has been read (#2475): they go on every ledger entry.
    let conversationIds: string[] = [];
    // Set when every ledger entry holding the cooldown is a judgement hold, not a send (R44).
    let cooldownHeld = false;
    const stop = async (
      refusal: PrincipalSendRefusal,
      blockedReason: string = PRINCIPAL_SEND_REFUSALS[refusal],
      reasonCode: string = refusal,
      digest?: string,
      kind: RefusalKind = refusalKindOf(refusal),
    ): Promise<PrincipalDraftSendResult> => {
      if (autonomous) {
        await this.recordAutonomousStop({ mailbox, mailboxId, conversationIds, draftId, draft, lookedUp, refusal, kind, cooldownHeld, reason: blockedReason, reasonCode, ...(digest !== undefined ? { digest } : {}), options });
      }
      return refuse(refusal, blockedReason, kind);
    };

    let autonomy: AutonomyRead | undefined;
    if (autonomous) {
      // A draft already held for the principal is theirs to send (#2591): a later wake (a Bullpen
      // thread closing, a resumed task) must not try it again. First, and quietly: no new marker
      // and no digest item, since the hold that came first already told the principal why. An
      // unreadable ledger fails closed, as every other ledger read here does.
      // A ledger outage on a held draft files one "couldn't check" item: fail closed over quiet.
      if (this.sendLedger) {
        let held: PrincipalSendEntry | null;
        try {
          held = await this.sendLedger.heldForDraft(draftId, mailboxId);
        } catch (err) {
          this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: send ledger unreadable — cannot rule out an earlier hold, not sending on its own');
          return stop('no_send_ledger');
        }
        if (held) {
          // Why and when it was first held, for whoever reads the log.
          this.log.info({ draftId, mailboxId, heldReasonCode: held.reasonCode, heldAt: held.at }, 'outbound-gateway: draft already held for the principal');
          return refuse('already_held', alreadyHeldReason(held.reasonCode));
        }
      }
      // An outsider writing to Curia's own address does not start a send from the principal's (D4.7).
      if (isOutsiderOriginated(options.authority.taskMetadata)) return stop('outsider_originated');
      // Only the inbox check's own lineage sends on Curia's own (#2474 final fixes A9, security
      // review B3): an allowlist, not "not an outsider", so missing metadata or a missing
      // originator (a bullpen wake with none, a resumed task) refuses (fail closed).
      if (!isAutonomousSendOrigin(options.authority.taskMetadata)) return stop('origin_unknown');
      // Fail closed: with no band review running, the draft would send unreviewed (design D2).
      autonomy = await this.readAutonomy();
      if (!this.bandReview) return stop('no_band_review');
      // Fail closed: with no task or no provenance, nothing can show Curia drafted it in this task (D4.1).
      // Fail closed as before, but with no task or no provenance store wired nothing was checked:
      // a failure on the console, not a hold (#2587). The refusal text is unchanged.
      if (!options.taskEventId || !this.draftProvenance) return withoutPolicyHold(await stop('not_curia_draft'));
      // Fail closed: with no ledger, the thread cooldown (D4.6) can be neither read nor started.
      if (!this.sendLedger) return stop('no_send_ledger');
    }

    // 4. The draft, through the same client the re-read and the send use.
    try {
      // Already read when several mailboxes were asked: the same copy, not a second read.
      draft = located.draft ?? await mailbox.getDraft(draftId);
    } catch (err) {
      this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: principal-mailbox draft read failed — not sending it');
      lookedUp = true;
      return stop('lookup_failed');
    }
    lookedUp = true;
    if (!draft) return stop('not_found');

    // 5. Recipients, compared case-insensitively. The primary is the first outside recipient on
    // To, else Cc, else Bcc.
    const lower = (list: ReadonlyArray<{ email: string }> | undefined) => (list ?? []).map((r) => r.email.trim().toLowerCase()).filter((e) => e.length > 0);
    const [to, cc, bcc] = [lower(draft.to), lower(draft.cc), lower(draft.bcc)];
    const recipients = [...new Set([...to, ...cc, ...bcc])];
    if (recipients.length === 0) return stop('no_recipients');
    const isPrincipal = (email: string) => this.isPrincipalOnChannel('email', email);
    const outside = recipients.filter((r) => !isPrincipal(r));
    if (outside.length === 0) return stop('principal_only');
    const primary = [...to, ...cc, ...bcc].find((r) => !isPrincipal(r))!;

    // 6. Who wrote it. Fail toward more review: no provenance, or a failed read, counts as Curia's.
    // A draft Curia did not create but edited is `curia-edited` (final review S1): an edit can put
    // Curia's words, or a new recipient, into the principal's draft. So is one last modified before
    // the lookback, where no row could show Curia's hand (S1/F3). Only a recent draft with no
    // create or edit row is the principal's. An autonomous draft is Curia's: D4.1 below proves it.
    let author: DraftAuthor = 'curia';
    if (!autonomous && this.draftProvenance) {
      try {
        // The mailbox the draft was found in (R6): one resolution, never a second default lookup.
        const ref = { mailbox: mailboxId, draftId };
        const refKey = draftKey(ref.mailbox, ref.draftId);
        if (!(await this.draftProvenance.createdByCuria([ref])).has(refKey)) {
          const lookbackStartSec = (Date.now() - PROVENANCE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) / 1000;
          // A missing or unreadable date is not recent: who wrote the draft is unknown.
          const recent = Number.isFinite(draft.date) && draft.date >= lookbackStartSec;
          const edited = (await this.draftProvenance.editedByCuria([ref])).has(refKey);
          author = edited || !recent ? 'curia-edited' : 'principal';
        }
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: draft provenance unreadable — reviewing it as Curia-written');
        author = 'curia';
      }
    }
    let profile: DraftSendProfile = { mailbox: 'principal', toolName: 'ceo-inbox-send-draft', author };

    // 6a. Autonomous only: the code-enforced limits (design D4), before the review and before this
    // send's own ledger marker, so the cooldown never meets it.
    if (autonomous) {
      let principalAddresses: string[];
      let otherPrincipalAddresses: string[];
      let offLimitsRecipients: string[];
      try {
        ({ all: principalAddresses, others: otherPrincipalAddresses, offLimits: offLimitsRecipients } = await this.principalAddressesFor(mailboxId));
      } catch (err) {
        // Fail closed: without the principal's addresses the cross-mailbox limits can't be applied.
        this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: principal addresses unreadable — not sending on its own');
        return stop('principal_addresses_unreadable');
      }
      let thread: NylasMessage[] = [];
      // No thread: nothing to read, and checkAutonomousLimits refuses it (not_a_reply).
      if (draft.threadId) {
        try {
          thread = await mailbox.listMessages({ threadId: draft.threadId, fields: 'include_headers', limit: AUTONOMOUS_THREAD_READ_LIMIT });
        } catch (err) {
          // Fail closed: who is on the thread is unknown.
          this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: thread read failed — not sending on its own');
          return stop('thread_unreadable');
        }
        // Fail closed: a full first page may not hold every participant.
        if (thread.length >= AUTONOMOUS_THREAD_READ_LIMIT) return stop('thread_unreadable');
        // The limits rule on messages someone received: no draft (this one included) counts, nor
        // anything in Spam or Trash (#2474 final fixes A8, security review B2): a verified sender
        // the principal trashed, or Gmail filed as spam, is no thread member, evidence or origin.
        // Recognises Google's DRAFT/SPAM/TRASH labels only: other providers' folder ids are opaque
        // and not recognised (the principal grant is Google today).
        thread = thread.filter((m) => m.id !== draftId && !m.folders.some((f) => /^(DRAFTS?|SPAM|TRASH)$/i.test(f)));
        // Empty when the headers were not returned: the per-mailbox thread cooldown still applies.
        conversationIds = conversationIdsOf(thread);
      }
      let curiaWrites: CuriaDraftWrites;
      try {
        curiaWrites = await this.draftProvenance!.curiaWritesInTask({ mailbox: mailboxId, draftId }, options.taskEventId!);
      } catch (err) {
        // Fail closed: nothing shows Curia drafted it in this task. A failed read is operational
        // (SF3), so it starts no cooldown and does not read as Curia's judgement on the reply.
        this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: task draft writes unreadable — not sending on its own');
        return stop('provenance_unreadable');
      }
      let recentEntries: PrincipalSendEntry[] = [];
      let conversationEntries: PrincipalSendEntry[] = [];
      // One scan of the ledger serves the cooldowns and the cap.
      let ledgerEntries: PrincipalSendEntry[];
      try {
        // Fail closed on a failed read: the thread's cooldown may be running. Any ledger read
        // failure lands here, even for a draft with no thread (which would refuse anyway as
        // not_a_reply). It is a failure to check, not a limit: no_send_ledger (kind other).
        ledgerEntries = await this.sendLedger!.list();
        const cooldownSince = Date.now() - AUTONOMOUS_THREAD_COOLDOWN_MS;
        if (draft.threadId) recentEntries = await this.sendLedger!.recentForThread(draft.threadId, cooldownSince, mailboxId, ledgerEntries);
        // The same conversation in another mailbox has another thread id but the same Message-IDs.
        if (conversationIds.length > 0) conversationEntries = await this.sendLedger!.recentForConversation(conversationIds, cooldownSince, ledgerEntries);
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger unreadable — treating the thread as cooling down');
        return stop('no_send_ledger');
      }
      let sendsInWindow: number;
      try {
        sendsInWindow = (await this.sendLedger!.recentAutonomousSends(Date.now() - AUTONOMOUS_DAILY_CAP_WINDOW_MS, ledgerEntries)).length;
      } catch (err) {
        // Normally unreachable: the cap reads the entries already scanned above. Kept for a ledger
        // implementation whose method reads anyway. Fail closed (#2474 final fixes A4).
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger unreadable — the daily cap cannot be checked, not sending on its own');
        return stop('no_send_ledger');
      }
      // The thread's verified senders who vouch for the people they copied (#2589): resolved now,
      // at send time, since Curia often creates a sender's contact minutes after their mail lands.
      let knownSenders: ReadonlySet<string>;
      try {
        knownSenders = await this.knownThreadSenders(thread, principalAddresses);
      } catch (err) {
        // Fail closed: who the senders are is unknown. Not a call on the reply (kind other).
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: thread senders\' contacts unreadable — not sending on its own');
        return stop('contacts_unreadable');
      }
      // Curia's own mailboxes: never vouched in, for membership or for receipt evidence (#2589).
      const unvouchable = this.curiaAccountAddresses();
      const limit = checkAutonomousLimits({ draft, thread, principalAddresses, curiaWrites, recentThreadEntries: recentEntries, recentConversationEntries: conversationEntries, otherPrincipalAddresses, offLimitsRecipients, autonomousSendsInWindow: sendsInWindow, knownSenders, unvouchable });
      if (limit) {
        const blockers = [...recentEntries, ...conversationEntries];
        cooldownHeld = limit.refusal === 'thread_cooldown' && blockers.length > 0 && blockers.every((e) => e.outcome === 'held');
        return stop(limit.refusal, limit.refusal === 'recipient_not_on_thread' ? recipientNotOnThread(limit.detail) : PRINCIPAL_SEND_REFUSALS[limit.refusal]);
      }
      // The message being answered, bound to the one the draft-reply that created the draft
      // answered (#2474 final fixes A5): it must be the thread's latest outside message, and it
      // is the review's origin (design D2). A draft steered to an older message refuses.
      const target = repliedToLatest(thread, principalAddresses, curiaWrites.replyToMessageId);
      if (!target) return stop('not_latest_message');
      // Bank or card details never go out on Curia's own (#2474 final fixes A3): checked on the
      // whole draft, quote included, whatever the review would rule.
      if (this.hasFinancialDetails(draft, draftId)) return stop('financial_details');
      const proofs = thread.map((m) => threadMessageProof(m, principalAddresses, knownSenders, unvouchable));
      // A quote must reproduce a message every recipient received (#2474 final fixes A10): a
      // model-written quote block could pass off new information as already on the thread.
      const { quote } = splitReplyQuote(draft.body);
      // The held marker keeps one code for both causes; the reason names which (#2590).
      const problem = quote ? quoteProblem(quote, proofs, outside) : null;
      if (problem) return stop('review_hold', quoteProblemReason(problem), 'quote-mismatch');
      // Who the answered message newly copied (#2589), with their contact facts, for band review's
      // high-stakes-copy question. Not narrowed to this reply's recipients: the sender's
      // escalation is the trigger, and a reply that leaves counsel off is no less escalated.
      const fresh = newlyCopied(thread, principalAddresses);
      // Bounded before any lookup, and never truncated: the one left out could be the GC.
      if (fresh.length > AUTONOMOUS_MAX_COPIED_EVIDENCE) return stop('review_hold', COPIED_TOO_MANY_REASON, 'too-many-copied');
      let copied: DraftSendProfile['copied'];
      if (fresh.length > 0) {
        try {
          const sender = target.from[0]?.email;
          copied = {
            sender: sender ? await this.copiedParty(sender) : null,
            newlyCopied: await Promise.all(fresh.map((a) => this.copiedParty(a))),
          };
        } catch (err) {
          // Fail closed: without the facts the high-stakes-copy question can't be judged.
          this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: copied recipients\' contacts unreadable — not sending on its own');
          return stop('contacts_unreadable');
        }
      }
      profile = {
        ...profile,
        autonomous: true,
        // routine sends only routine; all adds commitment. financial_or_legal never (#2473).
        stakesCeiling: level === 'all' ? 'commitment' : 'routine',
        origin: replyOrigin(target),
        threadMessages: proofs,
        // `outside` is every non-principal recipient on To, Cc and Bcc.
        threadText: threadTextSeenByAll(thread, outside, principalAddresses, knownSenders, unvouchable),
        ...(copied ? { copied } : {}),
      };
    }

    // 7. The checks. The original addresses go to the re-read below, which compares them itself.
    const draftMeta = { recipientEmail: primary, body: draft.body, subject: draft.subject, allRecipients: recipients };
    const checkOptions: DraftSendOptions = {
      principalDirected: !autonomous,
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options.taskEventId ? { taskEventId: options.taskEventId } : {}),
    };
    const checked = await this.checkDraftSend({ profile, draftId, draftMeta, autonomy: autonomy ?? await this.readAutonomy(), options: checkOptions });
    if ('result' in checked) {
      // The marker's code is the band rules that held it (final fixes B2).
      const ruleList = checked.result.blockedRules ?? [];
      const rules = ruleList.length > 0 ? ruleList.join(',') : undefined;
      if (checked.held !== undefined) {
        const stopped = await stop('review_hold', `${checked.held}${PRINCIPAL_SEND_REFUSALS.review_hold}`, rules ?? 'review_hold', reviewHoldDigest(ruleList, checked.held));
        // review_hold is a policy hold, unless the hold came from a review that could not run
        // (checkDraftSend leaves policyHold off then): that one stays a hiccup (#2587).
        return checked.result.policyHold === true ? stopped : withoutPolicyHold(stopped);
      }
      // Every other stop leaves the draft where it is and returns its reason: a review bounce
      // (on a principal-directed send the drafter edits once and resends), a blocked contact, the
      // identity gate, the content filter or a redactor error.
      //
      // On an autonomous send every stop is final, a bounce included (#2474 final fixes A1,
      // final review I1): triage never retries a refused send, so a bounce left waiting for a
      // rewrite would never be reported. The principal hears of each one (design D9).
      if (autonomous) {
        const why = (checked.result.blockedReason ?? 'Held for the principal.').trim();
        const bounced = checked.bounced === true;
        const reason = bounced ? AUTONOMOUS_BOUNCE_REASON : `${/[.!?]$/.test(why) ? why : `${why}.`}${STILL_A_DRAFT}`;
        const digest = bounced ? bounceDigest(ruleList) : checkStopDigest(checked.result);
        // A content filter that threw is a failure, not a call on the reply: it must not write a
        // held marker that keeps the thread in cooldown after the filter recovers.
        const filterFailed = ruleList.includes(FILTER_ERROR_RULE);
        await this.recordAutonomousStop({ mailbox, mailboxId, conversationIds, draftId, draft, lookedUp, kind: filterFailed ? 'other' : 'judgement', reason, reasonCode: rules ?? 'check_stop', digest, options });
        this.log.info({ draftId, rules: checked.result.blockedRules }, 'outbound-gateway: autonomous principal-mailbox draft not sent');
        return { ...checked.result, blockedReason: reason, leftAsDraft: true };
      }
      return { ...checked.result, leftAsDraft: true };
    }
    const { recipient, band, detectedItems, redactedBody, redactedSubject } = checked.proceed;

    // 8. Send only what was checked (#2312). The re-read tells a vanished draft from an edited one.
    const state = await this.draftStateSinceFetch(mailbox, draftId, draftMeta);
    if (state === 'gone') return stop('not_found');
    if (state === 'failed') return stop('lookup_failed');
    if (state === 'changed') return stop('draft_changed');

    // 9. The marker, the send, the message id. On a principal-directed send a marker failure is
    // not fatal: it only loses learning evidence (sent-observe may learn this message as the
    // principal's writing). On an autonomous send the marker is the thread's cooldown and counts
    // toward the daily cap, so no marker means no send (#2474 final fixes A7, fail closed).
    try {
      await this.sendLedger?.recordSending({
        draftId, threadId: draft.threadId, mailbox: mailboxId, conversationIds, recipients: outside, mode: autonomous ? 'autonomous' : 'principal-directed', at: new Date().toISOString(),
      });
    } catch (err) {
      if (autonomous) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger marker not written — not sending on its own');
        return stop('no_send_ledger');
      }
      this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger marker not written — sending anyway');
    }
    let sent: NylasMessage;
    try {
      // No retry: a send that may have gone out must not go twice.
      sent = await mailbox.sendDraft(draftId);
    } catch (err) {
      // The outcome is unknown (final review C2): a timeout or 5xx may come after the email went.
      // So not leftAsDraft, and the text says to check Sent rather than that nothing was sent;
      // a principal resending from their mail app would otherwise send it twice.
      this.log.error({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: principal-mailbox sendDraft failed — outcome unknown');
      // Not "left as a draft": it may have gone. The `sending` marker already starts the cooldown.
      if (autonomous) {
        await this.publishMailboxDigest(`Tried to send for you from your mailbox: ${mailboxDraftLabel(draft, isPrincipal)}. ${SEND_UNCONFIRMED_DIGEST}`, options);
      }
      return { success: false, refusal: 'send_unconfirmed', blockedReason: PRINCIPAL_SEND_REFUSALS.send_unconfirmed };
    }
    this.log.info({ draftId, messageId: sent.id, recipientId: redactId(primary), autonomous }, 'outbound-gateway: principal-mailbox draft sent');
    try {
      await this.sendLedger?.recordSent(draftId, sent.id);
    } catch (err) {
      this.log.warn({ ...grantSafeErrorFields(err), draftId, messageId: sent.id }, 'outbound-gateway: send ledger message id not recorded');
    }

    // 10. Record it as sendEmailDraft does. Only outside recipients are promoted, and only on a
    // principal-directed send (design D2): Curia's own reply does not vouch for anyone.
    if (!autonomous) {
      for (const r of outside) await this.promoteOrCreateRecipientContact('email', r);
    }
    const threadId = sent.threadId || draft.threadId;
    await this.publishDelivered({
      channel: 'email',
      recipientId: primary,
      recipientContactId: recipient.contactId,
      // Never the raw values (#2312).
      content: redactedBody,
      messageId: sent.id,
      ...(threadId ? { threadId } : {}),
      conversationId: options.conversationId,
      taskEventId: options.taskEventId,
      ...(detectedItems.length > 0 ? { disclosed: detectedItems.map(({ label, field }) => ({ label, field })) } : {}),
    });
    // Spot-check pool (#2159 Phase 3): not for a principal-directed send, as in sendEmailDraft.
    // An autonomous send is recorded under the profile's tool name.
    if (checkOptions.principalDirected !== true) {
      await this.recordSentAction({
        channel: 'email',
        toolName: profile.toolName,
        recipientLabel: outside.join(', '),
        preview: redactedSubject || redactedBody,
        recipient,
        band,
        options: checkOptions,
      });
    }
    if (band.report) await this.publishBandReport(band.report, checkOptions);
    if (autonomous) await this.publishMailboxDigest(`Sent for you from your mailbox: ${mailboxDraftLabel(draft, isPrincipal)}.`, options);

    return { success: true, messageId: sent.id, ...(threadId ? { threadId } : {}), to: outside, subject: draft.subject, mailboxId };
  }

  /** The principal's verified, active email addresses: the mailbox's own, for an autonomous
   *  send (#2474). A defunct or bounced address is no longer the principal's (R33, #2475). */
  private principalEmailAddresses(): string[] {
    return this.principalIdentities
      .filter((i) => i.channel === 'email' && i.verified && i.status === 'active')
      .map((i) => i.channelIdentifier);
  }

  /**
   * Every principal email address (`all`), the ones other than the sending mailbox's own (`others`,
   * which the reply-to rule reads), and `offLimits`, the addresses a recipient may not be (#2475, D6).
   * Without the lookup (no registry wired) it is the identities and no others. A mailbox whose
   * own address is unknown (the single-mailbox fallback) has no `others`. `offLimits` is the set a recipient may not be: the `others`, or (R43)
   * every address when the own address is unknown and the principal has two or more. Throws on a
   * failed lookup.
   */
  private async principalAddressesFor(mailboxId: string): Promise<{ all: string[]; others: string[]; offLimits: string[] }> {
    if (!this.principalEmailAddressLookup) return { all: this.principalEmailAddresses(), others: [], offLimits: [] };
    const all = [...new Set([...this.principalEmailAddresses(), ...(await this.principalEmailAddressLookup())].map((a) => a.trim().toLowerCase()).filter((a) => a !== ''))];
    const own = (await this.mailboxAddressLookup?.(mailboxId))?.trim().toLowerCase();
    if (own) {
      // Compared the way the limit checks compare (principalMatcher): case and plus-tags ignored,
      // so a verified alias of the sending address (pat+tag@) is that address, not "another".
      const ownKey = normalizeForComparison(own);
      const others = all.filter((a) => normalizeForComparison(a) !== ownKey);
      return { all, others, offLimits: others };
    }
    // R43: with the mailbox's own address unknown and several principal addresses, none can be
    // told from "other", so none may be a recipient. The mail answered keeps the narrower rule.
    // Aliases of one address count once.
    const distinct = new Set(all.map(normalizeForComparison)).size;
    return { all, others: [], offLimits: distinct >= 2 ? all : [] };
  }

  /** Every verified, active principal identifier, any channel (R33, #2475). */
  private principalOwnIdentifiers(): string[] {
    return this.principalIdentities.filter((i) => i.verified && i.status === 'active').map((i) => i.channelIdentifier);
  }

  /**
   * Bank or card details anywhere in the draft (#2474 final fixes A3): the scrubber's financial
   * labels, or an IBAN, on the body (quote included) and subject. The bare detector, not the
   * redactor: `outbound_redaction` must not be able to turn this off. A detector error refuses
   * (fail closed).
   */
  private hasFinancialDetails(draft: NylasMessage, draftId: string): boolean {
    const texts = [draft.body, htmlToText(draft.body), draft.subject ?? ''];
    try {
      return hasFinancialDetails(texts.flatMap((t) => detectPii(t)), texts);
    } catch (err) {
      this.log.error({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: PII detection failed in the financial-details check — not sending on its own');
      return true;
    }
  }

  /**
   * Records an autonomous principal-mailbox send that stopped for good (#2474, design D4.6, D9): a
   * held marker, which starts the thread's 24h cooldown, and one digest item in the principal's
   * voice (final fixes A12). A cooldown or daily-cap refusal files the item only, so it does not
   * extend the thread's cooldown. A draft that is gone or unreadable is reported as not sent, not
   * "left as a draft"; one the ledger shows as already sent files nothing. Never throws: the
   * refusal stands whatever is recorded.
   */
  private async recordAutonomousStop(args: {
    mailbox: NylasClient;
    /** The mailbox the draft is in, and the thread's Message-IDs when it was read (#2475). */
    mailboxId: string;
    conversationIds: readonly string[];
    draftId: string;
    draft: NylasMessage | null;
    /** The draft read was made: a null draft is gone or unreadable, not unread. */
    lookedUp: boolean;
    /** Absent for a check's stop (a blocked contact, the content filter, …), which has no refusal code. */
    refusal?: PrincipalSendRefusal;
    /** Why it stopped, as the principal reads it; sets the digest's wording (R44). */
    kind: RefusalKind;
    /** A thread cooldown held only by earlier judgement holds, no send (R44). */
    cooldownHeld?: boolean;
    /** What the agent was told; the digest item says it in the principal's voice. */
    reason: string;
    /** What the held marker keeps (final fixes B2): the refusal code or the band rule ids, never the text. */
    reasonCode: string;
    /** The digest reason, when the caller has plain words for it (#2474 addendum R3). */
    digest?: string;
    options: { taskEventId?: string; conversationId?: string };
  }): Promise<void> {
    const { draftId, refusal, reason, reasonCode, options } = args;
    if (refusal === 'not_found' && this.sendLedger) {
      try {
        // A second send call on a draft that already went out (final review M1): "not sent"
        // would contradict the "Sent for you" item filed a moment ago.
        if (await this.sendLedger.sentForDraft(draftId)) {
          this.log.info({ draftId }, 'outbound-gateway: autonomous send of a draft already sent — nothing to report');
          return;
        }
      } catch (err) {
        // Fail toward telling the principal: file the item.
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger unreadable — reporting the gone draft');
      }
    }
    let draft = args.draft;
    if (!draft && !args.lookedUp) {
      // Refused before the draft was read: read it once, only to name it and its thread.
      try {
        draft = await args.mailbox.getDraft(draftId);
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: draft unreadable for its digest item — reporting it unnamed');
      }
    }
    const isPrincipal = (email: string) => this.isPrincipalOnChannel('email', email);
    if (args.kind !== 'judgement' || refusal === 'outsider_originated' || refusal === 'origin_unknown') {
      // No marker: only a judgement hold starts the thread's 24h cooldown. A limit stop is
      // recorded as `limited` by its own report, and an operational stop (no_send_ledger,
      // thread_unreadable, no_band_review, …) says nothing about the reply, so the next
      // autonomous attempt retries rather than reading as "held earlier". An origin stop
      // is a judgement but says nothing about this thread's reply either.
    } else if (!draft?.threadId) {
      // No thread (the draft is gone or unreadable): there is no cooldown to start.
      this.log.info({ draftId, refusal }, 'outbound-gateway: autonomous stop on a draft with no known thread — no held marker');
    } else {
      try {
        await this.sendLedger?.recordHeld({
          draftId,
          threadId: draft.threadId,
          mailbox: args.mailboxId,
          conversationIds: [...args.conversationIds],
          recipients: [...new Set([...draft.to, ...draft.cc, ...draft.bcc].map((r) => r.email.trim().toLowerCase()))].filter((r) => r && !isPrincipal(r)),
          mode: 'autonomous',
          at: new Date().toISOString(),
          reasonCode,
        });
      } catch (err) {
        // The refusal stands; only this thread's cooldown is lost.
        this.log.error({ ...grantSafeErrorFields(err), draftId, refusal }, 'outbound-gateway: held marker not written — the thread\'s cooldown is not started');
      }
    }
    const what = draft ? mailboxDraftLabel(draft, isPrincipal) : 'a reply Curia drafted';
    // Held only by a limit (#2475, D6): reported as the limit, not as a judgement.
    if (args.kind === 'limit' && refusal !== undefined && LIMIT_REFUSALS.has(refusal)) {
      await this.reportLimitStop(refusal as LimitStopReason, what, args.mailboxId, draftId, options, args.cooldownHeld === true);
      return;
    }
    if (refusal === 'not_found' || refusal === 'lookup_failed') {
      const why = refusal === 'not_found'
        ? "It isn't in your Drafts any more (sent, deleted or replaced)."
        : "Curia couldn't read the draft just now; check your Drafts.";
      await this.publishMailboxDigest(`Not sent from your mailbox: ${what}. ${why}`, options);
      return;
    }
    // The fixed text for a refusal stated as is; anything else (a review hold, a check stop, a
    // reason naming its detail) in the principal's voice.
    const said = args.digest ?? (refusal !== undefined && isDigestRefusal(refusal) && reason === PRINCIPAL_SEND_REFUSALS[refusal]
      ? PRINCIPAL_SEND_DIGEST_REASONS[refusal]
      : principalFacing(reason));
    // An operational stop (a failure to check) was not a decision about the reply (R44).
    const heading = args.kind === 'other' ? 'Not sent from your mailbox' : 'Left as a draft in your mailbox';
    await this.publishMailboxDigest(`${heading}: ${what}. ${said}`, options);
  }

  /**
   * The digest item for a reply held only by a limit (#2475, D6). Digest items are immutable audit
   * rows, so the first daily-cap stop in a rolling 24h files the notice and each later one a short
   * "waiting" item. The stop is recorded as a `limited` ledger entry (which the cap and both
   * cooldowns ignore). A ledger that cannot be read files the short item: never "Left as a draft".
   * Two stops racing may both file the notice, which is harmless for a single user. Never throws.
   */
  private async reportLimitStop(
    reason: LimitStopReason,
    what: string,
    mailboxId: string,
    draftId: string,
    options: { taskEventId?: string; conversationId?: string },
    cooldownHeld = false,
  ): Promise<void> {
    let first = false;
    if (reason === 'daily_cap' && this.sendLedger) {
      try {
        first = (await this.sendLedger.limitStopsSince(Date.now() - AUTONOMOUS_DAILY_CAP_WINDOW_MS, 'daily_cap')).length === 0;
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: limit stops unreadable — filing the short waiting item');
      }
    }
    const record = async (): Promise<void> => {
      try {
        await this.sendLedger?.recordLimitStop({ draftId, mailbox: mailboxId, reason, at: new Date().toISOString() });
      } catch (err) {
        this.log.error({ ...grantSafeErrorFields(err), draftId, reason }, 'outbound-gateway: limit stop not recorded — the next one may file the notice again');
      }
    };
    const where = await this.mailboxSuffix(mailboxId, draftId);
    if (reason === 'daily_cap' && first) {
      // The marker follows the notice: a notice that failed to publish is retried by the next stop.
      if (await this.publishMailboxDigest(dailyLimitNotice(what, where), options)) await record();
      return;
    }
    await record();
    let text: string;
    if (reason === 'daily_cap') text = `Waiting because of the daily limit: ${what}${where}.`;
    else if (cooldownHeld) text = `Waiting because Curia held an earlier reply on this thread today: ${what}${where}.`;
    else text = `Waiting because Curia already replied on this thread today: ${what}${where}.`;
    await this.publishMailboxDigest(text, options);
  }

  /** ` (<label>)` when the principal has more than one live mailbox, else empty. Never throws. */
  private async mailboxSuffix(mailboxId: string, draftId: string): Promise<string> {
    if (!this.principalMailboxIds || !this.mailboxLabelLookup) return '';
    try {
      if ((await this.principalMailboxIds()).length < 2) return '';
      const label = (await this.mailboxLabelLookup(mailboxId))?.trim();
      return label ? ` (${label})` : '';
    } catch (err) {
      this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId }, 'outbound-gateway: mailbox label unreadable — filing the item without it');
      return '';
    }
  }

  /**
   * Whether an autonomous send whose draft was not located would have been allowed to send (SF9):
   * the named live mailbox's level, else any live mailbox's, is routine or all. A level that can't
   * be read is on_request, as in the send itself; a mailbox list that can't be read is "yes", so
   * the principal still hears of the stop. Never throws.
   */
  private async unlocatedLevelAllowsAutonomy(explicit: string | undefined, draftId: string): Promise<boolean> {
    if (!this.readSendLevel) return false;
    let ids: readonly string[];
    try {
      ids = this.principalMailboxIds ? await this.principalMailboxIds() : [this.defaultMailboxId ? await this.defaultMailboxId() : DEFAULT_MAILBOX];
    } catch (err) {
      this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: mailboxes unreadable for an unlocated draft — reporting it');
      return true;
    }
    const relevant = explicit !== undefined && ids.includes(explicit) ? [explicit] : ids;
    for (const id of relevant) {
      try {
        const level = await this.readSendLevel(id);
        if (level === 'routine' || level === 'all') return true;
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId, mailboxId: id }, 'outbound-gateway: send level unreadable for an unlocated draft — reading on_request');
      }
    }
    return false;
  }

  /**
   * The digest item for an autonomous send whose draft could not be found in any mailbox (#2475).
   * No client or thread is known, so no held marker. Gone-from-everywhere stays quiet when the
   * ledger shows the draft already went out, as recordAutonomousStop does.
   */
  private async reportUnlocatedDraft(
    refusal: PrincipalSendRefusal,
    draftId: string,
    options: { taskEventId?: string; conversationId?: string },
  ): Promise<void> {
    if (refusal === 'not_found' && this.sendLedger) {
      try {
        if (await this.sendLedger.sentForDraft(draftId)) return;
        // Held earlier and then sent or deleted by the principal (#2591 review): "Not sent" would
        // be a second, misleading item. The mailbox is unknown here, so any mailbox's hold counts.
        const held = await this.sendLedger.heldForDraft(draftId);
        if (held) {
          this.log.info({ draftId, heldReasonCode: held.reasonCode }, 'outbound-gateway: gone draft was already held for the principal — nothing to report');
          return;
        }
      } catch (err) {
        this.log.warn({ ...grantSafeErrorFields(err), draftId }, 'outbound-gateway: send ledger unreadable — reporting the gone draft');
      }
    }
    const why: Partial<Record<PrincipalSendRefusal, string>> = {
      not_found: "It isn't in your Drafts any more (sent, deleted or replaced).",
      lookup_failed: "Curia couldn't read the draft just now; check your Drafts.",
      ambiguous_mailbox: 'That draft ID is in more than one of your mailboxes, so Curia did not guess; check your Drafts.',
      mailbox_unavailable: "A mailbox isn't connected, so Curia couldn't look; check your Drafts.",
      unknown_mailbox: "That isn't one of your connected mailboxes; check your Drafts.",
    };
    await this.publishMailboxDigest(`Not sent from your mailbox: a reply Curia drafted. ${why[refusal] ?? 'Check your Drafts.'}`, options);
  }

  /** One digest item for an autonomous principal-mailbox send (#2474, design D9). A failure is logged and returns false; the outcome stands. */
  private async publishMailboxDigest(summary: string, options: { taskEventId?: string; conversationId?: string }): Promise<boolean> {
    try {
      await this.bus.publish('dispatch', createPrincipalReport({
        summary,
        urgency: 'digest',
        source: 'principal_mailbox',
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        parentEventId: options.taskEventId ?? 'system',
        sourceLayer: 'dispatch',
      }));
      return true;
    } catch (err) {
      this.log.error(grantSafeErrorFields(err), 'outbound-gateway: principal-mailbox digest item not recorded');
      return false;
    }
  }

  /**
   * Steps 1–2.5 of a draft send (#2474): blocked contacts, identity gate, PII detection, content
   * filter and band review. Factored out of sendEmailDraft so the principal-mailbox entry point
   * runs the same checks. Returns the caller's result when a step stops the send, else what
   * Steps 3–4 need to send it and record it.
   */
  private async checkDraftSend(args: {
    profile: DraftSendProfile;
    draftId: string;
    draftMeta: { recipientEmail: string; body: string; subject: string; allRecipients?: string[] };
    autonomy: AutonomyRead;
    options: DraftSendOptions | undefined;
  }): Promise<DraftCheckOutcome> {
    const { draftId, draftMeta, autonomy, options, profile } = args;
    const { recipientEmail, body } = draftMeta;
    // A send from the principal's own mailbox (#2474, design D2). The principal's addresses on it
    // are the sender's own (reply-all keeps them in Cc), not an audience: the blocked-contact
    // checks and the review do not see them.
    const principalMailbox = profile.mailbox === 'principal';
    // Curia sending on its own from the principal's mailbox (#2474 PR 2): sendPrincipalDraft has
    // already applied the D4 limits, so every recipient is genuinely on the thread.
    const autonomousMailbox = principalMailbox && profile.autonomous === true;
    const author = profile.author ?? 'curia';
    const audienceOf = (addrs: readonly string[]): string[] => (principalMailbox
      ? addrs.filter((a) => !this.isPrincipalOnChannel('email', a))
      : [...addrs]);

    // ------------------------------------------------------------------
    // Step 1: Blocked-contact check
    // ------------------------------------------------------------------
    let recipientTierForDraft: ContactTier = 'unknown';
    let recipientTierUnresolvedForDraft = false;
    let recipientContactIdForDraft: string | undefined;
    let recipientVerifiedForDraft = false;
    let recipientNameForDraft: string | undefined;
    try {
      const contact = await this.contactService.resolveByChannelIdentity('email', recipientEmail);
      if (contact !== null) {
        // Uses tier for the blocked check (issue #945); tier='blocked' == old status='blocked'.
        if (contact.tier === 'blocked') {
          this.log.warn(
            { draftId, recipientId: redactId(recipientEmail), contactId: contact.contactId },
            'outbound-gateway: draft send blocked — recipient is blocked',
          );
          return { result: asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' }) };
        }
        recipientTierForDraft = contact.tier;
        recipientContactIdForDraft = contact.contactId; // hoisted for outbound.delivered audit
        recipientVerifiedForDraft = contact.verified === true;
        recipientNameForDraft = contact.displayName;
      }
    } catch (err) {
      // Fail-open on DB errors — log at warn so anomalies are visible, but don't
      // silently block a principal-authorized send due to a transient infrastructure error.
      recipientTierUnresolvedForDraft = true;
      this.log.warn(
        { err, draftId, recipientId: redactId(recipientEmail) },
        'outbound-gateway: contact resolution failed, proceeding without blocked check',
      );
    }

    // The rest of the draft's envelope (#2273). Fail-open, as above.
    const draftOthers = audienceOf(draftMeta.allRecipients ?? [])
      .filter((r) => r.toLowerCase() !== recipientEmail.toLowerCase());
    // Every resolved person recipient's tier, for the band review's ask (#2312).
    const draftTiers: Record<string, ContactTier> = {};
    const draftContactIds: Record<string, string> = {};
    if (recipientContactIdForDraft !== undefined) {
      draftTiers[normalizeCounterparty(recipientEmail)] = recipientTierForDraft;
      if (recipientVerifiedForDraft) draftContactIds[normalizeCounterparty(recipientEmail)] = recipientContactIdForDraft;
    }
    const blockedOther = await this.findBlockedRecipient('email', draftOthers, { failClosed: false, tiers: draftTiers, contactIds: draftContactIds });
    if (blockedOther?.kind === 'blocked') {
      this.log.warn(
        { draftId, recipientId: redactId(blockedOther.identifier), contactId: blockedOther.contactId },
        'outbound-gateway: draft send blocked — a recipient is blocked',
      );
      return { result: asPolicyHold({ success: false, blockedReason: 'Recipient is blocked' }) };
    }

    // After Step 1, same rule as send() (#1818). A draft that leaves the
    // mailbox is an external message; humanApproved skips the gate. The rest
    // of the envelope rides as CC so a principal on To does not skip the gate
    // for everyone else (#2273).
    //
    // ceo-inbox turns call begin() (runtime.ts), so the gate would read the principal's own
    // draft. The principal's words naming people are theirs to send when they ask (#2474, D2);
    // a draft Curia wrote or edited still goes through it (final review S1).
    const principalWordsOnRequest = principalMailbox && author === 'principal' && options?.principalDirected === true;
    const identityBlock = principalWordsOnRequest ? null : await this.blockForUnresolvedIdentity({
      request: {
        channel: 'email',
        to: recipientEmail,
        ...(draftOthers.length > 0 ? { cc: draftOthers } : {}),
        subject: draftMeta.subject,
        body,
      },
      messageBody: body,
      recipientId: recipientEmail,
      options,
      draftId,
    });

    // Build the audience set from the draft's full envelope (To + CC + BCC) so a draft
    // addressed To: principal with a CC'd/BCC'd third party still runs the judge.
    // Falls back to the single primary recipient when allRecipients is not supplied.
    const draftEnvelope = (draftMeta.allRecipients && draftMeta.allRecipients.length > 0)
      ? draftMeta.allRecipients
      : [recipientEmail];

    if (identityBlock) {
      return {
        result: this.withUnmatchedRecipientNote(
          identityBlock,
          await this.findUnmatchedRecipients('email', draftEnvelope),
        ),
      };
    }

    const { recipients: draftRecipients, principalIncluded: draftPrincipalIncluded, principalIsSoleRecipient: draftPrincipalSole, privilegedSoleAudience: draftPrivilegedSole } = this.buildRecipientSet(draftEnvelope);
    // The principal alone or the verified operator alone: the same private audience the direct-send
    // path uses. The autonomy and principal-mailbox checks stay on draftPrincipalSole.
    const draftPrivateAudience = draftPrincipalSole || draftPrivilegedSole;
    // An autonomous principal-mailbox send is reviewed unless it is to the principal alone, so
    // the operator alone does not lift its review (the fail-closed hold below relies on it).
    const draftReviewable = autonomousMailbox ? !draftPrincipalSole : !draftPrivateAudience;
    const draftRequest: EmailSendRequest = {
      channel: 'email',
      to: recipientEmail,
      subject: draftMeta.subject,
      body,
      ...(draftEnvelope.length > 1 ? { cc: draftEnvelope.filter((r) => r !== recipientEmail) } : {}),
    };

    // ------------------------------------------------------------------
    // Step 1.5: PII detection (#2312)
    // ------------------------------------------------------------------
    // A stored draft is sent as written: it cannot be redacted in place. So its personal data
    // is detected here and either authorized by the band review or the draft is not sent.
    // Skipped for a draft the principal approved (they saw it as written) and for the
    // principal alone (the redactor's own bypass). Fail-closed if the redactor throws.
    const detectedItems: BriefDetectedItem[] = [];
    // What the content filter and the audit events see: never the raw values.
    let redactedBody = body;
    let redactedSubject = draftMeta.subject;
    if (this.piiRedactor && options?.principalApproved === true) {
      this.log.info({ draftId }, 'outbound-gateway: PII detection skipped — the principal approved this draft as written');
      // Sent as written, but the content filter and the audit events still get redacted copies.
      redactedBody = this.redactedCopy(body, 'email', recipientEmail);
      if (draftMeta.subject) redactedSubject = this.redactedCopy(draftMeta.subject, 'email', recipientEmail);
    } else if (this.piiRedactor && draftReviewable) {
      const redactor = this.piiRedactor;
      try {
        const ctx = { recipientId: recipientEmail, principalIsSoleRecipient: !draftReviewable };
        // Everything detected is redacted in the copies the filter and the audit events see.
        const bodyFound = redactor.detect(body, 'email', ctx);
        const subjectFound = draftMeta.subject ? redactor.detect(draftMeta.subject, 'email', ctx) : [];
        // What the review rules on. A principal-mailbox draft (#2474, design D2): on a
        // principal-directed send not the principal's own verified identities, and the quoted
        // message below the reply ruled apart as field `quote` (someone else's signature would
        // otherwise hold almost every "Got it"). Its items are dropped only when everyone on the
        // send was on the quoted message (final review S2), as send() exempts a quote. All of
        // them stay redacted in the copies above.
        //
        // An autonomous send (PR 2) excludes only the mailbox's own addresses: the principal's
        // phone or personal email in a reply Curia sends on its own is reviewed like any detail.
        // A quoted item is exempt only when a thread message holds the quote and that item, and
        // had every recipient of this send on it (quoteItemsToReview).
        const ownIdentities = principalMailbox && options?.principalDirected === true
          ? this.principalOwnIdentifiers()
          : autonomousMailbox ? this.principalEmailAddresses() : [];
        const split = principalMailbox ? splitReplyQuote(body) : { own: body, quote: '' };
        const ownLength = split.own.length;
        const bodyItems = dropOwnIdentityItems(bodyFound.filter((i) => i.start < ownLength), ownIdentities);
        const quoteFound = dropOwnIdentityItems(bodyFound.filter((i) => i.start >= ownLength), ownIdentities);
        const quoteItems = autonomousMailbox
          ? quoteItemsToReview(quoteFound, split.quote, profile.threadMessages ?? [], audienceOf(draftEnvelope))
          : quoteFound.length > 0 && !this.quoteReachesOnlyItsParticipants(split.quote, audienceOf(draftEnvelope))
            ? quoteFound
            : [];
        const subjectItems = dropOwnIdentityItems(subjectFound, ownIdentities);
        for (const [items, field] of [[bodyItems, 'body'], [quoteItems, 'quote'], [subjectItems, 'subject']] as const) {
          for (const item of items) {
            detectedItems.push({ id: `P${detectedItems.length + 1}`, label: item.label, text: item.matched, field });
          }
        }
        // audit: false — nothing is redacted on the wire, so no outbound.pii_redacted.
        redactedBody = redactor.apply(body, bodyFound, 'email', ctx, { audit: false }).content;
        if (draftMeta.subject) redactedSubject = redactor.apply(draftMeta.subject, subjectFound, 'email', ctx, { audit: false }).content;
      } catch (err) {
        return { result: await this.blockForRedactorError(err, draftRequest, body, recipientEmail, options) };
      }
    }
    const bandReviewRuns = this.bandReview !== undefined && draftReviewable;
    if (autonomousMailbox && !(this.bandReview !== undefined && !draftPrincipalSole)) {
      // Fail closed: sendPrincipalDraft checks this first; an autonomous send never goes unreviewed.
      const reason = "Held for the principal: the send review isn't running.";
      this.log.warn({ draftId }, 'outbound-gateway: autonomous principal-mailbox send with no band review — left as a draft');
      return { result: { success: false, blockedReason: reason }, held: reason };
    }
    // With no review wired a draft with personal details is refused: a review decides on
    // them, and none can. (A principal-sole draft is caught above: it skips the review.)
    if (detectedItems.length > 0 && !bandReviewRuns) {
      // A send would redact these, and a stored draft cannot be. Labels only, never the values.
      const labels = [...new Set(detectedItems.map((d) => d.label))].join(', ');
      this.log.info({ draftId, labels }, 'outbound-gateway: draft send refused — it contains personal data that cannot be redacted in place');
      const refused: OutboundSendResult = {
        success: false,
        blockedReason: `Not sent: this draft contains ${labels}, which can't be sent to this recipient. Edit the draft to remove them, or ask the principal.`,
      };
      // No review wired means nothing judged them: a failure, not a hold (#2587).
      return { result: refused };
    }

    // ------------------------------------------------------------------
    // Step 2: Content filter
    // ------------------------------------------------------------------
    // Run on the redacted copy of the draft body: the draft is sent as written, but the filter
    // never needs the raw values (#2312). Fail-closed on filter crash.
    let filterPassed = false;
    let filterFindings: Array<{ rule: string; detail: string }> = [];

    try {
      const filterResult = await this.contentFilter.check({
        content: redactedBody,
        ...(redactedSubject ? { subject: redactedSubject } : {}),
        recipientEmail,
        conversationId: '',
        channelId: 'email',
        principalDirected: options?.principalDirected === true,
        // Not options.humanApproved: send-draft sets it on every call, live turns included.
        ...(await this.principalDirectiveOption(options, draftPrincipalSole, options?.approvalReplay === true || options?.principalApproved === true)),
        recipients: draftRecipients,
        principalIncluded: draftPrincipalIncluded,
        principalIsSoleRecipient: draftPrincipalSole,
        privilegedSoleAudience: draftPrivilegedSole,
      });
      filterPassed = filterResult.passed;
      filterFindings = filterResult.findings;
    } catch (err) {
      this.log.warn(
        { err, draftId, recipientId: redactId(recipientEmail) },
        'outbound-gateway: content filter threw — treating as blocked (fail-closed)',
      );
      filterPassed = false;
      filterFindings = [{ rule: FILTER_ERROR_RULE, detail: 'Content filter threw an unexpected error' }];
    }

    if (!filterPassed) {
      const ruleNames = filterFindings.map((f) => f.rule).join('; ');
      this.log.warn(
        { draftId, recipientId: redactId(recipientEmail), rules: ruleNames },
        'outbound-gateway: draft send blocked by content filter',
      );

      const blockId = `block_${randomUUID()}`;
      // Full reason string (with detail) goes into the bus event for forensics/audit,
      // NOT into any user-facing or notification surface.
      const fullReason = filterFindings.map((f) => `${f.rule}: ${f.detail}`).join('; ');
      // Principal-safe reason: surfaces the judge's abstract reason but never a
      // Stage-1 finding's (potentially sensitive) detail. See buildBlockReasonSummary
      // for the per-rule policy. Mirrors the send() block path (#1051/#1158).
      const reasonSummary = buildBlockReasonSummary(filterFindings);
      const unmatched = await this.findUnmatchedRecipients('email', draftEnvelope);

      const blockedEvent = createOutboundBlocked({
        blockId,
        conversationId: options?.conversationId ?? '',
        channelId: 'email',
        content: redactedBody,
        recipientId: recipientEmail,
        reason: fullReason,
        findings: filterFindings,
        parentEventId: options?.parentEventId ?? '',
      });
      try {
        await this.bus.publish('dispatch', blockedEvent);
      } catch (publishErr) {
        this.log.warn(
          { publishErr, blockId },
          'outbound-gateway: failed to publish outbound.blocked event — draft send is still blocked',
        );
      }

      // Queued for the principal's digest, not emailed (#2159; informational since #1158).
      // Not for a principal-mailbox draft (#2474): the principal is on the live turn and the
      // agent tells them why; that path files no digest items.
      if (!principalMailbox) {
        await this.queueBlockReport(
          [
            'Email draft send blocked by the content filter. The agent was told why and may rewrite it and retry.',
            `Reason: ${reasonSummary}`,
            ...unmatchedRecipientNotificationLines(recipientEmail, unmatched),
            `Draft ${draftId}; block ${blockId}; audit event ${blockedEvent.id}.`,
          ].join('\n'),
          options?.conversationId,
          blockedEvent.id,
        );
      }
      // Surface the principal-safe reason summary and rule name(s) to the caller so
      // the agent's tool loop can address the root cause and retry (#1158). reasonSummary
      // obeys buildBlockReasonSummary's per-rule contract — only an LLM-judge finding's
      // abstract detail is included, never a Stage-1 rule's matched fragment; blockedRules
      // carries rule names only. Mirrors the send() block path (#1051).
      return {
        result: this.withUnmatchedRecipientNote(
          contentFilterBlock(reasonSummary, filterFindings),
          unmatched,
        ),
      };
    }

    // ------------------------------------------------------------------
    // Step 2.5: Band review (#2159) — as in send().
    // ------------------------------------------------------------------
    // Keyed on principalDirected, not humanApproved: send-draft sets humanApproved on every
    // call (its task-origin check is its gate), so it does not mean the principal read this
    // draft. A live principal turn or an explicit approval did; a woken task did not.
    //
    // A principal-directed draft is still reviewed when it holds personal data (#2312): the
    // review rules on each item, as it does for send(). Any outcome but send holds it.
    let bandReport: BandReviewReport | undefined;
    let bandSignals: BandReviewSignals | undefined;
    //
    // A principal-mailbox draft (#2474, design D2) is reviewed when Curia wrote or edited it (or
    // who wrote it is unknown), or when personal data remains: the principal's own words are not
    // fact-checked.
    const reviewThis = principalMailbox
      ? author !== 'principal' || detectedItems.length > 0
      : options?.principalDirected !== true || detectedItems.length > 0;
    if (bandReviewRuns && options?.principalApproved !== true && reviewThis) {
      const reviewed = principalMailbox ? draftRecipients.filter((r) => !r.isPrincipal) : draftRecipients;
      const outcome = await this.runBandReview({
        request: draftRequest,
        autonomy,
        content: body,
        auditContent: redactedBody,
        recipients: reviewed.map((r) => r.email),
        principalRecipients: reviewed.filter((r) => r.isPrincipal).map((r) => r.email),
        detectedItems,
        recipientTier: recipientTierForDraft,
        recipientTiers: draftTiers,
        ...(Object.keys(draftContactIds).length > 0 ? { recipientContactIds: draftContactIds } : {}),
        ...(recipientNameForDraft ? { requester: { id: recipientEmail, name: recipientNameForDraft } } : {}),
        subject: draftMeta.subject,
        options,
        // A principal-mailbox draft goes back to its drafter once on a bounce (#2474, D2), and a
        // hold leaves it a draft (D5). send-draft's saved drafts cannot be rewritten in place.
        ...(principalMailbox
          ? {
            editable: true, senderProfile: 'principal-mailbox' as const, draftAuthor: author, leaveDraftOnHold: true,
            // Autonomous only (PR 2): the level's ceiling, the message the reply answers, and the
            // thread the off-thread question judges the reply against.
            ...(profile.stakesCeiling ? { stakesCeiling: profile.stakesCeiling } : {}),
            ...(profile.origin ? { origin: profile.origin } : {}),
            ...(profile.threadText ? { threadMessages: profile.threadText } : {}),
            ...(profile.copied ? { copied: profile.copied } : {}),
          }
          : { editable: false }),
      });
      // With the draft left on a hold, a result with no `held` is a bounce: the drafter may rewrite.
      if (outcome.result) return { result: outcome.result, ...(outcome.held !== undefined ? { held: outcome.held } : { bounced: true as const }) };
      bandReport = outcome.report;
      bandSignals = outcome.signals;
    }

    return {
      proceed: {
        // A draft's recipient is always an email address, so always a person.
        recipient: { person: true, contactId: recipientContactIdForDraft, lookupFailed: recipientTierUnresolvedForDraft },
        band: { report: bandReport, signals: bandSignals },
        detectedItems,
        redactedBody,
        redactedSubject,
        envelope: draftEnvelope,
        principalIsSoleRecipient: draftPrincipalSole,
      },
    };
  }

  /**
   * Whether everyone a principal-mailbox draft reaches, besides the principal, was on the message
   * its quote shows (#2474 final review S2), by the quote's own header. A header that names
   * nobody, or no audience, is never true: the quote's details are then reviewed (fail closed).
   */
  private quoteReachesOnlyItsParticipants(quote: string, audience: readonly string[]): boolean {
    const participants = quoteHeaderParticipants(quote);
    if (participants === null || audience.length === 0) return false;
    const onQuote = new Set(participants.map(normalizeCounterparty));
    return audience.every((r) => onQuote.has(normalizeCounterparty(r)));
  }

  /**
   * Whether the stored draft differs from what sendEmailDraft checked (#2312): body, subject or
   * envelope. A draft that is gone, or a lookup that fails, counts as changed (fail closed).
   */
  private async draftChangedSinceFetch(
    nylasClient: NylasClient,
    draftId: string,
    draftMeta: { recipientEmail: string; body: string; subject: string; allRecipients?: string[] },
  ): Promise<boolean> {
    return (await this.draftStateSinceFetch(nylasClient, draftId, draftMeta)) !== 'same';
  }

  /**
   * The stored draft against what was checked, told apart for the principal-mailbox path (#2474):
   * `gone` (deleted, sent or re-issued), `failed` (the re-read threw) or `changed`. Every state but
   * `same` stops the send (fail closed).
   */
  private async draftStateSinceFetch(
    nylasClient: NylasClient,
    draftId: string,
    draftMeta: { recipientEmail: string; body: string; subject: string; allRecipients?: string[] },
  ): Promise<'same' | 'changed' | 'gone' | 'failed'> {
    let current: NylasMessage | null;
    try {
      current = await nylasClient.getDraft(draftId);
    } catch (err) {
      this.log.warn({ err, draftId }, 'outbound-gateway: draft re-read before send failed — not sending it (fail-closed)');
      return 'failed';
    }
    const envelope = (addrs: readonly string[]) => [...new Set(addrs.map((a) => a.toLowerCase()))].sort().join(',');
    const checked = draftMeta.allRecipients && draftMeta.allRecipients.length > 0 ? draftMeta.allRecipients : [draftMeta.recipientEmail];
    const changed = current === null
      || current.body !== draftMeta.body
      || current.subject !== draftMeta.subject
      || envelope([...current.to, ...(current.cc ?? []), ...(current.bcc ?? [])].map((r) => r.email)) !== envelope(checked);
    if (changed) this.log.warn({ draftId, gone: current === null }, 'outbound-gateway: draft changed between its checks and the send — not sending it');
    return current === null ? 'gone' : changed ? 'changed' : 'same';
  }

  /**
   * Retrieve the E.164 phone numbers of all current (non-pending) members of a
   * Signal group. Curia's own phone number is excluded so callers can pass the
   * result directly to trust-check logic without filtering.
   *
   * Throws if:
   *   - Signal client is not configured
   *   - The group is not found in the account's group list
   *   - The signal-cli RPC call fails
   */
  async getSignalGroupMembers(groupId: string): Promise<string[]> {
    if (!this.signalClient) {
      throw new Error('outbound-gateway: Signal client not configured');
    }

    const groups = await this.signalClient.listGroups();
    const group = groups.find((g) => g.id === groupId);

    if (!group) {
      // Log only the presence of a group ID — not the ID value itself (may be sensitive).
      this.log.warn({ hasGroupId: !!groupId }, 'outbound-gateway: getSignalGroupMembers — group not found');
      throw new Error('outbound-gateway: group not found');
    }

    // Exclude Curia's own number — it would otherwise resolve to Curia's own contact
    // record and could skew trust checks (Curia trusts itself, but it shouldn't count
    // as a "verified member" of the group for trust-check purposes).
    return group.members
      .map((m) => m.number)
      .filter((phone): phone is string => !!phone && phone !== this.signalPhoneNumber);
  }

  /**
   * Archive an email message by removing it from the INBOX folder.
   *
   * Routes to the NylasClient for the given accountId (primary account when absent).
   * Does NOT run the content filter or blocked-contact check — archiving is a
   * read-move operation, not an outbound communication.
   *
   * @param messageId  Nylas message ID to archive
   * @param accountId  Named account (e.g. "joseph"). Defaults to the primary account.
   * @param budget     The tool call's time budget; requests stop when it runs out.
   */
  async archiveEmailMessage(
    messageId: string,
    accountId?: string,
    budget?: CallBudget,
  ): Promise<{ success: boolean; error?: string; errorType?: ErrorType }> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      return {
        success: false,
        error: this.missingEmailClientMessage(accountId),
      };
    }

    try {
      await client.archiveMessage(messageId, budget);
      this.log.info({ messageId, accountId }, 'outbound-gateway: message archived');
      return { success: true };
    } catch (err) {
      this.log.error({ err, messageId, accountId }, 'outbound-gateway: archiveEmailMessage failed');
      return { success: false, ...nylasMessageFailure(err, messageId, 'Archive failed') };
    }
  }

  /**
   * List all folders/labels in an email account.
   * For Gmail, returns both system folders (INBOX, SENT, etc.) and user-created labels.
   */
  async listEmailFolders(
    accountId?: string,
  ): Promise<NylasFolder[]> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      // Same split as listEmailMessages: name the configured mailboxes so the
      // model can fix a misspelled account.
      if (accountId && this.nylasClients.size > 0) {
        throw new UnknownEmailAccountError(accountId, this.listAccountIds());
      }
      throw new Error(`outbound-gateway: listEmailFolders called but no nylasClient is configured`);
    }
    return client.listFolders();
  }

  /**
   * Create a new folder/label in an email account. For Gmail, creates a user label.
   */
  async createEmailFolder(
    name: string,
    accountId?: string,
  ): Promise<NylasFolder> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      // Same split as listEmailMessages: name the configured mailboxes so the
      // model can fix a misspelled account.
      if (accountId && this.nylasClients.size > 0) {
        throw new UnknownEmailAccountError(accountId, this.listAccountIds());
      }
      // Nothing was sent to a provider, so this is not an unknown-outcome write failure.
      throw new UnknownEmailAccountError(accountId, []);
    }
    return client.createFolder(name);
  }

  /**
   * Mark an email message as read.
   */
  async markEmailAsRead(
    messageId: string,
    accountId?: string,
    budget?: CallBudget,
  ): Promise<{ success: boolean; error?: string; errorType?: ErrorType }> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      return {
        success: false,
        error: this.missingEmailClientMessage(accountId),
      };
    }

    try {
      await client.markAsRead(messageId, budget);
      this.log.info({ messageId, accountId }, 'outbound-gateway: message marked as read');
      return { success: true };
    } catch (err) {
      this.log.error({ err, messageId, accountId }, 'outbound-gateway: markEmailAsRead failed');
      return { success: false, ...nylasMessageFailure(err, messageId, 'Mark as read failed') };
    }
  }

  /**
   * Apply one or more labels to an email message. Resolves label names to Gmail
   * folder IDs, creating any labels that don't yet exist. Preserves existing
   * folders on the message (merge, not replace).
   *
   * @returns Applied and created label names, or an error.
   */
  async labelEmailMessage(
    messageId: string,
    labels: string[],
    accountId?: string,
    budget?: CallBudget,
  ): Promise<{
    success: boolean;
    applied: string[];
    created: string[];
    folders: string[];
    error?: string;
    errorType?: ErrorType;
  }> {
    const client = this.getNylasClient(accountId);
    if (!client) {
      return {
        success: false,
        applied: [],
        created: [],
        folders: [],
        error: this.missingEmailClientMessage(accountId),
      };
    }

    // Declared outside try so partial progress is reported on failure.
    // If label creation succeeds (commits server-side) but a later step fails,
    // the caller still sees which labels were created as a side effect.
    const created: string[] = [];
    const resolvedIds: string[] = [];

    try {
      // Step 1: List existing folders to build a name → ID lookup (cached per grant)
      const existingFolders = await client.listFolders(budget);
      const foldersByName = new Map<string, NylasFolder>(
        existingFolders.map((f) => [f.name.toUpperCase(), f]),
      );

      // Step 2: Resolve each label to a folder ID, creating if needed
      for (const label of labels) {
        const key = label.toUpperCase();
        let folder = foldersByName.get(key);

        if (!folder) {
          this.log.info({ label, accountId }, 'outbound-gateway: creating new label');
          folder = await client.createFolder(label, budget);
          foldersByName.set(key, folder);
          created.push(label);
        }

        resolvedIds.push(folder.id);
      }

      // Step 3: Read current message folders
      const msg = await client.getMessage(messageId, { budget });
      const currentFolders = new Set(msg.folders);

      // Step 4: Merge — add new folder IDs without removing existing ones
      for (const id of resolvedIds) {
        currentFolders.add(id);
      }

      const mergedFolders = [...currentFolders];

      // Step 5: Write back the merged folder set
      const result = await client.updateMessageFolders(messageId, mergedFolders, budget);
      const finalFolders = result.folders.length > 0 ? result.folders : mergedFolders;

      this.log.info(
        { messageId, applied: labels, created, accountId },
        'outbound-gateway: labels applied',
      );

      return { success: true, applied: labels, created, folders: finalFolders };
    } catch (err) {
      this.log.error({ err, messageId, labels, accountId, created }, 'outbound-gateway: labelEmailMessage failed');
      return { success: false, applied: [], created, folders: [], ...nylasMessageFailure(err, messageId, 'Label operation failed') };
    }
  }

  /**
   * Delete a Nylas draft created for a held send.
   * A named account is deleted directly; a 404 there means the draft is already gone.
   * With no account, the draft is found across every mailbox and deleted from the
   * one that holds it. Unknown accounts fail rather than deleting somewhere else.
   */
  async deleteMailboxDraft(accountId: string | undefined, draftId: string): Promise<void> {
    await deleteHeldDraft(draftId, accountId, {
      listAccountIds: () => this.listAccountIds(),
      getDraft: (account, id) => this.getEmailDraft(id, account),
      deleteDraft: async (account, id) => {
        const client = this.getNylasClient(account);
        if (!client) {
          const available = [...this.nylasClients.keys()];
          throw new Error(
            `No mailbox for account '${account}' (available: ${available.join(', ') || 'none'})`,
          );
        }
        await client.deleteDraft(id);
      },
    });
  }

  /**
   * Read a held send-draft so the principal can see recipients and body before approving.
   * Null when every searched mailbox has no such draft.
   */
  async readHeldDraft(
    accountId: string | undefined,
    draftId: string,
  ): Promise<{ account: string; to: string; cc: string; subject: string; body: string } | null> {
    const found = await findHeldDraft(draftId, accountId, {
      listAccountIds: () => this.listAccountIds(),
      getDraft: (account, id) => this.getEmailDraft(id, account),
    });
    if (!found) return null;
    return {
      account: found.account,
      to: formatDraftAddresses(found.draft.to),
      cc: formatDraftAddresses(found.draft.cc),
      subject: found.draft.subject,
      body: found.draft.body,
    };
  }

  /**
   * Link a draft (or other fallback result) to a gated action_log row.
   * Called by channel adapters after they create their fallback artifact.
   * No-op when actionLogRepo is not wired or actionRef doesn't match a pending row.
   *
   * taskEventId adds a secondary task_id scope as a defensive measure. short_ref is
   * globally unique (migration 033), so collisions across tasks cannot occur under
   * normal operation — the scope guards against any data inconsistency.
   * When absent, the match is by short_ref + outcome alone (backwards compatibility).
   */
  async linkGatedAction(
    actionRef: string,
    taskEventId: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.actionLogRepo) return;
    try {
      const updated = await this.actionLogRepo.linkPayload(actionRef, taskEventId, payload);
      if (!updated) {
        this.log.warn(
          { actionRef, taskEventId },
          'outbound-gateway: linkGatedAction found no pending row for actionRef — may have expired or been cleaned up',
        );
      }
    } catch (err) {
      this.log.error(
        { err, actionRef, taskEventId },
        'outbound-gateway: linkGatedAction DB call failed — action_log row will not have draft_id linked',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Error text for a mailbox method that found no client. A misspelled account
   * gets UnknownEmailAccountError's text, which lists the configured ones.
   */
  private missingEmailClientMessage(accountId?: string): string {
    if (accountId && this.nylasClients.size > 0) {
      return new UnknownEmailAccountError(accountId, this.listAccountIds()).message;
    }
    return `No email client configured for account: ${accountId ?? 'primary'}`;
  }

  /**
   * Return the NylasClient for the given accountId, or the primary client if
   * accountId is absent. Returns undefined when no clients are configured.
   */
  private getNylasClient(accountId?: string): NylasClient | undefined {
    if (this.nylasClients.size === 0) return undefined;
    if (accountId) {
      const client = this.nylasClients.get(accountId);
      if (!client) {
        // Do NOT fall back to the primary account — sending from the wrong account
        // (wrong From address, wrong mailbox) is a correctness failure, not a graceful
        // degradation. The caller will receive undefined and return { success: false }.
        this.log.error(
          { accountId, availableAccounts: [...this.nylasClients.keys()] },
          'outbound-gateway: no NylasClient found for accountId — operation cannot proceed',
        );
        return undefined;
      }
      return client;
    }
    return this.primaryNylasClient;
  }

  /**
   * Create a Nylas draft without sending.
   * Called from createEmailDraft() after the blocked-contact check passes.
   */
  private async dispatchEmailDraft(request: EmailSendRequest): Promise<OutboundDraftResult> {
    const nylasClient = this.getNylasClient(request.accountId);
    if (!nylasClient) {
      const available = [...this.nylasClients.keys()];
      const reason = request.accountId
        ? `unknown account '${request.accountId}'; available: [${available.join(', ')}]`
        : 'Email client not configured';
      return { success: false, blockedReason: reason };
    }

    // htmlQuote is appended after conversion so it is not re-escaped by markdownToHtml.
    const htmlBody = markdownToHtml(request.body, { wrap: true })
      + emailSignatureHtml(request.signature)
      + (request.htmlQuote ?? '');

    let attachments: AttachmentContent[] | undefined;
    if (request.attachments && request.attachments.length > 0) {
      try {
        attachments = await readAttachmentFiles(request.attachments, MAX_ATTACHMENT_BYTES);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, blockedReason: `Attachment error: ${message}` };
      }
    }

    try {
      const sendOptions: SendEmailOptions = {
        to: emailToAddresses(request).map((email) => ({ email })),
        cc: request.cc?.map((email) => ({ email })),
        subject: request.subject ?? '',
        body: htmlBody,
        replyToMessageId: request.replyToMessageId,
        attachments,
      };

      const draft = await nylasClient.createDraft(sendOptions);

      this.log.info(
        { draftId: draft.id, channel: 'email', to: request.to, accountId: request.accountId },
        'outbound-gateway: draft created successfully',
      );

      return { success: true, draftId: draft.id, draft: { subject: draft.subject, body: draft.body } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(
        { err, channel: 'email', to: request.to, accountId: request.accountId },
        'outbound-gateway: Nylas createDraft failed',
      );
      return { success: false, blockedReason: `Draft creation failed: ${message}` };
    }
  }

  /**
   * Dispatch a send request to Nylas for email delivery.
   * Maps our flat request shape into the SendEmailOptions the NylasClient expects.
   */
  private async dispatchEmail(request: EmailSendRequest): Promise<OutboundSendResult> {
    const nylasClient = this.getNylasClient(request.accountId);
    if (!nylasClient) {
      const available = [...this.nylasClients.keys()];
      const reason = request.accountId
        ? `unknown account '${request.accountId}'; available: [${available.join(', ')}]`
        : 'Email client not configured';
      return { success: false, blockedReason: reason };
    }

    // markdownToHtml is a pure function (no I/O, no realistic throw path).
    // Called outside the Nylas try-catch so that any future regression in the
    // converter is not silently misattributed as "Nylas send failed" in logs.
    // htmlQuote is appended after conversion so it is not re-escaped by markdownToHtml.
    const htmlBody = markdownToHtml(request.body, { wrap: true })
      + emailSignatureHtml(request.signature)
      + (request.htmlQuote ?? '');

    let attachments: AttachmentContent[] | undefined;
    if (request.attachments && request.attachments.length > 0) {
      try {
        attachments = await readAttachmentFiles(request.attachments, MAX_ATTACHMENT_BYTES);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, blockedReason: `Attachment error: ${message}` };
      }
    }

    try {
      const sendOptions: SendEmailOptions = {
        to: emailToAddresses(request).map((email) => ({ email })),
        cc: request.cc?.map((email) => ({ email })),
        subject: request.subject ?? '',
        body: htmlBody,
        replyToMessageId: request.replyToMessageId,
        attachments,
      };

      const sent = await nylasClient.sendMessage(sendOptions);

      this.log.info(
        { messageId: sent.id, channel: 'email', to: request.to, accountId: request.accountId },
        'outbound-gateway: message sent successfully',
      );

      return { success: true, messageId: sent.id, ...(sent.threadId ? { threadId: sent.threadId } : {}) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(
        { err, channel: 'email', to: request.to },
        'outbound-gateway: Nylas send failed',
      );
      // Transient network / 408 / 429 / 5xx → queueable; classify on structured
      // status/code first, then message text. Auth/grant/validation stay permanent.
      const authPermanent = /401|403|invalid.?grant|unauthorized|forbidden|invalid.?token/i.test(message);
      const queueable = !authPermanent
        && (hasTransientErrorSignal(err)
          || /fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network|HTTP 5\d\d|temporarily|socket|ECONNRESET/i.test(message));
      return { success: false, blockedReason: `Send failed: ${message}`, queueable };
    }
  }

  /**
   * Dispatch a send request to signal-cli for Signal delivery.
   * Calls the signal-cli JSON-RPC `send` method via the RPC client.
   */
  private async dispatchSignal(request: SignalOutboundRequest): Promise<OutboundSendResult> {
    if (!this.signalClient) {
      return { success: false, blockedReason: 'Signal client not configured' };
    }

    if (!this.signalPhoneNumber) {
      // Wiring bug in index.ts — signalClient without signalPhoneNumber should never happen.
      this.log.error(
        { channel: 'signal' },
        'outbound-gateway: signalClient is set but signalPhoneNumber is missing — check index.ts wiring',
      );
      return { success: false, blockedReason: 'Signal phone number not configured' };
    }

    if (!request.recipient && !request.groupId) {
      this.log.warn({ channel: 'signal' }, 'outbound-gateway: Signal send has neither recipient nor groupId');
      return { success: false, blockedReason: 'Signal send requires either recipient or groupId' };
    }

    if (request.recipient && request.groupId) {
      // Both set is a caller bug — signal-cli would send to both or error unpredictably.
      // Fail fast with a clear error rather than silently mis-routing.
      // Don't log the actual values — phone numbers and group IDs are PII.
      this.log.warn(
        { channel: 'signal' },
        'outbound-gateway: Signal send has both recipient and groupId set — exactly one required',
      );
      return { success: false, blockedReason: 'Signal send must specify exactly one of recipient or groupId, not both' };
    }

    if (typeof this.signalClient.isConnected === 'function' && !this.signalClient.isConnected()) {
      return {
        success: false,
        blockedReason: 'Signal RPC client not connected',
        queueable: true,
      };
    }

    try {
      const messageId = await this.signalClient.send({
        account: this.signalPhoneNumber,
        // signal-cli takes recipient as an array; single-element for 1:1 sends
        recipient: request.recipient ? [request.recipient] : undefined,
        groupId: request.groupId,
        message: request.message,
      });

      // Log destination type (1:1 vs group) but not the actual number/ID — PII.
      this.log.info(
        { channel: 'signal', destinationType: request.groupId ? 'group' : '1:1' },
        'outbound-gateway: Signal message sent successfully',
      );

      return { success: true, messageId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Log destination type only — phone numbers and group IDs are PII.
      this.log.error(
        { err, channel: 'signal', destinationType: request.groupId ? 'group' : '1:1' },
        'outbound-gateway: signal-cli send failed',
      );
      const queueable = hasTransientErrorSignal(err) || /not connected|ECONNREFUSED|EPIPE|socket/i.test(message);
      return { success: false, blockedReason: `Send failed: ${message}`, queueable };
    }
  }

  /**
   * Dispatch a send request to Slack via chat.postMessage.
   * Converts agent markdown → Slack mrkdwn before posting.
   */
  private async dispatchSlack(request: SlackOutboundRequest): Promise<OutboundSendResult> {
    if (!this.slackClient) {
      return { success: false, blockedReason: 'Slack client not configured' };
    }

    if (!request.slackChannelId.trim()) {
      this.log.warn({ channel: 'slack' }, 'outbound-gateway: Slack send missing slackChannelId');
      return { success: false, blockedReason: 'Slack send requires slackChannelId' };
    }

    if (typeof this.slackClient.isConnected === 'function' && !this.slackClient.isConnected()) {
      return {
        success: false,
        blockedReason: 'Slack Socket Mode not connected',
        queueable: true,
      };
    }

    const mrkdwn = markdownToMrkdwn(request.message);
    const result = await this.slackClient.postMessage({
      channel: request.slackChannelId,
      text: mrkdwn,
      threadTs: request.threadTs,
    });

    if (!result.ok) {
      this.log.error(
        { channel: 'slack', error: result.error },
        'outbound-gateway: Slack chat.postMessage failed',
      );
      const err = result.error ?? 'unknown_error';
      // `err` is Slack's structured error code — recognize its retryable codes
      // (rate limits, 5xx-class) alongside the network strings (#1380 review).
      const queueable = /fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket|network|temporarily|rate.?limited|too_many_requests|service_unavailable|internal_error|request_timeout/i.test(err);
      return { success: false, blockedReason: `Send failed: ${err}`, queueable };
    }

    this.log.info(
      { channel: 'slack', hasThread: !!request.threadTs },
      'outbound-gateway: Slack message sent successfully',
    );
    return { success: true, messageId: result.ts };
  }

  /**
   * Dispatch a send request to Telnyx Messaging for SMS delivery.
   * Carrier STOP surfaces as Telnyx error 40300 — mapped to a clear blockedReason
   * so the agent can record a KG fact instead of retrying (no app-level ledger).
   */
  private async dispatchSms(request: SmsOutboundRequest): Promise<OutboundSendResult> {
    if (!this.smsClient) {
      return { success: false, blockedReason: 'SMS client not configured' };
    }

    if (!request.recipient.trim()) {
      this.log.warn({ channel: 'sms' }, 'outbound-gateway: SMS send missing recipient');
      return { success: false, blockedReason: 'SMS send requires recipient' };
    }

    try {
      const { messageId } = await this.smsClient.sendSms({
        to: request.recipient,
        text: request.message,
      });
      this.log.info({ channel: 'sms', destinationType: '1:1' }, 'outbound-gateway: SMS sent successfully');
      return { success: true, messageId };
    } catch (err) {
      if (err instanceof TelnyxSendError && err.code === TELNYX_ERROR_OPTED_OUT) {
        // No phoneSuffix — this file's convention (see dispatchSignal) keeps
        // recipient number fragments out of the log stream.
        this.log.info(
          { channel: 'sms' },
          'outbound-gateway: SMS send blocked — recipient opted out at carrier (STOP)',
        );
        return { success: false, blockedReason: 'recipient opted out at carrier (STOP)' };
      }
      const message = err instanceof Error ? err.message : String(err);
      this.log.error({ err, channel: 'sms' }, 'outbound-gateway: Telnyx SMS send failed');
      // Opt-out and validation stay non-queueable; network / 408 / 429 / 5xx-class
      // failures retry — structured status/code first, then message text.
      const queueable = !(err instanceof TelnyxSendError && err.code === TELNYX_ERROR_OPTED_OUT)
        && (hasTransientErrorSignal(err)
          || /fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network|HTTP 5\d\d|non-JSON|temporarily/i.test(message));
      return { success: false, blockedReason: `Send failed: ${message}`, queueable };
    }
  }
}

function formatDraftAddresses(people: Array<{ name?: string; email: string }> | undefined): string {
  if (!people || people.length === 0) return '';
  return people
    .map((person) => (person.name ? `${person.name} (${person.email})` : person.email))
    .join(', ');
}
