// timestamp.ts — centralized "timestamp" skill input type handling.
//
// Skills declare inputs as "timestamp" or "timestamp?" in their manifests.
// The ToolRegistry maps this to a string schema with the canonical description
// from describeTimestampInput(). The ExecutionLayer calls normalizeTimestamp()
// before invoking any handler, so handlers always receive UTC Z-suffix strings
// and never need to know Curia's timezone themselves.
//
// Why this matters: the server container runs in UTC with no TZ env var. If the
// LLM emits an offset-less ISO string like "2026-04-06T08:00:00", new Date()
// parses it as UTC midnight — four hours ahead of Toronto midnight in EDT.
// normalizeTimestamp() fixes this by treating offset-less strings as
// Curia's local time and converting to UTC before the handler sees them.

import { DateTime } from 'luxon';

/**
 * Description fragment injected into LLM tool schemas for `timestamp` inputs.
 * Tells the model what format to emit so normalization can handle the result.
 *
 * @param defaultZone  IANA timezone name (e.g. "America/Toronto")
 */
export function describeTimestampInput(defaultZone: string): string {
  return (
    `ISO 8601 datetime string. ` +
    `Prefer a UTC offset (e.g. "2026-04-06T08:00:00-04:00") for precision. ` +
    `If no offset is provided, the value is interpreted as local to Curia's timezone (${defaultZone}).`
  );
}

/**
 * Normalize an ISO string to a UTC Z-suffix string.
 *
 * Rules:
 * - Strings with an explicit offset ("+HH:MM", "-HH:MM") or "Z" are parsed
 *   offset-aware and converted to UTC.
 * - Offset-less strings (e.g. "2026-04-06T08:00:00") are interpreted as
 *   `defaultZone` local time via luxon (DST-safe), then converted to UTC.
 *
 * Returns a Z-suffix string (e.g. "2026-04-06T12:00:00.000Z") safe to pass
 * to new Date() or any skill handler expecting a UTC epoch.
 *
 * Throws if the input cannot be parsed as a valid datetime.
 *
 * @param iso          The raw ISO string from the LLM
 * @param defaultZone  IANA timezone name (e.g. "America/Toronto")
 */
export function normalizeTimestamp(iso: string, defaultZone: string): string {
  const trimmed = iso.trim();

  // Detect whether the string carries an explicit offset.
  // Matches: trailing Z/z, ±HH:MM, ±HHMM, or bare ±HH — but only when a time
  // component is present (requires T/t) to avoid false matches on date-only strings.
  const hasOffset =
    /[zZ]$/.test(trimmed) ||
    (/[+-]\d{2}(?::?\d{2})?$/.test(trimmed) && /[Tt]/.test(trimmed));

  if (hasOffset) {
    // Native Date rolls an impossible day ("2027-02-30") over into the next month,
    // so check the calendar date first, as the offset-less branch does via luxon.
    // Fail closed on anything without an ISO date (4-digit or expanded ±6-digit year):
    // a non-ISO form such as "Feb 30 2027 14:00 GMT+0000" would otherwise skip the check.
    const ymd = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (!ymd) {
      throw new Error(`Invalid timestamp: "${iso}" (not an ISO 8601 date)`);
    }
    if (!DateTime.utc(Number(ymd[1]), Number(ymd[2]), Number(ymd[3])).isValid) {
      throw new Error(`Invalid timestamp: "${iso}" (not a calendar date)`);
    }
    // Already offset-aware — parse normally and re-emit as UTC.
    const d = new Date(trimmed);
    if (isNaN(d.getTime())) {
      throw new Error(`Invalid timestamp: "${iso}"`);
    }
    return d.toISOString();
  }

  // Offset-less — interpret as defaultZone local time (DST-aware via luxon).
  const dt = DateTime.fromISO(trimmed, { zone: defaultZone });
  if (!dt.isValid) {
    throw new Error(`Invalid timestamp: "${iso}" (${dt.invalidReason ?? 'unknown reason'})`);
  }
  return dt.toUTC().toISO()!;
}

/**
 * 2100-01-01T00:00:00Z in Unix seconds. Past any real calendar booking, and far
 * below millisecond-scale epoch values (~1.7e12 in 2026) from API unit confusion.
 */
export const MAX_PLAUSIBLE_UNIX_SECONDS = 4_102_444_800;

