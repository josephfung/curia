import { describe, it, expect, vi } from 'vitest';
import { closeLegacyInboxDrains, DRAIN_RUNNING_WARN_TICKS, InboxHeartbeat, INBOX_DRAIN_INTENT, type InboxHeartbeatOptions } from '../../../src/scheduler/inbox-heartbeat.js';
import { parseCadence, type Cadence } from '../../../src/principal-mailboxes/triage-cadence.js';
import { isAutonomousSendOrigin } from '../../../src/skills/outbound-gateway.js';
import { TriageState } from '../../../src/principal-mailboxes/triage-state.js';

const TZ = 'America/Toronto';
// 2026-11-12 10:00 Toronto (UTC-5)
const NOW = new Date('2026-11-12T15:00:00.000Z');

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() };
}

function memoryConfig(seed: Record<string, string> = {}) {
  const m = new Map(Object.entries(seed));
  return {
    get: vi.fn(async (_ns: string, key: string) => m.get(key) ?? null),
    set: vi.fn(async (_ns: string, key: string, v: string) => { m.set(key, v); return { stored: true, action: 'set' }; }),
  };
}

function taskRow(over: Record<string, unknown> = {}) {
  return {
    id: 'task-1', agentId: 'ceo-inbox', tags: ['inbox-drain'], status: 'open',
    createdBy: 'heartbeat',
    originator: { contactId: 'system', systemRole: 'system', channel: 'declarative', initiatedAt: '2026-11-12T09:00:00.000Z', tier: null },
    updatedAt: new Date(NOW.getTime() - 3 * 3600_000).toISOString(),
    nextWakeAt: null, wakeState: null, ...over,
  };
}

function make(over: {
  mailboxes?: Array<{ id: string; triageStartAt?: Date | null }>;
  cadences?: Record<string, Cadence>;
  seed?: Record<string, string>;
  hasUnread?: InboxHeartbeatOptions['hasUnreadSince'];
  tasks?: unknown[];
  extra?: Partial<InboxHeartbeatOptions>;
} = {}) {
  const cfg = memoryConfig(over.seed);
  const state = new TriageState(cfg, () => TZ);
  const hourly = parseCadence('hourly 06:00-23:00')!;
  const mbs = over.mailboxes ?? [{ id: 'work', triageStartAt: null }];
  const hasUnreadSince = over.hasUnread ?? vi.fn(async () => true);
  const listTasks = vi.fn(async () => (over.tasks ?? []) as never);
  const createTask = vi.fn(async (_p: unknown) => ({ id: 'new-task' }) as never);
  const completeTask = vi.fn(async (_id: string, _note?: string) => null);
  const enqueueTaskWake = vi.fn(async (_p: unknown) => ({ jobId: 'j' }));
  const pullTaskWakeIn = vi.fn(async (_id: string, _at: Date) => true);
  const log = logger();
  const hb = new InboxHeartbeat({
    mailboxes: { list: async () => mbs.map((m) => ({ id: m.id, label: m.id, address: '', isDefault: false, triageStartAt: m.triageStartAt ?? null })) },
    cadences: async () => over.cadences ?? Object.fromEntries(mbs.map((m) => [m.id, hourly])),
    state,
    hasUnreadSince,
    taskRepo: { listTasks, createTask, completeTask },
    scheduler: { enqueueTaskWake, pullTaskWakeIn },
    tz: () => TZ,
    logger: log as never,
    ...over.extra,
  });
  return { hb, state, hasUnreadSince, listTasks, createTask, completeTask, enqueueTaskWake, pullTaskWakeIn, log };
}

