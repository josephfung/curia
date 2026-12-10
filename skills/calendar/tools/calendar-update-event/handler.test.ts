// skills/calendar-update-event/handler.test.ts
//
// Covers recurring-series edits (#2385): changing a series' rule through its
// master event, refusing a rule change aimed at a single instance, completing
// one-sided time changes (#2824), and refusing inputs the manifest does not declare.

import { describe, it, expect, vi } from 'vitest';
import { CalendarUpdateEventHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { NylasCalendarEvent } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import type { Logger } from '../../../../src/logger.js';
import { singleMailboxRouter } from '../../../_shared/calendar-router-test-helpers.js';

function makeEvent(overrides: Partial<NylasCalendarEvent> & { id: string }): NylasCalendarEvent {
  return {
    title: 'Weekly sync',
    description: '',
    location: '',
    startTime: 1793628000,
    endTime: 1793628900,
    startDate: null,
    endDate: null,
    participants: [],
    conferencing: null,
    status: 'confirmed',
    calendarId: 'cal-work',
    busy: true,
    metadata: null,
    ...overrides,
  };
}

function makeCtx(input: Record<string, unknown>, opts: {
  getEvent?: ReturnType<typeof vi.fn>;
  updateEvent?: ReturnType<typeof vi.fn>;
} = {}): ToolContext {
  return {
    input,
    secret: () => { throw new Error('no secret in test'); },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
    calendarRouter: singleMailboxRouter({
      getEvent: opts.getEvent ?? vi.fn().mockResolvedValue(makeEvent({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] })),
      updateEvent: opts.updateEvent ?? vi.fn().mockResolvedValue(makeEvent({ id: 'master' })),
    }),
    timezone: 'America/Toronto',
  } as unknown as ToolContext;
}

const UNTIL_RULE = ['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261231T235959Z'];

describe('CalendarUpdateEventHandler -- visibility (#2869)', () => {
  it('passes a visibility change through and leaves it off when omitted', async () => {
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const result = await new CalendarUpdateEventHandler().execute(
      makeCtx({ calendarId: 'cal-work', eventId: 'evt', visibility: 'private' }, { updateEvent }),
    );

    expect(result.success).toBe(true);
    expect(updateEvent.mock.calls[0]![2].visibility).toBe('private');

    const omitted = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    await new CalendarUpdateEventHandler().execute(
      makeCtx({ calendarId: 'cal-work', eventId: 'evt', title: 'Renamed' }, { updateEvent: omitted }),
    );
    expect(omitted.mock.calls[0]![2]).not.toHaveProperty('visibility');
  });

  it('rejects an unknown visibility and updates nothing', async () => {
    const updateEvent = vi.fn();
    const result = await new CalendarUpdateEventHandler().execute(
      makeCtx({ calendarId: 'cal-work', eventId: 'evt', visibility: 'secret' }, { updateEvent }),
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('visibility');
    expect(updateEvent).not.toHaveBeenCalled();
  });

  // Google spreads a more restrictive visibility set on one occurrence to the whole
  // series, and ignores a less restrictive one (verified live on PR #2938).
  it('refuses visibility on one occurrence of a series, naming the master, and changes nothing', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master_20261109T140000Z', masterEventId: 'master' }));
    const updateEvent = vi.fn();
    const result = await new CalendarUpdateEventHandler().execute(
      makeCtx({ calendarId: 'cal-work', eventId: 'master_20261109T140000Z', title: 'Renamed', visibility: 'private' }, { getEvent, updateEvent }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("master event id 'master'");
      expect(result.error).toContain('Nothing was changed');
    }
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('warns when the calendar kept a different visibility than the one sent', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt', visibility: 'private' }));
    const result = await new CalendarUpdateEventHandler().execute(
      makeCtx({ calendarId: 'cal-work', eventId: 'evt', visibility: 'public' }, { getEvent, updateEvent }),
    );

    expect(result.success).toBe(true);
    if (result.success) {
      const warnings = (result.data as { warnings?: string[] }).warnings ?? [];
      expect(warnings.join(' ')).toContain("visibility is still 'private'");
    }
    // A visibility-only change sends no times.
    expect(updateEvent.mock.calls[0]![2]).not.toHaveProperty('start');
  });
});

describe('CalendarUpdateEventHandler -- conferencing (#2536)', () => {
  it('sends Nylas autocreate: {} and the canonical provider', async () => {
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', conferencing: { provider: 'Meet', autocreate: true } },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(updateEvent.mock.calls[0]![2].conferencing).toEqual({ provider: 'Google Meet', autocreate: {} });
  });

  it('refuses Zoom auto-creation with one clean error and no Nylas call', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', conferencing: { provider: 'Zoom', autocreate: true } },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('no Zoom account is connected');
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses null, since no removal path exists and dropping it would report a false success', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', title: 'New title', conferencing: null },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('removing a video link is not supported');
    expect(updateEvent).not.toHaveBeenCalled();
  });
});

