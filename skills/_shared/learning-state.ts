// Config-store JSON accessors for the email-observation learning subsystem (#1438).
//
// The queue/status/guard machine-state that used to ride inside OKF markdown doc bodies
// (completion candidates, digest items, the voice proposal, the matched/asked guard sets) now
// lives here as whole-object JSON values under the `ceo_inbox` namespace. Removal = writing the
// map without the entry (no per-item tombstones, no regex parse). Prose evidence
// (pending-diffs.md), draft snapshots, and shadow docs stay in OKF (see ADR-029).

import type { ConfigStore } from '../../src/memory/config-store.js';
import type { Logger } from '../../src/logger.js';
import type { MatchConfidence } from './sent-observe-match.js';
import type { TaskChange } from './sent-observe-judge.js';
import { readScoped, writeScoped, scopedKey, type MailboxStateScope } from './mailbox-state.js';
import { toVoiceGuideEdit, type VoiceGuideEdit } from '../../src/writing-style/voice-guide-edits.js';

/** Same namespace as the watermark/idle-backoff/checkpoint/dismiss-cooldown keys. */
export const LEARNING_STATE_NAMESPACE = 'ceo_inbox';

// Per-mailbox keys (#2475, D8): the constants below name the PRE-#2475 global key. Pass a
// MailboxStateScope to a reader/writer to reach `sent_observe.<mailbox>.<name>` instead (the
// migrated mailbox falls back to the global key until migrateLearningKeys has moved it).
// Per mailbox (they hold message, draft or task ids tied to one grant): COMPLETION_CANDIDATES_KEY,
// MATCHED_DRAFT_IDS_KEY, ASKED_TASK_IDS_KEY, SETTLED_SENDS_KEY. Global (not grant-scoped): COMPLETION_DIGEST_KEY,
// COMPLETION_DIGEST_HIGH_WATER_KEY (task ids and a counter) and VOICE_PROPOSAL_KEY (`voice_learn.*`).
export const COMPLETION_CANDIDATES_KEY = 'sent_observe.completion_candidates';
export const COMPLETION_DIGEST_KEY = 'sent_observe.completion_digest';
/** Highest digest item number handed out since the digest was last empty (#2159 Phase 3). */
export const COMPLETION_DIGEST_HIGH_WATER_KEY = 'sent_observe.completion_digest_high_water';
export const VOICE_PROPOSAL_KEY = 'voice_learn.proposal';
export const MATCHED_DRAFT_IDS_KEY = 'sent_observe.matched_draft_ids';
export const ASKED_TASK_IDS_KEY = 'sent_observe.asked_task_ids';
/** Per mailbox (#2960): sends already judged, or already read for facts, with their sent date. */
export const SETTLED_SENDS_KEY = 'sent_observe.settled_sends';

/** A task-completion candidate queued by sent-observe, consumed by task-completion-from-sent. */
export interface CompletionCandidate {
  messageId: string;
  confidence: MatchConfidence;
  reason: string;
  sentAt: string;
  subject: string;
  recipients: string[];
  taskTitle: string;
  /** 'done' completes the task; 'changed' applies `change` to it (#2960). Absent reads as 'done', so
   *  candidates queued before the field existed stay readable. */
  kind?: 'done' | 'changed';
  /** The edit a 'changed' candidate applies. Always present on a stored 'changed' candidate. */
  change?: TaskChange;
}
/** Keyed by taskId — one open task has at most one live candidate, so re-adds are idempotent. */
export type CompletionCandidateMap = Record<string, CompletionCandidate>;

