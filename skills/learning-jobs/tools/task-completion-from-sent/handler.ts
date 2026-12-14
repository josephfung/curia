// task-completion-from-sent — applies confident sent-mail verdicts (done / changed) silently, leaving
// undo records in the learning digest; low-confidence matches queue a confirm item (#1424, #2960).

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { isDeepStrictEqual } from 'node:util';
import { TaskTerminalStateError } from '../../../../src/db/task-repo.js';
import { ConfigStore } from '../../../../src/memory/config-store.js';
import {
  readCompletionCandidatesChecked,
  writeCompletionCandidates,
  readNumberedCompletionDigest,
  writeCompletionDigest,
  writeDigestHighWater,
  maxDigestNumber,
  pruneExpiredCompletionDigest,
  assignDigestNumbers,
  usableCompletionDigestCreatedAt,
  composeUndoNote,
  composeConfirmNote,
  type CompletionCandidateMap,
  type CompletionDigestMap,
  type CompletionDigestItem,
  type TaskSnapshot,
} from '../../../_shared/learning-state.js';
import { grantSafeErrorFields, mayCarryGrantId } from '../../../../src/principal-mailboxes/error-fields.js';
import { resolveStateScopes } from '../../../_shared/mailbox-state.js';
import { composeChangeNote } from '../../../_shared/learning-digest.js';
import type { TaskChange } from '../../../_shared/sent-observe-judge.js';
import { DateTime } from 'luxon';

// The send's day in the principal's timezone, as composeChangeNote renders it: a 9 pm send must
// not read as the next day because sentAt is UTC.
function sentDay(iso: string, timezone: string | undefined): string {
  return DateTime.fromISO(iso, { zone: timezone ?? 'UTC' }).toISODate() ?? iso.slice(0, 10);
}

// Active (non-terminal) task statuses eligible for sent-mail completion. Mirrors the
// active-status set used by the scheduler/backlog queries (src/db/queries/tasks.ts).
// Using an explicit allow-list (rather than excluding only done/cancelled) ensures
// terminal statuses like 'failed' are skipped — a confident match must never resurrect
// a terminated task as done.
const ACTIVE_TASK_STATUSES = new Set(['open', 'in_progress', 'waiting', 'blocked']);

// A closed task refuses every edit, not only a status change (updateTask's rejectStatuses).
const CLOSED_TASK_STATUSES = ['done', 'cancelled', 'failed'] as const;

/** The model's own reason from a judge candidate's `judge:<verdict>: <reason>`; anything else is kept whole. */
function modelReason(reason: string): string | undefined {
  const m = /^judge:[^:]*:\s*(.*)$/s.exec(reason);
  return m ? (m[1] || undefined) : undefined;
}

/**
 * The snapshot for a merged change-undo item: a field the earlier change touched keeps the value from
 * before that change (the earliest); any other field takes the later snapshot's value.
 */
function mergeBefore(earlier: TaskSnapshot, earlierChange: TaskChange, later: TaskSnapshot): TaskSnapshot {
  const out: TaskSnapshot = { ...later };
  if (earlierChange.status !== undefined) out.status = earlier.status;
  if (earlierChange.description !== undefined) out.description = earlier.description;
  if (earlierChange.dueAt !== undefined) out.dueAt = earlier.dueAt;
  if (earlierChange.wakeAt !== undefined) {
    out.wakeAt = earlier.wakeAt;
    if (earlier.wakeAtKnown !== undefined) out.wakeAtKnown = earlier.wakeAtKnown;
    else delete out.wakeAtKnown;
  }
  return out;
}

