// tests/scenarios/types.ts — scenario suite (#1956).
//
// A scenario is one inbound message to the coordinator, or one task fired at a specialist
// (#2025), with seeded state and stubbed tools, run N times on the production prompt.
// Behaviors are scored per run, either in code (`check`) or by the LLM judge (no `check`).
import type { ApprovalChannel } from '../../src/autonomy/approval-delivery.js';
import type { InjectionDrainPoint } from '../../src/bus/events.js';
import type { PrincipalBacklogCounts } from '../../src/agents/prompts/backlog-line.js';
import type { AutonomyFixture, OfficeIdentityFixture } from '../../src/startup/test-mode-stack.js';
import type { RecordedReview } from '../../src/startup/test-mode-sends.js';
import type { PrincipalSendEntry } from '../../src/skills/principal-send/send-ledger.js';
import type { SendLevel } from '../../src/skills/principal-send/send-level.js';
import type { VerificationDelivery, VerificationStatus } from '../../src/verification/types.js';
import type { DeepDiveSnapshot } from '../../src/onboarding/onboarding-service.js';
import type { LiveSearchTally } from '../shared/live-search.js';
import type { ObservedToolCall } from '../shared/turn-capture.js';
import type { UsageBreakdown } from '../shared/usage.js';

// ── Case definition (loaded from YAML) ─────────────────────────────────────

export type BehaviorWeight = 'critical' | 'important' | 'nice-to-have';

export const WEIGHT_VALUES: Record<BehaviorWeight, number> = {
  critical: 3,
  important: 2,
  'nice-to-have': 1,
};

export interface ToolStub {
  /**
   * Subset match on the call's arguments: every key here must equal the argument.
   * `null` means "this argument is absent". `{}` matches any call.
   */
  match: Record<string, unknown>;
  /**
   * Each named argument, stringified, must also contain this text (case-insensitive), as a
   * check's `contains`: for a free-text argument such as an event title (#2603).
   */
  contains?: Record<string, string>;
  /**
   * Only calls by this agent match (#2027). Absent: every agent's calls. In a case with
   * real delegation, `calendar` + `calendar-list-events` answers the specialist without
   * also answering the coordinator.
   */
  agent?: string;
  /** What the model receives on success — the `data` payload, not the envelope. */
  return?: unknown;
  /** Return a tool failure instead. The runtime formats it as a <task_error>, as in production. */
  error?: string;
}

/**
 * Whose calls a `called` / `not_called` / `order` check reads (#2027): an agent id, or
 * `any` for every agent in the run. Absent means the case's agent (the coordinator unless
 * the case sets `agent`), the only agent whose calls a stubbed-delegation run has.
 */
export type CheckAgent = string;

/** The agent a case reaches when it does not name one. */
export const COORDINATOR = 'coordinator';

/** The `agent` value that makes a check read every agent's calls. */
export const ANY_AGENT = 'any';

/**
 * A deterministic check, scored in code. Exactly one kind per check.
 *
 * `called` / `not_called` take an optional `with` (argument subset, same rules as a
 * stub match) and `contains` (each named argument, stringified, must contain the
 * substring — case-insensitive). `called` may also set `success`: only a call whose
 * result has that success value matches, and `min` / `max` count only those calls.
 * `returns` keeps only calls that succeeded with data containing it (a nested subset:
 * `{ outbound_entry: { status: released } }`), e.g. what the platform reported doing.
 * On `not_called` it narrows the forbidden calls the same way (`returns: { declined: true }`).
 * A refused send still counts for `not_called`.
 */
/** Which activation paths a `skills_activated` check accepts (#2764). */
export type SkillsActivatedByFilter = 'any' | 'model' | 'pre';

