// turn-context.ts — onboarding context for live principal turns (#2360, design §6).
//
// An ordinary principal message carries no task id, so it would never restore the `onboarding`
// skill. While the onboarding task is open, the coordinator runtime asks this source for a short
// block naming the task and its open topic ids, and activates the skill for that turn. The turn is
// not bound to the task: anything else in the message is handled as usual.

import type { ConfigStore } from '../memory/config-store.js';
import type { TaskRepo } from '../db/task-repo.js';
import type { Logger } from '../logger.js';
import { findOpenOnboardingTask, type OnboardingStateLock, readOnboardingState, updateOnboardingState } from './state.js';
import { readDeepDiveState } from './deep-dive/state.js';
import type { DeepDiveSnapshot } from './onboarding-service.js';
import { decideDraftsRoute, isDraftsNewsOut, pendingDrafts } from './drafts-announcement.js';
import { DEEP_DIVE_FIRST_DOCS_MINUTES, DEEP_DIVE_VOICE_MINUTES } from './constants.js';
import { isOpenTask, listChildren, topicSubtasks } from './subtasks.js';

export interface OnboardingTurnContextSource {
  /** The block for a live principal turn, or null when no onboarding is open (or the lookup failed). */
  forPrincipalTurn(now: Date, channelId: string, sharedAudience?: boolean): Promise<string | null>;
  /**
   * Record a principal turn that never reaches the coordinator runtime (a voice call: VoiceRuntime
   * runs its own loop). Stamps the turn's time and channel while an onboarding task is open;
   * returns no block and never throws.
   */
  recordTurn(now: Date, channelId: string): Promise<void>;
}

/**
 * The block a live principal turn gets while onboarding is open. It names the open topics by id
 * only: ids are [a-z0-9-] (the playbook parser enforces it), so no operator-written text reaches
 * the principal's turn; titles and playbook text come from onboarding-progress status. Exported
 * so the scenario harness serves the same text from a case's `seed.onboarding`.
 */
export type TurnDeepDive = {
  status: DeepDiveSnapshot['status'];
  announced: boolean;
  pending?: readonly string[];
  /** The conversation is a shared room: the docs' links must not be announced in it. */
  sharedAudience?: boolean;
};

export function formatOnboardingTurnBlock(
  taskId: string,
  openTopicIds: readonly string[],
  deepDive?: TurnDeepDive,
): string {
  const topics = openTopicIds.join(', ') || 'none';
  return `[Onboarding in progress: task ${taskId}. Open topics this session: ${topics}. `
    + 'Use onboarding-progress with op "status" to read them and record progress. '
    + `Handle anything else the principal asks as usual.${deepDiveLine(deepDive)}]`;
}

/**
 * The deep dive's state for the turn (#2862, #2887). Only what the coordinator acts on says
 * anything: a run in flight, with honest estimates, and documents handed off that the principal
 * has not been told about. `pending` holds document kinds ([a-z-] ids), never outsider text.
 */
/** Whether the block tells the principal's own conversation about held docs (not a shared room, not a failed run). */
function offersDraftsNews(deepDive: TurnDeepDive | undefined): boolean {
  return deepDive !== undefined
    && deepDive.sharedAudience !== true
    && (deepDive.status === 'calibrating' || deepDive.status === 'delivered')
    && !deepDive.announced
    && (deepDive.pending?.length ?? 0) > 0;
}

function deepDiveLine(deepDive: TurnDeepDive | undefined): string {
  if (!deepDive) return '';
  const untold = !deepDive.announced && (deepDive.pending?.length ?? 0) > 0
    ? deepDive.sharedAudience === true
      // Others can read a shared room: nothing about the docs goes in it; they are told privately.
      ? ` Reference docs are ready (${deepDive.pending!.join(', ')}) but this conversation is shared: do not mention them or their links here.`
      : ` Ready and not yet told: ${deepDive.pending!.join(', ')}; tell the principal in this reply, once you have answered their message, whatever status's announced says (onboarding skill, "Deep-dive awareness").`
    : '';
  if (deepDive.status === 'scanning' || deepDive.status === 'drafting') {
    return ` Deep dive: in progress (working rules and priorities usually ready about ${DEEP_DIVE_FIRST_DOCS_MINUTES} minutes after it starts, writing voice about ${DEEP_DIVE_VOICE_MINUTES} minutes after those).`;
  }
  if (deepDive.status === 'calibrating') {
    return ` Deep dive: working rules and priorities handed off; writing voice still being tested (usually about ${DEEP_DIVE_VOICE_MINUTES} minutes after those).${untold}`;
  }
  if (deepDive.status === 'delivered' && untold !== '') return ` Deep dive: done.${untold}`;
  return '';
}

