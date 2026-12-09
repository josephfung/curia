// skills/calendar-update-event/handler.ts
//
// Updates an existing calendar event with partial field changes.
// Checks the read-only flag before attempting the update.
//
// Guest-list writes replace the entire attendee array (email + optional name).
// This Nylas tool does not set RSVP status; first-person RSVP is
// calendar-respond-to-invite (sendRsvp).

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { parseEventVisibility, type CreateEventInput } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import { isNylasBadRequest } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import {
  parseWritableAttendees,
  collectGuestListMismatches,
  guestListMismatchWarnings,
} from '../../../../src/channels/calendar/attendee-input.js';
import { formatDisplayTimezone, toLocalIso } from '../../../../src/time/timestamp.js';
import { localizeEventTimes } from '../../../../src/channels/calendar/event-display.js';
import { parseRecurrence } from '../../../../src/channels/calendar/recurrence-input.js';
import { parseConferencing } from '../../../../src/channels/calendar/conferencing-input.js';
import { undeclaredInputError } from '../../../../src/skills/_shared/undeclared-input-guard.js';
import { gateCalendarWrite, readCalendarMailbox } from '../../../_shared/calendar-route.js';
import { budgetExpired } from '../../../../src/util/call-budget.js';
import { holdHasAttendees, isHoldEvent } from '../../../../src/channels/calendar/holds.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';

// Mirrors tool.json `inputs`. Anything else is refused rather than silently dropped (#2385).
const DECLARED_INPUTS = [
  'calendarId', 'eventId', 'title', 'start', 'end', 'description', 'location', 'attendees',
  'conferencing', 'recurrence', 'visibility', 'notifyAttendees', 'mailbox',
] as const;

