// skills/calendar-create-hold/handler.ts
//
// calendar-create-hold -- places a tentative busy HOLD (TBC) on a calendar slot
// while an offer is outstanding. The hold has no attendees so no invitations are
// sent, and it is tagged with curia-hold metadata so the holds-sweep can expire
// it automatically if the slot is never booked.
//
// Design decisions from the brief (calendar-holds spec §Layer 2 + §Autonomy):
//   - action_risk: medium (min score 70) -- lower than calendar-create-event (high/80)
//     because: no invitees, no notifications, reversible, auto-expires.
//   - Hold failures are NON-FATAL: a createEvent error returns success:true with
//     held:false so the caller's draft/offer still goes out.
//   - Toggle OFF path: if calendar_holds:enabled === 'false' in ConfigStore, skip
//     createEvent entirely and return held:false, reason:'holds disabled'.
//   - Default ON: null (never set) and 'true' are both treated as enabled.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { ConfigStore } from '../../../../src/memory/config-store.js';
import {
  buildHoldDescription,
  buildHoldMetadata,
  HOLD_MAX_AGE_DAYS,
  HOLD_MAX_LEAD_DAYS,
} from '../../../../src/channels/calendar/holds.js';
import { formatCurrentDate } from '../../../../src/time/time-context.js';
import { isValidTimezone } from '../../../../src/time/timezone-normalize.js';
import { isUuid } from '../../../../src/util/uuid.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import { PRIMARY_CALENDAR_ALIAS, type RoutedCalendar } from '../../../../src/channels/calendar/calendar-router.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import {
  evidenceRecipients,
  gateCalendarWrite,
  needsMailboxResult,
  readCalendarMailbox,
  routeCalendar,
} from '../../../_shared/calendar-route.js';

const TOOL = 'calendar-create-hold';

// The namespace / key where the holds toggle lives in the config store.
const HOLDS_NAMESPACE = 'calendar_holds';
const HOLDS_KEY = 'enabled';

