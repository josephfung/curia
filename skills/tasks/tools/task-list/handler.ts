// handler.ts — task-list skill.
//
// Lists tasks with optional filters. Returns up to `limit` (default 25) tasks sorted
// by priority DESC, due_at ASC NULLS LAST. Joins to include the next pending wake-up.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import type { TaskListRow } from '../../../../src/db/task-repo.js';
import { parseTaskRefFilter, type TaskRef } from '../../../../src/db/task-refs.js';
import { isUuid } from '../../../../src/util/uuid.js';
import { noteAge } from '../../../_shared/open-tasks-on-send.js';
import { resolveOptionalId } from '../../optional-ref.js';

const VALID_STATUSES = new Set(['open', 'in_progress', 'blocked', 'waiting', 'done', 'cancelled']);

// Strict ISO-8601 datetime with timezone offset. Rejects loose strings that new Date() would accept.
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const VALID_OWNERS = new Set(['curia', 'ceo', 'external']);
const MAX_LIMIT = 100;

const TASK_ID_ERROR = 'task_id must be a task UUID from task-list or a prior task-create; omit it to list tasks';

/** The filter a task id or tag put in `ref` belongs to, or null when it is neither (#3043). */
function misplacedRef(ref: string): { taskId: string } | { tag: string } | null {
  const value = ref.trim();
  const id = value.replace(/^task:\s*/, '');
  if (isUuid(id)) return { taskId: id };
  const tag = /^tag:\s*(\S.*)$/.exec(value)?.[1];
  return tag ? { tag } : null;
}

export class TaskListHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const input = ctx.input as {
      task_id?: string | null;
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

    const resolvedTaskId = resolveOptionalId('task_id', input.task_id, TASK_ID_ERROR);
    if (!resolvedTaskId.ok) return { success: false, error: resolvedTaskId.error };
    let taskId = resolvedTaskId.id;
    let tag = input.tag;

    // Agents put task ids and tags in `ref`. Use the value as the filter it names, unless
    // that filter is already set: then the parse below refuses it and says where each goes.
    const misplaced = typeof input.ref === 'string' ? misplacedRef(input.ref) : null;
    let ref: TaskRef | undefined;
    if (misplaced && 'taskId' in misplaced && !taskId) {
      taskId = misplaced.taskId;
    } else if (misplaced && 'tag' in misplaced && !tag) {
      tag = misplaced.tag;
    } else if (input.ref !== undefined && input.ref !== '') {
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

    ctx.log.info({ taskId, statuses, owner: input.owner, limit }, 'Listing tasks');

    try {
      const rows = await ctx.taskRepo.listTasks({
        taskId,
        statuses,
        owner: input.owner,
        tag,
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
      ctx.log.error({ err, taskId, statuses, owner: input.owner, limit }, 'Failed to list tasks');
      return { success: false, error: `Failed to list tasks: ${message}` };
    }
  }
}