export class CalendarUpdateEventHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.calendarRouter) {
      return { success: false, error: 'Calendar not configured — Nylas credentials missing' };
    }

    const undeclared = undeclaredInputError(ctx.input, DECLARED_INPUTS);
    if (undeclared) return { success: false, error: undeclared };

    const { calendarId, eventId, title, start, end, description, location, attendees, conferencing, recurrence, notifyAttendees } = ctx.input as {
      calendarId?: string;
      eventId?: string;
      title?: string;
      start?: string;
      end?: string;
      description?: string;
      location?: string;
      attendees?: unknown;
      conferencing?: unknown;
      recurrence?: unknown;
      notifyAttendees?: unknown;
    };

    if (!calendarId || typeof calendarId !== 'string') {
      return { success: false, error: 'Missing required input: calendarId' };
    }
    if (!eventId || typeof eventId !== 'string') {
      return { success: false, error: 'Missing required input: eventId' };
    }
    if (notifyAttendees !== undefined && typeof notifyAttendees !== 'boolean') {
      return { success: false, error: 'Invalid input: notifyAttendees must be a boolean' };
    }

    const parsedVisibility = parseEventVisibility(ctx.input.visibility);
    if (!parsedVisibility.ok) return { success: false, error: parsedVisibility.error };

    const mailbox = readCalendarMailbox(ctx.input);
    if (!mailbox.ok) return { success: false, error: mailbox.error };

    try {
      // The mailbox the calendar belongs to (#2475); `primary` becomes its home calendar's ID.
      // A stated mailbox that does not own the calendar is refused (calendar_mailbox_mismatch),
      // never quietly overridden, so the agent never names the wrong account (SF-M1).
      const gate = await gateCalendarWrite(ctx, 'calendar-update-event', calendarId, mailbox.mailbox, { requireMailbox: false });
      if (gate.kind !== 'proceed') return { success: false, error: gate.kind === 'error' ? gate.error : 'needs_mailbox' };
      const { client, calendarId: targetCalendarId } = gate.routed;

      // Read-only check — moved inside try so DB errors from resolveCalendar are caught with skill-level context.
      if (ctx.contactService) {
        const registry = await ctx.contactService.resolveCalendar(targetCalendarId);
        if (registry?.readOnly) {
          return { success: false, error: 'Calendar is read-only' };
        }
      }

      const changes: Partial<CreateEventInput> = {};
      if (title !== undefined) changes.title = title;
      if (start !== undefined) {
        if (!start) return { success: false, error: 'Invalid input: start must be a non-empty string' };
        changes.start = start;
      }
      if (end !== undefined) {
        if (!end) return { success: false, error: 'Invalid input: end must be a non-empty string' };
        changes.end = end;
      }
      if (description !== undefined) changes.description = description;
      if (location !== undefined) changes.location = location;
      if (parsedVisibility.visibility) changes.visibility = parsedVisibility.visibility;
      if (attendees !== undefined) {
        const parsed = parseWritableAttendees(attendees);
        if (!parsed.ok) return { success: false, error: parsed.error };
        changes.attendees = parsed.attendees;
      }
      if (conferencing !== undefined) {
        const parsed = parseConferencing(conferencing);
        if (!parsed.ok) return { success: false, error: parsed.error };
        changes.conferencing = parsed.conferencing;
      }
      for (const [name, value] of [['start', changes.start], ['end', changes.end]] as const) {
        if (value !== undefined && Number.isNaN(Date.parse(value))) {
          return { success: false, error: `Invalid input: ${name} "${value}" is not a valid date` };
        }
      }

      // The event as it stands, read at most once and only by the checks that need it.
      type TargetRead = { ok: true; event: Awaited<ReturnType<typeof client.getEvent>> } | { ok: false; result: ToolResult };
      let targetRead: Promise<TargetRead> | undefined;
      const readTarget = (): Promise<TargetRead> => (targetRead ??= (async (): Promise<TargetRead> => {
        try {
          return { ok: true, event: await client.getEvent(targetCalendarId, eventId) };
        } catch (err) {
          // Read failed, so nothing was attempted: keep raw provider text (it can carry a
          // grant ID) out of the reply, and keep the update-only notify hint away from it.
          ctx.log.error({ ...grantSafeErrorFields(err), eventId }, 'Failed to read event before update');
          return { ok: false, result: { success: false, error: `Could not read event '${eventId}' before updating it. Nothing was changed.` } };
        }
      })());

      // Visibility is a series-level setting on Google: set on one occurrence, a more
      // restrictive value spreads to the master and every occurrence, and a less
      // restrictive one is silently ignored (both verified live on PR #2938). Either
      // way the occurrence-only change the agent asked for does not happen, so refuse
      // and name the master, as the rule path below does.
      if (changes.visibility) {
        const read = await readTarget();
        if (!read.ok) return read.result;
        if (read.event.masterEventId) {
          return {
            success: false,
            error: `Event '${eventId}' is one occurrence of a recurring series, and visibility applies to the whole series. To change it, pass the master event id '${read.event.masterEventId}' as eventId. Nothing was changed.`,
          };
        }
      }

      // A hold given attendees becomes the real meeting but keeps its hold tag, so the sweep,
      // the offer's release and meeting-debrief all keep treating it as a hold, and the offer's
      // other holds are never released (#2871). Booking goes through calendar-create-event,
      // which releases this hold and the rest of the offer.
      if (changes.attendees && changes.attendees.length > 0) {
        const read = await readTarget();
        if (!read.ok) return read.result;
        // A hold that already has attendees is a meeting from before #2871: its guest list may change.
        if (isHoldEvent(read.event) && !holdHasAttendees(read.event)) {
          return {
            success: false,
            error: `Event '${eventId}' is a Curia hold (HOLD (TBC)), not a meeting, so attendees are not added to it. To book this slot, create the meeting with calendar-create-event: it removes this hold and the other holds from the same offer. Nothing was changed.`,
          };
        }
      }

      // Nylas accepts a timespan `when` only whole (both times), so a one-sided time
      // change is completed from the event as it stands (#2824). A rule change needs
      // the whole `when` too, even when neither time changes.
      const oneSided = (changes.start === undefined) !== (changes.end === undefined);
      if (oneSided || recurrence !== undefined) {
        let shape: string[] | undefined;
        if (recurrence !== undefined) {
          if (!ctx.timezone) {
            return { success: false, error: 'Cannot change a recurrence rule: no timezone is configured for Curia' };
          }
          // Validate shape first so a malformed rule costs no Nylas call.
          const parsedShape = parseRecurrence(recurrence, { timezone: ctx.timezone });
          if (!parsedShape.ok) return { success: false, error: parsedShape.error };
          shape = parsedShape.recurrence;
          // An update replaces the series' rule lines, and nothing here confirms an
          // EXDATE/RDATE took effect. Cancelling one occurrence is a delete by its id.
          if (shape.some((line) => !line.startsWith('RRULE:'))) {
            return {
              success: false,
              error: 'On update, recurrence takes the RRULE line only. To cancel one occurrence, use calendar-delete-event with that occurrence\'s id. Nothing was changed.',
            };
          }
        }
        const read = await readTarget();
        if (!read.ok) return read.result;
        const target = read.event;
        // The rule lives on the series master. An instance id here would at best
        // detach that one occurrence, so refuse and name the master instead.
        if (shape && target.masterEventId) {
          return {
            success: false,
            error: `Event '${eventId}' is one occurrence of a recurring series. Change the rule on the series by passing its master event id '${target.masterEventId}' as eventId. Nothing was changed.`,
          };
        }
        if (target.startTime === null || target.endTime === null) {
          const kind = target.startDate !== null ? 'an all-day event' : 'a point-in-time event with no end';
          return {
            success: false,
            error: shape
              ? `Event '${eventId}' is ${kind}; recurring events need a timed start and end. Nothing was changed.`
              : `Event '${eventId}' is ${kind}, so a timed ${changes.start === undefined ? 'start' : 'end'} cannot be taken from it. Pass both start and end. Nothing was changed.`,
          };
        }
        // A series master's times are its first occurrence's: a new end alone would
        // stretch every occurrence from that first date, and a new start alone would
        // re-anchor the whole series. Agents get master ids from calendar-list-events,
        // so refuse any one-sided change on a master unless this call also carries a
        // rule (the start-plus-rule path). The same holds for end-only on a one-off
        // event that is being given a rule in this call.
        const oneSidedOnMaster = target.recurrence && !shape;
        const endOnlyWithRule = changes.start === undefined && shape;
        if (oneSided && (oneSidedOnMaster || endOnlyWithRule)) {
          if (target.recurrence) {
            const firstStart = toLocalIso(target.startTime, ctx.timezone) ?? new Date(target.startTime * 1000).toISOString();
            return {
              success: false,
              error: `Event '${eventId}' is a recurring series whose first occurrence starts ${firstStart}, so a new ${changes.start === undefined ? 'end' : 'start'} alone cannot be applied to it. Pass both start and end for the series, or use one occurrence's own id to change only that occurrence. Nothing was changed.`,
            };
          }
          return {
            success: false,
            error: `Event '${eventId}' is being given a recurrence rule, and a new end alone is ambiguous there. Pass both start and end. Nothing was changed.`,
          };
        }
        // A new end keeps the current start (shorten/extend); a new start keeps the duration (move).
        if (changes.start === undefined && changes.end === undefined) {
          changes.start = new Date(target.startTime * 1000).toISOString();
          changes.end = new Date(target.endTime * 1000).toISOString();
        } else if (changes.end === undefined) {
          const durationMs = (target.endTime - target.startTime) * 1000;
          changes.end = new Date(Date.parse(changes.start!) + durationMs).toISOString();
        } else if (changes.start === undefined) {
          changes.start = new Date(target.startTime * 1000).toISOString();
        }
      }

      if (changes.start !== undefined && changes.end !== undefined && Date.parse(changes.end) <= Date.parse(changes.start)) {
        // The start may have come from the event, so show both in the principal's zone.
        const local = (iso: string) => toLocalIso(Date.parse(iso) / 1000, ctx.timezone) ?? iso;
        return {
          success: false,
          error: `Invalid time range: end ${local(changes.end)} is not after start ${local(changes.start)}. Nothing was changed.`,
        };
      }

      if (recurrence !== undefined) {
        // Check the rule against the start the series will have after this write.
        // ctx.timezone was checked above, before the rule's shape was parsed.
        const parsed = parseRecurrence(recurrence, { start: changes.start, timezone: ctx.timezone! });
        if (!parsed.ok) return { success: false, error: parsed.error };
        changes.recurrence = parsed.recurrence;
        changes.timezone = ctx.timezone!;
      }

      // Guard against silent no-ops — require at least one field to update.
      if (Object.keys(changes).length === 0) {
        return { success: false, error: 'No fields provided to update — at least one of title, start, end, description, location, attendees, conferencing, recurrence, or visibility is required' };
      }

      // The read above can outlast the tool's timeout, which the agent has then been
      // told about; a write now would move the event and email attendees after that.
      if (budgetExpired(ctx)) {
        return { success: false, error: 'The call timed out before the update was sent. Nothing was changed.' };
      }

      const event = await client.updateEvent(
        targetCalendarId,
        eventId,
        changes,
        notifyAttendees,
      );

      const warnings: string[] = [];
      if (changes.attendees) {
        const { missing, extra } = collectGuestListMismatches(changes.attendees, event.participants);
        warnings.push(...guestListMismatchWarnings(missing, extra));
        if (missing.length > 0 || extra.length > 0) {
          ctx.log.warn(
            { eventId, missingCount: missing.length, extraCount: extra.length },
            'calendar-update-event: provider guest list did not match the request',
          );
        }
      }
      // The provider can keep a different value than the one sent (Google ignores a
      // less restrictive visibility on a series occurrence), so report what it stored.
      if (changes.visibility && event.visibility && event.visibility !== changes.visibility) {
        ctx.log.warn({ eventId, requested: changes.visibility, stored: event.visibility }, 'calendar-update-event: provider kept a different visibility');
        warnings.push(`The calendar did not apply visibility '${changes.visibility}': the event's visibility is still '${event.visibility}'.`);
      }
      if (notifyAttendees === false) {
        warnings.push(
          'notifyAttendees=false is honoured by Google Calendar; iCloud ignores it and still emails attendees.',
        );
      }

      ctx.log.info({ eventId }, 'Updated calendar event');
      // Format timestamps in the user's local timezone so the confirmation matches
      // what calendar-list-events returns. toLocalIso handles null/invalid values internally.
      const tz = ctx.timezone;
      return {
        success: true,
        data: {
          event: localizeEventTimes(event, tz),
          displayTimezone: tz ? formatDisplayTimezone(tz, new Date()) : null,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ ...grantSafeErrorFields(err), eventId }, 'Failed to update event');
      // Microsoft rejects notify_participants=false with a 400. Say so, rather than
      // let the agent retry silently or drop the flag and email attendees unasked.
      // Only a 400 proves nothing changed; a timeout or 5xx leaves the outcome unknown.
      const hint = notifyAttendees === false && isNylasBadRequest(err)
        ? ' Microsoft calendars reject notifyAttendees=false. The event was not changed; ask the principal before retrying with attendees notified.'
        : '';
      return { success: false, error: `Failed to update event: ${message}${hint}` };
    }
  }
}