/**
 * Hygiene backstop for abandoned completion-digest items (#1936, carrying #1437).
 *
 * Must exceed the longest reasonable time a legitimately-pending undo/confirm item
 * may sit unactioned. A principal who simply has not gotten to the item must not lose it.
 * 90 days matches the evidence-doc retention window proposed in #1437: an item
 * untouched that long is stale. This is not a substitute for dismiss — dismiss is
 * how a declined undo leaves the map immediately.
 *
 * Applied only by callers that are already writing the map (task-completion-from-sent,
 * resolve-learning-digest). `readCompletionDigest` does not write: a read-only tool
 * must not gain a config write, and a hygiene write must not be able to fail the read
 * or clobber a concurrent digest update. `list-learning-digest` hides expired items
 * in the rendered view only.
 *
 * Entries with no `createdAt`, or a `createdAt` that is not a `Date.toISOString()`
 * instant, are never aged out. Pre-#1936 items are in that set, and task-completion
 * does not rewrite a task that is already done, so this backstop does not clear that
 * backlog. `dismiss_completion` does.
 */
export const COMPLETION_DIGEST_MAX_AGE_DAYS = 90;
const MS_PER_DAY = 86_400_000;
export const COMPLETION_DIGEST_MAX_AGE_MS = COMPLETION_DIGEST_MAX_AGE_DAYS * MS_PER_DAY;

/** An undo/confirm item shown in the learning digest. `taskId` is carried in the value so the
 *  render helpers (which take a flat array) keep emitting the reply-command per item unchanged.
 *  `createdAt` is optional so entries written before the field existed stay readable (#1936). */
export interface CompletionDigestItem {
  kind: 'undo' | 'confirm' | 'change-undo' | 'fact-conflict';
  taskId: string;
  taskTitle: string;
  note: string;
  /** `Date.toISOString()` instant the item was added. Absent on pre-#1936 entries. */
  createdAt?: string;
  /** The item's number in the notification ("confirm task 2"). Assigned by `assignDigestNumbers`, then
   *  stable for the item's life: resolving another item never renumbers it. Positive integer.
   *  Absent on entries written before numbering (#2159 Phase 3); readers number those on the fly. */
  n?: number;
  /** A 'change-undo' item: the task as it stood before the applied change (#2960). */
  before?: TaskSnapshot;
  /** A 'change-undo' item: the change that was applied. */
  after?: TaskChange;
  /** A 'change-undo' item: the send the change came from, so a retry of the same send keeps its snapshot
   *  but a later send with an equal patch does not. */
  messageId?: string;
}

/** A task's editable state captured before a sent-mail change is applied, so undo can restore it. */
export interface TaskSnapshot {
  status: string;
  description: string | null;
  dueAt: string | null;
  wakeAt: string | null;
  /** True when `wakeAt` was read (null then means no pending wake). Absent on items written before
   *  the flag: their null may mean "could not read", so undo never cancels a wake for them. */
  wakeAtKnown?: boolean;
}

/** `Date.toISOString()` form only. Bare `Date.parse` accepts `"0"` and `"2"` and
 *  lands them decades in the past, which would age out a junk clock. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The stored clock when it is a real `Date.toISOString()` instant; otherwise undefined. */
export function usableCompletionDigestCreatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}
export type CompletionDigestMap = Record<string, CompletionDigestItem>;

/** A pending writing-voice proposal: specific edits to the guide, not a whole guide (#2801). */
export interface VoiceGuideProposal {
  status: string;
  generatedAt: string;
  edits: VoiceGuideEdit[];
}

/** Parse a stored JSON value, treating unset/garbage as absent — data loss (a dropped item) is
 *  worse than over-retention, and a parse throw must never escape into a skill failure. A
 *  `null`/empty `raw` is NOT corruption (just "never written") and does not invoke `onCorrupt`;
 *  only an actual JSON.parse failure on a non-empty value does — that's a genuinely corrupt
 *  stored value silently degrading to empty, which callers should be able to observe/log. */
function parseJson<T>(raw: string | null, onCorrupt?: () => void): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    onCorrupt?.();
    return null;
  }
}

/** Top-level shape guard: distinguishes "a JSON object" from an array/primitive that parsed fine
 *  but is the wrong top-level shape (e.g. a map key that somehow got a `"[]"` written to it). */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Per-ENTRY validators for the map stores. A structurally-valid map can still hold a malformed