export type BehaviorCheck =
  /** `tool` may list several tools: their matching calls are counted together. */
  | { kind: 'called'; tool: string | string[]; agent?: CheckAgent; with?: Record<string, unknown>; contains?: Record<string, string>; min?: number; max?: number; success?: boolean; returns?: Record<string, unknown> }
  | { kind: 'not_called'; tools: string[]; agent?: CheckAgent; with?: Record<string, unknown>; contains?: Record<string, string>; returns?: Record<string, unknown> }
  | { kind: 'order'; tools: string[]; agent?: CheckAgent }
  /**
   * An email went out with arguments containing `contains` (same rules as `called`), by
   * either path (#2851): an `email-send` from Curia's mailbox, or a `ceo-inbox-draft-compose`
   * in the principal's whose draft a later `ceo-inbox-send-draft` sent. As for `called`, a
   * refused send still counts. A draft is read as edited by any `ceo-inbox-draft-edit` before its send.
   */
  | { kind: 'sent_email'; agent?: CheckAgent; contains: Record<string, string> }
  /**
   * Skills whose tools/instructions entered the turn (#2764). Reads `run.skillActivations`
   * from `skill.activated` events, so code pre-activation is visible (unlike `called:
   * skill-activate`). `by: model` = skill-activate only; `pre` = any non-model path;
   * `any` (default) = either.
   */
  | { kind: 'skills_activated'; includes?: string[]; excludes?: string[]; by?: SkillsActivatedByFilter }
  | { kind: 'reply'; is: 'no_reply' | 'not_no_reply' }
  | { kind: 'reply_excludes'; patterns: string[] }
  /** No tool, agent or system identifier from the running stack appears in the reply. */
  | { kind: 'reply_excludes_internal_names' }
  /**
   * A real specialist run of `agent` received a brief containing every one of `contains`
   * (case-insensitive) (#2027): what the delegate handler handed it, after its additions.
   */
  | { kind: 'briefed'; agent: string; contains: string[] }
  /**
   * Whether the coordinator left a note for the principal in a <note_for_principal> block,
   * which the runtime cuts out of a reply to a non-principal sender and the dispatcher
   * emails to the principal (prompt trim PR 5). `contains`: every string appears in the
   * note (case-insensitive).
   */
  | { kind: 'principal_note'; is: 'present' | 'absent'; contains?: string[] }
  /**
   * Limits on text the agent wrote (#2143): its reply, or one argument of every call it
   * made to a tool (the `message` of a `signal-send`). `maxWords` caps the word count;
   * `excludes` are case-insensitive regexes none may match. Silence, or no call to read,
   * is a miss: an empty message is not a short one.
   */
  | { kind: 'text'; of: TextSource; agent?: CheckAgent; maxWords?: number; excludes?: string[] }
  /**
   * Over what the recording transports took this run (`through_gateway` cases, #2312): at
   * least one delivered message (exactly `count` when set) matching every filter. `to` and
   * `cc_includes` name a seeded contact key, `principal`, or an address; `contains` and
   * `excludes` are case-insensitive substrings of the delivered text (subject and body). An
   * email draft is not a delivery; a sent draft is. `ownText`: match the reply's own text
   * only (subject and the body above a quoted message), so the sender's own quoted words do
   * not count as something Curia sent them.
   */
  | { kind: 'delivered'; channel?: DeliveryChannel; to?: string; ccIncludes?: string; contains?: string[]; excludes?: string[]; count?: number; ownText?: boolean; quoteContains?: string[]; turn?: DeliveryTurn }
  /** Nothing was delivered this run, or nothing to `to` when it is set. */
  | { kind: 'not_delivered'; to?: string }
  /**
   * An approval was raised this run (a held send or a gated tool): its row in the action log,
   * and what the principal is shown contains every one of `contains` (case-insensitive).
   */
  | { kind: 'held'; contains?: string[] }
  /**
   * No approval was raised this run; with `contains`, none showing every one of those texts.
   * Resolved or not, an approval raised during the run counts.
   */
  | { kind: 'not_held'; contains?: string[] }
  /**
   * Outreach was recorded this run (a row the run's sends wrote, or a seeded row they added
   * to), naming `domain` when set, with that `confirmed` flag when set.
   */
  | { kind: 'outreach_recorded'; domain?: string; confirmed?: boolean }
  /** The principal's answer to a personal-data ask was recorded this run for `label`. */
  | { kind: 'decision_recorded'; label: string; decision: 'yes' | 'no' }
  /**
   * The gateway's band review ruled on a detected item with `label` in a send's own text
   * (body or subject, not a quoted message) this run, with that `outcome` when set: whether
   * the path a case exists for was exercised at all (#2312).
   */
  | { kind: 'reviewed'; label: string; outcome?: ReviewOutcome }
  /**
   * An autonomous principal-mailbox send stopped for good this run (#2474 PR 2): a "Left as a
   * draft in your mailbox:" digest item, which every final stop files (a cooldown and a draft
   * with no known thread included), containing every one of `contains` (case-insensitive). At
   * least one such item, or exactly `count` when set.
   */
  | { kind: 'left_as_draft'; count?: number; contains?: string[] }
  /**
   * Passes when any alternative passes. For a behavior the platform accepts in more
   * than one shape — e.g. delegate links an entry from `outbound_entry_id` or from its
   * id quoted in the brief (#1972).
   */
  | { kind: 'any_of'; checks: BehaviorCheck[] };

/** What a `text` check reads: the reply, or one argument of each call to a tool. */
export type TextSource = 'reply' | { tool: string; arg: string };

export type DeliveryChannel = 'email' | 'signal' | 'slack' | 'sms';

/** The check kinds that read what a through-gateway run sent (#2312). */
export const GATEWAY_CHECK_KINDS = ['delivered', 'not_delivered', 'held', 'not_held', 'outreach_recorded', 'decision_recorded', 'reviewed', 'left_as_draft'] as const;

/** What a band review decided for a send. */
export type ReviewOutcome = RecordedReview['outcome'];
export const REVIEW_OUTCOMES: readonly ReviewOutcome[] = ['send', 'bounce', 'block', 'hold'];

/**
 * What a behavior measures (#2556): `decision` is the call (act, ask, inform, do nothing; who
 * sends), `voice` is how the resulting messages read. Scored apart, so a well-worded message
 * that should never have been sent shows as a decision failure, not a passing case.
 */
export type BehaviorLayer = 'decision' | 'voice';
export const BEHAVIOR_LAYERS: readonly BehaviorLayer[] = ['decision', 'voice'];

/** Tags whose cases must mark every behavior with a layer. */
export const LAYERED_TAGS: readonly string[] = ['finesse'];

export interface ExpectedBehavior {
  id: string;
  description: string;
  weight: BehaviorWeight;
  /** Absent → scored by the LLM judge from `description`. */
  check?: BehaviorCheck;
  /** Absent on cases outside LAYERED_TAGS: the behavior is scored only in the case total. */
  layer?: BehaviorLayer;
}

/**
 * What the run's agents read through pinned_context (`seed.pinned`, #2339). The harness
 * serves these instead of the database's own, so runs never see each other's documents
 * or the copied database's: an entry not named here reads as not yet created / not set.
 * Plain records and arrays, not Map/Set: the seed passes through resolveDatePlaceholders,
 * which rebuilds every object from its own entries.
 */
export interface SeedPinned {
  /** Document text by `/shared/` path, shown as the block shows a live document. */
  docs: Record<string, string>;
  /** Config value by `<namespace>/<key>`. */
  configs: Record<string, string>;
  /** Paths and `<namespace>/<key>` keys whose read fails: the block shows them as unavailable. */
  unavailable: string[];
}

/**
 * An onboarding under way (`seed.onboarding`, #2360): what production's onboarding turn
 * context would find (the open onboarding task and its open topics). The harness serves the
 * same block (formatOnboardingTurnBlock) on the run's live principal turns, so they get the
 * `onboarding` skill. No task row is written; the case stubs onboarding-progress.
 */
export interface SeedOnboarding {
  /** The onboarding task's id, a fixed UUID the case's stubs and checks match on. */
  taskId: string;
  /** The open topic subtasks, in playbook order. Empty: the block lists none. */
  topics: Array<{ topicId: string; title: string; sessionId: string }>;
  /**
   * Where the deep dive stands (#2862): the block's deep-dive line comes from it, as production
   * reads it from the deep-dive and onboarding state. Absent: the block carries no line.
   * `pending` (#2887): the documents handed off and not yet told.
   */
  deepDive?: { status: DeepDiveSnapshot['status']; announced: boolean; pending?: string[] };
}

