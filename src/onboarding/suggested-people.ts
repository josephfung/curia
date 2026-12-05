// suggested-people.ts — who the first conversation asks the principal about (#2862).
//
// The same people the deep dive's contact backfill would create, in its order: the busiest
// two-way person correspondents, then the recurring-meeting attendees. Minus the principal's
// and Curia's own addresses, room resources, and anyone the principal has already answered
// about, capped so the conversation asks about a handful at a time.
//
// Display names come from mail headers, so any sender chose them: they are cleaned here and the
// tool manifest labels them as outsider-supplied text.

import { backfillCandidates } from './deep-dive/backfill.js';
import type { HistorySummary } from './deep-dive/history-summary.js';
import { normaliseAddress } from './deep-dive/summary-util.js';

export type SuggestedPerson = {
  email: string;
  /** The display name from email headers, cleaned; null when there is none. Outsider-supplied. */
  name: string | null;
  source: 'email' | 'meetings';
};

/** How many people the conversation asks about in one go. */
export const SUGGESTED_PEOPLE_MAX = 5;
/** Longest display name kept. */
export const SUGGESTED_NAME_MAX = 80;

/** Control and invisible format characters (newlines, tabs, NUL, bidi marks, zero-width joiners). */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu;

/**
 * A display name safe to show: control characters become spaces, whitespace runs collapse to one
 * space, the result is trimmed and capped at SUGGESTED_NAME_MAX characters. Nothing is rewritten
 * beyond that; empty is null.
 */
export function cleanDisplayName(raw: string): string | null {
  const collapsed = raw.replace(CONTROL_OR_FORMAT, ' ').replace(/\s+/g, ' ').trim();
  // By code point, so the cap never cuts a surrogate pair in half.
  const capped = [...collapsed].slice(0, SUGGESTED_NAME_MAX).join('').trim();
  return capped === '' ? null : capped;
}

/** Longest address kept (the SMTP path limit). */
const EMAIL_MAX = 254;
/**
 * A plain address: one `@`, a non-empty local part, and a domain with a dot in it. No whitespace,
 * double quotes, backticks, angle brackets, or control and format characters, since the address
 * comes from mail headers and reaches the model as is. A single quote stays: o'brien@x.com is real.
 */
const PLAIN_ADDRESS = /^[^\s"`<>@\p{Cc}\p{Cf}]+@[^\s"`<>@\p{Cc}\p{Cf}.]+(?:\.[^\s"`<>@\p{Cc}\p{Cf}.]+)+$/u;

/** Whether an outsider-supplied address is safe to show. A shape check, not an RFC parser. */
export function isPlainAddress(email: string): boolean {
  return email.length <= EMAIL_MAX && PLAIN_ADDRESS.test(email);
}

export function suggestPeople(
  summary: HistorySummary,
  officeAddresses: readonly string[],
  answered: readonly string[],
  limit: number = SUGGESTED_PEOPLE_MAX,
): SuggestedPerson[] {
  const done = new Set(answered.map(normaliseAddress));
  return backfillCandidates(summary, officeAddresses)
    .filter((c) => isPlainAddress(c.email) && !done.has(normaliseAddress(c.email)))
    .slice(0, limit)
    .map((c) => ({
      email: c.email,
      name: cleanDisplayName(c.name),
      source: c.source === 'email_participant' ? 'email' : 'meetings',
    }));
}
