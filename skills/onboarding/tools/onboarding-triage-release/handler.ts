// handler.ts — onboarding-triage-release (#2360).
//
// Lifts the onboarding triage hold so the inbox heartbeat starts triaging. Only once the
// principal has heard what to expect: the inbox-expectations topic subtask (created by
// onboarding) must be done, not declined. Marking that topic done can be what completes the
// onboarding task (it was the last open topic), so a completed run's task counts too.
//
// Once released, it counts each mailbox's unread backlog: the unread INBOX mail before the start
// line, which triage leaves alone (#2800). Counts only, never message content, so the coordinator
// can tell the principal and offer a short sweep (ceo-inbox's sweep_since). Bounded by one shared
// time budget, and per mailbox by a count cap and a page cap.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import type { TaskRepo } from '../../../../src/db/task-repo.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';
import type { OnboardingService } from '../../../../src/onboarding/onboarding-service.js';
import { ONBOARDING_CREATED_BY } from '../../../../src/onboarding/constants.js';
import { findOpenOnboardingTask } from '../../../../src/onboarding/state.js';
import { DECLINED_TAG, INBOX_EXPECTATIONS_TOPIC, listChildren, topicSubtasks } from '../../../../src/onboarding/subtasks.js';
import { isTriageCandidate } from '../../../../src/principal-mailboxes/triage-candidate.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { NYLAS_MAX_LIST_LIMIT } from '../../../_shared/ceo-nylas-client.js';
import { curiaOwnAddresses } from '../../../_shared/curia-own-addresses.js';
import type { CallBudget } from '../../../../src/util/call-budget.js';
import { formatDisplayTimezone, toLocalIso } from '../../../../src/time/timestamp.js';

/** Backlog messages counted per mailbox, at most; past it the count reads "over". */
export const BACKLOG_COUNT_CAP = 200;
/** The short sweep onboarding offers, in days before the start line. */
const SWEEP_OFFER_DAYS = 14;
/** How far back ceo-inbox-list lets a sweep reach (its SWEEP_MAX_DAYS): a later cutoff is not offered. */
const SWEEP_MAX_DAYS = 366;
/** How long the count may take, so it ends well inside the tool's 60 s and the release still reports. */
const BACKLOG_COUNT_TIMEOUT_MS = 25_000;
/** The count stops this long before the tool's own deadline, so the release result still gets back. */
const DEADLINE_MARGIN_MS = 10_000;
const NOT_IN_TIME = 'The unread backlog could not be counted in time.';
/** Pages read per mailbox, at most: room for filtered (Curia's own) mail alongside the cap. */
const BACKLOG_PAGE_CAP = Math.ceil(BACKLOG_COUNT_CAP / NYLAS_MAX_LIST_LIMIT) * 2;

export class OnboardingTriageReleaseHandler implements ToolHandler {
  constructor(private readonly countTimeoutMs = BACKLOG_COUNT_TIMEOUT_MS) {}