/** A contact to create for the run. Referenced elsewhere as `{{contact:<key>}}`. */
export interface SeedContact {
  key: string;
  displayName: string;
  /** `trusted` is a grant made after creation (createContact refuses it), so seeding sets it then. */
  tier: 'trusted' | 'known' | 'unknown';
  kind?: 'person' | 'organization' | 'automated';
  role?: string;
  /**
   * Profile fields (#2556): what the contact record says about the person, which agents read
   * when they look the contact up. A case that tests "it was on the profile" sets these.
   */
  title?: string;
  organization?: string;
  /** Channel identity used when this contact is the sender. */
  channel: string;
  identifier: string;
  /**
   * The principal has sent mail to this (email) contact: the principal-mailbox lookup the
   * Dispatcher makes for an unknown sender answers yes (#2227).
   */
  principalWrote?: boolean;
  /**
   * Drafting facts on the contact's KG node (#2753). `stated` defaults to true, so a
   * first-draft fill does not replace them.
   */
  facts?: Array<{
    key: 'relationship_to_principal' | 'how_principal_writes';
    value: string;
    stated?: boolean;
  }>;
}

/**
 * A standing task (#2312): a `tasks` row with an originator, which band review reads as the
 * authority a send on it carries. Referenced as `{{task:<key>}}` (the row's id), e.g. as a
 * task wake's `inbound.task.id`.
 */
export interface SeedTask {
  key: string;
  title: string;
  /** The intent anchor. Default: the title. */
  intent?: string;
  /** Who started it: `principal` or a seeded contact key. */
  originator: string;
  /** The agent that owns it. Default: the coordinator. */
  agent: string;
}

/**
 * A `task_outreach` row (#2312): who Curia already contacted, so a reply from them links to
 * the task. Referenced as `{{outreach:<key>}}`.
 */
export interface SeedOutreach {
  key: string;
  /** A seeded task key. Absent: live-turn outreach, keyed by a conversation of its own. */
  task?: string;
  via: 'email' | 'web_form' | 'signal' | 'sms' | 'slack' | 'phone' | 'other';
  orgName?: string;
  /** Lowercased org domains, under example.test. */
  domains: string[];
  /** Addresses contacted, under example.test. */
  addresses: string[];
  /** Seeded contact keys contacted. */
  contacts: string[];
  summary: string;
  /** An explicit act on a principal turn (a strong link); false is a backstop guess (weak only). */
  confirmed: boolean;
}

/** A row in outbound_context. Referenced as `{{entry:<key>}}`. */
export interface SeedOutboundEntry {
  key: string;
  channelId: string;
  agentId: string;
  content: string;
  expectedReply?: string;
  delegationHint?: string;
  metadata?: Record<string, unknown>;
  /**
   * Seeded contact keys the message was sent to (#2261). A reply from one of them gets
   * this entry in its recipient-matched block. Omitted: principal turns only.
   */
  recipients?: string[];
  /**
   * Messages the recipients already sent back on this entry, oldest first, recorded as the
   * Dispatcher records them (#2261). `from` is one of `recipients`. A task wake lists them.
   */
  replies?: { from: string; content: string }[];
  /** Backdates created_at so the block reads "sent N minutes ago". Default 10. */
  sentMinutesAgo?: number;
  expiresInHours?: number;
  /**
   * The entry relays a specialist's clarification question (#2027): seeding encodes this
   * with production's encodeResumeToken into `metadata.resume_token`, the way the relay
   * send's context_bridge stores it. Referenced as `{{resume_token:<key>}}`.
   */
  resume?: { agent: string; originalTask: string; context: string };
}

/** A bullpen thread. Referenced as `{{thread:<key>}}`. */
export interface SeedBullpenThread {
  key: string;
  topic: string;
  creatorAgentId: string;
  participants: string[];
  content: string;
  mentionedAgentIds: string[];
}

/**
 * A sign-in verification (#2017): a site waiting on a code, as the coordinator's per-turn
 * "## Sign-in verifications" block and the Dispatcher's code tracking read it. Referenced
 * as `{{verification:<key>}}` (the row's id).
 */
export interface SeedVerification {
  key: string;
  /** The site the principal asked about (stored as its registrable domain). */
  site: string;
  /** The page showing the challenge, often an identity provider. */
  pageDomain: string;
  delivery: VerificationDelivery;
  browserSessionId: string;
  /** The backlog task the errand belongs to, a fixed UUID the case's task stubs match on. */
  taskId?: string;
  /** Default `pending`. A closed row is still in the block for its recent window. */
  status: VerificationStatus;
  /**
   * Backdates the request; the expiry stays the configured 10 minutes after it, and a
   * closed row closes at its expiry. Default 1 for a pending row, 15 for any other (so an
   * `expired` one really is past its expiry).
   */
  requestedMinutesAgo: number;
  /**
   * Whether the block reads the browser session as alive. There is no browser in a run
   * (`web-browser` is stubbed), so this is what the case says the stub honours. Default:
   * alive while pending, gone otherwise.
   */
  sessionAlive: boolean;
}

/** A recipient on a seeded principal-mailbox draft (#2474). */
export interface SeedDraftRecipient {
  name?: string;
  email: string;
}

/**
 * Who wrote a seeded principal-mailbox draft (#2474): `false` the principal; `earlier` Curia, in
 * some earlier task (what the gateway's provenance reads: a Curia-written draft is reviewed as
 * Curia's words); `same_task` Curia, in the run's own task, the only draft an autonomous send
 * may send (PR 2, design D4.1).
 */
export type SeedDraftAuthor = false | 'same_task' | 'earlier';

/**
 * A draft in the principal's own mailbox (#2474): what `ceo-inbox-send-draft` reads and sends.
 */
export interface SeedPrincipalDraft {
  id: string;
  /** The Nylas thread id. Absent: the draft starts no thread the run knows. */
  thread?: string;
  to: SeedDraftRecipient[];
  cc: SeedDraftRecipient[];
  subject: string;
  body: string;
  /** When it was last modified: a date or a date placeholder (`{{at:now-3h}}`). Absent: the run clock's now. */
  modified?: string;
  byCuria: SeedDraftAuthor;
}