/**
 * True when `unix` is a usable event timestamp: finite, after the Unix epoch,
 * and not past {@link MAX_PLAUSIBLE_UNIX_SECONDS}. Unix 0 (1970-01-01) and
 * negatives are never valid calendar times; NaN / Infinity are API corruption;
 * values in the 1e12 range are almost always milliseconds-as-seconds.
 */
export function isPlausibleUnixSeconds(unix: number): boolean {
  return Number.isFinite(unix) && unix > 0 && unix <= MAX_PLAUSIBLE_UNIX_SECONDS;
}

/**
 * Repair a free/busy slot against the queried window.
 *
 * Nylas only returns slots that overlap the queried range, so a single valid
 * endpoint is enough to keep the window busy: the corrupt side is clamped to
 * `rangeStart` / `rangeEnd`. Returns null only when neither endpoint is usable
 * (or the repaired range is empty) — dropping the slot in that case, rather
 * than inventing a 1970 bound (#370).
 */
export function repairQueriedUnixRange(
  startTime: number,
  endTime: number,
  rangeStart: number,
  rangeEnd: number,
): { start: number; end: number } | null {
  const startOk = isPlausibleUnixSeconds(startTime);
  const endOk = isPlausibleUnixSeconds(endTime);
  if (!startOk && !endOk) return null;
  const start = startOk ? startTime : rangeStart;
  const end = endOk ? endTime : rangeEnd;
  if (!isPlausibleUnixSeconds(start) || !isPlausibleUnixSeconds(end) || start >= end) {
    return null;
  }
  return { start, end };
}

/**
 * Convert Unix seconds to an ISO 8601 string in the given IANA timezone,
 * with the local UTC offset baked in.
 *
 * Returns null for null, non-finite, non-positive, or post-2100 inputs — these
 * are never valid event timestamps (Unix 0 = 1970; ~1e12 = milliseconds).
 *
 * When timezone is omitted, falls back to a UTC Z-suffix string via new Date().
 *
 * Example: toLocalIso(1775489400, 'America/Toronto') → "2026-04-06T11:30:00.000-04:00"
 *
 * This is the output-side complement to normalizeTimestamp() (which handles inputs).
 * The wall-clock digits in the returned string match the user's local time, so LLMs
 * read them correctly without needing to perform timezone arithmetic.
 *
 * @param unixSeconds  Unix epoch seconds (as returned by Nylas calendar API), or null
 * @param timezone     IANA timezone name (e.g. "America/Toronto"), or undefined for UTC
 */
export function toLocalIso(unixSeconds: number | null, timezone?: string): string | null {
  if (unixSeconds === null || !isPlausibleUnixSeconds(unixSeconds)) return null;
  if (!timezone) return new Date(unixSeconds * 1000).toISOString();
  const dt = DateTime.fromSeconds(unixSeconds, { zone: timezone });
  if (!dt.isValid) {
    throw new Error(`toLocalIso: invalid timezone "${timezone}" (${dt.invalidReason ?? 'unknown reason'})`);
  }
  return dt.toISO()!;
}

/**
 * Format a timezone label for inclusion in skill result data, so the LLM can
 * state which timezone event times are displayed in.
 *
 * Example: formatDisplayTimezone('America/Toronto', now) → "EDT (UTC-04:00)"
 *
 * @param timezone  IANA timezone name
 * @param now       Reference date for resolving DST abbreviation and offset
 */
export function formatDisplayTimezone(timezone: string, now: Date): string {
  const dt = DateTime.fromJSDate(now, { zone: timezone });
  if (!dt.isValid) {
    throw new Error(`formatDisplayTimezone: invalid timezone "${timezone}" (${dt.invalidReason ?? 'unknown reason'})`);
  }
  const abbr = dt.toFormat('ZZZZ');
  const sign = dt.offset >= 0 ? '+' : '-';
  const absMin = Math.abs(dt.offset);
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0');
  const mm = String(absMin % 60).padStart(2, '0');
  const offsetLabel = dt.offset === 0 ? 'UTC' : `UTC${sign}${hh}:${mm}`;
  // When abbr equals the offset string (some zones lack named abbreviations),
  // just return the offset to avoid redundancy like "UTC+05:30 (UTC+05:30)".
  if (abbr === dt.toFormat('ZZ') || abbr === offsetLabel) {
    return offsetLabel;
  }
  return `${abbr} (${offsetLabel})`;
}
