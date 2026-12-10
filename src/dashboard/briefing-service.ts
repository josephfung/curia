// briefing-service.ts — reads and actions for the principal home (#2340).
//
// Each method backs one console card. A failure throws (or, for the bullpen,
// reports unavailable) so the card can show an error instead of a false zero.

import type { Pool } from 'pg';
import type { ActivityService } from '../activity/activity-service.js';
import type { ActivityItem } from '../activity/types.js';
import { hiddenToolNames, minutesForCall, timeSavedDetail, timeSavedHelp, UNDESCRIBED_CALL_MINUTES, visibleToolNames } from '../activity/describers.js';
import { OPEN_TASK_STATUSES } from '../agents/prompts/backlog-line.js';
import type { ActionLogRepo } from '../autonomy/action-log-repo.js';
import type { DisclosureDecisionRecorder } from '../autonomy/disclosure-decisions.js';
import type { EventBus } from '../bus/bus.js';
import type { ContactService } from '../contacts/contact-service.js';
import { TaskTerminalStateError, type TaskRepo } from '../db/task-repo.js';
import type { Logger } from '../logger.js';
import type { ExecutionLayer } from '../skills/execution.js';
import {
  AGGREGATE_CACHE_MS,
  AGGREGATE_STALE_MS,
  BULLPEN_IN_FLIGHT_MS,
  HISTOGRAM_DAYS,
  STATS_WINDOW_DAYS,
  addCalendarDays,
  approvalNeedsDraft,
  approvalReviewSummary,
  hiccupsOver,
  isValidTimeZone,
  localDayKey,
  localMidnight,
  shapeHistogramFromCounts,
  type HistogramCount,
  type HistogramModel,
  type JobOutcome,
} from './briefing.js';
import {
  approveFromConsole,
  denyFromConsole,
  reviewFromConsole,
  type ApprovalOutcome,
  type ApprovalReview,
  type HeldDraftView,
} from './console-approval.js';

const CLEARED_BY = ['principal', 'console', 'ceo'];
const DONE_OUTCOMES: readonly JobOutcome[] = ['success', 'partial'];
const ALL_OUTCOMES: readonly JobOutcome[] = ['success', 'partial', 'failed'];

export interface WaitingTask {
  id: string;
  title: string;
  dueAt: string;
}

export interface WaitingApproval {
  id: number;
  title: string;
  createdAt: string;
  toolName: string;
  summary: string;
  /** True when Approve must wait for the mailbox draft to be loaded. */
  needsDraft: boolean;
}

export interface WaitingResponse {
  timezone: string;
  tasks: WaitingTask[];
  approvals: WaitingApproval[];
  clearedToday: number;
  curiaHandling: number;
}

export interface StatsResponse {
  timezone: string;
  /**
   * Estimated principal-minutes in the current and previous 7 local days.
   * Visible calls use their describer weight. Calls with no describer add
   * `UNDESCRIBED_CALL_MINUTES` each (ADR-058). Hidden describers add zero.
   * `help` is the tile footnote. `detail` is the longer note.
   */
  minutesSaved: { current: number; previous: number; help: string; detail: string };
  done: { current: number; previous: number };
  /** Open principal-owned tasks (every OPEN_TASK_STATUSES status), and how many are past due. */
  openTasks: { total: number; overdue: number };
  hiccups: { current: number; byDay: number[] };
  /**
   * Jobs in the last 7 local days where a policy guard held or refused something by design
   * (#2587): a band hold, a principal-send refusal, a blocked recipient. Not hiccups, but
   * shown beside them so a careful day is visible without reading as a broken one.
   */
  held: { current: number };
  handledSinceYesterday: number;
}

export interface HiccupsResponse {
  timezone: string;
  /** The local day asked for, or null for the tile's whole 7-day window. */
  day: string | null;
  /** Hiccup jobs the tile and histogram count for that window. */
  total: number;
  /** Those jobs as Recent Activity rows, newest first, at most MAX_HICCUP_ITEMS. */
  items: ActivityItem[];
}

export interface BullpenResponse {
  available: boolean;
  count: number;
  agents: string[];
}

