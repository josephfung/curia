// handler.ts — task-list skill.
//
// Lists tasks with optional filters. Returns up to `limit` (default 25) tasks sorted
// by priority DESC, due_at ASC NULLS LAST. Joins to include the next pending wake-up.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import type { TaskListRow } from '../../../../src/db/task-repo.js';
import { parseTaskRefFilter, type TaskRef } from '../../../../src/db/task-refs.js';

const VALID_STATUSES = new Set(['open', 'in_progress', 'blocked', 'waiting', 'done', 'cancelled']);

// Strict ISO-8601 datetime with timezone offset. Rejects loose strings that new Date() would accept.
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const VALID_OWNERS = new Set(['curia', 'ceo', 'external']);
const MAX_LIMIT = 100;

/**
 * How long ago a progress note was written (#2920). A note states the task's position when
 * it was written, not now, so the agent must see its age before repeating it as current.
 */
export function noteAge(at: string | undefined, now: number = Date.now()): string | null {
  const ms = at ? now - new Date(at).getTime() : NaN;
  if (!Number.isFinite(ms)) return null;
  const hours = Math.floor(Math.max(0, ms) / 3_600_000);
  if (hours < 1) return 'under an hour ago';
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

export class TaskListHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const input = ctx.input as {
      status?: string;
      owner?: string;
      tag?: string;
      parent_task_id?: string;
      due_before?: string;
      ref?: string;
      limit?: number;
    };

    // Parse comma-separated status filter.
    let statuses: string[] | undefined;
    if (input.status) {
      if (typeof input.status !== 'string') {
        return { success: false, error: 'status must be a comma-separated string' };
      }
      statuses = input.status.split(',').map(s => s.trim()).filter(Boolean);
      for (const s of statuses) {
        if (!VALID_STATUSES.has(s)) {
          return {
            success: false,
            error: `Invalid status '${s}'. Valid values: ${[...VALID_STATUSES].join(', ')}`,
          };
        }
      }
    }

    if (input.owner && !VALID_OWNERS.has(input.owner)) {
      return { success: false, error: `owner must be one of: curia, ceo, external` };
    }

    let dueBefore: Date | undefined;
    if (input.due_before) {
      if (!ISO_DATETIME_RE.test(input.due_before)) {
        return { success: false, error: 'due_before must be a valid ISO 8601 date string' };
      }
      dueBefore = new Date(input.due_before);
      if (isNaN(dueBefore.getTime())) {
        return { success: false, error: 'due_before must be a valid ISO 8601 date string' };
      }
    }

    let ref: TaskRef | undefined;
    if (input.ref !== undefined && input.ref !== '') {
      const parsed = typeof input.ref === 'string' ? parseTaskRefFilter(input.ref) : { error: 'ref must be a string' };
      if ('error' in parsed) return { success: false, error: parsed.error };
      ref = parsed;
    }

    const limit = input.limit !== undefined
      ? Math.min(Math.max(1, Math.floor(input.limit)), MAX_LIMIT)
      : 25;

    if (!ctx.taskRepo) {
      return {
        success: false,
        error: 'task-list: taskRepo not available — check ExecutionLayer configuration.',
      };
    }

    ctx.log.info({ statuses, owner: input.owner, limit }, 'Listing tasks');

    try {
      const rows = await ctx.taskRepo.listTasks({
        statuses,
        owner: input.owner,
        tag: input.tag,
        ref,
        parentTaskId: input.parent_task_id,
        dueBefore,
        limit,
      });

      const tz = ctx.timezone;
      const displayTimezone = tz ? formatDisplayTimezone(tz, new Date()) : 'UTC';

      const tasks = rows.map((row: TaskListRow) => {
        const last = Array.isArray(row.progress.notes) && row.progress.notes.length > 0
          ? (row.progress.notes[row.progress.notes.length - 1] as { note?: string; at?: string } | null)
          : null;
        const lastNote = last?.note ?? null;

        const ageMs = Date.now() - new Date(row.createdAt).getTime();
        const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));
        const age = ageDays === 0 ? 'today'
          : ageDays === 1 ? '1 day'
          : `${ageDays} days`;

        return {
          task_id: row.id,
          title: row.title,
          status: row.status,
          owner: row.owner,
          priority: row.priority,
          due_at: row.dueAt ? toLocalIso(Math.floor(new Date(row.dueAt).getTime() / 1000), tz) : null,
          tags: row.tags,
          age,
          last_progress_note: lastNote,
          ...(lastNote !== null && { last_progress_note_age: noteAge(last?.at) }),
          ...(row.refs.length > 0 && { refs: row.refs.map((r) => `${r.kind}:${r.id}`) }),
          next_wake_at: row.nextWakeAt
            ? toLocalIso(Math.floor(new Date(row.nextWakeAt).getTime() / 1000), tz)
            : null,
          wake_state: row.wakeState,
          source_agent_id: row.sourceAgentId,
          blocked_by_task_id: row.blockedByTaskId,
          parent_task_id: row.parentTaskId,
        };
      });

      return {
        success: true,
        data: {
          tasks,
          count: tasks.length,
          displayTimezone,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, statuses, owner: input.owner, limit }, 'Failed to list tasks');
      return { success: false, error: `Failed to list tasks: ${message}` };
    }
  }
}
