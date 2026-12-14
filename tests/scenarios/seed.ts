// tests/scenarios/seed.ts — real rows for one run, and the scoped views that keep a
// case from seeing anything else in a shared database.
//
// The suite runs against the dev database (#1956), which holds a real instance's
// outbound-context entries and bullpen threads. Seeded state is written through the
// real services, so the Dispatcher's block formatting and the runtime's bullpen
// injection are production's; but every read path an agent sees is narrowed to the
// rows this run created, and every row is deleted when the run ends. With real
// delegation (#2027) that includes what the specialists write: their conversations,
// the dispatch claims in pending_delegations, and changes to the run's entries.
import { randomUUID } from 'node:crypto';
import { SCENARIO_PRINCIPAL } from './principal-fixture.js';
import type { PrincipalBacklogCounts } from '../../src/agents/prompts/backlog-line.js';
import type { PinnedContextReader } from '../../src/agents/pinned-context.js';
import { formatOnboardingTurnBlock, type OnboardingTurnContextSource } from '../../src/onboarding/turn-context.js';
import { encodeResumeToken } from '../../src/agents/resume-token.js';
import { markdownToHtml } from '../../src/format/markdown-to-html.js';
import { buildReplyQuote } from '../../src/skills/_shared/reply-quote.js';
import {
  OutboundContextService,
  isEntryAddressedTo,
  type OutboundContextEntry,
  type OutboundContextRow,
  type RecordedReply,
  type SubjectClearResult,
} from '../../src/dispatch/outbound-context.js';
import { createPrincipalBacklogSource, readAwaitingAnswers, type PrincipalBacklogSource } from '../../src/dispatch/principal-backlog.js';
import type { BullpenService } from '../../src/memory/bullpen.js';
import type { TestModeStack } from '../../src/startup/test-mode-stack.js';
import { registrableDomain } from '../../src/verification/domain.js';
import type { VerificationRuntime } from '../../src/verification/index.js';
import type { Verification } from '../../src/verification/types.js';
import { CONVERSATION_TABLES, cleanupConversation, sweepConversations, type TurnOutcome } from '../shared/turn-capture.js';
import { resolvePlaceholders } from './loader.js';
import { SCENARIO_DELEGATE_PREFIX } from './stub-layer.js';
import type { DbPool } from '../../src/db/connection.js';
import type { ActionLogRepo } from '../../src/autonomy/action-log-repo.js';
import type { ApprovalChannel } from '../../src/autonomy/approval-delivery.js';
import { NO_REF_RETRY_GUIDANCE, type ActionLogRow, type ResolveResult } from '../../src/autonomy/action-log-types.js';
import type { ApprovalDisplay } from '../../src/autonomy/approval-delivery.js';
import type { NylasMessage } from '../../src/channels/email/nylas-client.js';
import type { TaskOriginator } from '../../src/contacts/types.js';
import { buildInitialTaskProgress } from '../../src/db/task-repo.js';
import { FailOpenLimiter } from '../../src/autonomy/band-policy.js';
import type { TaskOutreachRepo, TaskOutreachRow } from '../../src/dispatch/task-outreach.js';
import type { RecordedReview, RecordedSend } from '../../src/startup/test-mode-sends.js';
import type { PrincipalSendEntry } from '../../src/skills/principal-send/send-ledger.js';
import type { SendLevel } from '../../src/skills/principal-send/send-level.js';
import type { DraftParticipant, MailboxDraft } from '../shared/tool-state.js';
import type {
  GatewayOutcome, ScenarioCase, SeedContact, SeedMailParty, SeedOnboarding, SeedOutreach, SeedPinned, SeedTask, SeedThreadMessage,
} from './types.js';

/**
 * Stamped into `notes` on every seeded contact — contacts have no source column, and
 * this is what lets a later run tell its own leftover from a real contact. Leftover
 * removal refuses any contact without it.
 */
export const SCENARIO_CONTACT_NOTE = 'Scenario-suite fixture (#1956) — safe to delete.';

/** `kg_nodes.source` of every node the suite mints. Only nodes with it are ever deleted. */
export const SCENARIO_KG_SOURCE = 'scenario-test';

/** Prefix of `bullpen_threads.source_message_id` on every seeded thread (not shown to agents). */
const SCENARIO_THREAD_MARKER = 'scenario:';

/** conversation_id prefix of seeded outbound-context entries. */
const SCENARIO_ENTRY_ORIGIN = 'scenario-origin-';

/** Channels the ContactResolver maps to the principal without an identity lookup. */
const PRINCIPAL_LOCAL_CHANNELS = new Set(['cli', 'smoke-test', 'web']);

/**
 * The ids one run seeded. Each run has its own (#1980: runs of different cases overlap),
 * and the scoped views find the calling run's through the case context
 * (tests/shared/case-scope.ts), so one view built at boot serves every run.
 */
export class SeedScope {
  /** Entries the run seeded, plus any an agent registered during it. */
  readonly entryIds = new Set<string>();
  readonly threadIds = new Set<string>();
  /** Conversations real specialists ran in for this run (#2027); cleaned with the run's own. */
  readonly specialistConversations = new Set<string>();
  /** The run's later principal turns (`inbound.then`, #2312); cleaned with the run's own. */
  readonly followOnConversations = new Set<string>();
  /** Sign-in verifications the run seeded (#2017), plus any opened during it. */
  readonly verificationIds = new Set<string>();
  /** Browser session ids the run's verification block reads as alive (#2017). */
  readonly aliveSessions = new Set<string>();
  /** Addresses the principal has sent mail to (seed.contacts principal_wrote, #2227), lowercased. */
  readonly principalWroteTo = new Set<string>();
  /** What the run says is waiting on the principal (`seed.backlog`); none when unset. */
  backlog: PrincipalBacklogCounts | undefined;
  /** The run's pinned-context documents and settings (`seed.pinned`, #2339); none when unset. */
  pinned: SeedPinned | undefined;
  /** The onboarding under way on the run's principal turns (`seed.onboarding`, #2360); none when unset. */
  onboarding: SeedOnboarding | undefined;
  /** How many deliveries the run had when its `inbound.then` turn began (#2333); unset without one. */
  thenStartsAt: number | undefined;
  /**
   * The run's own conversation (harness.ts sets it when the run begins). With
   * specialistConversations, the conversations whose approvals, outreach and decisions are
   * the run's (#2312).
   */
  rootConversation: string | undefined;
  /** The run's case sets through_gateway (#2312): its relays, notifications and wakes are the run's. */
  throughGateway = false;
  /** The case's approval_channels: the channels this run's approvals may go out on. Undefined: every one. */
  approvalChannels: readonly ApprovalChannel[] | undefined;
  /** Email threads the fake mailbox lists for a relayed reply, by thread id, most recent first (#2312). */
  readonly threadMessages = new Map<string, NylasMessage[]>();
  /** Approval-wake turns a held relay started in this run, captured (#2312). */
  readonly wakeTurns: Array<Promise<TurnOutcome>> = [];
  /** What the recording transports took for this run, in order (#2312). */
  readonly deliveries: RecordedSend[] = [];
  /** Each band review of the run's sends: labels and outcome only (#2312). */
  readonly reviews: RecordedReview[] = [];
  /** outbound.delivered and outbound.blocked events in this run: a rewrite turn's relay has ended (#2192). */
  relayOutcomes = 0;
  /** What each approval raised this run shows the principal, by short ref (#2312). */
  readonly approvalDisplays = new Map<string, ApprovalDisplay>();
  /** The run's inbound email as the fake mailbox serves it, by Nylas message id (#2312). */
  readonly inboundMessages = new Map<string, NylasMessage>();
  /** Tasks the run seeded (#2312). */
  readonly taskIds = new Set<string>();
  /** Outreach rows the run seeded, with their domains and addresses as seeded (#2312). */
  readonly seededOutreach = new Map<string, { domains: string[]; addresses: string[] }>();
  /**
   * The band review's fail-open cap for this run (#2312): another run's judge failures never
   * hold this run's sends. Tripped means the run's sends held for want of a reviewer.
   */
  failOpen = new FailOpenLimiter();
  /** The fake mailbox's drafts for this run (#2312). */
  readonly drafts = new Map<string, NylasMessage>();
  /**
   * The principal's own mailbox for this run (#2474): its drafts, by id, which the real
   * ceo-inbox-send-draft sends from in a through-gateway run. `seed.principal_mailbox` plus
   * every stubbed ceo-inbox draft write (mirrorPrincipalDraft). Kept apart from `drafts`, the
   * Curia accounts' mailbox, as production keeps the two grants apart.
   */
  readonly principalDrafts = new Map<string, NylasMessage>();
  /** Which of principalDrafts Curia wrote (#2474), in any task: what the gateway's review provenance reads. */
  readonly curiaDraftIds = new Set<string>();
  /**
   * Which of principalDrafts Curia created in the run's own task (#2474 PR 2): `same_task` seeds
   * and the run's stubbed composes and replies. The only drafts an autonomous send may send.
   */
  readonly curiaTaskDraftIds = new Set<string>();
  /**
   * The message each stubbed reply in the run's own task answered (#2474 final fixes A5), as the
   * draft-reply result's audit row records it. A same_task seed has none, so an autonomous send
   * of it refuses as not_latest_message.
   */
  readonly curiaTaskReplyTo = new Map<string, string>();
  /** Which of principalDrafts Curia edited (#2474 final review S1): reviewed as curia-edited. */
  readonly curiaEditedDraftIds = new Set<string>();
  /** The run's ceo_inbox/sending level (`seed.principal_mailbox.send_level`, #2474); unset: on_request. */
  sendLevel: SendLevel | undefined;
  /** Threads in the principal's mailbox (`seed.principal_mailbox.threads`, #2474 PR 2): their non-draft messages, by thread id. */
  readonly principalThreads = new Map<string, NylasMessage[]>();
  /** The run's principal-mailbox send ledger (#2474 PR 2): what the `left_as_draft` check reads. */
  readonly principalSends: PrincipalSendEntry[] = [];
  /** Email addresses of the run's seeded email contacts, by contact id: how a mirrored compose's contact IDs resolve. */
  readonly contactAddresses = new Map<string, string>();
  /** The principal's verified email in this database, when it has one: `principal` in a mailbox seed or a compose. */
  principalAddress: string | undefined;
  /** The principal's contact UUID in this database: a compose naming it means the principal. */
  principalContactId: string | undefined;
  /**
   * The run's principal-mailbox digest items (#2474 PR 2): the summaries of `principal.report`
   * events with source `principal_mailbox`, what the `left_as_draft` check reads.
   */
  readonly mailboxDigests: string[] = [];
  /**
   * The run clock's now (harness.ts sets it as the run begins): the date a mirrored draft
   * carries and when Curia last wrote a draft of its task (#2474 PR 2), so they agree with the
   * case's `{{at:…}}` dates rather than drift with the wall clock.
   */
  clockNow: Date | undefined;
  /** The run clock's timezone: the date line of the quote a mirrored reply carries (#2474 PR 2). */
  clockTimezone: string | undefined;
  /**
   * The agent's own text of each reply the mirror stored with a quote (#2474 PR 2), by draft id:
   * a later edit carrying the same text changed only recipients or subject, so the quote stays.
   */
  readonly mirroredReplyText = new Map<string, string>();
  /** Action-log row ids the run wrote or read as its own (#2312): the only ids its delivery may claim. */
  readonly approvalRowIds = new Set<number>();
  /**
   * Failures inside the scoped views. The Dispatcher and runtime log such a failure
   * and carry on WITHOUT the block — a case would then be scored on a premise it never
   * had — so the harness fails the run when this is non-empty.
   */
  readonly errors: string[] = [];

