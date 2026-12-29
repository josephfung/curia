// tests/integration/task-refs.test.ts
//
// #2920: tasks carry structured links to the drafts, threads and messages they wait on
// (tasks.refs, migration 138), so a send, a deleted draft or a reply on the thread can find
// the task. Covers the SQL: refs stored on create, merged by addRefs (de-duplicated, newest
// kept past the cap, concurrent adds both landing), dropped by removeRefs, and the listTasks
// ref filter.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { EventBus } from '../../src/bus/bus.js';
import { TaskRepo } from '../../src/db/task-repo.js';
import { MAX_TASK_REFS, type TaskRef } from '../../src/db/task-refs.js';
import { createSilentLogger } from '../../src/logger.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('task refs (#2920)', () => {
  let pool: pg.Pool;
  let repo: TaskRepo;
  let onTestDb = false;
  const taskIds: string[] = [];
  // Ids unique to this run, so rows other suites leave behind never match.
  const run = randomUUID().slice(0, 8);

  async function create(refs?: TaskRef[], title = 'Pay the contractor'): Promise<string> {
    const task = await repo.createTask({ agentId: 'coordinator', title, owner: 'ceo', ...(refs ? { refs } : {}) });
    taskIds.push(task.id);
    return task.id;
  }

  async function storedRefs(taskId: string): Promise<unknown> {
    const { rows } = await pool.query<{ refs: unknown }>('SELECT refs FROM tasks WHERE id = $1', [taskId]);
    return rows[0]!.refs;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    onTestDb = true;
    const logger = createSilentLogger();
    repo = new TaskRepo(pool, new EventBus(logger), logger, 'UTC');
  });

  afterAll(async () => {
    if (!onTestDb) {
      await pool?.end();
      return;
    }
    try {
      await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [taskIds]);
    } finally {
      await pool.end();
    }
  });

  it('stores valid refs on create and drops malformed ones', async () => {
    const id = await create([
      { kind: 'thread', id: `t-${run}`, mailbox: 'work' },
      { kind: 'thread', id: `t-${run}` },
      { kind: 'bogus', id: 'x' } as unknown as TaskRef,
      { kind: 'draft', id: '' },
    ]);
    expect(await storedRefs(id)).toEqual([{ kind: 'thread', id: `t-${run}`, mailbox: 'work' }]);
  });

  it('defaults to no refs', async () => {
    expect(await storedRefs(await create())).toEqual([]);
  });

  it('addRefs keeps existing refs, adds new ones and skips duplicates', async () => {
    const id = await create([{ kind: 'draft', id: `d1-${run}` }]);
    expect(await repo.addRefs(id, [{ kind: 'draft', id: `d1-${run}`, mailbox: 'work' }, { kind: 'thread', id: `t2-${run}` }])).toBe(true);
    expect(await storedRefs(id)).toEqual([{ kind: 'draft', id: `d1-${run}` }, { kind: 'thread', id: `t2-${run}` }]);
  });

  it('addRefs keeps the newest refs past the cap', async () => {
    const first = Array.from({ length: MAX_TASK_REFS }, (_, i): TaskRef => ({ kind: 'draft', id: `cap${i}-${run}` }));
    const id = await create(first);
    await repo.addRefs(id, [{ kind: 'thread', id: `newest-${run}` }]);
    const refs = (await storedRefs(id)) as TaskRef[];
    expect(refs).toHaveLength(MAX_TASK_REFS);
    expect(refs[0]).toEqual({ kind: 'draft', id: `cap1-${run}` });
    expect(refs.at(-1)).toEqual({ kind: 'thread', id: `newest-${run}` });
  });

  it('addRefs keeps a ref passed in again at the cap, as the newest', async () => {
    const thread: TaskRef = { kind: 'thread', id: `thr-${run}`, mailbox: 'work' };
    const rest = Array.from({ length: MAX_TASK_REFS - 1 }, (_, i): TaskRef => ({ kind: 'message', id: `m${i}-${run}` }));
    const id = await create([thread, ...rest]);
    await repo.addRefs(id, [{ kind: 'thread', id: `thr-${run}` }, { kind: 'message', id: `mnew-${run}` }]);
    const refs = (await storedRefs(id)) as TaskRef[];
    expect(refs).toHaveLength(MAX_TASK_REFS);
    expect(refs).toContainEqual(thread);
    expect(refs).not.toContainEqual({ kind: 'message', id: `m0-${run}` });
    expect(refs.at(-1)).toEqual({ kind: 'message', id: `mnew-${run}` });
  });

  it('concurrent addRefs calls both land', async () => {
    const id = await create();
    await Promise.all([
      repo.addRefs(id, [{ kind: 'draft', id: `ca-${run}` }]),
      repo.addRefs(id, [{ kind: 'thread', id: `cb-${run}` }]),
    ]);
    expect(((await storedRefs(id)) as TaskRef[]).map((r) => r.id).sort()).toEqual([`ca-${run}`, `cb-${run}`]);
  });

  it('removeRefs drops matching kind+id refs, whatever their mailbox, and keeps the rest in order', async () => {
    const id = await create([
      { kind: 'thread', id: `rt-${run}` },
      { kind: 'draft', id: `rd-${run}`, mailbox: 'work' },
      { kind: 'message', id: `rd-${run}` },
    ]);
    expect(await repo.removeRefs(id, [{ kind: 'draft', id: `rd-${run}` }])).toBe(true);
    expect(await storedRefs(id)).toEqual([{ kind: 'thread', id: `rt-${run}` }, { kind: 'message', id: `rd-${run}` }]);
    await repo.removeRefs(id, [{ kind: 'thread', id: `rt-${run}` }, { kind: 'message', id: `rd-${run}` }]);
    expect(await storedRefs(id)).toEqual([]);
    expect(await repo.removeRefs(randomUUID(), [{ kind: 'draft', id: 'd' }])).toBe(false);
  });

  it('addRefs reports a missing task', async () => {
    expect(await repo.addRefs(randomUUID(), [{ kind: 'draft', id: 'd' }])).toBe(false);
  });

  it('listTasks filters by ref regardless of the mailbox label, and returns refs', async () => {
    const thread = `lt-${run}`;
    const match = await create([{ kind: 'thread', id: thread, mailbox: 'work' }, { kind: 'message', id: `m-${run}` }]);
    await create([{ kind: 'thread', id: `other-${run}` }]);
    await create([{ kind: 'message', id: thread }]); // same id, different kind

    const rows = await repo.listTasks({ ref: { kind: 'thread', id: thread } });
    expect(rows.map((r) => r.id)).toEqual([match]);
    expect(rows[0]!.refs).toEqual([{ kind: 'thread', id: thread, mailbox: 'work' }, { kind: 'message', id: `m-${run}` }]);
  });

  it('listTasks filters by taskId (#3043)', async () => {
    const wanted = await create();
    await create();
    expect((await repo.listTasks({ taskId: wanted })).map((r) => r.id)).toEqual([wanted]);
    expect(await repo.listTasks({ taskId: wanted, statuses: ['done'] })).toEqual([]);
  });
});