// value — `{"t1": {}}` or `{"t1": null}` — which is not merely wrong, it CRASHES the consumer:
// task-completion dereferences `candidate.recipients[0]`, and renderCompletionSection dereferences
// `item.kind`. The `execute()` wrapper catches the throw, but the whole run then fails on every
// invocation while the bad entry persists. These validate only the fields actually consumed and let
// the readers DROP a bad entry (keeping the good ones) at the read boundary, so one corrupt/skewed
// entry can't break the run — and the next write persists the cleaned map (self-healing). This is
// the persistence-boundary validation the repo guideline requires before casting to a typed shape.

/** A string that is a parseable ISO-8601 instant (what the judge and the task store exchange). */
function isIsoInstant(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) &&
    !Number.isNaN(Date.parse(v))
  );
}

/** A usable `TaskChange`: a plain object with at least one recognised, well-typed field. */
function isTaskChange(v: unknown): v is TaskChange {
  if (!isPlainObject(v)) return false;
  if (v.description !== undefined && (typeof v.description !== 'string' || v.description.trim() === '')) return false;
  if (v.dueAt !== undefined && v.dueAt !== null && !isIsoInstant(v.dueAt)) return false;
  if (v.wakeAt !== undefined && !isIsoInstant(v.wakeAt)) return false;
  if (v.status !== undefined && v.status !== 'cancelled') return false;
  return v.description !== undefined || v.dueAt !== undefined || v.wakeAt !== undefined || v.status !== undefined;
}

/** Copy only the recognised fields, so an unexpected stored key is not carried along. */
function copyTaskChange(c: TaskChange): TaskChange {
  const out: TaskChange = {};
  if (c.description !== undefined) out.description = c.description;
  if (c.dueAt !== undefined) out.dueAt = c.dueAt;
  if (c.wakeAt !== undefined) out.wakeAt = c.wakeAt;
  if (c.status !== undefined) out.status = c.status;
  return out;
}

function isTaskSnapshot(v: unknown): v is TaskSnapshot {
  return (
    isPlainObject(v) &&
    typeof v.status === 'string' &&
    (v.description === null || typeof v.description === 'string') &&
    (v.dueAt === null || isIsoInstant(v.dueAt)) &&
    (v.wakeAt === null || isIsoInstant(v.wakeAt)) &&
    (v.wakeAtKnown === undefined || typeof v.wakeAtKnown === 'boolean')
  );
}

function isCompletionCandidate(v: unknown): v is CompletionCandidate {
  return (
    isPlainObject(v) &&
    (v.kind === undefined || v.kind === 'done' || v.kind === 'changed') &&
    (v.kind !== 'changed' || isTaskChange(v.change)) &&
    typeof v.messageId === 'string' &&
    (v.confidence === 'high' || v.confidence === 'low') &&
    typeof v.reason === 'string' &&
    typeof v.sentAt === 'string' &&
    typeof v.subject === 'string' &&
    Array.isArray(v.recipients) &&
    v.recipients.every((r) => typeof r === 'string') &&
    typeof v.taskTitle === 'string'
  );
}

/** Stored shape before clock/number normalization. `createdAt` and `n` are unchecked here so a
 *  malformed one does not fail the predicate (dropping a pending item) and is not mutated in place. */
type StoredCompletionDigestItem = Omit<CompletionDigestItem, 'createdAt' | 'n'> & {
  createdAt?: unknown;
  n?: unknown;
};

/** A usable item number: a positive integer. Anything else is treated as unnumbered. */
function isItemNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isCompletionDigestItem(v: unknown): v is StoredCompletionDigestItem {
  return (
    isPlainObject(v) &&
    (v.kind === 'undo' || v.kind === 'confirm' || v.kind === 'change-undo' || v.kind === 'fact-conflict') &&
    typeof v.taskId === 'string' &&
    typeof v.taskTitle === 'string' &&
    typeof v.note === 'string' &&
    // A change-undo item cannot restore anything without both sides; on other kinds the fields
    // are optional but must be well-formed when present.
    (v.kind === 'change-undo' ? isTaskSnapshot(v.before) && isTaskChange(v.after) : true) &&
    (v.before === undefined || isTaskSnapshot(v.before)) &&
    (v.after === undefined || isTaskChange(v.after))
  );
}