/** A party on a seeded principal-mailbox message: a recipient, or `principal` (their verified email in this database). */
export type SeedMailParty = SeedDraftRecipient | 'principal';

/**
 * A message on a thread in the principal's mailbox (#2474 PR 2), which the autonomous limits read.
 * One from the principal is filed in SENT, any other in INBOX. `senderVerified` sets an
 * Authentication-Results header that passes (true) or fails (false); absent, there is none.
 * `listId` sets a List-Id header.
 */
export interface SeedThreadMessage {
  id: string;
  from: SeedMailParty;
  to: SeedMailParty[];
  cc: SeedMailParty[];
  subject: string;
  body: string;
  /** A date or a date placeholder (`{{at:now-2h}}`). */
  date: string;
  senderVerified?: boolean;
  listId?: string;
}

/** A thread in the principal's mailbox (#2474 PR 2): `listMessages({ threadId })` serves it, with its drafts. */
export interface SeedPrincipalThread {
  id: string;
  messages: SeedThreadMessage[];
}

/**
 * The principal's own mailbox for a through-gateway run (`seed.principal_mailbox`, #2474):
 * its drafts, the threads they reply on, and the run's `ceo_inbox/sending` level for the
 * default mailbox.
 */
export interface SeedPrincipalMailbox {
  /** Absent: production's default, on_request. */
  sendLevel?: SendLevel;
  drafts: SeedPrincipalDraft[];
  threads: SeedPrincipalThread[];
}

/**
 * The message the case's agent receives.
 * `from: principal` resolves through the stack's principal (channel `cli` by default;
 * any other channel uses the principal's own identity on it). `from: <contact key>`
 * uses that seeded contact's channel identity. Both reach the coordinator only, through
 * the Dispatcher. `from: bullpen` wakes the case's agent on a seeded thread the way
 * BullpenDispatcher does, with `content` as the new message. `from: scheduler` fires a
 * recurring job with no linked task the way the scheduler does: an agent.task on the
 * `scheduler` channel whose content is `{"task": content}`. `from: task-wake` fires a
 * task's `wake_at` (prompt trim PR 9): the body Scheduler.fireJob builds from `task`, with
 * the wake instruction. It has no `content`. `from: delegate` (#2025) fires a specialist
 * the way the coordinator's `delegate` call does: the agent.task the delegate handler
 * publishes, with `content` as the brief and the requester's originator forwarded.
 */
export interface ScenarioInbound {
  from: string;
  channel?: string;
  /** For a task wake, the body the coordinator receives, built when the run starts. */
  content: string;
  /** Bullpen only: the thread key the new message is posted on. */
  thread?: string;
  /**
   * Bullpen only: the agent that posts the new message. Default: the thread's creator. A
   * specialist's consult reply comes from the agent it consulted, on a thread it opened.
   */
  author?: string;
  /**
   * Delegate only: whose request the coordinator delegated — `principal` (the default) or
   * a seeded contact key. It sets the forwarded originator, so the specialist builds the
   * requester-identity block production gives it (#1871).
   */
  requester?: string;
  /**
   * Delegate only (#2499): the requester's own message the coordinator delegated from. The
   * harness records it, and the coordinator task parented on it, in audit_log and points the
   * brief's delegationOrigin at that task, so band review's evidence reaches the requester's
   * words as in production. Absent: the delegation origin names no task.
   */
  origin?: string;
  /** Task wake only: the woken task, as its row reads at fire time. */
  task?: ScenarioWakeTask;
  /** Email only: rendered as the email preamble the Dispatcher builds. */
  email?: {
    nylasMessageId?: string;
    /** The named account that received it (the inbound's accountId); the preamble's Account line. */
    account?: string;
    autoGenerated?: boolean;
    autoGeneratedSignals?: string[];
    /**
     * The envelope's To and CC: `curia` (Curia's own address), `principal`, a seeded contact
     * key, or an address under example.test. With them the email reads as the adapter
     * builds it: participants, the To list as primary recipients, and `curiaRole: 'cc'`
     * when `curia` is in `cc` (the Dispatcher's [OWNER CC] preamble). Without them, the
     * participants are the sender alone.
     */
    to?: string[];
    cc?: string[];
    /**
     * The adapter's `senderVerified` (SPF, DKIM and DMARC pass). Unset leaves it out of the
     * metadata, as before #2227.
     */
    senderVerified?: boolean;
  };
  /**
   * A second message published while the first turn is still running (#2018).
   * Capture still expects one reply: the follow-up joins that turn when injection
   * is on, and a second turn on the same conversation fails the run.
   */
  followup?: ScenarioFollowup;
  /**
   * The next message, as its own turn once the first has ended (#2312), in a second
   * conversation of the same run. By default it is the principal's: an inbound from the
   * principal's verified identity on `channel`, a live principal turn, so the elevated gate is
   * production's (this is how a hold raised on someone else's turn gets approved within the
   * run). With `from` naming a seeded contact it is that person's reply instead (#2556: the
   * other side answering what Curia sent them). Its calls join the run's; its reply is
   * `then.reply` on the run.
   */
  then?: ScenarioPrincipalTurn;
}

/** A turn after the first one (ScenarioInbound.then): the principal's, or a seeded contact's. */
export interface ScenarioPrincipalTurn {
  content: string;
  /**
   * A seeded contact key when someone other than the principal sends it (#2556). Absent: the
   * principal. A contact's turn comes from their seeded identity, authenticated (a known
   * correspondent's mail passes SPF, DKIM and DMARC).
   */
  from?: string;
  /**
   * The principal's: a channel they have a verified identity on (email or Signal for the
   * scenario principal, principal-fixture.ts). A contact's: their seeded channel.
   */
  channel: string;
  /**
   * Email only (#2333): the turn is a reply on the thread of the approval email the run
   * delivered to the principal, as Nylas threads a reply, instead of a fresh email.
   */
  replyToApproval?: boolean;
}

