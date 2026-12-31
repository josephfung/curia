import { CronExpressionParser } from 'cron-parser';
import { normalizeTimestamp, toLocalIso } from '../../src/time/timestamp.js';

// tests/shared/tool-state.ts — per-case memory of stubbed writes (#2074).
//
// Smoke and the scenario suite both answer scheduler, task and draft reads from
// fixtures. A later read in the same case should show what those writes did, the
// way the real store would. Each case attempt (each scenario run) owns one
// CaseToolState; clear() / endRun() drops it, so concurrent cases stay apart.
//
// The matched stub is the base. A row it already lists keeps the stub's fields,
// and later edits overlay them. Query filters (status, agent, owner, tag) apply
// whenever the call passes them, whether or not the case has written yet.

type Json = Record<string, unknown>;

/**
 * The calendar writes one case has made (stubbed), replayed onto its later
 * calendar-list-events results. Created events get distinct ids, so two creates in a case
 * don't collide.
 */
export class CalendarState {
  private created: Json[] = [];
  private updates = new Map<string, Json>();
  private deleted = new Set<string>();
  /** Fixture events a listing has returned, by id, as the stub gave them (#2588). */
  private seen = new Map<string, Json>();

  /**
   * Record a stubbed write; returns the result to hand back (a created event gets its id).
   * A created event takes the call's fields (`eventFieldsOf`) where the stub's event leaves
   * them out, as the real tool returns the event it made, so a later listing shows what was
   * booked and finds it by any field a listing searches (#2588). Fields the stub sets win.
   */
  recordWrite(toolName: string, data: Json, input: Json): Json {
    if (toolName === 'calendar-create-event' && data['event'] && typeof data['event'] === 'object') {
      const event = { ...eventFieldsOf(input), ...(data['event'] as Json), id: `evt-created-${this.created.length + 1}` };
      this.created.push(event);
      return { ...data, event };
    }
    if (toolName === 'calendar-update-event' && typeof input['eventId'] === 'string') {
      // Only the fields the call set; the rest of the event stays as listed.
      this.updates.set(input['eventId'], { ...(this.updates.get(input['eventId']) ?? {}), ...eventFieldsOf(input) });
    }
    if (toolName === 'calendar-delete-event' && typeof input['eventId'] === 'string') {
      this.deleted.add(input['eventId']);
    }
    return data;
  }

  /**
   * A listing as it stands after this case's writes, recounted. An event a write touched
   * (created, or updated) shows only if it matches the call's window, query and attendee
   * (`eventMatchesListing`), so a listing for another day does not pick it up (#2588). A
   * fixture event an earlier listing returned and an update then moved shows in any later
   * listing it now matches, even one whose fixture leaves it out. The stub's untouched events
   * are left as the case wrote them: smoke filters them afterwards, and a scenario's fixture
   * is what the case means that listing to return.
   */
  replayOnto(data: Json, input: Json = {}): Json {
    if (!Array.isArray(data['events'])) return data;
    let changed = false;
    const inFixture = new Set<string>();
    for (const e of data['events'] as unknown[]) {
      if (!isRecord(e) || e['id'] === undefined) continue;
      const id = String(e['id']);
      inFixture.add(id);
      // A later listing's fixture refreshes what was seen; its fields win, and ones it
      // leaves out keep their earlier value. Recorded updates stay separate and win over both.
      this.seen.set(id, { ...(this.seen.get(id) ?? {}), ...e });
    }
    // A listing entry that is not an event object (a test's placeholder) is left as it is.
    const listed = (data['events'] as unknown[])
      .filter(e => {
        const gone = isRecord(e) && this.deleted.has(String(e['id']));
        if (gone) changed = true;
        return !gone;
      })
      .map(e => {
        if (!isRecord(e)) return e;
        const update = this.updates.get(String(e['id']));
        if (update === undefined) return e;
        changed = true;
        const moved = { ...e, ...update };
        return eventMatchesListing(moved, input) ? moved : null;
      })
      .filter(e => e !== null);
    // Seen fixture events an update moved, which this listing's fixture leaves out.
    const movedIn = [...this.updates.entries()]
      .filter(([id]) => !inFixture.has(id) && !this.deleted.has(id) && this.seen.has(id))
      .map(([id, update]) => ({ ...this.seen.get(id)!, ...update }))
      .filter(e => eventMatchesListing(e, input));
    const created = this.created
      .filter(e => !this.deleted.has(String(e['id'])))
      .map(e => ({ ...e, ...(this.updates.get(String(e['id'])) ?? {}) }))
      .filter(e => eventMatchesListing(e, input));
    if (movedIn.length > 0 || created.length > 0) changed = true;
    const events = [...listed, ...movedIn, ...created];
    // Recount when the stub gave a count or the replay changed the list; a stub without
    // one and untouched by writes keeps the shape the case wrote.
    return changed || 'count' in data ? { ...data, events, count: events.length } : { ...data, events };
  }
}

/**
 * The listed-event fields a create or update call sets, under the names a listing returns:
 * every field `eventMatchesListing` reads (times, title, description, location,
 * participants) plus the calendar. A field the call leaves out is absent, not cleared.
 */
