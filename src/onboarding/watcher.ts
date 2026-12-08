// watcher.ts — the onboarding watcher: a re-wake when no greeting was recorded, capped greeting
// follow-ups, one idle nudge, and the expired-invitation notice (#2360); it also resumes a stalled
// deep dive (#2362), and sends held deep-dive drafts news once its hold runs out (#2862). A tick
// with no open onboarding task is two cheap reads.

import { TaskTerminalStateError, type TaskRepo } from '../db/task-repo.js';
import type { TaskRow } from '../db/queries/tasks.js';
import type { Logger } from '../logger.js';
import type { ConfigStore } from '../memory/config-store.js';
import type { SchedulerService } from '../scheduler/scheduler-service.js';
import {
  FIRST_CONVERSATION_SESSION,
  ONBOARDING_CREATED_BY,
  GREETING_FOLLOWUPS,
  WATCHER_INTERVAL_MINUTES,
} from './constants.js';
import { DRAFTS_EMAIL_NOTE, draftsMessageNote, releaseDraftsWake } from './deep-dive/handoff.js';
import { announceChannel, decideDraftsRoute } from './drafts-announcement.js';
import { decideNext, type WatcherFacts, type WatcherInvitation } from './followup-policy.js';
import { notifyOperatorOnce } from './notify-operator-once.js';
import type { OperatorNotifier } from './notify-operator.js';
import type { DeepDiveService } from './deep-dive/service.js';
import {
  findOpenOnboardingTask,
  type OnboardingState,
  type OnboardingStateLock,
  readOnboardingState,
  updateOnboardingState,
} from './state.js';
import { isOpenTask, listChildren, topicSubtasks } from './subtasks.js';
import { noteAndWakeCoordinator } from './subscribers.js';

export interface OnboardingWatcherOptions {
  taskRepo: TaskRepo;
  scheduler: Pick<SchedulerService, 'enqueueTaskWake' | 'runTaskWakeEarly'>;
  configStore: Pick<ConfigStore, 'get' | 'set'>;
  /** The process's shared onboarding state lock (createOnboardingStateLock). */
  stateLock: OnboardingStateLock;
  logger: Logger;
  /** How an operator notice is emailed (#2710). Absent: the note is recorded, nobody is emailed. */
  notifyOperator?: OperatorNotifier;
  /** The current phone-app invitation; null when none exists. */
  readInvitation: () => Promise<{ id: string; expiresAt: Date; redeemed: boolean; redeemedAt: Date | null } | null>;
  /**
   * Whether the onboarding task's next session is booked (see {@link isNextSessionBooked}).
   * Absent → never booked.
   */
  nextSessionBooked?: (taskId: string, now: Date) => Promise<boolean>;
  intervalMinutes?: number;
  /** The deep dive (#2362): each tick resumes a stalled run, with or without an onboarding task. */
  deepDive?: Pick<DeepDiveService, 'resumeIfStalled'>;
}

/** Wake note when no greeting was recorded a gap after it was due. */
export const GREETING_NOT_RECORDED_NOTE =
  "The greeting hasn't been recorded as sent: send it now if it wasn't, then record it with onboarding-progress op greeting_sent";

/**
 * Wake note for a greeting follow-up. It re-parks the voice agenda too (#2918), so an agenda is
 * ready, with its expiry pushed out, whenever the principal answers by calling in.
 */
function followUpNote(n: number): string {
  return `Send follow-up ${n} of ${GREETING_FOLLOWUPS}. Before sending it, park the voice agenda again ` +
    '(meeting-agenda-park with owner_task_id, as the onboarding skill says for the greeting), so a call loads it, ' +
    'unless a pending agenda already has a scheduled_for or calendar_event_id: that is a booked session, so leave it';
}

export class OnboardingWatcher {
  private handle: NodeJS.Timeout | null = null;
  private tickInFlight = false;

  constructor(private readonly o: OnboardingWatcherOptions) {}

  start(): void {
    if (this.handle) return;
    const ms = (this.o.intervalMinutes ?? WATCHER_INTERVAL_MINUTES) * 60_000;
    this.handle = setInterval(() => {
      if (this.tickInFlight) return;
      this.tickInFlight = true;
      this.tick(new Date()).finally(() => {
        this.tickInFlight = false;
      });
    }, ms);
  }

  stop(): void {
    if (this.handle) {
      clearInterval(this.handle);
      this.handle = null;
    }
  }

