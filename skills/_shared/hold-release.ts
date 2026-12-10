// skills/_shared/hold-release.ts
//
// Release every hold of one scheduling conversation once a meeting from it is booked
// (#1196, #2871). Shared by calendar-respond-to-invite (accepting an invite) and
// calendar-create-event (Curia sending the invite); the listing and contact helpers are
// also used by calendar-holds-sweep.
//
// The conversation is identified by an exact `source-ref` / `thread-ref` metadata match,
// recovered once across every calendar searched (recoverConversationRef): from the
// caller's criteria when a hold carries those refs, else from the hold overlapping the
// booked slot (the time anchor). With no ref, nothing is released by ref (#1196's
// safety rule): never by contact or subject alone.
//
// Best-effort: the booking already happened, so failures become warnings, never throws.

import type { ToolContext } from '../../src/skills/types.js';
import { LIST_EVENTS_MAX_TOTAL, type NylasCalendarEvent } from '../../src/channels/calendar/nylas-calendar-client.js';
import type { RoutedCalendar } from '../../src/channels/calendar/calendar-router.js';
import {
  eventsOverlap,
  findHoldsByConversationRef,
  holdHasAttendees,
  isHoldAnchor,
  isHoldEvent,
  normalizeContactDomain,
  recoverConversationRef,
  type HoldMatchCriteria,
} from '../../src/channels/calendar/holds.js';
import { isNonOrgDomain } from '../../src/contacts/non-org-domains.js';
import { isUuid } from '../../src/util/uuid.js';
import { grantSafeErrorFields } from '../../src/principal-mailboxes/error-fields.js';

export interface ConversationHoldRelease {
  releasedHolds: string[];
  releaseWarnings: string[];
}

/**
 * List a calendar for hold work, as many events as one call may return. `complete` is false
 * when paging stopped early or the cap was reached: the listing's default (200) would
 * otherwise cut a busy calendar's window short without a word, and holds past the cut would
 * be silently missed.
 */
export async function listForHolds(
  target: RoutedCalendar,
  window: { start: string; end: string },
): Promise<{ events: NylasCalendarEvent[]; complete: boolean }> {
  let stoppedEarly = false;
  const events = await target.client.listEvents(target.calendarId, window.start, window.end, {
    limit: LIST_EVENTS_MAX_TOTAL,
    onIncomplete: () => { stoppedEarly = true; },
  });
  return { events, complete: !stoppedEarly && events.length < LIST_EVENTS_MAX_TOTAL };
}

/**
 * The email addresses of a hold's `contact-id`, lower-cased. An empty set when the hold has
 * no usable id or the contact has no email (callers then match by `contact-domain`); null
 * when the lookup failed, so callers match nothing rather than widen to the whole domain.
 */
export async function holdContactEmails(
  ctx: ToolContext,
  tool: string,
  hold: NylasCalendarEvent,
  cache: Map<string, Set<string> | null>,
): Promise<Set<string> | null> {
  const id = hold.metadata?.['contact-id'];
  if (!id || !isUuid(id) || !ctx.contactService) return new Set();
  if (cache.has(id)) return cache.get(id)!;
  let emails: Set<string> | null;
  try {
    const identities = await ctx.contactService.getIdentitiesForContact(id);
    emails = new Set(identities.filter((i) => i.channel === 'email').map((i) => i.channelIdentifier.trim().toLowerCase()));
  } catch (err) {
    // Fail closed: a hold whose contact cannot be read is matched by nothing, and waits for
    // the sweep's age limit, rather than matching anyone at its domain.
    ctx.log.warn({ ...grantSafeErrorFields(err), contactId: id, holdId: hold.id }, `${tool}: could not read the hold contact's addresses; not matching by contact`);
    emails = null;
  }
  cache.set(id, emails);
  return emails;
}

/**
 * The addresses of the principal's live mailboxes, lower-cased; null when they cannot be
 * listed (logged), so callers fail closed.
 */
async function principalAddresses(ctx: ToolContext, tool: string): Promise<string[] | null> {
  try {
    return (await ctx.calendarRouter!.liveMailboxes()).map((m) => m.address.trim().toLowerCase()).filter((a) => a !== '');
  } catch (err) {
    ctx.log.warn({ ...grantSafeErrorFields(err) }, `${tool}: could not list the mailboxes for the principal's addresses`);
    return null;
  }
}

/**
 * List `window` on every target calendar, recover one conversation ref from all of them,
 * and delete that conversation's holds.
 *
 * @param opts.criteria         Refs and/or the booked slot's start/end (Unix seconds) to recover the ref from
 * @param opts.releaseOverlapping  Also delete holds overlapping criteria's slot that carry no ref
 * @param opts.deadlineMs       Epoch ms after which no listing is awaited and no hold is deleted
 *                              (a warning says so), keeping the cleanup inside the tool's timeout
 * @param opts.anchorAttendees  When set, a hold overlapping the slot gives the conversation ref
 *                              only if its contact is among these addresses: a meeting booked
 *                              over another offer's hold releases that hold, not the offer
 */
