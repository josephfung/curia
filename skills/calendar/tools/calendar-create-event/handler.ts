// skills/calendar-create-event/handler.ts
//
// Creates a new calendar event. Checks the read-only flag from the calendar
// registry before attempting creation. If the calendar is unregistered,
// proceeds anyway — the Nylas API will enforce its own permissions.
//
// After a successful booking, performs self-release: the curia-hold events that
// overlap the new slot, and every other hold from the same offer, are deleted. This is
// a best-effort step that MUST NOT fail the booking — if anything goes wrong here, we
// warn and continue.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { parseEventVisibility, type CreateEventInput } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import { parseWritableAttendees } from '../../../../src/channels/calendar/attendee-input.js';
import { formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import { localizeEventTimes } from '../../../../src/channels/calendar/event-display.js';
import { HOLD_MAX_LEAD_DAYS } from '../../../../src/channels/calendar/holds.js';
import { releaseConversationHolds } from '../../../_shared/hold-release.js';
import { parseRecurrence } from '../../../../src/channels/calendar/recurrence-input.js';
import { parseConferencing } from '../../../../src/channels/calendar/conferencing-input.js';
import { undeclaredInputError } from '../../../../src/skills/_shared/undeclared-input-guard.js';
import {
  evidenceRecipients,
  evidenceVerdict,
  gateCalendarWrite,
  holdReleaseTargets,
  needsMailboxResult,
  readCalendarMailbox,
} from '../../../_shared/calendar-route.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { chosenAccountFields, readTopicMatches } from '../../../../src/principal-mailboxes/evidence.js';

const TOOL = 'calendar-create-event';

// Mirrors tool.json `inputs`. Anything else is refused rather than silently dropped (#2385).
const DECLARED_INPUTS = [
  'calendarId', 'title', 'start', 'end', 'description', 'location', 'attendees', 'conferencing', 'recurrence',
  'visibility', 'mailbox', 'topic_matches_account',
] as const;

/** How far either side of the booking the offer's other holds are looked for: the whole hold horizon, so no sibling is out of reach. */
const HOLD_SEARCH_PADDING_MS = HOLD_MAX_LEAD_DAYS * 24 * 60 * 60 * 1000;

/** The invite is already sent when cleanup starts, so it gets well under the manifest's 30 s timeout: a slow cleanup must not turn a booking into a failure. */
const HOLD_RELEASE_BUDGET_MS = 12_000;

/** Latest the cleanup may run, from the tool's start: the manifest's 30 s timeout less a margin, so a slow createEvent leaves cleanup less time, not the full budget. */
const HOLD_RELEASE_LATEST_MS = 25_000;

export class CalendarCreateEventHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const toolStartMs = Date.now();
    if (!ctx.calendarRouter) {
      return { success: false, error: 'Calendar not configured — Nylas credentials missing' };
    }

    const undeclared = undeclaredInputError(ctx.input, DECLARED_INPUTS);
    if (undeclared) return { success: false, error: undeclared };

    const { calendarId, title, start, end, description, location, attendees, conferencing, recurrence } = ctx.input as {
      calendarId?: string;
      title?: string;
      start?: string;
      end?: string;
      description?: string;
      location?: string;
      attendees?: unknown;
      conferencing?: unknown;
      recurrence?: unknown;
    };

    if (!calendarId || typeof calendarId !== 'string') {
      return { success: false, error: 'Missing required input: calendarId' };
    }
    if (!title || typeof title !== 'string') {
      return { success: false, error: 'Missing required input: title' };
    }
    if (!start || typeof start !== 'string') {
      return { success: false, error: 'Missing required input: start' };
    }
    if (!end || typeof end !== 'string') {
      return { success: false, error: 'Missing required input: end' };
    }
    if (isNaN(new Date(start).getTime())) {
      return { success: false, error: 'Invalid input: start is not a valid date' };
    }
    if (isNaN(new Date(end).getTime())) {
      return { success: false, error: 'Invalid input: end is not a valid date' };
    }
    if (new Date(end) <= new Date(start)) {
      return { success: false, error: 'Invalid input: end must be after start' };
    }
    let parsedAttendees: CreateEventInput['attendees'];
    if (attendees !== undefined) {
      const parsed = parseWritableAttendees(attendees);
      if (!parsed.ok) return { success: false, error: parsed.error };
      parsedAttendees = parsed.attendees;
    }
    let parsedRecurrence: string[] | undefined;
    if (recurrence !== undefined) {
      // A series needs a named timezone so occurrences keep their wall-clock time across DST.
      if (!ctx.timezone) {
        return { success: false, error: 'Cannot create a recurring event: no timezone is configured for Curia' };
      }
      const parsed = parseRecurrence(recurrence, { start, timezone: ctx.timezone });
      if (!parsed.ok) return { success: false, error: parsed.error };
      parsedRecurrence = parsed.recurrence;
    }
    let parsedConferencing: CreateEventInput['conferencing'];
    // null is an omitted optional here: a new event simply has no conferencing.
    if (conferencing !== undefined && conferencing !== null) {
      const parsed = parseConferencing(conferencing);
      if (!parsed.ok) return { success: false, error: parsed.error };
      parsedConferencing = parsed.conferencing;
    }
    const parsedVisibility = parseEventVisibility(ctx.input.visibility);
    if (!parsedVisibility.ok) return { success: false, error: parsedVisibility.error };

    const mailbox = readCalendarMailbox(ctx.input);
    if (!mailbox.ok) return { success: false, error: mailbox.error };

    try {
      // The mailbox the calendar belongs to (#2475); `primary` becomes its home calendar's ID.
      // With several mailboxes, an event on the principal's calendar needs a stated mailbox (it is
      // the account the invitation comes from), and that mailbox must own the calendar (D5).
      const gate = await gateCalendarWrite(ctx, TOOL, calendarId, mailbox.mailbox, { requireMailbox: true });
      if (gate.kind === 'error') return { success: false, error: gate.error };
      const attendeeAddresses = (parsedAttendees ?? []).map((a) => a.email);
      if (gate.kind === 'needs_mailbox') {
        return needsMailboxResult(ctx, TOOL, gate.mailboxes, evidenceRecipients(attendeeAddresses, gate.live));
      }
      const { client, calendarId: targetCalendarId, mailboxId } = gate.routed;

      // Read-only check: if the calendar is registered and marked read-only, refuse.
      // Unregistered calendars (null) proceed — Nylas enforces its own permissions.
      // Moved inside try so DB errors from resolveCalendar are caught with skill-level context.
      if (ctx.contactService) {
        const registry = await ctx.contactService.resolveCalendar(targetCalendarId);
        if (registry?.readOnly) {
          return { success: false, error: 'Calendar is read-only' };
        }
      }

      const eventData: CreateEventInput = { title, start, end };
      if (description) eventData.description = description;
      if (location) eventData.location = location;
      if (parsedAttendees) eventData.attendees = parsedAttendees;
      if (parsedConferencing) eventData.conferencing = parsedConferencing;
      if (parsedRecurrence) {
        eventData.recurrence = parsedRecurrence;
        eventData.timezone = ctx.timezone;
      }
      if (parsedVisibility.visibility) eventData.visibility = parsedVisibility.visibility;

      const event = await client.createEvent(targetCalendarId, eventData);
      ctx.log.info({ eventId: event.id, mailboxId }, 'Created calendar event');

      // Self-release (#2871): a real booking ends the offer, so every hold from the same
      // scheduling conversation goes, not only the one on this slot. The hold overlapping the
      // new event gives the conversation ref (see releaseConversationHolds). Best-effort: the
      // event is already created, so a failure is a warning, never a failed booking.
      const warnings: string[] = [];
      const startMs = new Date(start).getTime();
      const endMs = new Date(end).getTime();
      const cleanup = (async () => {
        // With several mailboxes a hold for this slot may sit on another account's home calendar
        // (D7): every live home calendar is searched. With one mailbox, only this calendar, as before.
        const release = await holdReleaseTargets(ctx, TOOL, gate.routed, gate.multi && gate.principal);
        const released = await releaseConversationHolds(ctx, TOOL, release.targets, {
          // The other slots of the same offer sit around this one, up to the hold horizon.
          start: new Date(startMs - HOLD_SEARCH_PADDING_MS).toISOString(),
          end: new Date(endMs + HOLD_SEARCH_PADDING_MS).toISOString(),
        }, {
          criteria: { startTime: Math.floor(startMs / 1000), endTime: Math.floor(endMs / 1000) },
          releaseOverlapping: true,
          anchorAttendees: attendeeAddresses,
        });
        return { releasedHolds: released.releasedHolds, warnings: [...release.warnings, ...released.releaseWarnings] };
      })();
      // The calendar listings and contact reads have no deadline of their own: a stalled one must
      // not run the tool past its timeout and turn a booking that sent its invite into a failure.
      const timeLeftMs = Math.max(0, Math.min(HOLD_RELEASE_BUDGET_MS, toolStartMs + HOLD_RELEASE_LATEST_MS - Date.now()));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const released = await Promise.race([
        cleanup,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeLeftMs); }),
      ]).finally(() => clearTimeout(timer));
      if (released === null) {
        // The cleanup keeps running unobserved; swallow its late rejection.
        cleanup.catch(() => undefined);
        ctx.log.warn({ eventId: event.id }, `${TOOL}: hold cleanup ran out of time`);
        warnings.push('Releasing this offer\'s other holds ran out of time, so some may still be on the calendar. The sweep will remove them.');
      } else {
        warnings.push(...released.warnings);
      }

      // With several mailboxes the result names the account and how the attendee evidence
      // bears on it (D5), so the agent can tell an obvious choice from one worth mentioning.
      // Evidence and topic that both agree drop the label and say not to name the account
      // (chosenAccountFields); otherwise the label stays.
      let account: Record<string, unknown> = {};
      if (gate.multi) {
        const label = gate.live.find((m) => m.id === mailboxId)?.label ?? null;
        const recipients = evidenceRecipients(attendeeAddresses, gate.live);
        account = recipients.length > 0
          ? chosenAccountFields(mailboxId, label, await evidenceVerdict(ctx, TOOL, mailboxId, recipients), readTopicMatches(ctx.input))
          : { mailbox: mailboxId, mailbox_label: label };
      }

      // Format timestamps in the user's local timezone so the confirmation matches
      // what calendar-list-events returns. toLocalIso handles null/invalid values internally.
      const tz = ctx.timezone;
      return {
        success: true,
        data: {
          event: localizeEventTimes(event, tz),
          displayTimezone: tz ? formatDisplayTimezone(tz, new Date()) : null,
          releasedHolds: released?.releasedHolds ?? [],
          ...account,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ ...grantSafeErrorFields(err) }, 'Failed to create event');
      return { success: false, error: `Failed to create event: ${message}` };
    }
  }
}