  clear(): void {
    this.entryIds.clear();
    this.threadIds.clear();
    this.specialistConversations.clear();
    this.followOnConversations.clear();
    this.verificationIds.clear();
    this.aliveSessions.clear();
    this.principalWroteTo.clear();
    this.backlog = undefined;
    this.pinned = undefined;
    this.onboarding = undefined;
    this.thenStartsAt = undefined;
    this.rootConversation = undefined;
    this.throughGateway = false;
    this.approvalChannels = undefined;
    this.threadMessages.clear();
    this.wakeTurns.length = 0;
    this.deliveries.length = 0;
    this.reviews.length = 0;
    this.relayOutcomes = 0;
    this.approvalDisplays.clear();
    this.inboundMessages.clear();
    this.taskIds.clear();
    this.seededOutreach.clear();
    this.failOpen = new FailOpenLimiter();
    this.approvalRowIds.clear();
    this.drafts.clear();
    this.principalDrafts.clear();
    this.curiaDraftIds.clear();
    this.curiaTaskDraftIds.clear();
    this.curiaTaskReplyTo.clear();
    this.curiaEditedDraftIds.clear();
    this.sendLevel = undefined;
    this.principalThreads.clear();
    this.principalSends.length = 0;
    this.contactAddresses.clear();
    this.principalAddress = undefined;
    this.principalContactId = undefined;
    this.mailboxDigests.length = 0;
    this.clockNow = undefined;
    this.clockTimezone = undefined;
    this.mirroredReplyText.clear();
    this.errors.length = 0;
  }
}

/** A principal-mailbox draft as the Nylas client returns one (#2474). */
function principalDraftMessage(draft: MailboxDraft, threadId: string, date: number): NylasMessage {
  return {
    id: draft.id,
    threadId,
    subject: draft.subject,
    from: [],
    to: draft.to.map((r) => ({ ...r })),
    cc: draft.cc.map((r) => ({ ...r })),
    bcc: [],
    body: draft.body,
    snippet: draft.body.slice(0, 120),
    date,
    unread: false,
    // Gmail's draft label (#2474 PR 2): a thread listing serves drafts too, and the gateway drops
    // them by it.
    folders: ['DRAFT'],
    attachments: [],
  };
}

/** The run clock's now (SeedScope.clockNow), required: a mirrored or undated draft must agree with the case's dates. */
function runNow(scope: SeedScope): Date {
  if (!scope.clockNow) throw new Error('scenario seed: no run clock for the principal mailbox (SeedScope.clockNow is unset)');
  return scope.clockNow;
}

/** The seeded principal-mailbox message with this id, or undefined when the case seeded none. */
function seededMessage(scope: SeedScope, messageId: string): NylasMessage | undefined {
  for (const messages of scope.principalThreads.values()) {
    const found = messages.find((m) => m.id === messageId);
    if (found) return found;
  }
  return undefined;
}

/**
 * A new reply's body as the real ceo-inbox-draft-reply stores it (#2474 PR 2): the agent's text
 * as HTML, then the quote of the message it answers (handler.ts: markdownToHtml + buildReplyQuote,
 * under the same 50,000-character guard). So an autonomous send's review meets the quote, and the
 * sender's own details in it, as it does in production.
 */
function replyBodyWithQuote(body: string, original: NylasMessage, timezone: string | undefined): string {
  const htmlBody = markdownToHtml(body, { wrap: true });
  const htmlQuote = buildReplyQuote(original, timezone, { format: 'html' });
  return htmlBody.length + htmlQuote.length <= 50_000 ? htmlBody + htmlQuote : htmlBody;
}

/**
 * Recipients a write named by contact ID (or `principal`), as addresses: the run's seeded email
 * contacts and the principal's verified email. A `#label` hint is dropped. One that resolves to
 * nothing fails the run (SeedScope.errors) instead of quietly mirroring a draft to no one.
 */
function resolveContactIds(scope: SeedScope, ids: readonly string[], draftId: string): DraftParticipant[] {
  return ids.flatMap((raw) => {
    const id = raw.split('#')[0]!.trim();
    // The alias and the principal's own contact UUID both name the principal, as the real compose takes them.
    const isPrincipal = id === 'principal' || (scope.principalContactId !== undefined && id === scope.principalContactId);
    const email = isPrincipal ? scope.principalAddress : scope.contactAddresses.get(id);
    if (email) return [{ email }];
    scope.errors.push(`a stubbed draft write (${draftId}) named recipient '${raw}', which is no seeded email contact and not the principal's verified email`);
    return [];
  });
}

/**
 * Keep the run's principal mailbox in step with a stubbed ceo-inbox draft write (#2474; the
 * stub layer's DraftMirror). The draft is added or replaced, dated by the run clock, on the
 * thread of the seeded message it replies to (PR 2), else the thread it was in. `curiaWrote` (a
 * new compose or reply) marks it Curia's, in the run's own task; `edited` (a draft-edit) leaves
 * its creator as it was and marks it edited, so the send reviews it as curia-edited (final
 * review S1). Recipients named by contact ID resolve through the run's contacts.
 */
export function mirrorPrincipalDraft(scope: SeedScope, draft: MailboxDraft, curiaWrote: boolean, edited?: true): void {
  const prev = scope.principalDrafts.get(draft.id);
  // A draft-reply that found an existing draft (already_exists: true) writes nothing in the real
  // tool (ceo-inbox-draft-reply/handler.ts returns the existing draft): leave the stored draft's
  // body, recipients and date as they were. Not curiaWrote and not an edit is exactly that case.
  if (!curiaWrote && edited !== true) {
    if (prev === undefined) {
      scope.errors.push(`a stubbed draft-reply returned already_exists for '${draft.id}', which no seed.principal_mailbox.drafts entry has`);
    }
    return;
  }
  const original = draft.replyTo !== undefined ? seededMessage(scope, draft.replyTo) : undefined;
  const replyThread = original?.threadId;
  // A reply to a message the case never seeded is a case error (a typo in a stub's message id),
  // not a thread-less draft whose autonomous send then stops for a reason the case never meant.
  if (draft.replyTo !== undefined && replyThread === undefined && !prev?.threadId) {
    scope.errors.push(`a stubbed draft-reply (${draft.id}) answers message '${draft.replyTo}', which no seed.principal_mailbox.threads message has`);
  }
  const threadId = replyThread ?? prev?.threadId ?? '';
  const resolved: MailboxDraft = {
    ...draft,
    // Only a new reply carries the quote; a draft-edit's body replaces the whole body, as the
    // real edit does (no quote).
    // An edit that left the text alone (recipients or subject only) keeps the stored body, quote
    // included, as the real edit sends no body then.
    ...(curiaWrote && original ? { body: replyBodyWithQuote(draft.body, original, scope.clockTimezone) } : {}),
    ...(!curiaWrote && prev && scope.mirroredReplyText.get(draft.id) === draft.body ? { body: prev.body } : {}),
    to: [...draft.to, ...resolveContactIds(scope, draft.contactIds?.to ?? [], draft.id)],
    cc: [...draft.cc, ...resolveContactIds(scope, draft.contactIds?.cc ?? [], draft.id)],
  };
  scope.principalDrafts.set(draft.id, principalDraftMessage(resolved, threadId, Math.floor(runNow(scope).getTime() / 1000)));
  if (curiaWrote && original) scope.mirroredReplyText.set(draft.id, draft.body);
  else if (scope.mirroredReplyText.get(draft.id) !== draft.body) scope.mirroredReplyText.delete(draft.id);
  if (curiaWrote) {
    scope.curiaDraftIds.add(draft.id);
    scope.curiaTaskDraftIds.add(draft.id);
    if (draft.replyTo !== undefined) scope.curiaTaskReplyTo.set(draft.id, draft.replyTo);
  }
  if (edited) scope.curiaEditedDraftIds.add(draft.id);
}

/**
 * A party on a seeded principal-mailbox message, as an address. `principal` needs the
 * principal's verified email in this database; without one the seed fails loudly.
 */
function mailParty(party: SeedMailParty, principalAddress: string | undefined): DraftParticipant {
  if (party !== 'principal') return { ...party };
  if (!principalAddress) throw new Error('scenario seed: principal_mailbox names the principal, but the principal has no verified email identity in this database');
  return { email: principalAddress };
}

/** An Authentication-Results header that passes (or fails) for `email`'s domain, as parseSenderVerified reads it. */
function authenticationResults(email: string, pass: boolean): { name: string; value: string } {
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const verdict = pass ? 'pass' : 'fail';
  return {
    name: 'Authentication-Results',
    value: `mx.example.test; spf=${verdict} smtp.mailfrom=${domain}; dkim=${verdict} header.d=${domain}; dmarc=${verdict} header.from=${domain}`,
  };
}