describe('InboxHeartbeat.tick', () => {
  it('stays quiet and wakes nothing while held', async () => {
    const t = make({ extra: { held: async () => true } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('treats a failing hold read as held for the tick', async () => {
    const t = make({ extra: { held: async () => { throw new Error('db down'); } } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ errName: 'Error', errMessage: 'db down' }),
      expect.stringContaining('could not read the triage hold'),
    );
  });

  it('still sweeps expired dedupe rows while held (no mailbox is touched)', async () => {
    const sweepDedupe = vi.fn(async () => 2);
    const t = make({ extra: { held: async () => true, sweepDedupe } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(sweepDedupe).toHaveBeenCalledTimes(1);
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('wakes as usual when the hold is released', async () => {
    const t = make({ extra: { held: async () => false } });
    expect(await t.hb.tick(NOW)).toBe('woke');
  });

  it('quiet tick makes no task and no wake', async () => {
    const t = make({ hasUnread: vi.fn(async () => false) });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
  });

  it('wakes when a due mailbox has unread mail', async () => {
    const t = make();
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.createTask).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'ceo-inbox', title: 'Inbox drain', tags: ['inbox-drain'], wakeAt: NOW, createdBy: 'heartbeat',
      activeSkills: ['tasks'],
    }));
  });

  it('tells the drain to list with triage: true, as its intent and description (R66)', async () => {
    const t = make();
    await t.hb.tick(NOW);
    expect(INBOX_DRAIN_INTENT).toContain('triage: true');
    expect(t.createTask).toHaveBeenCalledWith(expect.objectContaining({ intentAnchor: INBOX_DRAIN_INTENT, description: INBOX_DRAIN_INTENT }));
  });

  it('does not wake while a drain is running', async () => {
    const t = make({ tasks: [taskRow({ nextWakeAt: '2026-11-12T15:01:30.000Z' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
  });

  it('treats a task whose wake is running as live', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'running' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
  });

  it('treats a task updated within the grace window as live', async () => {
    const t = make({ tasks: [taskRow({ updatedAt: new Date(NOW.getTime() - 5 * 60_000).toISOString()})] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
  });

  it('re-wakes a stalled drain task instead of creating one', async () => {
    const t = make({ tasks: [taskRow()] });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', agentId: 'ceo-inbox', runAt: NOW }));
    expect(t.createTask).not.toHaveBeenCalled();
  });

  it('never creates a second task while one is open', async () => {
    const t = make({ tasks: [taskRow(), taskRow({ id: 'task-2' })] });
    await t.hb.tick(NOW);
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.enqueueTaskWake).toHaveBeenCalledTimes(1);
  });

  it('stops at the daily ceiling, using ceilingReached', async () => {
    const t = make();
    const spy = vi.spyOn(t.state, 'ceilingReached').mockResolvedValue(true);
    expect(await t.hb.tick(NOW)).toBe('ceiling');
    expect(spy).toHaveBeenCalledWith(NOW);
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
    expect(t.createTask).not.toHaveBeenCalled();
  });

  it('a mailbox outside its window is not probed', async () => {
    const t = make({ cadences: { work: parseCadence('hourly 06:00-08:00')! } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('a draining mailbox outside its window is not probed (R53)', async () => {
    const t = make({ cadences: { work: parseCadence('hourly 06:00-08:00')! }, seed: { 'triage.work.draining': 'true' } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('a draining mailbox inside its window is probed', async () => {
    const t = make({ seed: { 'triage.work.draining': 'true', 'triage.work.last_drained_at': NOW.toISOString() } });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.hasUnreadSince).toHaveBeenCalledWith('work', null);
  });

  it('stamps the system originator on a created drain task', async () => {
    const created = make();
    await created.hb.tick(NOW);
    expect(created.createTask).toHaveBeenCalledWith(expect.objectContaining({
      originator: expect.objectContaining({ systemRole: 'system', contactId: 'system' }),
    }));
  });

  it('the stamped originator satisfies the outbound gateway autonomous-send check', async () => {
    const t = make();
    await t.hb.tick(NOW);
    const arg = t.createTask.mock.calls[0]![0] as { originator: unknown };
    // The wake job carries the task's originator and fireJob threads it onto metadata.originator.
    expect(isAutonomousSendOrigin({ originator: arg.originator as Record<string, unknown> })).toBe(true);
  });

  it('never re-wakes a drain the circuit breaker suspended, nor creates a second (R67)', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'suspended', nextWakeAt: '2026-11-12T16:00:00.000Z' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_suspended');
    await t.hb.tick(NOW);
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.log.error.mock.calls.filter((c) => (c[0] as { wakeState?: string }).wakeState === 'suspended')).toHaveLength(1);
    expect(t.hb.suspendedDrainTaskId()).toBe('task-1');
  });

  it('pulls in a drain wake set far in the future instead of counting it live (R64)', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'pending', nextWakeAt: '2099-01-01T00:00:00.000Z', updatedAt: NOW.toISOString() })] });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.pullTaskWakeIn).toHaveBeenCalledWith('task-1', NOW);
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }), expect.stringContaining('far out'));
  });

  it('a pending wake due within 30 minutes is live (R64)', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'pending', nextWakeAt: new Date(NOW.getTime() + 29 * 60_000).toISOString() })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.pullTaskWakeIn).not.toHaveBeenCalled();
  });

  it('warns once after four consecutive drain_running ticks (R64)', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'running' })] });
    for (let i = 0; i < 6; i++) expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.log.warn.mock.calls.filter((c) => String(c[1]).includes('running for an hour'))).toHaveLength(1);
  });

  it('looks for its drains in every unfinished status: waiting, blocked and the scheduler\'s paused and active included', async () => {
    const t = make();
    await t.hb.tick(NOW);
    expect(t.listTasks).toHaveBeenCalledWith(expect.objectContaining({
      tag: 'inbox-drain', createdBy: 'heartbeat', statuses: ['open', 'in_progress', 'waiting', 'blocked', 'active', 'paused'],
    }));
  });

  it('a paused drain is an operator hold: warns, does not wake or create', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'paused', nextWakeAt: '2026-11-12T16:00:00.000Z' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
    expect(t.createTask).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', wakeState: 'paused' }), expect.any(String));
  });

  it('probes a due mailbox with its triage start', async () => {
    const start = new Date('2026-11-01T00:00:00.000Z');
    const t = make({ mailboxes: [{ id: 'work', triageStartAt: start }] });
    await t.hb.tick(NOW);
    expect(t.hasUnreadSince).toHaveBeenCalledWith('work', start);
  });

  it('a failing probe for one mailbox does not stop the other', async () => {
    const hasUnread = vi.fn(async (id: string) => {
      if (id === 'work') throw Object.assign(new Error('boom grant-abc'), { name: 'NylasApiError', statusCode: 500 });
      return true;
    });
    const t = make({ mailboxes: [{ id: 'work' }, { id: 'personal' }], hasUnread });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(hasUnread).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(t.log.warn.mock.calls);
    expect(logged).not.toContain('grant-abc');
  });

  it('warns and stays quiet when every due probe fails', async () => {
    const hasUnread = vi.fn(async () => { throw new Error('down'); });
    const t = make({ mailboxes: [{ id: 'work' }, { id: 'personal' }], hasUnread });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.log.warn).toHaveBeenCalledWith(expect.objectContaining({ failed: 2 }), expect.stringContaining('every'));
  });
});

