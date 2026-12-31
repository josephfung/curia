import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { TaskListHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { TaskRepo, TaskListRow } from '../../../../src/db/task-repo.js';

const silentLog = pino({ level: 'silent' });

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    input: {},
    secret: () => 'unused',
    log: silentLog,
    agentId: 'coordinator',
    timezone: 'America/Toronto',
    ...overrides,
  } as unknown as ToolContext;
}

function makeListRow(overrides: Partial<TaskListRow> = {}): TaskListRow {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    agentId: 'coordinator',
    intentAnchor: 'Write Q3 report',
    title: 'Write Q3 report',
    description: null,
    status: 'open',
    progress: { notes: [{ at: '2026-06-01T10:00:00.000Z', note: 'Started outline' }] },
    errorBudget: {},
    conversationId: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    owner: 'curia',
    waitingOnContactId: null,
    waitingOnText: null,
    parentTaskId: null,
    blockedByTaskId: null,
    priority: 60,
    dueAt: null,
    source: 'coordinator',
    sourceAgentId: 'coordinator',
    createdBy: 'coordinator',
    tags: ['board-prep'],
    originator: null,
    nextWakeAt: null,
    wakeState: null,
    refs: [],
    ...overrides,
  };
}

function makeTaskRepo(overrides: Partial<TaskRepo> = {}): TaskRepo {
  return {
    createTask: vi.fn(),
    getTask: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
    updateTask: vi.fn(),
    completeTask: vi.fn(),
    cancelWakeUpJobs: vi.fn(),
    ...overrides,
  } as unknown as TaskRepo;
}

