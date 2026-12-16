import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import {
  briefContainsResolvedDate,
  briefHasDateLikeContent,
  calendarBriefNeedsResolvedDate,
  extractDateResolveResult,
  isCalendarDelegation,
  TurnDateResolveTracker,
  validateDelegateBriefDates,
  verifyBriefDatesAgainstClock,
} from '../../../src/agents/delegate-brief-date-validation.js';
import { RELATIVE_DAY_OFFSETS } from '../../../src/time/relative-days.js';

describe('isCalendarDelegation', () => {
  it('detects calendar agent name', () => {
    expect(isCalendarDelegation('calendar', 'list events')).toBe(true);
  });

  it('detects calendar mentioned in the brief', () => {
    expect(isCalendarDelegation('research-analyst', 'check my calendar tomorrow')).toBe(true);
  });

  it('returns false for non-calendar work', () => {
    expect(isCalendarDelegation('contacts', 'who is Jordan?')).toBe(false);
  });
});

describe('calendarBriefNeedsResolvedDate', () => {
  it('requires a date for relative phrasing', () => {
    expect(calendarBriefNeedsResolvedDate("What's on my calendar next Tuesday?")).toBe(true);
  });

  it('requires a date for bare weekdays', () => {
    expect(calendarBriefNeedsResolvedDate("What's on my calendar Friday?")).toBe(true);
  });

  it('requires a date for "yesterday"', () => {
    expect(calendarBriefNeedsResolvedDate('What was on my calendar yesterday?')).toBe(true);
  });

  // The brief check and date-resolve share one word list, so every word that makes a
  // brief need a resolved date is a word date-resolve can resolve (#1986).
  it('requires a date for every day word date-resolve resolves directly', () => {
    expect(RELATIVE_DAY_OFFSETS.size).toBeGreaterThan(0);
    for (const word of RELATIVE_DAY_OFFSETS.keys()) {
      expect(calendarBriefNeedsResolvedDate(`Check my calendar ${word}.`), word).toBe(true);
    }
  });

  it('does not require a date for move-without-day requests', () => {
    expect(calendarBriefNeedsResolvedDate('Move my three PM to four thirty.')).toBe(false);
  });

  it('does not treat "next meeting" / "this call" / bare schedule as relative dates', () => {
    expect(calendarBriefNeedsResolvedDate('Reschedule my next meeting.')).toBe(false);
    expect(calendarBriefNeedsResolvedDate('Join this call at 3.')).toBe(false);
    expect(calendarBriefNeedsResolvedDate('Schedule the meeting.')).toBe(false);
  });
});

describe('briefHasDateLikeContent', () => {
  it('detects ISO and natural month-day forms', () => {
    expect(briefHasDateLikeContent('Check 2026-07-31.')).toBe(true);
    expect(briefHasDateLikeContent('Book July 31 at 2pm.')).toBe(true);
    expect(briefHasDateLikeContent('Book July 31st, 2026.')).toBe(true);
  });

  it('does not treat time-only move briefs as date-like', () => {
    expect(briefHasDateLikeContent('Move my three PM to four thirty.')).toBe(false);
  });
});

