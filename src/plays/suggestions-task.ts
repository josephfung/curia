// suggestions-task.ts — the one long-lived task behind periodic play suggestions (#2875).
//
// A coordinator task with a wake time, not a cron job. Each wake loads the play-suggestions
// skill (seeded on progress.activeSkills, which every wake re-loads), decides whether to suggest
// a play, and parks the task again with the next wake_at. A wake time set during the run survives
// a restart, and a message sent during a task wake gets the principal's reply bound back to the
// task (#1299), which is how the next run learns the outcome. "Stop suggesting" cancels it.
//
// A wake that ends with no next wake_at (a low autonomy score skips the park, for one) leaves the
// task `waiting` with nothing to wake it, so boot re-arms such a task a week out.
//
// Seeded at boot, once per instance. An open or cancelled task with the tag counts as seeded, so
// "stop suggesting" (a cancel) stays stopped. A done or failed one does not: the task is never
// meant to finish, so ending it by mistake must not stop suggestions for good.

import type { TaskRepo } from '../db/task-repo.js';
import type { Logger } from '../logger.js';
import { makeSystemOriginator } from '../contacts/principal.js';

export const PLAY_SUGGESTIONS_TAG = 'play-suggestions';

const SEEDED_STATUSES = ['open', 'in_progress', 'waiting', 'blocked', 'cancelled'];

const FIRST_WAKE_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

const INTENT =
  'Now and then, suggest one play from the playbook that would take real work off the principal\'s plate, ' +
  'following the play-suggestions skill. This task never finishes: after each run, park it with status ' +
  'waiting and wake_at set to the next run the skill works out. Cancel it only when the principal asks you ' +
  'to stop suggesting plays.';

/** Create the suggestions task unless one exists. Returns the new task's id, or null when already seeded. */
export async function ensurePlaySuggestionsTask(
  taskRepo: Pick<TaskRepo, 'listTasks' | 'createTask' | 'updateTask'>,
  logger: Logger,
  now: Date = new Date(),
): Promise<string | null> {
  const existing = await taskRepo.listTasks({ tag: PLAY_SUGGESTIONS_TAG, statuses: SEEDED_STATUSES, limit: 1 });
  if (existing.length > 0) {
    const task = existing[0]!;
    // Re-arm only a waiting task with no wake row at all; a running or pending wake will park it itself.
    if (task.status === 'waiting' && task.wakeState === null && task.nextWakeAt === null) {
      await taskRepo.updateTask(task.id, { wakeAt: new Date(now.getTime() + FIRST_WAKE_DELAY_MS) });
      logger.warn({ taskId: task.id }, 'play-suggestions: the suggestions task had no next wake; re-armed it');
    }
    return null;
  }
  const ended = await taskRepo.listTasks({ tag: PLAY_SUGGESTIONS_TAG, statuses: ['done', 'failed'], limit: 1 });
  if (ended.length > 0) {
    logger.warn({ endedTaskId: ended[0]!.id, status: ended[0]!.status }, 'play-suggestions: the suggestions task ended without a cancel; seeding a new one');
  }

  const task = await taskRepo.createTask({
    agentId: 'coordinator',
    title: 'Suggest a play now and then',
    description: INTENT,
    intentAnchor: INTENT,
    tags: [PLAY_SUGGESTIONS_TAG],
    status: 'waiting',
    // The skill holds off until onboarding is done and its picks have run a week, so the first
    // wake only needs to be soon enough to start checking.
    wakeAt: new Date(now.getTime() + FIRST_WAKE_DELAY_MS),
    createdBy: 'system',
    originator: makeSystemOriginator(),
    activeSkills: [PLAY_SUGGESTIONS_TAG],
  });
  logger.info({ taskId: task.id }, 'play-suggestions: seeded the suggestions task');
  return task.id;
}