export function createOnboardingTurnContext(deps: {
  taskRepo: Pick<TaskRepo, 'listTasks'>;
  configStore: Pick<ConfigStore, 'get' | 'set'>;
  /** The process's shared onboarding state lock (createOnboardingStateLock). */
  stateLock: OnboardingStateLock;
  logger: Logger;
}): OnboardingTurnContextSource {
  const { taskRepo, configStore, stateLock, logger } = deps;
  return {
    async forPrincipalTurn(now: Date, channelId: string, sharedAudience = false): Promise<string | null> {
      try {
        const parent = await findOpenOnboardingTask(taskRepo);
        if (!parent) return null;
        const open = topicSubtasks(await listChildren(taskRepo, parent.id), logger).filter((s) => isOpenTask(s.task));
        // Read before the claim below: the block must still offer what this turn is about to claim.
        const deepDive = await readDeepDive({ configStore, logger }, sharedAudience);
        // Only a block that actually offers the news claims it (not a shared room, a failed run or an unreadable state).
        await recordPrincipalTurn({ configStore, stateLock, logger }, now, channelId, offersDraftsNews(deepDive));
        return formatOnboardingTurnBlock(parent.id, open.map((s) => s.topicId), deepDive);
      } catch (err) {
        // Fail open: a broken lookup must not break the principal's chat.
        logger.error({ err }, 'onboarding: turn context lookup failed — this turn proceeds without it');
        return null;
      }
    },
    async recordTurn(now: Date, channelId: string): Promise<void> {
      try {
        if (!(await findOpenOnboardingTask(taskRepo))) return;
      } catch (err) {
        logger.error({ err }, 'onboarding: turn lookup failed — this turn is not recorded');
        return;
      }
      await recordPrincipalTurn({ configStore, stateLock, logger }, now, channelId);
    },
  };
}

/**
 * The deep dive's stage and whether its drafts news went out, for the turn block. Fails open:
 * an unreadable state yields no line, never a lost turn context.
 */
async function readDeepDive(
  deps: { configStore: Pick<ConfigStore, 'get'>; logger: Logger },
  sharedAudience: boolean,
): Promise<TurnDeepDive | undefined> {
  try {
    const [run, state] = await Promise.all([
      readDeepDiveState(deps.configStore, deps.logger),
      readOnboardingState(deps.configStore, deps.logger),
    ]);
    return { status: run?.status ?? 'not_started', announced: isDraftsNewsOut(state), pending: pendingDrafts(state), ...(sharedAudience ? { sharedAudience } : {}) };
  } catch (err) {
    deps.logger.error({ err }, 'onboarding: deep-dive state read failed — this turn block has no deep-dive line');
    return undefined;
  }
}

/**
 * Stamp lastPrincipalTurnAt and the turn's channel, atomically with every other state update: a
 * watcher tick that read the state before this turn cannot write back a snapshot without them.
 * Missing state is left alone: this path never creates it.
 */
async function recordPrincipalTurn(
  deps: { configStore: Pick<ConfigStore, 'get' | 'set'>; stateLock: OnboardingStateLock; logger: Logger },
  now: Date,
  channelId: string,
  claimDrafts = false,
): Promise<void> {
  try {
    await updateOnboardingState(deps, (state) => {
      const turned = { ...state, lastPrincipalTurnAt: now.toISOString(), lastPrincipalTurnChannel: channelId };
      // This turn offers the held drafts news to tell here (formatOnboardingTurnBlock). Claim it in
      // the same write that makes the watcher's route 'message', so the watcher does not also wake
      // the coordinator to send it: one owner per announcement.
      return claimDrafts && decideDraftsRoute(turned, now) === 'message'
        ? { ...turned, draftsWokenAt: now.toISOString() }
        : turned;
    });
  } catch (err) {
    // The idle nudge and the drafts routing read this; a missed stamp is not worth dropping the turn's context.
    deps.logger.error(
      { err },
      'onboarding: failed to record the principal turn — idle nudge timing may be early, and the drafts news may be routed as if the principal were away',
    );
  }
}
