import { describe, expect, it } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { AgendaStore, ownerTaskEndedVia, parseAgendaDoc } from '../../../src/meetings/agenda-store.js';
import type { ParkAgendaInput } from '../../../src/meetings/types.js';
import { memoryWorkingDocsRepo } from './memory-working-docs-repo.js';

const NOW = new Date('2026-11-20T15:00:00.000Z');
const OWNER = '7e1f4c2a-5b3d-4e6f-8a9b-0c1d2e3f4a5b';
const OTHER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function input(overrides: Partial<ParkAgendaInput> = {}) {
  return {
    title: 'Session',
    topics: ['Topic'],
    context: 'Context.',
    source: 'coordinator' as const,
    sensitivity: 'internal' as const,
    expiresAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
    ...overrides,
  };
}

describe('AgendaStore supersede', () => {
  it('parking a new agenda for the same owner closes the old pending one', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const old = await store.park(input({ ownerTaskId: OWNER, calendarEventId: 'evt-1', calendarId: 'cal-1' }), NOW);
    const other = await store.park(input({ ownerTaskId: OTHER }), NOW);
    const untied = await store.park(input(), NOW);

    const next = await store.park(input({ ownerTaskId: OWNER, calendarEventId: 'evt-2', calendarId: 'cal-1' }), NOW);

    expect(await store.get(old.agendaId)).toBeNull();
    const pending = (await store.listPending(NOW)).map((a) => a.agendaId).sort();
    expect(pending).toEqual([next.agendaId, other.agendaId, untied.agendaId].sort());
  });

  it('an unbooked refresh keeps a booked agenda (event or set time); a booked park still replaces it', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const withEvent = await store.park(input({ ownerTaskId: OWNER, calendarEventId: 'evt-1', calendarId: 'cal-1' }), NOW);
    const timed = await store.park(input({ ownerTaskId: OWNER, scheduledFor: new Date(NOW.getTime() + 3600_000) }), NOW);
    const refresh = await store.park(input({ ownerTaskId: OWNER, title: 'Refresh' }), NOW);

    expect(await store.get(withEvent.agendaId)).toBeNull();
    expect(await store.get(timed.agendaId)).not.toBeNull();
    // The unbooked refresh above replaced nothing booked; re-park one and a booked agenda survives it.
    const again = await store.park(input({ ownerTaskId: OWNER, title: 'Again' }), NOW);
    expect(await store.get(refresh.agendaId)).toBeNull();
    expect((await store.get(timed.agendaId))?.status).toBe('pending');
    expect(await store.get(again.agendaId)).not.toBeNull();
  });

  it('close with a guard writes nothing when the agenda changed owner since it was listed', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const agenda = await store.park(input({ ownerTaskId: OTHER }), NOW);

    expect(await store.close(agenda.agendaId, {}, (doc) => doc.ownerTaskId === OWNER)).toBeNull();
    expect((await store.get(agenda.agendaId))?.status).toBe('pending');
  });
});

describe('AgendaStore concurrent parks for one owner', () => {
  it('leaves the newest agenda pending when two parks for the same owner run at once', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const [a, b] = await Promise.all([
      store.park(input({ ownerTaskId: OWNER, title: 'A' }), NOW),
      store.park(input({ ownerTaskId: OWNER, title: 'B' }), NOW),
    ]);
    const pending = (await store.listPending(NOW)).map((x) => x.agendaId);
    // Queued: A parks first, then B supersedes it. Never zero pending.
    expect(pending).toEqual([b.agendaId]);
    expect(await store.get(a.agendaId)).toBeNull();
  });

  it('a failed park does not block the next park for the owner', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const create = repo.create.bind(repo);
    let fail = true;
    (repo as { create: typeof repo.create }).create = async (p) => {
      if (fail) { fail = false; throw new Error('db down'); }
      return create(p);
    };
    const store = new AgendaStore(repo, createSilentLogger());
    const [first, second] = await Promise.allSettled([
      store.park(input({ ownerTaskId: OWNER }), NOW),
      store.park(input({ ownerTaskId: OWNER }), NOW),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
  });
});