export class CalendarCreateHoldHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    // Guard: the calendar router is required.
    if (!ctx.calendarRouter) {
      return { success: false, error: 'Calendar not configured -- Nylas credentials missing' };
    }

    // Extract and validate inputs.
    const { calendarId, start, end, subject, sourceRef, threadRef, contactId, contactDomain } = ctx.input as {
      calendarId?: string;
      start?: string;
      end?: string;
      subject?: string;
      sourceRef?: string;
      threadRef?: string;
      contactId?: string;
      contactDomain?: string;
    };

    if (!calendarId || typeof calendarId !== 'string') {
      return { success: false, error: 'Missing required input: calendarId' };
    }
    if (!start || typeof start !== 'string') {
      return { success: false, error: 'Missing required input: start' };
    }
    if (!end || typeof end !== 'string') {
      return { success: false, error: 'Missing required input: end' };
    }
    // Validate that both timestamps are parseable.
    if (isNaN(new Date(start).getTime())) {
      return { success: false, error: 'Invalid input: start is not a valid date' };
    }
    if (isNaN(new Date(end).getTime())) {
      return { success: false, error: 'Invalid input: end is not a valid date' };
    }
    // End must be strictly after start -- a zero-duration hold makes no sense.
    if (new Date(end) <= new Date(start)) {
      return { success: false, error: 'Invalid input: end must be after start' };
    }
    const mailbox = readCalendarMailbox(ctx.input);
    if (!mailbox.ok) return { success: false, error: mailbox.error };

    // Build the display string early so we can return it even on toggle-off / error paths.
    // toLocalIso converts Unix seconds to the user's timezone; formatDisplayTimezone labels it.
    const tz = ctx.timezone;
    const startUnix = Math.floor(new Date(start).getTime() / 1000);
    const endUnix = Math.floor(new Date(end).getTime() / 1000);
    // toLocalIso / formatDisplayTimezone throw on a malformed timezone. Guard them
    // so a bad ctx.timezone degrades to raw values rather than making the skill throw
    // (skills must return a ToolResult, never reject).
    let displayStart = start;
    let displayEnd = end;
    let tzLabel = 'UTC';
    try {
      displayStart = toLocalIso(startUnix, tz) ?? start;
      displayEnd = toLocalIso(endUnix, tz) ?? end;
      tzLabel = tz ? formatDisplayTimezone(tz, new Date()) : 'UTC';
    } catch (err) {
      ctx.log.warn({ err, tz }, 'calendar-create-hold: timezone formatting failed -- falling back to raw values');
    }
    // Format: "2026-06-25T10:30:00-04:00 -- 11:30:00-04:00 (EDT (UTC-04:00))"
    // This gives the LLM enough context to describe the slot to the user in natural language.
    const display = `${displayStart} -- ${displayEnd} (${tzLabel})`;

    // -- Toggle check --
    // Read the calendar_holds:enabled flag from the config store (KG-backed kv store).
    // ConfigStore.get() returns null when the key has never been written.
    // Default ON: null -> enabled, 'true' -> enabled, 'false' -> disabled.
    let holdsEnabled = true;
    if (ctx.entityMemory) {
      try {
        const store = new ConfigStore(ctx.entityMemory, ctx.log);
        const toggleValue = await store.get(HOLDS_NAMESPACE, HOLDS_KEY);
        // Only disable when explicitly set to the string 'false'.
        if (toggleValue === 'false') {
          holdsEnabled = false;
        }
      } catch (err) {
        // Config store read failure is non-fatal: proceed as if enabled.
        // Failing open (holding) is safer than failing closed (not holding).
        ctx.log.warn({ err }, 'calendar-create-hold: ConfigStore read failed -- proceeding with holds enabled');
      }
    }

    // The sweep looks HOLD_MAX_LEAD_DAYS ahead, so a hold placed further out would sit unseen
    // past its age limit (#2871). Non-fatal like any hold failure: the offer still goes out.
    const createdAt = new Date();
    if (new Date(start).getTime() > createdAt.getTime() + HOLD_MAX_LEAD_DAYS * 86_400_000) {
      ctx.log.info({ leadLimitDays: HOLD_MAX_LEAD_DAYS }, 'calendar-create-hold: slot beyond the hold lead limit, not held');
      return {
        success: true,
        data: {
          held: false,
          holdEventId: null,
          display,
          displayTimezone: tzLabel,
          reason: `slot is more than ${HOLD_MAX_LEAD_DAYS} days out; holds are placed only up to ${HOLD_MAX_LEAD_DAYS} days ahead`,
        },
      };
    }

    if (!holdsEnabled) {
      // Toggle is off -- return early without placing a hold.
      ctx.log.info('calendar-create-hold: holds disabled by toggle');
      return {
        success: true,
        data: {
          held: false,
          holdEventId: null,
          display,
          displayTimezone: tzLabel,
          reason: 'holds disabled',
        },
      };
    }

    // -- Place the hold --
    // Build metadata tagging this event as a Curia hold.
    const metadata = buildHoldMetadata({
      createdAtIso: createdAt.toISOString(),
      sourceRef,
      threadRef,
      subject,
      contactId,
      contactDomain,
    });

    // Hold title: always prefixed with 'HOLD (TBC):' so it's visually obvious on
    // the calendar that this is a provisional block, not a real commitment.
    const holdTitle = `HOLD (TBC): ${subject ?? 'tentative'}`;

    // -- Route to the calendar's mailbox (#2475) --
    // A route the caller can fix (needs_mailbox, an unknown mailbox) is a tool error naming what
    // to pass. Anything else (credentials unreadable) is a hold failure: non-fatal, as below.
    // With several mailboxes a hold on the principal's calendar needs a stated mailbox (the
    // account the meeting will belong to), and goes on that mailbox's home calendar, where
    // booking, accept and the sweep look for holds (D5, D7). With one mailbox: as before.
    // The same gate as calendar-create-event (M3); only the outage case differs: a hold failure
    // is non-fatal, so an error the caller cannot fix becomes held:false.
    const notHeld = (reason: string): ToolResult => ({
      success: true,
      data: { held: false, holdEventId: null, display, displayTimezone: tzLabel, reason },
    });
    const gate = await gateCalendarWrite(ctx, TOOL, calendarId, mailbox.mailbox, { requireMailbox: true });
    if (gate.kind === 'error') {
      if (gate.fixable) return { success: false, error: gate.error };
      ctx.log.error({ subject }, 'calendar-create-hold: calendar routing failed -- proceeding without hold');
      return notHeld(gate.error);
    }
    if (gate.kind === 'needs_mailbox') {
      const counterpart = typeof contactDomain === 'string' ? [contactDomain] : [];
      // A failure, not held:false (R102): nothing was placed and the caller must choose.
      return needsMailboxResult(ctx, TOOL, gate.mailboxes, evidenceRecipients(counterpart, gate.live), 'placed');
    }
    const multiMailbox = gate.multi;
    let routed: RoutedCalendar = gate.routed;
    // The chosen mailbox's home calendar: release and the sweep search home calendars.
    if (gate.principal) {
      const home = await routeCalendar(ctx, TOOL, PRIMARY_CALENDAR_ALIAS, routed.mailboxId);
      if (!home.ok) return home.fixable ? { success: false, error: home.error } : notHeld(home.error);
      routed = home.routed;
    }

    try {
      const event = await routed.client.createEvent(routed.calendarId, {
        title: holdTitle,
        start,
        end,
        busy: true,
        status: 'tentative',
        description: await this.describeHold(ctx, createdAt, { subject, sourceRef, threadRef, contactId }),
        // The description names the contact and carries internal refs: hide it from readers of a shared calendar.
        visibility: 'private',
        // Explicitly no attendees -- this prevents Nylas from sending invitations.
        // A hold is internal only; the invitee will get a real invite if the slot is accepted.
        metadata,
      });

      ctx.log.info({ holdEventId: event.id, subject, mailboxId: routed.mailboxId }, 'calendar-create-hold: placed hold');

      return {
        success: true,
        data: {
          held: true,
          holdEventId: event.id,
          display,
          displayTimezone: tzLabel,
          // With several mailboxes, say which account's calendar holds it (D5); single: as before.
          ...(multiMailbox ? { mailbox: routed.mailboxId, calendarId: routed.calendarId } : {}),
        },
      };
    } catch (err) {
      // Hold failure must never break the caller's draft/offer workflow.
      // Return success:true with held:false so the caller still proceeds.
      const reason = err instanceof Error ? err.message : String(err);
      ctx.log.error(
        { ...grantSafeErrorFields(err), subject, mailboxId: routed.mailboxId },
        'calendar-create-hold: failed to place hold -- proceeding without hold',
      );
      return {
        success: true,
        data: {
          held: false,
          holdEventId: null,
          display,
          displayTimezone: tzLabel,
          reason,
        },
      };
    }
  }

  /**
   * The hold's readable description (#2871): who it is for, the subject, when it goes on its
   * own, and the refs. Best-effort: an unreadable contact name leaves the name out.
   */
  private async describeHold(
    ctx: ToolContext,
    createdAt: Date,
    opts: { subject?: string; sourceRef?: string; threadRef?: string; contactId?: string },
  ): Promise<string> {
    let contactName: string | undefined;
    if (opts.contactId && isUuid(opts.contactId) && ctx.contactService) {
      try {
        contactName = (await ctx.contactService.getContact(opts.contactId))?.displayName || undefined;
      } catch (err) {
        ctx.log.warn({ ...grantSafeErrorFields(err) }, 'calendar-create-hold: could not read the contact name for the hold description');
      }
    }
    const zone = ctx.timezone && isValidTimezone(ctx.timezone) ? ctx.timezone : 'UTC';
    // The sweep deletes a hold older than the age limit, at its next run: one day past it at most.
    const releaseDate = formatCurrentDate(new Date(createdAt.getTime() + (HOLD_MAX_AGE_DAYS + 1) * 86_400_000), zone);
    return buildHoldDescription({ ...opts, contactName, releaseDate });
  }
}
