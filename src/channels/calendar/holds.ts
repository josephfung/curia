// src/channels/calendar/holds.ts
//
// Shared pure-function helpers for calendar hold management.
// These are used by the calendar-create-hold skill (placing holds) and the
// holds-sweep skill (expiring stale holds).
//
// IMPORTANT: This module must remain pure -- no I/O, no async, no imports
// from the DB or Nylas layers. It operates only on plain values so it can be
// tested without mocks and imported by any layer that needs to identify holds.

import { isNonOrgDomain } from '../../contacts/non-org-domains.js';

// The metadata key that marks a Nylas event as a Curia hold.
// Stored as a string 'true' because Nylas metadata values must be strings.
export const CURIA_HOLD_KEY = 'curia-hold';

/** Days an unbooked hold stays before the sweep releases it (its default `maxAgeDays`). */
export const HOLD_MAX_AGE_DAYS = 7;

/**
 * How far ahead a hold may be placed. The sweep lists this far forward, so every hold
 * Curia places is in its window and the age limit applies however far out the slot is.
 */
export const HOLD_MAX_LEAD_DAYS = 60;

const HOLD_TITLE_PREFIX_RE = /^hold\s*\(tbc\)\s*:\s*/i;
const REPLY_PREFIX_RE = /^(re|fw|fwd)\s*:\s*/i;
const METADATA_VALUE_MAX = 1024;

// ---------------------------------------------------------------------------
// buildHoldMetadata
// ---------------------------------------------------------------------------

/**
 * Build the Nylas metadata map to attach to a hold event.
 *
 * Always includes:
 *   - curia-hold: 'true'   — identifies the event as a Curia hold
 *   - created-at: ISO 8601 — when the hold was placed (for staleness checks)
 *
 * Optionally includes:
 *   - source-ref           — originating message ID or task ref (for traceability)
 *
 * @param opts.createdAtIso  ISO 8601 creation timestamp (e.g. new Date().toISOString())
 * @param opts.sourceRef     Optional originating ref (message ID, task ref, etc.)
 */
export function buildHoldMetadata(opts: {
  sourceRef?: string;
  threadRef?: string;
  subject?: string;
  contactId?: string;
  contactDomain?: string;
  createdAtIso: string;
}): Record<string, string> {
  const base: Record<string, string> = {
    [CURIA_HOLD_KEY]: 'true',
    'created-at': opts.createdAtIso,
  };
  // Only include source-ref when provided -- keeps the metadata map minimal
  if (opts.sourceRef) {
    base['source-ref'] = sanitizeMetadataValue(opts.sourceRef);
  }
  if (opts.threadRef) {
    base['thread-ref'] = sanitizeMetadataValue(opts.threadRef);
  }
  if (opts.subject) {
    base.subject = sanitizeMetadataValue(opts.subject);
  }
  if (opts.contactId) {
    base['contact-id'] = sanitizeMetadataValue(opts.contactId);
  }
  const contactDomain = normalizeContactDomain(opts.contactDomain);
  if (contactDomain) {
    base['contact-domain'] = contactDomain;
  }
  return base;
}

/**
 * The readable description put on a hold, so the principal (and an agent reading
 * calendar-list-events) can see why it exists and when it goes. Release logic never
 * reads it: matching uses metadata only (#1196).
 *
 * @param opts.releaseDate  The automatic release date, already formatted as the principal's local date
 */