/** pg returns TIMESTAMPTZ columns as Date although the row types say string: normalize to an ISO string. */
function isoOrNull(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

export class TaskCompletionFromSentHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    // Skill contract: never throw — normalize repo/document failures to a result.
    try {
      return await this.runCompletion(ctx);
    } catch (err) {
      ctx.log.error({ ...grantSafeErrorFields(err) }, 'task-completion-from-sent: unexpected failure');
      return {
        success: false,
        error: `task-completion-from-sent failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async runCompletion(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.taskRepo || !ctx.entityMemory) {
      return {
        success: false,
        error: 'task-completion-from-sent requires taskRepo, entityMemory',
      };
    }

    const taskRepo = ctx.taskRepo;
    const store = new ConfigStore(ctx.entityMemory, ctx.log);

    // Completing or cancelling a parent cascades to its descendants and undo cannot restore them, so a
    // parent is asked about instead. Fail closed: a lookup error counts as having subtasks.
    const hasSubtasks = async (taskId: string): Promise<boolean> => {
      try {
        return (await taskRepo.listTasks({ parentTaskId: taskId, limit: 1 })).length > 0;
      } catch (err) {
        ctx.log.warn(
          { ...grantSafeErrorFields(err), taskId },
          'task-completion-from-sent: subtask lookup failed — treating the task as a parent and asking instead',
        );
        return true;
      }
    };

    // The pending wake time of Curia's inbox follow-ups, read once and only when a change moves a wake
    // (TaskRow has no wake field; the list row's nextWakeAt does). `undefined` when it can't be known
    // (the lookup failed, or was truncated without the task): that is not "no wake", and a change that
    // needs the prior wake is held rather than recorded as none.
    let wakeByTask: Map<string, string | null> | undefined;
    let wakeLookupFailed = false;
    let wakeLookupTruncated = false;
    const pendingWake = async (taskId: string): Promise<string | null | undefined> => {
      if (!wakeByTask) {
        wakeByTask = new Map();
        try {
          // Both owners a change may touch: Curia's inbox follow-ups and the principal's tasks (task-create
          // accepts wake_at for either, and a cancel's undo needs to know it).
          const lists = await Promise.all([
            taskRepo.listAllTasks({ owner: 'curia', tag: 'inbox-follow-up', statuses: [...ACTIVE_TASK_STATUSES] }),
            taskRepo.listAllTasks({ owner: 'ceo', statuses: [...ACTIVE_TASK_STATUSES] }),
          ]);
          for (const { tasks, truncated } of lists) {
            if (truncated) wakeLookupTruncated = true;
            for (const t of tasks) wakeByTask.set(t.id, isoOrNull(t.nextWakeAt));
          }
        } catch (err) {
          wakeLookupFailed = true;
          ctx.log.warn(
            { ...grantSafeErrorFields(err) },
            'task-completion-from-sent: pending-wake lookup failed — wake changes are not applied this run',
          );
        }
      }
      if (wakeByTask.has(taskId)) return wakeByTask.get(taskId)!;
      return wakeLookupFailed || wakeLookupTruncated ? undefined : null;
    };
    // Candidates queue per mailbox (#2475, D8); a task is completed from whichever mailbox matched it.
    // A task queued in two mailboxes is one candidate (the first scope's), and consuming it clears both.
    const scopes = await resolveStateScopes(ctx);
    const perScope = await Promise.all(
      scopes.map(async (scope) => ({ scope, ...(await readCompletionCandidatesChecked(store, ctx.log, scope)) })),
    );
    // A corrupt queue is not an empty one: say so, rather than report a clean run with nothing done.
    const corrupt = perScope.filter((p) => p.corrupt).map((p) => p.scope.id ?? 'global');
    if (corrupt.length > 0) {
      ctx.log.error({ mailboxes: corrupt }, 'task-completion-from-sent: the candidate queue is corrupt — nothing applied');
      return { success: false, error: `The sent-mail candidate queue is corrupt for ${corrupt.join(', ')}; nothing was applied.` };
    }
    const candidateMap: CompletionCandidateMap = {};
    for (const { map } of perScope) {
      for (const [taskId, c] of Object.entries(map)) {
        // Same rule as within one mailbox: a done verdict beats a changed one, and within a kind the
        // newest send wins, whichever scope queued it (so the order the mailboxes are read in never matters).
        const held = candidateMap[taskId];
        // A confirmation-only candidate (draft-gone, low confidence) never displaces an actionable verdict.
        const actionable = (x: typeof c) => x.confidence === 'high' && x.reason.startsWith('judge:');
        const newer = (a: typeof c, b: typeof c) => Date.parse(a.sentAt) > Date.parse(b.sentAt);
        if (
          !held ||
          (actionable(c) && !actionable(held)) ||
          (actionable(c) === actionable(held) &&
            (((c.kind ?? 'done') === 'done' && held.kind === 'changed') ||
              ((c.kind ?? 'done') === (held.kind ?? 'done') && newer(c, held))))
        ) {
          candidateMap[taskId] = c;
        }
      }
    }
    const candidates = Object.entries(candidateMap).map(([taskId, c]) => ({ taskId, ...c }));
    if (candidates.length === 0) {
      return { success: true, data: { auto_completed: 0, auto_changed: 0, queued_confirm: 0, skipped: 0 } };
    }
    // Consume-by-delete: every candidate processed below (auto-completed, confirm-queued, or
    // skipped-ineligible) is removed here. The persistent asked_task_ids guard (written by
    // sent-observe) is what stops a task from being re-surfaced, so removal is always safe —
    // there's no in-band "already asked" marker to preserve any more.
    const remaining: CompletionCandidateMap = { ...candidateMap };
    let autoCompleted = 0;
    let autoChanged = 0;
    let queuedConfirm = 0;
    let skipped = 0;
    const digestAdds: CompletionDigestItem[] = [];
    // Candidates skipped as ineligible, with the task's status (null when it is gone): an undo item an
    // earlier failed apply left for one of them is withdrawn after the digest write.
    const ineligible: Array<{ taskId: string; status: string | null }> = [];
    // The send behind each change-undo item, for a merged item's note.
    const changeSentAt = new Map<string, string>();
    // Tasks whose confirm is a low-confidence prompt (e.g. draft-gone): it yields to a live change-undo.
    const weakConfirms = new Set<string>();
    // Pending auto-completions: populated by the loop below but NOT yet applied — completeTask
    // only runs in the second pass after the digest write (carrying these tasks' undo notes) is
    // confirmed durable. See the big comment above the digest write for why.
    const toAutoComplete: Array<{
      taskId: string;
      candidateTaskId: string;
      sentAt: string;
      reason: string;
    }> = [];
    // Pending changes: same ordering as toAutoComplete — applied only after the digest write lands.
    const toChange: Array<{
      taskId: string;
      candidateTaskId: string;
      update: { description?: string; dueAt?: Date | null; wakeAt?: Date; status?: 'cancelled' };
      progressNote: string;
    }> = [];

    for (const candidate of candidates) {
      const task = await taskRepo.getTask(candidate.taskId);
      // Re-validate eligibility: the candidate may be stale (task reassigned, closed since
      // observation). Principal tasks, and Curia's own inbox follow-ups, may be touched; an
      // allow-list of active statuses keeps a confident match from resurrecting a failed task.
      const eligible =
        !!task &&
        (task.owner === 'ceo' || (task.owner === 'curia' && task.tags.includes('inbox-follow-up'))) &&
        ACTIVE_TASK_STATUSES.has(task.status);
      if (!eligible) {
        skipped += 1;
        delete remaining[candidate.taskId];
        ineligible.push({ taskId: candidate.taskId, status: task?.status ?? null });
        continue;
      }

      const recipient = candidate.recipients[0] ?? 'them';
      const title = task.title || candidate.taskTitle;
      const kind = candidate.kind ?? 'done';
      const why = modelReason(candidate.reason);

      // Only a verdict the judge wrote is applied silently. A candidate queued before the judge existed
      // (a lexical word match, no `judge:` reason) went through the old risk gate, which is gone: ask.
      const confident = candidate.confidence === 'high' && candidate.reason.startsWith('judge:');

      // A done/cancel would cascade to subtasks, and undo cannot restore them. A parent's completion is
      // asked about; a parent's cancellation is left alone (the confirm item can only complete it).
      const cancels = kind === 'changed' && candidate.change?.status === 'cancelled';
      const settles = confident && (kind === 'done' || cancels);
      if (settles && (await hasSubtasks(task.id))) {
        if (cancels) {
          ctx.log.info({ taskId: task.id }, 'task-completion-from-sent: cancellation of a task with subtasks left for the principal');
          skipped += 1;
          delete remaining[candidate.taskId];
          continue;
        }
        digestAdds.push({
          kind: 'confirm',
          taskId: task.id,
          taskTitle: title,
          note: `Your email to ${recipient} looks like it settles *${title}*, but I left it open because it has subtasks. Is it done?`,
        });
        delete remaining[candidate.taskId];
        queuedConfirm += 1;
        continue;
      }

      // Routing: a confident verdict is applied (no risk gate); anything less is asked about.
      if (confident && kind === 'changed' && candidate.change) {
        const change: TaskChange = { ...candidate.change };
        // A pending wake belongs to Curia's own follow-up; moving a principal task's wake is not ours to do.
        if (task.owner !== 'curia') delete change.wakeAt;
        if (Object.keys(change).length === 0) {
          skipped += 1;
          delete remaining[candidate.taskId];
          continue;
        }
        // Cancelling any task needs its wake read too (task-create accepts wake_at whatever the owner):
        // undo reopens the task, and the snapshot is what tells it whether to keep the revived wake or
        // cancel it. Only a wake move the model asked for is limited to Curia's own tasks (above).
        const needsWake = change.wakeAt !== undefined || change.status === 'cancelled';
        const priorWake = needsWake ? await pendingWake(task.id) : null;
        if (priorWake === undefined) {
          // An unknown wake must not be recorded as none (undo would cancel the real one): retry next run.
          ctx.log.warn({ taskId: task.id }, 'task-completion-from-sent: change held, the pending wake is unknown');
          skipped += 1;
          continue;
        }
        // Already applied (a retry after the queue clear failed): consume without a second progress note.
        const priorDue = isoOrNull(task.dueAt);
        const alreadyApplied =
          change.status === undefined &&
          (change.description === undefined || change.description === task.description) &&
          (change.dueAt === undefined ||
            (change.dueAt === null ? priorDue === null : priorDue !== null && Date.parse(priorDue) === Date.parse(change.dueAt))) &&
          (change.wakeAt === undefined || (typeof priorWake === 'string' && Date.parse(priorWake) === Date.parse(change.wakeAt)));
        if (alreadyApplied) {
          skipped += 1;
          delete remaining[candidate.taskId];
          continue;
        }
        const before: TaskSnapshot = {
          status: task.status,
          description: task.description ?? null,
          dueAt: priorDue,
          wakeAt: priorWake,
          wakeAtKnown: needsWake,
        };
        changeSentAt.set(task.id, candidate.sentAt);
        digestAdds.push({
          kind: 'change-undo',
          taskId: task.id,
          taskTitle: title,
          note: composeChangeNote({ taskTitle: title, before, after: change, sentAt: candidate.sentAt, timezone: ctx.timezone }),
          before,
          after: change,
          messageId: candidate.messageId,
        });
        const sentDate = sentDay(candidate.sentAt, ctx.timezone);
        toChange.push({
          taskId: task.id,
          candidateTaskId: candidate.taskId,
          update: {
            ...(change.description !== undefined ? { description: change.description } : {}),
            ...(change.dueAt !== undefined ? { dueAt: change.dueAt === null ? null : new Date(change.dueAt) } : {}),
            ...(change.wakeAt !== undefined ? { wakeAt: new Date(change.wakeAt) } : {}),
            ...(change.status !== undefined ? { status: change.status } : {}),
          },
          // A reply's subject is the outside sender's text and a later judge prompt reads this note.
          progressNote: `Updated from sent mail "${/^\s*(re|fwd?)\s*:/i.test(candidate.subject) ? '(reply)' : candidate.subject}" (${sentDate}): ${why ?? candidate.reason}`,
        });
      } else if (confident && kind === 'done') {
        // Durable-undo-before-complete (Finding 6): record the undo note and the pending
        // completion here, but do NOT call completeTask and do NOT delete the candidate from
        // `remaining` yet. Both happen only in the second pass below, after the digest write
        // carrying this note is confirmed durable — see the comment above that write.
        digestAdds.push({
          kind: 'undo',
          taskId: task.id,
          taskTitle: title,
          note: composeUndoNote({ taskTitle: title, recipient, sentAt: candidate.sentAt }),
          // The send this completion came from, so "undo" can retire a verdict still queued for it.
          messageId: candidate.messageId,
        });
        toAutoComplete.push({
          taskId: task.id,
          candidateTaskId: candidate.taskId,
          sentAt: candidate.sentAt,
          reason: why ?? '',
        });
      } else {
        digestAdds.push({
          kind: 'confirm',
          taskId: task.id,
          taskTitle: title,
          note: composeConfirmNote({ taskTitle: title, recipient, reason: candidate.reason }),
        });
        if (candidate.confidence !== 'high') weakConfirms.add(task.id);
        delete remaining[candidate.taskId];
        queuedConfirm += 1;
      }
    }

    // Durable-undo-before-complete ordering (Finding 6). The loop above populated `digestAdds`
    // (undo/confirm notes) and `toAutoComplete` (pending auto-completions) WITHOUT calling
    // completeTask and WITHOUT deleting auto-complete candidates from `remaining` — that only
    // happens in the second pass below, gated on this digest write actually landing. This closes
    // a gap in the previous ordering (complete → note → digest write): if the digest write
    // soft-rejected AFTER an auto-complete, the task was already 'done' by the next run, got
    // swept up as skipped_ineligible, and its undo note was gone with no recoverable trace. Under
    // this ordering, an auto-completed task can never exist without a recoverable undo
    // affordance already durably on record.
    //
    // One transient wart remains: if completeTask itself throws AFTER this digest write lands,
    // the digest briefly describes a task that isn't completed yet. This self-heals next run —
    // the task is still active, so it's re-evaluated, re-completed, and the note is overwritten
    // identically (composeUndoNote is a pure function of the same candidate fields).
    //
    // Confirm-queued and skip-ineligible items are unaffected by this restructure: they never
    // call completeTask, so they're deleted from `remaining` in the first loop as before — a lost
    // digest write there just means a clean re-classification (or re-skip) next run.
    //
    // digestStored also gates both the second-pass completion loop and the final candidate-
    // consume write: if the digest write soft-rejects (stored:false), we complete NOTHING and
    // consume NOTHING this run — every candidate (including ineligible-skip and confirm-queue
    // removals already computed in `remaining`) retries next run rather than persisting a
    // candidate-queue state that doesn't match what was actually recorded.
    let digestStored = true;
    // The map as written, with every item's number.
    let numberedDigest: CompletionDigestMap = {};
    if (digestAdds.length > 0) {
      // Number the stored items BEFORE pruning (so legacy numbers match what the readers derive),
      // then drop aged siblings as part of the write this run already owns. Do not write
      // solely to prune — that race belongs to a read that should stay a read.
      // The high-water mark keeps a resolved top item's number out of reuse. An empty digest is
      // the one point numbering restarts at 1 (highWater 0). The floor also takes the stored items'
      // numbers BEFORE pruning, so an aged-out top item's number is not handed out again either.
      const { map: storedNumbered, highWater } = await readNumberedCompletionDigest(store, ctx.log);
      const floor = Math.max(highWater, maxDigestNumber(storedNumbered));
      const digestMap: CompletionDigestMap = pruneExpiredCompletionDigest(storedNumbered, Date.now(), ctx.log);
      const nowIso = new Date().toISOString();
      // New items are numbered here, above the floor, in processing order. They share `nowIso`,
      // so leaving this to assignDigestNumbers would order them by task id.
      let nextN = floor + 1;
      for (const item of digestAdds) {
        // Keep a usable original clock when this task is already on the digest (a retry
        // overwrites the note identically). A missing clock, or one that is not a
        // Date.toISOString() instant, starts the 90-day window here.
        // This does not retrofit the pre-#1936 backlog: a task that is already done is
        // skipped above and never reaches this write. dismiss_completion clears those.
        const createdAt = usableCompletionDigestCreatedAt(digestMap[item.taskId]?.createdAt) ?? nowIso;
        // A retried item keeps its number (the principal may already hold it).
        const n = digestMap[item.taskId]?.n ?? nextN++;
        // A retry of the same change (the queue clear failed after it applied) keeps the first run's
        // snapshot: the task now holds the changed values, so a fresh `before` would lose the originals.
        // The same send must be the source: a later send with an equal patch, after the principal moved
        // the task by hand, is a new change and snapshots the task as it stands then.
        const prior = digestMap[item.taskId];
        // A low-confidence confirm (e.g. draft-gone) must not replace a live change-undo item: that
        // would drop the `before` snapshot of a silent change. A confident verdict's confirm (a done
        // on a parent task) is written: the principal must be asked, and it is never raised again.
        if (item.kind === 'confirm' && prior?.kind === 'change-undo' && weakConfirms.has(item.taskId)) continue;
        const bothChanges = item.kind === 'change-undo' && prior?.kind === 'change-undo';
        const sameAfter = bothChanges && isDeepStrictEqual(prior.after, item.after);
        if (sameAfter && prior.messageId !== undefined && prior.messageId === item.messageId) {
          digestMap[item.taskId] = { ...prior, createdAt, n };
        } else if (bothChanges && !sameAfter && prior.before && prior.after && item.before && item.after) {
          // A second, different change on a task whose first is still undoable: one item that undoes
          // both, so undo puts back the state from before the first, not the first change's result.
          const before = mergeBefore(prior.before, prior.after, item.before);
          const after: TaskChange = { ...prior.after, ...item.after };
          const note = composeChangeNote({ taskTitle: item.taskTitle, before, after, sentAt: changeSentAt.get(item.taskId) ?? '', timezone: ctx.timezone });
          digestMap[item.taskId] = { ...item, before, after, note, createdAt, n };
        } else {
          digestMap[item.taskId] = { ...item, createdAt, n };
        }
      }
      numberedDigest = assignDigestNumbers(digestMap, floor);
      // Advance the mark BEFORE the digest write: if the digest write then fails, the mark has only
      // skipped numbers (harmless). A mark that won't store blocks the digest write the same way a
      // digest soft-reject does: publishing numbers above a mark that never landed would let the
      // next run reissue them, so nothing is completed, consumed or announced and all retry.
      const newHighWater = Math.max(floor, maxDigestNumber(numberedDigest));
      if (!(await writeDigestHighWater(store, newHighWater))) {
        digestStored = false;
        ctx.log.error(
          { highWater: newHighWater },
          'task-completion-from-sent: digest high-water mark write soft-rejected — digest not written, so no completions were applied and no candidates consumed; all retry next run',
        );
      } else {
        digestStored = await writeCompletionDigest(store, numberedDigest);
        if (!digestStored) {
          ctx.log.error(
            {},
            'task-completion-from-sent: digest write soft-rejected — digest not durable, so no completions were applied and no candidates consumed; all retry next run',
          );
        }
      }
    }

    // Second pass: only now that every pending auto-complete's undo note is confirmed durable is
    // it safe to actually complete the tasks.
    if (digestStored) {
      for (const pending of toAutoComplete) {
        try {
          await ctx.taskRepo.completeTask(
            pending.taskId,
            // No subject: on a reply it was written by the other party.
            `Auto-completed from sent mail (${sentDay(pending.sentAt, ctx.timezone)})${pending.reason ? `: ${pending.reason}` : ''}`,
            ctx.agentId,
          );
          delete remaining[pending.candidateTaskId];
          autoCompleted += 1;
        } catch (err) {
          // Class and status only for a Nylas error (it can carry a grant id); a database error's
          // message is what the operator needs, as src/index.ts logs the migration failure.
          const errFields = err instanceof Error && !mayCarryGrantId(err)
            ? { ...grantSafeErrorFields(err), errMessage: err.message }
            : grantSafeErrorFields(err);
          ctx.log.error({ ...errFields, taskId: pending.taskId }, 'task-completion-from-sent: auto-complete failed');
          // Leave the candidate queued — completeTask failure is presumed transient (DB
          // hiccup), so it stays in `remaining` and retries next run. The undo note is already
          // durable and will be overwritten identically on retry, so nothing is lost.
          skipped += 1;
        }
      }
    }

    const withdrawChangeUndo = async (taskId: string): Promise<void> => {
      try {
        const { map } = await readNumberedCompletionDigest(store, ctx.log);
        if (map[taskId]?.kind !== 'change-undo') return;
        delete map[taskId];
        if (!(await writeCompletionDigest(store, map))) {
          ctx.log.error({ taskId }, 'task-completion-from-sent: could not withdraw the undo item of a change that never applied — it stays in the digest');
        }
      } catch (err) {
        ctx.log.error({ ...grantSafeErrorFields(err), taskId }, 'task-completion-from-sent: could not withdraw the undo item of a change that never applied — it stays in the digest');
      }
    };

    // An undo item for a task skipped as ineligible describes an apply that never happened when the
    // task's state could not be its result: a completion's item on a task that is not done, a change's
    // item unless the change cancelled it and it is cancelled. (An item our apply did produce stays.)
    if (digestStored && ineligible.length > 0) {
      try {
        const { map } = await readNumberedCompletionDigest(store, ctx.log);
        const stale = ineligible.filter(({ taskId, status }) => {
          const item = map[taskId];
          if (item?.kind === 'undo') return status !== 'done';
          if (item?.kind === 'change-undo') return !(item.after?.status === 'cancelled' && status === 'cancelled');
          return false;
        });
        if (stale.length > 0) {
          for (const { taskId } of stale) delete map[taskId];
          if (!(await writeCompletionDigest(store, map))) {
            ctx.log.error({ items: stale.length }, 'task-completion-from-sent: could not withdraw undo items of applies that never happened — they stay in the digest');
          }
        }
      } catch (err) {
        ctx.log.error({ ...grantSafeErrorFields(err) }, 'task-completion-from-sent: could not withdraw undo items of applies that never happened — they stay in the digest');
      }
    }

    // Changes apply under the same rule: only once their undo records are durable.
    if (digestStored) {
      for (const pending of toChange) {
        try {
          await taskRepo.updateTask(
            pending.taskId,
            { ...pending.update, progressNote: pending.progressNote },
            ctx.agentId,
            { rejectStatuses: CLOSED_TASK_STATUSES },
          );
          delete remaining[pending.candidateTaskId];
          autoChanged += 1;
        } catch (err) {
          if (err instanceof TaskTerminalStateError) {
            // Closed since it was read: nothing to change any more. Consume the candidate and withdraw
            // the undo item written ahead of the apply, which would otherwise describe a change that never happened.
            ctx.log.info({ taskId: pending.taskId, status: err.status }, 'task-completion-from-sent: task closed before the change applied — candidate consumed');
            delete remaining[pending.candidateTaskId];
            skipped += 1;
            await withdrawChangeUndo(pending.taskId);
            continue;
          }
          const errFields = err instanceof Error && !mayCarryGrantId(err)
            ? { ...grantSafeErrorFields(err), errMessage: err.message }
            : grantSafeErrorFields(err);
          ctx.log.error({ ...errFields, taskId: pending.taskId }, 'task-completion-from-sent: auto-change failed');
          // Transient failure: the candidate stays queued and retries next run.
          skipped += 1;
        }
      }
    }

    // Each scope's queue is cleared on its own: one failing write must not stop the others, nor the
    // run's result. Failures are reported after it.
    const cleanupFailed: string[] = [];
    if (digestStored && Object.keys(remaining).length !== Object.keys(candidateMap).length) {
      for (const { scope, map } of perScope) {
        const kept = Object.fromEntries(Object.entries(map).filter(([taskId]) => taskId in remaining));
        if (Object.keys(kept).length === Object.keys(map).length) continue;
        try {
          // A soft rejection resolves false without throwing: the consumed candidates are still
          // queued, so it is a cleanup failure like a thrown one.
          if (!(await writeCompletionCandidates(store, kept, scope))) {
            cleanupFailed.push(scope.id ?? 'global');
            ctx.log.error({ mailboxId: scope.id }, 'task-completion-from-sent: clearing consumed candidates was rejected by the store');
          }
        } catch (err) {
          cleanupFailed.push(scope.id ?? 'global');
          ctx.log.error({ ...grantSafeErrorFields(err), mailboxId: scope.id }, 'task-completion-from-sent: could not clear consumed candidates from a mailbox queue');
        }
      }
    }

    ctx.log.info(
      { autoCompleted, autoChanged, queuedConfirm, skipped },
      'task-completion-from-sent: run complete',
    );

    if (digestAdds.length > 0 && !digestStored) {
      // Logged above; run-sent-pass logs a failed result at error too. Everything retries next run.
      return {
        success: false,
        error: 'The learning digest could not be written, so no task was completed or changed; all candidates retry on the next run.',
      };
    }

    if (cleanupFailed.length > 0) {
      return {
        success: false,
        error: `Completed ${autoCompleted} and changed ${autoChanged} task(s), but could not clear the candidate queue for ${cleanupFailed.join(', ')}; it is cleared on the next run.`,
      };
    }

    return {
      success: true,
      data: {
        auto_completed: autoCompleted,
        auto_changed: autoChanged,
        queued_confirm: queuedConfirm,
        skipped,
      },
    };
  }
}