  /** One sweep. Errors are logged, never thrown. */
  async tick(now: Date): Promise<void> {
    // Before the no-open-task return: a deep dive re-run after onboarding still needs resuming.
    if (this.o.deepDive) {
      try {
        await this.o.deepDive.resumeIfStalled(now);
      } catch (err) {
        this.o.logger.error({ err }, 'onboarding: deep-dive stall check failed');
      }
    }
    try {
      const task = await findOpenOnboardingTask(this.o.taskRepo);
      if (!task) return;
      const children = await listChildren(this.o.taskRepo, task.id);
      await this.keepWaitingOnPrincipal([task, ...children.filter((c) => c.createdBy === ONBOARDING_CREATED_BY)]);
      const state = await readOnboardingState(this.o.configStore, this.o.logger);
      if (state === null || state.taskId !== task.id) return;
      await this.sendHeldDrafts(task, state, now);

      let invitation: WatcherInvitation | null = null;
      if (state.route === 'app') {
        const inv = await this.o.readInvitation();
        if (inv !== null && isRunInvitation(state, inv)) invitation = inv;
      }
      const openTopicsRemain = this.openFirstConversationTopics(children);
      // Only the idle nudge reads it, and only with open topics.
      const nextSessionBooked = openTopicsRemain && this.o.nextSessionBooked
        ? await this.o.nextSessionBooked(task.id, now)
        : false;
      const facts: WatcherFacts = { openTopicsRemain, nextSessionBooked };
      const action = decideNext(state, now, invitation, facts);
      if (action === 'wait') return;

      const deps = this.noticeDeps();
      // Re-decided on the latest state inside each update, so it must still be this run's state.
      const stillApplies = (s: OnboardingState) => s.taskId === task.id && decideNext(s, now, invitation, facts) === action;
      switch (action) {
        case 'greeting_nudge':
          if (!(await this.updateState(stillApplies, (s) => ({ ...s, greetingNudgedAt: now.toISOString() })))) break;
          await noteAndWakeCoordinator(this.o, task, GREETING_NOT_RECORDED_NOTE);
          break;
        case 'send_followup': {
          const n = state.followUpsSent + 1;
          // State first: a failed write must not leave a sent follow-up uncounted (the cap would slip).
          if (!(await this.updateState(stillApplies, (s) => ({ ...s, followUpsSent: s.followUpsSent + 1, lastFollowUpAt: now.toISOString() })))) break;
          await noteAndWakeCoordinator(this.o, task, followUpNote(n));
          break;
        }
        case 'idle_nudge':
          if (!(await this.updateState(stillApplies, (s) => ({ ...s, idleNudgeSentAt: now.toISOString() })))) break;
          await noteAndWakeCoordinator(this.o, task, 'Principal went quiet mid-conversation: one gentle nudge');
          break;
        case 'notify_greeting_unanswered':
          // Either no reply after every follow-up, or no greeting recorded even after the re-wake.
          await notifyOperatorOnce(
            deps,
            task.id,
            'greeting_unanswered',
            state.greetingSentAt === null
              ? { greetingNotRecorded: true, details: { reason: 'greeting_not_recorded' } }
              : undefined,
            stillApplies,
          );
          break;
        case 'notify_invitation_expired':
          await notifyOperatorOnce(deps, task.id, 'invitation_expired', undefined, stillApplies);
          break;
      }
    } catch (err) {
      this.o.logger.error({ err }, 'onboarding: watcher tick failed');
    }
  }

  private noticeDeps() {
    return {
      taskRepo: this.o.taskRepo,
      logger: this.o.logger,
      configStore: this.o.configStore,
      stateLock: this.o.stateLock,
      // Present when an outbound gateway exists: the notice is recorded either way.
      notifier: this.o.notifyOperator,
    };
  }

  /**
   * The drafts news the hand-off held (#2862: a voice call, or a conversation not started yet), or
   * whose wake failed and was given back, goes out once decideDraftsRoute says so: a message on the
   * principal's channel (#2887), or an email when the conversation never started. Independent of
   * the follow-up policy, and its own failure does not stop the tick. The wake is recorded first,
   * re-decided under the state lock, so it is sent at most once. A note or wake that fails after
   * that gives the stamp back (the turn block can offer the drafts, and a later tick retries); the
   * operator hears deep_dive_delivery_failed once per run.
   */
  private async sendHeldDrafts(task: TaskRow, state: OnboardingState, now: Date): Promise<void> {
    try {
      const route = decideDraftsRoute(state, now);
      if (route !== 'email' && route !== 'message') return;
      const stampedAt = now.toISOString();
      let channel = null as string | null;
      const stamped = await this.updateState(
        (s) => s.taskId === task.id && decideDraftsRoute(s, now) === route,
        (s) => {
          channel = announceChannel(s);
          return { ...s, draftsWokenAt: stampedAt };
        },
      );
      if (!stamped) return;
      try {
        await noteAndWakeCoordinator(this.o, task, route === 'message' ? draftsMessageNote(channel) : DRAFTS_EMAIL_NOTE);
      } catch (err) {
        this.o.logger.error({ err, taskId: task.id, route }, 'onboarding: drafts wake recorded, but the note or the coordinator wake failed');
        await releaseDraftsWake(this.o, task.id, stampedAt);
        const noticed = await notifyOperatorOnce(this.noticeDeps(), task.id, 'deep_dive_delivery_failed');
        if (!noticed) {
          this.o.logger.error(
            { taskId: task.id, event: 'deep_dive_delivery_failed' },
            'onboarding: no operator notice for the failed drafts wake (already raised this run, or it could not be recorded)',
          );
        }
      }
    } catch (err) {
      this.o.logger.error({ err, taskId: task.id }, 'onboarding: held drafts news check failed');
    }
  }

