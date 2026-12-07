// handoff.ts — the deep dive's hand-offs (#2362): give the drafts to the Review session.
//
// Two hand-offs per run (#2887): `first` (working rules and Priorities, as soon as they are
// written; the run becomes `calibrating`) and `voice` (the writing voice once calibrated; the run
// becomes `delivered`). Each goes through the same steps below.
//
// The review goes on the onboarding task open *at hand-off time* (the run state names no
// onboarding task, so a restarted onboarding is handled), unless its Review topics are all closed.
// Otherwise (a re-run after onboarding, or after its review) it goes on a standalone coordinator
// task tagged `deep-dive`, with the onboarding skill active, so the review works the same way.
// That task's id is recorded the moment it is created, so a resumed run reuses it rather than
// making a second; an earlier run's open review task is cancelled first. Then the Review session's
// topics are opened, the run is `calibrating` (first batch) or `delivered` (voice), and the task
// gets a note naming the drafts.
//
// Each document's news is told once (#2862, #2887). On the onboarding run's own task the batch is
// recorded as ready (draftsReadyAt, draftsReady) and goes where decideDraftsRoute says: a message
// on the principal's conversation channel now (the note plus draftsMessageNote, and a wake), held
// (the note only, no wake: the turn block raises it, and the watcher sends it once the hold runs
// out), or by email (the note plus DRAFTS_EMAIL_NOTE, and a wake). The coordinator tells only what
// is still pending, so a batch that lands while the last one's news is on its way is told once. A
// standalone review task has no conversation: it is woken now to email the news, and onboarding
// state is not touched. If recording the batch as ready fails, the task is woken now to email it,
// as a standalone one is: the news is never dropped. A note or wake that fails then leaves the run
// handed off and tells the operator (`deep_dive_delivery_failed`, once per run): the drafts exist,
// only the hand-off was lost. A failed wake gives back its stamp, so the turn block can offer the
// drafts in the conversation and the watcher retries on a later tick.

import { DateTime } from 'luxon';
import { makeSystemOriginator } from '../../contacts/principal.js';
import { replaceActiveSkillsBlock } from '../../db/active-skills-progress.js';
import type { TaskRow } from '../../db/queries/tasks.js';
import { DEEP_DIVE_TASK_TAG, DEEP_DIVE_VOICE_MINUTES, ONBOARDING_CREATED_BY, REVIEW_SESSION } from '../constants.js';
import { announceChannel, decideDraftsRoute, type DraftsRoute } from '../drafts-announcement.js';
import { raiseOperatorNoticeOnce } from '../notify-operator-once.js';
import type { Logger } from '../../logger.js';
import { findOpenOnboardingTask, OPEN_STATUSES, updateOnboardingState, type OnboardingStateDeps } from '../state.js';
import { isDeepDiveTask, isOpenTask, reviewStillAhead } from '../subtasks.js';
import { noteAndWakeCoordinator } from '../subscribers.js';
import type { HistorySummary } from './history-summary.js';
import type { DraftKind } from './prompts.js';
import { DRAFT_PATHS } from './paths.js';
import type { Advance, RunDeps } from './run.js';
import type { DeepDiveState } from './state.js';

export { DEEP_DIVE_TASK_TAG, REVIEW_SESSION };
const ONBOARDING_SKILL = 'onboarding';
/** Upper bound on earlier review tasks read; normally there is at most one. */
const STALE_REVIEW_LIMIT = 50;

/** A window bound as the principal's local date (the UTC date if the zone is unusable). */
function localDate(iso: string, timezone: string): string {
  return DateTime.fromISO(iso, { zone: timezone }).toISODate() ?? iso.slice(0, 10);
}

/** Which hand-off (#2887): the first documents, or the writing voice after its calibration. */
export type HandoffBatch = 'first' | 'voice';
/** Handed off as soon as they are written; the writing voice waits for its calibration (#2887). */
export const FIRST_BATCH_KINDS: readonly DraftKind[] = ['working-rules', 'priorities'];
const BATCH_KINDS: Readonly<Record<HandoffBatch, readonly DraftKind[]>> = {
  first: FIRST_BATCH_KINDS,
  voice: ['writing-voice'],
};

const TELL_PENDING =
  'Tell only the documents status lists in deepDive.pending (nothing when it is empty), then call onboarding-progress op drafts_announced with those documents.';