describe('TaskListHandler', () => {
  // ── Input validation ──────────────────────────────────────────────────────

  it('returns error for invalid status value', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { status: 'pending' }, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/status/);
  });

  it('returns error for invalid owner', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { owner: 'robot' }, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/owner/);
  });

  it('returns error when taskRepo is not injected', async () => {
    const ctx = makeCtx({ input: {} });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/taskRepo/);
  });

  // ── Happy path ────────────────────────────────────────────────────────────

  it('returns empty tasks list when no tasks match', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { tasks: unknown[]; count: number } }).data;
    expect(data.tasks).toHaveLength(0);
    expect(data.count).toBe(0);
  });

  it('returns tasks with required fields', async () => {
    const taskRepo = makeTaskRepo({
      listTasks: vi.fn().mockResolvedValue([makeListRow()]),
    });
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { tasks: Array<{ task_id: string; title: string; last_progress_note: string | null }> } }).data;
    expect(data.tasks).toHaveLength(1);
    expect(data.tasks[0]!.task_id).toBe('00000000-0000-0000-0000-000000000001');
    expect(data.tasks[0]!.title).toBe('Write Q3 report');
    // Last progress note from progress.notes
    expect(data.tasks[0]!.last_progress_note).toBe('Started outline');
  });

  // #2920: a stale note was read out as current. The note carries its age, and the task its
  // email links, so the agent can check them before repeating it.
  it('returns the last note\'s age and the task\'s refs', async () => {
    const at = new Date(Date.now() - 3 * 24 * 3_600_000 - 60_000).toISOString();
    const taskRepo = makeTaskRepo({
      listTasks: vi.fn().mockResolvedValue([
        makeListRow({
          progress: { notes: [{ at, note: 'Two drafts saved, neither sent.' }] },
          refs: [{ kind: 'draft', id: 'd-1', mailbox: 'work' }, { kind: 'thread', id: 't-1' }],
        }),
        makeListRow({ id: '00000000-0000-0000-0000-000000000002', progress: { notes: [] } }),
      ]),
    });
    const result = await new TaskListHandler().execute(makeCtx({ input: {}, taskRepo }));

    const tasks = (result as { success: true; data: { tasks: Array<Record<string, unknown>> } }).data.tasks;
    expect(tasks[0]).toMatchObject({ last_progress_note_age: '3 days ago', refs: ['draft:d-1', 'thread:t-1'] });
    // No note, no age; no refs, no refs field.
    expect(tasks[1]).not.toHaveProperty('last_progress_note_age');
    expect(tasks[1]).not.toHaveProperty('refs');
  });

  it('passes a kind:id ref filter to TaskRepo.listTasks', async () => {
    const taskRepo = makeTaskRepo();
    await new TaskListHandler().execute(makeCtx({ input: { ref: 'message: m-42' }, taskRepo }));
    const calls = (taskRepo.listTasks as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0].ref).toEqual({ kind: 'message', id: 'm-42' });
  });

  it.each(['m-42', 'label:x', 'thread:', 'thread:a b'])('rejects a malformed ref %j', async (ref) => {
    const taskRepo = makeTaskRepo();
    const result = await new TaskListHandler().execute(makeCtx({ input: { ref }, taskRepo }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('kind:id') });
    expect(taskRepo.listTasks).not.toHaveBeenCalled();
  });

  // #3043: agents hold a task id or a tag and reach for `ref`.
  const TASK_ID = '00000000-0000-0000-0000-000000000001';

  it.each([
    [{ task_id: TASK_ID }, { taskId: TASK_ID }],
    [{ ref: TASK_ID }, { taskId: TASK_ID }],
    [{ ref: `task:${TASK_ID}` }, { taskId: TASK_ID }],
    [{ ref: 'tag:board-prep' }, { tag: 'board-prep' }],
  ])('%j filters by %j, with no ref filter', async (input, expected) => {
    const taskRepo = makeTaskRepo({ listTasks: vi.fn().mockResolvedValue([makeListRow()]) });
    const result = await new TaskListHandler().execute(makeCtx({ input, taskRepo }));
    expect(result).toMatchObject({ success: true, data: { count: 1, tasks: [{ task_id: TASK_ID }] } });
    const filters = (taskRepo.listTasks as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(filters).toMatchObject(expected);
    expect(filters.ref).toBeUndefined();
  });

  it.each([
    [{ task_id: 'dedup' }, /task_id must be a task UUID/],
    [{ ref: 'task:dedup' }, /task id goes in task_id/],
    [{ ref: 'tag:dedup', tag: 'board-prep' }, /a tag in tag/],
    [{ ref: `task:${TASK_ID}`, task_id: '00000000-0000-0000-0000-000000000002' }, /task id goes in task_id/],
  ])('refuses %j and names the right input', async (input, message) => {
    const taskRepo = makeTaskRepo();
    const result = await new TaskListHandler().execute(makeCtx({ input, taskRepo }));
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(message) });
    expect(taskRepo.listTasks).not.toHaveBeenCalled();
  });

  it('passes comma-separated statuses as array to TaskRepo.listTasks', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { status: 'open,in_progress' }, taskRepo });

    await new TaskListHandler().execute(ctx);

    const calls = (taskRepo.listTasks as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0].statuses).toEqual(['open', 'in_progress']);
  });

  it('caps limit at 100', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { limit: 500 }, taskRepo });

    await new TaskListHandler().execute(ctx);

    const calls = (taskRepo.listTasks as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0].limit).toBe(100);
  });

  it('defaults limit to 25', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: {}, taskRepo });

    await new TaskListHandler().execute(ctx);

    const calls = (taskRepo.listTasks as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0].limit).toBe(25);
  });

  it('includes next_wake_at when scheduled', async () => {
    const taskRepo = makeTaskRepo({
      listTasks: vi.fn().mockResolvedValue([
        makeListRow({ nextWakeAt: '2026-06-10T09:00:00.000Z' }),
      ]),
    });
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    const data = (result as { success: true; data: { tasks: Array<{ next_wake_at: string | null }> } }).data;
    expect(data.tasks[0]!.next_wake_at).not.toBeNull();
  });

  it('reports wake_state so a task the scheduler still owns is not read as stalled', async () => {
    const taskRepo = makeTaskRepo({
      listTasks: vi.fn().mockResolvedValue([
        makeListRow({ wakeState: 'retrying' }),
        makeListRow({ id: '00000000-0000-0000-0000-000000000002' }),
      ]),
    });
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    const data = (result as { success: true; data: { tasks: Array<{ wake_state: string | null }> } }).data;
    expect(data.tasks[0]!.wake_state).toBe('retrying');
    expect(data.tasks[1]!.wake_state).toBeNull();
  });

  it('returns displayTimezone in the result', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskListHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { displayTimezone: string } }).data;
    expect(typeof data.displayTimezone).toBe('string');
  });
});