describe('briefContainsResolvedDate', () => {
  const resolved = { isoDate: '2026-07-31', formatted: 'Friday, July 31, 2026' };

  it('matches ISO dates', () => {
    expect(briefContainsResolvedDate('Check 2026-07-31 for conflicts.', resolved)).toBe(true);
  });

  it('matches formatted natural dates', () => {
    expect(briefContainsResolvedDate('Schedule on Friday, July 31, 2026 at 2pm.', resolved)).toBe(
      true,
    );
  });

  it('matches month-day without weekday when brief has no year', () => {
    expect(briefContainsResolvedDate('Book July 31 at 2pm.', resolved)).toBe(true);
  });

  it('matches ordinal-suffixed dates', () => {
    expect(briefContainsResolvedDate('Book July 31st at 2pm.', resolved)).toBe(true);
    expect(briefContainsResolvedDate('Book July 31st, 2026 at 2pm.', resolved)).toBe(true);
  });

  it('rejects a contradicting date', () => {
    expect(briefContainsResolvedDate('Schedule on August 1, 2026 at 2pm.', resolved)).toBe(false);
  });

  it('rejects correct month-day with the wrong year', () => {
    expect(briefContainsResolvedDate('Schedule on July 31, 2027 at 2pm.', resolved)).toBe(false);
    expect(briefContainsResolvedDate('Schedule on July 31 2027 at 2pm.', resolved)).toBe(false);
    expect(briefContainsResolvedDate('Schedule on July 31st, 2027 at 2pm.', resolved)).toBe(false);
    expect(briefContainsResolvedDate('Schedule on July 31 of 2027 at 2pm.', resolved)).toBe(false);
    expect(briefContainsResolvedDate('Schedule on July 31 in 2027 at 2pm.', resolved)).toBe(false);
    expect(briefContainsResolvedDate('Schedule on July 31, 3026.', resolved)).toBe(false);
  });

  it("does not let a later date's year suppress the resolved month and day", () => {
    expect(
      briefContainsResolvedDate('Monday Sep 28 through Sunday Oct 4, 2027', {
        isoDate: '2026-09-28',
      }),
    ).toBe(true);
  });

  it('accepts a yearless start date when the year sits on a later date', () => {
    expect(
      briefContainsResolvedDate('Monday Sep 28 through Sunday Oct 4, 2026', {
        isoDate: '2026-09-28',
      }),
    ).toBe(true);
  });

  it('accepts the weekly range briefs that production rejected', () => {
    const cases = [
      ['Monday Sep 28 through Sunday Oct 4, 2026', '2026-09-28'],
      ['week of Monday September 21 through Sunday September 27, 2026', '2026-09-21'],
      ['Monday September 7 through Sunday September 13, 2026', '2026-09-07'],
      ['week of August 10\u201316, 2026', '2026-08-10'],
      ['week of August 3-9, 2026 (Monday through Sunday)', '2026-08-03'],
    ] as const;

    for (const [brief, isoDate] of cases) {
      expect(briefContainsResolvedDate(brief, { isoDate })).toBe(true);
    }
  });

  it('rejects a same-month span tied to a different year', () => {
    expect(
      briefContainsResolvedDate('week of August 10\u201316, 2027', { isoDate: '2026-08-10' }),
    ).toBe(false);
    expect(
      briefContainsResolvedDate('week of August 3-9, 2027', { isoDate: '2026-08-03' }),
    ).toBe(false);
    expect(
      briefContainsResolvedDate('week of August 10 to 16, 2027', { isoDate: '2026-08-10' }),
    ).toBe(false);
  });

  it('rejects a range that cites a different day', () => {
    expect(
      briefContainsResolvedDate('Monday Oct 5 through Sunday Oct 11, 2026', {
        isoDate: '2026-09-28',
      }),
    ).toBe(false);
  });

  it('does not treat a longer day number as the resolved day', () => {
    expect(
      briefContainsResolvedDate('Check September 13, 2026.', { isoDate: '2026-09-01' }),
    ).toBe(false);
    expect(
      briefContainsResolvedDate('Check September 13, 2026.', { isoDate: '2026-09-13' }),
    ).toBe(true);
  });

  it('matches short-month comma-less and ordinal forms', () => {
    const sep28 = { isoDate: '2026-09-28' };
    expect(briefContainsResolvedDate('Week of Sep 28 2026.', sep28)).toBe(true);
    expect(briefContainsResolvedDate('Week of Sep 28th, 2026.', sep28)).toBe(true);
    expect(briefContainsResolvedDate('Week of Sep 28th 2026.', sep28)).toBe(true);
    expect(briefContainsResolvedDate('Sep 28th through Oct 4, 2026', sep28)).toBe(true);
  });
});

