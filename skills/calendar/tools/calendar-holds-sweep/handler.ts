// skills/calendar-holds-sweep/handler.ts
//
// calendar-holds-sweep — recurring maintenance skill that deletes stale calendar holds.
//
// A "hold" is a tentative Nylas event tagged with metadata['curia-hold'] === 'true'.
// Holds are placed by calendar-create-hold to block a slot while an offer is outstanding.
// This skill sweeps them once they are no longer needed:
//
//   Stale condition 1: slot end is already in the past (the hold served its purpose or lapsed)
//   Stale condition 2: created-at age exceeds maxAgeDays (offer was never accepted, free the slot)
//   Booked elsewhere: a non-hold event with the hold's contact overlaps one of the offer's
//     holds (a counterpart invite accepted outside Curia, a meeting booked by hand); every
//     hold of that conversation goes (#2871)
//
// Design decisions:
//   - action_risk: "low" — this only deletes Curia's own internal holds (no attendees, no
//     notifications). It never touches real calendar events or sends any messages. Using
//     "high" (80) would silently stall cleanup when autonomy dips, which is worse than
//     the risk of the deletion itself.
//   - Per-event try/catch: one failing deleteEvent does not abort the rest of the sweep.
//     A transient Nylas error on one event should not cause the scheduler to retry the
//     entire run; we log failures and continue.
//   - Per-calendar try/catch: a revoked grant on one calendar doesn't prevent sweeping
//     the others. listEvents failures are logged and skipped.
//   - Never throws: skills always return { success, data/error }.
//   - nowMs input seam: the optional nowMs input allows tests to inject a fixed "now"
//     for deterministic staleness checks. In production, this input is always absent
//     and Date.now() is used. Do NOT set this in the scheduler payload.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import {
  extractConversationRef,
  holdHasAttendees,
  holdSharesConversationRef,
  HOLD_MAX_AGE_DAYS,
  HOLD_MAX_LEAD_DAYS,
  isHoldBookedElsewhere,
  isHoldEvent,
  isHoldStale,
  type ConversationRef,
} from '../../../../src/channels/calendar/holds.js';
import type { NylasCalendarEvent } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import { holdContactEmails, listForHolds } from '../../../_shared/hold-release.js';
import { isUnresolvedPlaceholder, unresolvedPlaceholderError } from '../../../../src/skills/_shared/placeholder-guard.js';
import { canonicalUuid, isUuid } from '../../../../src/util/uuid.js';
import { CalendarRouteError, type RoutedCalendar } from '../../../../src/channels/calendar/calendar-router.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { calendarRouteErrorMessage, readCalendarMailbox, settledHomeCalendars } from '../../../_shared/calendar-route.js';

// Sweep window: list events from 14 days in the past through HOLD_MAX_LEAD_DAYS ahead.
// The lookback into the past is critical for AC #6: Nylas filters out events that have
// already ended, so a forward-only window (timeMin=now) would never return holds whose
// slot has already elapsed — the "slot end in the past" staleness branch would never fire
// in production. By starting 14 days ago, we ensure past-slot holds are returned by
// listEvents and can be detected and deleted by isHoldStale condition 1.
// Forward, calendar-create-hold places no hold further out than HOLD_MAX_LEAD_DAYS, so every
// hold is in the window and the age limit applies however far out its slot is (#2871).
const SWEEP_LOOKBACK_DAYS = 14;