/** Copy a validated entry. A present clock that is not a `Date.toISOString()` instant
 *  is omitted (the item stays, unaged) and reported via `badClock`. */
function copyCompletionDigestItem(raw: StoredCompletionDigestItem): { item: CompletionDigestItem; badClock: boolean } {
  const createdAt = usableCompletionDigestCreatedAt(raw.createdAt);
  const item: CompletionDigestItem = {
    kind: raw.kind,
    taskId: raw.taskId,
    taskTitle: raw.taskTitle,
    note: raw.note,
  };
  if (createdAt !== undefined) item.createdAt = createdAt;
  // A junk `n` is dropped (not the item): assignDigestNumbers hands the item a fresh number.
  if (isItemNumber(raw.n)) item.n = raw.n;
  if (raw.before !== undefined) {
    item.before = {
      status: raw.before.status,
      description: raw.before.description,
      dueAt: raw.before.dueAt,
      wakeAt: raw.before.wakeAt,
      ...(raw.before.wakeAtKnown !== undefined ? { wakeAtKnown: raw.before.wakeAtKnown } : {}),
    };
  }
  if (raw.after !== undefined) item.after = copyTaskChange(raw.after);
  if (typeof raw.messageId === 'string') item.messageId = raw.messageId;
  return { item, badClock: raw.createdAt !== undefined && createdAt === undefined };
}

/** True only when `createdAt` is a `Date.toISOString()` instant strictly older than
 *  the max age. Missing or non-ISO clocks are not expired: those entries have no
 *  trustworthy clock, and sweeping them would delete a pending item the principal may
 *  still act on (#1437). */
export function isCompletionDigestItemExpired(
  item: CompletionDigestItem,
  nowMs: number = Date.now(),
): boolean {
  const createdAt = usableCompletionDigestCreatedAt(item.createdAt);
  if (createdAt === undefined) return false;
  return nowMs - Date.parse(createdAt) > COMPLETION_DIGEST_MAX_AGE_MS;
}

/** Drop items past the age backstop. Returns the same map when nothing expired.
 *  When a caller passes `log` and something is dropped, records a PII-safe count
 *  by kind — no task ids or titles. View-only callers omit `log`; a hidden item
 *  has not been deleted. */
export function pruneExpiredCompletionDigest(
  map: CompletionDigestMap,
  nowMs: number = Date.now(),
  log?: Logger,
): CompletionDigestMap {
  const expiredIds: string[] = [];
  let undo = 0;
  let confirm = 0;
  let factConflict = 0;
  for (const [id, item] of Object.entries(map)) {
    if (!isCompletionDigestItemExpired(item, nowMs)) continue;
    expiredIds.push(id);
    if (item.kind === 'undo' || item.kind === 'change-undo') undo += 1;
    else if (item.kind === 'fact-conflict') factConflict += 1;
    else confirm += 1;
  }
  if (expiredIds.length === 0) return map;
  const out: CompletionDigestMap = { ...map };
  for (const id of expiredIds) delete out[id];
  log?.info(
    { key: COMPLETION_DIGEST_KEY, pruned: expiredIds.length, undo, confirm, factConflict },
    'learning-state: pruned expired completion-digest items past the 90-day backstop',
  );
  return out;
}

/** Keep only entries whose value passes `isValid`; drop the rest, logging a PII-safe count (never
 *  the dropped content) when anything was dropped. `parsed` is a confirmed plain object. */
function filterValidEntries<V>(
  parsed: Record<string, unknown>,
  key: string,
  isValid: (v: unknown) => v is V,
  log?: Logger,
): Record<string, V> {
  const out: Record<string, V> = {};
  let dropped = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (isValid(v)) out[k] = v;
    else dropped += 1;
  }
  if (dropped > 0) {
    log?.warn(
      { key, dropped },
      'learning-state: dropped malformed entries from a stored map — treating them as absent',
    );
  }
  return out;
}