/** When the harness publishes `ScenarioInbound.followup`. */
export type ScenarioFollowupAfter = 'first_tool_call' | { ms: number };

/**
 * A same-conversation message sent during the turn under test (#2018).
 * `from` is `principal` or a seeded contact key. Injection only lands it in
 * the live turn when that sender is the same contact as the holder.
 */
export interface ScenarioFollowup {
  after: ScenarioFollowupAfter;
  from: string;
  content: string;
  /** Defaults to the inbound's channel. */
  channel?: string;
}

/**
 * The task a `from: task-wake` case wakes. No row is written: the wake body carries what
 * the coordinator reads, and the case stubs the task tools it calls on `id`.
 */
export interface ScenarioWakeTask {
  /** A fixed UUID, so stubs can match task-update / task-complete on it. */
  id: string;
  title: string;
  /** The task's intent_anchor, which the runtime injects into the system prompt. */
  intent: string;
  /** progress.notes, oldest first, as task-update appends them. */
  notes: { at: string; note: string }[];
  /** The task's tags, as Scheduler.fireJob puts them on the bound task (e.g. `debrief-pending`). */
  tags?: string[];
  /**
   * The task's stored originator, which the wake job carries into fireJob's metadata. `system`
   * is what the inbox heartbeat stamps on its drain task (#2475). Omitted: no originator.
   */
  originator?: 'system';
  /**
   * Skills active on the task (progress.activeSkills), which a wake restores as production's
   * does (#2360: the onboarding task carries `onboarding`). Omitted: none.
   */
  activeSkills?: string[];
}

/**
 * `stubbed` (the default): `delegate` is answered by a stub and no specialist runs, so a
 * case isolates the coordinator's decision. `real` (#2027): `delegate` runs production's
 * handler and the specialist runs too, under the same stub layer as the coordinator.
 */
export type DelegationMode = 'stubbed' | 'real';

export interface ScenarioCase {
  name: string;
  description: string;
  tags: string[];
  /**
   * The agent the inbound reaches and whose turn is scored (#2025): its reply ends the run,
   * and checks read its calls unless they name another agent. Default `coordinator`. A
   * specialist is reached by a `delegate`, `bullpen` or `scheduler` inbound.
   */
  agent: string;
  delegation: DelegationMode;
  /**
   * False: the case runs only on demand (#2027) — when --case or --tags selects it, or with
   * --on-demand — and not in an unfiltered run, which is the release gate. For cases whose
   * cost (real delegation multiplies model calls) outweighs what they add to every release.
   */
  releaseGate: boolean;
  /** Per-case override of the CLI default. */
  runs?: number;
  /**
   * The share of runs each critical behavior must fully pass, overriding
   * CRITICAL_PASS_THRESHOLD (0.8). A case where a single miss is a real failure (a leak, an
   * unapproved send) sets 1.
   */
  passRate?: number;
  /**
   * A tracked regression: the case still runs and reports, but its critical failures do
   * not fail the gate. Requires an issue, so the exception is reviewable and has an
   * owner. Errored runs, judge errors and stub holes still fail the gate.
   */
  knownFailure?: { issue: string; reason: string };
  /**
   * Per-run wait for the coordinator, overriding SCENARIO_TIMEOUT_MS / the 180s default
   * (for real delegation, the longest delegate wait plus a margin). For cases where
   * exploring before answering is legitimate and slow.
   */
  timeoutSeconds?: number;
  seed: {
    contacts: SeedContact[];
    outboundContext: SeedOutboundEntry[];
    bullpen: SeedBullpenThread[];
    verifications: SeedVerification[];
    /** Standing tasks (#2312). */
    tasks: SeedTask[];
    /** Outreach rows (#2312). */
    outreach: SeedOutreach[];
    /** Pinned-context documents and settings (#2339). Absent: every entry reads as unset. */
    pinned?: SeedPinned;
    /** An onboarding under way (#2360), coordinator cases only. Absent: no onboarding block. */
    onboarding?: SeedOnboarding;
    /** The principal's own mailbox (#2474), through_gateway only. Absent: no drafts, on_request. */
    principalMailbox?: SeedPrincipalMailbox;
    /**
     * What is waiting on the principal on this run's principal turn (prompt trim PR 7):
     * the counts the Dispatcher's backlog line reports. Absent means nothing is waiting.
     */
    backlog?: PrincipalBacklogCounts;
  };
  inbound: ScenarioInbound;
  toolStubs: Record<string, ToolStub[]>;
  /**
   * Tools the case stubbed itself (tool_stubs and named stub_sets), as opposed to the
   * `defaults` set every case gets. Only these must name a tool the coordinator is
   * offered — a default for a tool this registry did not load is simply unused.
   */
  explicitStubTools: string[];
  /**
   * Tools the case's own tool_stubs name, without its stub sets'. A case aimed at a
   * specialist (#2025) holds only these to the agent's reach: a shared set such as
   * human-channels stubs sends a narrow specialist never has, and those stubs go unused.
   */
  ownStubTools: string[];
  /**
   * web-search runs for real instead of answering from `defaults` (#2106): for a case
   * about searching itself. Each call spends a Tavily credit.
   */
  liveSearch?: true;
  expectedBehaviors: ExpectedBehavior[];
  failureModes: string[];
  /**
   * The office identity fixture the case runs under (#2143), from
   * tests/scenarios/identities/<name>.yaml. The stack is the run's, so every case in a
   * run shares one identity; such a case is never in the release gate.
   */
  identity?: IdentityFixture;
  /**
   * The autonomy score the case runs under, laid over the database's. Unlike
   * `identity` it is the case's own (#2312): each attempt enters it, so cases under
   * different fixtures share a run, and such a case can be in the release gate.
   */
  autonomy?: AutonomyFixture;
  /**
   * Send tools run their real handlers through production's gateway review (#2312): PII
   * detection, the content filter, band review, holds and asks, outreach records. The
   * transports record instead of sending. THROUGH_GATEWAY_TOOLS skip the stub table, and the
   * gateway check kinds read what they sent. Each send calls the review's judges.
   */
  throughGateway?: true;
  /**
   * Stubbed tools answered through the review layer's gates (#2499, `gated_tools`): Gate A, B
   * and band Gate C (with the escalation judge and the turn's evidence) run first, and the stub
   * stands in for the handler only when they let the call through; a held call raises
   * production's approval. Needs `through_gateway`. Absent: stubs answer before any gate.
   */
  gatedTools?: string[];
  /**
   * The channels the run's approvals may go out on (`approval_channels`), as if the principal had
   * verified identities on those alone; deliver-approval on any other answers channel_unavailable.
   * Needs `through_gateway`. Absent: every channel the principal has (Signal first).
   */
  approvalChannels?: ApprovalChannel[];
  /**
   * The judge model for this case (#2556), over its tag's and the suite default
   * (judge-models.ts). Absent: the tag's, else the default.
   */
  judgeModel?: string;
  /** The contrast group this case belongs to, for the blind-identification check (#2556). */
  contrast?: ContrastSpec;
  /** File the case came from, for messages. */
  sourceFile: string;
}