describe('validateDelegateBriefDates', () => {
  const friday = { isoDate: '2026-07-31', formatted: 'Friday, July 31, 2026' };

  it('accepts a brief that matches date-resolve output', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Schedule a catch-up on Friday, July 31, 2026 at 2pm.',
      priorDateResolves: [friday],
    });
    expect(result.ok).toBe(true);
  });

  it('accepts weekly range briefs whose year is on the end date', () => {
    const cases = [
      ['Monday Sep 28 through Sunday Oct 4, 2026', '2026-09-28'],
      ['week of Monday September 21 through Sunday September 27, 2026', '2026-09-21'],
      ['Monday September 7 through Sunday September 13, 2026', '2026-09-07'],
      ['week of August 10\u201316, 2026', '2026-08-10'],
      ['week of August 3-9, 2026 (Monday through Sunday)', '2026-08-03'],
    ] as const;

    for (const [task, isoDate] of cases) {
      expect(
        validateDelegateBriefDates({
          agent: 'calendar',
          task,
          priorDateResolves: [{ isoDate }],
        }).ok,
      ).toBe(true);
    }
  });

  it('rejects a brief that contradicts date-resolve output', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Schedule a catch-up on August 1, 2026 at 2pm.',
      priorDateResolves: [friday],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected validation failure');
    expect(result.error).toMatch(/Brief not sent: the calendar specialist was not asked.*must include a date date-resolve produced/i);
  });

  it('rejects relative calendar asks that skip date-resolve', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: "What's on my calendar next Tuesday?",
      priorDateResolves: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected validation failure');
    expect(result.error).toMatch(/Brief not sent: the calendar specialist was not asked.*names a day .* without its date/i);
  });

  it('allows non-calendar delegations without date-resolve', () => {
    const result = validateDelegateBriefDates({
      agent: 'contacts',
      task: 'Look up Jordan Lee.',
      priorDateResolves: [],
    });
    expect(result.ok).toBe(true);
  });

  it('allows calendar move requests without relative dates', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Move my three PM to four thirty.',
      priorDateResolves: [],
    });
    expect(result.ok).toBe(true);
  });

  it('allows date-free calendar briefs even when an earlier date-resolve ran', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Move my three PM to four thirty.',
      priorDateResolves: [friday],
    });
    expect(result.ok).toBe(true);
  });

  it('does not over-trigger on "next meeting" / bare schedule without date-resolve', () => {
    expect(
      validateDelegateBriefDates({
        agent: 'calendar',
        task: 'Reschedule my next meeting.',
        priorDateResolves: [],
      }).ok,
    ).toBe(true);
    expect(
      validateDelegateBriefDates({
        agent: 'calendar',
        task: 'Schedule the meeting.',
        priorDateResolves: [],
      }).ok,
    ).toBe(true);
  });
});

describe('extractDateResolveResult', () => {
  it('parses a flat date-resolve payload', () => {
    expect(
      extractDateResolveResult({
        date: '2026-07-28',
        formatted: 'Tuesday, July 28, 2026',
      }),
    ).toEqual({
      isoDate: '2026-07-28',
      formatted: 'Tuesday, July 28, 2026',
    });
  });

  it('parses nested ToolResult.data payloads', () => {
    expect(
      extractDateResolveResult({
        data: { date: '2026-07-28', formatted: 'Tuesday, July 28, 2026' },
      }),
    ).toEqual({
      isoDate: '2026-07-28',
      formatted: 'Tuesday, July 28, 2026',
    });
  });
});

describe('TurnDateResolveTracker', () => {
  it('accumulates successful date-resolve results across a turn', () => {
    const tracker = new TurnDateResolveTracker();
    tracker.recordFromToolResult({
      success: true,
      data: { date: '2026-07-28', formatted: 'Tuesday, July 28, 2026' },
    });
    tracker.recordFromToolResult({ success: false, error: 'bad input' });
    tracker.recordFromJsonContent(
      JSON.stringify({ date: '2026-07-31', formatted: 'Friday, July 31, 2026' }),
    );

    expect(tracker.snapshot()).toEqual([
      { isoDate: '2026-07-28', formatted: 'Tuesday, July 28, 2026' },
      { isoDate: '2026-07-31', formatted: 'Friday, July 31, 2026' },
    ]);
  });
});