/** Build the onCorrupt callback shared by every read accessor below: logs a warning (only when a
 *  logger was supplied — the param is optional so callers/tests without a ctx.log still compile)
 *  identifying the key and the raw value's length, without dumping the value's actual content —
 *  which can carry PII (recipient addresses, subjects, task titles, proposal text) — into logs. */
function corruptionLogger(key: string, raw: string, log?: Logger): () => void {
  return () =>
    log?.warn(
      { key, rawLength: raw.length },
      'learning-state: stored value failed to parse — treating as empty',
    );
}

/**
 * The candidate queue, with `corrupt` true when the stored value does not parse or is not an object
 * (logged at warn, length only). Callers that write the queue back, or report on it, must check
 * `corrupt`: reading it as empty would let a merge write erase every queued candidate. A malformed
 * entry inside a good map is dropped on its own (and logged), not reported as corruption.
 */
export async function readCompletionCandidatesChecked(
  store: ConfigStore,
  log?: Logger,
  scope?: MailboxStateScope,
): Promise<{ map: CompletionCandidateMap; corrupt: boolean }> {
  const key = scopedKey(scope, COMPLETION_CANDIDATES_KEY);
  const raw = await readScoped(store, scope, COMPLETION_CANDIDATES_KEY);
  const parsed = parseJson<unknown>(raw, raw ? corruptionLogger(key, raw, log) : undefined);
  if (parsed === null) return { map: {}, corrupt: !!raw };
  if (!isPlainObject(parsed)) {
    corruptionLogger(key, raw!, log)();
    return { map: {}, corrupt: true };
  }
  const valid = filterValidEntries(parsed, key, isCompletionCandidate, log);
  // Normalize: an absent kind reads as 'done', and a 'changed' candidate's change is copied clean.
  const map: CompletionCandidateMap = {};
  for (const [taskId, c] of Object.entries(valid)) {
    map[taskId] =
      c.kind === 'changed' && c.change
        ? { ...c, kind: 'changed', change: copyTaskChange(c.change) }
        : { ...c, kind: 'done' };
  }
  return { map, corrupt: false };
}

/** The candidate queue; a corrupt stored value reads as empty (see readCompletionCandidatesChecked). */
export async function readCompletionCandidates(
  store: ConfigStore,
  log?: Logger,
  scope?: MailboxStateScope,
): Promise<CompletionCandidateMap> {
  return (await readCompletionCandidatesChecked(store, log, scope)).map;
}
export async function writeCompletionCandidates(
  store: ConfigStore,
  map: CompletionCandidateMap,
  scope?: MailboxStateScope,
): Promise<boolean> {
  return (await writeScoped(store, scope, COMPLETION_CANDIDATES_KEY, JSON.stringify(map))).stored;
}

export async function readCompletionDigest(store: ConfigStore, log?: Logger): Promise<CompletionDigestMap> {
  const raw = await store.get(LEARNING_STATE_NAMESPACE, COMPLETION_DIGEST_KEY);
  const parsed = parseJson<unknown>(raw, raw ? corruptionLogger(COMPLETION_DIGEST_KEY, raw, log) : undefined);
  if (parsed === null) return {};
  if (!isPlainObject(parsed)) {
    corruptionLogger(COMPLETION_DIGEST_KEY, raw!, log)();
    return {};
  }
  const validated = filterValidEntries(parsed, COMPLETION_DIGEST_KEY, isCompletionDigestItem, log);
  // Copy so the predicate stays pure and a bad clock is not deleted from the parsed
  // object. This read does not write: ageing is the caller's write, and a hygiene
  // write here would erase malformed siblings and race the durable-undo update.
  const map: CompletionDigestMap = {};
  let badClocks = 0;
  for (const [id, entry] of Object.entries(validated)) {
    const copied = copyCompletionDigestItem(entry);
    map[id] = copied.item;
    if (copied.badClock) badClocks += 1;
  }
  if (badClocks > 0) {
    log?.warn(
      { key: COMPLETION_DIGEST_KEY, badClocks },
      'learning-state: completion-digest entries have a createdAt that is not an ISO-8601 instant — leaving them unaged',
    );
  }
  return map;
}
export async function writeCompletionDigest(store: ConfigStore, map: CompletionDigestMap): Promise<boolean> {
  return (await store.set(LEARNING_STATE_NAMESPACE, COMPLETION_DIGEST_KEY, JSON.stringify(map))).stored;
}