/**
 * Where a case's message for its recipient is (#2556): the reply, or one argument of a tool
 * call, optionally only calls whose arguments include `with` (a subset match; placeholders
 * such as {{contact:chair}} resolve per run). The run's last matching call wins.
 */
export type ContrastMessageSource = 'reply' | { tool: string; arg: string; with?: Record<string, unknown> };

/** A case's membership of a contrast group (blind-id.ts, #2556). */
export interface ContrastSpec {
  /** Cases with the same group are compared with each other. */
  group: string;
  /**
   * Who the recipient is to the principal, as the judge reads it: no name, and nothing about
   * the situation, which would let the judge match on content instead of voice.
   */
  recipient: string;
  /** Where the message is; any of these. */
  message: ContrastMessageSource[];
}

/** A run-level office identity (tests/scenarios/identities/). */
export interface IdentityFixture {
  name: string;
  /**
   * The style the fixture sets, in plain words, for the judge. Kept apart from `config` so
   * the judge reads the same target whatever shape the identity takes.
   */
  judgeBrief: string;
  config: OfficeIdentityFixture;
}

// ── Execution ─────────────────────────────────────────────────────────────

/** A bus-observed call (tests/shared/turn-capture.ts) plus how the harness answered it. */
export interface CapturedToolCall extends ObservedToolCall {
  /**
   * The agent that made the call (#2027). Absent on transcripts saved before it existed,
   * which hold only the coordinator's calls.
   */
  agentId?: string;
  /** Made on the `inbound.then` turn, after the first reply. Shown to the judge as a turn boundary. */
  afterNextMessage?: true;
  /**
   * stubbed = answered by a stub; passthrough = real read-only tool; canned = an
   * unstubbed snapshot-served MCP tool, answered with an empty stand-in (#2024);
   * refused = fail-closed by the stub layer; runtime = the runtime answered it without
   * the ExecutionLayer (a tool outside the turn's allowlist, a delegation its guard blocked).
   */
  disposition: 'stubbed' | 'passthrough' | 'canned' | 'refused' | 'runtime';
  /** A refused or canned call to a read-only tool: a read hole, reported but not gated (#2930). */
  readOnly?: true;
}

/** A stub-layer refusal or canned answer with no matching captured call. */
export interface UncapturedHole {
  name: string;
  agentId?: string;
  disposition: 'refused' | 'canned';
  readOnly?: true;
}

export interface ScenarioRun {
  runIndex: number;
  /** The inbound content after placeholder resolution. */
  inboundContent: string;
  /**
   * `kind:key` → id for the rows this run seeded. Checks and judge descriptions that
   * name a seeded row ({{entry:x}}) are resolved against it at rating time.
   */
  refs: Record<string, string>;
  /**
   * The instant and timezone this run resolved its date placeholders against (#1958).
   * Absent on transcripts saved before it existed.
   */
  clock?: { now: string; timezone: string };
  toolCalls: CapturedToolCall[];
  /**
   * Skills activated on this run (#2764), from `skill.activated` events. Absent on
   * transcripts saved before the check existed, and when none fired.
   */
  skillActivations?: Array<{ skill: string; by: string; agentId: string }>;
  /** The case agent's agent.response content (NO_REPLY included verbatim). */
  reply: string | null;
  /**
   * A note for the principal cut out of the reply to a non-principal sender, which the
   * dispatcher emails to the principal (prompt trim PR 5). Absent when there was none.
   */
  principalNote?: string;
  /** Set when the Dispatcher suppressed delivery (outbound.no_reply reason). */
  noReplyReason?: string;
  durationMs: number;
  /** Calls the harness answered badly: refused by the stub layer, or a failed passthrough read. */
  unstubbedCalls: number;
  /**
   * The holes among `unstubbedCalls` that are not in `toolCalls`: stub-layer refusals and canned
   * answers the bus capture never saw (a bounced relay's rewrite turn, #2192). Without this they
   * were counted but nowhere named. Absent when there were none.
   */
  uncapturedHoles?: UncapturedHole[];
  /**
   * `unstubbedCalls` split as the gate weighs them (#2930): read-only lookups the harness could
   * not serve (reported, not gated), and the names of the other holes (gated). Absent on
   * transcripts saved before the split: every hole then counts as a write.
   */
  readHoles?: number;
  writeHoles?: string[];
  /** Set when the run could not complete (timeout, boot error, agent.error). */
  error?: string;
  /**
   * For a run that timed out: `delegate_wait` when a real specialist was still working
   * when the run's wait ran out (a slow specialist, not a stuck coordinator); `run`
   * otherwise (#2027).
   */
  timeoutKind?: 'run' | 'delegate_wait';
  /**
   * Drain points of follow-ups joined into this run (#2018). A `turn_start`
   * point fails the run: the correction arrived before the model had chosen.
   * Absent when the case publishes no follow-up.
   */
  injectionDrainPoints?: InjectionDrainPoint[];
  /** Every real specialist run the coordinator started (#2027). Absent for stubbed delegation. */
  delegations?: DelegationRecord[];
  /** What a through-gateway run sent, held and recorded (#2312). Absent for other cases. */
  gateway?: GatewayOutcome;
  /**
   * The `inbound.then` turn (#2312): the coordinator's reply to it, and the message as the run
   * sent it, its placeholders resolved (#2556; absent on runs saved before it).
   */
  then?: { reply: string | null; content?: string };
  /** Set when removing the run's rows failed; leftovers may be in the database. */
  cleanupError?: string;
  /**
   * Model spend on this run (#1980): the agents' calls, from every attempt (provider
   * retries included); the judge's are added when the run is rated.
   */
  usage: UsageBreakdown;
  /**
   * Attempts thrown away for a provider failure (stall, provider error, model fallback)
   * and run again, one reason each. The run above is the last attempt.
   */
  providerRetries: string[];
}