// Briefs that state their dates are checked against the clock instead of costing a
// date-resolve round (#2379). The phrasings are the ones prod refused.
describe('verifyBriefDatesAgainstClock (#2379)', () => {
  // Saturday, October 31, 2026, midday in the office timezone.
  const now = DateTime.fromISO('2026-10-31T12:00:00', { zone: 'America/Toronto' });

  it.each([
    'Give the principal a summary of his calendar for today, Saturday October 31, 2026, America/Toronto.',
    'List all events for tomorrow, Sunday November 1, 2026, America/Toronto timezone.',
    'Check tomorrow, Sunday 2026-11-01, full day.',
    "Tomorrow's calendar (Sun Nov 1, 2026): list the events.",
    'Anything new today (Sat Oct 31)?',
    'Events Monday Oct 26 through Sunday Nov 1, 2026.',
    'Summarize Saturday 2026-10-31 and Sunday 2026-11-01.',
    'What changed yesterday (Oct 30)?',
  ])('verifies a brief that states its dates: %s', (task) => {
    const result = verifyBriefDatesAgainstClock(task, now);
    expect(result).toMatchObject({ status: 'verified', task });
  });

  it('adds a dates note when a day word has no written date', () => {
    const task = 'List calendar events added, moved or cancelled today.';
    const result = verifyBriefDatesAgainstClock(task, now);
    if (result.status !== 'verified') throw new Error(`expected verified, got ${result.status}`);
    expect(result.task).toBe(`${task}\n\n(Dates: today is Saturday, October 31, 2026.)`);
    expect(result.resolved).toEqual([{ isoDate: '2026-10-31', formatted: 'Saturday, October 31, 2026' }]);
  });

  it('rejects a weekday that does not match its date', () => {
    const result = verifyBriefDatesAgainstClock('Calendar for today, Friday, October 31, 2026.', now);
    expect(result.status).toBe('contradicted');
    if (result.status !== 'contradicted') return;
    expect(result.error).toMatch(/Friday for October 31, 2026, which is a Saturday/);
  });

  it('rejects a day word written beside the wrong date, even when the weekday fits', () => {
    // October 24, 2026 is a Saturday, but it is not today.
    const result = verifyBriefDatesAgainstClock('Calendar for today, Saturday, October 24, 2026.', now);
    expect(result.status).toBe('contradicted');
    if (result.status !== 'contradicted') return;
    expect(result.error).toMatch(/today is October 24, 2026, but today is Saturday, October 31, 2026/);
  });

  it.each([
    "What's on my calendar next Tuesday?",
    'Book something this Friday at 2pm.',
    'Find a slot on Monday so I can see next week start.',
  ])('leaves phrasing the clock cannot settle to date-resolve: %s', (task) => {
    expect(verifyBriefDatesAgainstClock(task, now)).toEqual({ status: 'unverifiable' });
  });

  it('accepts a dated brief through validateDelegateBriefDates when given the clock', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Summary of his calendar for today, Saturday October 31, 2026.',
      priorDateResolves: [],
      now,
    });
    expect(result).toEqual({ ok: true });
  });

  it('returns the noted brief through validateDelegateBriefDates', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'What is on my calendar tomorrow?',
      priorDateResolves: [],
      now,
    });
    expect(result).toEqual({
      ok: true,
      task: 'What is on my calendar tomorrow?\n\n(Dates: tomorrow is Sunday, November 1, 2026.)',
    });
  });

  // A weekday that names a recurrence, or points back at a date the brief already
  // states, needs no date-resolve round. These are the phrasings prod refused (#2922).
  it.each([
    'Mark the tutoring events (Tue and Thu 4:30 PM, recurring) as free. Say whether it changed the series or just the Tuesday instance.',
    'Remove the rule that treats the Tuesday and Thursday tutoring events (4:30-5:30 PM, recurring) as non-blocking.',
    // A booking verb in an earlier sentence does not aim a later recurrence list.
    'Schedule a 1:1 with Sam at 2pm. Remove the rule that treats the Tuesday and Thursday tutoring events (recurring) as non-blocking.',
    'Book a room for the review; the Tuesday and Thursday tutoring is recurring.',
    'Read the calendar for tomorrow, Sunday 2026-11-01. Date+weekday: verify Sunday.',
    'Read the calendar for today, Saturday October 31, 2026. Note that Saturday means no school run.',
    'Check the calendar for Thursday Nov 5 10:00 AM, then report the current Thursday event details.',
    'Read the week Monday Nov 2 through Sunday Nov 8, 2026, and flag Tuesday 4:30 PM events.',
    'Cancel the standup that runs every Tuesday and Thursday.',
    'Treat the Tuesday tutoring events (recurring) as non-blocking.',
  ])('verifies a recurring or back-referenced weekday: %s', (task) => {
    expect(verifyBriefDatesAgainstClock(task, now)).toMatchObject({ status: 'verified', task });
  });

  it.each([
    'Hold next Tuesday at 2pm, and confirm Friday, November 6, 2026 is clear.',
    // A stated date excuses only a weekday that is its own weekday (Oct 28 is a Wednesday).
    'Book Friday 2pm; they replied on Oct 28.',
    'Move standup to Tuesday at 3pm, November 4.',
    // A recurrence excuses weekdays in its own sentence, not a one-off elsewhere.
    'Find time Thursday for a call. Note: the Monday standup is recurring.',
    // Nor the day one instance moves to.
    "Move this week's instance of the weekly Tuesday 1:1 to Thursday at 3pm.",
    'Reschedule the recurring standup to Wednesday at 10am.',
    // A verb aimed at one instance makes the weekday a day to resolve.
    "Cancel Thursday's weekly 1:1.",
    'Set up a weekly sync starting Monday at 9am.',
    'Move the recurring standup to 10am Wednesday.',
    "Move this week's weekly Tuesday 1:1 to 3 PM Thursday.",
    // A list of weekdays that is where an instance moves to, or one week's own, is not the pattern.
    'Move the recurring standup to Wednesday or Thursday at 10am.',
    'Move the recurring standup to 10am Wednesday or Thursday.',
    'Move the recurring standup to 10am on Wednesday or Thursday.',
    'Move the recurring standup to either Wednesday or Thursday.',
    'Move the recurring standup to 10 a.m. Wednesday or Thursday.',
    'Move the weekly sync to noon Wednesday or Thursday.',
    // More write verbs aimed at a one-off weekday beside a recurrence mention.
    'Set a call with Sam for Thursday at 2pm, around the recurring tutoring.',
    'Arrange a call with Sam Thursday at 2pm, around the recurring tutoring.',
    'Reserve Friday at 2pm for a review, the series runs weekly.',
    'Plan a lunch Thursday, avoiding the weekly sync.',
    'Pencil in Friday at 2pm, around the recurring standup.',
    'Invite Sam to a call Thursday at 2pm, around the recurring tutoring.',
    // Scheduling verbs aim a sentence at one instance too, joined to a recurrence mention or not.
    'Schedule a call with Sam on Thursday at 2pm, around the recurring tutoring.',
    'Find time Thursday for a call, the Monday standup is recurring.',
    'Block Friday at 2pm for a review, the series runs weekly.',
    "Cancel this week's Tuesday and Thursday tutoring (recurring).",
    'Move the weekly 1:1 to Tuesday and Thursday next week.',
    // An "or" list is alternatives for one booking, not a recurrence pattern.
    'Schedule a call with Sam for Thursday or Friday at 2pm, around the recurring tutoring.',
    'Find time Thursday or Friday for a call, the Monday standup is recurring.',
    'Schedule a call with Sam Thursday/Friday at 2pm, around the recurring tutoring.',
    'Book calls with Sam Thursday and Friday at 2pm, around the recurring tutoring.',
    // So is a possessive weekday, whatever the verb.
    "Change Thursday's weekly 1:1 to 3pm.",
    "Update Thursday's weekly sync to 30 minutes.",
    "Decline Thursday's weekly 1:1.",
    "Delete Thursday's recurring standup.",
    "Accept Tuesday's weekly review.",
    // A past date, or a date merely near another, does not excuse a weekday.
    'Book Friday 2pm; they replied on Oct 30.',
    // A range that starts in the past excuses only its days from today on.
    'Review Oct 26 through Nov 1, and book Monday at 2pm.',
    'The kickoff was Monday, December 7, and approval came Friday, December 11. Move the review to Thursday at 2 PM.',
    'Book Wednesday at 2pm; see the notes from Nov 2 and Nov 6.',
  ])('leaves a weekday no stated date or recurrence covers to date-resolve: %s', (task) => {
    expect(verifyBriefDatesAgainstClock(task, now)).toEqual({ status: 'unverifiable' });
  });

  it.each([
    // November 4, 2026 is a Wednesday; a bracketed date is paired with its weekday too.
    ['Move standup to Tuesday (Nov 4, 2026) at 3pm.', /Tuesday for November 4, 2026, which is a Wednesday/],
    // Today is Saturday, October 31. date-resolve gives Friday, November 6 for "next
    // Friday" and this ISO week's Friday, October 30, for "this Friday".
    ['Hold next Friday, November 13, 2026 at 2pm.', /next Friday is November 13, 2026, but next Friday is Friday, November 6/],
    ['Hold this Friday, November 6, 2026 at 2pm.', /this Friday is November 6, 2026, but this Friday is Friday, October 30/],
    // Tomorrow is Sunday, November 1; a bracketed date is paired with its day word too.
    ['Move the appointment to tomorrow, Sunday (November 8, 2026).', /tomorrow is November 8, 2026, but tomorrow is Sunday, November 1, 2026/],
    ['Move the appointment to today (Sat, Nov 7).', /today is November 7, 2026, but today is Saturday, October 31, 2026/],
  ])('rejects a wrong date beside a weekday: %s', (task, error) => {
    const result = verifyBriefDatesAgainstClock(task, now);
    expect(result.status).toBe('contradicted');
    if (result.status !== 'contradicted') return;
    expect(result.error).toMatch(error);
  });

  it('accepts "next <weekday>" beside the date date-resolve gives', () => {
    const task = 'Hold next Tuesday (November 3, 2026) at 2pm.';
    expect(verifyBriefDatesAgainstClock(task, now)).toMatchObject({ status: 'verified', task });
  });

  it.each([
    'Book Friday at 3pm and send an invite to each attendee.',
    'Book Friday at 3pm and invite every attendee.',
  ])('does not read a one-off weekday as a recurrence: %s', (task) => {
    expect(verifyBriefDatesAgainstClock(task, now)).toEqual({ status: 'unverifiable' });
  });

  it('still catches a wrong weekday in a brief about a recurring event', () => {
    // November 4, 2026 is a Wednesday.
    const result = verifyBriefDatesAgainstClock(
      'Every Tuesday standup: move the one on Tuesday, November 4, 2026 to 3pm.',
      now,
    );
    expect(result.status).toBe('contradicted');
  });

  it('accepts the recurring brief through validateDelegateBriefDates', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Remove the rule that treats the Tuesday and Thursday tutoring events (recurring) as non-blocking.',
      priorDateResolves: [],
      now,
    });
    expect(result).toEqual({ ok: true });
  });

  it.each([
    'Hold next Tuesday (Nov. 3, 2026) at 2pm.',
    'Hold next Tuesday (Nov 3) at 2pm.',
  ])('does not demand a date-resolve citation for a date the clock verified: %s', (task) => {
    expect(validateDelegateBriefDates({ agent: 'calendar', task, priorDateResolves: [], now })).toEqual({ ok: true });
  });

  it('still refuses without the clock (no office timezone)', () => {
    const result = validateDelegateBriefDates({
      agent: 'calendar',
      task: 'Summary of his calendar for today, Saturday October 31, 2026.',
      priorDateResolves: [],
    });
    expect(result.ok).toBe(false);
  });
});