/**
 * The digest's number high-water mark: the highest item number handed out since the digest was last
 * empty. Without it, resolving the top item ("confirm task 3" with 1-3 live) would free 3 for the
 * next new item. Absent reads 0; anything but a non-negative integer reads 0 with a warning, which
 * degrades to numbering above the live max only.
 */
export async function readDigestHighWater(store: ConfigStore, log?: Logger): Promise<number> {
  const raw = await store.get(LEARNING_STATE_NAMESPACE, COMPLETION_DIGEST_HIGH_WATER_KEY);
  if (!raw) return 0;
  const onCorrupt = corruptionLogger(COMPLETION_DIGEST_HIGH_WATER_KEY, raw, log);
  const parsed = parseJson<unknown>(raw, onCorrupt);
  if (parsed === null) return 0;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0) {
    onCorrupt();
    return 0;
  }
  return parsed;
}
export async function writeDigestHighWater(store: ConfigStore, n: number): Promise<boolean> {
  return (await store.set(LEARNING_STATE_NAMESPACE, COMPLETION_DIGEST_HIGH_WATER_KEY, JSON.stringify(n))).stored;
}

/** The highest item number in a numbered digest map, 0 when it holds none. */
export function maxDigestNumber(map: CompletionDigestMap): number {
  return Math.max(0, ...Object.values(map).map((i) => i.n ?? 0));
}

/**
 * Read the digest numbered the one way the writer, `list-learning-digest` and
 * `resolve-learning-digest` all number it, so the principal sees and replies with the same numbers
 * every path derives. An empty digest restarts numbering, so its mark is reported as 0 (unread).
 */
export async function readNumberedCompletionDigest(
  store: ConfigStore,
  log?: Logger,
): Promise<{ map: CompletionDigestMap; highWater: number }> {
  const stored = await readCompletionDigest(store, log);
  const highWater = Object.keys(stored).length === 0 ? 0 : await readDigestHighWater(store, log);
  return { map: assignDigestNumbers(stored, highWater), highWater };
}

export async function readVoiceProposal(store: ConfigStore, log?: Logger): Promise<VoiceGuideProposal | null> {
  const raw = await store.get(LEARNING_STATE_NAMESPACE, VOICE_PROPOSAL_KEY);
  const parsed = parseJson<unknown>(raw, raw ? corruptionLogger(VOICE_PROPOSAL_KEY, raw, log) : undefined);
  if (parsed === null) return null;
  // A proposal from before #2801 holds a whole rewritten guide, which approval no longer applies.
  // Drop it by name rather than as corruption.
  if (isPlainObject(parsed) && typeof parsed.guide === 'string' && !('edits' in parsed)) {
    log?.warn({ key: VOICE_PROPOSAL_KEY }, 'learning-state: discarding a pre-#2801 full-guide voice proposal');
    return null;
  }
  // Validate every field of the (small, fixed) proposal contract, not just the consumed ones: our
  // writer always emits all three, so a proposal missing one is genuinely malformed — dropping it
  // is safer than casting an incomplete object.
  const edits = isPlainObject(parsed) && Array.isArray(parsed.edits) ? parsed.edits.map(toVoiceGuideEdit) : null;
  if (
    !isPlainObject(parsed) ||
    typeof parsed.status !== 'string' ||
    typeof parsed.generatedAt !== 'string' ||
    edits === null ||
    edits.length === 0 ||
    edits.some((e) => e === null)
  ) {
    corruptionLogger(VOICE_PROPOSAL_KEY, raw!, log)();
    return null;
  }
  return { status: parsed.status, generatedAt: parsed.generatedAt, edits: edits as VoiceGuideEdit[] };
}
export async function writeVoiceProposal(store: ConfigStore, proposal: VoiceGuideProposal | null): Promise<boolean> {
  return (await store.set(LEARNING_STATE_NAMESPACE, VOICE_PROPOSAL_KEY, JSON.stringify(proposal))).stored;
}

