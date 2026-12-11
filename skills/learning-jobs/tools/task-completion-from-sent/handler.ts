// task-completion-from-sent — risk-tiered completion from Sent matches (#1424).

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import {
  classifyTaskRisk,
  decideCompletionAction,
  type CompletionAction,
  type TaskRisk,
} from '../../../_shared/task-completion-risk.js';
import { ConfigStore } from '../../../../src/memory/config-store.js';
import {
  readCompletionCandidates,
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
} from '../../../_shared/learning-state.js';
import { grantSafeErrorFields, mayCarryGrantId } from '../../../../src/principal-mailboxes/error-fields.js';
import { resolveStateScopes } from '../../../_shared/mailbox-state.js';
import { buildCompletionDigestNotification } from '../../../_shared/learning-digest.js';
import { notifyLearningProposal } from '../../../_shared/learning-notify.js';

// Active (non-terminal) task statuses eligible for sent-mail completion. Mirrors the
// active-status set used by the scheduler/backlog queries (src/db/queries/tasks.ts).
// Using an explicit allow-list (rather than excluding only done/cancelled) ensures
// terminal statuses like 'failed' are skipped — a confident match must never resurrect
// a terminated task as done.
const ACTIVE_TASK_STATUSES = new Set(['open', 'in_progress', 'waiting', 'blocked']);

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
    if (!ctx.taskRepo || !ctx.sensitivityClassifier || !ctx.entityMemory) {
      return {
        success: false,
        error: 'task-completion-from-sent requires taskRepo, sensitivityClassifier, entityMemory',
      };
    }
    // Narrow closure over the classifier's classify() so classifyTaskRisk stays a pure,
    // testable helper that doesn't need to know about ToolContext (#1419). No structured
    // properties here — the title+tags text is already flattened by classifyTaskRisk, so
    // pass an empty properties bag (classify()'s second, required arg).
    const classify = (text: string) => ctx.sensitivityClassifier!.classify(text, {});

    const store = new ConfigStore(ctx.entityMemory, ctx.log);
    // Candidates queue per mailbox (#2475, D8); a task is completed from whichever mailbox matched it.
    // A task queued in two mailboxes is one candidate (the first scope's), and consuming it clears both.
    const scopes = await resolveStateScopes(ctx);
    const perScope = await Promise.all(
      scopes.map(async (scope) => ({ scope, map: await readCompletionCandidates(store, ctx.log, scope) })),
    );
    const candidateMap: CompletionCandidateMap = {};
    for (const { map } of perScope) {
      for (const [taskId, c] of Object.entries(map)) if (!(taskId in candidateMap)) candidateMap[taskId] = c;
    }
    const candidates = Object.entries(candidateMap).map(([taskId, c]) => ({ taskId, ...c }));
    if (candidates.length === 0) {
      return { success: true, data: { auto_completed: 0, queued_confirm: 0, skipped: 0 } };
    }
    // Consume-by-delete: every candidate processed below (auto-completed, confirm-queued, or
    // skipped-ineligible) is removed here. The persistent asked_task_ids guard (written by
    // sent-observe) is what stops a task from being re-surfaced, so removal is always safe —
    // there's no in-band "already asked" marker to preserve any more.
    const remaining: CompletionCandidateMap = { ...candidateMap };
    let autoCompleted = 0;
    let queuedConfirm = 0;
    let skipped = 0;
    const digestAdds: CompletionDigestItem[] = [];
    // Pending auto-completions: populated by the loop below but NOT yet applied — completeTask
    // only runs in the second pass after the digest write (carrying these tasks' undo notes) is
    // confirmed durable. See the big comment above the digest write for why.
    const toAutoComplete: Array<{
      taskId: string;
      candidateTaskId: string;
      subject: string;
      messageId: string;
    }> = [];

    for (const candidate of candidates) {
      const task = await ctx.taskRepo.getTask(candidate.taskId);
      // Re-validate eligibility: the candidate may be stale (task reassigned, completed,
      // cancelled, or failed since observation). Only active principal-owned tasks may be
      // completed — this enforces the documented owner='ceo', still-active boundary.
      const eligible =
        !!task &&
        task.owner === 'ceo' &&
        ACTIVE_TASK_STATUSES.has(task.status);
      if (!eligible) {
        skipped += 1;
        delete remaining[candidate.taskId];
        continue;
      }

      // Low-confidence matches always go to confirm — auto-complete requires HIGH confidence, so
      // risk classification (the subtask lookup + sensitivity classify) is wasted work for them.
      // Only classify risk for high-confidence candidates (T3.1); low-confidence risk stays
      // undefined ("unassessed") and is shown as such in the confirm digest.
      let action: CompletionAction = 'confirm';
      let risk: TaskRisk | undefined;
      if (candidate.confidence === 'high') {
        // Detect subtasks via parent lookups when available. Fail CLOSED: if the lookup
        // errors we cannot rule out subtasks, so treat the task as high-risk rather than
        // risk auto-completing a parent (which would cancel its descendants).
        let hasSubtasks = false;
        try {
          const children = await ctx.taskRepo.listTasks({
            parentTaskId: task.id,
            limit: 5,
          });
          hasSubtasks = children.length > 0;
        } catch (err) {
          ctx.log.warn(
            { ...grantSafeErrorFields(err), taskId: task.id },
            'task-completion-from-sent: subtask lookup failed — treating as high risk',
          );
          hasSubtasks = true;
        }

        risk = classifyTaskRisk(
          {
            id: task.id,
            title: task.title,
            description: task.description,
            priority: task.priority,
            tags: task.tags,
            progress: task.progress,
            hasSubtasks,
          },
          classify,
        );
        action = decideCompletionAction(risk);
      }
      const recipient = candidate.recipients[0] ?? 'them';

      if (action === 'auto_complete') {
        // Durable-undo-before-complete (Finding 6): record the undo note and the pending
        // completion here, but do NOT call completeTask and do NOT delete the candidate from
        // `remaining` yet. Both happen only in the second pass below, after the digest write
        // carrying this note is confirmed durable — see the comment above that write.
        digestAdds.push({
          kind: 'undo',
          taskId: task.id,
          taskTitle: task.title || candidate.taskTitle,
          note: composeUndoNote({
            taskTitle: task.title || candidate.taskTitle,
            recipient,
            sentAt: candidate.sentAt,
          }),
        });
        toAutoComplete.push({
          taskId: task.id,
          candidateTaskId: candidate.taskId,
          subject: candidate.subject,
          messageId: candidate.messageId,
        });
      } else {
        digestAdds.push({
          kind: 'confirm',
          taskId: task.id,
          taskTitle: task.title || candidate.taskTitle,
          note: composeConfirmNote({
            taskTitle: task.title || candidate.taskTitle,
            recipient,
            reason: candidate.reason,
          }),
        });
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
    // The map as written, with every item's number — the notification must quote these exact numbers.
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
      // so leaving this to assignDigestNumbers would order them by task id and the notification
      // would read "3, 2".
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
        digestMap[item.taskId] = { ...item, createdAt, n };
      }
      numberedDigest = assignDigestNumbers(digestMap, floor);
      // Advance the mark BEFORE the digest write: if the digest write then fails, the mark has only
      // skipped numbers (harmless). A mark that won't store blocks the digest write the same way a
      // digest soft-reject does: publishing numbers above a mark that never landed would let the
      // next run reissue them, so nothing is completed, consumed or announced and all retry.
      const newHighWater = Math.max(floor, maxDigestNumber(numberedDigest));
      if (!(await writeDigestHighWater(store, newHighWater))) {
        digestStored = false;
        ctx.log.warn(
          { highWater: newHighWater },
          'task-completion-from-sent: digest high-water mark write soft-rejected — digest not written, so no completions were applied and no candidates consumed; all retry next run',
        );
      } else {
        digestStored = await writeCompletionDigest(store, numberedDigest);
        if (!digestStored) {
          ctx.log.warn(
            {},
            'task-completion-from-sent: digest write soft-rejected — digest not durable, so no completions were applied and no candidates consumed; all retry next run',
          );
        }
      }
    }

    // Second pass: only now that every pending auto-complete's undo note is confirmed durable is
    // it safe to actually complete the tasks.
    // Track which auto-completes actually landed this run so the notification below only tells the
    // principal to "undo" tasks that were really marked done — a completeTask that threw leaves the task
    // active, and an "undo task <n>" line for it would be a lie (the principal reply path would
    // then find a non-done task and either fail loud or falsely report "already reopened").
    const completedTaskIds = new Set<string>();
    if (digestStored) {
      for (const pending of toAutoComplete) {
        try {
          await ctx.taskRepo.completeTask(
            pending.taskId,
            `Auto-completed from sent mail ${pending.messageId} (${pending.subject})`,
            ctx.agentId,
          );
          delete remaining[pending.candidateTaskId];
          completedTaskIds.add(pending.taskId);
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

    // Each scope's queue is cleared on its own: one failing write must not stop the others, nor the
    // notification below for completions that are already durable. Failures are reported after it.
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

    // Surface this run's newly produced items to the principal the moment they're durably written (#1466).
    // After #1464 removed the scheduled digest, this event-driven notification is the only proactive
    // path that reaches the principal for undo/confirm/dismiss. Include every confirm item (they don't
    // depend on completeTask) but only the undo items whose auto-complete actually succeeded this
    // run — an undo whose completeTask threw is still in `digestAdds`/the durable digest (which
    // self-heals next run), but must NOT be announced as done. Gated on digestStored (the durable
    // digest the reply resolves against) and non-empty. Best-effort — notify never fails the run.
    // Take the items from the numbered map that was written, not from `digestAdds`, so the numbers
    // in the message are the ones persisted.
    const notifyItems = digestAdds
      .filter((i) => i.kind === 'confirm' || completedTaskIds.has(i.taskId))
      .map((i) => numberedDigest[i.taskId] ?? i);
    if (digestStored && notifyItems.length > 0) {
      await notifyLearningProposal(ctx, buildCompletionDigestNotification(notifyItems));
    }

    ctx.log.info(
      { autoCompleted, queuedConfirm, skipped },
      'task-completion-from-sent: run complete',
    );

    if (cleanupFailed.length > 0) {
      return {
        success: false,
        error: `Completed ${autoCompleted} task(s) and notified the principal, but could not clear the candidate queue for ${cleanupFailed.join(', ')}; it is cleared on the next run.`,
      };
    }

    return {
      success: true,
      data: {
        auto_completed: autoCompleted,
        queued_confirm: queuedConfirm,
        skipped,
      },
    };
  }
}
