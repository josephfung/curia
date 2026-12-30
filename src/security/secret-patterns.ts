// secret-patterns.ts — shared credential-shape regexes for redaction / blocking.
//
// Single source of truth for patterns that match known secret *formats*
// (Anthropic/OpenAI keys, AWS access keys, Bearer JWTs, long hex tokens).
// Callers that need mutable /g regexes should use {@link createSecretPatterns}
// so concurrent scans do not share lastIndex state.
//
// Policy for what to *do* with a match (block vs redact vs skip) stays at the
// call site — outbound-filter blocks, sanitize/archive redact.

/** Broad catch for 32+ lowercase-hex runs. Over-matches dash-less UUIDs, git
 *  blob SHAs, and other high-entropy hex the user may legitimately paste —
 *  accepted for lossy redaction paths; do not "tighten" without an explicit
 *  allowlist strategy.
 *
 *  Allowlist (#3012): Google secondary calendar IDs,
 *  `c_<32+ hex>@group.calendar.google.com`, are exempt. A calendar ID is an
 *  identifier, not a credential — reading or writing the calendar still needs
 *  the account's grant — and masking it left the model holding a literal
 *  `c_[REDACTED]@…` it could not pass to the next calendar tool (and several
 *  calendars masked to the same string). Accepted trade-off: a hex secret
 *  wrapped in exactly this shape is no longer masked. The match is kept strict
 *  so that is the only shape that escapes: the run must be preceded by `c_`
 *  with no alphanumeric before it, followed immediately by exactly
 *  `@group.calendar.google.com`, and not by a longer domain
 *  (`….google.com.evil.example`, or one continuing into a non-ASCII label,
 *  also after a fullwidth or ideographic dot). Continuations are classified by
 *  Unicode letter, number or mark (\p{L}\p{N}\p{M}, so `ℓ` counts), which
 *  leaves punctuation, quotes, ellipses and a directly adjacent emoji as
 *  sentence ends. A symbol or emoji label after a dot (`.🍕.ws`, `.🇺🇸.ws`),
 *  or an emoji run followed by a dot and a label (`🍕.ws`), is a hostname and
 *  continues it. Anything else stays redacted.
 *
 *  Backtracking stays linear: the left boundary only admits a match at the
 *  start of a hex run, the right boundary only at its end, and the exemption
 *  lookaround runs once per run. outbound-filter.ts keeps a deliberate copy of
 *  this rule; keep the two in step (a test checks they agree). */
export const GENERIC_LONG_HEX_PATTERN_SOURCE =
  '(?<![a-zA-Z0-9])[a-f0-9]{32,}(?![a-zA-Z0-9])' +
  // Not a Google calendar ID: `c_` + this run + the exact calendar domain.
  '(?!(?<=(?<![a-zA-Z0-9])c_[a-f0-9]{32,})@group\\.calendar\\.google\\.com(?![\\p{L}\\p{N}\\p{M}.\\-\\uff0e\\uff61\\u3002]*[\\p{L}\\p{N}\\p{M}]|[.\\-\\uff0e\\uff61\\u3002]+[\\p{Extended_Pictographic}\\p{S}\\p{Regional_Indicator}]|[\\p{Extended_Pictographic}\\p{S}\\p{Regional_Indicator}]+[.\\-\\uff0e\\uff61\\u3002]+[\\p{L}\\p{N}\\p{M}\\p{Extended_Pictographic}\\p{S}\\p{Regional_Indicator}]))';

/** Pattern sources in match-precedence order (more specific first). */
export const SECRET_PATTERN_SOURCES: readonly string[] = [
  'sk-ant-[a-zA-Z0-9\\-_]{20,}',
  'sk-[a-zA-Z0-9]{20,}',
  'AKIA[0-9A-Z]{16}',
  'Bearer\\s+[A-Za-z0-9\\-_=]+\\.[A-Za-z0-9\\-_=]+\\.[A-Za-z0-9\\-_.+/=]*',
  GENERIC_LONG_HEX_PATTERN_SOURCE,
];

/** Fresh `/g` RegExp instances — safe to reuse within a single synchronous scan. */
export function createSecretPatterns(options?: {
  /** When true, omit the broad long-hex catch (capability-token opt-out). */
  skipGenericLongHex?: boolean;
}): RegExp[] {
  const sources = options?.skipGenericLongHex
    ? SECRET_PATTERN_SOURCES.filter((s) => s !== GENERIC_LONG_HEX_PATTERN_SOURCE)
    : SECRET_PATTERN_SOURCES;
  // `u`: the calendar-ID exemption classifies continuations by code point
  // (\p{L}), so an astral emoji is not mistaken for a letter's surrogate half.
  return sources.map((source) => new RegExp(source, 'gu'));
}