export async function readIdSet(store: ConfigStore, key: string, log?: Logger, scope?: MailboxStateScope): Promise<Set<string>> {
  const raw = await readScoped(store, scope, key);
  const stateKey = scopedKey(scope, key);
  const parsed = parseJson<unknown>(raw, raw ? corruptionLogger(stateKey, raw, log) : undefined);
  if (parsed !== null && !Array.isArray(parsed)) {
    // Parsed fine but the wrong top-level shape (e.g. a map object stored under an id-set key) —
    // route through the same corruption logger so this isn't a silent empty-set degrade.
    corruptionLogger(stateKey, raw!, log)();
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set(); // null/unset — absence, not corruption
  // Validate every MEMBER is a string, not just that the top level is an array. A non-string member
  // (e.g. `[42]` or `["t1", null]`) wouldn't throw — it'd silently sit in the Set and bypass the
  // guard, since `set.has("42")` never matches the numeric `42`. Drop non-strings, logging a
  // PII-safe count, so a corrupt/skewed member can't quietly defeat an idempotency guard.
  const valid = parsed.filter((v): v is string => typeof v === 'string');
  if (valid.length !== parsed.length) {
    log?.warn(
      { key: stateKey, dropped: parsed.length - valid.length },
      'learning-state: dropped non-string entries from a stored id set — treating them as absent',
    );
  }
  return new Set(valid);
}
export async function writeIdSet(store: ConfigStore, key: string, ids: Set<string>, scope?: MailboxStateScope): Promise<boolean> {
  return (await writeScoped(store, scope, key, JSON.stringify([...ids]))).stored;
}

/**
 * A send sent-observe has finished with (#2960): `judged` once its sent-judge verdicts are durable
 * (queued or none), `facts` once its facts are stored. A held watermark re-reads the send, and by
 * then its candidate may be consumed and its task closed, so without this record it would be judged
 * again without its own task (and a related task could get a confident wrong verdict) and its facts
 * re-extracted. `sentAt` (Unix seconds) lets the writer prune once the watermark has passed it.
 */
export interface SettledSend {
  sentAt: number;
  judged?: true;
  facts?: true;
}
export type SettledSendMap = Record<string, SettledSend>;

function isSettledSend(v: unknown): v is SettledSend {
  return (
    isPlainObject(v) &&
    typeof v.sentAt === 'number' &&
    Number.isFinite(v.sentAt) &&
    (v.judged === undefined || v.judged === true) &&
    (v.facts === undefined || v.facts === true)
  );
}

/**
 * Strict read: `corrupt` is true (after a warning naming the key and length only) when the stored
 * value does not parse, is not an object, or holds any malformed entry. The caller fails closed on
 * it: a lost entry would let a settled send be judged again. Unset reads as an empty map.
 */
export async function readSettledSends(
  store: ConfigStore,
  log?: Logger,
  scope?: MailboxStateScope,
): Promise<{ map: SettledSendMap; corrupt: boolean }> {
  const key = scopedKey(scope, SETTLED_SENDS_KEY);
  const raw = await readScoped(store, scope, SETTLED_SENDS_KEY);
  if (!raw) return { map: {}, corrupt: false };
  const report = corruptionLogger(key, raw, log);
  const parsed = parseJson<unknown>(raw, report);
  if (parsed === null) return { map: {}, corrupt: true };
  if (!isPlainObject(parsed) || !Object.values(parsed).every(isSettledSend)) {
    report();
    return { map: {}, corrupt: true };
  }
  const map: SettledSendMap = {};
  for (const [id, v] of Object.entries(parsed as Record<string, SettledSend>)) {
    map[id] = { sentAt: v.sentAt, ...(v.judged ? { judged: true } : {}), ...(v.facts ? { facts: true } : {}) };
  }
  return { map, corrupt: false };
}
export async function writeSettledSends(store: ConfigStore, map: SettledSendMap, scope?: MailboxStateScope): Promise<boolean> {
  return (await writeScoped(store, scope, SETTLED_SENDS_KEY, JSON.stringify(map))).stored;
}

/**
 * Give every digest item a stable number so the principal can reply "confirm task 2" instead of quoting
 * a task id (#2159 Phase 3). Pure: returns a new map, the input is untouched.
 *
 * - An item that already has a valid number keeps it, so resolving one item never shifts the others.
 * - An unnumbered item takes max(live numbers, highWater) + 1, never a number a resolved item held:
 *   a stale "confirm task 2" from an older notification must not land on a newer item 2 and act on
 *   the wrong task. `highWater` (readDigestHighWater) covers the resolved top item, which the live
 *   max alone would hand out again. Numbers restart at 1 only when the digest is empty: the writer
 *   then passes 0.
 * - Unnumbered items are numbered in `createdAt` order (no usable clock sorts last), then by key,
 *   so the legacy backlog numbers deterministically: the writer, `list-learning-digest` and
 *   `resolve-learning-digest` all derive the same numbers from the same map until a write persists them.
 * - A duplicate or invalid stored number is treated as unnumbered (the earlier item in that same
 *   order keeps a contested number), so two items can never answer to one number.
 *
 * Callers that prune expired items should number BEFORE pruning, so the numbers the principal was
 * shown do not shift because an aged-out sibling disappeared from the map.
 */
export function assignDigestNumbers(map: CompletionDigestMap, highWater = 0): CompletionDigestMap {
  const ordered = Object.entries(map).sort(([ka, a], [kb, b]) => {
    const ta = usableCompletionDigestCreatedAt(a.createdAt);
    const tb = usableCompletionDigestCreatedAt(b.createdAt);
    if (ta !== undefined && tb !== undefined && ta !== tb) return ta < tb ? -1 : 1;
    if (ta !== undefined && tb === undefined) return -1;
    if (ta === undefined && tb !== undefined) return 1;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const numberOf = new Map<string, number>();
  const taken = new Set<number>();
  for (const [key, item] of ordered) {
    if (isItemNumber(item.n) && !taken.has(item.n)) {
      numberOf.set(key, item.n);
      taken.add(item.n);
    }
  }
  let next = Math.max(highWater, ...taken) + 1;
  for (const [key] of ordered) {
    if (numberOf.has(key)) continue;
    numberOf.set(key, next);
    next += 1;
  }

  // Rebuild in the input's key order: digestMapToItems preserves insertion order for rendering.
  const out: CompletionDigestMap = {};
  for (const [key, item] of Object.entries(map)) {
    out[key] = { ...item, n: numberOf.get(key)! };
  }
  return out;
}

/** Flatten the digest map to the array the render helpers consume, preserving insertion order. */
export function digestMapToItems(map: CompletionDigestMap): CompletionDigestItem[] {
  return Object.values(map);
}

/** Human note for an auto-completed task's undo affordance. Verbatim to the pre-migration
 *  formatUndoNote copy so the digest UX is byte-identical. */
export function composeUndoNote(params: { taskTitle: string; recipient: string; sentAt: string }): string {
  const when = params.sentAt ? ` (${params.sentAt.slice(0, 10)})` : '';
  return `Marked *${params.taskTitle}* done — you emailed ${params.recipient}${when}. Undo?`;
}

/** Human note for a confirm-in-digest item. The default wording is unchanged from the pre-migration formatConfirmNote copy. */
export function composeConfirmNote(params: { taskTitle: string; recipient: string; reason?: string }): string {
  // A draft the task waited on left Drafts without a matching send (#2920): sent long ago, or deleted.
  if (params.reason === 'draft-gone') {
    return `A draft for *${params.taskTitle}* is no longer in your Drafts. Is the task done, or dropped?`;
  }
  return `Did emailing ${params.recipient} complete *${params.taskTitle}*?`;
}