  async execute(ctx: ToolContext): Promise<ToolResult> {
    const svc = ctx.onboardingService;
    const repo = ctx.taskRepo;
    if (!svc || !repo) {
      return { success: false, error: 'onboarding-triage-release requires the onboardingService and taskRepo capabilities' };
    }
    try {
      const parent = await findOpenOnboardingTask(repo) ?? await completedRunTask(svc, repo);
      if (!parent) return { success: false, error: 'No onboarding is under way: there is no open onboarding task.' };
      const inboxDone = topicSubtasks(await listChildren(repo, parent.id), ctx.log)
        // Declined means the principal did not hear it through: triage stays held.
        .some((s) => s.topicId === INBOX_EXPECTATIONS_TOPIC && s.task.status === 'done' && !s.task.tags.includes(DECLINED_TAG));
      if (!inboxDone) {
        return {
          success: false,
          error:
            `Triage stays held until the principal has heard what to expect in their inbox: the ` +
            `'${INBOX_EXPECTATIONS_TOPIC}' topic must be marked done (not declined) first. If they ` +
            'declined it, triage stays held; they can switch Email triage on in Settings.',
        };
      }
      await svc.releaseTriageHold();
      ctx.log.info({ taskId: parent.id }, 'onboarding: triage hold released');
      // The hold is lifted: an invalid timezone (the formatters throw on one) falls back to UTC
      // rather than reporting the release as failed.
      let timezone = ctx.timezone ?? 'UTC';
      let displayTimezone: string;
      try {
        displayTimezone = formatDisplayTimezone(timezone, new Date());
      } catch (err) {
        ctx.log.warn({ err, timezone }, 'onboarding-triage-release: invalid timezone; using UTC');
        timezone = 'UTC';
        displayTimezone = formatDisplayTimezone(timezone, new Date());
      }
      return {
        success: true,
        data: {
          released: true,
          mailboxes: await backlogCounts(ctx, timezone, this.countTimeoutMs),
          displayTimezone,
        },
      };
    } catch (err) {
      ctx.log.error({ err }, 'onboarding-triage-release failed');
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/**
 * The current run's onboarding task once it is done: completing the last topic completes it, and
 * that topic may be inbox-expectations. Only the run state's own task, created by the program as
 * a parent; a cancelled run is not a completed one.
 */
async function completedRunTask(
  svc: Pick<OnboardingService, 'readState'>,
  repo: Pick<TaskRepo, 'getTask'>,
): Promise<TaskRow | null> {
  const state = await svc.readState();
  if (!state) return null;
  const task = await repo.getTask(state.taskId);
  if (!task || task.status !== 'done' || task.parentTaskId || task.createdBy !== ONBOARDING_CREATED_BY) return null;
  return task;
}

/** One mailbox's backlog, as the tool returns it. */
type BacklogEntry = {
  mailbox: string;
  mailbox_label: string;
  /** In the principal's timezone. Null: a legacy mailbox with no start line, whose unread mail is all triaged. */
  triage_start_at: string | null;
  /** The sweep's cutoff, SWEEP_OFFER_DAYS before the start line, to pass to ceo-inbox-list unchanged. */
  sweep_since?: string;
  /** True when that cutoff is further back than a sweep may reach: count it, do not offer it. */
  sweep_too_old?: true;
  unread_before_start?: number;
  /** In the SWEEP_OFFER_DAYS days before the start line. */
  unread_in_sweep_window?: number;
  /** True when counting stopped before the end: that count is "over". */
  before_start_over?: true;
  sweep_window_over?: true;
  /** True when counting ended early without passing the cap: the counts are lower bounds. */
  count_incomplete?: true;
  count_error?: string;
};

/**
 * Each live mailbox's unread backlog. Never throws: the hold is already lifted, so a mailbox that
 * cannot be counted says so in its entry and the release still stands. On a timeout the mailboxes
 * stay listed, with the counts that finished and a `count_error` on the rest, so an offer still
 * has its mailbox ids and cutoffs. Only when no mailbox is known is `mailboxes` a bare `{ count_error }`.
 */
async function backlogCounts(ctx: ToolContext, timezone: string, timeoutMs: number): Promise<BacklogEntry[] | { count_error: string }> {
  const mailboxes = ctx.principalMailboxes;
  if (!mailboxes) return { count_error: 'No principal mailbox is available to count.' };
  // The count's own budget: its page requests stop at it, and so do Retry-After waits.
  const abort = new AbortController();
  const deadline = Math.min(Date.now() + timeoutMs, (ctx.deadline ?? Infinity) - DEADLINE_MARGIN_MS);
  const budget = { signal: abort.signal, deadline };
  const onToolAbort = () => abort.abort();
  // An already-aborted signal never fires its listener: forward it now.
  if (ctx.signal?.aborted) abort.abort();
  ctx.signal?.addEventListener('abort', onToolAbort, { once: true });
  const entries: BacklogEntry[] = [];
  const counted = new Set<BacklogEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<BacklogEntry[] | { count_error: string }>((resolve) => {
    const budgetMs = Math.max(0, deadline - Date.now());
    timer = setTimeout(() => {
      abort.abort();
      ctx.log.warn({ budgetMs }, 'onboarding-triage-release: backlog count timed out; the release stands');
      resolve(entries.length > 0
        ? entries.map((e) => (counted.has(e) ? e : { ...e, count_error: NOT_IN_TIME }))
        : { count_error: NOT_IN_TIME });
    }, budgetMs);
  });
  try {
    return await Promise.race([countAll(ctx, mailboxes, budget, timezone, entries, counted), timedOut]);
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onToolAbort);
  }
}

/** A mailbox's start line and sweep cutoff, in the principal's timezone (already checked valid). */
function startLineFields(startAt: Date | null, timezone: string): Pick<BacklogEntry, 'triage_start_at' | 'sweep_since' | 'sweep_too_old'> {
  if (!startAt) return { triage_start_at: null };
  const startSec = Math.floor(startAt.getTime() / 1000);
  const cutoffSec = startSec - SWEEP_OFFER_DAYS * 86_400;
  const triageStartAt = toLocalIso(startSec, timezone);
  if (Date.now() - cutoffSec * 1000 > SWEEP_MAX_DAYS * 86_400_000) return { triage_start_at: triageStartAt, sweep_too_old: true };
  return { triage_start_at: triageStartAt, sweep_since: toLocalIso(cutoffSec, timezone) ?? undefined };
}

/** Lists the mailboxes into `entries` first, then counts them; each entry joins `counted` once settled. */
async function countAll(
  ctx: ToolContext,
  mailboxes: NonNullable<ToolContext['principalMailboxes']>,
  budget: CallBudget,
  timezone: string,
  entries: BacklogEntry[],
  counted: Set<BacklogEntry>,
): Promise<BacklogEntry[] | { count_error: string }> {
  let list: Awaited<ReturnType<typeof mailboxes.list>>;
  try {
    list = await mailboxes.list();
  } catch (err) {
    ctx.log.warn({ ...grantSafeErrorFields(err) }, 'onboarding-triage-release: could not list mailboxes to count');
    return { count_error: 'The mailboxes could not be listed to count their backlog.' };
  }
  const startLines = new Map<BacklogEntry, Date>();
  for (const m of list) {
    const entry: BacklogEntry = { mailbox: m.id, mailbox_label: m.label, ...startLineFields(m.triageStartAt, timezone) };
    entries.push(entry);
    if (m.triageStartAt) startLines.set(entry, m.triageStartAt);
    else counted.add(entry);
  }
  // curiaOwnAddresses documents that it never throws; this catch is defensive, so a future
  // change to it cannot turn a counted release into a failed one.
  try {
    const curiaEmails = await curiaOwnAddresses(ctx, 'onboarding-triage-release');
    await Promise.all([...startLines].map(async ([entry, startAt]) => {
      try {
        const client = await mailboxes.ceoClient(entry.mailbox, ctx.log, budget);
        Object.assign(entry, await countBacklog(client, curiaEmails, startAt));
      } catch (err) {
        ctx.log.warn({ mailboxId: entry.mailbox, ...grantSafeErrorFields(err) }, 'onboarding-triage-release: backlog count failed');
        entry.count_error = 'The unread backlog could not be counted.';
      }
      counted.add(entry);
    }));
  } catch (err) {
    ctx.log.warn({ ...grantSafeErrorFields(err) }, 'onboarding-triage-release: could not read Curia\'s own addresses to count');
    for (const entry of startLines.keys()) {
      if (!counted.has(entry)) {
        entry.count_error = 'The unread backlog could not be counted.';
        counted.add(entry);
      }
    }
  }
  return entries;
}

type BacklogPage = { messages: Array<Parameters<typeof isTriageCandidate>[0]>; nextCursor?: string };

/**
 * Unread INBOX mail before the start line, newest first, with the keep rule triage uses (so
 * Curia's own mail is not counted), stopping past BACKLOG_COUNT_CAP. Pages are newest first, so
 * the sweep window's count is exact once a message older than the window has been seen. May throw.
 */
export async function countBacklog(
  client: { listMessagesPage(o: { folder: string; unread: boolean; receivedBefore: number; limit: number; pageToken?: string }): Promise<BacklogPage> },
  curiaEmails: ReadonlySet<string>,
  startAt: Date,
): Promise<Pick<BacklogEntry, 'unread_before_start' | 'unread_in_sweep_window' | 'before_start_over' | 'sweep_window_over' | 'count_incomplete'>> {
  const startSec = Math.floor(startAt.getTime() / 1000);
  const windowSec = startSec - SWEEP_OFFER_DAYS * 86_400;
  let total = 0;
  let inWindow = 0;
  let pastWindow = false;
  let cursor: string | undefined;
  const stopped = () => ({
    unread_before_start: Math.min(total, BACKLOG_COUNT_CAP),
    unread_in_sweep_window: Math.min(inWindow, BACKLOG_COUNT_CAP),
    before_start_over: true as const,
    ...(pastWindow ? {} : { sweep_window_over: true as const }),
  });
  // Ended before the end without passing the cap (page cap, looping cursor): lower bounds, not "over".
  const incomplete = () => ({ unread_before_start: total, unread_in_sweep_window: inWindow, count_incomplete: true as const });
  for (let page = 0; page < BACKLOG_PAGE_CAP; page++) {
    const fetched = await client.listMessagesPage({
      // received_before is inclusive: the start line's own second is triage's.
      folder: 'INBOX', unread: true, receivedBefore: startSec - 1, limit: NYLAS_MAX_LIST_LIMIT,
      ...(cursor ? { pageToken: cursor } : {}),
    });
    // A cursor that points back at the page just read would repeat it forever: stop before counting it twice.
    if (cursor && fetched.nextCursor === cursor) return incomplete();
    for (const m of fetched.messages) {
      // Checked here too, so a provider that ignores received_before cannot count triaged mail.
      if (!isTriageCandidate(m, curiaEmails) || m.date >= startSec) continue;
      total += 1;
      if (m.date >= windowSec) inWindow += 1;
      else pastWindow = true;
      if (total > BACKLOG_COUNT_CAP) return stopped();
    }
    if (!fetched.nextCursor) return { unread_before_start: total, unread_in_sweep_window: inWindow };
    cursor = fetched.nextCursor;
  }
  return incomplete();
}
