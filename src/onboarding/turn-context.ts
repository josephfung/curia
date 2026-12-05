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
import { isDraftsNewsOut } from './drafts-announcement.js';
import { isOpenTask, listChildren, topicSubtasks } from './subtasks.js';

export interface OnboardingTurnContextSource {
  /** The block for a live principal turn, or null when no onboarding is open (or the lookup failed). */
  forPrincipalTurn(now: Date, channelId: string): Promise<string | null>;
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
export function formatOnboardingTurnBlock(
  taskId: string,
  openTopicIds: readonly string[],
  deepDive?: { status: DeepDiveSnapshot['status']; announced: boolean },
): string {
  const topics = openTopicIds.join(', ') || 'none';
  return `[Onboarding in progress — task ${taskId}. Open topics this session: ${topics}. `
    + 'Use onboarding-progress with op "status" to read them and record progress. '
    + `Handle anything else the principal asks as usual.${deepDiveLine(deepDive)}]`;
}

/**
 * The deep dive's state for the turn (#2862). Only the two states the coordinator acts on say
 * anything: a run in flight, and drafts ready that the principal has not been told about.
 */
function deepDiveLine(deepDive: { status: DeepDiveSnapshot['status']; announced: boolean } | undefined): string {
  if (!deepDive) return '';
  if (deepDive.status === 'scanning' || deepDive.status === 'drafting') {
    return ' Deep dive: in progress (usually ready about 11 minutes after it starts).';
  }
  if (deepDive.status === 'delivered' && !deepDive.announced) {
    return ' Deep dive: drafts ready and not yet offered; offer them at the close (onboarding skill, "Deep-dive awareness").';
  }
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
    async forPrincipalTurn(now: Date, channelId: string): Promise<string | null> {
      try {
        const parent = await findOpenOnboardingTask(taskRepo);
        if (!parent) return null;
        const open = topicSubtasks(await listChildren(taskRepo, parent.id), logger).filter((s) => isOpenTask(s.task));
        await recordPrincipalTurn({ configStore, stateLock, logger }, now, channelId);
        const deepDive = await readDeepDive({ configStore, logger });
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
): Promise<{ status: DeepDiveSnapshot['status']; announced: boolean } | undefined> {
  try {
    const [run, state] = await Promise.all([
      readDeepDiveState(deps.configStore, deps.logger),
      readOnboardingState(deps.configStore, deps.logger),
    ]);
    return { status: run?.status ?? 'not_started', announced: isDraftsNewsOut(state) };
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
): Promise<void> {
  try {
    await updateOnboardingState(deps, (state) => ({
      ...state,
      lastPrincipalTurnAt: now.toISOString(),
      lastPrincipalTurnChannel: channelId,
    }));
  } catch (err) {
    // The idle nudge and the drafts routing read this; a missed stamp is not worth dropping the turn's context.
    deps.logger.error(
      { err },
      'onboarding: failed to record the principal turn — idle nudge timing may be early, and the drafts news may be routed as if the principal were away',
    );
  }
}
