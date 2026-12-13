// ceo-inbox-sent-observe — Sent-folder poll (run by the inbox heartbeat) for voice learning + task completion (#1422).
//
// Watermarked like the inbound email poll. Self-throttles via last_run_found_nothing_at
// (t2125 pattern). Capture/match failures on individual messages log and continue.
//
// One job, one loop over the live mailboxes (#2475, D8). Each mailbox has its own watermark, idle
// backoff, backfill and held-since keys and its own matched-draft / asked-task / completion-candidate
// state (`sent_observe.<mailbox>.<name>`; the constants below name the pre-#2475 global keys, which
// mailbox-state.ts maps per scope). A mailbox whose run fails is logged grant-safely, leaves its own
// state untouched and does not stop the others. Draft snapshots, shadows and send-ledger entries are
// matched within their mailbox only; one with no mailbox belongs to the migrated mailbox.

import { DateTime } from 'luxon';
import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { mailboxClient, readMailboxInput, type MailboxClient } from '../../../_shared/principal-mailbox-client.js';
import { grantSafeErrorFields, mayCarryGrantId } from '../../../../src/principal-mailboxes/error-fields.js';
import {
  liveMailboxScopes,
  readScoped,
  writeScoped,
  recordBelongsTo,
  type MailboxStateScope,
} from '../../../_shared/mailbox-state.js';
import {
  htmlToPlainText,
  type NylasMessageSummary,
} from '../../../_shared/ceo-nylas-client.js';
import { ConfigStore } from '../../../../src/memory/config-store.js';
import { SENT_OBSERVE_FAILED_RUNS_LIMIT, sentObserveFailedRunsKey } from '../../../../src/principal-mailboxes/state-keys.js';
import {
  VOICE_LEARNING_DOC_TYPE,
  VOICE_LEARNING_SCRATCH_PREFIX,
} from '../../../_shared/voice-learning-capture.js';
import {
  formatDiffBlock,
  isCuriaSend,
  matchDraftToSent,
  matchTasksByRef,
  matchTasksToSent,
  trimEvidenceDoc,
  type DraftSnapshotLike,
} from '../../../_shared/sent-observe-match.js';
import {
  MAX_JUDGE_SENDS,
  MAX_JUDGE_TASKS,
  JUDGE_SEND_CHUNK,
  SEND_TEXT_BUDGET,
  buildSentJudgePrompt,
  parseSentJudge,
  redactSecrets,
  safeSlice,
  textClipped,
  type JudgeTask,
  type JudgeVerdict,
} from '../../../_shared/sent-observe-judge.js';
import {
  FACT_SEND_CHUNK,
  buildSentFactsPrompt,
  parseSentFacts,
  type FactSend,
  type SentFact,
} from '../../../_shared/sent-observe-facts.js';
import { storeSentFacts, type FactStoreOutcome } from '../../../_shared/sent-observe-fact-store.js';
import { htmlScanCut, ownText, stripQuotedText } from '../../../../src/onboarding/deep-dive/voice-sample.js';
import { ACTIVE_TASK_STATUSES, type TaskRef } from '../../../../src/db/task-refs.js';
import { nylasStatus } from '../../../../src/channels/email/nylas-message-id.js';
import {
  parseShadowDoc,
  buildShadowJudgePrompt,
  parseShadowJudgeResult,
  SHADOW_SCRATCH_PREFIX,
  shadowDraftPath,
  type ShadowJudgePair,
  type ShadowSnapshot,
} from '../../../_shared/shadow-draft.js';
import {
  PRINCIPAL_SEND_LEDGER_PREFIX,
  parseLedgerDoc,
  type PrincipalSendEntry,
} from '../../../../src/skills/principal-send/send-ledger.js';
import {
  readCompletionCandidatesChecked,
  writeCompletionCandidates,
  readSettledSends,
  writeSettledSends,
  readIdSet,
  writeIdSet,
  readNumberedCompletionDigest,
  writeCompletionDigest,
  writeDigestHighWater,
  assignDigestNumbers,
  maxDigestNumber,
  pruneExpiredCompletionDigest,
  usableCompletionDigestCreatedAt,
  ASKED_TASK_IDS_KEY,
  MATCHED_DRAFT_IDS_KEY,
  COMPLETION_CANDIDATES_KEY,
  SETTLED_SENDS_KEY,
  type CompletionCandidateMap,
  type SettledSendMap,
  type CompletionCandidate,
  type CompletionDigestMap,
} from '../../../_shared/learning-state.js';
import { NO_PRINCIPAL_MAILBOX_MESSAGE } from '../../../../src/principal-mailboxes/types.js';

export const CONFIG_NAMESPACE = 'ceo_inbox';
export const WATERMARK_KEY = 'sent_observe.last_seen_at';
export const IDLE_BACKOFF_KEY = 'sent_observe.last_run_found_nothing_at';
/** Descending `received_before` ceiling for an in-progress oldest-first backlog drain (#1431). A
 *  value > EPOCH means a drain is underway; it walks down toward WATERMARK across successive runs.
 *  See the watermark/backfill state machine defined by the state-key constants below. */
export const BACKFILL_BEFORE_KEY = 'sent_observe.backfill_before';
/** Newest message date captured when a >SENT_MAX_SCAN backlog was first detected (#1431). The
 *  watermark jumps to backfill_target + 1 only once the drain reaches its oldest sub-window, so the
 *  watermark never sits above an un-drained message. */
export const BACKFILL_TARGET_KEY = 'sent_observe.backfill_target';
/** When the current run of consecutive watermark holds began (ms epoch), or EPOCH when the last
 *  run advanced (#2191). The watermark itself can't measure a hold: it stays fixed on idle days
 *  and for the whole of a backfill drain, by design. */
export const HELD_SINCE_KEY = 'sent_observe.held_since';
export const PENDING_DIFFS_PATH = `${VOICE_LEARNING_SCRATCH_PREFIX}/pending-diffs.md`;
export const PENDING_DIFFS_TYPE = 'voice-pending-diffs';

/** Calendar-time retention bound for the rolling evidence docs (pending-diffs.md /
 *  pending-completions.md), per ADR-029: their sensitive full email bodies must not be retained
 *  indefinitely. 90 days comfortably exceeds the weekly voice-learn window (MAX_PAIRS=40) and the
 *  daily task-completion cadence, so no still-useful evidence is trimmed early. Doubles as the
 *  `ttl_days` frontmatter backstop so a doc that STOPS being appended still ages out via the
 *  idle-TTL sweep (purgeExpiredScratch). */
export const EVIDENCE_RETENTION_DAYS = 90;

/** Idle backoff when a run finds nothing — 2 hours (t2125 pattern). */
const IDLE_BACKOFF_MS = 2 * 60 * 60 * 1000;

/** Most task-referenced drafts checked for deletion per run (#2920): one Nylas read each. */
export const MAX_DRAFT_CHECKS = 50;
/** Draft reads in flight at once, so 50 checks don't burst the provider's rate limit. */
const DRAFT_CHECK_BATCH = 10;

/** The tag on Curia's own tasks that chase someone for a reply. Of Curia's tasks, only these are
 *  judged against sent mail (#2960): its other tasks are bookkeeping a sent email doesn't settle. */
export const CURIA_FOLLOW_UP_TAG = 'inbox-follow-up';

/**
 * Oldest send the judge and the facts step read (#2960). Curia's own sends are told apart by the
 * principal-send ledger, whose markers live in /scratch and keep themselves
 * PRINCIPAL_SEND_MARKER_TTL_DAYS (14), whatever `documentWorkspace.scratchTtlDays` says. Past that
 * a Curia send would look like the principal's, so older sends (a long hold, a backfill) are
 * skipped, well inside the retention. Markers written before that field existed keep the
 * configured TTL. Voice and shadow are unaffected.
 */
export const MAX_LEARN_SEND_AGE_SEC = 6 * 86_400;

/** Longest candidate reason stored (`judge:<verdict>: <model reason>`). */
const MAX_CANDIDATE_REASON = 200;

/**
 * Time kept back from the tool's deadline for the steps after the sent judge and the draft
 * reads (candidates, guards, watermark), so a stalled provider cannot leave them unwritten.
 */
const PERSIST_RESERVE_MS = 15_000;

/** Time kept back from the tool deadline for the gone-draft cleanup, so it stops before the execution layer's own timeout fires. */
const GONE_CLEANUP_RESERVE_MS = 1_000;

/**
 * Ids of the tasks this send came from (it paired with one of their drafts, `draftId`) that still
 * reference another draft not seen sent. Tasks this send did not come from are never held back.
 */
function tasksWaitingOnOtherDraft(
  tasks: ReadonlyArray<{ id: string; refs: readonly TaskRef[] }>,
  draftId: string | null,
  sentDraftIds: ReadonlySet<string>,
): Set<string> {
  if (!draftId) return new Set();
  return new Set(
    tasks
      .filter((t) => t.refs.some((r) => r.kind === 'draft' && r.id === draftId))
      .filter((t) => t.refs.some((r) => r.kind === 'draft' && r.id !== draftId && !sentDraftIds.has(r.id)))
      .map((t) => t.id),
  );
}

/**
 * Cut a flattened snippet where a quoted or forwarded earlier message starts; stripQuotedText only sees
 * line-anchored markers. Same marker set: "On … wrote:", Original Message / Forwarded message dashes,
 * and an Outlook "From: … Sent:" or "From: … Date:" header.
 */
const INLINE_QUOTE_START =
  /(?:^|\s)On\s.{0,300}?wrote:|-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}|(?:^|\s)From:\s.{0,300}?\s(?:Sent|Date):/i;
function cutInlineQuote(snippet: string): string {
  const at = snippet.search(INLINE_QUOTE_START);
  return at < 0 ? snippet : snippet.slice(0, at);
}

/** Attachment names the judge sees per send, and the longest name kept. Metadata only: no file is fetched. */
const MAX_JUDGE_ATTACHMENTS = 5;
const MAX_ATTACHMENT_NAME = 80;

/** The file names of a fetched send's non-inline attachments, bounded; a message with none gives []. */
function attachmentNames(full: { attachments?: ReadonlyArray<{ filename: string }> }): string[] {
  const list = Array.isArray(full.attachments) ? full.attachments : [];
  return list.slice(0, MAX_JUDGE_ATTACHMENTS).map((a) => safeSlice(String(a.filename ?? ''), MAX_ATTACHMENT_NAME));
}

/** A stored due date as an ISO instant in the principal's timezone (the model reads local wall-clock
 *  digits correctly; it does not convert from UTC reliably), or null when unset or unparseable. */
function isoOrNull(value: string | null, timezone: string): string | null {
  if (value === null) return null;
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) return null;
  return DateTime.fromMillis(ms, { zone: timezone }).toISO() ?? new Date(ms).toISOString();
}

/** A sent message's text twice: the whole body as plain text (draft diffs, shadow reconcile) and
 *  only what the principal wrote (judge, facts). The snippet stands in only for an empty body: a
 *  body that is all quote has no text of the principal's, and its snippet would be the quote. */
function bodyTexts(
  full: { body: string; snippet?: string; attachments?: ReadonlyArray<{ filename: string }> },
  fallback: string,
): { plain: string; own: string; attachments: string[]; scanCut: boolean } {
  const attachments = attachmentNames(full);
  if (full.body.trim() === '') {
    const snippet = full.snippet || fallback;
    // A snippet is one flattened line, so a quote is also cut at its inline marker.
    return { plain: snippet, own: cutInlineQuote(stripQuotedText(snippet)), attachments, scanCut: false };
  }
  return {
    plain: htmlToPlainText(full.body) || full.snippet || fallback,
    own: cutInlineQuote(ownText(full.body)),
    attachments,
    // Cut at the HTML scan cap: `own` is only the start, so no verdict or fact may rest on it.
    scanCut: htmlScanCut(full.body),
  };
}

/** The last progress note's text, or null. */
function lastNoteOf(progress: Record<string, unknown>): string | null {
  const notes = progress.notes;
  if (!Array.isArray(notes) || notes.length === 0) return null;
  const last = notes[notes.length - 1] as { note?: unknown } | null;
  return typeof last?.note === 'string' ? last.note : null;
}

/** Most shadow pairs judged per run. Overflow pairs stay unreconciled and retry next run. */
export const MAX_JUDGE_PAIRS = 40;

/** Pairs per judge call (#2191). Each chunk is parsed all-or-nothing on its own, so one bad
 *  response holds back at most this many pairs. A single 40-pair call with a 1500-token cap
 *  truncated every day from 2026-09-17: the standard-tier model spends output tokens on
 *  reasoning, the strict parse rejected the cut-off JSON, the watermark held, and the next run
 *  retried the same oversized batch. Small chunks shrink the retry set as chunks land. */
export const JUDGE_CHUNK_SIZE = 8;

/** A watermark held longer than this logs at error, not warn (#2191). The cron is daily, so
 *  this is about three consecutive failed runs. */
const HELD_WATERMARK_ERROR_DAYS = 3;

/** Safety ceiling on messages scanned per run — a daily Sent volume never reaches
 *  this, but it bounds a runaway mailbox. Truncation is handled by holding the
 *  watermark (see watermark-advance below), not by silently dropping the tail. */
const SENT_MAX_SCAN = 500;

const EPOCH = '0';