describe('CalendarUpdateEventHandler -- recurrence', () => {
  it('updates the rule on a series master, sending the configured timezone', async () => {
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master', recurrence: UNTIL_RULE }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', recurrence: UNTIL_RULE }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    const [, eventId, changes] = updateEvent.mock.calls[0]!;
    expect(eventId).toBe('master');
    expect(changes.recurrence).toEqual(UNTIL_RULE);
    expect(changes.timezone).toBe('America/Toronto');
  });

  it('refuses a rule change aimed at one instance and points at the master', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master_20261109T140000Z', masterEventId: 'master' }));
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master_20261109T140000Z', recurrence: UNTIL_RULE },
      { getEvent, updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain("'master'");
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('sends the series start and end with a recurrence-only change, so Nylas gets a full when', async () => {
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master' }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', recurrence: UNTIL_RULE }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    const changes = updateEvent.mock.calls[0]![2];
    expect(changes.start).toBe('2026-11-02T14:00:00.000Z');
    expect(changes.end).toBe('2026-11-02T14:15:00.000Z');
  });

  it('keeps a caller-supplied start and derives the end from the series duration', async () => {
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master' }));
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master', start: '2026-11-09T14:30:00Z', recurrence: UNTIL_RULE },
      { updateEvent },
    );

    await new CalendarUpdateEventHandler().execute(ctx);

    const changes = updateEvent.mock.calls[0]![2];
    expect(changes.start).toBe('2026-11-09T14:30:00Z');
    expect(changes.end).toBe('2026-11-09T14:45:00.000Z');
  });

  it('names an unparseable start instead of failing with "Invalid time value"', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', start: 'tomorrow', recurrence: UNTIL_RULE }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/start "tomorrow" is not a valid date/);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses a recurrence change on an all-day event', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master', startTime: null, endTime: null, startDate: '2026-11-02', endDate: '2026-11-02' }));
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', recurrence: UNTIL_RULE }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses EXDATE lines and points at calendar-delete-event', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE:20261116T140000Z'] },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('calendar-delete-event');
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('checks a new start against the new weekly rule', async () => {
    const updateEvent = vi.fn();
    // 2026-11-02 (Monday) 9:00 AM Toronto, against a Tuesday rule.
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master', start: '2026-11-02T14:00:00Z', end: '2026-11-02T14:15:00Z', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('rejects malformed recurrence without calling Nylas', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', recurrence: 'weekly' }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('edits a single instance when no rule change is asked for', async () => {
    const getEvent = vi.fn();
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master_20261109T140000Z', masterEventId: 'master' }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master_20261109T140000Z', location: 'Office' }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(getEvent).not.toHaveBeenCalled();
    expect(updateEvent.mock.calls[0]![1]).toBe('master_20261109T140000Z');
  });
});

