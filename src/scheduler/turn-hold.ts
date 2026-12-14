// turn-hold.ts — hold a task wake while the turn that will receive the work is running (#2858).
//
// A specialist running inside a synchronous delegation can file a task for the agent that
// delegated to it (meeting-debrief's "follow-ups for the coordinator"). The delegating turn
// is still open and receives the specialist's return, so a wake that fires now starts a
// second turn on the same work, in a different conversation. Both act on it.
//
// task-create stamps the hold on the wake's payload. The scheduler postpones the wake while
// that turn's root has a coordinator turn running. When the turn ends, the wake fires only
// if the task is still open: completing the task cancels it. The hold lapses at `until`, so
// a turn whose end was lost cannot keep the wake back for good.

import type { TurnActivityRegistry } from '../dispatch/turn-activity.js';

/** task_payload key on a task-wake job. */
export const TURN_HOLD_KEY = 'holdForTurn';

/** How long a hold can keep a wake back, from when the task was filed. */
export const TURN_HOLD_MAX_MS = 15 * 60_000;

export interface TurnHold {
  /** The delegating turn's agent.task id (delegationOrigin.taskEventId). */
  taskEventId: string;
  /** ISO time after which the wake fires whether or not the turn is running. */
  until: string;
}

export function buildTurnHold(taskEventId: string, now: Date): TurnHold {
  return { taskEventId, until: new Date(now.getTime() + TURN_HOLD_MAX_MS).toISOString() };
}

/** The hold on a task_payload, or undefined when it has none or it is malformed. */
export function readTurnHold(payload: unknown): TurnHold | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const raw = (payload as Record<string, unknown>)[TURN_HOLD_KEY];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { taskEventId, until } = raw as Record<string, unknown>;
  if (typeof taskEventId !== 'string' || taskEventId.length === 0) return undefined;
  if (typeof until !== 'string' || Number.isNaN(Date.parse(until))) return undefined;
  return { taskEventId, until };
}

/**
 * True while a coordinator turn is running in the root of `taskEventId`: the delegating
 * turn itself, or a late-delegation wake continuing it. A detached specialist still working
 * after that turn ended does not count. Unknown ids are not running.
 *
 * Out of scope, failing open to the behaviour before #2858: a voice delegation is rooted at
 * the voice session with no coordinator agent.task, and a late-result continuation joins its
 * root by parentEventId. Neither shows a running coordinator turn here, so a wake filed
 * during one fires at once. Follow-up: extend the hold to those roots.
 */
export function coordinatorTurnRunning(registry: TurnActivityRegistry, taskEventId: string): boolean {
  return registry.rootOf(taskEventId)?.runningCoordinatorTaskId != null;
}

/**
 * Shown on a held wake when it fires. The turn it waited for received the same follow-up in
 * the specialist's reply and may have done it without completing the task.
 */
export const TURN_HOLD_WAKE_NOTE =
  'This task was filed for you while another of your turns was waiting on the agent that filed it. '
  + 'That turn received the same follow-up and may already have done it. Check before acting. '
  + 'If it is done, task-complete this task without repeating the work or telling the principal again.';

/**
 * The payload as the wake shows it (task_payload is model-visible): the hold's internals
 * replaced by TURN_HOLD_WAKE_NOTE. A payload with no hold is returned as it is.
 */
export function wakeVisiblePayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (!(TURN_HOLD_KEY in payload)) return payload;
  const rest: Record<string, unknown> = { ...payload };
  delete rest[TURN_HOLD_KEY];
  return { ...rest, filed_during_another_turn: TURN_HOLD_WAKE_NOTE };
}