export interface BriefingDeps {
  pool: Pool;
  actionLogRepo: Pick<ActionLogRepo, 'findAllPending' | 'findById' | 'resolveRow' | 'rejectStaleApproval' | 'insert'>;
  taskRepo: Pick<TaskRepo, 'listTasks' | 'updateTask'>;
  contactService: Pick<ContactService, 'findContactBySystemRole'>;
  executionLayer?: Pick<ExecutionLayer, 'invoke' | 'confirmPinnedSendResolution'>;
  disclosureDecisions?: Pick<DisclosureDecisionRecorder, 'recordForApproval'>;
  cardUse?: Pick<import('../secrets/card-use-service.js').CardUseCapability, 'decline'>;
  deleteMailboxDraft?: (account: string | undefined, draftId: string) => Promise<void>;
  loadHeldDraft?: (account: string | undefined, draftId: string) => Promise<HeldDraftView | null>;
  bus?: Pick<EventBus, 'publish'>;
  /** Renders the hiccup list. Without it, hiccups() throws and the route reports an error. */
  activity?: Pick<ActivityService, 'listByIds'>;
  /**
   * Tools with no code describer that a deterministic signal marks as writes
   * (ADR-059). With no learned row yet, they count toward hiccups as the feed's
   * "took N actions" does.
   */
  knownWriteTools?: () => Iterable<string>;
  officeTimezone: string;
  logger: Logger;
}

/** Delegated work can finish after the window's end. Matches audit-log-repo's tail. */
const DELEGATION_TAIL_MS = 6 * 60 * 60 * 1000;
const MAX_DELEGATION_DEPTH = 10;
/** Rows the hiccup list renders. The response's `total` still counts every hiccup. */
const MAX_HICCUP_ITEMS = 100;

interface BriefingWindow {
  model: HistogramModel;
  /** Principal-minutes per histogram day, same index and clock as `model.days`. */
  minutesByDay: number[];
  /** Root ids of partial and failed jobs, newest first, with their local day. */
  hiccupRoots: { id: string; day: string }[];
  /** Jobs with a policy hold per histogram day (#2587), same index as `model.days`. */
  heldByDay: number[];
}

