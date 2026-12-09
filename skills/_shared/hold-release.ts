// skills/_shared/hold-release.ts
//
// Release every hold of one scheduling conversation once a meeting from it is booked
// (#1196, #2871). Shared by calendar-respond-to-invite (accepting an invite) and
// calendar-create-event (Curia sending the invite).
//
// The conversation is identified by an exact `source-ref` / `thread-ref` metadata match,
// recovered once across every calendar searched (recoverConversationRef): from the
// caller's criteria when a hold carries those refs, else from the hold overlapping the
// booked slot (the time anchor). With no ref, nothing is released by ref (#1196's
// safety rule): never by contact or subject alone.
//
// Best-effort: the booking already happened, so failures become warnings, never throws.

import type { ToolContext } from '../../src/skills/types.js';
import type { NylasCalendarEvent } from '../../src/channels/calendar/nylas-calendar-client.js';
import type { RoutedCalendar } from '../../src/channels/calendar/calendar-router.js';
import {
  eventsOverlap,
  findHoldsByConversationRef,
  holdHasAttendees,
  isHoldEvent,
  recoverConversationRef,
  type HoldMatchCriteria,
} from '../../src/channels/calendar/holds.js';
import { grantSafeErrorFields } from '../../src/principal-mailboxes/error-fields.js';

export interface ConversationHoldRelease {
  releasedHolds: string[];
  releaseWarnings: string[];
}

/**
 * List `window` on every target calendar, recover one conversation ref from all of them,
 * and delete that conversation's holds.
 *
 * @param opts.criteria         Refs and/or the booked slot's start/end (Unix seconds) to recover the ref from
 * @param opts.releaseOverlapping  Also delete holds overlapping criteria's slot that carry no ref
 *                              (calendar-create-event's behaviour before #2871)
 */
export async function releaseConversationHolds(
  ctx: ToolContext,
  tool: string,
  targets: RoutedCalendar[],
  window: { start: string; end: string },
  opts: { criteria: HoldMatchCriteria; releaseOverlapping?: boolean },
): Promise<ConversationHoldRelease> {
  const releasedHolds: string[] = [];
  const releaseWarnings: string[] = [];
  const { criteria } = opts;

  // Every calendar is listed first, and one conversation ref is recovered from all of them:
  // a ref recovered per calendar could anchor on a different overlapping hold on each, and
  // release holds of more than one conversation.
  const listed: Array<{ target: RoutedCalendar; events: NylasCalendarEvent[] }> = [];
  for (const target of targets) {
    try {
      listed.push({ target, events: await target.client.listEvents(target.calendarId, window.start, window.end) });
    } catch (err) {
      // The upstream reason stays in the warning (R78); the log is grant-safe.
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.warn({ ...grantSafeErrorFields(err), mailboxId: target.mailboxId }, `${tool}: failed to list holds for cleanup`);
      releaseWarnings.push(`Failed to list holds for cleanup: ${message}`);
    }
  }

  const ref = recoverConversationRef(listed.flatMap((l) => l.events), criteria);
  const overlapsSlot = (hold: NylasCalendarEvent): boolean =>
    typeof criteria.startTime === 'number' && typeof criteria.endTime === 'number' &&
    hold.startTime !== null && hold.endTime !== null &&
    eventsOverlap(criteria.startTime, criteria.endTime, hold.startTime, hold.endTime);

  let matched = 0;
  for (const { target, events } of listed) {
    const byRef = ref ? findHoldsByConversationRef(events, ref) : [];
    const overlapping = opts.releaseOverlapping ? events.filter((e) => isHoldEvent(e) && overlapsSlot(e)) : [];
    const matches = [...new Set([...byRef, ...overlapping])];
    matched += matches.length;
    for (const hold of matches) {
      if (holdHasAttendees(hold)) {
        // Deleting would email its attendees a cancellation; leave it for a person.
        releaseWarnings.push(`Hold ${hold.id} has attendees, so it was left in place to avoid emailing them a cancellation.`);
        ctx.log.warn({ mailboxId: target.mailboxId, holdId: hold.id }, `${tool}: matching hold has attendees, not releasing`);
        continue;
      }
      try {
        // No notify flag: no attendees to email, and Microsoft rejects false.
        await target.client.deleteEvent(target.calendarId, hold.id);
        releasedHolds.push(hold.id);
        ctx.log.info({ mailboxId: target.mailboxId, holdId: hold.id }, `${tool}: released conversation hold`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        releaseWarnings.push(`Failed to release hold ${hold.id}: ${message}`);
        ctx.log.warn({ ...grantSafeErrorFields(err), mailboxId: target.mailboxId, holdId: hold.id }, `${tool}: failed to release matching hold`);
      }
    }
  }
  if (matched === 0) {
    ctx.log.info(
      { calendarCount: targets.length, hasRef: ref !== null, window },
      `${tool}: no holds matched for release; orphans left to sweep`,
    );
  }
  return { releasedHolds, releaseWarnings };
}