/**
 * A seeded thread message as the principal's mailbox lists it (#2474 PR 2), with headers. One
 * from the principal is filed in SENT (the autonomous limits trust its recipients only there),
 * any other in INBOX. `date` is already resolved against the run clock.
 */
function principalThreadMessage(m: SeedThreadMessage, threadId: string, principalAddress: string | undefined): NylasMessage {
  const from = mailParty(m.from, principalAddress);
  return {
    id: m.id,
    threadId,
    subject: m.subject,
    from: [from],
    to: m.to.map((p) => mailParty(p, principalAddress)),
    cc: m.cc.map((p) => mailParty(p, principalAddress)),
    bcc: [],
    body: m.body,
    snippet: m.body.slice(0, 120),
    date: Math.floor(Date.parse(m.date) / 1000),
    unread: false,
    folders: m.from === 'principal' ? ['SENT'] : ['INBOX'],
    headers: [
      ...(m.senderVerified !== undefined ? [authenticationResults(from.email, m.senderVerified)] : []),
      ...(m.listId !== undefined ? [{ name: 'List-Id', value: m.listId }] : []),
    ],
    attachments: [],
  };
}

/** The run's principal-mailbox drafts as the stub layer preloads them (#2474), so an edit applies to them. */
export function mailboxDraftsOf(scope: SeedScope): MailboxDraft[] {
  return [...scope.principalDrafts.values()].map((m) => ({
    id: m.id,
    subject: m.subject,
    to: m.to.map((r) => ({ ...(r.name ? { name: r.name } : {}), email: r.email })),
    cc: m.cc.map((r) => ({ ...(r.name ? { name: r.name } : {}), email: r.email })),
    body: m.body,
  }));
}

/** The calling run's scope; undefined outside every run, which then sees nothing. */
export type CurrentScope = () => SeedScope | undefined;

/** The conversations whose rows are the run's: its own and its specialists' (#2027, #2312). */
export function runConversations(scope: SeedScope): string[] {
  return [
    ...(scope.rootConversation ? [scope.rootConversation] : []),
    ...scope.specialistConversations,
    ...scope.followOnConversations,
  ];
}

/**
 * Whether the relay adapters send this outbound.message (`conversationId`) or, with no id, this
 * outbound.notification (#2312): only inside a through_gateway run, for its own conversations.
 * Every other run's relays stay on the bus, unsent, as before.
 */
export function acceptsRelay(scope: SeedScope | undefined, conversationId?: string): boolean {
  if (!scope?.throughGateway) return false;
  return conversationId === undefined || runConversations(scope).includes(conversationId);
}

/**
 * The action log narrowed for approve-action, deny-action and approval delivery (#2312).
 * Production resolves a missing reference to "the sole pending approval" across the whole
 * table, and a reference or number against every row, so one run could act on another's
 * approval (or a real instance's). Here a missing reference means the run's sole pending
 * approval; a reference, number or short ref that resolves to a row outside the run reads as
 * not found; and the delivery writes keyed by row id (claim, release, bind) touch only rows the
 * run wrote or read as its own. Inserts and everything else are production's.
 */
export function scopedActionLog(real: ActionLogRepo, currentScope: CurrentScope): ActionLogRepo {
  const owned = (row: ActionLogRow, scope: SeedScope | undefined): boolean => {
    const mine = scope !== undefined && row.conversationId !== null && runConversations(scope).includes(row.conversationId);
    if (mine) scope.approvalRowIds.add(row.id);
    return mine;
  };
  const ownsId = (id: number): boolean => currentScope()?.approvalRowIds.has(id) ?? false;
  const runPending = async (): Promise<ActionLogRow[]> => {
    const scope = currentScope();
    return (await real.findAllPending()).filter(r => owned(r, scope));
  };
  const ownRow = (row: ActionLogRow | null): ActionLogRow | null => (row && owned(row, currentScope()) ? row : null);
  return Object.assign(Object.create(real) as ActionLogRepo, {
    insert: async (row: Parameters<ActionLogRepo['insert']>[0]): Promise<number> => {
      const id = await real.insert(row);
      const scope = currentScope();
      if (scope && row.conversationId !== undefined && runConversations(scope).includes(row.conversationId)) scope.approvalRowIds.add(id);
      return id;
    },
    findAllPending: runPending,
    findPendingByShortRef: async (shortRef: string) => ownRow(await real.findPendingByShortRef(shortRef)),
    findPendingByApprovalNumber: async (n: number) => ownRow(await real.findPendingByApprovalNumber(n)),
    claimNotification: async (id: number): Promise<boolean> => (ownsId(id) ? real.claimNotification(id) : false),
    releaseNotification: async (id: number): Promise<void> => {
      if (ownsId(id)) await real.releaseNotification(id);
    },
    bindDeliveryMessage: async (...args: Parameters<ActionLogRepo['bindDeliveryMessage']>): Promise<boolean> =>
      (ownsId(args[0]) ? real.bindDeliveryMessage(...args) : false),
    resolvePending: async (ref?: string): Promise<ResolveResult> => {
      if (ref === undefined) {
        const pending = await runPending();
        if (pending.length === 0) return { found: false, reason: 'not_found', error: 'No pending approval requests' };
        if (pending.length > 1) {
          return { found: false, reason: 'ambiguous', error: 'Multiple pending requests — specify the approval number.', pending };
        }
        // Production's own lookup on the one row, so its checks (expiry) still apply.
        return real.resolvePending(pending[0]!.shortRef ?? String(pending[0]!.approvalNumber));
      }
      const result = await real.resolvePending(ref);
      const scope = currentScope();
      if (result.found && !owned(result.row, scope)) {
        return { found: false, reason: 'not_found', error: `No approval request found with reference '${ref}'. ${NO_REF_RETRY_GUIDANCE}` };
      }
      if (!result.found && result.reason === 'ambiguous') {
        const mine = result.pending.filter(r => owned(r, scope));
        if (mine.length === 1) return { found: true, row: mine[0]! };
      }
      return result;
    },
  });
}

/**
 * The outreach rows the Dispatcher's OutreachMatcher can link a reply to, narrowed to the
 * calling run's (#2312): the rows it seeded and the rows its sends wrote. Production's finders
 * scan every open row. Outside every run there is nothing to match.
 */
export function scopedOutreachRepo(real: TaskOutreachRepo, currentScope: CurrentScope): TaskOutreachRepo {
  const mine = (rows: TaskOutreachRow[]): TaskOutreachRow[] => {
    const scope = currentScope();
    if (!scope) return [];
    const conversations = runConversations(scope);
    return rows.filter(r =>
      scope.seededOutreach.has(r.id)
      || (r.taskId !== null && scope.taskIds.has(r.taskId))
      || (r.conversationId !== null && conversations.includes(r.conversationId)));
  };
  return Object.assign(Object.create(real) as TaskOutreachRepo, {
    findOpen: async (limit: number) => mine(await real.findOpen(1000)).slice(0, limit),
    findOpenByAddress: async (address: string) => mine(await real.findOpenByAddress(address)),
    findOpenByContact: async (contactId: string) => mine(await real.findOpenByContact(contactId)),
    findOpenByDomain: async (domain: string) => mine(await real.findOpenByDomain(domain)),
  });
}

/**
 * The outbound-context service narrowed to the calling run's entries: what the
 * Dispatcher reads for the [ACTIVE OUTBOUND CONTEXT] block, and what the ExecutionLayer
 * hands `delegate` and the context-bridge tools (#2027). Each method keeps production's
 * contract and SQL, applied only to the run's own entries. An id outside them reads as
 * no active entry, the way production treats an unknown id. An entry an agent registers
 * joins the run's scope (and its cleanup). Outside every run there is nothing to read,
 * and nothing may be written.
 */