describe('AgendaStore close when the archive step fails', () => {
  it('returns the closed agenda, and the next cull archives it', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const parked = await store.park(input({ ownerTaskId: OWNER, calendarEventId: 'evt-1', calendarId: 'cal-1' }), NOW);
    const softDelete = repo.softDeleteAtVersion.bind(repo);
    (repo as { softDeleteAtVersion: typeof repo.softDeleteAtVersion }).softDeleteAtVersion = async () => {
      throw new Error('archive failed');
    };

    const closed = await store.close(parked.agendaId, { eventState: 'cancelled' });

    expect(closed?.status).toBe('done');
    expect(closed?.eventState).toBe('cancelled');
    expect(await store.listPending(NOW)).toEqual([]);
    (repo as { softDeleteAtVersion: typeof repo.softDeleteAtVersion }).softDeleteAtVersion = softDelete;
    expect(await store.cullExpired(NOW)).toBe(1);
    expect(await store.get(parked.agendaId)).toBeNull();
  });

  it('the cull leaves a done agenda a call still holds to settle', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const parked = await store.park(input(), NOW);
    const locked = await store.lock(parked.agendaId, 's-1', NOW);
    expect(locked.ok).toBe(true);
    const held = (await store.get(parked.agendaId))!;
    // As settle leaves it between its done write and its archive.
    await repo.update(held.path, { frontmatter: { ...(await repo.read(held.path))!.frontmatter, status: 'done' }, expectedVersion: held.version });

    expect(await store.cullExpired(NOW)).toBe(0);
    expect(await store.settle(parked.agendaId, 's-1', { kind: 'done' })).toBe('settled');
  });
});

describe('AgendaStore agendas of an ended owner task (#2918)', () => {
  const endedOwners = (...ended: string[]) => ({ ownerTaskEnded: async (taskId: string) => ended.includes(taskId) });

  it('is not pending: left out of the list, refused by lock, archived by the cull', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger(), endedOwners(OWNER));
    const ended = await store.park(input({ ownerTaskId: OWNER }), NOW);
    const live = await store.park(input({ ownerTaskId: OTHER }), NOW);
    const untied = await store.park(input(), NOW);

    expect((await store.listPending(NOW)).map((a) => a.agendaId).sort()).toEqual([live.agendaId, untied.agendaId].sort());
    expect(await store.lock(ended.agendaId, 's-1', NOW)).toEqual({ ok: false, reason: 'not_pending' });
    expect(await store.cullExpired(NOW)).toBe(1);
    expect(await store.get(ended.agendaId)).toBeNull();
    expect(await store.get(live.agendaId)).not.toBeNull();
  });

  it.each([['done', true], ['cancelled', true], ['failed', true], ['waiting', false]])(
    'ownerTaskEndedVia reads task status %s as ended=%s', async (status, ended) => {
      const check = ownerTaskEndedVia({ getTask: async () => ({ status }) });
      expect(await check(OWNER)).toBe(ended);
    });

  it('ownerTaskEndedVia reads a deleted task (lookup returns null) as ended', async () => {
    expect(await ownerTaskEndedVia({ getTask: async () => null })(OWNER)).toBe(true);
  });

  it('counts an owner whose task read fails as live, so one bad read does not empty the call', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger(), {
      ownerTaskEnded: async () => { throw new Error('db down'); },
    });
    const agenda = await store.park(input({ ownerTaskId: OWNER }), NOW);

    expect((await store.listPending(NOW)).map((a) => a.agendaId)).toEqual([agenda.agendaId]);
    expect(await store.cullExpired(NOW)).toBe(0);
    expect((await store.lock(agenda.agendaId, 's-1', NOW)).ok).toBe(true);
  });

  it('closeOwnedBy closes the owner\'s pending agendas and leaves one a call holds to settle', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const held = await store.park(input({ ownerTaskId: OWNER, title: 'Held' }), NOW);
    expect((await store.lock(held.agendaId, 's-1', NOW)).ok).toBe(true);
    const pending = await store.park(input({ ownerTaskId: OWNER, title: 'Pending' }), NOW);
    const other = await store.park(input({ ownerTaskId: OTHER }), NOW);

    expect(await store.closeOwnedBy(OWNER)).toBe(1);

    expect(await store.get(pending.agendaId)).toBeNull();
    expect((await store.get(held.agendaId))?.status).toBe('in_call');
    expect((await store.listPending(NOW)).map((a) => a.agendaId)).toEqual([other.agendaId]);
  });

  it('a held agenda whose task ended during the call is closed, not returned, when the call settles', async () => {
    let ended = false;
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger(), {
      ownerTaskEnded: async () => ended,
    });
    const parked = await store.park(input({ ownerTaskId: OWNER }), NOW);
    expect((await store.lock(parked.agendaId, 's-1', NOW)).ok).toBe(true);
    ended = true;

    expect(await store.settle(parked.agendaId, 's-1', { kind: 'return' })).toBe('settled');
    expect(await store.get(parked.agendaId)).toBeNull();
  });
});