describe('InboxHeartbeat.start', () => {
  it('a tick that throws never escapes the interval', async () => {
    vi.useFakeTimers();
    try {
      const t = make();
      vi.spyOn(t.state, 'ceilingReached').mockRejectedValue(new Error('db down'));
      t.hb.start();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(t.log.error).toHaveBeenCalled();
      t.hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // errName alone ("Error") hid an invalid-timezone throw on every tick for a day.
  it('logs the message of a plain error, but never of one that may carry a grant id', async () => {
    vi.useFakeTimers();
    try {
      const t = make();
      const spy = vi.spyOn(t.state, 'ceilingReached').mockRejectedValue(new Error('TriageState: invalid timezone "Eastern Time - Toronto"'));
      t.hb.start();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.log.error).toHaveBeenCalledWith(
        expect.objectContaining({ errName: 'Error', errMessage: 'TriageState: invalid timezone "…"' }),
        'InboxHeartbeat: unhandled error in tick',
      );
      // The quoted label (it names a city) is not logged.
      expect(JSON.stringify(t.log.error.mock.calls)).not.toContain('Toronto');

      const nylas = Object.assign(new Error('GET /v3/grants/grant-abc/messages failed'), { statusCode: 500 });
      spy.mockRejectedValue(nylas);
      t.log.error.mockClear();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const logged = JSON.stringify(t.log.error.mock.calls);
      expect(logged).toContain('"statusCode":500');
      expect(logged).not.toContain('grant-abc');
      t.hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ticks once shortly after start, then on the quarter-hour grid (BR-M6, SF-M9)', async () => {
    vi.useFakeTimers();
    try {
      // 10:07 Toronto: the boot tick lands at 10:08, then 10:15, 10:30.
      const start = new Date('2026-11-12T15:07:00.000Z');
      vi.setSystemTime(start);
      const t = make({ hasUnread: vi.fn(async () => false) });
      const ticks: number[] = [];
      vi.spyOn(t.hb, 'tick').mockImplementation(async () => { ticks.push(Date.now()); return 'quiet'; });
      t.hb.start(start);
      await vi.advanceTimersByTimeAsync(24 * 60_000);
      t.hb.stop();
      expect(ticks.map((ms) => new Date(ms).toISOString().slice(11, 16))).toEqual(['15:08', '15:15', '15:30']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('InboxHeartbeat health (R67)', () => {
  it('is ok after a clean tick, and fails when no tick has succeeded for 45 minutes', async () => {
    const t = make({ hasUnread: vi.fn(async () => false) });
    await t.hb.tick(NOW);
    expect(t.hb.health(new Date(NOW.getTime() + 44 * 60_000))).toEqual({ ok: true });
    const late = t.hb.health(new Date(NOW.getTime() + 46 * 60_000));
    expect(late.ok).toBe(false);
    expect(late.detail).toContain('no successful inbox triage check');
  });

  it('fails while a mailbox probe has failed four ticks running, and recovers', async () => {
    let fail = true;
    const t = make({ hasUnread: vi.fn(async () => { if (fail) throw new Error('down'); return false; }) });
    for (let i = 0; i < 3; i++) await t.hb.tick(NOW);
    expect(t.hb.health(NOW).ok).toBe(true);
    await t.hb.tick(NOW);
    expect(t.hb.health(NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('work') });
    expect(t.log.error).toHaveBeenCalledWith(expect.objectContaining({ mailboxId: 'work', consecutive: 4 }), expect.any(String));
    fail = false;
    await t.hb.tick(NOW);
    expect(t.hb.health(NOW).ok).toBe(true);
  });

  it('fails while the drain is suspended', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'suspended' })] });
    await t.hb.tick(NOW);
    expect(t.hb.health(NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('suspended') });
  });

  it('backs a stuck mailbox off to its next slot, then gives it one try per slot', async () => {
    const t = make({ seed: { 'triage.work.no_progress': '4' } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
    expect(await t.state.lastDrainedAt('work')).toEqual(NOW);
    expect(t.hb.health(NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('no progress') });
    // Next hourly slot: no attempt since the back-off, so it is tried once.
    const later = new Date(NOW.getTime() + 60 * 60_000);
    expect(await t.hb.tick(later)).toBe('woke');
    // That attempt failed too: backed off again at the following tick.
    await t.state.setNoProgress('work', 5);
    await t.state.markDrained('work', new Date(later.getTime() - 60 * 60_000));
    expect(await t.hb.tick(new Date(later.getTime() + 15 * 60_000))).toBe('quiet');
    expect(t.hasUnreadSince).toHaveBeenCalledTimes(1);
  });
});

describe('InboxHeartbeat origin safety (R56)', () => {
  const outsider = { contactId: 'c-1', systemRole: null, channel: 'email', initiatedAt: '2026-11-12T09:00:00.000Z', tier: 'outsider' };

  it('re-wakes its own stalled task with the stored originator', async () => {
    const t = make({ tasks: [taskRow()] });
    await t.hb.tick(NOW);
    const arg = t.enqueueTaskWake.mock.calls[0]![0] as { originator: unknown };
    expect(arg.originator).toEqual(taskRow().originator);
  });

  it('never re-wakes or upgrades an agent-created drain task with an outsider originator', async () => {
    const t = make({ tasks: [taskRow({ createdBy: 'ceo-inbox', originator: outsider })] });
    await t.hb.tick(NOW);
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
    // It does not block: the heartbeat creates its own system-origin drain instead.
    expect(t.createTask).toHaveBeenCalledWith(expect.objectContaining({
      originator: expect.objectContaining({ systemRole: 'system' }),
    }));
  });

  // P1: a stalled own task with no stored originator cannot be re-woken (null would erase its
  // lineage), and it must not block triage forever either. It is set aside and a fresh
  // system-originated drain is created (createTask stamps system lineage).
  it('sets aside a stalled own task whose stored originator is null and creates a fresh system drain', async () => {
    const t = make({ tasks: [taskRow({ originator: null })] });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.enqueueTaskWake).not.toHaveBeenCalled();
    expect(t.createTask).toHaveBeenCalledWith(expect.objectContaining({
      originator: expect.objectContaining({ systemRole: 'system' }),
      createdBy: 'heartbeat',
    }));
    expect(t.log.warn.mock.calls.some((c) => String(c[1]).includes('no stored originator'))).toBe(true);
  });

  it('closes a stalled null-originator task rather than leaving it open (RR-M1)', async () => {
    const t = make({ tasks: [taskRow({ originator: null })] });
    await t.hb.tick(NOW);
    expect(t.completeTask).toHaveBeenCalledWith('task-1', expect.stringContaining('no stored originator'));
  });

  it('warns once per id when a null-originator task cannot be closed (P2)', async () => {
    const t = make({ tasks: [taskRow({ originator: null })] });
    t.completeTask.mockRejectedValue(new Error('terminal'));
    await t.hb.tick(NOW);
    await t.hb.tick(NOW);
    expect(t.log.warn.mock.calls.filter((c) => String(c[1]).includes('could not be closed'))).toHaveLength(1);
  });

  it('re-wakes a stalled own task with an originator rather than one without', async () => {
    const t = make({ tasks: [taskRow({ id: 'bare', originator: null }), taskRow({ id: 'good' })] });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(t.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'good' }));
    expect(t.createTask).not.toHaveBeenCalled();
  });

  it('a live own task with no originator still owns the inbox (only a stalled one is set aside)', async () => {
    const t = make({ tasks: [taskRow({ originator: null, wakeState: 'running' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.createTask).not.toHaveBeenCalled();
  });

  // P3: the query asks for the heartbeat's own tasks, so no number of foreign inbox-drain tasks
  // can push its own out of the page.
  it('lists only the drain tasks it created', async () => {
    const t = make({ tasks: [] });
    await t.hb.tick(NOW);
    expect((t.listTasks.mock.calls as unknown as Array<[{ createdBy?: string }]>)[0]![0].createdBy).toBe('heartbeat');
  });

  it('still creates no second task while its own is open', async () => {
    const t = make({ tasks: [taskRow({ nextWakeAt: '2026-11-12T15:05:00.000Z' }), taskRow({ id: 'x', createdBy: 'ceo-inbox' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.createTask).not.toHaveBeenCalled();
  });
});

describe('closeLegacyInboxDrains (BR-C2)', () => {
  /** A listTasks fake that pages `rows` by keyset cursor (id), as TaskRepo does. */
  function paged(rows: unknown[]) {
    return vi.fn(async (f: { limit?: number; cursor?: { id: string } } = {}) => {
      const ids = rows.map((r) => (r as { id: string }).id);
      const from = f.cursor ? ids.indexOf(f.cursor.id) + 1 : 0;
      return rows.slice(from, from + (f.limit ?? 25)) as never;
    });
  }

  it('closes every open inbox-drain task the heartbeat did not create, and logs the count', async () => {
    const tasks = [
      taskRow({ id: 'legacy-1', createdBy: 'ceo-inbox' }),
      taskRow({ id: 'legacy-2', createdBy: 'ceo-inbox', wakeState: 'pending', nextWakeAt: '2026-11-13T11:00:00.000Z' }),
      taskRow({ id: 'own', createdBy: 'heartbeat' }),
      taskRow({ id: 'other-agent', agentId: 'coordinator', createdBy: 'coordinator' }),
    ];
    const listTasks = paged(tasks);
    const completeTask = vi.fn(async () => null);
    const log = logger();
    const closed = await closeLegacyInboxDrains({ listTasks, completeTask }, log as never);
    expect(closed).toBe(2);
    expect(listTasks).toHaveBeenCalledWith(expect.objectContaining({ tag: 'inbox-drain', statuses: ['open', 'in_progress', 'waiting', 'blocked', 'active', 'paused'] }));
    expect(completeTask.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['legacy-1', 'legacy-2']);
    expect(String((completeTask.mock.calls[0] as unknown[])[1])).toContain('superseded by the inbox heartbeat');
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ closed: 2 }), expect.any(String));
  });

  it('finds a legacy drain behind thousands of unrelated and heartbeat-owned rows (no ceiling)', async () => {
    const noise = Array.from({ length: 5_300 }, (_, i) => i % 2
      ? taskRow({ id: `own-${i}`, createdBy: 'heartbeat' })
      : taskRow({ id: `other-${i}`, agentId: 'coordinator', createdBy: 'coordinator' }));
    const listTasks = paged([...noise, taskRow({ id: 'legacy-last', createdBy: 'ceo-inbox' })]);
    const completeTask = vi.fn(async () => null);
    expect(await closeLegacyInboxDrains({ listTasks, completeTask }, logger() as never)).toBe(1);
    expect(completeTask.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['legacy-last']);
  });

  it('is idempotent: nothing left to close is a quiet no-op', async () => {
    const completeTask = vi.fn(async () => null);
    const closed = await closeLegacyInboxDrains({ listTasks: paged([]), completeTask }, logger() as never);
    expect(closed).toBe(0);
    expect(completeTask).not.toHaveBeenCalled();
  });

  it('a task that cannot be closed is logged and the rest still close', async () => {
    const tasks = [taskRow({ id: 'a', createdBy: 'ceo-inbox' }), taskRow({ id: 'b', createdBy: 'ceo-inbox' })];
    const completeTask = vi.fn(async (id: string) => { if (id === 'a') throw new Error('terminal'); return null; });
    const log = logger();
    expect(await closeLegacyInboxDrains({ listTasks: paged(tasks), completeTask }, log as never)).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'a' }), expect.any(String));
  });
});

describe('InboxHeartbeat settles a finished drain (R68)', () => {
  const began = new Date(NOW.getTime() - 20 * 60_000);
  const seed = { 'triage.work.draining': 'true', 'triage.work.drain_started_at': began.toISOString(), 'triage.work.settle_pending': 'true' };

  it('closes the episode at its start once no drain task of its own is open', async () => {
    const t = make({ seed, hasUnread: vi.fn(async () => false) });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(await t.state.isDraining('work')).toBe(false);
    expect(await t.state.settlePending('work')).toBe(false);
    expect(await t.state.lastDrainedAt('work')).toEqual(began);
    // Closed at its start, an hourly mailbox is not due again 20 minutes in.
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('leaves the episode open while its drain task is still open (a failed run retries)', async () => {
    const t = make({ seed, tasks: [taskRow({ wakeState: 'retrying' })] });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(await t.state.isDraining('work')).toBe(true);
    expect(await t.state.settlePending('work')).toBe(true);
  });
});

describe('InboxHeartbeat ceiling notice and dedupe sweep (R67, BR-M1)', () => {
  it('tells the principal once a local day when triage stops at the ceiling, retrying an unsent notice', async () => {
    const notify = vi.fn(async (_n: number) => false);
    const t = make({ seed: { 'triage.batches.2026-11-12': '120' }, extra: { notifyCeiling: notify } });
    expect(await t.hb.tick(NOW)).toBe('ceiling');
    notify.mockResolvedValue(true);
    await t.hb.tick(NOW);
    await t.hb.tick(NOW);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith(120);
    expect(await t.state.ceilingNotified(NOW)).toBe(true);
  });

  it('sweeps expired dedupe rows on the first tick of each local day', async () => {
    const sweep = vi.fn(async () => 3);
    const t = make({ hasUnread: vi.fn(async () => false), extra: { sweepDedupe: sweep } });
    await t.hb.tick(NOW);
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(sweep).toHaveBeenCalledTimes(1);
    await t.hb.tick(new Date(NOW.getTime() + 24 * 3600_000));
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});

describe('TriageState corrupt batch counter (SF-M4)', () => {
  it('reads as the ceiling and warns once per key', async () => {
    const warn = vi.fn();
    const state = new TriageState(memoryConfig({ 'triage.batches.2026-11-12': 'x' }), () => TZ, warn);
    expect(await state.ceilingReached(NOW)).toBe(true);
    expect(await state.ceilingReached(NOW)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('InboxHeartbeat health: sent-observe (R67, SF-I7)', () => {
  it('fails while a mailbox\'s sent-observe has failed three runs in a row', async () => {
    const failing = vi.fn(async (_ids: string[]) => ['work']);
    const t = make({ hasUnread: vi.fn(async () => false), extra: { sentObserveFailing: failing } });
    await t.hb.tick(NOW);
    expect(failing).toHaveBeenCalledWith(['work']);
    expect(t.hb.health(NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('sent-mail observation failing for work') });
    failing.mockResolvedValue([]);
    await t.hb.tick(NOW);
    expect(t.hb.health(NOW).ok).toBe(true);
  });
});

describe('InboxHeartbeat re-review fixes (M1-M3)', () => {
  it('a far wake that cannot be pulled in counts toward the drain_running warning (M1)', async () => {
    const t = make({ tasks: [taskRow({ wakeState: 'pending', nextWakeAt: '2099-01-01T00:00:00.000Z', updatedAt: NOW.toISOString() })] });
    t.pullTaskWakeIn.mockResolvedValue(false);
    for (let i = 0; i < DRAIN_RUNNING_WARN_TICKS; i++) expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(t.log.warn.mock.calls.filter((c) => String(c[1]).includes('running for an hour'))).toHaveLength(1);
  });

  it('at the ceiling the health signals still refresh: a resumed drain clears the suspended failure (M2)', async () => {
    const tasks: unknown[] = [taskRow({ wakeState: 'suspended' })];
    const t = make({ tasks });
    expect(await t.hb.tick(NOW)).toBe('drain_suspended');
    expect(t.hb.health(NOW).ok).toBe(false);
    // The operator resumes it; the day's ceiling is reached meanwhile.
    tasks.splice(0, 1, taskRow({ wakeState: 'running' }));
    await t.state.addBatch(NOW);
    vi.spyOn(t.state, 'ceilingReached').mockResolvedValue(true);
    expect(await t.hb.tick(NOW)).toBe('ceiling');
    expect(t.hb.health(NOW).ok).toBe(true);
  });

  it('at the ceiling a stuck mailbox still shows in the health check (M2)', async () => {
    const t = make({ seed: { 'triage.batches.2026-11-12': '120', 'triage.work.no_progress': '4' } });
    expect(await t.hb.tick(NOW)).toBe('ceiling');
    expect(t.hb.health(NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('no progress') });
  });

  it('an unsendable ceiling notice logs its error once a day, not every tick (M3)', async () => {
    const notify = vi.fn(async (_n: number) => false);
    const t = make({ seed: { 'triage.batches.2026-11-12': '120' }, extra: { notifyCeiling: notify } });
    for (let i = 0; i < 4; i++) await t.hb.tick(new Date(NOW.getTime() + i * 15 * 60_000));
    expect(notify).toHaveBeenCalledTimes(4);
    expect(t.log.error.mock.calls.filter((c) => String(c[0]).includes('triage-paused notice') || String(c[1]).includes('triage-paused notice'))).toHaveLength(1);
  });
});

describe('InboxHeartbeat sent pass', () => {
  type Pass = NonNullable<InboxHeartbeatOptions['runSentPass']>;
  const okPass = (): ReturnType<typeof vi.fn<Pass>> => vi.fn<Pass>(async () => ({ ok: true, backfillActive: false }));

  it('runs once for a due mailbox on a quiet inbox and records it; not again within the interval', async () => {
    const runSentPass = okPass();
    const t = make({ hasUnread: vi.fn(async () => false), extra: { runSentPass } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(runSentPass).toHaveBeenCalledTimes(1);
    expect(runSentPass).toHaveBeenCalledWith('work');
    expect(await t.state.lastSentPassAt('work')).toEqual(NOW);
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(runSentPass).toHaveBeenCalledTimes(1);
    await t.hb.tick(new Date(NOW.getTime() + 61 * 60_000));
    expect(runSentPass).toHaveBeenCalledTimes(2);
  });

  it('completes tasks once after every due mailbox is observed, only if one observe succeeded', async () => {
    const order: string[] = [];
    const runSentPass = vi.fn<Pass>(async (id) => { order.push(`observe:${id}`); return { ok: true, backfillActive: false }; });
    const runSentCompletion = vi.fn(async () => { order.push('complete'); });
    const t = make({ mailboxes: [{ id: 'a' }, { id: 'b' }], hasUnread: vi.fn(async () => false), extra: { runSentPass, runSentCompletion } });
    await t.hb.tick(NOW);
    expect(order).toEqual(['observe:a', 'observe:b', 'complete']);

    const failing = vi.fn<Pass>(async () => ({ ok: false, backfillActive: false }));
    const never = vi.fn(async () => undefined);
    const t2 = make({ mailboxes: [{ id: 'a' }, { id: 'b' }], hasUnread: vi.fn(async () => false), extra: { runSentPass: failing, runSentCompletion: never } });
    await t2.hb.tick(NOW);
    expect(never).not.toHaveBeenCalled();
  });

  it('treats an autonomy-refused pass as skipped: no error, slot recorded, no completion, no re-poll next tick', async () => {
    const skipped = vi.fn<Pass>(async () => ({ ok: false, backfillActive: false, skipped: true }));
    const completion = vi.fn(async () => undefined);
    const t = make({ hasUnread: vi.fn(async () => false), extra: { runSentPass: skipped, runSentCompletion: completion } });
    await t.hb.tick(NOW);
    expect(t.log.error).not.toHaveBeenCalled();
    expect(await t.state.lastSentPassAt('work')).toEqual(NOW);
    expect(completion).not.toHaveBeenCalled();
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(skipped).toHaveBeenCalledTimes(1);
  });

  it('keeps the tick result unchanged (woke) and runs the pass after the inbound work', async () => {
    const order: string[] = [];
    const runSentPass = vi.fn<Pass>(async () => { order.push('sent'); return { ok: true, backfillActive: false }; });
    const hasUnread = vi.fn(async () => { order.push('probe'); return true; });
    const t = make({ hasUnread, extra: { runSentPass } });
    t.createTask.mockImplementation(async () => { order.push('wake'); return { id: 'new-task' } as never; });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(order).toEqual(['probe', 'wake', 'sent']);
  });

  it('runs on every normal-path return (drain running)', async () => {
    const runSentPass = okPass();
    const t = make({ tasks: [taskRow({ wakeState: 'running' })], extra: { runSentPass } });
    expect(await t.hb.tick(NOW)).toBe('drain_running');
    expect(runSentPass).toHaveBeenCalledTimes(1);
  });

  it('runs when no inbound mailbox is due (outside its window is the cadence, so use a backed-off one)', async () => {
    const runSentPass = okPass();
    // Inbound not due (drained 10 minutes ago, hourly), sent never run -> still runs.
    const t = make({ seed: { 'triage.work.last_drained_at': new Date(NOW.getTime() - 10 * 60_000).toISOString() }, extra: { runSentPass } });
    expect(await t.hb.tick(NOW)).toBe('quiet');
    expect(runSentPass).toHaveBeenCalledTimes(1);
  });

  it('does not record the pass while a backfill drains, so the next tick runs it again', async () => {
    const runSentPass = vi.fn<Pass>(async () => ({ ok: true, backfillActive: true }));
    const t = make({ hasUnread: vi.fn(async () => false), extra: { runSentPass } });
    await t.hb.tick(NOW);
    expect(await t.state.lastSentPassAt('work')).toBeNull();
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(runSentPass).toHaveBeenCalledTimes(2);
  });

  // I: a failing pass retries on the mailbox's cadence, as the old daily cron did, not every tick:
  // otherwise SENT_OBSERVE_FAILED_RUNS_LIMIT (3) trips in 45 minutes.
  it('logs ok:false and a throw at error, records them, and carries on with the other mailboxes and the inbound work', async () => {
    const runSentPass = vi.fn<Pass>(async (id) => {
      if (id === 'a') return { ok: false, backfillActive: false };
      if (id === 'b') throw Object.assign(new Error('GET /v3/grants/grant-abc/messages failed'), { statusCode: 500 });
      return { ok: true, backfillActive: false };
    });
    const t = make({ mailboxes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], extra: { runSentPass } });
    expect(await t.hb.tick(NOW)).toBe('woke');
    expect(runSentPass.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
    expect(await t.state.lastSentPassAt('a')).toEqual(NOW);
    expect(await t.state.lastSentPassAt('b')).toEqual(NOW);
    expect(await t.state.lastSentPassAt('c')).toEqual(NOW);
    expect(t.log.error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.log.error.mock.calls)).not.toContain('grant-abc');
    // Not again on the next tick: the failed attempts wait for their next slot.
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(runSentPass).toHaveBeenCalledTimes(3);
  });

  it('logs at error when the store rejects the sent-pass record, or the write throws', async () => {
    const runSentPass = okPass();
    const t = make({ hasUnread: vi.fn(async () => false), extra: { runSentPass } });
    vi.spyOn(t.state, 'markSentPass').mockResolvedValueOnce(false);
    await t.hb.tick(NOW);
    expect(t.log.error).toHaveBeenCalledWith({ mailboxId: 'work' }, expect.stringContaining('store rejected the sent-pass record'));
    vi.spyOn(t.state, 'markSentPass').mockRejectedValueOnce(new Error('db down'));
    await t.hb.tick(new Date(NOW.getTime() + 15 * 60_000));
    expect(t.log.error).toHaveBeenCalledWith(expect.objectContaining({ mailboxId: 'work' }), expect.stringContaining('could not record the sent pass'));
  });

  // S: the sent pass covers the setup steps too, not just the inbound work.
  it('still runs when a setup step (the ceiling read) throws, and the tick still rejects', async () => {
    const runSentPass = okPass();
    const t = make({ extra: { runSentPass } });
    vi.spyOn(t.state, 'ceilingReached').mockRejectedValue(new Error('store down'));
    await expect(t.hb.tick(NOW)).rejects.toThrow('store down');
    expect(runSentPass).toHaveBeenCalledTimes(1);
  });

  it('still runs when the inbound work throws, and the tick still rejects', async () => {
    const runSentPass = okPass();
    const t = make({ extra: { runSentPass } });
    t.createTask.mockRejectedValue(new Error('db down'));
    await expect(t.hb.tick(NOW)).rejects.toThrow('db down');
    expect(runSentPass).toHaveBeenCalledTimes(1);
    expect(await t.state.lastSentPassAt('work')).toEqual(NOW);
  });

  it('does not run while the onboarding hold is set', async () => {
    const runSentPass = okPass();
    const t = make({ extra: { held: async () => true, runSentPass } });
    await t.hb.tick(NOW);
    expect(runSentPass).not.toHaveBeenCalled();
  });

  it('still runs at the daily batch ceiling (the ceiling is inbound-only)', async () => {
    const runSentPass = okPass();
    const t = make({ seed: { 'triage.batches.2026-11-12': '120' }, extra: { runSentPass } });
    expect(await t.hb.tick(NOW)).toBe('ceiling');
    expect(runSentPass).toHaveBeenCalledTimes(1);
    expect(t.hasUnreadSince).not.toHaveBeenCalled();
  });

  it('a slow pass does not let the next interval fire overlap the tick', async () => {
    vi.useFakeTimers();
    // The fixture cadence is a Toronto daytime window; an unpinned clock fails overnight.
    vi.setSystemTime(NOW);
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const runSentPass = vi.fn<Pass>(async () => { await gate; return { ok: true, backfillActive: false }; });
      const t = make({ hasUnread: vi.fn(async () => false), extra: { runSentPass } });
      t.hb.start();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(runSentPass).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(runSentPass).toHaveBeenCalledTimes(1);
      expect(t.log.warn).toHaveBeenCalledWith(expect.stringContaining('previous tick still in flight'));
      release();
      t.hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
