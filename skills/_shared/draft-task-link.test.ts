import { describe, it, expect, vi } from 'vitest';
import { carryDraftRefs, linkDraftToTask, readDraftTaskId } from './draft-task-link.js';
import type { ToolContext, ToolResult } from '../../src/skills/types.js';

const TASK_ID = '00000000-0000-4000-8000-0000000000aa';

function ctxWith(addRefs?: ReturnType<typeof vi.fn>): ToolContext {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...(addRefs ? { taskRepo: { addRefs } } : {}),
  } as unknown as ToolContext;
}

const saved: ToolResult = { success: true, data: { draft_id: 'd-1', mailbox: 'mb-work', subject: 'Wire' } };

describe('readDraftTaskId (#2920)', () => {
  it.each([undefined, null, ''])('treats %j as no link', (task_id) => {
    expect(readDraftTaskId({ task_id })).toEqual({});
  });

  it('accepts a task UUID', () => {
    expect(readDraftTaskId({ task_id: ` ${TASK_ID} ` })).toEqual({ taskId: TASK_ID });
  });

  it.each(['task-1', 42])('rejects %j before any draft is saved', (task_id) => {
    expect(readDraftTaskId({ task_id })).toEqual({ error: expect.stringContaining('No draft was saved') });
  });

  // #2969: the task a delegation or Bullpen consult serves, carried in task metadata.
  const CARRIED = '00000000-0000-4000-8000-0000000000bb';
  it('uses the carried task when the call names none', () => {
    expect(readDraftTaskId({}, { servesTaskId: CARRIED })).toEqual({ taskId: CARRIED });
  });

  it('lets an explicit task_id win over the carried task', () => {
    expect(readDraftTaskId({ task_id: TASK_ID }, { servesTaskId: CARRIED })).toEqual({ taskId: TASK_ID });
  });

  it('still rejects a malformed task_id when a task is carried', () => {
    expect(readDraftTaskId({ task_id: 'task-1' }, { servesTaskId: CARRIED }))
      .toEqual({ error: expect.stringContaining('No draft was saved') });
  });

  it('ignores the carried task when the runtime flagged it ambiguous, but not an explicit one', () => {
    const meta = { servesTaskId: CARRIED, servesTaskIdAmbiguous: true };
    expect(readDraftTaskId({}, meta)).toEqual({});
    expect(readDraftTaskId({ task_id: TASK_ID }, meta)).toEqual({ taskId: TASK_ID });
  });

  it('ignores a carried value that is not a UUID', () => {
    expect(readDraftTaskId({}, { servesTaskId: 'task-1' })).toEqual({});
  });
});

describe('linkDraftToTask (#2920)', () => {
  it('adds the draft and its thread to the task, with the mailbox', async () => {
    const addRefs = vi.fn().mockResolvedValue(true);
    const result = await linkDraftToTask(ctxWith(addRefs), saved, TASK_ID, { threadId: 't-1' });

    expect(addRefs).toHaveBeenCalledWith(TASK_ID, [
      { kind: 'draft', id: 'd-1', mailbox: 'mb-work' },
      { kind: 'thread', id: 't-1', mailbox: 'mb-work' },
    ]);
    expect(result).toEqual({ success: true, data: { ...(saved as { data: object }).data, task_linked: true } });
  });

  it('adds only the draft when the thread is unknown', async () => {
    const addRefs = vi.fn().mockResolvedValue(true);
    await linkDraftToTask(ctxWith(addRefs), saved, TASK_ID, {});
    expect(addRefs).toHaveBeenCalledWith(TASK_ID, [{ kind: 'draft', id: 'd-1', mailbox: 'mb-work' }]);
  });

  it.each<[string, ToolResult]>([
    ['a failed draft', { success: false, error: 'Nylas down' }],
    ['a result with no draft (compose asking for a mailbox)', { success: true, data: { needs_mailbox: true } }],
  ])('passes %s through untouched', async (_label, result) => {
    const addRefs = vi.fn();
    expect(await linkDraftToTask(ctxWith(addRefs), result, TASK_ID, {})).toBe(result);
    expect(addRefs).not.toHaveBeenCalled();
  });

  it('passes the result through when no task was named', async () => {
    const addRefs = vi.fn();
    expect(await linkDraftToTask(ctxWith(addRefs), saved, undefined, { threadId: 't-1' })).toBe(saved);
    expect(addRefs).not.toHaveBeenCalled();
  });

  // The draft exists either way: a failed link is reported, never a failed tool call, or the
  // agent would retry and save a second draft.
  it.each<[string, ReturnType<typeof vi.fn> | undefined, string]>([
    ['no task has the id', vi.fn().mockResolvedValue(false), 'no task has that id'],
    ['the write throws', vi.fn().mockRejectedValue(new Error('db down')), 'the link could not be saved'],
    ['task storage is not wired', undefined, 'task storage is unavailable'],
  ])('keeps the draft and reports the link when %s', async (_label, addRefs, reason) => {
    const ctx = ctxWith(addRefs);
    const result = await linkDraftToTask(ctx, saved, TASK_ID, { threadId: 't-1' });

    expect(result).toMatchObject({
      success: true,
      data: { draft_id: 'd-1', task_linked: false, task_link_note: expect.stringContaining(reason) },
    });
    expect(vi.mocked(ctx.log.warn).mock.calls.length + vi.mocked(ctx.log.error).mock.calls.length).toBe(1);
  });

  // A write stuck on a task-row lock must not outlive the tool's deadline, or the execution
  // layer reports a timeout instead of the saved draft.
  it.each<[string, () => Promise<boolean>]>([
    ['never settles', () => new Promise<boolean>(() => undefined)],
    ['rejects after the budget', () => new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error('late')), 700))],
  ])('returns the saved draft as not linked when the write %s before the deadline', async (_label, write) => {
    vi.useFakeTimers();
    try {
      const ctx = ctxWith(vi.fn().mockImplementation(write));
      ctx.deadline = Date.now() + 1_500; // 1s reserve leaves 500ms for the link
      const pending = linkDraftToTask(ctx, saved, TASK_ID, {});
      await vi.advanceTimersByTimeAsync(600);

      await expect(pending).resolves.toMatchObject({
        success: true,
        data: { draft_id: 'd-1', task_linked: false, task_link_note: expect.stringContaining('in time') },
      });
      await vi.advanceTimersByTimeAsync(200); // a late rejection is logged, not unhandled
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the link when the write finishes inside the budget', async () => {
    const ctx = ctxWith(vi.fn().mockResolvedValue(true));
    ctx.deadline = Date.now() + 5_000;
    expect(await linkDraftToTask(ctx, saved, TASK_ID, {})).toMatchObject({ data: { task_linked: true } });
  });
});