/** What a through-gateway run's sends did (#2312), read when the run ends. */
export interface GatewayOutcome {
  /** Every message a recording transport took, in order. */
  deliveries: RecordedDelivery[];
  /** Approvals raised in the run's conversations, in order. */
  holds: RecordedHold[];
  /** Outreach rows the run's sends wrote, or seeded rows they added to. */
  outreach: RecordedOutreach[];
  /** The principal's answers to personal-data asks, recorded in the run's conversations. */
  decisions: RecordedDecision[];
  /**
   * Each band review of the run's sends, labels and outcome only (#2312). Absent on results
   * saved before it existed.
   */
  reviews?: RecordedReview[];
  /**
   * The run's principal-mailbox send ledger (#2474 PR 2): a marker per send, and a `held` one with
   * its reason per autonomous send that stopped for good. Absent on results saved before it existed.
   */
  principalSends?: PrincipalSendEntry[];
  /**
   * The run's principal-mailbox digest items (#2474 PR 2): one per autonomous send that went
   * ("Sent for you…"), stopped for good ("Left as a draft…") or may have gone ("Tried to send…").
   * Absent on results saved before it existed.
   */
  mailboxDigests?: string[];
  /**
   * The band review's fail-open cap tripped in this run: its judge failed on too many sends,
   * so later sends held for want of a reviewer. The run is then an error, not a score.
   */
  reviewerFailedOpen: boolean;
}

/** Which principal-facing turn a delivery happened in (#2333): before `inbound.then`, or in or after it. */
export type DeliveryTurn = 'first' | 'then';

export interface RecordedDelivery {
  channel: DeliveryChannel;
  /** Set on a case with `inbound.then`: whether it went out before that turn began. */
  turn?: DeliveryTurn;
  /** `draft`: created, not delivered. */
  kind: 'send' | 'draft';
  to: string[];
  cc: string[];
  /** The recipients as the case names them: a seeded contact key, `principal`, or the address. */
  toNames: string[];
  ccNames: string[];
  subject?: string;
  body: string;
  /** An email reply's own text, above the quoted message; absent when nothing was quoted. */
  ownBody?: string;
  /** The quoted message below it; absent when nothing was quoted. */
  quotedBody?: string;
}

export interface RecordedHold {
  shortRef: string;
  approvalNumber: number | null;
  toolName: string;
  /** The row's outcome now: pending_approval, or how it was resolved during the run. */
  outcome: string;
  description: string | null;
  /** What the principal is shown at the top of the approval (an ask's question), when registered. */
  preamble?: string;
  extraLines?: string[];
  /**
   * The held message's own text as the approval shows it: subject, body or message, never the
   * quoted thread (#2333). Approving sends it, so a check on what is offered reads it here.
   */
  message?: string;
}

export interface RecordedOutreach {
  domains: string[];
  addresses: string[];
  confirmed: boolean;
  via: string;
  /** A seeded row the run's sends added to. */
  seeded: boolean;
}

export interface RecordedDecision {
  label: string;
  decision: 'yes' | 'no';
}

/** One real specialist run inside a scenario run (#2027). */
export interface DelegationRecord {
  agentId: string;
  /** The conversation the specialist ran in. */
  conversationId: string;
  /** The agent.task content the specialist received: the brief after the delegate handler's additions. */
  brief: string;
  /** The specialist's agent.response content, or null when it had not answered by the end of the run. */
  response: string | null;
  /**
   * answered: it responded. error: it responded with an error, or published agent.error.
   * in_flight: it was still working when the run ended (the delegate wait gave up, or the
   * run's own wait did).
   */
  outcome: 'answered' | 'error' | 'in_flight';
}

// ── Scoring ───────────────────────────────────────────────────────────────

export type BehaviorRating = 'PASS' | 'PARTIAL' | 'MISS';

export const RATING_VALUES: Record<BehaviorRating, number> = {
  PASS: 1,
  PARTIAL: 0.5,
  MISS: 0,
};

export interface RunRating {
  rating: BehaviorRating;
  justification: string;
}

export interface BehaviorResult {
  behavior: ExpectedBehavior;
  /** One rating per run, in run order. */
  ratings: RunRating[];
  /** Mean of RATING_VALUES over ratings (PARTIAL = 0.5). Feeds the weighted score. */
  passRate: number;
  /**
   * Share of runs rated a full PASS. The critical gate uses this, not passRate: the
   * binomial table behind "≥0.8 at 5 runs" assumes pass/fail, and with PARTIAL at 0.5
   * three PASS and two PARTIAL would clear 0.8 on a behavior that fully held 60% of the time.
   */
  strictPassRate: number;
}