// Nylas rejects a `when` holding one bound, so a one-sided time change is
// completed from the event (#2824). The event runs 14:00–14:15Z on 2026-11-02.
describe('CalendarUpdateEventHandler -- one-sided time changes (#2824)', () => {
  it('keeps the current start when only the end changes', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', end: '2026-11-02T14:45:00Z' }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(getEvent).toHaveBeenCalledWith('cal-work', 'evt');
    const changes = updateEvent.mock.calls[0]![2];
    expect(changes.start).toBe('2026-11-02T14:00:00.000Z');
    expect(changes.end).toBe('2026-11-02T14:45:00Z');
    expect(changes.recurrence).toBeUndefined();
  });

  it('keeps the duration when only the start changes', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', start: '2026-11-03T16:00:00Z' }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    const changes = updateEvent.mock.calls[0]![2];
    expect(changes.start).toBe('2026-11-03T16:00:00Z');
    expect(changes.end).toBe('2026-11-03T16:15:00.000Z');
  });

  // A master's times are its first occurrence's: keeping that start under a later
  // end would stretch every occurrence across months.
  it('refuses an end-only change on a series master, naming its first start', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', end: '2026-12-07T09:30:00-05:00' }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('recurring series whose first occurrence starts 2026-11-02T09:00:00.000-05:00');
      expect(result.error).toContain('Pass both start and end');
    }
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses a start-only change on a series master, since it would move the whole series', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', start: '2026-11-03T16:00:00Z' }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('a new start alone cannot be applied');
      expect(result.error).toContain('Pass both start and end');
    }
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses an end-only change on a series master alongside a rule change too', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master', end: '2026-11-02T14:30:00Z', recurrence: UNTIL_RULE },
      { updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('recurring series whose first occurrence starts');
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('does not write when the call timed out during the read before the update', async () => {
    const updateEvent = vi.fn();
    const controller = new AbortController();
    const getEvent = vi.fn().mockImplementation(async () => {
      controller.abort();
      return makeEvent({ id: 'evt' });
    });
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', end: '2026-11-02T14:30:00Z' }, { getEvent, updateEvent });
    (ctx as { signal?: AbortSignal }).signal = controller.signal;

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('timed out');
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses an end-only change that adds a rule to a one-off event', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt' }));
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', end: '2026-11-09T09:15:00-05:00', recurrence: UNTIL_RULE },
      { getEvent, updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('a new end alone is ambiguous');
      expect(result.error).not.toContain('recurring series');
    }
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('says a rule change needs a timed start and end on a point-in-time event', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt', endTime: null }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', recurrence: UNTIL_RULE }, { getEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('recurring events need a timed start and end');
  });

  it('returns a safe read error, with no provider text or notify hint, when the event lookup fails', async () => {
    const getEvent = vi.fn().mockRejectedValue(new Error('timeout https://api.nylas.com/v3/grants/GRANT123/events'));
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', end: '2026-11-02T14:45:00Z', notifyAttendees: false },
      { getEvent, updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Could not read event');
      expect(result.error).not.toContain('GRANT123');
      expect(result.error).not.toContain('Microsoft');
    }
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('keeps an occurrence\'s own start when only its end changes', async () => {
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master_20261109T140000Z', masterEventId: 'master', startTime: 1794232800, endTime: 1794233700 }));
    const updateEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'master_20261109T140000Z' }));
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'master_20261109T140000Z', end: '2026-11-09T14:30:00Z' },
      { getEvent, updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(true);
    const changes = updateEvent.mock.calls[0]![2];
    expect(changes.start).toBe('2026-11-09T14:00:00.000Z');
    expect(changes.end).toBe('2026-11-09T14:30:00Z');
  });

  it('refuses an end that falls before the kept start, without calling Nylas', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', end: '2026-11-02T13:30:00Z' },
      { getEvent: vi.fn().mockResolvedValue(makeEvent({ id: 'evt' })), updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/end 2026-11-02T08:30:00\.000-05:00 is not after start 2026-11-02T09:00:00\.000-05:00/);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('refuses a caller-supplied end before the caller-supplied start, without reading or calling Nylas', async () => {
    const getEvent = vi.fn();
    const updateEvent = vi.fn();
    const ctx = makeCtx(
      { calendarId: 'cal-work', eventId: 'evt', start: '2026-11-02T15:00:00Z', end: '2026-11-02T15:00:00Z' },
      { getEvent, updateEvent },
    );

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('is not after start');
    expect(getEvent).not.toHaveBeenCalled();
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('asks for both times on an all-day event rather than guessing one', async () => {
    const updateEvent = vi.fn();
    const getEvent = vi.fn().mockResolvedValue(makeEvent({ id: 'evt', startTime: null, endTime: null, startDate: '2026-11-02', endDate: '2026-11-02' }));
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', end: '2026-11-02T17:00:00Z' }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/all-day event, so a timed start.*Pass both start and end/);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it('names an unparseable end before reading the event', async () => {
    const getEvent = vi.fn();
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'evt', end: 'half an hour later' }, { getEvent, updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/end "half an hour later" is not a valid date/);
    expect(getEvent).not.toHaveBeenCalled();
    expect(updateEvent).not.toHaveBeenCalled();
  });
});

describe('CalendarUpdateEventHandler -- undeclared inputs', () => {
  it('rejects an input the manifest does not declare, naming it, without updating', async () => {
    const updateEvent = vi.fn();
    const ctx = makeCtx({ calendarId: 'cal-work', eventId: 'master', repeat: 'weekly' }, { updateEvent });

    const result = await new CalendarUpdateEventHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain("'repeat'");
    expect(updateEvent).not.toHaveBeenCalled();
  });
});