describe('carryDraftRefs (#2920)', () => {
  it('points each active task on the old draft at the moved one', async () => {
    const taskRepo = {
      listTasks: vi.fn().mockResolvedValue([{ id: 't-1' }, { id: 't-2' }]),
      addRefs: vi.fn().mockResolvedValue(true),
      removeRefs: vi.fn().mockResolvedValue(true),
    };
    const ctx = { ...ctxWith(), taskRepo } as unknown as ToolContext;
    const moved = [{ kind: 'draft' as const, id: 'd-new', mailbox: 'mb-2' }];

    await carryDraftRefs(ctx, 'd-old', moved);

    expect(taskRepo.listTasks).toHaveBeenCalledWith(expect.objectContaining({ ref: { kind: 'draft', id: 'd-old' } }));
    for (const id of ['t-1', 't-2']) {
      expect(taskRepo.addRefs).toHaveBeenCalledWith(id, moved);
      expect(taskRepo.removeRefs).toHaveBeenCalledWith(id, [{ kind: 'draft', id: 'd-old' }]);
    }
  });

  it('keeps the old ref when the original draft still exists (keepOld)', async () => {
    const taskRepo = {
      listTasks: vi.fn().mockResolvedValue([{ id: 't-1' }, { id: 't-2' }]),
      addRefs: vi.fn().mockResolvedValue(true),
      removeRefs: vi.fn().mockResolvedValue(true),
    };
    const ctx = { ...ctxWith(), taskRepo } as unknown as ToolContext;
    const moved = [{ kind: 'draft' as const, id: 'd-new', mailbox: 'mb-2' }];

    await carryDraftRefs(ctx, 'd-old', moved, { keepOld: true });

    expect(taskRepo.addRefs).toHaveBeenCalledTimes(2);
    expect(taskRepo.removeRefs).not.toHaveBeenCalled();
  });

  it('returns within the tool deadline when a task row is locked', async () => {
    const taskRepo = {
      listTasks: vi.fn().mockResolvedValue([{ id: 't-1' }]),
      addRefs: vi.fn(() => new Promise<boolean>(() => undefined)),
      removeRefs: vi.fn().mockResolvedValue(true),
    };
    const ctx = { ...ctxWith(), taskRepo, deadline: Date.now() + 1_100 } as unknown as ToolContext;

    await expect(carryDraftRefs(ctx, 'd-old', [])).resolves.toBeUndefined();

    expect(ctx.log.warn).toHaveBeenCalledWith(expect.objectContaining({ oldDraftId: 'd-old' }), expect.stringContaining('timed out'));
  });

  it('logs and returns when the lookup fails, since the move already happened', async () => {
    const ctx = { ...ctxWith(), taskRepo: { listTasks: vi.fn().mockRejectedValue(new Error('db down')) } } as unknown as ToolContext;
    await expect(carryDraftRefs(ctx, 'd-old', [])).resolves.toBeUndefined();
    expect(ctx.log.warn).toHaveBeenCalledOnce();
  });
});