function parseSnapshot(doc: {
  path: string;
  type: string;
  frontmatter: Record<string, unknown>;
  body: string;
}): DraftSnapshotLike | null {
  if (doc.type !== VOICE_LEARNING_DOC_TYPE) return null;
  const fm = doc.frontmatter;
  const draftId = typeof fm.draft_id === 'string' ? fm.draft_id : '';
  if (!draftId) return null;

  const recipientsRaw = fm.recipients;
  let to: Array<{ email: string }> = [];
  let cc: Array<{ email: string }> = [];
  if (recipientsRaw && typeof recipientsRaw === 'object') {
    const rec = recipientsRaw as Record<string, unknown>;
    if (Array.isArray(rec.to)) {
      to = rec.to
        .filter((p): p is { email: string } => !!p && typeof p === 'object' && typeof (p as { email?: unknown }).email === 'string')
        .map((p) => ({ email: p.email }));
    }
    if (Array.isArray(rec.cc)) {
      cc = rec.cc
        .filter((p): p is { email: string } => !!p && typeof p === 'object' && typeof (p as { email?: unknown }).email === 'string')
        .map((p) => ({ email: p.email }));
    }
  }

  return {
    draftId,
    threadId: typeof fm.thread_id === 'string' ? fm.thread_id : '',
    subject: typeof fm.subject === 'string' ? fm.subject : '',
    recipients: { to, cc },
    body: doc.body,
    createdAt: typeof fm.created_at === 'string' ? fm.created_at : new Date(0).toISOString(),
    ...(typeof fm.mailbox === 'string' && fm.mailbox !== '' ? { mailbox: fm.mailbox } : {}),
  };
}

/** ISO timestamp → Unix seconds, or null when missing/unparseable. */
function isoToUnixSeconds(iso: string): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Strip a leading Re:/Fwd: and normalize whitespace/case for loose subject comparison. */

/** Latest a send may land after shadow capture and still count as the reply to the punted
 *  message (#2195). In the #2191 investigation a send 7 days out was a later follow-up. */
export const SHADOW_SEND_WINDOW_SEC = 72 * 60 * 60;

/** Clock skew tolerated between capture and send, mirroring matchDraftToSent. */
const SHADOW_SKEW_SEC = 120;

/**
 * Pair shadow drafts with the sends that answered them (#1426, #2195). The principal's reply to a
 * punted message near-always shares its thread, so each shadow takes the nearest same-thread send
 * at or after capture, within SHADOW_SEND_WINDOW_SEC. A shadow whose capture time can't be parsed
 * is never paired: the window can't be checked.
 *
 * Each send answers at most one shadow, the one captured closest before it. When two shadows on a
 * thread precede one reply, the earlier one is returned in `superseded` instead of scoring one
 * decision twice; the caller marks it so it can't pair with a later follow-up either. A shadow
 * with no send in the window retries on later runs and is TTL-swept after 7 idle days.
 *
 * There is no `id === sourceMessageId` match: the source id is an inbound message, never a Sent id.
 * Returns pairs in `shadows` order.
 */
function pairShadowsToSends(
  shadows: ShadowSnapshot[],
  messages: NylasMessageSummary[],
): {
  pairs: Array<{ shadow: ShadowSnapshot; send: NylasMessageSummary }>;
  superseded: Array<{ shadow: ShadowSnapshot; by: ShadowSnapshot }>;
} {
  const candidates: Array<{ shadow: ShadowSnapshot; send: NylasMessageSummary; createdSec: number }> = [];
  for (const shadow of shadows) {
    const createdSec = isoToUnixSeconds(shadow.createdAt);
    if (createdSec === null || !shadow.threadId) continue;
    let best: NylasMessageSummary | null = null;
    for (const m of messages) {
      if (m.threadId !== shadow.threadId) continue;
      if (m.date + SHADOW_SKEW_SEC < createdSec) continue;
      if (m.date > createdSec + SHADOW_SEND_WINDOW_SEC) continue;
      if (!best || m.date < best.date) best = m;
    }
    if (best) candidates.push({ shadow, send: best, createdSec });
  }

  // Per send, keep the latest-captured shadow. Ties go to the first in `shadows` order.
  const winnerBySend = new Map<string, (typeof candidates)[number]>();
  for (const c of candidates) {
    const current = winnerBySend.get(c.send.id);
    if (!current || c.createdSec > current.createdSec) winnerBySend.set(c.send.id, c);
  }
  const pairs: Array<{ shadow: ShadowSnapshot; send: NylasMessageSummary }> = [];
  const superseded: Array<{ shadow: ShadowSnapshot; by: ShadowSnapshot }> = [];
  for (const c of candidates) {
    const winner = winnerBySend.get(c.send.id)!;
    if (winner === c) pairs.push({ shadow: c.shadow, send: c.send });
    else superseded.push({ shadow: c.shadow, by: winner.shadow });
  }
  return { pairs, superseded };
}

/** Stamp a shadow doc superseded so parseShadowDoc skips it from now on (#2195). Retries a
 *  version conflict like appendAndTrimDoc; returns false when the doc is gone or every attempt
 *  lost the race. */
async function markShadowSuperseded(
  ctx: ToolContext,
  shadow: ShadowSnapshot,
  by: ShadowSnapshot,
): Promise<boolean> {
  const repo = ctx.workingDocs!;
  const path = shadowDraftPath(shadow.sourceMessageId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await repo.read(path);
    if (!doc) return false;
    const upd = await repo.update(path, {
      frontmatter: {
        ...doc.frontmatter,
        superseded_at: new Date().toISOString(),
        superseded_by: by.sourceMessageId,
      },
      expectedVersion: doc.version,
    });
    if (upd.ok) return true;
  }
  return false;
}

async function ensureDoc(
  ctx: ToolContext,
  path: string,
  type: string,
  title: string,
): Promise<{ body: string; version: number }> {
  const repo = ctx.workingDocs!;
  const existing = await repo.read(path);
  if (existing) return { body: existing.body, version: existing.version };
  const created = await repo.create({
    path,
    type,
    // ttl_days backstop (ADR-029): purgeExpiredScratch honors this on scratch paths, so a doc
    // that stops being appended still ages out. ensureDoc only ever creates the two rolling
    // evidence docs, both of which want this bound. The trim on append covers the active case.
    frontmatter: { title, ttl_days: EVIDENCE_RETENTION_DAYS },
    body: `# ${title}\n\n`,
    agentId: ctx.agentId,
    conversationId: ctx.conversationId,
  });
  return { body: created.body, version: created.version };
}

/** Append to a rolling evidence doc AND bound its calendar-time retention in one write: read the
 *  current body, append `newContent`, drop blocks older than `cutoffIso` (trimEvidenceDoc), and
 *  write the whole body back with the same 3-attempt conflict-retry loop appendDoc used. Returns
 *  true when the content was persisted (or there was nothing to write), false when every attempt
 *  lost the version race — the caller uses this to decide whether the watermark may advance, since
 *  persisting evidence must succeed before we forget the messages that produced it.
 *
 *  Trimming rides along on the append write, so a lost race just retries the whole thing; there is
 *  no separate trim write that could fail independently. */
async function appendAndTrimDoc(
  ctx: ToolContext,
  path: string,
  type: string,
  title: string,
  newContent: string,
  cutoffIso: string,
): Promise<boolean> {
  if (!newContent.trim()) return true;
  const repo = ctx.workingDocs!;
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await ensureDoc(ctx, path, type, title);
    // Mirror repo.append's body joining (strip one trailing newline, then a blank line) so the
    // combined body stays well-formed before trimming.
    const combined = doc.body.length > 0
      ? `${doc.body.replace(/\n$/, '')}\n\n${newContent}`
      : newContent;
    const newBody = trimEvidenceDoc(combined, cutoffIso);
    const result = await repo.update(path, {
      body: newBody,
      expectedVersion: doc.version,
    });
    if (result.ok) return true;
  }
  ctx.log.warn({ path }, 'ceo-inbox-sent-observe: failed to append+trim after conflicts');
  return false;
}

/** Counters summed across mailboxes in the tool result. */
const SUMMED_FIELDS = [
  'messages_scanned', 'draft_matches', 'task_candidates', 'shadow_reconciled', 'shadow_judge_failed',
  'shadow_deferred', 'shadow_fetch_failed', 'shadow_record_failed', 'shadow_superseded', 'shadow_supersede_failed',
  'ref_candidates', 'judge_candidates', 'judge_failed', 'judge_skipped', 'drafts_gone', 'draft_check_failed',
  'facts_stored', 'facts_failed_chunks', 'fact_conflicts', 'facts_skipped', 'judge_dropped_entries', 'facts_dropped_entries',
  'facts_rate_limited', 'judge_held_back',
] as const;
/** Flags that are true when any mailbox set them. */
const ANY_FIELDS = ['watermark_held', 'watermark_seeded', 'backfill_active', 'tasks_truncated', 'ledger_unreadable'] as const;

type MailboxData = Record<string, unknown>;

/** A message safe to put in a result or log: a Nylas error can carry the grant id in its text. */
function safeMessage(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  return mayCarryGrantId(err) ? err.name : err.message;
}

/** Merge per-mailbox results into one flat result: today's shape for one mailbox. */
function aggregate(results: Array<{ mailbox: string; data: MailboxData }>): MailboxData {
  const out: MailboxData = {};
  for (const f of SUMMED_FIELDS) out[f] = results.reduce((n, r) => n + (typeof r.data[f] === 'number' ? (r.data[f] as number) : 0), 0);
  const advanced = results.map((r) => r.data.watermark_advanced_to).filter((v): v is number => typeof v === 'number');
  out.watermark_advanced_to = advanced.length > 0 ? Math.max(...advanced) : null;
  for (const f of ANY_FIELDS) out[f] = results.some((r) => r.data[f] === true);
  out.skipped_backoff = results.length > 0 && results.every((r) => r.data.skipped_backoff === true);
  return out;
}

/**
 * Put each fact conflict on the learning digest as a dismiss-only `fact-conflict` item keyed by the
 * conflict key (#2960). Same ordering as task-completion-from-sent: number above the stored items'
 * floor, advance the high-water mark, then write the digest. An item already on the digest keeps
 * its clock and number. Returns false (after an error log) when either write did not land.
 * The labels and reasons go into the digest only, never into a log.
 */
async function writeFactConflictDigest(
  ctx: ToolContext,
  store: ConfigStore,
  conflicts: FactStoreOutcome['conflicts'],
): Promise<boolean> {
  try {
    const { map: storedNumbered, highWater } = await readNumberedCompletionDigest(store, ctx.log);
    const floor = Math.max(highWater, maxDigestNumber(storedNumbered));
    const digestMap: CompletionDigestMap = pruneExpiredCompletionDigest(storedNumbered, Date.now(), ctx.log);
    const nowIso = new Date().toISOString();
    let nextN = floor + 1;
    for (const { key, label, reason } of conflicts) {
      const prior = digestMap[key];
      digestMap[key] = {
        kind: 'fact-conflict',
        taskId: key,
        taskTitle: label,
        note: `Your sent mail said "${label}", which conflicts with what Curia already knows (${reason}). Nothing was changed.`,
        createdAt: usableCompletionDigestCreatedAt(prior?.createdAt) ?? nowIso,
        n: prior?.n ?? nextN++,
      };
    }
    const numbered = assignDigestNumbers(digestMap, floor);
    // The mark goes first: a digest write that then fails has only skipped numbers.
    const newHighWater = Math.max(floor, maxDigestNumber(numbered));
    if (!(await writeDigestHighWater(store, newHighWater))) {
      ctx.log.error({ conflicts: conflicts.length }, 'ceo-inbox-sent-observe: digest high-water write soft-rejected — fact conflicts not recorded, holding watermark');
      return false;
    }
    if (!(await writeCompletionDigest(store, numbered))) {
      ctx.log.error({ conflicts: conflicts.length }, 'ceo-inbox-sent-observe: digest write soft-rejected — fact conflicts not recorded, holding watermark');
      return false;
    }
    return true;
  } catch (err) {
    ctx.log.error({ ...grantSafeErrorFields(err), conflicts: conflicts.length }, 'ceo-inbox-sent-observe: could not record fact conflicts on the digest — holding watermark');
    return false;
  }
}