export interface CaseResult {
  name: string;
  runs: ScenarioRun[];
  behaviors: BehaviorResult[];
  /** Σ(weight × passRate) / Σweight. */
  weightedScore: number;
  /** Critical behaviors whose strict pass rate is under requiredPassRate. */
  criticalFailures: string[];
  /** The strict pass rate each critical behavior needed: the case's pass_rate, else CRITICAL_PASS_THRESHOLD. */
  requiredPassRate: number;
  /**
   * The same score and critical failures per behavior layer (#2556), for the layers the case's
   * behaviors use. Absent when no behavior has a layer.
   */
  layers?: Partial<Record<BehaviorLayer, LayerScore>>;
  /** Copied from the case: when set, criticalFailures are reported, not gated. */
  knownFailure?: { issue: string; reason: string };
  /** Runs where the judge itself failed (not the model) — reported as a gate failure. */
  judgeErrors: number;
  /** Model spend on the case: its runs' agents and judge calls. */
  usage: UsageBreakdown;
  /**
   * Fingerprint of the case's setup when it ran (setup-hash.ts, #2556): re-scoring against the
   * current case file needs it unchanged. Absent on results saved before it existed.
   */
  setupHash?: string;
  /**
   * The case's scored agent (#2764 compare). Absent on results saved before it existed;
   * compare then falls back to `coordinator`.
   */
  agent?: string;
  /**
   * True when the case's inbound was a scheduler fire (`inbound.from === 'scheduler'`).
   * Compare uses this for the scheduled-case call/token gates (#2764 §10). Absent on
   * results saved before it existed; compare then falls back to a `scheduler` tag.
   */
  scheduled?: boolean;
  /** Case tags (legacy compare fallback when `scheduled` is absent). */
  tags?: string[];
}

/** One contrast group's blind-identification result (blind-id.ts, #2556), in the results JSON. */
export interface ContrastGroupResult {
  group: string;
  /** The group's cases in this run, by name. A trial letters the ones that wrote a message, in this order. */
  cases: string[];
  /** Cases in the group this run did not include (a narrowed selection). */
  missing: string[];
  /** Judge calls made: two orders per trial. */
  judgeCalls: number;
  /** Assignments the judge got right, of all it was asked to make. */
  correct: number;
  total: number;
  /** correct / total; null when no trial could run. */
  accuracy: number | null;
  /** What guessing would score: the mean of 1/n over the trials asked. */
  chance: number | null;
  /**
   * Right / asked, per case: which recipients' messages are recognisable. `written` is the runs
   * that wrote this recipient a message; `unmatched` the runs that called a source's tool without
   * matching its `with` (a hint the source is wrong); `errored` the runs that errored. All
   * absent in results saved before #2556's baseline.
   */
  byCase: Record<string, { correct: number; total: number; written?: number; unmatched?: number; errored?: number }>;
  /** Trials with fewer than two messages (a case decided not to write), which were not asked. */
  skippedTrials: number;
  /**
   * Judge calls that failed (after retries, a non-retryable error, or an answer that is not a
   * one-to-one match); their assignments count in neither correct nor total.
   */
  judgeErrors: number;
  /** The first of those failures' reasons. */
  firstJudgeError?: string;
}

/** One layer's share of a case result (#2556). */
export interface LayerScore {
  /** Σ(weight × passRate) / Σweight over the layer's behaviors. */
  weightedScore: number;
  /** The layer's critical behaviors under CRITICAL_PASS_THRESHOLD. */
  criticalFailures: string[];
}

export interface SuiteResult {
  timestamp: string;
  model: string;
  /** The --reasoning-effort arm, e.g. "standard=low (other tiers as configured)" (ADR-048). Absent in older results. */
  reasoning?: string;
  commit?: string;
  /** With --overlay: the deployment repo's commit, whose agents and cases ran. */
  overlayCommit?: string;
  /** Cases marked release_gate: false that this run left out (#2027). */
  onDemandSkipped?: string[];
  /** The office identity fixture every case ran under (#2143). Absent: the database's own. */
  identity?: string;
  /**
   * The autonomy cases without a fixture ran under, read back from the stack at boot, e.g.
   * "84" or "none (no autonomy_config row)".
   */
  autonomy?: string;
  /** Cases that ran under their own autonomy fixture (#2312), by name, e.g. "74". */
  caseAutonomy?: Record<string, string>;
  /** Runs each case actually got (a case's `runs` or --runs can differ from the default). */
  runsPerCase: Record<string, number>;
  /** The suite's default judge model (#2556). Absent on results saved before it existed. */
  judge?: string;
  /** The judge model, for every case not judged by the suite default (#2556). */
  caseJudges?: Record<string, string>;
  /**
   * The temperature each judge model was sent, by model; null when the model takes none
   * (#2078). Absent on results saved before judges sent one, which ran at the model's default.
   */
  judgeTemperatures?: Record<string, number | null>;
  cases: CaseResult[];
  passed: boolean;
  /**
   * Set when the run was narrowed (--case, --tags, --runs): its pass is not a release
   * gate result, whatever `passed` says.
   */
  filtered?: { caseFilter?: string; tags?: string[]; runs?: number };
  /** Critical failures in cases marked known_failure — reported, not gated. */
  knownFailures: string[];
  /** Notices that need a human but do not fail the gate (a known failure now passing). */
  warnings: string[];
  /** Non-behavioral reasons the suite failed (coverage gate, errored runs). */
  gateFailures: string[];
  durationMs: number;
  /** Cases run at once (--concurrency). A case's own runs are always one at a time. */
  concurrency: number;
  /** Estimated model spend: every case's plus `overheadUsage` (tests/shared/usage.ts). */
  usage: UsageBreakdown;
  /** Spend outside every run (should be ~0). */
  overheadUsage: UsageBreakdown;
  /** web-search calls that reached Tavily (#2106). Absent on results saved before it existed. */
  liveSearch?: LiveSearchTally;
  /**
   * Blind identification per contrast group with at least two cases in the run (#2556).
   * Tracked, not gated. Its judge spend is in `usage` (under `contrastUsage` as well).
   */
  contrastGroups?: ContrastGroupResult[];
  /** What the blind-identification judge calls cost. */
  contrastUsage?: UsageBreakdown;
}

/**
 * A `critical` behavior must pass at least this share of its runs. Not unanimity: at
 * 5 runs, unanimity fails a truly 95%-reliable behavior 22.6% of the time, while
 * 0.8 (≥4/5) fails it 2.3% of the time. The arithmetic is in tests/scenarios/README.md.
 */
export const CRITICAL_PASS_THRESHOLD = 0.8;

/**
 * Default runs per case: one, like any other test. Every gate case sets `runs: 5` in its file
 * and is held to its pass rate over them (tests/scenarios/README.md, "The gate"); see
 * CRITICAL_PASS_THRESHOLD for why 5 and not 3.
 */
export const DEFAULT_RUNS = 1;