export async function releaseConversationHolds(
  ctx: ToolContext,
  tool: string,
  targets: RoutedCalendar[],
  window: { start: string; end: string },
  opts: { criteria: HoldMatchCriteria; releaseOverlapping?: boolean; anchorAttendees?: readonly string[]; deadlineMs?: number },
): Promise<ConversationHoldRelease> {
  const releasedHolds: string[] = [];
  const releaseWarnings: string[] = [];
  const { criteria } = opts;

  // Every calendar is listed first, and one conversation ref is recovered from all of them:
  // a ref recovered per calendar could anchor on a different overlapping hold on each, and
  // release holds of more than one conversation.
  // The calendars are listed in parallel, each raced against the deadline (when one is set).
  const deadline = opts.deadlineMs;
  const timeLeft = (): number => (deadline === undefined ? Infinity : deadline - Date.now());
  const outcomes = await Promise.all(targets.map(async (target) => {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = listForHolds(target, window);
      const result = Number.isFinite(timeLeft())
        ? await Promise.race([
            pending,
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, timeLeft())); }),
          ]).finally(() => clearTimeout(timer))
        : await pending;
      if (result === null) {
        // The listing keeps running unobserved; swallow its late rejection.
        pending.catch(() => undefined);
        ctx.log.warn({ mailboxId: target.mailboxId }, `${tool}: hold listing ran out of time`);
        releaseWarnings.push(`Listing calendar ${target.calendarId} ran out of time, so holds from this offer may still be on it.`);
        return null;
      }
      if (!result.complete) {
        ctx.log.warn({ mailboxId: target.mailboxId, count: result.events.length }, `${tool}: hold listing incomplete`);
        releaseWarnings.push(`Not every event on calendar ${target.calendarId} could be listed, so some holds from this offer may still be on it.`);
      }
      return { target, events: result.events };
    } catch (err) {
      // The upstream reason stays in the warning, as in calendar-respond-to-invite (R78); the log is grant-safe.
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.warn({ ...grantSafeErrorFields(err), mailboxId: target.mailboxId }, `${tool}: failed to list holds for cleanup`);
      releaseWarnings.push(`Failed to list holds for cleanup: ${message}`);
      return null;
    }
  }));
  const listed: Array<{ target: RoutedCalendar; events: NylasCalendarEvent[] }> = outcomes.filter((o) => o !== null);

  const allEvents = listed.flatMap((l) => l.events);
  const overlapsSlot = (hold: NylasCalendarEvent): boolean =>
    typeof criteria.startTime === 'number' && typeof criteria.endTime === 'number' &&
    hold.startTime !== null && hold.endTime !== null &&
    eventsOverlap(criteria.startTime, criteria.endTime, hold.startTime, hold.endTime);

  let anchorPool = allEvents;
  if (opts.anchorAttendees) {
    const anchorAttendees = opts.anchorAttendees;
    const anchored: NylasCalendarEvent[] = [];
    const findAnchors = async (): Promise<void> => {
      const cache = new Map<string, Set<string> | null>();
      const own = await principalAddresses(ctx, tool);
      // The principal's own domain and webmail providers name no one organisation. When the
      // principal's mailboxes cannot be read, no domain anchors (fail closed).
      const sharedDomain = (d: string): boolean => own === null || isNonOrgDomain(d) || own.some((a) => normalizeContactDomain(a) === d);
      const attendees = anchorAttendees.filter((a) => !own?.includes(a.trim().toLowerCase()));
      for (const e of allEvents) {
        if (!isHoldEvent(e) || !overlapsSlot(e)) continue;
        const emails = await holdContactEmails(ctx, tool, e, cache);
        if (emails !== null && attendees.some((a) => isHoldAnchor(e, a, emails, sharedDomain))) anchored.push(e);
      }
    };
    // The mailbox and contact reads have no deadline of their own: raced against the cleanup
    // deadline so a stalled database cannot outlast the tool's timeout after the booking succeeded.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = findAnchors();
    const finished = Number.isFinite(timeLeft())
      ? await Promise.race([
          pending.then(() => true),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, timeLeft())); }),
        ]).finally(() => clearTimeout(timer))
      : await pending.then(() => true);
    if (!finished) {
      pending.catch(() => undefined);
      ctx.log.warn({}, `${tool}: hold anchor lookup ran out of time`);
      releaseWarnings.push('Looking up the offer\'s holds ran out of time, so holds from this offer may still be on the calendar. The sweep will remove them.');
    }
    // After a timeout the late lookup may still push; take a snapshot now.
    anchorPool = finished ? anchored : [...anchored];
  }
  const ref = recoverConversationRef(anchorPool, criteria);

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
      if (timeLeft() <= 0) {
        releaseWarnings.push(`Hold ${hold.id} was not released: cleanup ran out of time. The sweep will remove it.`);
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