export class CalendarHoldsSweepHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    // Validate required inputs.
    const { contactId, maxAgeDays: maxAgeDaysInput, nowMs: nowMsInput } = ctx.input as {
      contactId?: string;
      maxAgeDays?: number;
      nowMs?: number;
    };

    if (!contactId || typeof contactId !== 'string') {
      return { success: false, error: 'Missing required input: contactId' };
    }

    // This skill's only caller is the daily cron in agents/calendar.yaml, whose payload
    // carried an uninterpolated `${principal_contact_id}` until #1800 — and there was no
    // UUID check here, so the token went straight to a uuid column as a Postgres parse
    // error. Name the template case explicitly; it is the one a model can act on.
    if (isUnresolvedPlaceholder(contactId)) {
      return { success: false, error: unresolvedPlaceholderError('contactId', contactId) };
    }
    // contactId reaches Postgres as a uuid column, where a non-UUID string is a parse
    // error rather than an empty result. Same check as calendar-list-events.
    if (!isUuid(contactId)) {
      return { success: false, error: `Invalid contactId — must be a UUID, got "${contactId}"` };
    }

    // Guard: the calendar router must be configured.
    const router = ctx.calendarRouter;
    if (!router) {
      return { success: false, error: 'Calendar not configured — Nylas credentials missing' };
    }
    const mailbox = readCalendarMailbox(ctx.input);
    if (!mailbox.ok) return { success: false, error: mailbox.error };
    // A bad mailbox is the caller's input error, checked once: per calendar it would fail every
    // calendar and still report success (a typo'd scheduled sweep would sweep nothing forever).
    if (mailbox.mailbox !== undefined) {
      try {
        await router.mailbox(mailbox.mailbox);
      } catch (err) {
        ctx.log.warn(err instanceof CalendarRouteError ? { code: err.code } : grantSafeErrorFields(err), 'calendar-holds-sweep: the mailbox input is not a live mailbox');
        return { success: false, error: calendarRouteErrorMessage(err) };
      }
    }

    // nowMs: UNDOCUMENTED test-only seam — not part of the skill's public contract and
    // NOT listed in tool.json. Tests inject it via ctx.input.nowMs for deterministic
    // staleness checks. In production this input is always absent; Date.now() is used.
    // nowUnix is seconds; isHoldStale takes seconds for the current time.
    const nowMs = typeof nowMsInput === 'number' ? nowMsInput : Date.now();
    const nowUnix = nowMs / 1000;

    // Convert maxAgeDays (days) to milliseconds for isHoldStale.
    // isHoldStale expects maxAgeMs in milliseconds — this is the critical unit conversion.
    const maxAgeDays = typeof maxAgeDaysInput === 'number' && maxAgeDaysInput > 0
      ? maxAgeDaysInput
      : HOLD_MAX_AGE_DAYS;
    const maxAgeMs = maxAgeDays * 86_400_000; // days → ms

    // timeMin reaches 14 days into the past so that holds whose slot has already elapsed
    // are included in the Nylas response (AC #6: "holds whose slot is past" must be swept).
    // timeMax reaches as far ahead as a hold can be placed.
    const windowStartMs = nowMs - SWEEP_LOOKBACK_DAYS * 86_400_000;
    const windowEndMs = nowMs + HOLD_MAX_LEAD_DAYS * 86_400_000;
    const windowStartIso = new Date(windowStartMs).toISOString();
    const windowEndIso = new Date(windowEndMs).toISOString();

    // Resolve the contact's registered calendars.
    // If contactService is absent, surface a clear error (should not happen given
    // the capabilities declaration, but guard defensively).
    if (!ctx.contactService) {
      return { success: false, error: 'contactService not available — cannot look up calendars' };
    }

    let calendars: Array<{ nylasCalendarId: string; principalMailboxId?: string | null }>;
    try {
      calendars = await ctx.contactService.getCalendarsForContact(contactId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, contactId }, 'calendar-holds-sweep: failed to resolve calendars');
      return { success: false, error: `Failed to resolve calendars: ${msg}` };
    }

    // Sweep counters.
    let scanned = 0;          // open curia-hold events examined (not ones given attendees)
    let expired = 0;          // holds successfully deleted
    let failed = 0;           // stale holds where deleteEvent threw (partial failure)
    let calendarErrors = 0;   // calendars whose listEvents threw / were skipped
    let releasedBooked = 0;   // holds deleted because their offer was booked elsewhere

    // Each calendar goes through its own mailbox (#2475); one that cannot be routed (its
    // mailbox removed, say) is skipped and counted like a calendar whose listing failed.
    // With a stated mailbox only failures of that mailbox's calendars count (M2): a sweep of one
    // account is not reported dirty because of another. A row with no mailbox could be any.
    const inScope = (mailboxId: string | null | undefined): boolean =>
      mailbox.mailbox === undefined || mailboxId === null || mailboxId === undefined || mailboxId === mailbox.mailbox;

    const targets: RoutedCalendar[] = [];
    // Mailboxes a registered row names that have been removed: they are no evidence of a second
    // live mailbox below (L2), and their rows' own route failures are already counted here.
    const removedMailboxIds = new Set<string>();
    for (const cal of calendars) {
      try {
        targets.push(await router.route(cal.nylasCalendarId, mailbox.mailbox));
      } catch (err) {
        ctx.log.error(
          err instanceof CalendarRouteError ? { code: err.code } : grantSafeErrorFields(err),
          'calendar-holds-sweep: could not route a calendar to its mailbox, skipping',
        );
        if (err instanceof CalendarRouteError && err.code === 'mailbox_removed' && cal.principalMailboxId) {
          removedMailboxIds.add(cal.principalMailboxId);
        }
        if (inScope(cal.principalMailboxId)) calendarErrors++;
      }
    }

    // With several mailboxes, holds sit on each mailbox's home calendar (D7), which need not be
    // registered (a grant's own primary is used until it is): the principal's sweep adds every
    // live home calendar it does not already cover. With one mailbox: the registered calendars
    // only, as before; a failed mailbox-list read there changes nothing (M2).
    let multi = false;
    // Canonical forms: an upper-case spelling of the principal's id is the principal (validated above).
    if ((canonicalUuid(contactId) ?? contactId) === router.principalContactId) {
      try {
        multi = (await router.liveMailboxes()).length > 1;
      } catch (err) {
        // A skipped home pass is counted when the install has several mailboxes, as far as the
        // registered calendars show (N2). With one mailbox this read did not exist before, so a
        // failure there changes nothing (M2).
        const seen = new Set<string>([
          ...targets.map((t) => t.mailboxId),
          ...calendars.flatMap((c) => (c.principalMailboxId && !removedMailboxIds.has(c.principalMailboxId) ? [c.principalMailboxId] : [])),
        ]);
        // A stated mailbox was validated live above, so the home pass would have covered its home
        // calendar whether or not a registry row names it: it counts toward "several mailboxes",
        // and the skipped pass is counted for it too.
        if (mailbox.mailbox !== undefined) seen.add(mailbox.mailbox);
        const counted = seen.size > 1;
        if (counted) calendarErrors++;
        ctx.log.error({ ...grantSafeErrorFields(err), counted }, 'calendar-holds-sweep: could not list the mailboxes; home pass skipped');
      }
    }
    if (multi) {
      // One mailbox's home calendar failing costs only that one (R84); each failure is counted.
      const homes = await settledHomeCalendars(ctx, 'calendar-holds-sweep');
      for (const home of homes.found) {
        const covered = targets.some((t) => t.mailboxId === home.mailboxId && t.calendarId.toLowerCase() === home.calendarId.toLowerCase());
        if (!covered) targets.push(home);
      }
      for (const f of homes.failures) {
        if (inScope(f.mailboxId)) calendarErrors++;
      }
    }

    // A stated mailbox sweeps that mailbox's calendars only.
    const sweep = mailbox.mailbox === undefined ? targets : targets.filter((t) => t.mailboxId === mailbox.mailbox);

    // Nothing to do if the contact has no calendars.
    if (sweep.length === 0 && calendarErrors === 0) {
      ctx.log.info({ contactId }, 'calendar-holds-sweep: no calendars registered, skipping');
      return { success: true, data: { scanned: 0, expired: 0, releasedBooked: 0, failed: 0, calendarErrors: 0 } };
    }

    // Every calendar is listed first: an offer booked elsewhere is found from any calendar's
    // events, and then all of that conversation's holds go, wherever they sit.
    // A failure on one calendar (revoked grant, temporary Nylas error) does not
    // prevent sweeping the others — we log and continue.
    const listed: Array<{ routed: RoutedCalendar; events: NylasCalendarEvent[] }> = [];
    for (const routed of sweep) {
      try {
        const { events, complete } = await listForHolds(routed, { start: windowStartIso, end: windowEndIso });
        if (!complete) {
          // Holds past the cut were not seen, so the run is not clean: counted like a failed listing.
          ctx.log.error({ mailboxId: routed.mailboxId, count: events.length }, 'calendar-holds-sweep: listing incomplete, later holds not swept');
          calendarErrors++;
        }
        listed.push({ routed, events });
      } catch (err) {
        // One calendar failed — log it, increment the counter, and move on to the next.
        ctx.log.error({ ...grantSafeErrorFields(err), mailboxId: routed.mailboxId }, 'calendar-holds-sweep: failed to list events for calendar, skipping');
        calendarErrors++;
      }
    }
    const allEvents = listed.flatMap((l) => l.events);

    // A hold with attendees was turned into the meeting itself. It is a meeting now, and
    // deleting it would email its attendees a cancellation, so the sweep leaves it alone and
    // does not count it as a hold.
    const isOpenHold = (e: NylasCalendarEvent): boolean => isHoldEvent(e) && !holdHasAttendees(e);

    // Offers booked some other way (#2871): a non-hold event overlapping one of the offer's
    // holds has the hold's contact among its attendees. All holds of that conversation go.
    // A contact whose addresses cannot be read matches nothing (null): its offer waits for the
    // age limit rather than being released by anyone at its domain.
    const contactEmails = new Map<string, Set<string> | null>();
    // The principal's own addresses never count as the contact (an offer to a colleague has the
    // principal's domain). Read once, on the first open hold.
    let own: Set<string> | null | undefined;
    const ownAddresses = async (): Promise<Set<string> | null> => {
      if (own === undefined) own = await this.ownAddresses(ctx, contactId);
      return own;
    };
    const bookedRefs: ConversationRef[] = [];
    const bookedIds = new Set<string>();
    for (const hold of allEvents) {
      if (!isOpenHold(hold)) continue;
      const emails = await holdContactEmails(ctx, 'calendar-holds-sweep', hold, contactEmails);
      if (emails === null) continue;
      const ownSet = await ownAddresses();
      // The principal's identity is unknown: skip booked-offer detection (age expiry still applies).
      if (ownSet === null) break;
      if (!isHoldBookedElsewhere(hold, allEvents, emails, ownSet)) continue;
      bookedIds.add(hold.id);
      const ref = extractConversationRef(hold);
      if (ref) bookedRefs.push(ref);
    }
    const isBooked = (hold: NylasCalendarEvent): boolean =>
      bookedIds.has(hold.id) || bookedRefs.some((ref) => holdSharesConversationRef(hold, ref));

    for (const { routed, events } of listed) {
      for (const event of events) {
        // Skip non-hold events (regular meetings, all-day events, etc.) and converted meetings.
        if (!isOpenHold(event)) {
          continue;
        }

        scanned++;

        // isHoldStale: returns true when slot end is in the past OR age exceeds maxAgeMs.
        // Note: nowUnix is seconds; maxAgeMs is milliseconds — matches isHoldStale's signature.
        const booked = isBooked(event);
        if (!booked && !isHoldStale(event, nowUnix, maxAgeMs)) {
          // Hold is fresh and its offer still open — leave it in place.
          continue;
        }

        // Stale or booked hold — attempt deletion.
        // Per-event try/catch: one failure must not abort the rest of the sweep.
        // The hold has no attendees, so the default delete emails nobody. Omit
        // notifyAttendees: Microsoft rejects notify_participants=false with a 400.
        try {
          await routed.client.deleteEvent(routed.calendarId, event.id);
          if (booked) releasedBooked++;
          else expired++;
          ctx.log.info({ mailboxId: routed.mailboxId, eventId: event.id, booked }, 'calendar-holds-sweep: deleted hold');
        } catch (err) {
          // Log and continue — the hold stays on calendar but the sweep succeeds overall.
          // Increment failed so callers can distinguish "nothing stale" from "deletes failed".
          failed++;
          ctx.log.error(
            { ...grantSafeErrorFields(err), mailboxId: routed.mailboxId, eventId: event.id, booked },
            'calendar-holds-sweep: failed to delete hold, continuing sweep',
          );
        }
      }
    }

    ctx.log.info({ contactId, scanned, expired, releasedBooked, failed, calendarErrors }, 'calendar-holds-sweep: sweep complete');
    return { success: true, data: { scanned, expired, releasedBooked, failed, calendarErrors } };
  }

  /**
   * The principal's addresses: the swept contact's email identities and every live mailbox.
   * Null when a source cannot be read (logged): an incomplete set would count the principal
   * as the contact and release a fresh offer's holds, which a later sweep cannot restore.
   */
  private async ownAddresses(ctx: ToolContext, contactId: string): Promise<Set<string> | null> {
    const own = new Set<string>();
    let complete = true;
    try {
      for (const i of await ctx.contactService!.getIdentitiesForContact(contactId)) {
        if (i.channel === 'email') own.add(i.channelIdentifier.trim().toLowerCase());
      }
    } catch (err) {
      ctx.log.warn({ ...grantSafeErrorFields(err) }, 'calendar-holds-sweep: could not read the principal\'s addresses');
      complete = false;
    }
    try {
      for (const m of await ctx.calendarRouter!.liveMailboxes()) {
        if (m.address.trim() !== '') own.add(m.address.trim().toLowerCase());
      }
    } catch (err) {
      ctx.log.warn({ ...grantSafeErrorFields(err) }, 'calendar-holds-sweep: could not list the mailboxes for the principal\'s addresses');
      complete = false;
    }
    return complete ? own : null;
  }
}
