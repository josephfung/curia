import { describe, expect, it } from 'vitest';
import {
  announceChannel,
  decideDraftsRoute,
  isDraftsNewsOut,
  pendingDrafts,
  type DraftsRoute,
} from '../../../src/onboarding/drafts-announcement.js';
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
    ['everything ready already told', { draftsReady: ['working-rules', 'priorities'], draftsAnnounced: ['working-rules', 'priorities'] }, now, 'none'],
    ['a wake for this batch is out', { draftsWokenAt: at(2).toISOString() }, now, 'none'],
    ['a wake for an earlier batch only', { draftsWokenAt: at(0.5).toISOString(), lastPrincipalTurnAt: minutesBefore(20, now) }, now, 'message'],
    ['no turn yet, within the hold', { lastPrincipalTurnAt: null }, at(2), 'hold'],
    ['only a turn before Start, within the hold', { lastPrincipalTurnAt: minutesBefore(5, T0) }, at(2), 'hold'],
    ['no turn yet, 24 hours after ready', { lastPrincipalTurnAt: null }, at(25), 'email'],
    ['no turn yet, just under 24 hours after ready', { lastPrincipalTurnAt: null }, new Date(at(25).getTime() - 1), 'hold'],
    // A live conversation on any channel tells the news itself; the watcher waits it out (#2887).
    ['web turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'web' }, now, 'hold'],
    ['signal turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'signal' }, now, 'hold'],
    ['web turn exactly 15 minutes ago', { lastPrincipalTurnAt: minutesBefore(15, now), lastPrincipalTurnChannel: 'web' }, now, 'message'],
    // #2887: a principal who went quiet is still told where they talk, not by email.
    ['signal turn 40 minutes ago', { lastPrincipalTurnAt: minutesBefore(40, now), lastPrincipalTurnChannel: 'signal' }, now, 'message'],
    ['voice turn 5 minutes ago', { lastPrincipalTurnAt: minutesBefore(5, now), lastPrincipalTurnChannel: 'voice' }, now, 'hold'],
    ['voice turn just under 15 minutes ago', { lastPrincipalTurnAt: new Date(now.getTime() - 15 * 60_000 + 1).toISOString(), lastPrincipalTurnChannel: 'voice' }, now, 'hold'],
    ['voice turn exactly 15 minutes ago', { lastPrincipalTurnAt: minutesBefore(15, now), lastPrincipalTurnChannel: 'voice' }, now, 'message'],
    ['recent turn with no channel recorded', { lastPrincipalTurnAt: minutesBefore(5, now) }, now, 'hold'],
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

describe('pendingDrafts (#2887)', () => {
  it('is what was delivered and not yet told, in delivery order', () => {
    expect(pendingDrafts(state({ draftsReady: ['working-rules', 'priorities', 'writing-voice'], draftsAnnounced: ['priorities'] })))
      .toEqual(['working-rules', 'writing-voice']);
  });

  it('reads a pre-#2887 state as one delivery of all three, told whole once announced', () => {
    expect(pendingDrafts(state())).toEqual(['working-rules', 'priorities', 'writing-voice']);
    expect(pendingDrafts(state({ draftsAnnouncedAt: at(2).toISOString() }))).toEqual([]);
  });

  it('is empty before anything is ready', () => {
    expect(pendingDrafts(state({ draftsReadyAt: null, draftsReady: ['working-rules'] }))).toEqual([]);
    expect(pendingDrafts(null)).toEqual([]);
  });
});

describe('isDraftsNewsOut', () => {
  it('is false before anything is ready, and true once all is told or a wake for the latest batch is out', () => {
    expect(isDraftsNewsOut(state({ draftsReadyAt: null }))).toBe(false);
    expect(isDraftsNewsOut(state({ draftsReady: ['working-rules'] }))).toBe(false);
    expect(isDraftsNewsOut(state({ draftsReady: ['working-rules'], draftsAnnounced: ['working-rules'] }))).toBe(true);
    expect(isDraftsNewsOut(state({ draftsReady: ['working-rules'], draftsWokenAt: at(2).toISOString() }))).toBe(true);
    // Voice landed after the first batch's wake: its news is not out yet.
    expect(isDraftsNewsOut(state({ draftsReady: ['working-rules', 'writing-voice'], draftsAnnounced: ['working-rules'], draftsWokenAt: at(0.5).toISOString() }))).toBe(false);
  });
});

describe('announceChannel', () => {
  it('is the last non-voice channel, else the messaging route', () => {
    expect(announceChannel(state({ lastPrincipalTurnChannel: 'web' }))).toBe('web');
    expect(announceChannel(state({ lastPrincipalTurnChannel: 'voice' }))).toBe('signal');
    expect(announceChannel(state({ lastPrincipalTurnChannel: null, route: null }))).toBeNull();
  });
});
