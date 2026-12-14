import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { TaskCompleteHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { TaskRepo } from '../../../../src/db/task-repo.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';

const silentLog = pino({ level: 'silent' });
const VALID_UUID = '00000000-0000-0000-0000-000000000002';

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

function makeTaskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: VALID_UUID,
    agentId: 'coordinator',
    intentAnchor: 'Call accountant',
    title: 'Call accountant',
    description: null,
    status: 'done',
    progress: { notes: [{ at: '2026-06-03T15:00:00.000Z', note: 'Called — filed extension' }] },
    errorBudget: {},
    conversationId: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-03T15:00:00.000Z',
    owner: 'curia',
    waitingOnContactId: null,
    waitingOnText: null,
    parentTaskId: null,
    blockedByTaskId: null,
    priority: 50,
    dueAt: null,
    source: 'coordinator',
    sourceAgentId: 'coordinator',
    createdBy: 'coordinator',
    tags: [],
    originator: null,
    ...overrides,
  };
}

function makeTaskRepo(overrides: Partial<TaskRepo> = {}): TaskRepo {
  const openTask = makeTaskRow({ status: 'open' });
  return {
    createTask: vi.fn(),
    getTask: vi.fn().mockResolvedValue(openTask),
    listTasks: vi.fn(),
    updateTask: vi.fn(),
    completeTask: vi.fn().mockResolvedValue({ ...makeTaskRow(), cancelledChildren: [] }),
    cancelWakeUpJobs: vi.fn(),
    ...overrides,
  } as unknown as TaskRepo;
}

describe('TaskCompleteHandler', () => {
  // ── Input validation ──────────────────────────────────────────────────────

  it('returns error when task_id is missing', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: {}, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/task_id/);
  });

  it('returns error when task_id is not a valid UUID', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { task_id: 'not-a-uuid' }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/UUID/);
  });

  it('returns error when taskRepo is not injected', async () => {
    const ctx = makeCtx({ input: { task_id: VALID_UUID } });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/taskRepo/);
  });

  // ── Status transition guards ──────────────────────────────────────────────

  it('says a done task was already completed by another turn, and leaves it as it is (#2858)', async () => {
    const taskRepo = makeTaskRepo({
      getTask: vi.fn().mockResolvedValue(makeTaskRow({ status: 'done' })),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID, completion_note: 'Drafted it' }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { already_completed: boolean; note: string } }).data;
    expect(data.already_completed).toBe(true);
    expect(data.note).toMatch(/already completed by another turn/);
    expect(taskRepo.completeTask).not.toHaveBeenCalled();
  });

  it('reports already completed when another turn commits between the read and the write (#2858)', async () => {
    const taskRepo = makeTaskRepo({
      getTask: vi.fn()
        .mockResolvedValueOnce(makeTaskRow({ status: 'in_progress' }))
        .mockResolvedValueOnce(makeTaskRow({ status: 'done' })),
      completeTask: vi.fn().mockRejectedValue(new Error("Cannot complete task — it is already in terminal state 'done'.")),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect((result as { success: true; data: { already_completed: boolean } }).data.already_completed).toBe(true);
  });

  it('does not credit its own completion to another turn when a later step throws (#2858)', async () => {
    const taskRepo = makeTaskRepo({
      // A re-read would now show done, because this call's commit made it so.
      getTask: vi.fn().mockResolvedValue(makeTaskRow({ status: 'done' })).mockResolvedValueOnce(makeTaskRow({ status: 'open' })),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });
    // The write succeeds; building the result then throws.
    Object.defineProperty(ctx, 'timezone', { get() { throw new Error('format failed'); } });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/format failed/);
  });

  it('propagates error when trying to complete a cancelled task', async () => {
    const taskRepo = makeTaskRepo({
      getTask: vi.fn().mockResolvedValue(makeTaskRow({ status: 'cancelled' })),
      completeTask: vi.fn().mockRejectedValue(
        new Error("Cannot complete task — it is already in terminal state 'cancelled'."),
      ),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/terminal state/);
  });

  // ── Happy path ────────────────────────────────────────────────────────────

  it('completes a task and returns status=done', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { status: string; task_id: string } }).data;
    expect(data.status).toBe('done');
    expect(data.task_id).toBe(VALID_UUID);
  });

  it('names every subtask the completion cancelled (#2953)', async () => {
    const cancelledChildren = [
      { id: '00000000-0000-0000-0000-000000000011', title: 'Book follow-up with Acme' },
      { id: '00000000-0000-0000-0000-000000000012', title: 'Call David' },
    ];
    const taskRepo = makeTaskRepo({
      completeTask: vi.fn().mockResolvedValue({ ...makeTaskRow(), cancelledChildren }),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { cancelled_subtasks: unknown } }).data;
    expect(data.cancelled_subtasks).toEqual(cancelledChildren);
  });

  it('passes completion_note to TaskRepo.completeTask', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({
      input: { task_id: VALID_UUID, completion_note: 'Filed extension with accountant' },
      taskRepo,
    });

    await new TaskCompleteHandler().execute(ctx);

    const calls = (taskRepo.completeTask as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![1]).toBe('Filed extension with accountant');
  });

  it('returns task-not-found error when TaskRepo returns null', async () => {
    const taskRepo = makeTaskRepo({ getTask: vi.fn().mockResolvedValue(null) });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/not found/);
    expect(taskRepo.completeTask).not.toHaveBeenCalled();
  });

  it('rejects completing a past-due-at-creation milestone subtask within five minutes (#1299)', async () => {
    const now = Date.now();
    const taskRepo = makeTaskRepo({
      getTask: vi.fn().mockResolvedValue(makeTaskRow({
        status: 'open',
        parentTaskId: '00000000-0000-0000-0000-000000000099',
        createdAt: new Date(now - 60_000).toISOString(),
        dueAt: new Date(now - 86_400_000).toISOString(),
      })),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { success: false; error: string }).error).toMatch(/milestone subtask/);
    expect(taskRepo.completeTask).not.toHaveBeenCalled();
  });

  it('allows completing a top-level past-due-at-creation task within five minutes', async () => {
    const now = Date.now();
    const taskRepo = makeTaskRepo({
      getTask: vi.fn().mockResolvedValue(makeTaskRow({
        status: 'open',
        parentTaskId: null,
        createdAt: new Date(now - 60_000).toISOString(),
        dueAt: new Date(now - 86_400_000).toISOString(),
      })),
    });
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(taskRepo.completeTask).toHaveBeenCalled();
  });

  it('returns displayTimezone in the result', async () => {
    const taskRepo = makeTaskRepo();
    const ctx = makeCtx({ input: { task_id: VALID_UUID }, taskRepo });

    const result = await new TaskCompleteHandler().execute(ctx);

    expect(result.success).toBe(true);
    const data = (result as { success: true; data: { displayTimezone: string } }).data;
    expect(typeof data.displayTimezone).toBe('string');
  });
});