export class CeoInboxSentObserveHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    // Skill contract: never throw. Any Nylas / config / document / task / bus rejection
    // that escapes the inner flow is normalized to a failure result here.
    try {
      return await this.runObserve(ctx);
    } catch (err) {
      ctx.log.error({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: unexpected failure');
      return {
        success: false,
        error: `sent-observe failed: ${safeMessage(err)}`,
      };
    }
  }

  /** Observe every live mailbox (or the one named). One mailbox failing does not move the others. */
  private async runObserve(ctx: ToolContext): Promise<ToolResult> {
    const named = readMailboxInput(ctx.input);
    if (!named.ok) return { success: false, error: named.error };
    if (!ctx.principalMailboxes) {
      return { success: false, error: 'ceo-inbox-sent-observe needs the principalMailboxes capability, which is not available' };
    }
    const all = await liveMailboxScopes(ctx);
    if (all.length === 0) return { success: false, error: NO_PRINCIPAL_MAILBOX_MESSAGE };
    let targets = all;
    if (named.mailbox !== undefined) {
      // An unknown or removed id is an error, never the default (the service throws for it).
      try {
        await ctx.principalMailboxes.get(named.mailbox);
      } catch (err) {
        ctx.log.warn({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: named mailbox is not live');
        return { success: false, error: err instanceof Error ? err.message : 'The principal mailbox is unavailable.' };
      }
      targets = all.filter((t) => t.mailbox.id === named.mailbox);
      if (targets.length === 0) return { success: false, error: `Mailbox "${named.mailbox}" is not live.` };
    }

    const results: Array<{ mailbox: string; data: MailboxData }> = [];
    const errors: Array<{ mailbox: string; error: string }> = [];
    for (const { mailbox, scope } of targets) {
      try {
        const at = await mailboxClient(ctx, mailbox.id);
        const res = await this.observeMailbox(ctx, at, scope);
        if (res.success) results.push({ mailbox: mailbox.id, data: res.data as MailboxData });
        else errors.push({ mailbox: mailbox.id, error: res.error });
      } catch (err) {
        // Grant-safe: a Nylas error can carry the grant id. This mailbox's state keys are left as
        // they were (every write is gated on the run completing) and the others still run.
        ctx.log.error(
          { mailboxId: mailbox.id, ...grantSafeErrorFields(err) },
          'ceo-inbox-sent-observe: mailbox run failed — its state is unchanged, continuing with the others',
        );
        errors.push({ mailbox: mailbox.id, error: safeMessage(err) });
      }
    }

    // R67 (SF-I7): a mailbox that keeps failing must not hide behind the others' success. Count
    // its consecutive failed runs; at SENT_OBSERVE_FAILED_RUNS_LIMIT this tool result is a failure and
    // the principal_mailbox_triage health check reads the count. The scheduler job itself does not
    // fail: its outcome comes from the agent turn, not from this result.
    const failedIds = new Set(errors.map((e) => e.mailbox));
    const persistent: string[] = [];
    if (ctx.entityMemory) {
      const store = new ConfigStore(ctx.entityMemory, ctx.log);
      for (const { mailbox } of targets) {
        const key = sentObserveFailedRunsKey(mailbox.id);
        try {
          const prev = Number((await store.get(CONFIG_NAMESPACE, key)) ?? '0') || 0;
          const next = failedIds.has(mailbox.id) ? prev + 1 : 0;
          if (next !== prev) await store.set(CONFIG_NAMESPACE, key, String(next));
          if (next >= SENT_OBSERVE_FAILED_RUNS_LIMIT) persistent.push(mailbox.id);
        } catch (err) {
          ctx.log.error({ mailboxId: mailbox.id, ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: could not record the failed-run count');
        }
      }
    }
    if (persistent.length > 0 && results.length > 0) {
      ctx.log.error({ mailboxes: persistent }, 'ceo-inbox-sent-observe: a mailbox has failed several runs in a row; failing the run');
      return {
        success: false,
        error: `sent-observe keeps failing for ${persistent.map((id) => `${id}: ${errors.find((e) => e.mailbox === id)?.error ?? 'failed'}`).join('; ')} (${SENT_OBSERVE_FAILED_RUNS_LIMIT} runs in a row); the other mailboxes were observed.`,
      };
    }

    if (results.length === 0) {
      const multi = targets.length > 1;
      return {
        success: false,
        error: `sent-observe failed: ${errors.map((e) => (multi ? `${e.mailbox}: ${e.error}` : e.error)).join('; ')}`,
      };
    }
    return {
      success: true,
      data: {
        ...aggregate(results),
        ...(results.length > 1 ? { mailboxes: results.map((r) => ({ mailbox: r.mailbox, ...r.data })) } : {}),
        ...(errors.length > 0 ? { mailbox_errors: errors } : {}),
      },
    };
  }

  private async observeMailbox(ctx: ToolContext, at: MailboxClient, scope: MailboxStateScope): Promise<ToolResult> {
    const client = at.client;

    if (!ctx.entityMemory || !ctx.workingDocs || !ctx.taskRepo) {
      return {
        success: false,
        error: 'ceo-inbox-sent-observe requires entityMemory, workingDocs, taskRepo',
      };
    }
    // actionLogRepo is optional at runtime for backward-compatible tests; shadow
    // reconciliation is skipped when absent.

    const input =
      ctx.input && typeof ctx.input === 'object' ? (ctx.input as Record<string, unknown>) : {};
    const force = input.force === true;
    // Undocumented test seam — inject fixed "now" for deterministic backoff tests.
    const nowMs = typeof input.nowMs === 'number' ? input.nowMs : Date.now();

    const store = new ConfigStore(ctx.entityMemory, ctx.log);

    // Self-throttle: if the last idle run was recent, skip (unless force).
    if (!force) {
      const idleAt = await readScoped(store, scope, IDLE_BACKOFF_KEY);
      if (idleAt && idleAt !== EPOCH) {
        const idleMs = Number(idleAt);
        if (Number.isFinite(idleMs) && nowMs - idleMs < IDLE_BACKOFF_MS) {
          ctx.log.info(
            { idleAt, backoffMs: IDLE_BACKOFF_MS },
            'ceo-inbox-sent-observe: skipping — idle backoff active',
          );
          return {
            success: true,
            data: {
              messages_scanned: 0,
              draft_matches: 0,
              task_candidates: 0,
              shadow_reconciled: 0,
              watermark_advanced_to: null,
              // The idle-backoff skip never runs mid-drain (a drain finds messages, so it never
              // registers the idle backoff that would gate this early return).
              backfill_active: false,
              skipped_backoff: true,
            },
          };
        }
      }
    }

    const watermarkRaw = await readScoped(store, scope, WATERMARK_KEY);
    // Only a finite positive Unix-second value is a real watermark; negative, zero, Infinity and
    // garbage all read as 0, so they reseed (below) instead of scanning Sent with no lower bound.
    const watermark = watermarkRaw && Number.isFinite(Number(watermarkRaw)) && Number(watermarkRaw) > 0
      ? Number(watermarkRaw)
      : 0;

    // Oldest-first backlog drain state (#1431). When a forward poll finds more than SENT_MAX_SCAN
    // messages above a real floor, we can't reach the older tail via a single newest-first floor,
    // so we record a descending `received_before` ceiling (backfillBefore) and the newest date seen
    // (backfillTarget). While a drain is active the watermark stays pinned to its floor and each run
    // scans [watermark, backfillBefore], walking the ceiling down until the window fits — then the
    // watermark jumps to backfillTarget + 1. EPOCH ('0') means the key is unset (a real ceiling /
    // target is always a Unix-second value > 0).
    const backfillBeforeRaw = await readScoped(store, scope, BACKFILL_BEFORE_KEY);
    const backfillBefore = backfillBeforeRaw && Number.isFinite(Number(backfillBeforeRaw))
      ? Number(backfillBeforeRaw)
      : 0;
    const backfillTargetRaw = await readScoped(store, scope, BACKFILL_TARGET_KEY);
    const backfillTarget = backfillTargetRaw && Number.isFinite(Number(backfillTargetRaw))
      ? Number(backfillTargetRaw)
      : 0;
    const backfillActive = backfillBefore > 0;

    // A mailbox with no watermark starts from now: the sent pass runs hourly, and reading a whole
    // Sent history would put model calls on every old send. Runs even under force (force only
    // bypasses the idle backoff). A soft-rejected write fails the run so nothing is read.
    if (watermark === 0 && !backfillActive) {
      const seeded = Math.floor(nowMs / 1000);
      // A stored value that is present but not a positive number (e.g. '0' or garbage) is not a
      // first pass: mail since the last good watermark gets skipped, so say so loudly.
      if (watermarkRaw !== null && watermarkRaw !== '') {
        ctx.log.error(
          { mailbox: scope.id, storedLength: watermarkRaw.length, seeded },
          'ceo-inbox-sent-observe: stored watermark is present but not a positive number — reseeding to now; unobserved sent mail since the last good watermark may be skipped',
        );
      }
      const res = await writeScoped(store, scope, WATERMARK_KEY, String(seeded));
      if (!res.stored) {
        ctx.log.error(
          { mailbox: scope.id, seeded },
          'ceo-inbox-sent-observe: could not seed the watermark — nothing read this run',
        );
        return { success: false, error: 'ceo-inbox-sent-observe could not seed the watermark; try again next run' };
      }
      ctx.log.info({ mailbox: scope.id, seeded }, 'ceo-inbox-sent-observe: first pass for this mailbox — watermark seeded to now, Sent history not read');
      return {
        success: true,
        data: {
          messages_scanned: 0,
          draft_matches: 0,
          task_candidates: 0,
          shadow_reconciled: 0,
          watermark_advanced_to: seeded,
          backfill_active: false,
          watermark_seeded: true,
        },
      };
    }

    // Paginate the whole watermark window — a single fixed-limit page silently drops
    // everything past the newest 20 on a busy Sent folder (#1429 review). `truncated`
    // means the maxScan ceiling was hit and older sends remain unseen this run. During a
    // drain (#1431) receivedBefore caps the window from the top so we work oldest-ward.
    const { messages, truncated } = await client.listAllMessages({
      folder: 'SENT',
      ...(watermark > 0 ? { receivedAfter: watermark } : {}),
      ...(backfillActive ? { receivedBefore: backfillBefore } : {}),
      maxScan: SENT_MAX_SCAN,
    });

    // Load draft snapshots + pending evidence.
    const scratchDocs = await ctx.workingDocs.listByPrefix(`${VOICE_LEARNING_SCRATCH_PREFIX}/`);
    const snapshots = scratchDocs
      .map(parseSnapshot)
      .filter((s): s is DraftSnapshotLike => s !== null)
      // Draft ↔ sent matching stays within the mailbox; a snapshot with none is the migrated mailbox's.
      .filter((s) => recordBelongsTo(scope, s.mailbox));

    // Ensure the doc exists ahead of the append below (appendAndTrimDoc re-reads it itself); its
    // body is no longer scanned for guard ids (#1438 — the matched-draft guard now lives in
    // config, seeded just below), so the result isn't bound to a variable.
    await ensureDoc(ctx, PENDING_DIFFS_PATH, PENDING_DIFFS_TYPE, 'Pending voice diffs');
    // Seed the matched-draft guard from config (replaces the doc-derived extractMatchedDraftIds
    // scan). seedMatchedDraftIds is kept separate (immutable snapshot of what's persisted) from
    // alreadyMatchedDraftIds (the mutable in-run guard matchDraftToSent adds to below) so the
    // final write can be built from the seed + only-this-run's successfully diffed drafts,
    // deliberately excluding any draft matched-but-failed-to-fetch this run (see the write below).
    const seedMatchedDraftIds = await readIdSet(store, MATCHED_DRAFT_IDS_KEY, ctx.log, scope);
    const alreadyMatchedDraftIds = new Set(seedMatchedDraftIds);
    // Seed the asked-guard from config (replaces the doc-derived extractAskedTaskIds scan).
    const alreadyAskedTaskIds = await readIdSet(store, ASKED_TASK_IDS_KEY, ctx.log, scope);

    // Every active principal task, then Curia's follow-ups (#2960), in every status task-completion
    // accepts. listAllTasks walks keyset pages so we no longer silently truncate at the old 100-task
    // cap (#1433). If either call's safety ceiling is hit, `truncated` is true — surface it here
    // (and in the result) so a partial task set is visible rather than mistaken for full coverage.
    // Ref and word matching both see all of them (a task waiting on a draft is often `waiting`,
    // #2920); the matches are only hints for the judge, which reads the latest note too.
    const statuses = [...ACTIVE_TASK_STATUSES];
    const principalList = await ctx.taskRepo.listAllTasks({ owner: 'ceo', statuses });
    const followUpList = await ctx.taskRepo.listAllTasks({ owner: 'curia', tag: CURIA_FOLLOW_UP_TAG, statuses });
    const activeTasks = [...principalList.tasks, ...followUpList.tasks];
    const openTasksTruncated = principalList.truncated || followUpList.truncated;
    const wordTasks = activeTasks.map((t) => ({ ...t, lastNote: lastNoteOf(t.progress) }));
    if (openTasksTruncated) {
      ctx.log.warn(
        { openTasksConsidered: activeTasks.length },
        'ceo-inbox-sent-observe: active task set (principal tasks and Curia follow-ups) hit the pagination safety ceiling — ' +
          'task matching ran against a partial set; lowest-priority tasks past the ceiling were not considered',
      );
    }

    let draftMatches = 0;
    // Cleared to false if any draft's full Sent body can't be fetched. Holds the watermark (see
    // advanceOk) so the send is re-observed next run rather than persisting a diff built from a
    // truncated snippet — the same Finding-7 treatment the shadow-reconcile path already applies.
    let draftEvidenceComplete = true;
    let taskCandidates = 0;
    let refCandidates = 0;
    let judgeCandidates = 0;
    // Sends in judge chunks that failed (call error, timeout or unusable answer). Any failure
    // queues no judge candidate this run and holds the watermark (#2960).
    let judgeFailed = 0;
    let judgeOk = true;
    // Unsure, unrelated or malformed verdict entries dropped from answers that were otherwise usable.
    let judgeDropped = 0;
    let draftsGone = 0;
    let draftCheckFailed = 0;
    // Draft refs whose draft is gone; dropped from their task once the candidate is saved.
    const goneRefs: Array<{ taskId: string; ref: TaskRef }> = [];
    const addCandidate = (taskId: string, candidate: CompletionCandidate): void => {
      newCandidates[taskId] = candidate;
      // A changed task stays eligible: a later send can still finish it (#2960).
      if (candidate.kind !== 'changed') alreadyAskedTaskIds.add(taskId);
      taskCandidates += 1;
    };
    /** Whether a draft is still in this mailbox's Drafts. Logs and counts a failed read. */
    const draftState = async (id: string, taskId: string): Promise<'present' | 'gone' | 'unknown'> => {
      try {
        // Bounded by the tool deadline minus the persist reserve: a slow read is "unknown" (retried
        // next run) so it cannot run into the steps that write the candidates and watermark.
        const read = client.getDraft(id);
        let timer: NodeJS.Timeout | undefined;
        const res = ctx.deadline === undefined
          ? await read
          : await Promise.race([
              read,
              new Promise<'timeout'>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), Math.max(0, ctx.deadline! - PERSIST_RESERVE_MS - Date.now()));
              }),
            ]).finally(() => clearTimeout(timer));
        if (res === 'timeout') {
          read.catch(() => undefined); // already counted as unknown below; avoid an unhandled rejection
          draftCheckFailed += 1;
          ctx.log.warn({ taskId }, 'ceo-inbox-sent-observe: a task\'s draft read ran past its time budget — retried next run');
          return 'unknown';
        }
        return 'present';
      } catch (err) {
        if (nylasStatus(err) === 404) return 'gone';
        draftCheckFailed += 1;
        ctx.log.warn({ ...grantSafeErrorFields(err), taskId }, 'ceo-inbox-sent-observe: could not check a task\'s draft — retried next run');
        return 'unknown';
      }
    };
    let shadowReconciled = 0;
    // Shadow pairs held back this run, by cause (#2191). They go into the result and the run log:
    // for a month, a reconcile that failed every day showed up only as success with
    // shadow_reconciled 0.
    let shadowJudgeFailed = 0;
    let shadowDeferred = 0;
    let shadowFetchFailed = 0;
    let shadowRecordFailed = 0;
    // Shadows left unscored because a later shadow on the thread took their reply (#2195).
    let shadowSuperseded = 0;
    let shadowSupersedeFailed = 0;
    let maxDate = watermark;
    // Oldest message actually processed this run. Diagnostics only: it's surfaced as
    // `oldestScannedAt` in the truncation warning so an operator can see where the
    // skipped tail begins. The watermark still advances to maxDate + 1 on truncation
    // (see the watermark-advance block below) — minDate does NOT hold it back.
    let minDate = Number.POSITIVE_INFINITY;
    const diffChunks: string[] = [];
    // Drafts that actually got a diff persisted THIS run (as opposed to alreadyMatchedDraftIds,
    // which also gains a draftId on a matched-but-fetch-failed draft — see the message loop).
    // Only this set feeds the matched_draft_ids write below, so a failed-fetch draft is never
    // durably marked matched and can re-match on retry.
    const newlyDiffedDraftIds = new Set<string>();
    const newCandidates: CompletionCandidateMap = {};

    const shadowDocs = await ctx.workingDocs.listByPrefix(`${SHADOW_SCRATCH_PREFIX}/`);
    const shadows = shadowDocs
      .map((d) => parseShadowDoc(d))
      .filter((s): s is NonNullable<typeof s> => s !== null)
      .filter((s) => recordBelongsTo(scope, s.mailbox));
    // (shadow, sent) pairs collected during the message loop below, judged in chunked LLM
    // calls after the loop instead of one call per pair.
    // Idempotency across runs is the shadow doc's reconciled_at marker (parseShadowDoc returns
    // null once set); within a run pairShadowsToSends gives each send to at most one shadow.
    const judgePairs: ShadowJudgePair[] = [];

    // Messages Curia sent from this mailbox (#2474) are not the principal's writing: skip them for
    // voice learning, task matching and shadow pairing. Read once per run.
    // If the ledger can't be read, voice and shadow fail OPEN: we warn and observe everything, and
    // the cost is that Curia's own sends in this window may be learned as the principal's voice (the
    // ledger is advisory, send-ledger.ts). The task loops fail CLOSED (#2960): judging Curia's own
    // words would change the principal's tasks, so ledgerUnreadable skips the judge and the
    // draft-gone check and holds the watermark (advanceOk) until the ledger reads again.
    let ledgerEntries: PrincipalSendEntry[] = [];
    let ledgerUnreadable = false;
    try {
      const ledgerDocs = await ctx.workingDocs.listByPrefix(`${PRINCIPAL_SEND_LEDGER_PREFIX}/`);
      ledgerEntries = ledgerDocs
        .map(parseLedgerDoc)
        .filter((e): e is PrincipalSendEntry => e !== null);
    } catch (err) {
      ledgerUnreadable = true;
      ctx.log.warn(
        { ...grantSafeErrorFields(err) },
        'ceo-inbox-sent-observe: could not read the principal send ledger — voice and shadow observe without skipping Curia sends; task matching is skipped and the watermark held',
      );
    }
    // Drafts Curia sent (the ledger names them): the principal directed those sends, so they count
    // as sent for the sibling-draft wait and are not asked about as gone. Only an attempt that went
    // (or may have gone) out: a held or limited entry sent nothing, so its deleted draft still gets
    // the question (same rule as isCuriaSend).
    const curiaSentDraftIds = new Set(
      ledgerEntries
        .filter((e) => (e.outcome === 'sending' || e.outcome === 'sent') && recordBelongsTo(scope, e.mailbox))
        .map((e) => e.draftId),
    );
    const curiaSendIds = new Set<string>();
    const principalMessages = messages.filter((m) => {
      if (!isCuriaSend(m, ledgerEntries, scope)) return true;
      curiaSendIds.add(m.id);
      return false;
    });

    // Full sent bodies fetched during the message loop (for draft diffs), keyed by
    // message id so shadow reconcile can reuse them instead of re-fetching.
    const fetchedBodies = new Map<string, string>();
    // What the principal wrote in each fetched send (quoted history cut), for the judge and facts.
    const ownTexts = new Map<string, string>();
    // Sends whose HTML body ran past the scan cap: judged and read for facts as clipped (nothing written).
    const scanCutIds = new Set<string>();
    // The attachment names of the same fetch: a send carrying a file has something to judge with no text.
    const judgeAttachments = new Map<string, string[]>();
    const hasAuthoredContent = (id: string): boolean =>
      (ownTexts.get(id) ?? '').trim() !== '' || (judgeAttachments.get(id)?.length ?? 0) > 0;
    // Sends whose full body read failed in the draft path; the facts step does not retry them.
    const failedBodyIds = new Set<string>();

    // The tasks as this mailbox sees them for ref matching: a draft ref in another mailbox is
    // neither sent nor pending here (its send evidence lives in that mailbox's own pass), so it
    // never holds a task back. At worst a send is judged before its task's other draft goes out.
    const refTasks = activeTasks.map((t) => ({
      ...t,
      refs: t.refs.filter((r) => r.kind !== 'draft' || recordBelongsTo(scope, r.mailbox)),
    }));
    const siblingState = new Map<string, 'present' | 'gone' | 'unknown'>();

    const sentWithDraft: Array<{ msg: NylasMessageSummary; draftId: string | null }> = [];
    for (const msg of messages) {
      if (msg.date > maxDate) maxDate = msg.date;
      if (msg.date < minDate) minDate = msg.date;

      // Still counted in maxDate/minDate above so the watermark moves past it; just not learned from.
      if (curiaSendIds.has(msg.id)) continue;

      let sentBody = msg.snippet ?? '';

      const draftMatch = matchDraftToSent(msg, snapshots, alreadyMatchedDraftIds);
      if (draftMatch) {
        // Mark matched in-run (1:1 draft↔send) even if the fetch fails, so no other message in
        // this window re-matches the same draft. Cross-run retry is safe: we hold the watermark
        // AND don't persist a diff, so next run's alreadyMatchedDraftIds re-seed (from the diffs
        // doc) excludes this draft and it re-matches for a fresh fetch.
        alreadyMatchedDraftIds.add(draftMatch.draftId);
        try {
          const texts = bodyTexts(await client.getMessage(msg.id), sentBody);
          sentBody = texts.plain;
          fetchedBodies.set(msg.id, sentBody);
          ownTexts.set(msg.id, texts.own);
          if (texts.scanCut) scanCutIds.add(msg.id);
          judgeAttachments.set(msg.id, texts.attachments);
          // Only persist the diff and count the match once the full body is in hand — a diff
          // built from the truncated snippet would poison the voice proposal and, once written +
          // watermark-advanced, never be repaired.
          diffChunks.push(formatDiffBlock(draftMatch, sentBody, scope.id ?? undefined));
          draftMatches += 1;
          newlyDiffedDraftIds.add(draftMatch.draftId);
        } catch (err) {
          draftEvidenceComplete = false;
          failedBodyIds.add(msg.id);
          ctx.log.warn(
            { ...grantSafeErrorFields(err), messageId: msg.id },
            'ceo-inbox-sent-observe: getMessage failed — holding watermark for draft evidence retry',
          );
        }
      }

      sentWithDraft.push({ msg, draftId: draftMatch?.draftId ?? null });
    }

    // Hints first (#2920, #2960): the tasks whose draft this send came from or whose thread it is
    // on (ref matches), and the tasks it shares a recipient and words with (word matches). They
    // only tell the judge where to look; the judge decides every pair. Read after the whole window
    // is paired, so alreadyMatchedDraftIds holds every draft sent in it whatever the order (newest
    // first): two drafts sent between polls each see the other as sent.
    // Skipped when the send ledger is unreadable: the task loops fail closed (see the ledger read).
    //
    // Sends already behind a queued candidate are not judged again: a held watermark re-observes
    // them, and with their task now asked (so unlisted) the judge could confidently pick a merely
    // related one, which would be applied. If the queue can't be read we can't tell which sends
    // those are, so the judge is skipped and the watermark held (fail closed, like the ledger).
    let queuedMessageIds = new Set<string>();
    // Tasks with a confident (judge) candidate already persisted, e.g. a change held for an unknown wake.
    // The draft-gone scan leaves them alone: its low candidate would overwrite the queued entry.
    let queuedActionableTaskIds = new Set<string>();
    let queuedUnreadable = false;
    // Sends already settled (#2960): judged, or read for facts, on an earlier run whose results were
    // saved. A held watermark re-reads them, and by then a candidate may be consumed and its task
    // closed: judged again, the send would be read without its own task, and its facts re-extracted.
    // If the record can't be read, neither loop runs and the watermark holds (fail closed).
    let settled: SettledSendMap = {};
    let settledUnreadable = false;
    if (!ledgerUnreadable && (sentWithDraft.length > 0 || activeTasks.length > 0)) {
      try {
        const queue = await readCompletionCandidatesChecked(store, ctx.log, scope);
        if (queue.corrupt) {
          queuedUnreadable = true;
          ctx.log.error({}, 'ceo-inbox-sent-observe: the queued candidates are corrupt — sent judge skipped, holding watermark');
        } else {
          queuedMessageIds = new Set(Object.values(queue.map).map((c) => c.messageId));
          queuedActionableTaskIds = new Set(Object.entries(queue.map).filter(([, c]) => c.confidence === 'high').map(([id]) => id));
        }
      } catch (err) {
        queuedUnreadable = true;
        ctx.log.error(
          { ...grantSafeErrorFields(err) },
          'ceo-inbox-sent-observe: could not read queued candidates — sent judge skipped, holding watermark',
        );
      }
      try {
        const read = await readSettledSends(store, ctx.log, scope);
        if (read.corrupt) {
          settledUnreadable = true;
          ctx.log.error({ key: SETTLED_SENDS_KEY }, 'ceo-inbox-sent-observe: the settled-sends record is corrupt — sent judge and facts skipped, holding watermark');
        } else {
          settled = read.map;
        }
      } catch (err) {
        settledUnreadable = true;
        ctx.log.error(
          { ...grantSafeErrorFields(err) },
          'ceo-inbox-sent-observe: could not read the settled-sends record — sent judge and facts skipped, holding watermark',
        );
      }
    }
    // Sends kept from the judge by a hold rule this run (E): behind a queued candidate, already
    // judged, waiting on a sibling draft, on a thread whose task has unsent drafts, or pointing by
    // ref at an already-asked task. Logged and returned; never an error.
    let judgeHeldBack = 0;
    let judgeAlreadySettled = 0;
    const judgeQueue: Array<{ msg: NylasMessageSummary; hintIds: ReadonlySet<string>; refIds: ReadonlySet<string> }> = [];
    const tooOld = (msg: NylasMessageSummary): boolean => nowMs / 1000 - msg.date > MAX_LEARN_SEND_AGE_SEC;
    let judgeTooOld = 0;
    for (const { msg, draftId } of ledgerUnreadable || queuedUnreadable || settledUnreadable ? [] : sentWithDraft) {
      if (tooOld(msg)) {
        judgeTooOld += 1;
        continue;
      }
      if (settled[msg.id]?.judged) {
        judgeAlreadySettled += 1;
        judgeHeldBack += 1;
        continue;
      }
      if (queuedMessageIds.has(msg.id)) {
        judgeHeldBack += 1;
        continue;
      }
      // A voice pairing only says a send looked like the draft (a separate reply on its thread
      // pairs too), so a sibling it paired counts as sent only once it is gone from Drafts. Only
      // the tasks this send touches have siblings to read, each read once per run.
      const sentDraftIds = new Set<string>([...curiaSentDraftIds]);
      if (draftId) sentDraftIds.add(draftId);
      for (const t of refTasks) {
        if (!t.refs.some((r) => (r.kind === 'draft' && r.id === draftId) || (r.kind === 'thread' && r.id === msg.threadId))) continue;
        for (const r of t.refs) {
          if (r.kind !== 'draft' || sentDraftIds.has(r.id) || !alreadyMatchedDraftIds.has(r.id)) continue;
          let state = siblingState.get(r.id);
          if (!state) {
            state = await draftState(r.id, t.id);
            siblingState.set(r.id, state);
          }
          if (state === 'gone') sentDraftIds.add(r.id);
        }
      }
      // A send whose task still waits on another draft not seen sent is held back from the judge:
      // it is not yet the task's answer, and a verdict now would keep the last send from counting.
      // A reply on a task's thread with no draft pairing, while two or more of its drafts are
      // unsent, is held back the same way (matchTasksByRef skips it too).
      const waiting = tasksWaitingOnOtherDraft(refTasks, draftId, sentDraftIds);
      const threadHeld = !draftId && refTasks.some((t) =>
        t.refs.some((r) => r.kind === 'thread' && r.id === msg.threadId)
        && t.refs.filter((r) => r.kind === 'draft' && !sentDraftIds.has(r.id)).length >= 2);
      if (waiting.size > 0 || threadHeld) {
        judgeHeldBack += 1;
        continue;
      }
      // A fetched body with nothing of the principal's left once the quote is cut (a quote-only send)
      // has nothing to judge: leave it out rather than judge the sender's words.
      if (ownTexts.has(msg.id) && !hasAuthoredContent(msg.id)) continue;
      const refIds = new Set(matchTasksByRef(msg, draftId, refTasks, sentDraftIds).map((tm) => tm.taskId));
      const wordIds = matchTasksToSent(msg, wordTasks).map((tm) => tm.taskId);
      const hintIds = new Set([...refIds, ...wordIds]);
      // A send that points at an already-asked task is still judged, with that task listed so the judge
      // does not pick a related one in its place; any verdict on an asked task is dropped below.
      judgeQueue.push({ msg, refIds, hintIds });
    }

    const timezone = ctx.timezone ?? 'UTC';
    const today = DateTime.fromMillis(nowMs, { zone: timezone }).toISODate() ?? new Date(nowMs).toISOString().slice(0, 10);

    // Past MAX_JUDGE_SENDS the oldest sends are not judged (judge_skipped, logged once the watermark
    // decision is known): holding would re-judge the same newest sends every run and never reach them.
    const judgeSends = judgeQueue.slice(0, MAX_JUDGE_SENDS);
    // Past the limit, plus any too old to read safely (MAX_LEARN_SEND_AGE_SEC).
    const judgeSkipped = judgeQueue.length - judgeSends.length + judgeTooOld;
    // One task list per run: the principal's tasks first (activeTasks is ordered so), capped, then
    // any task a send hints at past the cap. A task already asked about is listed only when a send hints
    // at it (so the judge can match it), and gets no verdict applied.
    const eligibleTasks = activeTasks.filter((t) => !alreadyAskedTaskIds.has(t.id));
    const hintedIds = new Set(judgeSends.flatMap((s) => [...s.hintIds]));
    const listedTasks = [
      ...eligibleTasks.slice(0, MAX_JUDGE_TASKS),
      ...eligibleTasks.slice(MAX_JUDGE_TASKS).filter((t) => hintedIds.has(t.id)),
      ...activeTasks.filter((t) => alreadyAskedTaskIds.has(t.id) && hintedIds.has(t.id)),
    ];
    const position = new Map(listedTasks.map((t, i) => [t.id, i]));
    const judgeTasks: JudgeTask[] = listedTasks.map((t) => ({
      title: t.title,
      description: t.description,
      lastNote: lastNoteOf(t.progress),
      owner: t.owner === 'curia' ? 'curia' : 'ceo',
      dueAt: isoOrNull(t.dueAt, timezone),
    }));

    // Facts (#2960): a model reads the same window's principal sends for durable facts. Every
    // non-Curia send counts (the judge's skips are about tasks, not facts), newest first, up to
    // MAX_JUDGE_SENDS (facts_skipped past it, logged with the judge's overflow). Nothing runs while
    // the send ledger is unreadable (Curia's own words would be learned).
    const factsAlreadySettled = sentWithDraft.filter(({ msg }) => settled[msg.id]?.facts).length;
    const factPool = ledgerUnreadable || settledUnreadable
      ? []
      : sentWithDraft.map(({ msg }) => msg).filter((m) => !settled[m.id]?.facts);
    const factsTooOld = factPool.filter(tooOld).length;
    const factCandidates = factPool.filter((m) => !tooOld(m)).sort((a, b) => b.date - a.date);
    const factMsgs = factCandidates.slice(0, MAX_JUDGE_SENDS);
    const factsSkipped = factCandidates.length - factMsgs.length + factsTooOld;
    if (judgeTooOld > 0 || factsTooOld > 0) {
      ctx.log.error(
        { judgeTooOld, factsTooOld, maxAgeDays: MAX_LEARN_SEND_AGE_SEC / 86_400 },
        'ceo-inbox-sent-observe: sends older than the send ledger can vouch for are not judged or read for facts',
      );
    }

    // Full bodies for every send the judge or the facts step reads, one read per send, before
    // either runs (a snippet would judge on a fragment, and lose facts for good). The draft-diff
    // reads are reused; the rest are read in small parallel batches, stopping at the tool deadline.
    // Any failed or unread body skips both steps this run and holds the watermark.
    const bodyMsgs = new Map<string, NylasMessageSummary>();
    if (listedTasks.length > 0) for (const { msg } of judgeSends) bodyMsgs.set(msg.id, msg);
    for (const msg of factMsgs) bodyMsgs.set(msg.id, msg);
    let bodiesOk = true;
    if ([...bodyMsgs.keys()].some((id) => failedBodyIds.has(id))) {
      bodiesOk = false;
      ctx.log.warn({}, 'ceo-inbox-sent-observe: a sent body read failed this run — sent judge and facts skipped, holding watermark');
    }
    const missingBodies = bodiesOk ? [...bodyMsgs.values()].filter((m) => !ownTexts.has(m.id)) : [];
    for (let i = 0; i < missingBodies.length && bodiesOk; i += DRAFT_CHECK_BATCH) {
      if (ctx.deadline !== undefined && Date.now() > ctx.deadline - PERSIST_RESERVE_MS) {
        bodiesOk = false;
        ctx.log.warn({ unread: missingBodies.length - i }, 'ceo-inbox-sent-observe: sent body reads stopped at the tool deadline — sent judge and facts skipped, holding watermark');
        break;
      }
      await Promise.all(missingBodies.slice(i, i + DRAFT_CHECK_BATCH).map(async (msg) => {
        try {
          const texts = bodyTexts(await client.getMessage(msg.id), msg.snippet ?? '');
          fetchedBodies.set(msg.id, texts.plain);
          ownTexts.set(msg.id, texts.own);
          if (texts.scanCut) scanCutIds.add(msg.id);
          judgeAttachments.set(msg.id, texts.attachments);
        } catch (err) {
          bodiesOk = false;
          ctx.log.warn(
            { ...grantSafeErrorFields(err), messageId: msg.id },
            'ceo-inbox-sent-observe: getMessage failed — sent judge and facts skipped, holding watermark',
          );
        }
      }));
    }

    // The facts model call starts here and runs alongside the judge so the two share the tool's
    // time budget; it is awaited after the judge. All or nothing: a missing body, or any chunk
    // failing, stores no fact and holds the watermark.
    let factsOk = true;
    let factsFailedChunks = 0;
    // Malformed facts dropped one by one from answers that were otherwise usable.
    let factsDropped = 0;
    let factsStored = 0;
    let factConflicts = 0;
    // 1 when this run's fact writes hit the write rate limit (the rest were not stored).
    let factsRateLimited = 0;
    const factsRun = (async (): Promise<{ sends: FactSend[]; facts: SentFact[] } | null> => {
      if (factMsgs.length === 0) return null;
      if (!bodiesOk) {
        factsOk = false;
        return null;
      }
      if (!ctx.infraLlm) {
        factsOk = false;
        ctx.log.error({ sends: factMsgs.length }, 'ceo-inbox-sent-observe: no infraLlm to read sent mail for facts — holding watermark');
        return null;
      }
      const infraLlm = ctx.infraLlm;
      try {
        const sends: FactSend[] = factMsgs.map((msg) => ({
          sentAt: DateTime.fromMillis(msg.date * 1000, { zone: timezone }).toISO({ suppressMilliseconds: true }) ?? undefined,
          subject: msg.subject,
          recipients: [...msg.to, ...msg.cc].map((p) => ({ email: p.email, name: p.name ?? null })),
          // Only what the principal wrote: quoted history is other people's words.
          text: ownTexts.get(msg.id) ?? '',
          scanCut: scanCutIds.has(msg.id),
        }));
        const chunkStarts: number[] = [];
        for (let i = 0; i < sends.length; i += FACT_SEND_CHUNK) chunkStarts.push(i);
        const results = await Promise.all(chunkStarts.map(async (start, chunkIndex): Promise<SentFact[] | null> => {
          const chunk = sends.slice(start, start + FACT_SEND_CHUNK);
          const fail = (fields: Record<string, unknown>, message: string): null => {
            factsFailedChunks += 1;
            ctx.log.error({ chunkIndex, chunkCount: chunkStarts.length, sends: chunk.length, ...fields }, `ceo-inbox-sent-observe: ${message} — holding watermark, no facts stored this run`);
            return null;
          };
          try {
            // Bounded by the tool deadline minus the persist reserve, like the judge calls.
            const call = infraLlm.extract(buildSentFactsPrompt(chunk, today), { tier: 'fast' });
            let timer: NodeJS.Timeout | undefined;
            const res = ctx.deadline === undefined
              ? await call
              : await Promise.race([
                  call,
                  new Promise<'timeout'>((resolve) => {
                    timer = setTimeout(() => resolve('timeout'), Math.max(0, ctx.deadline! - PERSIST_RESERVE_MS - Date.now()));
                  }),
                ]).finally(() => clearTimeout(timer));
            if (res === 'timeout') {
              call.catch((err: unknown) => {
                ctx.log.warn({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: the timed-out sent facts call failed later');
              });
              return fail({}, 'sent facts call ran past its time budget');
            }
            if (!res.ok) return fail({ error: res.error }, 'sent facts call failed');
            const parsed = parseSentFacts(res.text, chunk);
            // Length only: the reply paraphrases email content.
            if (parsed === null) return fail({ responseChars: res.text.length }, 'sent facts call returned an unusable answer');
            factsDropped += parsed.dropped;
            return parsed.facts.map((f) => ({ ...f, send: f.send + start }));
          } catch (err) {
            return fail({ ...grantSafeErrorFields(err) }, 'sent facts call threw');
          }
        }));
        if (results.some((r) => r === null)) {
          factsOk = false;
          return null;
        }
        return { sends, facts: results.flatMap((r) => r ?? []) };
      } catch (err) {
        factsOk = false;
        ctx.log.error({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: sent facts step failed — holding watermark, no facts stored this run');
        return null;
      }
    })();

    // Sent judge (#2960): a fast-tier model reads every remaining principal send against the listed
    // tasks and says, per pair, `done`, `changed` or nothing. Only a confident verdict queues a
    // candidate, which task-completion-from-sent applies. Chunks run in parallel, like the shadow
    // judge, so the step stays inside the tool timeout (#2191). All or nothing: if any chunk fails
    // (call error, timeout, unusable answer), no chunk's verdicts are queued, the watermark holds
    // and every send is judged again next run.
    const chunks: Array<typeof judgeSends> = [];
    if (listedTasks.length > 0) {
      // A send with nothing of the principal's left once the quote is cut (and no attachment) has nothing to judge.
      const readable = judgeSends.filter(({ msg }) => !ownTexts.has(msg.id) || hasAuthoredContent(msg.id));
      for (let i = 0; i < readable.length; i += JUDGE_SEND_CHUNK) chunks.push(readable.slice(i, i + JUDGE_SEND_CHUNK));
    }
    if (chunks.length > 0 && !bodiesOk) {
      // Logged where the read failed; the sends are judged again next run.
      judgeOk = false;
      judgeFailed += judgeSends.length;
    } else if (chunks.length > 0 && !ctx.infraLlm) {
      // The tool declares infraLlm, so the execution layer supplies it; a run without it cannot
      // judge, which is a failure like any other.
      judgeOk = false;
      judgeFailed += judgeSends.length;
      ctx.log.error({ sends: judgeSends.length }, 'ceo-inbox-sent-observe: no infraLlm to judge sent mail — holding watermark');
    } else if (chunks.length > 0 && ctx.infraLlm) {
      const infraLlm = ctx.infraLlm;
      const judged = await Promise.all(chunks.map(async (chunk, chunkIndex) => {
        const prompt = buildSentJudgePrompt(
          chunk.map(({ msg, hintIds }) => ({
            // A reply's subject is whatever the outside sender wrote: leave it out so it cannot steer a
            // silently applied verdict. The body is the principal's own text.
            subject: /^\s*(re|fwd?)\s*:/i.test(msg.subject) ? '(reply)' : msg.subject,
            recipients: [...msg.to, ...msg.cc].map((p) => p.email),
            // Quoted history and forwards are other people's words: only what the principal wrote,
            // so text injected into a quoted reply cannot steer an applied verdict.
            text: ownTexts.get(msg.id) ?? '',
            attachments: judgeAttachments.get(msg.id) ?? [],
            sentAt: DateTime.fromMillis(msg.date * 1000, { zone: timezone }).toISO({ suppressMilliseconds: true }) ?? undefined,
            hints: [...hintIds].flatMap((id) => {
              const at = position.get(id);
              return at === undefined ? [] : [at];
            }),
          })),
          judgeTasks,
          today,
          timezone,
        );
        const fail = (fields: Record<string, unknown>, message: string): null => {
          ctx.log.error({ chunkIndex, chunkCount: chunks.length, sends: chunk.length, ...fields }, `ceo-inbox-sent-observe: ${message} — holding watermark, no task changes this run`);
          return null;
        };
        try {
          // Bounded by the tool deadline minus the persist reserve: a stalled provider counts as a
          // failed call and the run goes on to write its other state.
          const call = infraLlm.extract(prompt, { tier: 'fast' });
          let timer: NodeJS.Timeout | undefined;
          const res = ctx.deadline === undefined
            ? await call
            : await Promise.race([
                call,
                new Promise<'timeout'>((resolve) => {
                  timer = setTimeout(() => resolve('timeout'), Math.max(0, ctx.deadline! - PERSIST_RESERVE_MS - Date.now()));
                }),
              ]).finally(() => clearTimeout(timer));
          if (res === 'timeout') {
            call.catch((err: unknown) => {
              ctx.log.warn({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: the timed-out sent judge call failed later');
            });
            return { chunk, verdicts: fail({}, 'sent judge call ran past its time budget') };
          }
          if (!res.ok) return { chunk, verdicts: fail({ error: res.error }, 'sent judge call failed') };
          const parsed = parseSentJudge(
            res.text,
            chunk.length,
            judgeTasks,
            chunk.map(({ msg }) => scanCutIds.has(msg.id) || textClipped(redactSecrets(ownTexts.get(msg.id) ?? ''), SEND_TEXT_BUDGET)),
          );
          // Length only: the reply paraphrases email content.
          if (parsed === null) return { chunk, verdicts: fail({ responseChars: res.text.length }, 'sent judge returned an unusable answer') };
          judgeDropped += parsed.dropped;
          return { chunk, verdicts: parsed.verdicts };
        } catch (err) {
          return { chunk, verdicts: fail({ ...grantSafeErrorFields(err) }, 'sent judge call threw') };
        }
      }));
      for (const { chunk, verdicts } of judged) {
        if (verdicts === null) {
          judgeOk = false;
          judgeFailed += chunk.length;
        }
      }
      if (judgeOk) {
        // Per task, one verdict: `done` beats `changed`; within a kind, the newest send wins.
        const best = new Map<string, { verdict: JudgeVerdict; send: (typeof judgeSends)[number] }>();
        for (const { chunk, verdicts } of judged) {
          for (const verdict of verdicts ?? []) {
            const task = listedTasks[verdict.task]!;
            if (alreadyAskedTaskIds.has(task.id)) continue;
            const send = chunk[verdict.send]!;
            const current = best.get(task.id);
            const wins = !current
              || (verdict.verdict === 'done' && current.verdict.verdict === 'changed')
              || (verdict.verdict === current.verdict.verdict && send.msg.date > current.send.msg.date);
            if (wins) best.set(task.id, { verdict, send });
          }
        }
        for (const task of listedTasks) {
          const chosen = best.get(task.id);
          if (!chosen) continue;
          const { verdict, send: { msg, refIds } } = chosen;
          addCandidate(task.id, {
            messageId: msg.id,
            confidence: 'high',
            reason: safeSlice(`judge:${verdict.verdict}: ${verdict.reason}`, MAX_CANDIDATE_REASON),
            sentAt: new Date(msg.date * 1000).toISOString(),
            subject: msg.subject,
            recipients: [...new Set([...msg.to, ...msg.cc].map((p) => p.email.trim().toLowerCase()))],
            taskTitle: task.title,
            kind: verdict.verdict,
            ...(verdict.verdict === 'changed' ? { change: verdict.change } : {}),
          });
          judgeCandidates += 1;
          if (refIds.has(task.id)) refCandidates += 1;
        }
      }
    }

    // Store the facts only once every chunk parsed. The source is per run, so its write rate limit
    // is this run's alone. Conflicts go on the learning digest (dismiss-only); no notification.
    const factsResult = await factsRun;
    if (factsResult && factsResult.facts.length > 0) {
      try {
        const outcome = await storeSentFacts(ctx, factsResult.facts, factsResult.sends, `sent-mail:${scope.id ?? 'default'}:${nowMs}`);
        factsStored = outcome.stored + outcome.redirected;
        factConflicts = outcome.conflicts.length;
        if (outcome.rateLimited) {
          factsRateLimited = 1;
          // Not a hold: the run's remaining facts are dropped, and holding would only retry the same cap.
          ctx.log.warn({ facts: factsResult.facts.length, stored: factsStored }, 'ceo-inbox-sent-observe: fact write rate limit reached — the rest of this run\'s facts are not stored');
        }
        if (outcome.conflicts.length > 0 && !(await writeFactConflictDigest(ctx, store, outcome.conflicts))) {
          factsOk = false;
        }
      } catch (err) {
        factsOk = false;
        ctx.log.error({ ...grantSafeErrorFields(err), facts: factsResult.facts.length }, 'ceo-inbox-sent-observe: storing sent facts failed — holding watermark');
      }
    }

    // Draft gone (#2920): a draft an active task waits on that is no longer in this mailbox's
    // Drafts and was not seen sent. It was sent long ago (its snapshot swept), or deleted: either
    // way the task may be done or dropped, so ask. A draft Curia sent (the send ledger names it)
    // is not asked about: the principal directed that send. One Nylas read per draft, capped per
    // run, read in small parallel batches.
    const toCheck: Array<{ task: (typeof activeTasks)[number]; ref: TaskRef }> = [];
    let uncheckedDrafts = 0;
    // Not while the Sent scan is truncated: the unread tail may hold the send, and a draft judged
    // gone and asked about now loses its ref before the send can be paired with it.
    // A task already asked about is still read (after the unasked ones, so it cannot crowd them out
    // of the cap): a gone-draft ref whose cleanup failed or timed out last run is dropped now, with
    // no second question. The ask guard must not decide whether the cleanup is retried.
    // Not while the send ledger is unreadable either: a draft Curia sent would look deleted.
    // Not after a failed judge either: the held watermark retries the same mail, and a task already asked
    // about (or a draft ref already dropped) would make that retry skip the send.
    // The same goes for an unreadable candidate queue: it skips the judge and holds the watermark too.
    const scanTasks = truncated || ledgerUnreadable || queuedUnreadable || settledUnreadable || !judgeOk ? [] : [
      ...activeTasks.filter((t) => !alreadyAskedTaskIds.has(t.id)),
      ...activeTasks.filter((t) => alreadyAskedTaskIds.has(t.id)),
    ];
    for (const task of scanTasks) {
      for (const ref of task.refs) {
        if (ref.kind !== 'draft' || !recordBelongsTo(scope, ref.mailbox)) continue;
        if (alreadyMatchedDraftIds.has(ref.id) || curiaSentDraftIds.has(ref.id)) continue;
        if (toCheck.length < MAX_DRAFT_CHECKS) toCheck.push({ task, ref });
        else uncheckedDrafts += 1;
      }
    }
    if (uncheckedDrafts > 0) {
      ctx.log.info({ checked: toCheck.length, unchecked: uncheckedDrafts }, 'ceo-inbox-sent-observe: draft-gone check hit its per-run limit — the refs past it are not checked this run');
    }
    const draftStatus = new Map<string, 'present' | 'gone' | 'unknown'>();
    for (let i = 0; i < toCheck.length; i += DRAFT_CHECK_BATCH) {
      // Stop reading drafts once the tool deadline's persist reserve is reached; unread ones stay unchecked.
      if (ctx.deadline !== undefined && Date.now() > ctx.deadline - PERSIST_RESERVE_MS) {
        ctx.log.warn({ unread: toCheck.length - i }, 'ceo-inbox-sent-observe: draft-gone check stopped at the tool deadline — unread drafts are not checked this run');
        break;
      }
      await Promise.all(toCheck.slice(i, i + DRAFT_CHECK_BATCH).map(async ({ task, ref }) => {
        draftStatus.set(ref.id, await draftState(ref.id, task.id));
      }));
    }
    for (const { task, ref } of toCheck) {
      if (draftStatus.get(ref.id) !== 'gone') continue;
      if (alreadyAskedTaskIds.has(task.id)) {
        goneRefs.push({ taskId: task.id, ref });
        continue;
      }
      // A changed candidate queued this run keeps its slot (candidates are keyed by task); the
      // gone draft is checked again next run.
      if (newCandidates[task.id] || queuedActionableTaskIds.has(task.id)) continue;
      addCandidate(task.id, {
        messageId: `draft:${ref.id}`,
        confidence: 'low',
        reason: 'draft-gone',
        sentAt: new Date(nowMs).toISOString(),
        subject: task.title,
        recipients: [],
        taskTitle: task.title,
      });
      goneRefs.push({ taskId: task.id, ref });
      draftsGone += 1;
    }

    // Shadow-draft competence reconcile (#1426). Runs AFTER the message loop so each shadow
    // can be matched to the *nearest eligible* send across the whole window rather than the
    // first newest same-thread message (Finding 6). shadowReconcileOk gates the watermark:
    // any un-scored / un-reconciled shadow flips it false so the carrying Sent message is
    // re-observed next run (the stored watermark is maxDate+1, so holding it keeps that message
    // above the next poll's floor). Declared here (not at the batch loop) so a body-fetch failure
    // below can hold the watermark too.
    let shadowReconcileOk = true;
    if (ctx.actionLogRepo) {
      const { pairs, superseded } = pairShadowsToSends(shadows, principalMessages);

      // A failed mark logs but does NOT hold the watermark: on a retry the winning shadow is
      // already reconciled, so the loser would pair with the very send it lost.
      for (const { shadow, by } of superseded) {
        if (await markShadowSuperseded(ctx, shadow, by)) {
          shadowSuperseded += 1;
        } else {
          shadowSupersedeFailed += 1;
          ctx.log.warn(
            { sourceMessageId: shadow.sourceMessageId, supersededBy: by.sourceMessageId },
            'sent-observe: could not mark shadow superseded — it may pair with a later send',
          );
        }
      }

      for (const { shadow, send } of pairs) {
        // Cap pairs BEFORE fetching bodies: past the per-run judge limit a pair would be fetched
        // only to be dropped, and each fetch is a sequential Nylas call against the tool timeout.
        // Overflow shadows keep reconciled_at unset; hold the watermark so their sends are
        // re-observed next run.
        if (judgePairs.length >= MAX_JUDGE_PAIRS) {
          shadowDeferred += 1;
          shadowReconcileOk = false;
          continue;
        }

        // Finding 7: never judge against a truncated snippet — the LLM would write a false
        // competence score. If the full sent body can't be fetched, don't push the pair and
        // hold the watermark so the send is re-observed next run.
        const cachedBody = fetchedBodies.get(send.id);
        let sentBody: string;
        if (cachedBody !== undefined) {
          sentBody = cachedBody;
        } else {
          try {
            const full = await client.getMessage(send.id);
            sentBody = htmlToPlainText(full.body) || full.snippet || '';
          } catch (err) {
            ctx.log.warn(
              { ...grantSafeErrorFields(err), messageId: send.id, sourceMessageId: shadow.sourceMessageId },
              'ceo-inbox-sent-observe: getMessage failed for shadow reconcile — not scoring, holding watermark',
            );
            shadowFetchFailed += 1;
            shadowReconcileOk = false;
            continue;
          }
        }
        // Don't score inline — collect the pair and judge it in the chunked LLM calls after
        // this loop (see below).
        judgePairs.push({
          sourceMessageId: shadow.sourceMessageId,
          subject: send.subject || shadow.subject,
          shadowBody: shadow.body,
          sentBody,
        });
      }
      if (shadowDeferred > 0) {
        ctx.log.warn(
          { judged: judgePairs.length, deferred: shadowDeferred, max: MAX_JUDGE_PAIRS },
          'sent-observe: more shadow pairs than the per-run judge limit — the rest retry next run',
        );
      }
    }

    // Shadow-draft competence reconcile (#1419 / ADR-029): the pairs are judged in chunks of
    // JUDGE_CHUNK_SIZE, the calls run concurrently to stay inside the tool timeout. A failed chunk
    // leaves its shadow docs' reconciled_at unset — but the stored watermark is maxDate+1, so the
    // carrying Sent message is only re-fetched next run if we HOLD the watermark.
    // shadowReconcileOk tracks that: anything short of a clean, complete response for a chunk
    // flips it false and the watermark-advance guard below blocks the advance. The chunks that
    // did land are stamped, so the retry set shrinks run over run instead of repeating the same
    // failing batch (#2191). Retry is idempotent because already-reconciled shadows are skipped
    // (parseShadowDoc returns null once reconciled_at is set) and diff/completion matching is
    // idempotent via the matched/asked sets.
    if (judgePairs.length > 0 && ctx.infraLlm && ctx.actionLogRepo) {
      const infraLlm = ctx.infraLlm;
      const chunks: ShadowJudgePair[][] = [];
      for (let i = 0; i < judgePairs.length; i += JUDGE_CHUNK_SIZE) {
        chunks.push(judgePairs.slice(i, i + JUDGE_CHUNK_SIZE));
      }

      // Fast tier, so the judge runs with reasoning off. A standard model that can't turn
      // reasoning off (prod's can't) reasoned through the whole output budget on this task,
      // 4000 tokens and three retries, and returned no verdict, overrunning the tool timeout (#2191).
      // The default token budget is ample for a verdict array.
      const verdicts = await Promise.all(
        chunks.map(async (chunk, chunkIndex) => {
          const res = await infraLlm.extract(buildShadowJudgePrompt(chunk), { tier: 'fast' });
          const judged = res.ok
            ? parseShadowJudgeResult(res.text, chunk.map((p) => p.sourceMessageId))
            : null;
          return {
            chunk,
            chunkIndex,
            judged,
            // An empty reply usually means the model spent its whole budget reasoning; say so
            // rather than "malformed", which hid that cause in #2191.
            error: !res.ok ? res.error : res.text.trim() === '' ? 'empty-response' : 'malformed-or-incomplete-response',
            // Diagnostics for a rejected response without logging its text (the reasons
            // paraphrase email content): a reply that doesn't end in ']' was cut off, one that
            // does dropped or rewrote an id.
            responseChars: res.ok ? res.text.length : null,
            endsWithBracket: res.ok ? res.text.trimEnd().endsWith(']') : null,
          };
        }),
      );

      for (const { chunk: batch, chunkIndex, judged, error, responseChars, endsWithBracket } of verdicts) {
        // All-or-nothing per chunk: an LLM error, or a malformed / duplicate-id / incomplete
        // response, fails that WHOLE chunk — write none of its rows, hold the watermark, retry next
        // run. Other chunks are unaffected.
        if (judged === null) {
          shadowJudgeFailed += batch.length;
          shadowReconcileOk = false;
          ctx.log.warn(
            {
              chunkIndex,
              chunkCount: chunks.length,
              sourceMessageIds: batch.map((p) => p.sourceMessageId),
              error,
              responseChars,
              endsWithBracket,
            },
            'sent-observe: shadow judge failed or returned an unusable response — holding watermark',
          );
        } else {
          // Clean response — per-pair idempotent insert (#1432: migration-074 unique index is the
          // durable dedup) + reconciled_at mark (the efficiency guard that lets the watermark advance
          // and skips re-judging next run). A per-pair insert/mark failure holds the watermark for
          // that pair (it re-judges next run) without discarding the pairs that did land.
          for (const pair of batch) {
            const j = judged.get(pair.sourceMessageId)!; // strict parse guarantees exact coverage
            try {
              // Idempotent insert (#1432): the migration-074 partial unique index guarantees one
              // 'shadow_evaluated' row per source_message_id, so a re-run after a failed mark can't
              // double-score. A null return means the row already exists (recorded on a prior run) —
              // that's not an error; we still fall through to mark reconciled_at so the re-run
              // converges. Only a THROW holds the watermark.
              await ctx.actionLogRepo.insertShadowEvaluated({
                taskId: ctx.taskEventId ?? `shadow:${j.sourceMessageId}`,
                conversationId: ctx.conversationId,
                toolName: 'shadow-draft-eval',
                actionRisk: 'none',
                outcome: 'shadow_evaluated',
                taskSummary: `Shadow vs sent (${j.sourceMessageId}): ${j.reason}`,
                payload: { shadow: true, source_message_id: j.sourceMessageId, competence_reason: j.reason },
                competenceFlag: j.sameDecision ? 1 : 0,
                scoredBy: 'shadow-reconciler',
              });
            } catch (err) {
              shadowRecordFailed += 1;
              shadowReconcileOk = false;
              ctx.log.error(
                { ...grantSafeErrorFields(err), sourceMessageId: j.sourceMessageId },
                'sent-observe: shadow competence insert failed — holding watermark',
              );
              continue;
            }

            // Insert succeeded — durably mark the shadow doc reconciled so retry skips it.
            const path = `${SHADOW_SCRATCH_PREFIX}/${j.sourceMessageId}.md`;
            const doc = await ctx.workingDocs.read(path);
            if (!doc) {
              shadowRecordFailed += 1;
              shadowReconcileOk = false;
              ctx.log.warn(
                { sourceMessageId: j.sourceMessageId },
                'sent-observe: shadow doc missing at mark time — holding watermark',
              );
              continue;
            }
            // The autonomy_action_log row inserted above is the authoritative competence signal
            // for scoring (dedup'd by the #1432 unique index). This frontmatter competence_flag
            // is informational only — it may reflect a later re-judge that a deduped (ON CONFLICT
            // DO NOTHING) DB row never recorded, so don't treat it as a source of truth.
            const upd = await ctx.workingDocs.update(path, {
              frontmatter: { ...doc.frontmatter, reconciled_at: new Date().toISOString(), competence_flag: j.sameDecision ? 1 : 0 },
              expectedVersion: doc.version,
            });
            if (!upd.ok) {
              shadowRecordFailed += 1;
              shadowReconcileOk = false;
              ctx.log.warn(
                { sourceMessageId: j.sourceMessageId },
                'sent-observe: shadow doc mark update conflict — holding watermark',
              );
              continue;
            }
            shadowReconciled += 1;
          }
        }
      }
    }

    // Retention cutoff for the rolling evidence docs (ADR-029): blocks older than this are dropped
    // on write. Derived from the same injected `now` the backoff gate uses, so trimming is
    // deterministic under test.
    const cutoffIso = new Date(nowMs - EVIDENCE_RETENTION_DAYS * 86_400_000).toISOString();
    const diffsPersisted = await appendAndTrimDoc(
      ctx,
      PENDING_DIFFS_PATH,
      PENDING_DIFFS_TYPE,
      'Pending voice diffs',
      diffChunks.join(''),
      cutoffIso,
    );
    // Persist matched_draft_ids only when the diffs doc persisted. Include drafts whose diff
    // actually landed this run (newlyDiffedDraftIds); EXCLUDE any whose body-fetch failed (never
    // diffed) so they re-match next run — mirroring the old re-derive-from-pending-diffs behavior.
    // Prune the carried-over set to drafts whose snapshot still exists (a snapshot TTL-sweeps
    // after 7 idle days; once gone it can't be re-matched, so retaining its id is pointless).
    // Tracks whether the matched-draft guard write itself landed. Unlike the old doc-derived
    // guard (which re-derived matched ids from the pending-diffs doc body on every run), the
    // guard is now standalone config with no fallback — extractMatchedDraftIds was deleted.
    // A lost write here means the NEXT run's seed is stale (missing this run's newly-diffed
    // drafts), so matchDraftToSent could re-match an already-diffed draft and append a
    // duplicate diff block. Holding the watermark on a soft-reject/throw re-observes the same
    // Sent message next run, which re-derives and re-writes the guard from scratch.
    let matchedGuardPersisted = true;
    if (diffsPersisted) {
      const snapshotIds = new Set(snapshots.map((s) => s.draftId));
      const nextMatched = new Set([...seedMatchedDraftIds].filter((id) => snapshotIds.has(id)));
      for (const id of newlyDiffedDraftIds) nextMatched.add(id);
      try {
        matchedGuardPersisted = await writeIdSet(store, MATCHED_DRAFT_IDS_KEY, nextMatched, scope);
        if (!matchedGuardPersisted) {
          ctx.log.warn(
            { path: MATCHED_DRAFT_IDS_KEY },
            'ceo-inbox-sent-observe: matched-guard write soft-rejected — holding watermark for retry',
          );
        }
      } catch (err) {
        matchedGuardPersisted = false;
        ctx.log.warn(
          { ...grantSafeErrorFields(err) },
          'ceo-inbox-sent-observe: matched-guard write failed — holding watermark for retry',
        );
      }
    }
    // Persist the candidate queue (config JSON) — replaces the pending-completions.md append.
    // Merge onto a fresh read so we don't clobber a concurrent removal by task-completion; keyed
    // by taskId so a held-watermark retry re-adds idempotently. completionsPersisted is driven by
    // the accessor's own boolean return (not just the catch path) so a storeFact SOFT-reject
    // (dedup 'conflict'/'auto_rejected', result.stored===false with no thrown error) also holds
    // the watermark for retry — a caught-error-only gate would silently advance past a lost write.
    let completionsPersisted = true;
    if (Object.keys(newCandidates).length > 0) {
      try {
        const existing = await readCompletionCandidatesChecked(store, ctx.log, scope);
        if (existing.corrupt) {
          // Merging onto an empty read would erase every queued candidate: write nothing, hold.
          completionsPersisted = false;
          ctx.log.error({ path: COMPLETION_CANDIDATES_KEY }, 'ceo-inbox-sent-observe: the queued candidates are corrupt — new candidates not written, holding watermark');
        } else {
          completionsPersisted = await writeCompletionCandidates(store, { ...existing.map, ...newCandidates }, scope);
        }
        if (!completionsPersisted && !existing.corrupt) {
          ctx.log.warn(
            { path: COMPLETION_CANDIDATES_KEY },
            'ceo-inbox-sent-observe: completion-candidate write soft-rejected (not persisted) — holding watermark for retry',
          );
        }
      } catch (err) {
        completionsPersisted = false;
        ctx.log.warn({ ...grantSafeErrorFields(err) }, 'ceo-inbox-sent-observe: completion-candidate write failed — holding watermark');
      }
    }

    // Persist the asked-task guard AFTER the queue, and only when the queue persisted — writing
    // the guard while the queue write failed would let next run skip re-matching and LOSE the
    // candidate. Runs whenever completionsPersisted, independent of the watermark-advance
    // decision below (a held watermark that still persisted the queue still wants a fresh guard).
    // Prune to currently-open tasks (Joseph's retention choice): a completed/cancelled task drops
    // out of the guard; re-surfacing a since-reopened task is harmless (original send is below the
    // watermark; task-completion re-validates eligibility).
    // Same standalone-config reasoning as matchedGuardPersisted above: the asked-guard has no
    // OKF-derived fallback either, so a lost write here means next run's seed is stale (missing
    // this run's newly-asked task ids), and matchTasksToSent could re-match a task that already
    // has a queued candidate — re-asking about it. Holding the watermark re-observes the
    // carrying Sent message next run, which re-derives and re-writes the guard from scratch.
    let askedGuardPersisted = true;

    if (completionsPersisted) {
      const openIds = new Set(activeTasks.map((t) => t.id));
      const prunedAsked = new Set([...alreadyAskedTaskIds].filter((id) => openIds.has(id)));
      try {
        askedGuardPersisted = await writeIdSet(store, ASKED_TASK_IDS_KEY, prunedAsked, scope);
        if (!askedGuardPersisted) {
          ctx.log.warn(
            { path: ASKED_TASK_IDS_KEY },
            'ceo-inbox-sent-observe: asked-guard write soft-rejected — holding watermark for retry',
          );
        }
      } catch (err) {
        askedGuardPersisted = false;
        ctx.log.warn(
          { ...grantSafeErrorFields(err) },
          'ceo-inbox-sent-observe: asked-guard write failed — holding watermark for retry',
        );
      }
    }

    // Record the sends this run settled (A), now that their results are saved: judged once the
    // judge answered every chunk and the queue write landed (a send with no verdict is settled too),
    // read for facts once the facts are stored. Entries the watermark has passed are pruned: those
    // sends can't be listed again. Not a hold when the write fails: the watermark advancing is what
    // stops a re-read, and holding would bring about the very re-judge this record prevents.
    if (!ledgerUnreadable && !settledUnreadable) {
      const nextSettled: SettledSendMap = {};
      for (const [id, entry] of Object.entries(settled)) if (entry.sentAt >= watermark) nextSettled[id] = entry;
      let settledChanged = Object.keys(nextSettled).length !== Object.keys(settled).length;
      if (judgeOk && completionsPersisted && chunks.length > 0) {
        for (const { msg } of judgeSends) {
          nextSettled[msg.id] = { ...(nextSettled[msg.id] ?? { sentAt: msg.date }), judged: true };
          settledChanged = true;
        }
      }
      if (factsOk && factMsgs.length > 0) {
        for (const msg of factMsgs) {
          nextSettled[msg.id] = { ...(nextSettled[msg.id] ?? { sentAt: msg.date }), facts: true };
          settledChanged = true;
        }
      }
      if (settledChanged) {
        try {
          if (!(await writeSettledSends(store, nextSettled, scope))) {
            ctx.log.error({ key: SETTLED_SENDS_KEY }, 'ceo-inbox-sent-observe: settled-sends write soft-rejected — a held watermark would judge these sends again');
          }
        } catch (err) {
          ctx.log.error({ ...grantSafeErrorFields(err), key: SETTLED_SENDS_KEY }, 'ceo-inbox-sent-observe: settled-sends write failed — a held watermark would judge these sends again');
        }
      }
    }

    // If evidence didn't reach OKF/config, hold the watermark so those messages are re-observed
    // next run (matching is idempotent via the already-matched/asked sets seeded above, so the
    // successful writes won't duplicate).
    const evidencePersisted = diffsPersisted && completionsPersisted;
    // The watermark may only advance when the rolling evidence persisted AND every shadow batch
    // reconciled AND every matched draft's full body was fetched AND both standalone guard
    // writes (matched-draft, asked-task) landed. Any of these failing holds the watermark so the
    // carrying Sent message is re-observed next run instead of being stranded past the
    // `received_after` floor (an orphaned shadow doc is otherwise TTL-swept after 7 idle days; a
    // truncated draft diff would otherwise persist unrepaired; a lost guard write would otherwise
    // let a draft/task double-surface on a later run since neither guard re-derives from OKF any
    // more — extractMatchedDraftIds/extractAskedTaskIds were both deleted in #1438). The sent judge
    // must have answered every chunk and the send ledger must have been read (#2960): otherwise the
    // sends were never judged, and advancing would drop them for good.
    const advanceOk =
      evidencePersisted && shadowReconcileOk && draftEvidenceComplete && matchedGuardPersisted && askedGuardPersisted
      && judgeOk && !ledgerUnreadable && !queuedUnreadable && !settledUnreadable && factsOk;
    if (factsSkipped - factsTooOld > 0) {
      // Error when the watermark moves past them: those sends are never read for facts.
      const fields = { read: factMsgs.length, skipped: factsSkipped - factsTooOld, max: MAX_JUDGE_SENDS };
      const message = 'ceo-inbox-sent-observe: more sends than the per-run facts limit — the oldest are not read for facts';
      if (advanceOk) ctx.log.error(fields, `${message} and the watermark moves past them`);
      else ctx.log.warn(fields, `${message} this run`);
    }
    if (judgeSkipped - judgeTooOld > 0) {
      // Error when the watermark moves past them: those sends are never judged.
      const fields = { judged: judgeSends.length, skipped: judgeSkipped - judgeTooOld, max: MAX_JUDGE_SENDS };
      const message = 'ceo-inbox-sent-observe: more sends than the per-run judge limit — the oldest are not judged';
      if (advanceOk) ctx.log.error(fields, `${message} and the watermark moves past them`);
      else ctx.log.warn(fields, `${message} this run`);
    }

    // Watermark / backfill state transition (#1431).
    //
    // Nylas `received_after`/`received_before` are INCLUSIVE Unix-second bounds, and Nylas returns
    // newest-first — so a single forward floor can only ever walk *forward*, and on truncation the
    // un-fetched messages are the OLDEST in the window (date < minDate). To drain a >SENT_MAX_SCAN
    // backlog without stranding that tail we keep the watermark PINNED at its floor and walk a
    // descending `received_before` ceiling (backfillBefore) down toward it across runs, jumping the
    // watermark to backfillTarget + 1 only once the oldest sub-window is drained. That way the
    // watermark never sits above an un-drained message.
    //
    // `advanceOk` still gates everything: any evidence-persist / shadow / guard failure holds ALL
    // state (no watermark move, no backfill-key move) so the same window is re-observed next run
    // (matching is idempotent via the already-matched/asked/reconciled guards).
    let watermarkAdvancedTo: number | null = null;
    // True after this run if a drain is still underway (fed to the caller/logs).
    let backfillStillActive = backfillActive;
    const heldSinceRaw = await readScoped(store, scope, HELD_SINCE_KEY);
    const heldSinceMs = heldSinceRaw && heldSinceRaw !== EPOCH ? Number(heldSinceRaw) : Number.NaN;
    if (advanceOk && Number.isFinite(heldSinceMs)) {
      // A clean run ends the hold. A soft-rejected clear only risks one early escalation later.
      await writeScoped(store, scope, HELD_SINCE_KEY, EPOCH);
    }
    if (advanceOk) {
      if (backfillActive) {
        if (messages.length > 0 && truncated) {
          // Still an older tail below minDate — descend the ceiling; watermark stays pinned.
          // minDate is INCLUSIVE, so the boundary second is re-scanned next run; this guarantees a
          // same-second group split by the SENT_MAX_SCAN ceiling is never lost (the re-scan is
          // idempotent via the matched/asked/reconciled guards). Progress is guaranteed because
          // truncation means messages strictly older than minDate exist, so the next scan yields a
          // strictly lower minDate — barring ≥500 sends in one second, impossible for one Sent box.
          // ConfigStore.set can SOFT-REJECT (stored:false) without throwing (#1438); a lost descend
          // just re-scans the same window next run (idempotent), but we log it so a stalled drain
          // (ceiling never moving) is visible rather than silent.
          const res = await writeScoped(store, scope, BACKFILL_BEFORE_KEY, String(minDate));
          if (!res.stored) {
            ctx.log.warn(
              { floor: watermark, ceiling: backfillBefore, nextCeiling: minDate },
              'ceo-inbox-sent-observe: backfill ceiling descend not persisted — re-scanning same window next run',
            );
          }
          backfillStillActive = true;
        } else if (truncated) {
          // Anomalous empty page carrying a lingering cursor: listAllMessages reports
          // truncated=true with zero messages (see its "empty page with a cursor" guard), and its
          // comment is explicit that this must NOT be read as a fully-drained window. With no
          // messages there's no new minDate to descend to, so hold everything — no watermark jump,
          // no key clear — and retry next run, exactly like the !advanceOk path. Completing here
          // would strand the un-walked tail, the precise failure this drain exists to prevent.
          ctx.log.warn(
            { floor: watermark, ceiling: backfillBefore },
            'ceo-inbox-sent-observe: backfill page reported truncated with zero messages — holding, retrying next run',
          );
          backfillStillActive = true;
        } else {
          // Drain complete (window fully scanned, or emptied by deletions). Jump the watermark past
          // the newest date captured when the backlog was detected, then clear the backfill keys.
          // Math.max(watermark, backfillTarget) FLOOR-GUARDS the jump: the watermark must never move
          // backward, so even a desynced/lost target (read as 0 after a soft-rejected write) advances
          // to the pinned floor + 1 — triggering a fresh forward re-scan (idempotent), never a reset
          // to epoch. Each write is checked (#1438): the drain only counts as finished once the
          // BACKFILL_BEFORE key actually clears, so a lost clear re-completes next run (empty window,
          // monotonically increasing watermark) instead of silently stranding an active-but-stale drain.
          watermarkAdvancedTo = Math.max(watermark, backfillTarget) + 1;
          const wRes = await writeScoped(store, scope, WATERMARK_KEY, String(watermarkAdvancedTo));
          const bRes = await writeScoped(store, scope, BACKFILL_BEFORE_KEY, EPOCH);
          const tRes = await writeScoped(store, scope, BACKFILL_TARGET_KEY, EPOCH);
          backfillStillActive = !bRes.stored; // still "active" next run if the ceiling didn't clear
          if (!wRes.stored || !bRes.stored || !tRes.stored) {
            ctx.log.warn(
              { watermarkStored: wRes.stored, beforeCleared: bRes.stored, targetCleared: tRes.stored, watermarkAdvancedTo },
              'ceo-inbox-sent-observe: backfill completion writes only partially persisted — will reconcile next run',
            );
          }
        }
      } else if (messages.length > 0) {
        // `watermark > 0` always holds off a drain here: a zero watermark without a drain is seeded
        // above and never reaches this point (#2960). Kept as a guard.
        if (truncated && watermark > 0) {
          // A real gap above a known floor exceeded the scan ceiling: begin an oldest-first drain.
          // Record the newest date (the watermark jumps here on completion) and set the first
          // ceiling to this batch's oldest. The watermark is NOT advanced — it stays the drain's
          // floor, so it never sits above an un-drained message.
          //
          // Order + guard matters (#1438): the TARGET write can SOFT-REJECT (stored:false) — e.g.
          // overwriting the EPOCH sentinel a prior drain left. We write TARGET first and only set the
          // BEFORE ceiling once TARGET has actually landed, so the drain can never become active with
          // a missing target (the (before>0, target=0) state that would later reset the watermark to
          // epoch on completion). If TARGET doesn't land, we hold: the watermark is already pinned, so
          // next run re-scans the same truncated window and retries entry.
          const tRes = await writeScoped(store, scope, BACKFILL_TARGET_KEY, String(maxDate));
          const bRes = tRes.stored
            ? await writeScoped(store, scope, BACKFILL_BEFORE_KEY, String(minDate))
            : { stored: false };
          backfillStillActive = bRes.stored;
          if (!tRes.stored || !bRes.stored) {
            ctx.log.warn(
              { targetStored: tRes.stored, ceilingStored: bRes.stored, maxDate, minDate },
              'ceo-inbox-sent-observe: could not fully persist backfill entry — watermark held, retrying next run',
            );
          }
        } else {
          // Normal forward advance to newest + 1 (mirrors the inbound email adapter's
          // `this.lastSeenTimestamp = msg.date + 1`). Covers the non-truncated steady state. A mailbox's
          // first pass never gets here: it seeds the watermark to now and reads nothing (#2960).
          const next = maxDate + 1;
          const res = await writeScoped(store, scope, WATERMARK_KEY, String(next));
          if (res.stored) {
            watermarkAdvancedTo = next;
          } else {
            ctx.log.error({ mailbox: scope.id, next }, 'ceo-inbox-sent-observe: watermark advance soft-rejected — this window is read again next run');
          }
        }
      }
    } else if (messages.length > 0) {
      const holdReason = !evidencePersisted
        ? 'ceo-inbox-sent-observe: evidence persistence failed — holding watermark for retry'
        : !draftEvidenceComplete
          ? 'ceo-inbox-sent-observe: draft body fetch failed — holding watermark for retry'
          : !shadowReconcileOk
            ? 'ceo-inbox-sent-observe: shadow reconcile failed — holding watermark for retry'
            : ledgerUnreadable
              ? 'ceo-inbox-sent-observe: send ledger unreadable, task matching skipped — holding watermark for retry'
              : queuedUnreadable
                ? 'ceo-inbox-sent-observe: queued candidates unreadable, sent judge skipped — holding watermark for retry'
                : settledUnreadable
                ? 'ceo-inbox-sent-observe: settled-sends record unreadable, sent judge and facts skipped — holding watermark for retry'
                : !judgeOk
                  ? 'ceo-inbox-sent-observe: sent judge failed — holding watermark for retry'
                  : !factsOk
                    ? 'ceo-inbox-sent-observe: sent facts failed — holding watermark for retry'
                    : 'ceo-inbox-sent-observe: guard write failed — holding watermark for retry';
      // One held run is routine (it retries tomorrow); a watermark held for days is a stuck
      // observer. #2191 sat at warn for a month, so escalate once the hold outlives a few runs.
      // Measured from the first held run, not from the watermark (see HELD_SINCE_KEY).
      if (!Number.isFinite(heldSinceMs)) {
        await writeScoped(store, scope, HELD_SINCE_KEY, String(nowMs));
      }
      const heldDays = Number.isFinite(heldSinceMs) ? (nowMs - heldSinceMs) / 86_400_000 : 0;
      const holdFields = {
        path: PENDING_DIFFS_PATH,
        evidencePersisted,
        shadowReconcileOk,
        draftEvidenceComplete,
        matchedGuardPersisted,
        askedGuardPersisted,
        judgeOk,
        ledgerUnreadable,
        queuedUnreadable,
        settledUnreadable,
        judgeFailed,
        judgeSkipped,
        factsOk,
        factsFailedChunks,
        heldDays: Math.round(heldDays),
        shadowJudgeFailed,
        shadowDeferred,
        shadowFetchFailed,
        shadowRecordFailed,
      };
      if (heldDays > HELD_WATERMARK_ERROR_DAYS) {
        ctx.log.error(holdFields, `${holdReason} (watermark held ${Math.round(heldDays)} days)`);
      } else {
        ctx.log.warn(holdFields, holdReason);
      }
    }

    // Truncation is loud until the backlog is drained (#1431). With a real floor it means a drain is
    // in progress (older tail still to come). A zero watermark with truncation is only reachable
    // with an active backfill whose floor was lost.
    if (truncated) {
      if (watermark > 0) {
        ctx.log.warn(
          {
            scanned: messages.length,
            maxScan: SENT_MAX_SCAN,
            floor: watermark,
            ceiling: backfillActive ? backfillBefore : null,
            nextCeiling: Number.isFinite(minDate) ? minDate : null,
            backfillTarget: backfillActive ? backfillTarget : maxDate,
          },
          `ceo-inbox-sent-observe: Sent window exceeded the ${SENT_MAX_SCAN}-message scan ceiling — ` +
            'draining the older tail oldest-first across successive runs (backfill in progress).',
        );
      } else {
        ctx.log.warn(
          {
            scanned: messages.length,
            maxScan: SENT_MAX_SCAN,
            advancedTo: watermarkAdvancedTo,
          },
          `ceo-inbox-sent-observe: Sent window exceeded the ${SENT_MAX_SCAN}-message scan ceiling with an ` +
            'active backfill but no watermark floor — the older tail may not be fully drained.',
        );
      }
    }

    // A mid-drain empty window is not "idle" — it completes the drain (handled above), so only a
    // genuinely empty forward poll registers the idle backoff.
    if (messages.length === 0 && !backfillActive) {
      await writeScoped(store, scope, IDLE_BACKOFF_KEY, String(nowMs));
    } else {
      await writeScoped(store, scope, IDLE_BACKOFF_KEY, EPOCH);
    }

    // A gone draft is nothing to wait on: drop its ref once its candidate is saved, so the next
    // run does not ask again. Best-effort and last: every guard and the watermark are written by
    // now, so a cleanup stalled on a row lock cannot cost the saved question, and none starts once
    // the tool deadline has passed. A ref left behind is checked again once the task leaves the
    // asked set.
    if (completionsPersisted) {
      for (const { taskId, ref } of goneRefs) {
        if (ctx.deadline !== undefined && Date.now() >= ctx.deadline - GONE_CLEANUP_RESERVE_MS) break;
        try {
          // Bounded by the deadline: a row lock must not hold the tool past it. A cleanup cut short
          // is retried (the ref is still there next run); the late UPDATE's failure is logged.
          const cleanup = ctx.taskRepo.removeRefs(taskId, [ref]);
          if (ctx.deadline === undefined) {
            await cleanup;
          } else {
            let timer: NodeJS.Timeout | undefined;
            const outcome = await Promise.race([
              cleanup,
              new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, ctx.deadline! - GONE_CLEANUP_RESERVE_MS - Date.now())); }),
            ]).finally(() => clearTimeout(timer));
            if (outcome === 'timeout') {
              cleanup.catch((err: unknown) => ctx.log.warn({ err, taskId }, 'ceo-inbox-sent-observe: the timed-out gone-draft cleanup failed later'));
              ctx.log.warn({ taskId }, 'ceo-inbox-sent-observe: dropping a gone draft ran past the deadline — retried next run');
              break;
            }
          }
        } catch (err) {
          ctx.log.warn({ err, taskId }, 'ceo-inbox-sent-observe: could not drop a gone draft from its task');
        }
      }
    }

    ctx.log.info(
      {
        mailboxId: scope.id,
        messagesScanned: messages.length,
        draftMatches,
        taskCandidates,
        refCandidates,
        judgeCandidates,
        judgeFailed,
        judgeSkipped,
        judgeDroppedEntries: judgeDropped,
        judgeHeldBack,
        judgeAlreadySettled,
        factsAlreadySettled,
        factsDroppedEntries: factsDropped,
        factsStored,
        factsFailedChunks,
        factConflicts,
        factsSkipped,
        factsRateLimited,
        ledgerUnreadable,
        draftsGone,
        draftCheckFailed,
        shadowReconciled,
        shadowJudgeFailed,
        shadowDeferred,
        shadowFetchFailed,
        shadowRecordFailed,
        shadowSuperseded,
        shadowSupersedeFailed,
        watermarkAdvancedTo,
        watermarkHeld: messages.length > 0 && !advanceOk,
        backfillStillActive,
      },
      'ceo-inbox-sent-observe: run complete',
    );

    return {
      success: true,
      data: {
        messages_scanned: messages.length,
        draft_matches: draftMatches,
        task_candidates: taskCandidates,
        // Of task_candidates (#2920, #2960): queued from a judge verdict (ref_candidates: of those,
        // on a task the send's draft or thread ref hinted), and raised because a task's draft left
        // Drafts unsent.
        ref_candidates: refCandidates,
        judge_candidates: judgeCandidates,
        // Sends in judge chunks that failed this run; they are judged again next run.
        judge_failed: judgeFailed,
        // Sends never judged: past the per-run limit, or older than MAX_LEARN_SEND_AGE_SEC (the
        // watermark is not held for them).
        judge_skipped: judgeSkipped,
        // Verdict entries dropped one by one (unsure, unrelated or malformed); the rest of the
        // answer stood. Facts the same.
        judge_dropped_entries: judgeDropped,
        // Sends kept from the judge by a hold rule (already judged, behind a queued candidate,
        // waiting on a sibling draft, a held thread, or a ref to an asked task).
        judge_held_back: judgeHeldBack,
        facts_dropped_entries: factsDropped,
        // Facts from the principal's sends (#2960): stored (in memory or on a contact record), chunks
        // that failed (the watermark holds and they are read again next run), conflicts put on the
        // learning digest, and sends past the per-run limit or too old (never read for facts).
        facts_stored: factsStored,
        facts_failed_chunks: factsFailedChunks,
        fact_conflicts: factConflicts,
        facts_skipped: factsSkipped,
        // 1 when the fact write rate limit stopped this run's facts part-way (summed: mailboxes).
        facts_rate_limited: factsRateLimited,
        // True when the send ledger could not be read: task matching was skipped, watermark held.
        ledger_unreadable: ledgerUnreadable,
        drafts_gone: draftsGone,
        draft_check_failed: draftCheckFailed,
        shadow_reconciled: shadowReconciled,
        // Shadow pairs held back this run, by cause (#2191); each retries next run.
        shadow_judge_failed: shadowJudgeFailed,
        shadow_deferred: shadowDeferred,
        shadow_fetch_failed: shadowFetchFailed,
        shadow_record_failed: shadowRecordFailed,
        // Shadows a later shadow on the same thread superseded (#2195); never scored.
        shadow_superseded: shadowSuperseded,
        shadow_supersede_failed: shadowSupersedeFailed,
        watermark_advanced_to: watermarkAdvancedTo,
        // True when this run saw mail but kept the watermark so it re-observes it next run.
        watermark_held: messages.length > 0 && !advanceOk,
        backfill_active: backfillStillActive,
        // True when the open-task set exceeded the pagination safety ceiling, so task-completion
        // matching this run considered only a partial set (#1433).
        tasks_truncated: openTasksTruncated,
        skipped_backoff: false,
      },
    };
  }
}