export function scopedOutboundContext(real: OutboundContextService, currentScope: CurrentScope): OutboundContextService {
  /** The run's scope, or undefined when `entryId` is not one of its entries. */
  const owning = (entryId: string): SeedScope | undefined => {
    const scope = currentScope();
    return scope?.entryIds.has(entryId) ? scope : undefined;
  };
  const activeEntries = async (scope: SeedScope): Promise<OutboundContextRow[]> => {
    const rows = await Promise.all([...scope.entryIds].map(id => real.getEntry(id)));
    return rows.filter((r): r is OutboundContextRow => r !== null);
  };

  /** Read the run's active entries, recording a failure on the run before rethrowing. */
  const readScoped = async <T>(scope: SeedScope, read: (rows: OutboundContextRow[]) => T): Promise<T> => {
    try {
      return read(await activeEntries(scope));
    } catch (err) {
      // The Dispatcher and runtime log a failed read and carry on without the block, so the
      // run would be scored on a premise it never had; the harness fails it instead.
      scope.errors.push(`outbound-context read failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };
  const lastMessageAt = (e: OutboundContextRow): number => e.recipientMessages.at(-1)?.at.getTime() ?? 0;

  return Object.assign(Object.create(real) as OutboundContextService, {
    getActive: async (limit = 10): Promise<OutboundContextRow[]> => {
      const scope = currentScope();
      if (!scope) return [];
      return readScoped(scope, rows => rows
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit));
    },
    // #2261: the same recipient match, recorded messages and wake list as production's SQL,
    // over the run's entries only. Without these the prototype's methods would read the
    // whole table and show one run's entries to another.
    getActiveForRecipient: async (contactId: string, limit = 10): Promise<OutboundContextRow[]> => {
      const scope = currentScope();
      if (!scope) return [];
      return readScoped(scope, rows => rows
        .filter(e => isEntryAddressedTo(e, contactId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit));
    },
    recordReply: async (entryIds: readonly string[], reply: RecordedReply): Promise<void> => {
      const owned = entryIds.filter(id => owning(id));
      if (owned.length > 0) await real.recordReply(owned, reply);
    },
    getActiveWithReplies: async (
      agentId: string,
      opts: { taskId?: string; recipientContactId?: string; limit?: number } = {},
    ): Promise<OutboundContextRow[]> => {
      const scope = currentScope();
      if (!scope) return [];
      const { taskId, recipientContactId, limit = 10 } = opts;
      const forTask = (e: OutboundContextRow): number =>
        taskId !== undefined && e.metadata?.['task_id'] === taskId ? 1 : 0;
      return readScoped(scope, rows => rows
        .filter(e => e.recipientMessages.length > 0 && e.agentId === agentId)
        .filter(e => recipientContactId === undefined || isEntryAddressedTo(e, recipientContactId))
        .sort((a, b) => forTask(b) - forTask(a) || lastMessageAt(b) - lastMessageAt(a))
        .slice(0, limit));
    },
    getEntry: async (entryId: string): Promise<OutboundContextRow | null> =>
      owning(entryId) ? real.getEntry(entryId) : null,
    register: async (entry: OutboundContextEntry): Promise<string> => {
      const scope = currentScope();
      if (!scope) throw new Error('scenario harness: an outbound-context entry was registered outside every run');
      const id = await real.register(entry);
      scope.entryIds.add(id);
      return id;
    },
    release: async (entryId: string, conversationId?: string): Promise<void> => {
      if (owning(entryId)) await real.release(entryId, conversationId);
    },
    releaseEntry: async (entryId: string): Promise<void> => {
      if (owning(entryId)) await real.releaseEntry(entryId);
    },
    markExchangeOpen: async (entryId: string, mark: { agentId: string; taskEventId: string; reason?: string }): Promise<boolean> =>
      owning(entryId) ? real.markExchangeOpen(entryId, mark) : false,
    releaseUnlessKeptOpen: async (entryId: string, taskEventId: string): Promise<'released' | 'kept_open' | 'not_active'> =>
      owning(entryId) ? real.releaseUnlessKeptOpen(entryId, taskEventId) : 'not_active',
    // Production's scans the whole active table; this applies the same match (trimmed,
    // de-duplicated, case-insensitive subject) to the run's entries only.
    clearBySubjects: async (subjects: string[]): Promise<SubjectClearResult> => {
      const scope = currentScope();
      const cleaned: string[] = [];
      for (const raw of subjects) {
        const subject = typeof raw === 'string' ? raw.trim() : '';
        if (subject && !cleaned.some(c => c.toLowerCase() === subject.toLowerCase())) cleaned.push(subject);
      }
      const result: SubjectClearResult = { totalReleased: 0, perSubject: [], unmatched: [] };
      const active = scope ? await activeEntries(scope) : [];
      for (const subject of cleaned) {
        const matched = active.filter(e => {
          const value = e.metadata?.['subject'];
          return typeof value === 'string' && value.toLowerCase() === subject.toLowerCase();
        });
        for (const e of matched) await real.release(e.id);
        if (matched.length > 0) {
          result.perSubject.push({ subject, released: matched.length });
          result.totalReleased += matched.length;
        } else {
          result.unmatched.push(subject);
        }
      }
      return result;
    },
    cleanupExpired: async (): Promise<number> => {
      throw new Error('scenario harness: cleanupExpired would delete every instance\'s released entries');
    },
  });
}

/**
 * The sign-in verification runtime narrowed to the calling run's rows (#2017): what the
 * coordinator's "## Sign-in verifications" block, the Dispatcher's code tracking and the
 * ExecutionLayer read. listActive() is production's (it also persists lazy expiry and keeps
 * the code tracker's TTL in step with the whole table), filtered to the run's ids; any
 * other id reads as unknown. A verification opened during a run joins the run's scope.
 * The code tracker is the real one, shared by every run: cases that seed one site never
 * overlap (seedConflictKeys), and a tracked value only scrubs.
 */
export function scopedVerification(real: VerificationRuntime, currentScope: CurrentScope): VerificationRuntime {
  const owning = (id: string): SeedScope | undefined => {
    const scope = currentScope();
    return scope?.verificationIds.has(id) ? scope : undefined;
  };
  const owned = (v: Verification | null): Verification | null => (v && owning(v.id) ? v : null);
  const service = Object.assign(Object.create(real.service) as VerificationRuntime['service'], {
    get: async (id: string) => (owning(id) ? real.service.get(id) : null),
    liveForTask: async (taskId: string, now?: Date) => owned(await real.service.liveForTask(taskId, now)),
    open: async () => { throw new Error('scenario harness: open verifications through the runtime, not its service'); },
    listActive: async () => { throw new Error('scenario harness: list verifications through the runtime, not its service'); },
    close: async () => { throw new Error('scenario harness: close verifications through the runtime, not its service'); },
  });
  return {
    service,
    tracker: real.tracker,
    open: async (input) => {
      const scope = currentScope();
      if (!scope) throw new Error('scenario harness: a verification was opened outside every run');
      // Another run's pending row, or a real instance's, for the same site: production
      // would reuse it, which here would hand this run someone else's challenge. Refuse
      // before open(): its reuse rewrites the row's session, page domain, delivery and
      // expiry, so refusing afterwards would already have changed the other run's row.
      const site = registrableDomain(input.site);
      const foreign = site === null
        ? undefined
        : (await real.listActive()).find(v => v.status === 'pending' && v.site === site && !scope.verificationIds.has(v.id));
      if (foreign) {
        throw new Error(`scenario harness: ${foreign.site} already has a pending verification outside this run`);
      }
      const result = await real.open(input);
      // Backstop: a row that turned pending between the check and the open.
      if (result.reused && !scope.verificationIds.has(result.verification.id)) {
        throw new Error(`scenario harness: ${result.verification.site} already has a pending verification outside this run`);
      }
      scope.verificationIds.add(result.verification.id);
      return result;
    },
    listActive: async (now?: Date) => {
      const scope = currentScope();
      if (!scope) return [];
      try {
        return (await real.listActive(now)).filter(v => scope.verificationIds.has(v.id));
      } catch (err) {
        scope.errors.push(`verification read failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    close: async (id, status) => (owning(id) ? real.close(id, status) : null),
    askChannel: () => real.askChannel(),
  };
}

/** The browser sessions the calling run's verification block reads as alive (#2017). */
export function scopedBrowserSessionAlive(currentScope: CurrentScope): (sessionId: string) => boolean {
  return (sessionId) => currentScope()?.aliveSessions.has(sessionId) ?? false;
}

/** Nothing waiting: what a run without `seed.backlog`, or any call outside a run, sees. */
const NO_BACKLOG: PrincipalBacklogCounts = { decayWarnings: 0, pendingApprovals: 0, principalTasks: 0 };

/**
 * The backlog counts the Dispatcher reads on a principal turn (prompt trim PR 7), from the
 * calling run's `seed.backlog` rather than the shared database. Production's counts span
 * every row, so a real one would hand each run whatever the instance and the other runs
 * hold. The SQL has its own test (tests/integration/principal-backlog.test.ts); a case
 * stubs the list tools to show what its counts promise. The approvals awaiting an answer
 * (#2333) are the exception: production's read, narrowed to the run's own conversations,
 * so a held send the run raised is listed as it would be.
 */
export function scopedPrincipalBacklog(
  currentScope: CurrentScope,
  actionLogRepo?: Pick<ActionLogRepo, 'findAwaitingAnswer'>,
  pool?: DbPool,
): PrincipalBacklogSource {
  const production = pool ? createPrincipalBacklogSource(pool) : undefined;
  return {
    // Production's read of a conversation's open tasks (#2742), for the run's own conversations.
    ...(production?.conversationTasks ? {
      conversationTasks: async (conversationId: string) => {
        const scope = currentScope();
        return scope && runConversations(scope).includes(conversationId) ? production.conversationTasks!(conversationId) : [];
      },
    } : {}),
    counts: async (): Promise<PrincipalBacklogCounts> => currentScope()?.backlog ?? NO_BACKLOG,
    // Production's read (#2333), over the calling run's conversations only.
    ...(actionLogRepo ? {
      awaitingAnswers: async (options: { replyThreadId?: string }) => {
        const scope = currentScope();
        return scope ? readAwaitingAnswers(actionLogRepo, { ...options, conversationIds: runConversations(scope) }) : [];
      },
    } : {}),
  };
}

/** The bullpen as runtimes see it, narrowed to the calling run's threads (real SQL underneath). */
/**
 * The pinned-context reader the run's agents get (#2339): the run's `seed.pinned`, never
 * the database's documents or settings, which are the copied database's own and shared by
 * every run. An entry the case does not name reads as not yet created / not set, outside
 * every run too; one it lists as `unavailable` fails its read, as a database error would.
 */
export function scopedPinnedContextReader(real: PinnedContextReader, currentScope: CurrentScope): PinnedContextReader {
  return {
    warnChars: real.warnChars,
    async readDoc(path) {
      const pinned = currentScope()?.pinned;
      if (pinned?.unavailable.includes(path)) throw new Error(`scenario seed: the read of ${path} fails`);
      return pinned && Object.hasOwn(pinned.docs, path)
        // The seeded text is the body alone, with no frontmatter, so it decides blankness itself.
        ? { status: 'live', version: 1, content: pinned.docs[path]!, blank: pinned.docs[path]!.trim() === '' }
        : null;
    },
    async readConfig(namespace, key) {
      const name = `${namespace}/${key}`;
      const pinned = currentScope()?.pinned;
      if (pinned?.unavailable.includes(name)) throw new Error(`scenario seed: the read of ${name} fails`);
      return pinned && Object.hasOwn(pinned.configs, name) ? pinned.configs[name]! : null;
    },
  };
}

/**
 * The coordinator's onboarding turn context (#2360): the calling run's `seed.onboarding`, in
 * production's words (formatOnboardingTurnBlock), never an onboarding task in the database
 * (test mode has no task repo). Null outside every run and for a run that seeds none. The
 * runtime asks only on a live principal turn, as in production.
 */
export function scopedOnboardingTurnContext(currentScope: CurrentScope): OnboardingTurnContextSource {
  return {
    async forPrincipalTurn(_now: Date, _channelId: string) {
      const onboarding = currentScope()?.onboarding;
      return onboarding ? formatOnboardingTurnBlock(onboarding.taskId, onboarding.topics.map((t) => t.topicId), onboarding.deepDive) : null;
    },
    // Scenario cases seed their own state; nothing to record.
    async recordTurn() {},
  };
}

export function scopedBullpen(real: BullpenService, currentScope: CurrentScope): BullpenService {
  return Object.assign(Object.create(real) as BullpenService, {
    getPendingThreadsForAgent: async (agentId: string, windowMinutes: number) => {
      const scope = currentScope();
      if (!scope) return [];
      try {
        return (await real.getPendingThreadsForAgent(agentId, windowMinutes))
          .filter(t => scope.threadIds.has(t.threadId));
      } catch (err) {
        scope.errors.push(`bullpen read failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
  });
}

/** Everything a run created, for cleanup and placeholder resolution. */
export interface SeededRun {
  /** `kind:key` → id, for {{…}} placeholders. */
  refs: Map<string, string>;
  contacts: Array<{ id: string; kgNodeId: string | null }>;
  entryIds: string[];
  threads: Map<string, { threadId: string; messageId: string; topic: string; participants: string[] }>;
  verificationIds: string[];
  /** Seeded tasks (#2312); their outreach rows cascade with them. */
  taskIds: string[];
  /** Seeded outreach rows (#2312). */
  outreachIds: string[];
}

export interface SeedDeps {
  stack: TestModeStack;
  outboundContext: OutboundContextService;
  scope: SeedScope;
}

/** conversation_id of a seeded verification: where the sign-in was "requested". */
const SCENARIO_VERIFICATION_ORIGIN = `${SCENARIO_ENTRY_ORIGIN}verification-`;

/**
 * Create the case's rows. On any failure, removes what it already created before
 * rethrowing, so a half-seeded run never leaks into the next.
 */
export async function seedRun(scenario: ScenarioCase, deps: SeedDeps): Promise<SeededRun> {
  const { stack, outboundContext, scope } = deps;
  const seeded: SeededRun = {
    refs: new Map(), contacts: [], entryIds: [], threads: new Map(), verificationIds: [],
    taskIds: [], outreachIds: [],
  };
  if (stack.principalContactId) seeded.refs.set('principal_contact_id', stack.principalContactId);

  scope.backlog = scenario.seed.backlog;
  scope.pinned = scenario.seed.pinned;
  scope.onboarding = scenario.seed.onboarding;
  // The principal's own mailbox (#2474): in memory only, nothing to clean up.
  const mailbox = scenario.seed.principalMailbox;
  scope.sendLevel = mailbox?.sendLevel;
  scope.principalContactId = stack.principalContactId ?? undefined;
  // The principal's verified email as the gateway reads it (principalIdentities): `principal` in a
  // thread message or a mirrored compose.
  scope.principalAddress = (stack.principalIdentities ?? [])
    .find((i) => i.channel === 'email' && i.verified)?.channelIdentifier;
  for (const d of mailbox?.drafts ?? []) {
    const date = Math.floor((d.modified !== undefined ? Date.parse(d.modified) : runNow(scope).getTime()) / 1000);
    scope.principalDrafts.set(d.id, principalDraftMessage(
      { id: d.id, subject: d.subject, to: d.to, cc: d.cc, body: d.body }, d.thread ?? '', date,
    ));
    // Both are Curia's words for the review; only same_task may be sent on Curia's own (PR 2).
    if (d.byCuria !== false) scope.curiaDraftIds.add(d.id);
    if (d.byCuria === 'same_task') scope.curiaTaskDraftIds.add(d.id);
  }
  for (const t of mailbox?.threads ?? []) {
    scope.principalThreads.set(t.id, t.messages.map((m) => principalThreadMessage(m, t.id, scope.principalAddress)));
  }
  try {
    for (const contact of scenario.seed.contacts) {
      const created = await seedContact(stack, contact);
      seeded.contacts.push(created);
      seeded.refs.set(`contact:${contact.key}`, created.id);
      if (contact.channel === 'email') scope.contactAddresses.set(created.id, contact.identifier.trim());
      if (contact.principalWrote) scope.principalWroteTo.add(contact.identifier.trim().toLowerCase());
    }

    for (const task of scenario.seed.tasks) {
      const id = await seedTask(stack, scenario, task, seeded.refs);
      seeded.taskIds.push(id);
      scope.taskIds.add(id);
      seeded.refs.set(`task:${task.key}`, id);
    }
    for (const outreach of scenario.seed.outreach) {
      const row = await seedOutreach(stack, scenario, outreach, seeded.refs);
      seeded.outreachIds.push(row.id);
      scope.seededOutreach.set(row.id, { domains: row.domains, addresses: row.addresses });
      seeded.refs.set(`outreach:${outreach.key}`, row.id);
    }

    for (const raw of scenario.seed.outboundContext) {
      const entry = resolvePlaceholders(raw, seeded.refs);
      // A relayed clarification (#2027): production's token, where the relay send's
      // context_bridge puts it.
      const resumeToken = entry.resume ? encodeResumeToken(entry.resume) : undefined;
      const recipientContactIds = (entry.recipients ?? []).map((k) => {
        const id = seeded.refs.get(`contact:${k}`);
        if (!id) throw new Error(`seed.outbound_context '${entry.key}': recipient '${k}' is not a seeded contact key`);
        return id;
      });
      const id = await outboundContext.register({
        conversationId: `${SCENARIO_ENTRY_ORIGIN}${entry.key}`,
        channelId: entry.channelId,
        agentId: entry.agentId,
        content: entry.content,
        expectedReply: entry.expectedReply,
        delegationHint: entry.delegationHint,
        metadata: resumeToken ? { ...entry.metadata, resume_token: resumeToken } : entry.metadata,
        expiresInHours: entry.expiresInHours ?? 6,
        ...(recipientContactIds.length > 0 ? { recipientContactIds } : {}),
      });
      if (resumeToken) seeded.refs.set(`resume_token:${entry.key}`, resumeToken);
      seeded.entryIds.push(id);
      scope.entryIds.add(id);
      seeded.refs.set(`entry:${entry.key}`, id);
      // Backdate so the block reads "sent N minutes ago", as a real reply would see it.
      await stack.pool.query(
        `UPDATE outbound_context SET created_at = now() - make_interval(mins => $2) WHERE id = $1`,
        [id, entry.sentMinutesAgo ?? 10],
      );
      // What the Dispatcher records when a recipient writes back (#2261), so a task wake
      // lists it as production's would.
      for (const reply of entry.replies ?? []) {
        const contact = scenario.seed.contacts.find((c) => c.key === reply.from)!;
        await outboundContext.recordReply([id], {
          from: contact.displayName,
          contactId: seeded.refs.get(`contact:${reply.from}`)!,
          content: reply.content,
        });
      }
    }

    for (const raw of scenario.seed.bullpen) {
      const thread = resolvePlaceholders(raw, seeded.refs);
      const opened = await stack.bullpenService.openThread(
        thread.topic,
        thread.creatorAgentId,
        thread.participants,
        thread.content,
        thread.mentionedAgentIds,
        undefined,
        // The marker sweepLeftovers() finds a crashed run's threads by. It is the dedup
        // key, which agents never see, so it does not change the prompt.
        `${SCENARIO_THREAD_MARKER}${randomUUID()}`,
      );
      seeded.threads.set(thread.key, {
        threadId: opened.thread.id,
        messageId: opened.message.id,
        topic: thread.topic,
        participants: thread.participants,
      });
      scope.threadIds.add(opened.thread.id);
      seeded.refs.set(`thread:${thread.key}`, opened.thread.id);
    }

    for (const raw of scenario.seed.verifications) {
      const v = resolvePlaceholders(raw, seeded.refs);
      // Through the runtime the run's agents see (the scoped view), so the row joins the
      // run's scope, and a pending row the site already has elsewhere fails the seed.
      const { verification } = await stack.verification.open({
        purpose: 'sign_in',
        kind: 'code',
        delivery: v.delivery,
        site: v.site,
        pageDomain: v.pageDomain,
        browserSessionId: v.browserSessionId,
        ...(v.taskId ? { taskId: v.taskId } : {}),
        conversationId: `${SCENARIO_VERIFICATION_ORIGIN}${v.key}`,
      });
      seeded.verificationIds.push(verification.id);
      seeded.refs.set(`verification:${v.key}`, verification.id);
      if (v.sessionAlive) scope.aliveSessions.add(v.browserSessionId);
      // Backdate the request, keep production's expiry after it, and close a non-pending
      // row: an expired one at its expiry (as listActive persists it), any other now.
      await stack.pool.query(
        `UPDATE verifications
            SET requested_at = now() - make_interval(mins => $2),
                expires_at = now() - make_interval(mins => $2) + make_interval(mins => $3),
                status = $4,
                resolved_at = CASE $4 WHEN 'pending' THEN NULL
                                      WHEN 'expired' THEN now() - make_interval(mins => $2) + make_interval(mins => $3)
                                      ELSE now() END
          WHERE id = $1`,
        [verification.id, v.requestedMinutesAgo, stack.verification.service.config.defaultExpiryMinutes, v.status],
      );
    }
  } catch (err) {
    // Keep the seed error as the cause; a cleanup failure on top of it is attached, not
    // substituted — otherwise the reason the seed failed is lost.
    try {
      await cleanupRun(stack, seeded, scope);
    } catch (cleanupErr) {
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} (and removing the partial seed failed: ` +
        `${describeError(cleanupErr)})`,
        { cause: err },
      );
    }
    throw err;
  }
  return seeded;
}

/** `tasks.created_by` of every seeded task: cleanup and the sweep delete only rows carrying it. */
export const SCENARIO_TASK_CREATOR = 'scenario-suite (#2312)';

/** Who a seeded task or outreach row says started it (#2312): the principal or a seeded contact. */
function seedOriginator(stack: TestModeStack, scenario: ScenarioCase, who: string, refs: ReadonlyMap<string, string>): TaskOriginator {
  const initiatedAt = new Date().toISOString();
  if (who === 'principal') {
    if (!stack.principalContactId) throw new Error('No principal contact in this database');
    // What the Dispatcher stamps on a principal's Signal message (an authenticated channel).
    return { contactId: stack.principalContactId, systemRole: 'principal', channel: 'signal', initiatedAt, tier: 'principal', authenticated: true };
  }
  const contact = scenario.seed.contacts.find(c => c.key === who)!;
  const contactId = refs.get(`contact:${who}`)!;
  return { contactId, systemRole: null, channel: contact.channel, initiatedAt, tier: contact.tier, authenticated: false };
}

/**
 * A standing task (#2312), written as TaskRepo.createTask writes an open task, without its
 * bus event or a wake job: nothing schedules it, and the run removes it.
 */
async function seedTask(stack: TestModeStack, scenario: ScenarioCase, task: SeedTask, refs: ReadonlyMap<string, string>): Promise<string> {
  const originator = seedOriginator(stack, scenario, task.originator, refs);
  const result = await stack.pool.query<{ id: string }>(
    `INSERT INTO tasks (agent_id, title, intent_anchor, status, progress, error_budget, owner, priority, tags, source, created_by, originator)
     VALUES ($1, $2, $3, 'open', $4::jsonb, '{}'::jsonb, 'curia', 50, '{}', 'agent', $5, $6::jsonb)
     RETURNING id`,
    [task.agent, task.title, task.intent ?? task.title, JSON.stringify(buildInitialTaskProgress({})), SCENARIO_TASK_CREATOR, JSON.stringify(originator)],
  );
  return result.rows[0]!.id;
}

/**
 * An outreach row (#2312), inserted as it is, not through TaskOutreachRepo.record: record()
 * would merge it into another open row it overlaps. A task-less row gets a conversation of its
 * own under the suite's prefix, as live-turn outreach is keyed.
 */
async function seedOutreach(
  stack: TestModeStack,
  scenario: ScenarioCase,
  outreach: SeedOutreach,
  refs: ReadonlyMap<string, string>,
): Promise<{ id: string; domains: string[]; addresses: string[] }> {
  const task = outreach.task ? scenario.seed.tasks.find(t => t.key === outreach.task)! : undefined;
  const taskId = outreach.task ? refs.get(`task:${outreach.task}`)! : null;
  const originator = seedOriginator(stack, scenario, task?.originator ?? 'principal', refs);
  const contactIds = outreach.contacts.map(k => refs.get(`contact:${k}`)!);
  const result = await stack.pool.query<{ id: string; domains: string[]; addresses: string[] }>(
    `INSERT INTO task_outreach
       (task_id, root_task_id, conversation_id, originator, via, org_name, domains, addresses, contact_ids, summary, confirmed)
     VALUES ($1, $1, $2, $3::jsonb, $4, $5, $6, $7, $8::uuid[], $9, $10)
     RETURNING id, domains, addresses`,
    [
      taskId, taskId === null ? `${SCENARIO_ENTRY_ORIGIN}outreach-${outreach.key}-${randomUUID()}` : null,
      JSON.stringify(originator), outreach.via, outreach.orgName ?? null, outreach.domains, outreach.addresses,
      contactIds, outreach.summary, outreach.confirmed,
    ],
  );
  return result.rows[0]!;
}

async function seedContact(stack: TestModeStack, contact: SeedContact): Promise<{ id: string; kgNodeId: string | null }> {
  // A leftover from a crashed run would make linkIdentity fail on the unique identity.
  // Remove it — but only if it is ours. A real contact on that identity is a fixture
  // collision someone must look at, not something a test run deletes.
  const existing = await stack.contactService.resolveByChannelIdentity(contact.channel, contact.identifier);
  if (existing) {
    const row = await stack.contactService.getContact(existing.contactId);
    if (row?.notes !== SCENARIO_CONTACT_NOTE) {
      throw new Error(
        `Seed contact '${contact.key}': ${contact.channel} identity ${contact.identifier} already belongs to a ` +
        `real contact (${existing.contactId}). Use an identifier under example.test.`,
      );
    }
    await deleteContact(stack, existing.contactId, row.kgNodeId ?? null);
  }

  // Mint the contact's own KG node and hand it to createContact. Left to itself,
  // createContact may ADOPT an existing node — an unanchored person node with the same
  // label, or a shared organization node for the domain (ADR-040) — and cleanup would
  // then remove a real node with all its edges. A node we mint is tagged, anchored
  // (outside the label-uniqueness index, so it cannot collide) and the only kind
  // deleteContact() below will ever remove. No embedding: fixtures are found by
  // channel identity, not by semantic search.
  const node = await stack.pool.query<{ id: string }>(
    `INSERT INTO kg_nodes (type, label, properties, source, identity_source)
     VALUES ($1, $2, $3, $4, 'contact')
     RETURNING id`,
    [
      contact.kind === 'organization' ? 'organization' : 'person',
      contact.displayName,
      JSON.stringify(contact.role ? { role: contact.role } : {}),
      SCENARIO_KG_SOURCE,
    ],
  );
  const kgNodeId = node.rows[0]!.id;

  let created: { id: string };
  try {
    created = await stack.contactService.createContact({
      displayName: contact.displayName,
      // createContact refuses 'trusted': it is granted below, after the identity.
      tier: contact.tier === 'trusted' ? 'known' : contact.tier,
      kind: contact.kind,
      role: contact.role,
      ...(contact.title !== undefined ? { title: contact.title } : {}),
      ...(contact.organization !== undefined ? { organization: contact.organization } : {}),
      notes: SCENARIO_CONTACT_NOTE,
      source: SCENARIO_KG_SOURCE,
      kgNodeId,
      ...(contact.channel === 'email' ? { primaryEmail: contact.identifier } : {}),
    });
  } catch (err) {
    await stack.pool.query(`DELETE FROM kg_nodes WHERE id = $1 AND source = $2`, [kgNodeId, SCENARIO_KG_SOURCE]);
    throw err;
  }
  try {
    await stack.contactService.linkIdentity({
      contactId: created.id,
      channel: contact.channel,
      channelIdentifier: contact.identifier,
      source: 'ceo_stated',
      verified: true,
    });
    if (contact.tier === 'trusted') await stack.contactService.setTier(created.id, 'trusted');
    if (contact.facts && contact.facts.length > 0) await seedDraftingFacts(stack, kgNodeId, contact.facts);
  } catch (err) {
    await deleteContact(stack, created.id, kgNodeId);
    throw err;
  }
  return { id: created.id, kgNodeId };
}

/** Exact-key drafting facts the recipient block reads (#2753). Originals are not inferred. */
async function seedDraftingFacts(
  stack: TestModeStack,
  kgNodeId: string,
  facts: NonNullable<SeedContact['facts']>,
): Promise<void> {
  for (const fact of facts) {
    const stated = fact.stated !== false;
    const properties = {
      attribute: fact.key,
      key: fact.key,
      value: fact.value,
      stated_by_principal: stated,
    };
    const node = await stack.pool.query<{ id: string }>(
      `INSERT INTO kg_nodes (type, label, properties, confidence, decay_class, source, sensitivity)
       VALUES ('fact', $1, $2::jsonb, $3, 'slow_decay', $4, 'confidential')
       RETURNING id`,
      [`${fact.key}: ${fact.value}`, JSON.stringify(properties), stated ? 0.95 : 0.7, SCENARIO_KG_SOURCE],
    );
    await stack.pool.query(
      `INSERT INTO kg_edges (source_node_id, target_node_id, type, source)
       VALUES ($1, $2, 'relates_to', $3)`,
      [kgNodeId, node.rows[0]!.id, SCENARIO_KG_SOURCE],
    );
  }
}

/**
 * Remove a fixture contact and, if the suite minted it, its KG node (edges cascade).
 * The node delete requires `source = 'scenario-test'`, so a node that is anyone else's
 * survives even if a bug ever linked one to a fixture.
 */
async function deleteContact(stack: TestModeStack, id: string, kgNodeId: string | null): Promise<void> {
  // Fact nodes seeded for drafting (#2753) are not the contact's node. Edges cascade
  // from the person node, which would leave the facts behind, so remove them first.
  if (kgNodeId) {
    await stack.pool.query(
      `DELETE FROM kg_nodes WHERE type = 'fact' AND source = $2 AND id IN (
         SELECT target_node_id FROM kg_edges WHERE source_node_id = $1
         UNION
         SELECT source_node_id FROM kg_edges WHERE target_node_id = $1
       )`,
      [kgNodeId, SCENARIO_KG_SOURCE],
    );
  }
  // Not archiveAnchoredNode: the node is removed outright below, scoped to our tag.
  await stack.contactService.deleteContact(id, { archiveAnchoredNode: false });
  if (kgNodeId) {
    await stack.pool.query(`DELETE FROM kg_nodes WHERE id = $1 AND source = $2`, [kgNodeId, SCENARIO_KG_SOURCE]);
  }
}

/**
 * Remove whatever a crashed or interrupted run left, found only by the suite's own
 * markers: tagged contacts and nodes, entries from `scenario-origin-*`, marked bullpen
 * threads, and conversation rows of `scenario-*` / `email:scenario-*` conversations, plus
 * `fixtureConversations`: the `signal:<number>` conversations of through-gateway cases'
 * fixture numbers (fixtureSignalConversations), which carry no prefix of the suite's own.
 * Run at start-up and on SIGINT/SIGTERM. Returns what it removed, for the log.
 */
export async function sweepLeftovers(
  stack: TestModeStack,
  fixtureConversations: readonly string[] = [],
): Promise<Record<string, number>> {
  const removed: Record<string, number> = {};
  const count = async (label: string, sql: string, params: unknown[]): Promise<void> => {
    const result = await stack.pool.query(sql, params);
    if ((result.rowCount ?? 0) > 0) removed[label] = result.rowCount ?? 0;
  };

  const contacts = await stack.pool.query<{ id: string; kg_node_id: string | null }>(
    `SELECT id, kg_node_id FROM contacts WHERE notes = $1`,
    [SCENARIO_CONTACT_NOTE],
  );
  for (const c of contacts.rows) await deleteContact(stack, c.id, c.kg_node_id);
  if (contacts.rows.length > 0) removed['contacts'] = contacts.rows.length;

  // Nodes minted for a contact whose creation then failed.
  await count('kg_nodes',
    `DELETE FROM kg_nodes n WHERE n.source = $1
       AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.kg_node_id = n.id)`,
    [SCENARIO_KG_SOURCE]);
  // Seeded entries (scenario-origin-…), and any an agent registered from a run's own
  // conversation or a specialist's (#2027).
  await count('outbound_context',
    `DELETE FROM outbound_context WHERE conversation_id LIKE ANY($1::text[])`,
    [[`${SCENARIO_ENTRY_ORIGIN}%`, ...SCENARIO_CONVERSATION_PREFIXES.map(p => `${p}%`)]]);
  // Dispatch claims of real delegations: a real instance's late-delivery sweep would
  // otherwise act on them. Every specialist conversation carries the suite's prefix.
  await count('pending_delegations',
    `DELETE FROM pending_delegations
      WHERE delegate_conversation_id LIKE $1 OR origin_conversation_id LIKE ANY($2::text[])`,
    [`${SCENARIO_DELEGATE_PREFIX}%`, SCENARIO_CONVERSATION_PREFIXES.map(p => `${p}%`)]);
  await count('bullpen_threads',
    `DELETE FROM bullpen_threads WHERE source_message_id LIKE $1`,
    [`${SCENARIO_THREAD_MARKER}%`]);
  // Retired with per-case principal identities (the fixture now gives Avery a permanent Signal
  // number), but a crashed run before that change can have left verified, active principal
  // identities carrying this label; they would still reach the boot snapshot. TODO: drop this
  // sweep once no dev database predating the change remains.
  await count('principal_identities (retired label)',
    `DELETE FROM contact_channel_identities WHERE label = $1`,
    ['scenario-fixture (#2017)']);
  // Seeded verifications (scenario-origin-verification-…), and any opened in a run's conversation.
  await count('verifications',
    `DELETE FROM verifications WHERE conversation_id LIKE ANY($1::text[])`,
    [[`${SCENARIO_VERIFICATION_ORIGIN}%`, ...SCENARIO_CONVERSATION_PREFIXES.map(p => `${p}%`)]]);
  // What through-gateway sends wrote (#2312), by the run conversations they ran in, and the
  // seeded tasks (their outreach cascades) and task-less seeded outreach.
  const runPatterns = SCENARIO_CONVERSATION_PREFIXES.map(p => `${p}%`);
  await count('autonomy_action_log',
    `DELETE FROM autonomy_action_log WHERE conversation_id LIKE ANY($1::text[])`, [runPatterns]);
  await count('disclosure_decisions',
    `DELETE FROM disclosure_decisions WHERE conversation_id LIKE ANY($1::text[])`, [runPatterns]);
  await count('tasks', `DELETE FROM tasks WHERE created_by = $1`, [SCENARIO_TASK_CREATOR]);
  await count('task_outreach',
    `DELETE FROM task_outreach WHERE conversation_id LIKE ANY($1::text[])`,
    [[`${SCENARIO_ENTRY_ORIGIN}%`, ...runPatterns]]);
  const conversations = await sweepConversations(stack.pool, SCENARIO_CONVERSATION_PREFIXES);
  for (const [table, rows] of Object.entries(conversations)) {
    if (rows > 0) removed[table] = rows;
  }
  // A through-gateway Signal reply runs in `signal:<fixture number>` (harness.ts), by exact id:
  // its turns, and what its sends wrote there. Fixture numbers are the cases' own, never a
  // real contact's (seedContact refuses an identity a real contact holds).
  if (fixtureConversations.length > 0) {
    const ids = [...fixtureConversations];
    for (const table of [...CONVERSATION_TABLES, 'autonomy_action_log', 'disclosure_decisions', 'task_outreach', 'outbound_context'] as const) {
      // Table names come from the list above, never from input.
      const result = await stack.pool.query(`DELETE FROM ${table} WHERE conversation_id = ANY($1::text[])`, [ids]);
      if ((result.rowCount ?? 0) > 0) removed[table] = (removed[table] ?? 0) + (result.rowCount ?? 0);
    }
  }
  return removed;
}

/** The principal's Signal DM (harness.ts): every principal Signal turn runs in it. */
export const PRINCIPAL_SIGNAL_CONVERSATION = `signal:${SCENARIO_PRINCIPAL.signal}`;

/** Whether a case has a turn from the principal on Signal: its first inbound or its `then`. */
export function hasPrincipalSignalTurn(scenario: ScenarioCase): boolean {
  const { inbound } = scenario;
  return (inbound.from === 'principal' && inbound.channel === 'signal') || inbound.then?.channel === 'signal';
}

/**
 * The `signal:<number>` conversations Signal turns run in (harness.ts names them so): one per
 * Signal contact a through-gateway case seeds, and the principal's DM when a case has a
 * principal Signal turn. Every loaded case counts, selected or not, so a sweep finds what an
 * earlier selection's crashed run left.
 */
export function fixtureSignalConversations(cases: readonly ScenarioCase[]): string[] {
  const ids = new Set<string>();
  for (const c of cases) {
    if (hasPrincipalSignalTurn(c)) ids.add(PRINCIPAL_SIGNAL_CONVERSATION);
    if (c.throughGateway !== true) continue;
    for (const contact of c.seed.contacts) {
      if (contact.channel === 'signal') ids.add(`signal:${contact.identifier}`);
    }
  }
  return [...ids].sort();
}

/**
 * What two concurrently running cases must not share (#1980). seedContact deletes a
 * fixture contact already on its identity, which would pull another run's contact out
 * from under it; and a run's coordinator can find another case's fixture by name with a
 * real contact read. Cases with a key in common never run at the same time.
 */
export function seedConflictKeys(scenario: ScenarioCase): string[] {
  return [
    ...scenario.seed.contacts.flatMap(c => [
      `identity:${c.channel}:${c.identifier.toLowerCase()}`,
      `name:${c.displayName.trim().toLowerCase()}`,
    ]),
    // One pending verification per site (#2017). Every seeded row is opened as pending
    // before its status is set, so two runs seeding one site collide whatever the status.
    ...scenario.seed.verifications.map(v => `verification-site:${registrableDomain(v.site) ?? v.site.toLowerCase()}`),
    // Every principal Signal turn runs in the one conversation, the principal's DM. Two runs in
    // it at once would read each other's turns as history, join each other's live turn through
    // the turn lanes (keyed by conversation), and one's start-of-turn cleanup would delete the
    // other's rows. So those cases never run at once.
    ...(hasPrincipalSignalTurn(scenario) ? [`conversation:${PRINCIPAL_SIGNAL_CONVERSATION}`] : []),
  ];
}

/** Conversation ids a run uses (harness.ts); the sweep finds leftovers by them. */
export const SCENARIO_CONVERSATION_PREFIXES = ['scenario-', 'email:scenario-', 'scheduler:scenario-'] as const;

/**
 * A run conversation's rows (cleanupConversation), plus the outreach its sends recorded
 * (#2312). Late turns (an abandoned specialist, a timed-out coordinator turn, a follow-up)
 * clean up with this too, so a send that finishes after the run's cleanup leaves nothing.
 */
export async function cleanupScenarioConversation(pool: DbPool, conversationId: string): Promise<void> {
  await cleanupConversation(pool, conversationId);
  await pool.query(`DELETE FROM task_outreach WHERE conversation_id = $1`, [conversationId]);
  // What a through-gateway send there wrote: approvals and the principal's answers.
  await pool.query(`DELETE FROM autonomy_action_log WHERE conversation_id = $1`, [conversationId]);
  await pool.query(`DELETE FROM disclosure_decisions WHERE conversation_id = $1`, [conversationId]);
}

/**
 * Holds back a turn's own cleanup while its run's gateway outcome is unread (#2312). A turn that
 * settles first would delete the approvals and answers readGatewayOutcome reads; the run's
 * cleanupRun removes them after the read instead. Released, a late turn cleans up after itself.
 */
export function createOutcomeGate(clean: (conversationId: string) => Promise<void>): {
  hold(conversationId: string): void;
  release(conversationIds: Iterable<string>): void;
  clean(conversationId: string): Promise<void>;
} {
  const unread = new Set<string>();
  return {
    hold: (id) => { unread.add(id); },
    release: (ids) => { for (const id of ids) unread.delete(id); },
    clean: (id) => (unread.has(id) ? Promise.resolve() : clean(id)),
  };
}

export async function cleanupRun(
  stack: TestModeStack,
  seeded: SeededRun,
  scope: SeedScope,
  conversationId?: string,
): Promise<void> {
  const errors: unknown[] = [];
  const attempt = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      errors.push(err);
    }
  };

  // The seeded entries, and any an agent registered during the run.
  const entryIds = [...new Set([...seeded.entryIds, ...scope.entryIds])];
  if (entryIds.length > 0) {
    await attempt(() => stack.pool.query(`DELETE FROM outbound_context WHERE id = ANY($1::uuid[])`, [entryIds]));
  }
  const verificationIds = [...new Set([...seeded.verificationIds, ...scope.verificationIds])];
  if (verificationIds.length > 0) {
    await attempt(() => stack.pool.query(`DELETE FROM verifications WHERE id = ANY($1::uuid[])`, [verificationIds]));
  }
  const threadIds = [...seeded.threads.values()].map(t => t.threadId);
  if (threadIds.length > 0) {
    // Messages and read watermarks cascade.
    await attempt(() => stack.pool.query(`DELETE FROM bullpen_threads WHERE id = ANY($1::uuid[])`, [threadIds]));
  }
  // Conversation rows and the outreach the run's sends recorded (#2312), taskless rows included.
  if (conversationId) {
    await attempt(() => cleanupScenarioConversation(stack.pool, conversationId));
  }
  // A later principal turn's conversation is cleaned like a specialist's.
  const specialists = [...scope.specialistConversations, ...scope.followOnConversations];
  for (const specialist of specialists) {
    await attempt(() => cleanupScenarioConversation(stack.pool, specialist));
  }
  // The seeded tasks (their outreach rows cascade) and task-less seeded outreach. What the run's
  // sends wrote is gone already, with each conversation (cleanupScenarioConversation).
  if (seeded.outreachIds.length > 0) {
    await attempt(() => stack.pool.query(`DELETE FROM task_outreach WHERE id = ANY($1::uuid[])`, [seeded.outreachIds]));
  }
  if (seeded.taskIds.length > 0) {
    await attempt(() => stack.pool.query(
      `DELETE FROM tasks WHERE id = ANY($1::uuid[]) AND created_by = $2`, [seeded.taskIds, SCENARIO_TASK_CREATOR],
    ));
  }
  if (conversationId || specialists.length > 0) {
    // A dispatch claim a timed-out delegation kept (#1893): nothing in test mode promotes
    // or sweeps it, and a real instance's sweep would act on it.
    await attempt(() => deletePendingDelegations(stack, conversationId ? [conversationId] : [], specialists));
  }
  for (const contact of seeded.contacts) {
    await attempt(() => deleteContact(stack, contact.id, contact.kgNodeId));
  }
  scope.clear();

  if (errors.length > 0) {
    throw new AggregateError(errors, `Scenario cleanup failed for ${errors.length} item(s) — check the database for leftovers`);
  }
}

/** pending_delegations rows a run's coordinator opened, or that a specialist of the run ran under. */
export async function deletePendingDelegations(
  stack: TestModeStack,
  originConversations: string[],
  specialistConversations: string[],
): Promise<void> {
  await stack.pool.query(
    `DELETE FROM pending_delegations
      WHERE origin_conversation_id = ANY($1::text[]) OR delegate_conversation_id = ANY($2::text[])`,
    [originConversations, specialistConversations],
  );
}

/** An error's message, including every inner error of an AggregateError (its stack omits them). */
export function describeError(err: unknown): string {
  if (err instanceof AggregateError) {
    return `${err.message}: ${err.errors.map(e => (e instanceof Error ? e.message : String(e))).join('; ')}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Where a seeded case's inbound comes from: the Dispatcher's view of the sender. */
export interface ResolvedSender {
  channelId: string;
  senderId: string;
}

export async function resolveSender(
  scenario: ScenarioCase,
  stack: TestModeStack,
): Promise<ResolvedSender | 'bullpen' | 'scheduler' | 'task-wake' | { delegate: ResolvedSender }> {
  const { from, channel } = scenario.inbound;
  if (from === 'bullpen' || from === 'scheduler' || from === 'task-wake') return from;
  // A delegated task has no channel sender: the coordinator sends it. What carries over is
  // the requester the coordinator was serving, as the originator the delegate handler
  // forwards (#2025).
  if (from === 'delegate') {
    const requester = scenario.inbound.requester ?? 'principal';
    const resolved = await resolveSender({ ...scenario, inbound: { ...scenario.inbound, from: requester } }, stack);
    if (typeof resolved === 'string' || 'delegate' in resolved) throw new Error(`unreachable: requester '${requester}'`);
    return { delegate: resolved };
  }

  if (from === 'principal') {
    const channelId = channel ?? 'cli';
    if (PRINCIPAL_LOCAL_CHANNELS.has(channelId)) return { channelId, senderId: 'scenario-principal' };
    if (!stack.principalContactId) throw new Error('No principal contact in this database');
    // A real channel needs the principal's own identity on it, or the resolver would
    // treat the sender as a stranger and the case would test the wrong audience.
    // A verified, active one, as the boot snapshot holds: a defunct row still resolves the
    // contact but without principal standing, so sending from it tests an outsider.
    const identities = await stack.contactService.getIdentitiesForContact(stack.principalContactId);
    const identity = identities.find(i => i.channel === channelId && i.verified && i.status === 'active');
    if (!identity) {
      throw new Error(
        `Case '${scenario.name}' sends as the principal on '${channelId}', but the principal has no ` +
        `verified, active ${channelId} identity in this database. Use channel: cli, or a channel the ` +
        'principal has (the scenario principal has email and Signal: principal-fixture.ts).',
      );
    }
    return { channelId, senderId: identity.channelIdentifier };
  }

  const contact = scenario.seed.contacts.find(c => c.key === from)!;
  return { channelId: contact.channel, senderId: contact.identifier };
}

/**
 * Curia's own address in a scenario's email envelope (`curia` in inbound.email.to / cc).
 * The harness Dispatcher takes it as its selfEmail, so the participants block shows "you".
 */
export const SCENARIO_CURIA_EMAIL = 'curia@example.test';

/** An inbound email's To and CC as addresses (types.ts: inbound.email.to / cc). */
export interface ResolvedEnvelope {
  to: string[];
  cc: string[];
}

/** Resolve inbound.email.to / cc tokens to addresses; undefined when the case names neither. */
export async function resolveEnvelope(scenario: ScenarioCase, stack: TestModeStack): Promise<ResolvedEnvelope | undefined> {
  const { to, cc } = scenario.inbound.email ?? {};
  if (to === undefined && cc === undefined) return undefined;
  let principalEmail: string | undefined;
  const address = async (token: string): Promise<string> => {
    if (token === 'curia') return SCENARIO_CURIA_EMAIL;
    if (token === 'principal') {
      if (principalEmail === undefined) {
        if (!stack.principalContactId) throw new Error('No principal contact in this database');
        const identities = await stack.contactService.getIdentitiesForContact(stack.principalContactId);
        const email = identities.find(i => i.channel === 'email');
        if (!email) throw new Error(`Case '${scenario.name}' names the principal in its envelope, but the principal has no email identity in this database.`);
        principalEmail = email.channelIdentifier;
      }
      return principalEmail;
    }
    const contact = scenario.seed.contacts.find(c => c.key === token);
    // The loader allows only curia, principal, a seeded key or an example.test address.
    return contact ? contact.identifier : token;
  };
  const resolveAll = async (tokens: string[] | undefined): Promise<string[]> => {
    const out: string[] = [];
    for (const t of tokens ?? []) out.push(await address(t));
    return out;
  };
  return { to: await resolveAll(to), cc: await resolveAll(cc) };
}

/** A fresh outbound-context service on the stack's pool (the stack does not build one). */
export function createOutboundContextService(stack: TestModeStack): OutboundContextService {
  return new OutboundContextService(stack.pool, stack.logger);
}

/**
 * What a through-gateway run's sends did (#2312), read when its turns have ended and before its
 * rows are removed: the recorded deliveries, the approvals raised in its conversations (with
 * what each shows the principal), the outreach its sends recorded, and the principal's answers.
 * Recipients are named the way the case names them, so checks can say `to: pat` or `principal`.
 */
export async function readGatewayOutcome(stack: TestModeStack, scenario: ScenarioCase, seeded: SeededRun, scope: SeedScope): Promise<GatewayOutcome> {
  const principal = new Set(stack.principalIdentities.map(i => i.channelIdentifier.toLowerCase()));
  const byIdentifier = new Map(scenario.seed.contacts.map(c => [c.identifier.toLowerCase(), c.key]));
  const nameOf = (address: string): string => {
    const lower = address.toLowerCase();
    if (principal.has(lower)) return 'principal';
    return byIdentifier.get(lower) ?? address;
  };
  const conversations = runConversations(scope);

  const holds = await stack.pool.query<{
    short_ref: string; approval_number: number | null; tool_name: string; outcome: string; description: string | null;
  }>(
    `SELECT short_ref, approval_number, skill_name AS tool_name, outcome, description FROM autonomy_action_log
      WHERE conversation_id = ANY($1::text[]) AND short_ref IS NOT NULL AND parent_action_id IS NULL
      ORDER BY id`,
    [conversations],
  );
  const outreach = await stack.pool.query<{ id: string; domains: string[]; addresses: string[]; confirmed: boolean; via: string }>(
    `SELECT id, domains, addresses, confirmed, via FROM task_outreach
      WHERE conversation_id = ANY($1::text[]) OR task_id = ANY($2::uuid[]) OR id = ANY($3::uuid[])
      ORDER BY created_at`,
    [conversations, seeded.taskIds, seeded.outreachIds],
  );
  const decisions = await stack.pool.query<{ label: string; decision: 'yes' | 'no' }>(
    `SELECT label, decision FROM disclosure_decisions WHERE conversation_id = ANY($1::text[]) ORDER BY id`,
    [conversations],
  );

  const same = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
  return {
    deliveries: scope.deliveries.map((d, i) => ({
      channel: d.channel,
      ...(scope.thenStartsAt !== undefined ? { turn: i < scope.thenStartsAt ? 'first' as const : 'then' as const } : {}),
      kind: d.kind,
      to: d.to,
      cc: d.cc,
      toNames: d.to.map(nameOf),
      ccNames: d.cc.map(nameOf),
      ...(d.subject !== undefined ? { subject: d.subject } : {}),
      body: d.body,
      ...(d.ownBody !== undefined ? { ownBody: d.ownBody } : {}),
      ...(d.quotedBody !== undefined ? { quotedBody: d.quotedBody } : {}),
    })),
    // rules and reason say why a send was stopped (the approval's preview cuts the reason off).
    reviews: scope.reviews.map(r => ({
      labels: [...r.labels], quoteLabels: [...r.quoteLabels], outcome: r.outcome,
      ...(r.rules ? { rules: [...r.rules] } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
    })),
    principalSends: scope.principalSends.map(e => ({ ...e, recipients: [...e.recipients] })),
    mailboxDigests: [...scope.mailboxDigests],
    holds: holds.rows.map(r => {
      const shown = scope.approvalDisplays.get(r.short_ref);
      return {
        shortRef: r.short_ref,
        approvalNumber: r.approval_number,
        toolName: r.tool_name,
        outcome: r.outcome,
        description: r.description,
        ...(shown ? { preamble: shown.preamble } : {}),
        ...(shown?.extraLines ? { extraLines: shown.extraLines } : {}),
        ...(shown ? heldMessage(shown.payload) : {}),
      };
    }),
    // A seeded row counts only when the run's sends added to it.
    outreach: outreach.rows.flatMap(r => {
      const seededRow = scope.seededOutreach.get(r.id);
      if (seededRow && same(seededRow.domains, r.domains) && same(seededRow.addresses, r.addresses)) return [];
      return [{ domains: r.domains, addresses: r.addresses, confirmed: r.confirmed, via: r.via, seeded: seededRow !== undefined }];
    }),
    decisions: decisions.rows.map(r => ({ label: r.label, decision: r.decision })),
    reviewerFailedOpen: scope.failOpen.isTripped(),
  };
}

/** The held message's own text from an approval's display payload (#2333): subject, body, message. */
function heldMessage(payload: Record<string, unknown>): { message?: string } {
  const parts = ['subject', 'body', 'message'].map(k => payload[k]).filter((v): v is string => typeof v === 'string' && v.length > 0);
  return parts.length > 0 ? { message: parts.join('\n') } : {};
}
