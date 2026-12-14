// Turn hold (#2858): a task wake filed for the coordinator from inside its own delegation
// waits while that coordinator turn runs. These tests pin the payload shape and what
// "running" means against the real turn registry.

import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { TurnActivityRegistry, type TaskStartInput } from '../../../src/dispatch/turn-activity.js';
import {
  TURN_HOLD_KEY,
  TURN_HOLD_MAX_MS,
  TURN_HOLD_WAKE_NOTE,
  buildTurnHold,
  coordinatorTurnRunning,
  readTurnHold,
  wakeVisiblePayload,
} from '../../../src/scheduler/turn-hold.js';

describe('turn hold payload', () => {
  it('round-trips a hold that lapses TURN_HOLD_MAX_MS after it was filed', () => {
    const now = new Date('2026-12-04T14:05:47Z');
    const hold = buildTurnHold('evt-1', now);
    expect(Date.parse(hold.until) - now.getTime()).toBe(TURN_HOLD_MAX_MS);
    expect(readTurnHold({ type: 'task-wake', [TURN_HOLD_KEY]: hold })).toEqual(hold);
  });

  it.each([
    ['no hold', { type: 'task-wake' }],
    ['an empty turn id', { [TURN_HOLD_KEY]: { taskEventId: '', until: '2026-12-04T14:20:47Z' } }],
    ['an unparseable until', { [TURN_HOLD_KEY]: { taskEventId: 'evt-1', until: 'soon' } }],
  ])('reads no hold from a payload with %s', (_label, payload) => {
    expect(readTurnHold(payload)).toBeUndefined();
  });

  it('replaces the hold with the check-before-acting note, and leaves a hold-free payload alone', () => {
    const payload = { type: 'task-wake', [TURN_HOLD_KEY]: buildTurnHold('evt-1', new Date()) };
    expect(wakeVisiblePayload(payload)).toEqual({ type: 'task-wake', filed_during_another_turn: TURN_HOLD_WAKE_NOTE });
    expect(payload[TURN_HOLD_KEY]).toBeDefined();
    const plain = { type: 'task-wake' };
    expect(wakeVisiblePayload(plain)).toBe(plain);
  });
});

describe('coordinatorTurnRunning', () => {
  const task = (over: Partial<TaskStartInput>): TaskStartInput => ({
    taskEventId: 'evt-coordinator',
    agentId: 'coordinator',
    conversationId: 'signal:principal',
    channelId: 'signal',
    parentEventId: undefined,
    metadata: undefined,
    // The registry runs on the real clock here, so a stale start would be pruned as stuck.
    startedAt: Date.now(),
    originatorContactId: 'contact-p',
    originatorResolved: true,
    originatorIsSystem: false,
    ...over,
  });

  it('holds while the delegating coordinator turn runs, not for its detached specialist', () => {
    const registry = new TurnActivityRegistry({ logger: pino({ level: 'silent' }) });
    registry.taskStarted(task({}));
    registry.taskStarted(task({
      taskEventId: 'evt-debrief',
      agentId: 'meeting-debrief',
      conversationId: 'delegate-b810ff38',
      channelId: 'internal',
      metadata: {
        delegationOrigin: {
          taskEventId: 'evt-coordinator',
          conversationId: 'signal:principal',
          channelId: 'signal',
          agentId: 'coordinator',
        },
      },
    }));
    expect(coordinatorTurnRunning(registry, 'evt-coordinator')).toBe(true);

    registry.taskEnded('evt-coordinator');
    expect(coordinatorTurnRunning(registry, 'evt-coordinator')).toBe(false);
  });

  it('does not hold for a turn the registry never saw', () => {
    const registry = new TurnActivityRegistry({ logger: pino({ level: 'silent' }) });
    expect(coordinatorTurnRunning(registry, 'evt-unknown')).toBe(false);
  });
});
