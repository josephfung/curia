// handler.ts — task-complete skill.
//
// Sets a task to 'done' and cancels pending wake-up jobs atomically.
// Kept as a separate skill from task-update so the coordinator prompt can reason about
// completion cleanly and the audit log distinguishes completion from generic updates.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import { isUuid } from '../../../../src/util/uuid.js';

function alreadyCompleted(ctx: ToolContext, task: { id: string; title: string; status: string }): ToolResult {
  ctx.log.warn(
    { taskId: task.id, agentId: ctx.agentId },
    'task-complete: task was already completed by another turn',
  );
  return {
    success: true,
    data: {
      task_id: task.id,
      title: task.title,
      status: task.status,
      already_completed: true,
      note: 'This task was already completed by another turn. Its work may already be done: '
        + 'check before repeating any of it, and do not tell the principal about it twice.',
    },
  };
}

export class TaskCompleteHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const input = ctx.input as {
      task_id?: string;
      completion_note?: string;
    };

    if (!input.task_id || typeof input.task_id !== 'string') {
      return { success: false, error: 'Missing required input: task_id (string)' };
    }
    if (!isUuid(input.task_id)) {
      return { success: false, error: 'task_id must be a valid UUID' };
    }
    if (input.completion_note !== undefined) {
      if (typeof input.completion_note !== 'string') {
        return { success: false, error: 'completion_note must be a string' };
      }
      if (input.completion_note.length > 2000) {
        return { success: false, error: 'completion_note must be 2000 characters or fewer' };
      }
    }

    if (!ctx.taskRepo) {
      return {
        success: false,
        error: 'task-complete: taskRepo not available — check ExecutionLayer configuration.',
      };
    }

    ctx.log.info({ taskId: input.task_id }, 'Completing task');

    try {
      const existing = await ctx.taskRepo.getTask(input.task_id);
      if (!existing) {
        return { success: false, error: `Task not found: ${input.task_id}` };
      }

      // Another turn completed it first (#2858). Say so, and leave its completion note in place.
      if (existing.status === 'done') return alreadyCompleted(ctx, existing);

      // Reject skipping past-due milestone subtasks immediately after creation (#1299).
      if (existing.parentTaskId && existing.dueAt) {
        const dueMs = new Date(existing.dueAt).getTime();
        const createdMs = new Date(existing.createdAt).getTime();
        if (dueMs < createdMs && Date.now() - createdMs < 5 * 60 * 1000) {
          return {
            success: false,
            error: 'Cannot complete a milestone subtask whose due date was already past at creation without doing its work first. Advance the task or escalate instead of marking it done.',
          };
        }
      }

      let completed;
      try {
        completed = await ctx.taskRepo.completeTask(
          input.task_id,
          input.completion_note,
          ctx.agentId,
        );
      } catch (writeErr) {
        // Lost the race: another turn committed between our read and the guarded write, so the
        // repository rejected a task that is now done. Re-read and report it the same way.
        // Only a throw from the write itself can mean that (completeTask rejects with a plain
        // Error); anything thrown after our own commit must not be credited to another turn.
        // A cancelled task keeps its error.
        let now;
        try {
          now = await ctx.taskRepo.getTask(input.task_id);
        } catch (rereadErr) {
          ctx.log.warn({ err: rereadErr, taskId: input.task_id }, 'task-complete: re-read after failure failed');
        }
        if (now?.status === 'done') return alreadyCompleted(ctx, now);
        throw writeErr;
      }

      if (!completed) {
        return { success: false, error: `Task not found: ${input.task_id}` };
      }

      const tz = ctx.timezone;
      return {
        success: true,
        data: {
          task_id: completed.id,
          title: completed.title,
          status: completed.status,
          completed_at: toLocalIso(Math.floor(new Date(completed.updatedAt).getTime() / 1000), tz) ?? completed.updatedAt,
          displayTimezone: tz ? formatDisplayTimezone(tz, new Date()) : 'UTC',
          // Completing a task cancels its open subtasks (#1239). Name them so the agent
          // sees the side effect now rather than finding the tasks gone later (#2953).
          cancelled_subtasks: completed.cancelledChildren,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, taskId: input.task_id }, 'Failed to complete task');
      return { success: false, error: `Failed to complete task: ${message}` };
    }
  }
}
