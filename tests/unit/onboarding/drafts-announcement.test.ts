import { describe, expect, it } from 'vitest';
import { decideDraftsRoute, type DraftsRoute } from '../../../src/onboarding/drafts-announcement.js';
import type { OnboardingState } from '../../../src/onboarding/state.js';

const T0 = new Date('2026-12-01T12:00:00Z');
const at = (hours: number, from = T0) => new Date(from.getTime() + hours * 3_600_000);
const minutesBefore = (minutes: number, from: Date) => new Date(from.getTime() - minutes * 60_000).toISOString();
const READY = at(1);

function state(over: Partial<OnboardingState> = {}): OnboardingState {
  return {
    taskId: 't1',
    startedAt: T0.toISOString(),
    route: 'signal',
    greetingSentAt: T0.toISOString(),
    followUpsSent: 0,
    lastFollowUpAt: null,
    lastPrincipalTurnAt: null,
    idleNudgeSentAt: null,
    operatorNotified: [],
    draftsReadyAt: READY.toISOString(),
    ...over,
  };
}

describe('decideDraftsRoute', () => {
  const now = at(3);
  const cases: Array<[string, Partial<OnboardingState>, Date, DraftsRoute]> = [
    ['drafts not ready', { draftsReadyAt: null }, now, 'none'],
    ['drafts already announced', { draftsAnnouncedAt: at(2).toISOString() }, now, 'none'],
    ['email already woken', { draftsEmailWokenAt: at(2).toISOString() }, now, 'none'],
    ['no turn yet, within the hold', { lastPrincipalTurnAt: null }, at(2), 'hold'],
    ['only a turn before Start, within the hold', { lastPrincipalTurnAt: minutesBefore(5, T0) }, at(2), 'hold'],
    ['no turn yet, 24 hours after ready', { lastPrincipalTurnAt: null }, at(25), 'email'],
    ['no turn yet, just under 24 hours after ready', { lastPrincipalTurnAt: null }, new Date(at(25).getTime() - 1), 'hold'],
    ['web turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'web' }, now, 'in_conversation'],
    ['signal turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'signal' }, now, 'in_conversation'],
    ['voice turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'voice' }, now, 'hold'],
    ['web turn exactly 15 minutes ago', { lastPrincipalTurnAt: minutesBefore(15, now), lastPrincipalTurnChannel: 'web' }, now, 'email'],
    ['web turn just under 15 minutes ago', { lastPrincipalTurnAt: new Date(now.getTime() - 15 * 60_000 + 1).toISOString(), lastPrincipalTurnChannel: 'web' }, now, 'in_conversation'],
    ['voice turn 40 minutes ago', { lastPrincipalTurnAt: minutesBefore(40, now), lastPrincipalTurnChannel: 'voice' }, now, 'email'],
    ['recent turn with no channel recorded', { lastPrincipalTurnAt: minutesBefore(5, now) }, now, 'in_conversation'],
  ];

  it.each(cases)('%s', (_name, over, when, expected) => {
    expect(decideDraftsRoute(state(over), when)).toBe(expected);
  });

  it('returns none for the state shape from before #2862', () => {
    const legacy: OnboardingState = {
      taskId: 't1',
      startedAt: T0.toISOString(),
      route: 'signal',
      greetingSentAt: T0.toISOString(),
      followUpsSent: 0,
      lastFollowUpAt: null,
      lastPrincipalTurnAt: minutesBefore(5, now),
      idleNudgeSentAt: null,
      operatorNotified: [],
    };
    expect(decideDraftsRoute(legacy, now)).toBe('none');
  });

  it('treats an unparseable draftsReadyAt as not ready', () => {
    expect(decideDraftsRoute(state({ draftsReadyAt: 'garbage' }), now)).toBe('none');
  });
});
