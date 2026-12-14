// draft-task-link.ts — link a saved draft to the task it serves (#2920).
//
// The ceo-inbox draft tools take an optional `task_id`. After the draft is saved, its draft
// id and thread id are added to that task's refs, from the tool's own result rather than
// from anything the model typed, so a later send, a deleted draft or a reply on the thread
// can find the task. A failed link never fails the draft: the draft exists and a retry would
// make a second one. The result says whether the link landed.

import type { ToolContext, ToolResult } from '../../src/skills/types.js';
import { ACTIVE_TASK_STATUSES, readOptionalTaskId, SERVES_TASK_ID_AMBIGUOUS_KEY, servedTaskId, type TaskRef } from '../../src/db/task-refs.js';

/** Time kept back from the tool's deadline so the saved draft's result can still be returned. */
const LINK_DEADLINE_RESERVE_MS = 1_000;

/** What the draft tool learned about the draft's thread while it ran. */
export interface DraftLinkHint {
  threadId?: string;
}

/**
 * The task id to link, read before the draft is made so a malformed one changes nothing.
 * An explicit `task_id` wins; without one, the task the turn's delegation or Bullpen consult
 * serves (#2969). Neither → no link.
 */
export function readDraftTaskId(
  input: unknown,
  taskMetadata?: Record<string, unknown>,
): { taskId?: string } | { error: string } {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>).task_id : undefined;
  const parsed = readOptionalTaskId(raw);
  if ('invalid' in parsed) {
    return { error: 'task_id must be the UUID of the task this draft serves. No draft was saved.' };
  }
  const carried = taskMetadata?.[SERVES_TASK_ID_AMBIGUOUS_KEY] === true ? undefined : servedTaskId(taskMetadata);
  const taskId = parsed.taskId ?? carried;
  return taskId ? { taskId } : {};
}

/**
 * Add the draft and its thread to the task's refs and report it on the result as
 * `task_linked`. Results without a draft id (a failure, or compose asking which mailbox)
 * pass through unchanged.
 */
export async function linkDraftToTask(
  ctx: ToolContext,
  result: ToolResult,
  taskId: string | undefined,
  hint: DraftLinkHint,
): Promise<ToolResult> {
  if (!taskId || !result.success) return result;
  const data = result.data as Record<string, unknown> | undefined;
  const draftId = typeof data?.draft_id === 'string' ? data.draft_id : undefined;
  if (!data || !draftId) return result;

  const mailbox = typeof data.mailbox === 'string' ? data.mailbox : undefined;
  const refs: TaskRef[] = [{ kind: 'draft', id: draftId, ...(mailbox ? { mailbox } : {}) }];
  if (hint.threadId) refs.push({ kind: 'thread', id: hint.threadId, ...(mailbox ? { mailbox } : {}) });

  let linked = false;
  let reason: string | undefined;
  if (!ctx.taskRepo) {
    reason = 'task storage is unavailable';
    ctx.log.error({ taskId, draftId }, 'draft-task-link: taskRepo not available — draft saved but not linked to its task');
  } else {
    // The link gets what is left of the tool's deadline minus a reserve, so a write stuck on a
    // task-row lock cannot turn a saved draft into a timeout failure. A late write may still
    // land; the result then says not linked, and a retry of the link is harmless (refs dedupe).
    const budgetMs = ctx.deadline !== undefined
      ? Math.max(0, ctx.deadline - LINK_DEADLINE_RESERVE_MS - Date.now())
      : undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const write = ctx.taskRepo.addRefs(taskId, refs);
      const outcome = budgetMs === undefined
        ? await write
        : await Promise.race([
            write,
            new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), budgetMs); }),
          ]);
      if (outcome === 'timeout') {
        // Keep a late rejection from surfacing as unhandled.
        write.catch((err: unknown) => {
          ctx.log.error({ err, taskId, draftId }, 'draft-task-link: the timed-out link write failed later');
        });
        reason = 'the link did not finish in time';
        ctx.log.error({ taskId, draftId, budgetMs }, 'draft-task-link: adding the draft to the task timed out — draft saved but not linked');
      } else {
        linked = outcome;
        if (!linked) {
          reason = 'no task has that id';
          ctx.log.warn({ taskId, draftId }, 'draft-task-link: no task has the given id — draft saved but not linked');
        }
      }
    } catch (err) {
      reason = 'the link could not be saved';
      ctx.log.error({ err, taskId, draftId }, 'draft-task-link: adding the draft to the task failed — draft saved but not linked');
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ...result,
    data: {
      ...data,
      task_linked: linked,
      ...(reason ? { task_link_note: `The draft was saved, but not linked to task ${taskId}: ${reason}.` } : {}),
    },
  };
}

/**
 * A draft moved to another mailbox gets a new id (#2920). Point every active task that
 * referenced the old draft at the new one, so the old id's disappearance is not read as the
 * draft being deleted. Best-effort and logged: the move already happened, and a task left on
 * the old id only gets one "done or dropped?" question.
 */
export async function carryDraftRefs(
  ctx: ToolContext,
  oldDraftId: string,
  replacement: readonly TaskRef[],
  // The original draft still exists (its deletion was refused): the task keeps its ref to it, so a
  // send of the original still matches by ref instead of falling to the capped meaning check.
  options: { keepOld?: boolean } = {},
): Promise<void> {
  const repo = ctx.taskRepo;
  if (!repo) return;
  const old: TaskRef = { kind: 'draft', id: oldDraftId };
  const carry = async (): Promise<void> => {
    const tasks = await repo.listTasks({ statuses: [...ACTIVE_TASK_STATUSES], ref: old, limit: 25 });
    for (const task of tasks) {
      await repo.addRefs(task.id, replacement);
      if (!options.keepOld) await repo.removeRefs(task.id, [old]);
    }
  };
  // Bounded like linkDraftToTask: what is left of the tool's deadline minus a reserve, so a
  // locked task row cannot turn a finished move into a timeout. A late handoff may still land.
  const budgetMs = ctx.deadline !== undefined
    ? Math.max(0, ctx.deadline - LINK_DEADLINE_RESERVE_MS - Date.now())
    : undefined;
  let timer: NodeJS.Timeout | undefined;
  const work = carry();
  try {
    const outcome = budgetMs === undefined
      ? await work
      : await Promise.race([
          work,
          new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), budgetMs); }),
        ]);
    if (outcome === 'timeout') {
      work.catch((err: unknown) => {
        ctx.log.warn({ err, oldDraftId }, 'draft-task-link: the timed-out task-ref handoff failed later');
      });
      ctx.log.warn({ oldDraftId, budgetMs }, 'draft-task-link: moving task refs to the moved draft timed out — its task may ask whether the old draft was dropped');
    }
  } catch (err) {
    ctx.log.warn({ err, oldDraftId }, 'draft-task-link: could not move task refs to the moved draft — its task may ask whether the old draft was dropped');
  } finally {
    clearTimeout(timer);
  }
}