  /**
   * The onboarding task and its topics wait on the principal (created so), which keeps the backlog
   * heartbeat off them. The principal answering a message bound to one (a task-wake reply) resumes
   * it as in_progress, the general rule for a task whose contact answered; here the conversation
   * goes on, so it waits again. Applies to every onboarding-created task that names a contact to
   * wait on and is open or in progress. One that ended meanwhile is skipped quietly; any other
   * failure is logged and the sweep goes on.
   */
  private async keepWaitingOnPrincipal(tasks: readonly TaskRow[]): Promise<void> {
    for (const task of tasks) {
      if (!task.waitingOnContactId || (task.status !== 'open' && task.status !== 'in_progress')) continue;
      try {
        await this.o.taskRepo.updateTask(task.id, { status: 'waiting' }, undefined, { rejectStatuses: ['failed'] });
      } catch (err) {
        if (err instanceof TaskTerminalStateError) {
          this.o.logger.debug({ taskId: task.id, status: err.status }, 'onboarding: task ended before it could wait again — skipped');
          continue;
        }
        this.o.logger.error({ err, taskId: task.id }, 'onboarding: could not set an onboarding task back to waiting on the principal');
      }
    }
  }

  private openFirstConversationTopics(children: readonly TaskRow[]): boolean {
    return topicSubtasks(children, this.o.logger).some((t) => t.sessionId === FIRST_CONVERSATION_SESSION && isOpenTask(t.task));
  }

  /**
   * One atomic state update (updateOnboardingState): the latest state is read under the state
   * lock and re-decided there, so a reply or another write that landed since the tick's first
   * read cancels the action, and no concurrent change is overwritten. Returns whether the change
   * was written.
   */
  private async updateState(
    stillApplies: (s: OnboardingState) => boolean,
    change: (s: OnboardingState) => OnboardingState,
  ): Promise<boolean> {
    const { written } = await updateOnboardingState(this.o, (latest) => (stillApplies(latest) ? change(latest) : null));
    return written;
  }
}

/**
 * Whether the current invitation is this run's link, on the app route. It is when it is the one
 * Start minted (state.invitationId). A replacement minted from Devices after Start counts only once
 * it was redeemed after the run started: its redemption is when the app greeting falls due, while
 * an unused replacement is the operator's own and raises no expired-invitation notice. Every link
 * minted before Start was superseded by Start's own.
 */
function isRunInvitation(
  state: OnboardingState,
  inv: { id: string; redeemed: boolean; redeemedAt: Date | null },
): boolean {
  if (state.invitationId && inv.id === state.invitationId) return true;
  return inv.redeemed && inv.redeemedAt !== null && inv.redeemedAt.getTime() >= Date.parse(state.startedAt);
}

/**
 * Whether the onboarding task's next session is booked: a pending wake of the task set for later
 * than `now` (a session booked with no calendar, or a deferral), or a pending agenda it owns for a
 * set time or a calendar event (a session on the calendar). The idle nudge is skipped then: the
 * quiet was agreed. The agenda parked with the greeting has neither (#2918): it is ready for
 * whenever the principal calls, not a booking, so it does not hold the nudge back.
 */
export async function isNextSessionBooked(
  deps: {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
    listPendingAgendas: (now: Date) => Promise<ReadonlyArray<{
      ownerTaskId: string | null;
      scheduledFor: string | null;
      calendarEventId: string | null;
    }>>;
  },
  taskId: string,
  now: Date,
): Promise<boolean> {
  const { rows } = await deps.pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM scheduled_jobs
       WHERE task_id = $1 AND (
         -- deferred_wake_at on a pending wake: a booked wake running early (runTaskWakeEarly)
         (status = 'pending' AND GREATEST(COALESCE(next_run_at, run_at), deferred_wake_at) > $2)
         -- task-update wake_at from inside the task's own wake run is parked here until it ends
         OR (status = 'running' AND deferred_wake_at > $2)
       )
     ) AS booked`,
    [taskId, now],
  );
  if (rows[0]?.['booked'] === true) return true;
  return (await deps.listPendingAgendas(now)).some(
    (a) => a.ownerTaskId === taskId && (a.scheduledFor !== null || a.calendarEventId !== null),
  );
}