export function buildHoldDescription(opts: {
  contactName?: string;
  subject?: string;
  releaseDate: string;
  sourceRef?: string;
  threadRef?: string;
}): string {
  const to = opts.contactName ? ` to ${opts.contactName}` : '';
  const about = opts.subject ? ` for "${opts.subject}"` : '';
  const lines = [
    `Tentative hold placed by Curia while offering times${to}${about}.`,
    `Released automatically when one of the offered times is booked, or on ${opts.releaseDate} if none is.`,
  ];
  const refs = [
    opts.sourceRef ? opts.sourceRef : null,
    opts.threadRef ? `thread ${opts.threadRef}` : null,
  ].filter((r): r is string => r !== null);
  if (refs.length > 0) lines.push(`Curia ref: ${refs.join(' · ')}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// isHoldEvent
// ---------------------------------------------------------------------------

/**
 * Return true when a calendar event was placed by Curia as a hold.
 *
 * Checks for the sentinel metadata key 'curia-hold' === 'true'. Events
 * without metadata (new contacts' calendars, externally created events) always
 * return false, making this safe to call on any event shape.
 *
 * @param e  Any object with an optional metadata bag (matches NylasCalendarEvent shape)
 */
export function isHoldEvent(e: { metadata?: Record<string, string> | null }): boolean {
  // Use optional chaining so null/undefined metadata both fall through to false.
  return e.metadata?.[CURIA_HOLD_KEY] === 'true';
}

/**
 * Return true when a hold carries participants. Curia creates holds without
 * attendees, but calendar-update-event can add some later. Release paths
 * delete holds with the provider's default notify setting (Microsoft rejects
 * notify_participants=false), so a hold with attendees would email them a
 * cancellation. Callers skip and report these instead.
 */
export function holdHasAttendees(e: { participants?: readonly unknown[] | null }): boolean {
  return (e.participants?.length ?? 0) > 0;
}

export interface HoldMatchCriteria {
  subject?: string;
  contactDomain?: string;
  contactId?: string;
  sourceRef?: string;
  threadRef?: string;
  startTime?: number;
  endTime?: number;
}

export interface HoldMatchResult<T> {
  hold: T;
  score: number;
  reasons: string[];
}

export interface HoldLike {
  title?: string;
  startTime: number | null;
  endTime: number | null;
  metadata?: Record<string, string> | null;
}

/** Conversation identity recovered from hold metadata or agent criteria. */
export interface ConversationRef {
  sourceRef?: string;
  threadRef?: string;
  /** Read from a hold that has a thread-ref but no source-ref: it matches only holds with no source-ref either. */
  fromSourcelessHold?: boolean;
}

export function normalizeContactDomain(value?: string): string | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return null;
  const domain = trimmed.includes('@') ? trimmed.split('@').pop() : trimmed;
  if (!domain) return null;
  const normalized = domain.replace(/^mailto:/, '').replace(/^[\s.]+|[\s.]+$/g, '');
  return normalized.includes('.') ? normalized : null;
}

export function normalizeSchedulingSubject(subject?: string): string {
  let normalized = subject?.trim().toLowerCase() ?? '';
  while (REPLY_PREFIX_RE.test(normalized)) {
    normalized = normalized.replace(REPLY_PREFIX_RE, '');
  }
  normalized = normalized.replace(HOLD_TITLE_PREFIX_RE, '');
  return normalized
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchHoldCandidate<T extends HoldLike>(
  hold: T,
  criteria: HoldMatchCriteria,
): HoldMatchResult<T> | null {
  if (!isHoldEvent(hold)) return null;

  const reasons: string[] = [];
  let score = 0;

  const exactSourceRef = metadataEquals(hold, 'source-ref', criteria.sourceRef);
  const exactThreadRef = metadataEquals(hold, 'thread-ref', criteria.threadRef);
  if (exactSourceRef) {
    score += 100;
    reasons.push('source-ref');
  }
  if (exactThreadRef) {
    score += 70;
    reasons.push('thread-ref');
  }

  const requestedDomain = normalizeContactDomain(criteria.contactDomain);
  const holdDomain = normalizeContactDomain(hold.metadata?.['contact-domain']);
  if (requestedDomain && holdDomain) {
    if (requestedDomain === holdDomain) {
      score += 45;
      reasons.push('contact-domain');
    } else if (!exactSourceRef && !exactThreadRef) {
      return null;
    }
  }

  if (criteria.contactId && hold.metadata?.['contact-id'] === criteria.contactId) {
    score += 40;
    reasons.push('contact-id');
  }

  const requestedSubject = normalizeSchedulingSubject(criteria.subject);
  const holdSubject = normalizeSchedulingSubject(hold.metadata?.subject ?? hold.title);
  if (requestedSubject && holdSubject) {
    if (requestedSubject === holdSubject) {
      score += 45;
      reasons.push('subject-exact');
    } else if (requestedSubject.includes(holdSubject) || holdSubject.includes(requestedSubject)) {
      score += 38;
      reasons.push('subject-contained');
    } else {
      const similarity = tokenSimilarity(requestedSubject, holdSubject);
      if (similarity >= 0.5) {
        score += Math.round(similarity * 35);
        reasons.push(`subject-similar:${similarity.toFixed(2)}`);
      }
    }
  }

  if (
    typeof criteria.startTime === 'number' &&
    typeof criteria.endTime === 'number' &&
    hold.startTime !== null &&
    hold.endTime !== null &&
    eventsOverlap(criteria.startTime, criteria.endTime, hold.startTime, hold.endTime)
  ) {
    score += 20;
    reasons.push('time-overlap');
  }

  return score > 0 ? { hold, score, reasons } : null;
}

/**
 * Return true when a hold shares the recovered conversation ref via an exact
 * `source-ref` or `thread-ref` metadata match. When both the ref and the hold carry a
 * `source-ref`, that is the offer's identity and decides alone: two offers in one email
 * thread share a `thread-ref` but not a `source-ref`. A ref that names a `source-ref`
 * matches only holds carrying that same one: a hold with none may belong to another offer
 * in the thread, so it is left for the sweep (fail closed). A ref with no `source-ref`
 * (the caller knows only the thread) matches by `thread-ref`. A ref read from a hold that
 * has no `source-ref` (`fromSourcelessHold`) matches only holds that have none either: a hold
 * carrying its own `source-ref` is known to belong to a different offer in the thread.
 */
export function holdSharesConversationRef(hold: HoldLike, ref: ConversationRef): boolean {
  if (!isHoldEvent(hold)) return false;
  const holdSource = hold.metadata?.['source-ref'];
  if (ref.sourceRef) return holdSource === ref.sourceRef;
  if (ref.fromSourcelessHold && holdSource) return false;
  if (ref.threadRef && hold.metadata?.['thread-ref'] === ref.threadRef) return true;
  return false;
}

/**
 * Read `source-ref` / `thread-ref` from a hold's metadata.
 */
export function extractConversationRef(hold: HoldLike): ConversationRef | null {
  if (!isHoldEvent(hold)) return null;
  const sourceRef = hold.metadata?.['source-ref'];
  const threadRef = hold.metadata?.['thread-ref'];
  if (!sourceRef && !threadRef) return null;
  return sourceRef ? { sourceRef, threadRef } : { threadRef, fromSourcelessHold: true };
}

/**
 * Recover the authoritative conversation ref for hold release.
 *
 * 1. Use `source-ref` / `thread-ref` from criteria when any hold shares them.
 * 2. Otherwise anchor by time-overlap: find a hold overlapping the accepted slot
 *    and read that hold's stored refs.
 * 3. Return null when no ref can be recovered (no release).
 */
export function recoverConversationRef(
  holds: HoldLike[],
  criteria: HoldMatchCriteria,
): ConversationRef | null {
  const holdEvents = holds.filter(isHoldEvent);
  const criteriaRef: ConversationRef = {
    sourceRef: criteria.sourceRef,
    threadRef: criteria.threadRef,
  };

  if (criteriaRef.sourceRef || criteriaRef.threadRef) {
    const hasMatchingHold = holdEvents.some((hold) => holdSharesConversationRef(hold, criteriaRef));
    if (hasMatchingHold) {
      return criteriaRef;
    }
  }

  if (
    typeof criteria.startTime === 'number' &&
    typeof criteria.endTime === 'number'
  ) {
    for (const hold of holdEvents) {
      if (hold.startTime === null || hold.endTime === null) continue;
      if (!eventsOverlap(criteria.startTime, criteria.endTime, hold.startTime, hold.endTime)) {
        continue;
      }
      const anchoredRef = extractConversationRef(hold);
      if (anchoredRef) return anchoredRef;
    }
  }

  return null;
}

/**
 * Return all holds belonging to the same scheduling conversation.
 * Requires a recovered conversation ref — never matches on contact-domain or
 * subject alone.
 */
export function findHoldsByConversationRef<T extends HoldLike>(
  holds: T[],
  ref: ConversationRef,
): T[] {
  return holds.filter((hold) => holdSharesConversationRef(hold, ref));
}

/**
 * Find holds to release after accepting an invite. Recovers the conversation
 * ref from criteria and/or time-overlap anchor, then returns all holds sharing
 * that ref. Returns an empty array when no ref can be recovered.
 */
export function findHoldsForConversationRelease<T extends HoldLike>(
  events: T[],
  criteria: HoldMatchCriteria,
): T[] {
  const ref = recoverConversationRef(events, criteria);
  if (!ref) return [];
  return findHoldsByConversationRef(events, ref);
}

export interface ParticipantLike {
  email?: string | null;
  status?: string | null;
}

/**
 * Return true when the offer this hold belongs to was booked some other way: a
 * non-hold event overlaps the hold and has the hold's contact among its attendees.
 * Covers a counterpart's invite accepted outside Curia and a meeting booked by hand.
 *
 * The contact is matched by `contactEmails` (the addresses of the hold's `contact-id`)
 * when there are any, else by the hold's `contact-domain`. With neither, nothing
 * matches. An attendee who declined does not count, nor does one of `ownAddresses` (the
 * principal's): for an offer to a colleague the domain is the principal's own, and the
 * principal attends nearly every event on their calendar.
 *
 * Only a meeting the principal is committed to counts: one of `ownAddresses` organised it
 * or accepted it, or it names neither an organizer nor the principal (their own entry), as
 * calendar-list-events judges attendance. An unanswered invite from outside, naming the
 * contact, does not release the offer.
 */
export function isHoldBookedElsewhere(
  hold: HoldLike,
  events: ReadonlyArray<HoldLike & { organizerEmail?: string | null; status?: string | null; participants?: readonly ParticipantLike[] | null }>,
  contactEmails: ReadonlySet<string>,
  ownAddresses: ReadonlySet<string> = new Set(),
): boolean {
  if (!isHoldEvent(hold) || hold.startTime === null || hold.endTime === null) return false;
  return events.some((e) => {
    if (isHoldEvent(e) || e.status === 'cancelled' || e.startTime === null || e.endTime === null) return false;
    if (!eventsOverlap(hold.startTime!, hold.endTime!, e.startTime, e.endTime)) return false;
    const organizer = e.organizerEmail?.trim().toLowerCase();
    const own = (e.participants ?? []).filter((p) => ownAddresses.has(p.email?.trim().toLowerCase() ?? ''));
    const committed = (organizer !== undefined && organizer !== '' && ownAddresses.has(organizer))
      || own.some((p) => p.status === 'yes')
      || (!organizer && own.length === 0);
    if (!committed) return false;
    // The counterpart may be listed only as the organizer (providers normalise it apart from
    // the participants), so the organizer is matched like an attendee who has not declined.
    const counterparts = [
      ...(organizer ? [{ email: organizer, status: null as string | null | undefined }] : []),
      ...(e.participants ?? []),
    ];
    return counterparts.some((p) => {
      const email = p.email?.trim().toLowerCase();
      return Boolean(email) && p.status !== 'no' && !ownAddresses.has(email!) && isHoldContact(hold, email!, contactEmails);
    });
  });
}

/**
 * Return true when `email` is the hold's contact: one of `contactEmails` (the addresses of
 * the hold's `contact-id`) when there are any, else an address at the hold's
 * `contact-domain`. With neither, nothing is.
 */
export function isHoldContact(
  hold: HoldLike,
  email: string,
  contactEmails: ReadonlySet<string>,
  sharedDomain: (domain: string) => boolean = isNonOrgDomain,
): boolean {
  const address = email.trim().toLowerCase();
  if (contactEmails.size > 0) return contactEmails.has(address);
  // A domain-only hold matches by organisation, so a webmail or otherwise shared domain
  // (which names no one organisation) never matches.
  const domain = normalizeContactDomain(hold.metadata?.['contact-domain']);
  return domain !== null && !sharedDomain(domain) && normalizeContactDomain(address) === domain;
}

/**
 * Return true when `email` anchors the hold's conversation to a booked meeting: the hold's
 * contact, or someone at the contact's organisation (an assistant's offer is held for the
 * assistant, while the executive they book for is the invitee). The organisation is the
 * hold's `contact-domain` and the domains of the contact's own addresses. A domain for which
 * `sharedDomain` is true (the principal's own, a webmail provider) names no one organisation,
 * so it never anchors.
 */
export function isHoldAnchor(
  hold: HoldLike,
  email: string,
  contactEmails: ReadonlySet<string>,
  sharedDomain: (domain: string) => boolean,
): boolean {
  if (isHoldContact(hold, email, contactEmails, sharedDomain)) return true;
  const domain = normalizeContactDomain(email);
  if (domain === null || sharedDomain(domain)) return false;
  const holdDomains = [hold.metadata?.['contact-domain'], ...contactEmails].map((v) => normalizeContactDomain(v));
  return holdDomains.includes(domain);
}

export function findMatchingHolds<T extends HoldLike>(
  events: T[],
  criteria: HoldMatchCriteria,
  minScore = 75,
): Array<HoldMatchResult<T>> {
  return events
    .map((event) => matchHoldCandidate(event, criteria))
    .filter((match): match is HoldMatchResult<T> => match !== null && match.score >= minScore)
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// eventsOverlap
// ---------------------------------------------------------------------------

/**
 * Return true when two half-open time intervals [aStart, aEnd) and [bStart, bEnd)
 * overlap -- that is, they share at least one instant.
 *
 * CRITICAL: touching edges do NOT constitute an overlap.
 *   - A slot ending at 11:00 and one starting at 11:00 are adjacent, not overlapping.
 *   - This matches calendar semantics: back-to-back meetings don't conflict.
 *
 * Uses strict inequalities: aStart < bEnd && aEnd > bStart.
 * All parameters are Unix seconds (integers or floats).
 *
 * @param aStart  Start of interval A (Unix seconds, inclusive)
 * @param aEnd    End of interval A (Unix seconds, exclusive)
 * @param bStart  Start of interval B (Unix seconds, inclusive)
 * @param bEnd    End of interval B (Unix seconds, exclusive)
 */
export function eventsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  // Standard open-interval overlap test.
  // Equivalent to: NOT (A ends before B starts OR B ends before A starts).
  return aStart < bEnd && aEnd > bStart;
}

function metadataEquals(e: { metadata?: Record<string, string> | null }, key: string, value?: string): boolean {
  return Boolean(value && e.metadata?.[key] === value);
}

function sanitizeMetadataValue(value: string): string {
  return value.trim().slice(0, METADATA_VALUE_MAX);
}

function tokenSimilarity(left: string, right: string): number {
  const leftTokens = new Set(left.split(' ').filter(Boolean));
  const rightTokens = new Set(right.split(' ').filter(Boolean));
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection++;
  }
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return union === 0 ? 0 : intersection / union;
}

// ---------------------------------------------------------------------------
// isHoldStale
// ---------------------------------------------------------------------------

/**
 * Return true when a hold event should be swept (deleted) because it is no
 * longer useful.
 *
 * A hold is stale when EITHER of these conditions is true:
 *   1. The slot has already ended (endTime <= nowUnix) — there's nothing to
 *      protect anymore; a real event either booked it or the slot lapsed.
 *   2. The hold was placed more than maxAgeMs milliseconds ago — a hold that
 *      lingers for days suggests the corresponding offer was never accepted and
 *      the slot should be freed.
 *
 * If the created-at timestamp is missing from metadata (corrupt or legacy hold),
 * we cannot verify freshness and treat the hold conservatively as stale so the
 * sweep removes it.
 *
 * @param e          Event object with endTime (Unix seconds) and optional metadata
 * @param nowUnix    Current time as Unix seconds (injectable for testing)
 * @param maxAgeMs   Maximum age in milliseconds before the hold is swept
 */
export function isHoldStale(
  e: { endTime: number | null; metadata?: Record<string, string> | null },
  nowUnix: number,
  maxAgeMs: number,
): boolean {
  // Condition 1: slot end is in the past (or null -- treat null as stale)
  if (e.endTime === null || e.endTime <= nowUnix) {
    return true;
  }

  // Condition 2: hold age exceeds the cap
  const createdAtStr = e.metadata?.['created-at'];
  if (!createdAtStr) {
    // Cannot determine age -- treat conservatively as stale
    return true;
  }
  const createdAtMs = new Date(createdAtStr).getTime();
  if (isNaN(createdAtMs)) {
    // Unparseable timestamp -- treat as stale
    return true;
  }
  const ageMs = nowUnix * 1000 - createdAtMs;
  // Stale only when age is STRICTLY greater than the cap.
  // A hold created exactly maxAgeMs ago is still within budget.
  return ageMs > maxAgeMs;
}