export class BriefingService {
  private modelCache: { key: string; loadedAt: number; window: BriefingWindow } | null = null;
  private inflight: { key: string; promise: Promise<BriefingWindow> } | null = null;
  private warmTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: BriefingDeps) {}

  /**
   * Re-read the 14-day model every AGGREGATE_CACHE_MS, so a console load is
   * served from memory instead of waiting on HISTOGRAM_SQL (#2350). The first
   * read starts now. A failed refresh is logged; the last good model is still
   * served until it is AGGREGATE_STALE_MS old.
   */
  startWarming(): void {
    if (this.warmTimer) return;
    const tick = async () => {
      try {
        await this.reloadModel(new Date(), await this.timeZone());
      } catch (err) {
        this.deps.logger.warn({ err }, 'briefing: background model refresh failed');
      }
    };
    void tick();
    this.warmTimer = setInterval(() => void tick(), AGGREGATE_CACHE_MS);
    this.warmTimer.unref();
  }

  stopWarming(): void {
    if (this.warmTimer) clearInterval(this.warmTimer);
    this.warmTimer = null;
  }

  async waiting(now: Date = new Date()): Promise<WaitingResponse> {
    const timezone = await this.timeZone();
    const todayStart = localMidnight(localDayKey(now, timezone), timezone);
    const [tasks, approvals, clearedTasks, clearedApprovals, curiaHandling] = await Promise.all([
      this.deps.taskRepo.listTasks({
        owner: 'ceo',
        statuses: [...OPEN_TASK_STATUSES],
        dueBefore: now,
        limit: 100,
      }),
      this.deps.actionLogRepo.findAllPending(),
      this.count(
        `SELECT count(*)::int AS n FROM tasks
         WHERE owner = 'ceo' AND status IN ('done', 'cancelled') AND updated_at >= $1`,
        [todayStart],
      ),
      this.count(
        `SELECT count(*)::int AS n FROM autonomy_action_log
         WHERE outcome IN ('approved', 'denied', 'resolved_externally')
           AND resolved_at >= $1
           AND resolved_by = ANY($2::text[])`,
        [todayStart, CLEARED_BY],
      ),
      this.count(
        `SELECT count(*)::int AS n FROM tasks
         WHERE owner = 'curia' AND status = ANY($1::text[])`,
        [OPEN_TASK_STATUSES],
      ),
    ]);

    const waitingTasks: WaitingTask[] = tasks.flatMap((task) => {
      // node-pg returns timestamptz as a Date. The list type says string.
      const dueAt = asIso(task.dueAt);
      if (!dueAt) return [];
      return [{
        id: task.id,
        title: task.title.trim() || task.intentAnchor,
        dueAt,
      }];
    })
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));

    const waitingApprovals: WaitingApproval[] = approvals
      .map((row) => ({
        id: row.id,
        title: row.description?.trim() || row.toolName,
        createdAt: row.createdAt.toISOString(),
        toolName: row.toolName,
        summary: approvalReviewSummary(row),
        needsDraft: approvalNeedsDraft(row.toolName, row.payload),
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return {
      timezone,
      tasks: waitingTasks,
      approvals: waitingApprovals,
      clearedToday: clearedTasks + clearedApprovals,
      curiaHandling,
    };
  }

  async stats(now: Date = new Date()): Promise<StatsResponse> {
    const timezone = await this.timeZone();
    const [{ model, minutesByDay, heldByDay }, openTasks] = await Promise.all([
      this.cachedModel(now, timezone),
      this.openTaskCounts(now),
    ]);
    const last7 = model.days.slice(-STATS_WINDOW_DAYS);
    const prev7 = model.days.slice(0, HISTOGRAM_DAYS - STATS_WINDOW_DAYS);
    const sinceYesterday = model.days.slice(-2);

    return {
      timezone,
      minutesSaved: {
        current: sumWindow(minutesByDay.slice(-STATS_WINDOW_DAYS)),
        previous: sumWindow(minutesByDay.slice(0, HISTOGRAM_DAYS - STATS_WINDOW_DAYS)),
        help: timeSavedHelp(),
        detail: timeSavedDetail(),
      },
      done: {
        current: outcomeTotal(last7, DONE_OUTCOMES),
        previous: outcomeTotal(prev7, DONE_OUTCOMES),
      },
      openTasks,
      hiccups: {
        current: hiccupsOver(model, STATS_WINDOW_DAYS),
        byDay: model.days.map((day) => day.hiccups),
      },
      held: { current: sumWindow(heldByDay.slice(-STATS_WINDOW_DAYS)) },
      handledSinceYesterday: outcomeTotal(sinceYesterday, ALL_OUTCOMES),
    };
  }

  async histogram(now: Date = new Date()): Promise<HistogramModel & { timezone: string }> {
    const timezone = await this.timeZone();
    const { model } = await this.cachedModel(now, timezone);
    return { timezone, ...model };
  }

  /**
   * The jobs behind the Hiccups tile (#2350): the same roots HISTOGRAM_SQL
   * classifies as partial or failed, so the list and the number agree. `day`
   * (YYYY-MM-DD, local) narrows it to one histogram bar; without it the window
   * is the tile's last STATS_WINDOW_DAYS days.
   */
  async hiccups(now: Date = new Date(), day?: string): Promise<HiccupsResponse> {
    const activity = this.deps.activity;
    if (!activity) throw new Error('briefing: no activity source for the hiccup list');
    const timezone = await this.timeZone();
    const { model, hiccupRoots } = await this.cachedModel(now, timezone);
    const days = new Set(day ? [day] : model.days.slice(-STATS_WINDOW_DAYS).map((d) => d.key));
    const ids = hiccupRoots.filter((root) => days.has(root.day)).map((root) => root.id);
    const items = ids.length > 0 ? await activity.listByIds(ids.slice(0, MAX_HICCUP_ITEMS), now) : [];
    return { timezone, day: day ?? null, total: ids.length, items };
  }

  /**
   * Distinct agents with an in-flight root task. A failed read reports
   * unavailable so the card keeps its static copy instead of a made-up count.
   */
  async bullpen(now: Date = new Date()): Promise<BullpenResponse> {
    try {
      const since = new Date(now.getTime() - BULLPEN_IN_FLIGHT_MS);
      const result = await this.deps.pool.query<{ agent: string }>(
        `SELECT COALESCE(NULLIF(r.payload->>'agentId', ''), r.source_id) AS agent
         FROM audit_log r
         WHERE r.event_type = 'agent.task'
           AND r.timestamp >= $1
           AND (r.payload->'metadata'->'delegationOrigin'->>'taskEventId') IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM audit_log c
             WHERE c.parent_event_id = r.id::text
               AND c.event_type = 'agent.response'
           )
         GROUP BY 1
         ORDER BY count(*) DESC, agent ASC`,
        [since],
      );
      const agents = result.rows.map((row) => row.agent).filter((agent) => agent.length > 0);
      return { available: true, count: agents.length, agents };
    } catch (err) {
      this.deps.logger.error({ err }, 'briefing: bullpen count failed — static copy');
      return { available: false, count: 0, agents: [] };
    }
  }

  async setTaskStatus(id: string, status: 'done' | 'cancelled'): Promise<ApprovalOutcome> {
    try {
      const updated = await this.deps.taskRepo.updateTask(id, { status }, 'console');
      if (!updated) return { ok: false, status: 404, error: 'Task not found.' };
      return { ok: true, sent: false };
    } catch (err) {
      if (err instanceof TaskTerminalStateError) return { ok: false, status: 400, error: err.message };
      this.deps.logger.error({ err, taskId: id }, 'briefing: task status update failed');
      return { ok: false, status: 500, error: 'Failed to update task.' };
    }
  }

  async preview(id: number): Promise<{ ok: true } & ApprovalReview | { ok: false; status: number; error: string }> {
    const row = await this.deps.actionLogRepo.findById(id);
    if (!row) return { ok: false, status: 404, error: 'Approval not found.' };
    const review = await reviewFromConsole(row, this.deps);
    return { ok: true, ...review };
  }

  async approve(id: number, shown = false): Promise<ApprovalOutcome> {
    return this.resolveApproval(id, 'approve', shown);
  }

  async deny(id: number): Promise<ApprovalOutcome> {
    return this.resolveApproval(id, 'deny');
  }

  private async resolveApproval(id: number, action: 'approve' | 'deny', shown = false): Promise<ApprovalOutcome> {
    const row = await this.deps.actionLogRepo.findById(id);
    if (!row) return { ok: false, status: 404, error: 'Approval not found.' };
    const principalContactId = await this.principalId();
    const deps = { ...this.deps, principalContactId };
    return action === 'approve' ? approveFromConsole(row, deps, new Date(), { shown }) : denyFromConsole(row, deps);
  }

  /**
   * One grouped read of the 14-day window, shared by stats, the histogram and
   * the hiccup list. Outcome follows the activity feed: only described,
   * non-hidden tools count, and only failure, error and denied are hard
   * failures. A job the feed drops entirely (no visible call and no error
   * reply) still counts as success.
   *
   * A model older than AGGREGATE_CACHE_MS is still served, up to
   * AGGREGATE_STALE_MS, while a refresh runs behind it. A new local day or
   * timezone is a new key and always waits for a fresh read.
   */
  private cachedModel(now: Date, timezone: string): Promise<BriefingWindow> {
    const hit = this.modelCache;
    if (hit && hit.key === modelKey(now, timezone)) {
      const age = Date.now() - hit.loadedAt;
      if (age < AGGREGATE_CACHE_MS) return Promise.resolve(hit.window);
      if (age < AGGREGATE_STALE_MS) {
        this.reloadModel(now, timezone).catch((err: unknown) => {
          this.deps.logger.warn({ err }, 'briefing: model refresh failed; serving the previous read');
        });
        return Promise.resolve(hit.window);
      }
    }
    return this.reloadModel(now, timezone);
  }

  /** Read the model and cache it. Concurrent reads for one key share a query. */
  private reloadModel(now: Date, timezone: string): Promise<BriefingWindow> {
    const key = modelKey(now, timezone);
    if (this.inflight?.key === key) return this.inflight.promise;
    const from = localMidnight(addCalendarDays(localDayKey(now, timezone), -(HISTOGRAM_DAYS - 1)), timezone);
    const promise = this.loadModel(from, now, timezone)
      .then((window) => {
        this.modelCache = { key, loadedAt: Date.now(), window };
        return window;
      })
      .finally(() => {
        if (this.inflight?.promise === promise) this.inflight = null;
      });
    this.inflight = { key, promise };
    return promise;
  }

  private async loadModel(from: Date, to: Date, timezone: string): Promise<BriefingWindow> {
    const result = await this.queryModel(
      [
        from,
        to,
        new Date(to.getTime() + DELEGATION_TAIL_MS),
        timezone,
        MAX_DELEGATION_DEPTH,
        visibleToolNames(),
        hiddenToolNames(),
        [...(this.deps.knownWriteTools?.() ?? [])],
      ],
    );
    const row = result.rows[0];
    const model = shapeHistogramFromCounts(parseHistogramRows(row?.histogram), to, timezone);
    // Each visible call adds its describer minutes. Undescribed calls are a
    // count per day times the flat default (ADR-058), including a repeat of
    // the same tool. Recent Activity lists the visible ones, and a retry is
    // not distinguishable from a second real action without a per-tool target
    // (#2349). Hidden describers are omitted here; they are worth zero.
    const perDay = new Map<string, number>();
    for (const saved of parseSavedCalls(row?.saved_calls)) {
      const minutes = minutesForCall({
        toolName: saved.tool,
        input: saved.input,
        data: saved.data,
        ok: true,
      });
      if (minutes <= 0) continue;
      perDay.set(saved.day, (perDay.get(saved.day) ?? 0) + minutes);
    }
    for (const bucket of parseDayCounts(row?.undescribed_by_day)) {
      perDay.set(bucket.day, (perDay.get(bucket.day) ?? 0) + bucket.n * UNDESCRIBED_CALL_MINUTES);
    }
    const heldPerDay = new Map(parseDayCounts(row?.held_by_day).map((bucket) => [bucket.day, bucket.n]));
    return {
      model,
      minutesByDay: model.days.map((day) => perDay.get(day.key) ?? 0),
      hiccupRoots: parseHiccupRoots(row?.hiccup_roots),
      heldByDay: model.days.map((day) => heldPerDay.get(day.key) ?? 0),
    };
  }

  /**
   * HISTOGRAM_SQL on its own connection with JIT off. The planner overestimates
   * the job count, so JIT compiled the query on every read: on prod that was
   * 0.86 s of a 1.7 s read, against 0.55 s for the whole read without it (#2350).
   * A connection that fails part way may still have JIT off, so it is destroyed
   * instead of returned to the pool.
   */
  private async queryModel(params: unknown[]) {
    const client = await this.deps.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('SET jit = off');
      const result = await client.query<{ histogram: unknown; saved_calls: unknown; undescribed_by_day: unknown; hiccup_roots: unknown; held_by_day: unknown }>(
        HISTOGRAM_SQL,
        params,
      );
      await client.query('RESET jit');
      return result;
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      throw err;
    } finally {
      client.release(failure);
    }
  }

  private async openTaskCounts(now: Date): Promise<{ total: number; overdue: number }> {
    const result = await this.deps.pool.query<{ total: number; overdue: number }>(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE due_at < $2)::int AS overdue
       FROM tasks
       WHERE owner = 'ceo' AND status = ANY($1::text[])`,
      [OPEN_TASK_STATUSES, now],
    );
    const row = result.rows[0];
    return { total: Number(row?.total ?? 0), overdue: Number(row?.overdue ?? 0) };
  }

  private async count(sql: string, params: unknown[]): Promise<number> {
    const result = await this.deps.pool.query<{ n: number }>(sql, params);
    return Number(result.rows[0]?.n ?? 0);
  }

  private async timeZone(): Promise<string> {
    try {
      const principal = await this.deps.contactService.findContactBySystemRole('principal');
      const zone = principal?.timezone;
      if (zone && isValidTimeZone(zone)) return zone;
    } catch (err) {
      this.deps.logger.warn({ err }, 'briefing: principal timezone lookup failed');
    }
    return isValidTimeZone(this.deps.officeTimezone) ? this.deps.officeTimezone : 'UTC';
  }

  private async principalId(): Promise<string | null> {
    try {
      const principal = await this.deps.contactService.findContactBySystemRole('principal');
      return principal?.id ?? null;
    } catch (err) {
      this.deps.logger.warn({ err }, 'briefing: principal lookup failed');
      return null;
    }
  }
}

/** The model's cache key: one model per local day per timezone. */
function modelKey(now: Date, timezone: string): string {
  return `${timezone}|${localDayKey(now, timezone)}`;
}

function asIso(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) return value;
  return null;
}

function outcomeTotal(days: HistogramModel['days'], outcomes: readonly JobOutcome[]): number {
  let n = 0;
  for (const day of days) {
    for (const outcome of outcomes) n += day.byOutcome[outcome];
  }
  return n;
}

/**
 * One row: `histogram` (day × actor × outcome counts), `saved_calls` (each
 * successful visible call, with the input and data its weight can depend on),
 * `undescribed_by_day` (a count per day of successful calls the describers
 * do not name), `hiccup_roots` (the partial and failed roots behind the
 * histogram's hiccup counts, newest first), and `held_by_day` (a count per day
 * of jobs a policy guard held something in).
 *
 * Root jobs in [$1, $2). Delegated tasks fold into their root, up to $5 levels,
 * and may finish as late as $3. The day is the root task's timestamp in $4, for
 * both the bars and the minutes, so a job that starts at 23:59 stays on that day.
 * The tool name is read the same way as readAuditToolName (invoke first, then
 * the result; target_id only when target_type is skill). $6 is the visible set:
 * described and not hidden. The histogram uses only that set, so an undescribed
 * call cannot become a hiccup. $7 is the hidden set. Minutes keep every
 * successful named call outside it: visible calls one by one, undescribed
 * calls as a count per day. Hidden and unnamed calls are left out.
 * The histogram also classifies undescribed writes the way the feed does
 * (ADR-059): a call whose activity_describers row, for the agent that made it,
 * says write, or with no row a tool in $8 (known writes). Undescribed reads stay
 * out, so a retried lookup is never a hiccup.
 * Success is outcome 'success', or any other outcome except failure, error and
 * denied when the payload says success. Those three are failures even if the
 * payload says otherwise. A failed root reply with no successful visible call
 * is a failure; mixed with successes it is partial.
 * A call whose result carries errorType POLICY_HOLD (#2587) is neither: a guard
 * held or refused it by design. It never makes a job partial or failed, and
 * `held_by_day` counts, per day, the jobs with at least one, whatever their
 * outcome, for the tile's "held for you" line.
 * A call whose result carries errorType CROSS_TURN_HOLD (#2937) is left out entirely:
 * the runtime paused it for the agent's own loop and the agent re-issued it.
 *
 * Minutes are not a column here. A visible call carries its input and result data,
 * minus the fields describers never read (message bodies, and a document's body),
 * so `minutesForCall` can run the same `done()` the feed uses. A flat weight
 * cannot see a dry run, an unplaced hold, or a scratch note. An undescribed call
 * contributes only to its day's count: the default depends on the name being
 * absent, not on the payload.
 *
 * Read cost (#2350, measured on prod with ~1.5M audit_log rows): `calls` reaches
 * each task's invokes and each invoke's result through idx_audit_log_parent_event_id.
 * The OFFSET 0 keeps the planner from flattening those lookups into a join, which
 * it costed as a seq scan of every invoke in the table. Input and data are built
 * in `saved`, only for the calls that need them, because reading them unpacks
 * each payload in full.
 */
const HISTOGRAM_SQL = `
WITH RECURSIVE chain AS (
  SELECT
    id,
    id AS root_id,
    timestamp AS root_ts,
    COALESCE(NULLIF(payload->>'agentId', ''), NULLIF(source_id, ''), 'agent') AS actor,
    COALESCE(NULLIF(payload->>'agentId', ''), NULLIF(source_id, ''), 'agent') AS agent,
    0 AS depth
  FROM audit_log
  WHERE event_type = 'agent.task'
    AND timestamp >= $1
    AND timestamp < $2
    AND (payload->'metadata'->'delegationOrigin'->>'taskEventId') IS NULL
  UNION ALL
  SELECT
    child.id,
    chain.root_id,
    chain.root_ts,
    chain.actor,
    COALESCE(NULLIF(child.payload->>'agentId', ''), NULLIF(child.source_id, ''), 'agent'),
    chain.depth + 1
  FROM audit_log child
  JOIN chain ON (child.payload->'metadata'->'delegationOrigin'->>'taskEventId') = chain.id::text
  WHERE child.event_type = 'agent.task'
    AND child.timestamp >= $1
    AND child.timestamp < $3
    AND chain.depth < $5::int
),
roots AS (
  SELECT root_id, root_ts, actor
  FROM chain
  WHERE depth = 0
),
calls AS (
  SELECT
    c.root_id,
    c.root_ts,
    c.agent,
    i.id AS invoke_id,
    r.id AS result_id,
    COALESCE(
      CASE
        WHEN i.target_type = 'skill'
          AND i.target_id IS NOT NULL
          AND i.target_id <> ''
          AND i.target_id <> '[EXTRACTION_FAILED]'
        THEN i.target_id
      END,
      i.payload->>'toolName',
      i.payload->>'skillName',
      CASE
        WHEN r.target_type = 'skill'
          AND r.target_id IS NOT NULL
          AND r.target_id <> ''
          AND r.target_id <> '[EXTRACTION_FAILED]'
        THEN r.target_id
      END,
      r.payload->>'toolName',
      r.payload->>'skillName'
    ) AS tool_name,
    CASE
      WHEN r.outcome = 'success' THEN 'ok'
      WHEN r.payload->'result'->>'errorType' = 'POLICY_HOLD' THEN 'held'
      WHEN r.outcome IN ('failure', 'error', 'denied') THEN 'bad'
      WHEN r.payload->'result'->>'success' = 'true' THEN 'ok'
      ELSE 'bad'
    END AS kind
  FROM chain c
  CROSS JOIN LATERAL (
    SELECT inv.id, inv.target_type, inv.target_id, inv.payload
    FROM audit_log inv
    WHERE inv.parent_event_id = c.id::text
      AND inv.event_type = ANY(ARRAY['tool.invoke', 'skill.invoke']::text[])
    OFFSET 0
  ) i
  CROSS JOIN LATERAL (
    SELECT res.id, res.target_type, res.target_id, res.outcome, res.payload
    FROM audit_log res
    WHERE res.parent_event_id = i.id::text
      AND res.event_type = ANY(ARRAY['tool.result', 'skill.result']::text[])
      AND (res.payload->'result'->>'errorType') IS DISTINCT FROM 'CROSS_TURN_HOLD'
    OFFSET 0
  ) r
),
saved AS (
  SELECT
    calls.root_ts,
    calls.tool_name,
    CASE
      WHEN jsonb_typeof(i.payload->'input') = 'object'
      THEN (i.payload->'input') - ARRAY['body', 'content', 'message', 'prompt', 'html', 'text']
      ELSE '{}'::jsonb
    END AS input,
    CASE
      WHEN jsonb_typeof(r.payload->'result'->'data') = 'object'
      THEN ((r.payload->'result'->'data') - ARRAY['body', 'content', 'message', 'html', 'text']) #- '{document,body}'::text[]
      ELSE NULL
    END AS data
  FROM calls
  JOIN audit_log i ON i.id = calls.invoke_id
  JOIN audit_log r ON r.id = calls.result_id
  WHERE calls.kind = 'ok'
    AND calls.tool_name = ANY($6::text[])
),
results AS (
  SELECT calls.root_id, calls.kind
  FROM calls
  LEFT JOIN activity_describers d
    ON d.agent_id = calls.agent AND d.tool_name = calls.tool_name
  WHERE calls.tool_name = ANY($6::text[])
    OR (
      NOT (calls.tool_name = ANY($7::text[]))
      AND (d.effect = 'write' OR (d.agent_id IS NULL AND calls.tool_name = ANY($8::text[])))
    )
),
responses AS (
  SELECT c.root_id, bool_or(COALESCE(a.payload->>'isError', '') = 'true') AS failed
  FROM audit_log a
  JOIN chain c ON a.parent_event_id = c.id::text AND c.depth = 0
  WHERE a.event_type = 'agent.response'
  GROUP BY c.root_id
),
classified AS (
  SELECT
    roots.root_id,
    roots.root_ts,
    roots.actor,
    CASE
      WHEN COALESCE(ok.n, 0) > 0 AND COALESCE(bad.n, 0) > 0 THEN 'partial'
      WHEN COALESCE(bad.n, 0) > 0 THEN 'failed'
      WHEN COALESCE(resp.failed, false) AND COALESCE(ok.n, 0) > 0 THEN 'partial'
      WHEN COALESCE(resp.failed, false) THEN 'failed'
      ELSE 'success'
    END AS outcome,
    COALESCE(held.n, 0) > 0 AS held
  FROM roots
  LEFT JOIN (
    SELECT root_id, count(*)::int AS n FROM results WHERE kind = 'ok' GROUP BY root_id
  ) ok ON ok.root_id = roots.root_id
  LEFT JOIN (
    SELECT root_id, count(*)::int AS n FROM results WHERE kind = 'bad' GROUP BY root_id
  ) bad ON bad.root_id = roots.root_id
  LEFT JOIN (
    SELECT root_id, count(*)::int AS n FROM results WHERE kind = 'held' GROUP BY root_id
  ) held ON held.root_id = roots.root_id
  LEFT JOIN responses resp ON resp.root_id = roots.root_id
)
SELECT
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'day', day,
      'actor', actor,
      'outcome', outcome,
      'n', n
    )), '[]'::jsonb)
    FROM (
      SELECT
        to_char(root_ts AT TIME ZONE $4, 'YYYY-MM-DD') AS day,
        actor,
        outcome,
        count(*)::int AS n
      FROM classified
      GROUP BY 1, 2, 3
    ) bars
  ) AS histogram,
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'day', to_char(root_ts AT TIME ZONE $4, 'YYYY-MM-DD'),
      'tool', tool_name,
      'input', input,
      'data', data
    )), '[]'::jsonb)
    FROM saved
  ) AS saved_calls,
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'day', day,
      'n', n
    )), '[]'::jsonb)
    FROM (
      SELECT
        to_char(root_ts AT TIME ZONE $4, 'YYYY-MM-DD') AS day,
        count(*)::int AS n
      FROM calls
      WHERE kind = 'ok'
        AND tool_name IS NOT NULL
        AND tool_name <> ''
        AND tool_name <> '[EXTRACTION_FAILED]'
        AND NOT (tool_name = ANY($6::text[]))
        AND NOT (tool_name = ANY($7::text[]))
      GROUP BY 1
    ) undescribed
  ) AS undescribed_by_day,
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', root_id,
      'day', to_char(root_ts AT TIME ZONE $4, 'YYYY-MM-DD')
    ) ORDER BY root_ts DESC, root_id DESC), '[]'::jsonb)
    FROM classified
    WHERE outcome <> 'success'
  ) AS hiccup_roots,
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'day', day,
      'n', n
    )), '[]'::jsonb)
    FROM (
      SELECT
        to_char(root_ts AT TIME ZONE $4, 'YYYY-MM-DD') AS day,
        count(*)::int AS n
      FROM classified
      WHERE held
      GROUP BY 1
    ) held_days
  ) AS held_by_day`;

function sumWindow(values: readonly number[]): number {
  let n = 0;
  for (const value of values) n += value;
  return n;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseHistogramRows(value: unknown): HistogramCount[] {
  if (!Array.isArray(value)) return [];
  const counts: HistogramCount[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row) continue;
    const outcome = row.outcome;
    if (outcome !== 'success' && outcome !== 'partial' && outcome !== 'failed') continue;
    const n = typeof row.n === 'number' ? row.n : Number.NaN;
    if (!Number.isFinite(n) || typeof row.day !== 'string') continue;
    counts.push({
      day: row.day,
      actor: typeof row.actor === 'string' ? row.actor : 'agent',
      outcome,
      n,
    });
  }
  return counts;
}

interface SavedCall {
  day: string;
  tool: string;
  input: Record<string, unknown>;
  data: Record<string, unknown> | null;
}

/** A per-day count: `undescribed_by_day` and `held_by_day` share the shape. */
interface DayCount {
  day: string;
  n: number;
}

function parseDayCounts(value: unknown): DayCount[] {
  if (!Array.isArray(value)) return [];
  const days: DayCount[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row || typeof row.day !== 'string') continue;
    const n = typeof row.n === 'number' ? row.n : Number.NaN;
    if (!Number.isFinite(n) || n <= 0) continue;
    days.push({ day: row.day, n });
  }
  return days;
}

function parseHiccupRoots(value: unknown): { id: string; day: string }[] {
  if (!Array.isArray(value)) return [];
  const roots: { id: string; day: string }[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row || typeof row.id !== 'string' || typeof row.day !== 'string') continue;
    roots.push({ id: row.id, day: row.day });
  }
  return roots;
}

function parseSavedCalls(value: unknown): SavedCall[] {
  if (!Array.isArray(value)) return [];
  const calls: SavedCall[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row) continue;
    if (typeof row.day !== 'string' || typeof row.tool !== 'string' || row.tool.length === 0) continue;
    calls.push({
      day: row.day,
      tool: row.tool,
      input: asRecord(row.input) ?? {},
      data: asRecord(row.data),
    });
  }
  return calls;
}