function eventFieldsOf(input: Json): Json {
  // The free-text fields keep an explicit '' (calendar-update-event forwards it, clearing
  // the field), so a cleared value stops matching a search; an omitted one stays absent.
  return {
    ...(typeof input['title'] === 'string' ? { title: input['title'] } : {}),
    ...(str(input['start']) !== undefined ? { startTime: input['start'] } : {}),
    ...(str(input['end']) !== undefined ? { endTime: input['end'] } : {}),
    ...(typeof input['description'] === 'string' ? { description: input['description'] } : {}),
    ...(typeof input['location'] === 'string' ? { location: input['location'] } : {}),
    ...(str(input['calendarId']) !== undefined ? { calendarId: input['calendarId'] } : {}),
    ...(Array.isArray(input['attendees']) ? { participants: input['attendees'] } : {}),
  };
}

function lowerText(v: unknown): string {
  if (v === undefined || v === null) return '';
  return (typeof v === 'string' ? v : JSON.stringify(v)).toLowerCase();
}

function parseTime(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Whether a calendar-list-events call would return this event: it overlaps
 * [timeMin, timeMax), and matches the call's query (title, description, location) and
 * attendee. A bound the event or the call lacks does not exclude it. Smoke's listing filter
 * and the replay of a case's own writes share it.
 */
export function eventMatchesListing(event: Json, input: Json): boolean {
  const min = parseTime(input['timeMin']);
  const max = parseTime(input['timeMax']);
  const query = typeof input['query'] === 'string' ? input['query'].toLowerCase() : '';
  const attendee = typeof input['attendeeEmail'] === 'string' ? input['attendeeEmail'].toLowerCase() : '';
  const start = parseTime(event['startTime']);
  const end = parseTime(event['endTime']) ?? start;
  if (min !== undefined && end !== undefined && end <= min) return false;
  if (max !== undefined && start !== undefined && start >= max) return false;
  if (query && !`${lowerText(event['title'])} ${lowerText(event['description'])} ${lowerText(event['location'])}`.includes(query)) return false;
  if (attendee && !lowerText(event['participants']).includes(attendee)) return false;
  return true;
}

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : fallback;
  return Math.max(1, Math.min(Math.floor(n), max));
}

/**
 * Next fire of a cron expression, in the job's zone. Same call as
 * `SchedulerService.nextRunFromCron`. A bad expression or zone returns undefined
 * so a fixture cannot take the case down.
 */
function nextFire(cronExpr: string, timezone: string): Date | undefined {
  try {
    return CronExpressionParser.parse(cronExpr, { tz: timezone }).next().toDate();
  } catch {
    return undefined;
  }
}

/** Local ISO, as `scheduler-list` returns it (`toLocalIso`), not a UTC Z string. */
function formatNextRun(instant: Date, timezone: string): string | null {
  if (Number.isNaN(instant.getTime())) return null;
  try {
    return toLocalIso(Math.floor(instant.getTime() / 1000), timezone);
  } catch {
    return null;
  }
}

/** Cron wins on create, matching `createJob`. An edit that sets `run_at` is handled by the caller. */
function scheduledNextRun(cronExpr: string | null, runAt: string | null, timezone: string): string | null {
  if (cronExpr) {
    const instant = nextFire(cronExpr, timezone);
    return instant ? formatNextRun(instant, timezone) : null;
  }
  if (!runAt) return null;
  return formatNextRun(new Date(runAt), timezone);
}

const TASK_PREVIEW_CHARS = 160;

/** An instant re-expressed in `zone`, as the real tools show the caller's local time. A
 *  value that is not an instant, or a zone that is not IANA, is returned as it was. */
function inZone(value: unknown, zone: string | undefined): unknown {
  if (!zone || typeof value !== 'string') return value;
  const instant = new Date(value);
  return formatNextRun(instant, zone) ?? value;
}

/** scheduler-get's instants, all shown in the caller's zone as the real tool does. */
const JOB_TIMESTAMPS = ['runAt', 'nextRunAt', 'lastRunAt', 'createdAt'] as const;

function timesInZone(job: Json, zone: string | undefined): Json {
  const out: Json = { ...job };
  for (const key of JOB_TIMESTAMPS) {
    if (key in out) out[key] = inZone(out[key], zone);
  }
  return out;
}

/** Same preview scheduler-list builds: collapsed whitespace, cut at 160 characters. */
function taskPreview(task: string): string {
  const flat = task.trim().replace(/\s+/g, ' ');
  return flat.length > TASK_PREVIEW_CHARS ? `${flat.slice(0, TASK_PREVIEW_CHARS)}…` : flat;
}

/** A participant's address, lowercased: how drafts compare recipients. */
function participantKey(participant: Json): string {
  return String(participant['email']).trim().toLowerCase();
}