/** Added to the hand-off note, or sent alone by the watcher, when the drafts news goes by email. */
export const DRAFTS_EMAIL_NOTE = `Deep-dive drafts ready and the principal has not started the conversation: publish the Docs, then email the principal (onboarding skill, "Deep-dive awareness", The email). ${TELL_PENDING}`;

/**
 * Added to the hand-off note on a standalone review task, or when the batch could not be recorded
 * as ready: onboarding state tracks nothing for it, so the note's own list is what to tell.
 */
export const DRAFTS_NAMED_EMAIL_NOTE = 'Publish the Docs, then email the principal about the drafts this note names (onboarding skill, "Deep-dive awareness", The email), then call onboarding-progress op drafts_announced with those documents.';

/**
 * Added to the hand-off note, or sent alone by the watcher, when the news goes to the principal's
 * conversation channel now (#2887). `channel` is a channel id from onboarding state, never text an
 * outsider wrote.
 */
export function draftsMessageNote(channel: string | null): string {
  const where = channel === null ? 'on their messaging channel' : `on ${channel}, where they last talked with you`;
  return `Deep-dive drafts ready: publish the Docs, then tell the principal now ${where} (onboarding skill, "Deep-dive awareness"); email only if that send fails. ${TELL_PENDING}`;
}

/** The progress note that tells the coordinator a batch of drafts is ready. */
export function handoffNote(summary: HistorySummary, backfilled: number, timezone: string, batch: HandoffBatch = 'first'): string {
  const paths = BATCH_KINDS[batch].map((k) => DRAFT_PATHS[k]).join(', ');
  const coverage =
    `${localDate(summary.window.from, timezone)}–${localDate(summary.window.to, timezone)}` +
    (summary.coverage.truncated ? ', truncated' : '');
  const follows = batch === 'first'
    ? ` The writing voice follows once it is tested, usually about ${DEEP_DIVE_VOICE_MINUTES} minutes later.`
    : '';
  return (
    `Deep-dive drafts ready: ${paths}.${follows} Contacts added: ${backfilled}. Coverage: ${coverage}. ` +
    'Publish each as a Google Doc and announce them (onboarding skill, "Deep-dive awareness").'
  );
}

export async function handoffStage(
  deps: RunDeps,
  state: DeepDiveState,
  summary: HistorySummary,
  now: () => Date,
  advance: Advance,
  batch: HandoffBatch,
): Promise<DeepDiveState> {
  const { logger } = deps;
  const parent = await reviewTask(deps, state, advance);

  const opened = await deps.onboardingService.openSession(parent, REVIEW_SESSION);
  if (!opened.ok) {
    // The operator edits the playbook. The drafts are still worth delivering: the note and the
    // onboarding skill's guidance carry the review without the session's topics.
    logger.warn(
      { taskId: parent.id, sessionIds: opened.sessionIds },
      'deep-dive: the playbook has no Review session; delivering the drafts without its topics',
    );
  }

  // Handed off before anyone is told. The write is guarded, so a superseded run stops here and never
  // announces its drafts (nor records them as ready in onboarding state); and a stamp, note or wake
  // that fails after it cannot fail a run whose drafts are written. That failure is a delivery
  // problem: the operator hears deep_dive_delivery_failed.
  // Accepted gap: a process exit between this write and the note/wake loses the announcement (the
  // run does not repeat a hand-off it recorded, and no notice is sent). The order is kept because
  // it is what stops a superseded run from announcing its drafts. Once draftsReadyAt is written,
  // the watcher covers a held announcement; an exit before it is the gap above.
  const handedOff = await advance((s) => ({ ...s, status: batch === 'first' ? 'calibrating' : 'delivered', reviewTaskId: parent.id }));
  const note = handoffNote(summary, state.backfilled ?? 0, deps.timezone(), batch);
  const readyAt = now();
  // Its own try: a failed stamp must not cost the principal the news. Null then, as for a
  // standalone task: the note and an email wake go out now.
  let ready: { route: DraftsRoute; channel: string | null } | null;
  try {
    ready = await recordDraftsReady(deps, parent.id, readyAt, batch);
  } catch (err) {
    logger.error({ err, taskId: parent.id, batch }, 'deep-dive: could not record the drafts as ready in onboarding state; waking the coordinator to email them now');
    ready = null;
  }
  const route = ready?.route ?? null;
  try {
    if (route === null || route === 'email' || route === 'message') {
      const tail = route === 'message' ? draftsMessageNote(ready?.channel ?? null) : route === 'email' ? DRAFTS_EMAIL_NOTE : DRAFTS_NAMED_EMAIL_NOTE;
      await noteAndWakeCoordinator({ taskRepo: deps.taskRepo, scheduler: deps.scheduler, logger }, parent, `${note} ${tail}`);
    } else {
      // hold: the watcher sends the news once the hold runs out; nobody is woken now, and the note
      // waits for the task's next wake.
      if (route === 'none') {
        // Unreachable: the batch was just recorded as ready and nothing woken for it. Kept loud.
        logger.warn({ taskId: parent.id, batch }, 'deep-dive: drafts recorded as ready, but the route says nothing to announce; noting them without a wake');
      } else {
        logger.info({ taskId: parent.id, route, batch }, 'deep-dive: drafts ready on the onboarding task; holding the news');
      }
      await deps.taskRepo.updateTask(parent.id, { progressNote: note });
    }
  } catch (err) {
    logger.error({ err, taskId: parent.id, batch }, 'deep-dive: drafts written, but the ready note or the coordinator wake failed');
    if (route === 'email' || route === 'message') await releaseDraftsWake(deps, parent.id, readyAt.toISOString());
    // Once per run on the onboarding task (once per task on a standalone one), the same record the
    // tool checks, so the model cannot email it a second time. Never throws.
    const notice = await raiseOperatorNoticeOnce(
      {
        taskRepo: deps.taskRepo,
        logger,
        configStore: deps.configStore,
        stateLock: deps.stateLock,
        ...(deps.notifyOperator ? { notifier: deps.notifyOperator } : {}),
      },
      parent.id,
      'deep_dive_delivery_failed',
    );
    if (!notice.recorded) {
      logger.error({ taskId: parent.id, event: 'deep_dive_delivery_failed' }, 'deep-dive: no operator notice for the lost hand-off (already raised this run, or it could not be recorded)');
    }
  }
  return handedOff;
}