describe('AgendaStore settle when the agenda was replaced mid-call (#2918)', () => {
  const history = { sessionId: 's-1', date: NOW.toISOString(), topics: [{ topic: 'Topic', coverage: 'partial' as const }] };

  it('closes the returned agenda, leaving only the newer one pending', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const old = await store.park(input({ ownerTaskId: OWNER, title: 'Old' }), NOW);
    expect((await store.lock(old.agendaId, 's-1', NOW)).ok).toBe(true);
    // Parked while the call holds the old one: supersede skips an in_call agenda.
    const next = await store.park(input({ ownerTaskId: OWNER, title: 'New' }), NOW);

    expect(await store.settle(old.agendaId, 's-1', { kind: 'return', history })).toBe('settled');

    expect(await store.get(old.agendaId)).toBeNull();
    expect((await store.listPending(NOW)).map((a) => a.agendaId)).toEqual([next.agendaId]);
  });

  it('keeps a booked agenda (set time or event) when only an unbooked refresh was parked during the call', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const timed = await store.park(input({ ownerTaskId: OWNER, scheduledFor: new Date(NOW.getTime() + 3600_000) }), NOW);
    const evented = await store.park(input({ ownerTaskId: OTHER, calendarEventId: 'evt-1', calendarId: 'cal-1' }), NOW);
    expect((await store.lock(timed.agendaId, 's-1', NOW)).ok).toBe(true);
    expect((await store.lock(evented.agendaId, 's-2', NOW)).ok).toBe(true);
    await store.park(input({ ownerTaskId: OWNER, title: 'Refresh' }), NOW);
    await store.park(input({ ownerTaskId: OTHER, title: 'Refresh' }), NOW);

    expect(await store.settle(timed.agendaId, 's-1', { kind: 'return', history })).toBe('settled');
    expect(await store.settle(evented.agendaId, 's-2', { kind: 'return', history })).toBe('settled');

    expect((await store.get(timed.agendaId))?.status).toBe('pending');
    expect((await store.get(evented.agendaId))?.status).toBe('pending');
  });

  it('still closes a booked agenda that a newer booked agenda replaced during the call', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const old = await store.park(input({ ownerTaskId: OWNER, scheduledFor: new Date(NOW.getTime() + 3600_000) }), NOW);
    expect((await store.lock(old.agendaId, 's-1', NOW)).ok).toBe(true);
    await store.park(input({ ownerTaskId: OWNER, scheduledFor: new Date(NOW.getTime() + 7200_000) }), NOW);

    expect(await store.settle(old.agendaId, 's-1', { kind: 'return', history })).toBe('settled');
    expect(await store.get(old.agendaId)).toBeNull();
  });

  it('keeps a returned unbooked refresh when only an older booked agenda is pending', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const booked = await store.park(input({ ownerTaskId: OWNER, scheduledFor: new Date(NOW.getTime() + 3600_000) }), NOW);
    const refresh = await store.park(input({ ownerTaskId: OWNER, title: 'Refresh' }), NOW);
    expect((await store.lock(refresh.agendaId, 's-1', NOW)).ok).toBe(true);

    expect(await store.settle(refresh.agendaId, 's-1', { kind: 'return', history })).toBe('settled');

    expect((await store.get(refresh.agendaId))?.status).toBe('pending');
    expect((await store.get(refresh.agendaId))?.history).toHaveLength(1);
    expect((await store.get(booked.agendaId))?.status).toBe('pending');
  });

  it('closes an older agenda that a newer one, held by a second call, replaced', async () => {
    const store = new AgendaStore(memoryWorkingDocsRepo(NOW), createSilentLogger());
    const older = await store.park(input({ ownerTaskId: OWNER, title: 'A' }), NOW);
    expect((await store.lock(older.agendaId, 's-1', NOW)).ok).toBe(true);
    const newer = await store.park(input({ ownerTaskId: OWNER, title: 'B' }), NOW);
    expect((await store.lock(newer.agendaId, 's-2', NOW)).ok).toBe(true);

    expect(await store.settle(older.agendaId, 's-1', { kind: 'return', history })).toBe('settled');

    expect(await store.get(older.agendaId)).toBeNull();
    expect((await store.get(newer.agendaId))?.status).toBe('in_call');
  });

  it('leaves one pending agenda when a park lands between settle\'s replacement check and its write', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const old = await store.park(input({ ownerTaskId: OWNER, title: 'Old' }), NOW);
    expect((await store.lock(old.agendaId, 's-1', NOW)).ok).toBe(true);

    // Hold settle right after its replacement scan, then start the park. Unless the two share a
    // queue, the park finishes first (it skips the in_call agenda) and settle then returns the
    // old agenda to pending beside the new one.
    const list = repo.listByPrefix.bind(repo);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let scanned!: () => void;
    const scanDone = new Promise<void>((resolve) => { scanned = resolve; });
    let armed = true;
    (repo as { listByPrefix: typeof repo.listByPrefix }).listByPrefix = async (...args) => {
      const rows = await list(...args);
      if (armed) { armed = false; scanned(); await gate; }
      return rows;
    };

    const settling = store.settle(old.agendaId, 's-1', { kind: 'return', history });
    await scanDone;
    const parking = store.park(input({ ownerTaskId: OWNER, title: 'New' }), NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await Promise.all([settling, parking]);

    expect(await store.listPending(NOW)).toHaveLength(1);
  });

  it('returns it to pending with its history when nothing replaced it, or when the check fails', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const solo = await store.park(input({ ownerTaskId: OWNER }), NOW);
    expect((await store.lock(solo.agendaId, 's-1', NOW)).ok).toBe(true);
    expect(await store.settle(solo.agendaId, 's-1', { kind: 'return', history })).toBe('settled');
    const returned = await store.get(solo.agendaId);
    expect(returned?.status).toBe('pending');
    expect(returned?.history).toHaveLength(1);

    // The replaced-agenda scan cannot list: the agenda goes back to pending as before, not closed.
    expect((await store.lock(solo.agendaId, 's-2', NOW)).ok).toBe(true);
    const list = repo.listByPrefix.bind(repo);
    (repo as { listByPrefix: typeof repo.listByPrefix }).listByPrefix = async () => { throw new Error('db down'); };
    expect(await store.settle(solo.agendaId, 's-2', { kind: 'return' })).toBe('settled');
    (repo as { listByPrefix: typeof repo.listByPrefix }).listByPrefix = list;
    expect((await store.get(solo.agendaId))?.status).toBe('pending');
  });
});

describe('parseAgendaDoc event fields', () => {
  it('ignores a non-UUID owner and an event id without its calendar', async () => {
    const repo = memoryWorkingDocsRepo(NOW);
    const store = new AgendaStore(repo, createSilentLogger());
    const parked = await store.park(input(), NOW);
    const row = (await repo.read(parked.path))!;

    const doc = parseAgendaDoc({ ...row, frontmatter: { ...row.frontmatter, owner_task_id: 'any-task', calendar_event_id: 'evt-1' } });

    expect(doc).not.toBeNull();
    expect(doc!.ownerTaskId).toBeNull();
    expect(doc!.calendarEventId).toBeNull();
    expect(doc!.calendarId).toBeNull();
  });
});