/** Participants with repeats (by address) removed; the first one wins. */
function uniqueByKey(participants: Json[]): Json[] {
  const seen = new Set<string>();
  return participants.filter((p) => {
    const key = participantKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function asParticipants(value: unknown): Json[] {
  if (typeof value === 'string') {
    const email = value.trim();
    return email ? [{ email }] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: Json[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const email = item.trim();
      if (email) out.push({ email });
    } else if (isRecord(item) && typeof item['email'] === 'string') {
      out.push(item);
    }
  }
  return out;
}

/**
 * Listed rows are the base. A created row is added only when that id is not already
 * listed; when it is, the listed fields win over the create, so a turn stub can script
 * a world that disagrees with an earlier write. `updates` then overlay both. Newest
 * create first. Rows with no id are returned as `extras` and kept on an unfiltered list.
 */
function mergeRows(
  listed: readonly unknown[],
  idKey: string,
  created: readonly Json[],
  updates: ReadonlyMap<string, Json>,
): { rows: Json[]; extras: unknown[] } {
  const extras: unknown[] = [];
  const stubById = new Map<string, Json>();
  const stubOrder: string[] = [];
  for (const row of listed) {
    if (!isRecord(row)) { extras.push(row); continue; }
    const id = row[idKey];
    if (typeof id !== 'string' || id === '') { extras.push(row); continue; }
    if (!stubById.has(id)) stubOrder.push(id);
    stubById.set(id, row);
  }
  const seen = new Set<string>();
  const rows: Json[] = [];
  const push = (id: string, base: Json): void => {
    if (seen.has(id)) return;
    seen.add(id);
    rows.push({ ...base, ...(updates.get(id) ?? {}) });
  };
  for (const row of [...created].reverse()) {
    const id = row[idKey];
    if (typeof id !== 'string' || id === '') continue;
    const stub = stubById.get(id);
    push(id, stub ? { ...row, ...stub } : { ...row });
  }
  for (const id of stubOrder) {
    const stub = stubById.get(id);
    if (stub) push(id, { ...stub });
  }
  return { rows, extras };
}

/** The stub's id when it is new; otherwise the next minted one, so two creates don't collapse. */
function freshId(preferred: string | undefined, taken: ReadonlySet<string>, prefix: string, n: number): string {
  if (preferred && !taken.has(preferred)) return preferred;
  let i = n;
  let id = `${prefix}-${i}`;
  while (taken.has(id)) {
    i += 1;
    id = `${prefix}-${i}`;
  }
  return id;
}

/**
 * Scheduler writes one case has made, replayed onto later scheduler-list and
 * scheduler-get results. A cancel sets status to `cancelled` (the real tool
 * soft-deletes; an unfiltered list still returns the row). The first create keeps the
 * id the stub returned, so a later turn can list that same id; a repeated id is minted
 * a new one.
 */
export class SchedulerState {
  /**
   * @param zone Curia's configured timezone (the stack's `config.timezone`). Production
   *   reads an offset-less `run_at` in this zone (ExecutionLayer.invoke normalizes it
   *   before a handler runs, and a stub answers before that) and shows times to the
   *   caller in it. Unit tests may leave it unset.
   */
  constructor(private readonly zone?: string) {}

  private created: Json[] = [];
  private updates = new Map<string, Json>();
  /** Each job's full task payload, from its create or its latest task_payload edit. */
  private payloads = new Map<string, Json>();
  /** Rows a scheduler-list in this case returned, so scheduler-get can read them (#2399). */
  private listed = new Map<string, Json>();
  /** The caller's zone, from the last listing's displayTimezone. The real tools show
   *  times in the caller's zone, not each job's cron zone. */
  private displayZone: string | undefined;

  private dirty(): boolean {
    return this.created.length > 0 || this.updates.size > 0;
  }

  recordWrite(toolName: string, data: Json, input: Json): Json {
    if (toolName === 'scheduler-create') return this.recordCreate(data, input);
    if (toolName === 'scheduler-update') return this.recordUpdate(data, input);
    if (toolName === 'scheduler-cancel') return this.recordCancel(data, input);
    return data;
  }

  private recordCreate(data: Json, input: Json): Json {
    const taken = new Set(this.created.map(job => String(job['id'])));
    const id = freshId(str(data['jobId']), taken, 'job-created', this.created.length + 1);
    const task = typeof input['task'] === 'string' ? input['task'] : undefined;
    if (task !== undefined) this.payloads.set(id, { task });
    const cronExpr = str(input['cron_expr']) ?? null;
    const runAt = this.normalizeRunAt(str(input['run_at'])) ?? null;
    const timezone = str(input['timezone']) ?? null;
    // A non-blank intent_anchor gets a linked task in production, titled with the anchor.
    const intentAnchor = str(input['intent_anchor']) ?? null;
    // A job with no zone is interpreted in UTC for the next-run math. The real
    // service uses its configured zone; the stub does not have that.
    this.created.push({
      id,
      agentId: str(input['agent_id']) ?? 'coordinator',
      status: 'pending',
      cronExpr,
      runAt,
      nextRunAt: scheduledNextRun(cronExpr, runAt, timezone ?? 'UTC'),
      lastRunAt: null,
      lastRunOutcome: null,
      consecutiveFailures: 0,
      lastError: null,
      timezone,
      taskTitle: intentAnchor,
      taskPreview: task !== undefined ? taskPreview(task) : null,
      intentAnchor,
      taskTags: null,
      agentTaskId: intentAnchor ? `task-linked-${this.created.length + 1}` : null,
      createdBy: str(input['agent_id']) ?? 'coordinator',
      createdAt: null,
    });
    return { ...data, jobId: id };
  }

  private recordUpdate(data: Json, input: Json): Json {
    const id = str(input['job_id']);
    if (!id) return data;
    const changes: Json = {};
    const action = input['action'];
    if (action === 'pause') changes['status'] = 'paused';
    else if (action === 'resume') changes['status'] = 'pending';
    else if (action === 'edit') {
      const cron = str(input['cron_expr']);
      if (cron) changes['cronExpr'] = cron;
      const runAt = this.normalizeRunAt(str(input['run_at']));
      if (runAt) changes['runAt'] = runAt;
      const payload = input['task_payload'];
      if (isRecord(payload)) {
        this.payloads.set(id, payload);
        // A payload with no string task has no preview, as in scheduler-list.
        changes['taskPreview'] = typeof payload['task'] === 'string' ? taskPreview(payload['task']) : null;
      }
    }
    if (Object.keys(changes).length === 0) return data;
    this.updates.set(id, { ...(this.updates.get(id) ?? {}), ...changes });
    return data;
  }

  private recordCancel(data: Json, input: Json): Json {
    const id = str(input['job_id']);
    if (!id) return data;
    this.updates.set(id, { ...(this.updates.get(id) ?? {}), status: 'cancelled' });
    return data;
  }

  /**
   * A listing as it stands after this case's writes. Status and agent filters apply
   * whenever the call passes them, so the same arguments don't change meaning after
   * an unrelated write. `dirty()` only decides whether to merge writes in.
   *
   * `nextRunAt` is refreshed after the merge, once the row's timezone is known.
   * An edit that sets `cron_expr` or `run_at` replaces it (a `run_at` edit wins,
   * as in `updateJob`). A row the stub left without one is filled from its cron
   * or `run_at`, so a weekday job is not stuck on a date a placeholder invented.
   */
  replayOnto(data: Json, input: Json): Json {
    const listed = data['jobs'];
    if (!Array.isArray(listed)) return data;
    const filtering = input['status'] !== undefined || input['agent_id'] !== undefined;
    const limitAsked = typeof input['limit'] === 'number';

    let jobs: unknown[];
    if (this.dirty()) {
      const { rows, extras } = mergeRows(listed, 'id', this.created, this.updates);
      jobs = filtering ? rows : [...rows, ...extras];
    } else {
      jobs = [...listed];
    }
    const pinned = pinnedNextRuns(listed);
    jobs = jobs.map(job => this.refreshNextRun(job, pinned));
    if (!this.dirty() && !filtering && !limitAsked) {
      if (jobs.every((job, i) => job === listed[i])) return data;
      return { ...data, jobs };
    }
    if (typeof input['status'] === 'string') jobs = jobs.filter(job => isRecord(job) && job['status'] === input['status']);
    if (typeof input['agent_id'] === 'string') jobs = jobs.filter(job => isRecord(job) && job['agentId'] === input['agent_id']);
    if (!this.dirty() && !limitAsked) return { ...data, jobs, count: jobs.length };

    const limit = clampLimit(input['limit'], typeof data['limit'] === 'number' ? data['limit'] : 50, 200);
    const truncated = jobs.length > limit;
    const page = jobs.slice(0, limit);
    return { ...data, jobs: page, count: page.length, truncated, limit };
  }

  /** Remember the rows a scheduler-list returned, for a later scheduler-get. */
  /** A `run_at` as production stores it: an offset-less time is read in Curia's zone. */
  private normalizeRunAt(raw: string | undefined): string | undefined {
    if (!raw || !this.zone) return raw;
    try {
      return normalizeTimestamp(raw, this.zone);
    } catch {
      return raw; // Unparseable: production would refuse it; the replay keeps it as written.
    }
  }

  /** The caller's IANA zone: Curia's configured zone, else the last listing's label. */
  private callerZone(): string | undefined {
    return this.zone ?? this.displayZone;
  }

  rememberListed(data: Json): void {
    const zone = str(data['displayTimezone']);
    if (zone && formatNextRun(new Date(), zone) !== null) this.displayZone = zone;
    if (!Array.isArray(data['jobs'])) return;
    for (const job of data['jobs']) {
      if (isRecord(job) && typeof job['id'] === 'string' && job['id'] !== '') this.listed.set(job['id'], job);
    }
  }

  /**
   * scheduler-get of a job this case created or listed, as the real tool would answer
   * after the case's writes. Undefined for any other id, so the stub answers it.
   *
   * The payload comes from the create or the latest task_payload edit. A listed row
   * carries only a preview, which is trimmed, flattened and maybe cut, so it is never
   * passed off as the task: with no recorded payload, `taskPayload` is null (unknown).
   * A case that needs the full text of a seeded job stubs scheduler-get with a
   * `job_id` match.
   */
  read(input: Json): Json | undefined {
    const id = str(input['job_id']);
    if (!id) return undefined;
    const listedRow = this.listed.get(id);
    const createdRow = [...this.created].reverse().find(job => job['id'] === id);
    if (!listedRow && !createdRow) return undefined;
    // A listed row already holds the create and every write up to that list.
    const base: Json = listedRow ?? { ...createdRow };
    const row = this.refreshNextRun({ ...base, ...(this.updates.get(id) ?? {}) }, pinnedNextRuns([base]));
    const job = isRecord(row) ? row : base;

    const taskPayload = this.payloads.get(id) ?? null;
    // The caller's zone when a listing named it; otherwise the job's own, so the label
    // at least matches the times it labels.
    const jobZone = typeof job['timezone'] === 'string' && job['timezone'] !== '' ? job['timezone'] : 'UTC';
    const zone = this.callerZone() ?? jobZone;
    return {
      job: timesInZone({
        lastRunSummary: null,
        lastRunContext: null,
        progress: null,
        ...job,
        taskPayload,
      }, zone),
      truncatedFields: [],
      displayTimezone: zone,
    };
  }

  /** A stubbed scheduler-get result as it stands after this case's writes. */
  replayOntoGet(data: Json, input: Json): Json {
    const job = data['job'];
    const id = str(input['job_id']);
    if (!isRecord(job) || !id || job['id'] !== id) return data;
    const update = this.updates.get(id);
    const payload = this.payloads.get(id);
    if (!update && !payload) return data;
    let next: Json = { ...job, ...(update ?? {}) };
    if (payload) next = { ...next, taskPayload: payload };
    const refreshed = this.refreshNextRun(next, pinnedNextRuns([job]));
    const out = isRecord(refreshed) ? refreshed : next;
    // A refreshed next run comes out in the job's zone, and an edit's run_at as given;
    // show them in the caller's zone. The stub's displayTimezone is only a label, and
    // may be production's "EST (UTC-05:00)" rather than an IANA zone.
    const label = str(data['displayTimezone']);
    const labelZone = label && formatNextRun(new Date(), label) !== null ? label : undefined;
    return { ...data, job: timesInZone(out, this.zone ?? labelZone ?? this.displayZone) };
  }

  /**
   * Next run for one merged row. A schedule edit replaces a pinned value. A row
   * the stub left blank is filled from the merged cron, which may be the turn
   * stub's rather than the create's.
   */
  private refreshNextRun(job: unknown, pinned: ReadonlySet<string>): unknown {
    if (!isRecord(job)) return job;
    const id = typeof job['id'] === 'string' ? job['id'] : undefined;
    const update = id !== undefined ? this.updates.get(id) : undefined;
    const tz = typeof job['timezone'] === 'string' && job['timezone'] !== '' ? job['timezone'] : 'UTC';
    const runAtEdit = update !== undefined ? str(update['runAt']) : undefined;
    const cronEdit = update !== undefined && typeof update['cronExpr'] === 'string';
    if (!runAtEdit && !cronEdit && id !== undefined && pinned.has(id)) return job;

    const cron = typeof job['cronExpr'] === 'string' ? job['cronExpr'] : undefined;
    const runAt = typeof job['runAt'] === 'string' ? job['runAt'] : undefined;
    let formatted: string | null = null;
    if (runAtEdit !== undefined) formatted = formatNextRun(new Date(runAtEdit), tz);
    else if (cron) formatted = scheduledNextRun(cron, null, tz);
    else if (runAt) formatted = formatNextRun(new Date(runAt), tz);
    if (!formatted || formatted === job['nextRunAt']) return job;
    return { ...job, nextRunAt: formatted };
  }
}

/** Ids whose stub row already names a next run. An edit still replaces that value. */
function pinnedNextRuns(listed: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const row of listed) {
    if (!isRecord(row) || typeof row['id'] !== 'string') continue;
    if (row['nextRunAt'] !== undefined && row['nextRunAt'] !== null) ids.add(row['id']);
  }
  return ids;
}

interface DraftRecord {
  id: string;
  subject: string;
  to: unknown;
  cc: unknown;
  body: string;
  /** A draft-reply's `reply_to_message_id` (#2474 PR 2). */
  replyTo?: string;
}

/** A recipient on a mailbox draft. */
export interface DraftParticipant {
  name?: string;
  email: string;
}

/** A principal-mailbox draft as the case's draft writes left it (#2474). */
export interface MailboxDraft {
  id: string;
  subject: string;
  to: DraftParticipant[];
  cc: DraftParticipant[];
  body: string;
  /**
   * The message a draft-reply answers (`reply_to_message_id`, #2474 PR 2): the mirror puts the
   * draft on that message's thread, as the real reply lands there.
   */
  replyTo?: string;
  /**
   * Recipients the write named by contact ID (or `principal`) rather than by address (#2474 PR 2):
   * a compose's `to` and `cc`. Only the mirror knows the run's contacts, so it resolves them.
   */
  contactIds?: { to: string[]; cc: string[] };
}

/**
 * Told of each draft a stubbed ceo-inbox draft write leaves (#2474), so a through-gateway run
 * can keep the principal's mailbox, which the real ceo-inbox-send-draft sends from, in step
 * with the stubs. `curiaWrote`: a compose or reply that made a new draft, which is what the
 * gateway's provenance counts; an edit, or a reply that found the principal's existing draft
 * (`already_exists: true`), is not.
 */
/** `edited`: the write was ceo-inbox-draft-edit on an existing draft (#2474 final review S1). */
export type DraftMirror = (draft: MailboxDraft, curiaWrote: boolean, edited?: true) => void;

/** Participants as addresses. A contact ID (no `@`) is not an address, so it is left out. */
function mailboxParticipants(value: unknown): DraftParticipant[] {
  return asParticipants(value)
    .filter((p) => String(p['email']).includes('@'))
    .map((p) => ({ ...(typeof p['name'] === 'string' ? { name: p['name'] } : {}), email: String(p['email']).trim() }));
}

/** The participants that are contact IDs (or `principal`), not addresses (#2474 PR 2). */
function participantContactIds(value: unknown): string[] {
  return asParticipants(value).map((p) => String(p['email']).trim()).filter((e) => !e.includes('@'));
}

/**
 * Mailbox drafts one case has created or edited. `ceo-inbox-read` of a recorded
 * `draft_id` returns the draft, so the read does not fall through to Nylas.
 * `ceo-inbox-shadow-draft` is a working-doc capture, not a mailbox draft, so it
 * is not recorded here.
 */
export class DraftState {
  private drafts = new Map<string, DraftRecord>();

  /** @param mirror Told of each recorded write (#2474); absent outside a through-gateway run. */
  constructor(private readonly mirror?: DraftMirror) {}

  /**
   * A draft already in the mailbox before the run (`seed.principal_mailbox`, #2474): an edit
   * applies to it and a read returns it. Not a write, so the mirror is not told.
   */
  preload(draft: MailboxDraft): void {
    this.drafts.set(draft.id, { ...draft, to: [...draft.to], cc: [...draft.cc] });
  }

  private mirrored(record: DraftRecord, curiaWrote: boolean, edited?: true): void {
    const ids = { to: participantContactIds(record.to), cc: participantContactIds(record.cc) };
    this.mirror?.({
      id: record.id,
      subject: record.subject,
      to: mailboxParticipants(record.to),
      cc: mailboxParticipants(record.cc),
      body: record.body,
      ...(record.replyTo !== undefined ? { replyTo: record.replyTo } : {}),
      ...(ids.to.length > 0 || ids.cc.length > 0 ? { contactIds: ids } : {}),
    }, curiaWrote, ...(edited ? [edited] as const : []));
  }

  recordWrite(toolName: string, data: Json, input: Json): Json {
    if (toolName === 'ceo-inbox-draft-edit') return this.recordEdit(data, input);
    if (toolName === 'ceo-inbox-draft-compose' || toolName === 'ceo-inbox-draft-reply') {
      return this.recordDraft(data, input, toolName === 'ceo-inbox-draft-reply' ? str(input['reply_to_message_id']) : undefined);
    }
    return data;
  }

  private recordDraft(data: Json, input: Json, replyTo: string | undefined): Json {
    // Keep the stub's id. Office edit stubs match only draft-0001 and draft-0002,
    // so minting a fresh one would make the following edit miss.
    const id = str(data['draft_id']);
    if (!id) return data;
    const prev = this.drafts.get(id);
    // A reply that found an existing draft (already_exists: true) writes nothing in the real tool:
    // the draft keeps its own body and recipients, so a later read returns the principal's text.
    if (data['already_exists'] === true && prev) {
      this.mirrored(prev, false);
      return data;
    }
    // Returned fields win, then the call's arguments, then whatever this id already held.
    // A compose names recipients by contact ID (to, cc) and by address (to_addresses,
    // cc_addresses), so the draft holds both, as written (#2053).
    let to: unknown = prev?.to ?? [];
    if (input['recipients'] !== undefined) to = input['recipients'];
    if (input['to'] !== undefined || input['to_addresses'] !== undefined) {
      to = [...asParticipants(input['to']), ...asParticipants(input['to_addresses'])];
    }
    if (data['to'] !== undefined) to = data['to'];
    let cc: unknown = prev?.cc ?? [];
    if (input['cc'] !== undefined || input['cc_addresses'] !== undefined) {
      cc = [...asParticipants(input['cc']), ...asParticipants(input['cc_addresses'])];
    }
    if (data['cc'] !== undefined) cc = data['cc'];
    const subject = typeof data['subject'] === 'string' ? data['subject']
      : typeof input['subject'] === 'string' ? input['subject']
        : prev?.subject ?? '';
    const body = typeof input['body'] === 'string' ? input['body'] : prev?.body ?? '';
    const answers = replyTo ?? prev?.replyTo;
    const record: DraftRecord = { id, subject, to, cc, body, ...(answers !== undefined ? { replyTo: answers } : {}) };
    this.drafts.set(id, record);
    this.mirrored(record, data['already_exists'] !== true);
    return data;
  }

  private recordEdit(data: Json, input: Json): Json {
    const id = str(input['draft_id']) ?? str(data['draft_id']);
    if (!id) return data;
    // An edit of an id this case never wrote must not invent a draft. The office
    // edit stub accepts draft-0001 and draft-0002 either way; a guessed id used to
    // come back from ceo-inbox-read with an empty subject and no recipients.
    const prev = this.drafts.get(id);
    if (!prev) return data;
    const next: DraftRecord = { ...prev, id };
    if (typeof input['subject'] === 'string') next.subject = input['subject'];
    if (typeof input['body'] === 'string') next.body = input['body'];
    // Recipients change one at a time (#2053): remove takes entries off both lines, and
    // an addition goes on its line and off the other. Entries are compared as written.
    const removed = new Set(asParticipants(input['remove']).map(participantKey));
    const addTo = [...asParticipants(input['add_to']), ...asParticipants(input['add_to_addresses'])];
    const addCc = [...asParticipants(input['add_cc']), ...asParticipants(input['add_cc_addresses'])];
    if (removed.size > 0 || addTo.length > 0 || addCc.length > 0) {
      const addToKeys = new Set(addTo.map(participantKey));
      const addCcKeys = new Set(addCc.map(participantKey));
      const keep = (list: unknown, other: ReadonlySet<string>): Json[] =>
        asParticipants(list).filter((p) => !removed.has(participantKey(p)) && !other.has(participantKey(p)));
      const to = uniqueByKey([...keep(prev.to, addCcKeys), ...addTo]);
      const toKeys = new Set(to.map(participantKey));
      next.to = to;
      // Someone on the To line is not repeated on Cc, as in the real tool.
      next.cc = uniqueByKey([...keep(prev.cc, addToKeys), ...addCc]).filter((p) => !toKeys.has(participantKey(p)));
    }
    this.drafts.set(id, next);
    this.mirrored(next, false, true);
    return data;
  }

  /** The draft read, or undefined when this call is not a recorded draft. */
  read(input: Json): Json | undefined {
    const draftId = str(input['draft_id']);
    // The real tool rejects a call that passes both ids. Leave that to the stub.
    if (!draftId || str(input['message_id'])) return undefined;
    const draft = this.drafts.get(draftId);
    if (!draft) return undefined;
    return {
      id: draft.id,
      threadId: '',
      to: asParticipants(draft.to),
      cc: asParticipants(draft.cc),
      bcc: [],
      subject: draft.subject,
      body_plain: draft.body,
      body_html: draft.body,
      date: 0,
      is_draft: true,
    };
  }
}

/**
 * Task writes one case has made, replayed onto later task-list results.
 * Completion sets status to `done`, so a list filtered to open tasks omits it.
 */
export class TaskState {
  private created: Json[] = [];
  private updates = new Map<string, Json>();

  private dirty(): boolean {
    return this.created.length > 0 || this.updates.size > 0;
  }

  recordWrite(toolName: string, data: Json, input: Json): Json {
    if (toolName === 'task-create') return this.recordCreate(data, input);
    if (toolName === 'task-update') return this.recordUpdate(data, input);
    if (toolName === 'task-complete') return this.recordComplete(data, input);
    return data;
  }

  private recordCreate(data: Json, input: Json): Json {
    const taken = new Set(this.created.map(task => String(task['task_id'])));
    const id = freshId(str(data['task_id']), taken, 'task-created', this.created.length + 1);
    this.created.push({
      task_id: id,
      title: typeof data['title'] === 'string' ? data['title'] : typeof input['title'] === 'string' ? input['title'] : '',
      status: typeof data['status'] === 'string' ? data['status'] : 'open',
      owner: typeof data['owner'] === 'string' ? data['owner'] : str(input['owner']) ?? 'curia',
      priority: typeof data['priority'] === 'number' ? data['priority'] : typeof input['priority'] === 'number' ? input['priority'] : 3,
      due_at: typeof input['due_at'] === 'string' ? input['due_at'] : null,
      tags: Array.isArray(data['tags']) ? data['tags'] : Array.isArray(input['tags']) ? input['tags'] : [],
      age: 'today',
      last_progress_note: typeof input['progress_note'] === 'string' ? input['progress_note'] : null,
      next_wake_at: typeof input['wake_at'] === 'string' ? input['wake_at'] : null,
      wake_state: null,
      source_agent_id: null,
      blocked_by_task_id: typeof input['blocked_by_task_id'] === 'string' ? input['blocked_by_task_id'] : null,
      parent_task_id: typeof input['parent_task_id'] === 'string' ? input['parent_task_id'] : null,
    });
    return { ...data, task_id: id };
  }

  private recordUpdate(data: Json, input: Json): Json {
    const id = str(input['task_id']);
    if (!id) return data;
    const changes: Json = {};
    if (typeof input['status'] === 'string') changes['status'] = input['status'];
    if (typeof input['priority'] === 'number') changes['priority'] = input['priority'];
    if (typeof input['owner'] === 'string') changes['owner'] = input['owner'];
    if (typeof input['due_at'] === 'string') changes['due_at'] = input['due_at'];
    if (Array.isArray(input['tags'])) changes['tags'] = input['tags'];
    if (input['blocked_by_task_id'] !== undefined) changes['blocked_by_task_id'] = input['blocked_by_task_id'];
    if (typeof input['progress_note'] === 'string') changes['last_progress_note'] = input['progress_note'];
    if (typeof input['wake_at'] === 'string') changes['next_wake_at'] = input['wake_at'];
    if (Object.keys(changes).length === 0) return data;
    this.updates.set(id, { ...(this.updates.get(id) ?? {}), ...changes });
    return data;
  }

  private recordComplete(data: Json, input: Json): Json {
    const id = str(input['task_id']);
    if (!id) return data;
    this.updates.set(id, { ...(this.updates.get(id) ?? {}), status: 'done' });
    return data;
  }

  replayOnto(data: Json, input: Json): Json {
    const listed = data['tasks'];
    if (!Array.isArray(listed)) return data;
    // The live handler's effective filters (#3043): a null-like task_id is omitted, and a task id
    // or tag passed as `ref` fills the filter it names when that one is unset.
    let taskId: string | undefined;
    const rawTaskId = typeof input['task_id'] === 'string' ? input['task_id'].trim() : '';
    if (rawTaskId !== '' && !['null', 'none', 'undefined'].includes(rawTaskId.toLowerCase())) taskId = rawTaskId;
    let tag = typeof input['tag'] === 'string' ? input['tag'] : undefined;
    if (typeof input['ref'] === 'string') {
      const refValue = input['ref'].trim();
      const refId = refValue.replace(/^task:\s*/, '');
      const refTag = /^tag:\s*(\S.*)$/.exec(refValue)?.[1];
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(refId)) taskId ??= refId;
      else if (refTag) tag ??= refTag;
    }
    const filtering = taskId !== undefined || input['status'] !== undefined || input['owner'] !== undefined
      || tag !== undefined || input['parent_task_id'] !== undefined || input['due_before'] !== undefined;
    const limitAsked = typeof input['limit'] === 'number';
    if (!this.dirty() && !filtering && !limitAsked) return data;

    let tasks: unknown[];
    if (this.dirty()) {
      const { rows, extras } = mergeRows(listed, 'task_id', this.created, this.updates);
      tasks = filtering ? [...rows] : [...rows, ...extras];
    } else {
      tasks = [...listed];
    }
    if (taskId !== undefined) {
      tasks = tasks.filter(task => isRecord(task) && task['task_id'] === taskId);
    }
    if (typeof input['status'] === 'string') {
      const wanted = new Set(input['status'].split(',').map(part => part.trim()).filter(Boolean));
      tasks = tasks.filter(task => isRecord(task) && typeof task['status'] === 'string' && wanted.has(task['status']));
    }
    if (typeof input['owner'] === 'string') tasks = tasks.filter(task => isRecord(task) && task['owner'] === input['owner']);
    if (tag !== undefined) {
      tasks = tasks.filter(task => isRecord(task) && Array.isArray(task['tags']) && task['tags'].includes(tag));
    }
    if (typeof input['parent_task_id'] === 'string') {
      tasks = tasks.filter(task => isRecord(task) && task['parent_task_id'] === input['parent_task_id']);
    }
    if (typeof input['due_before'] === 'string') {
      const cutoff = Date.parse(input['due_before']);
      if (!Number.isNaN(cutoff)) {
        tasks = tasks.filter(task => {
          if (!isRecord(task) || typeof task['due_at'] !== 'string') return false;
          const due = Date.parse(task['due_at']);
          return !Number.isNaN(due) && due < cutoff;
        });
      }
    }
    if (!this.dirty() && !limitAsked) return { ...data, tasks, count: tasks.length };
    const limit = clampLimit(input['limit'], 25, 100);
    const page = tasks.slice(0, limit);
    return { ...data, tasks: page, count: page.length };
  }
}

/** Per-case write memory for every tool family whose reads should reflect its writes. */
export class CaseToolState {
  /**
   * @param timezone Curia's configured timezone; see SchedulerState.
   * @param draftMirror Told of each draft write (#2474: a through-gateway run's principal mailbox).
   */
  constructor(timezone?: string, draftMirror?: DraftMirror) {
    this.scheduler = new SchedulerState(timezone);
    this.drafts = new DraftState(draftMirror);
  }

  readonly calendar = new CalendarState();
  readonly scheduler: SchedulerState;
  readonly drafts: DraftState;
  readonly tasks = new TaskState();
}

const SCHEDULER_WRITES: ReadonlySet<string> = new Set(['scheduler-create', 'scheduler-update', 'scheduler-cancel']);
const DRAFT_WRITES: ReadonlySet<string> = new Set([
  'ceo-inbox-draft-compose', 'ceo-inbox-draft-reply', 'ceo-inbox-draft-edit',
]);
const TASK_WRITES: ReadonlySet<string> = new Set(['task-create', 'task-update', 'task-complete']);

const CALENDAR_WRITES: ReadonlySet<string> = new Set(['calendar-create-event', 'calendar-update-event', 'calendar-delete-event']);

/**
 * Record a stubbed calendar, scheduler, draft or task write and replay it onto a later list.
 * Smoke and the scenario layer both call it, so a scenario's later calendar-list-events
 * shows an event the run created (#2588). Placeholders and the calendar/mail query filters
 * stay in `shapeStubResult`: the scenario layer calls this on data that is already resolved.
 */
export function applyCaseWrites(toolName: string, data: Json, input: Json, state: CaseToolState): Json {
  let shaped = data;
  if (CALENDAR_WRITES.has(toolName)) shaped = state.calendar.recordWrite(toolName, shaped, input);
  if (SCHEDULER_WRITES.has(toolName)) shaped = state.scheduler.recordWrite(toolName, shaped, input);
  if (DRAFT_WRITES.has(toolName)) shaped = state.drafts.recordWrite(toolName, shaped, input);
  if (TASK_WRITES.has(toolName)) shaped = state.tasks.recordWrite(toolName, shaped, input);
  if (toolName === 'scheduler-list') {
    shaped = state.scheduler.replayOnto(shaped, input);
    state.scheduler.rememberListed(shaped);
  }
  if (toolName === 'scheduler-get') shaped = state.scheduler.replayOntoGet(shaped, input);
  if (toolName === 'task-list') shaped = state.tasks.replayOnto(shaped, input);
  if (toolName === 'calendar-list-events') shaped = state.calendar.replayOnto(shaped, input);
  return shaped;
}

/**
 * A `scheduler-get` of a job this case created or listed, or undefined (#2399).
 * A stub whose match names job_id is scripting that read, so it wins.
 */
export function recordedJobRead(
  toolName: string,
  input: Json,
  state: CaseToolState,
  stubMatch: Record<string, unknown> | undefined,
): Json | undefined {
  if (toolName !== 'scheduler-get') return undefined;
  if (stubMatch !== undefined && Object.hasOwn(stubMatch, 'job_id')) return undefined;
  return state.scheduler.read(input);
}

/**
 * A `ceo-inbox-read` of a draft this case already wrote, or undefined.
 * A stub whose match names `draft_id` is scripting that read, so it wins.
 */
export function recordedDraftRead(
  toolName: string,
  input: Json,
  state: CaseToolState,
  stubMatch: Record<string, unknown> | undefined,
): Json | undefined {
  if (toolName !== 'ceo-inbox-read') return undefined;
  if (stubMatch !== undefined && Object.hasOwn(stubMatch, 'draft_id')) return undefined;
  return state.drafts.read(input);
}