/**
 * Give back a wake whose note or coordinator wake failed (#2862): clear draftsWokenAt, under the
 * state lock, only while it is still the stamp this attempt wrote (`stampedAt`) on this task's run.
 * The turn block can then offer the drafts in the conversation, and the watcher sends the news on
 * a later tick. Returns whether it was released. Never throws: a release that fails is logged, and
 * the drafts news then stays unsent for this run.
 */
export async function releaseDraftsWake(
  deps: OnboardingStateDeps & { logger: Logger },
  taskId: string,
  stampedAt: string,
): Promise<boolean> {
  try {
    const { written } = await updateOnboardingState(deps, (s) =>
      s.taskId === taskId && s.draftsWokenAt === stampedAt ? { ...s, draftsWokenAt: null } : null);
    if (written) deps.logger.info({ taskId }, 'onboarding: released the failed drafts wake; it is retried on a later tick');
    return written;
  } catch (err) {
    deps.logger.error({ err, taskId }, 'onboarding: could not release the failed drafts wake; the drafts news will not be retried this run');
    return false;
  }
}

/**
 * On the onboarding run's own task, record the batch as ready and return where the news goes,
 * with the channel for the message route. A run's first batch starts the record afresh (a forced
 * re-run's news is told again); the voice batch adds to it. When the route wakes the coordinator
 * (message or email), the wake is stamped in the same update, so the watcher never sends a second.
 * Null when the task is no run's (onboarding state is missing, or names another task): a
 * standalone review task, which the caller wakes now, with onboarding state left as it is.
 *
 * The task is matched against the state's taskId under the lock rather than against the open
 * onboarding task: the route is computed from that state, and the watcher acts only on a state
 * naming its task, so a stamp on a state for another task would never be announced.
 */
async function recordDraftsReady(
  deps: RunDeps,
  taskId: string,
  now: Date,
  batch: HandoffBatch,
): Promise<{ route: DraftsRoute; channel: string | null } | null> {
  // Set inside the update: once the wake is stamped, the written state's own route is none.
  let out = null as { route: DraftsRoute; channel: string | null } | null;
  const at = now.toISOString();
  await updateOnboardingState(deps, (s) => {
    if (s.taskId !== taskId) return null;
    const kinds = BATCH_KINDS[batch];
    // A wake still on its way for an earlier batch does not cover this one: its stamp is cleared,
    // and whichever turn reads status first tells everything pending.
    const ready = batch === 'first'
      ? { ...s, draftsReadyAt: at, draftsReady: [...kinds], draftsAnnounced: [], draftsAnnouncedAt: null, draftsWokenAt: null }
      : { ...s, draftsReadyAt: at, draftsReady: [...new Set([...(s.draftsReady ?? []), ...kinds])], draftsWokenAt: null };
    const route = decideDraftsRoute(ready, now);
    out = { route, channel: announceChannel(ready) };
    return route === 'email' || route === 'message' ? { ...ready, draftsWokenAt: at } : ready;
  });
  return out;
}

/**
 * The task the review goes on: the open onboarding task while its Review topics are still to come
 * (none opened yet, or one still open), else this run's standalone review task if it is still open,
 * else a new standalone one (recorded in the run state at once). Before a new one is created, an
 * earlier run's open review task is cancelled: its topics may be half-closed against older drafts.
 */
async function reviewTask(deps: RunDeps, state: DeepDiveState, advance: Advance): Promise<TaskRow> {
  const { taskRepo, logger } = deps;
  const onboarding = await findOpenOnboardingTask(taskRepo);
  if (onboarding) {
    if (await reviewStillAhead(taskRepo, onboarding.id, logger)) return onboarding;
    // openSession never reopens a closed topic, so drafts handed to this task would land on
    // finished topics and the wake would complete onboarding instead of reviewing them.
    logger.info({ taskId: onboarding.id }, 'deep-dive: onboarding\'s Review topics are all closed; using a standalone review task');
  }

  if (state.reviewTaskId !== null) {
    const prior = await taskRepo.getTask(state.reviewTaskId);
    // Only a standalone review task: the first hand-off records the onboarding task here too, and
    // the onboarding task with its Review topics all closed is exactly what this is avoiding.
    if (prior && isOpenTask(prior) && isDeepDiveTask(prior)) {
      logger.info({ taskId: prior.id }, 'deep-dive: reusing the review task this run created');
      await activateOnboardingSkill(deps, prior.id);
      return prior;
    }
  }

  // Re-check before creating: a superseded run must not leave a review task behind, nor cancel one.
  await advance((s) => s);
  await cancelStaleReviewTasks(deps);
  const created = await taskRepo.createTask({
    agentId: 'coordinator',
    title: 'Review your deep-dive drafts',
    tags: [DEEP_DIVE_TASK_TAG],
    createdBy: ONBOARDING_CREATED_BY,
    source: 'scheduler',
    owner: 'curia',
    status: 'open',
    originator: makeSystemOriginator(),
  });
  // Recorded before anything else can fail, so a resume reuses this task.
  await advance((s) => ({ ...s, reviewTaskId: created.id }));
  logger.info({ taskId: created.id }, 'deep-dive: no onboarding open; created a standalone review task');
  await activateOnboardingSkill(deps, created.id);
  return created;
}

/**
 * Cancel every open review task an earlier deep dive created (this run's own was reused above, so
 * any found here is stale). Cancelling also cancels its open topic subtasks (task-repo reconciles
 * a terminal parent's children). A cancel that fails is logged and skipped: the old task staying
 * open is the state before this fix, and it must not cost the principal these drafts.
 */
async function cancelStaleReviewTasks(deps: RunDeps): Promise<void> {
  const { taskRepo, logger } = deps;
  const stale = await taskRepo.listTasks({
    tag: DEEP_DIVE_TASK_TAG,
    statuses: OPEN_STATUSES,
    createdBy: ONBOARDING_CREATED_BY,
    limit: STALE_REVIEW_LIMIT,
  });
  // The model can tag a task deep-dive; the createdBy filter is what makes it the program's.
  for (const task of stale.filter((t) => !t.parentTaskId && t.createdBy === ONBOARDING_CREATED_BY)) {
    try {
      await taskRepo.updateTask(task.id, { status: 'cancelled', progressNote: 'Superseded by a new deep dive.' });
      logger.info({ taskId: task.id }, 'deep-dive: cancelled an earlier run\'s review task');
    } catch (err) {
      logger.error({ err, taskId: task.id }, 'deep-dive: could not cancel an earlier run\'s review task; it stays open');
    }
  }
}

async function activateOnboardingSkill(deps: RunDeps, taskId: string): Promise<void> {
  const written = await deps.taskRepo.setActiveSkillsBlock(taskId, replaceActiveSkillsBlock([ONBOARDING_SKILL]));
  if ('ok' in written && !written.ok) {
    throw new Error(`deep-dive: could not set the active skill on review task ${taskId}: ${written.code}`);
  }
}
