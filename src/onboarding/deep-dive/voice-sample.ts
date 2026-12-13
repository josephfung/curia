// voice-sample.ts — which sent messages make the writing-voice sample, and how their bodies are
// cleaned (#2362). Shared by the scan (which fetches only the chosen bodies) and `summarise`.
import { htmlToPlainText, type NylasMessageSummary } from '../../channels/email/ceo-nylas-client.js';
import { VOICE_PRE_AI_CUTOFF } from './limits.js';
import { compareStrings, normaliseAddress } from './summary-util.js';

/** Longest voice-sample body kept, in characters, after HTML and quoted text are stripped. */
export const VOICE_BODY_MAX_CHARS = 2000;

/** A forward: subject starts `Fwd:`, `Fw:` or `FW:` (any case). */
export function isForward(subject: string): boolean {
  return /^\s*fwd?\s*:/i.test(subject);
}

/** The first recipient (To, then Cc) who is not the principal; '' when there is none. */
export function firstOutsideRecipient(
  msg: Pick<NylasMessageSummary, 'to' | 'cc'>,
  principal: ReadonlySet<string>,
): string {
  for (const p of [...msg.to, ...msg.cc]) {
    const email = normaliseAddress(p.email);
    if (email !== '' && !principal.has(email)) return email;
  }
  return '';
}

/**
 * Up to `n` of the principal's sent messages for the voice sample. Forwards (mostly someone
 * else's words) and mail to no one but the principal are skipped. One message per distinct
 * first recipient, then the remaining messages, up to `n`. `newest` (the default) walks the
 * newest mail first; `oldest` walks the oldest first, for the pre-AI fallback.
 */
export function pickVoiceCandidates<T extends NylasMessageSummary>(
  sent: readonly T[],
  principal: ReadonlySet<string>,
  n: number,
  order: 'newest' | 'oldest' = 'newest',
): T[] {
  const sign = order === 'oldest' ? 1 : -1;
  const eligible = sent
    .filter((m) => !isForward(m.subject) && firstOutsideRecipient(m, principal) !== '')
    .sort((a, b) => sign * (a.date - b.date) || compareStrings(a.id, b.id));
  const seenIds = new Set<string>();
  const unique: T[] = [];
  for (const m of eligible) {
    if (seenIds.has(m.id)) continue;
    seenIds.add(m.id);
    unique.push(m);
  }
  const seenRecipients = new Set<string>();
  const first: T[] = [];
  const rest: T[] = [];
  for (const m of unique) {
    const to = firstOutsideRecipient(m, principal);
    if (seenRecipients.has(to)) {
      rest.push(m);
    } else {
      seenRecipients.add(to);
      first.push(m);
    }
  }
  return [...first, ...rest].slice(0, Math.max(0, n));
}

/**
 * The voice sample, preferring mail from before `VOICE_PRE_AI_CUTOFF`.
 * When any of `sent` is that old, the sample is the newest of it — closest to how the
 * principal writes now, still from before AI writing tools. Forwards and self-only mail in
 * that era do not fall through to later mail. When nothing is that old, the sample is the
 * oldest mail in `sent` instead. Same recipient spread as `pickVoiceCandidates`.
 */
export function pickPreAiVoiceSample<T extends NylasMessageSummary>(
  sent: readonly T[],
  principal: ReadonlySet<string>,
  n: number,
): T[] {
  const before = sent.filter((m) => m.date < VOICE_PRE_AI_CUTOFF);
  if (before.length > 0) return pickVoiceCandidates(before, principal, n);
  return pickVoiceCandidates(sent, principal, n, 'oldest');
}

/** Longest line checked as a reply header. Lines are other people's text, so the checks below are
 *  plain string tests plus regexes on a short tail, never a wildcard over the whole line. Still well
 *  past the old 300-character cap, so a long sender name or address list cannot slip a quote through. */
const MAX_HEADER_LINE = 1000;

/** A reply header in a common language: the line before the quoted message. */
function isReplyHeader(line: string): boolean {
  if (line.length > MAX_HEADER_LINE || !line.endsWith(':')) return false;
  const lower = line.toLowerCase();
  const tail = lower.slice(-300);
  // EN: "On Mon, Jul 1, 2024 at 9:00 AM Bob <bob@example.com> wrote:"
  if (lower.startsWith('on ') && lower.endsWith('wrote:')) return true;
  // EN without "On": "Bob <bob@example.com> wrote:"
  if (lower.endsWith('wrote:') && /<[^<>\s@]+@[^<>\s]+>\s+wrote:$/.test(tail)) return true;
  // FR: "Le lun. 1 juil. 2024 à 09:00, Bob <…> a écrit :"
  if (lower.startsWith('le ') && /a\s+écrit\s*:$/.test(tail)) return true;
  // DE: "Am 01.07.2024 um 09:00 schrieb Bob <…>:"
  if (lower.startsWith('am ') && lower.includes(' schrieb ')) return true;
  // ES: "El lun, 1 jul 2024 a las 9:00, Bob (<…>) escribió:"
  return lower.startsWith('el ') && /escribió\s*:$/.test(tail);
}

/**
 * Drops quoted history so the text is the principal's own words: cuts at the first reply or
 * forward header (a reply header isReplyHeader knows, "-----Original Message-----",
 * "---------- Forwarded message", "Begin forwarded message:", an Outlook "From:" line followed by
 * "Sent:"/"Date:") and removes lines starting with `>`. A reply header that a client wrapped onto
 * two lines ("On … Bob <" / "bob@example.com> wrote:") cuts at its first line.
 */
export function stripQuotedText(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (isReplyHeader(line)) break;
    if (line.toLowerCase().endsWith('wrote:') && kept.length > 0 && /^On\s/i.test(kept[kept.length - 1]!.trim())) {
      kept.pop();
      break;
    }
    if (/^-{2,}\s*(original message|forwarded message)\s*-*$/i.test(line)) break;
    if (/^Begin forwarded message:?$/i.test(line)) break;
    if (/^From:\s/i.test(line)) {
      // Block conversion can leave blank lines between adjacent header divs: skip them.
      // Only a From: line looks ahead, and by index, so the scan stays linear.
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === '') j++;
      if (j < lines.length && /^(Sent|Date):\s/i.test(lines[j]!.trim())) break;
    }
    if (line.startsWith('>')) continue;
    kept.push(lines[i]!.trimEnd());
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Markers that open quoted history in an HTML body: a `<blockquote>`, Gmail's `gmail_quote`
 *  container, and Outlook's `appendonsend` / `divRplyFwdMsg` reply blocks. */
const HTML_QUOTE_MARKERS = ['gmail_quote', 'appendonsend', 'divrplyfwdmsg'] as const;

/** Longest HTML body read. The judge and facts read far less than this, and it bounds the scan. */
export const MAX_QUOTE_SCAN_HTML = 200_000;

/**
 * Cut an HTML body (first MAX_QUOTE_SCAN_HTML characters) at the first quoted-history marker: a
 * `<blockquote` tag, or the tag whose attributes name one of HTML_QUOTE_MARKERS. A marker in the
 * text (not inside a tag) is ignored. One forward pass tracking the last `<` and `>`, no
 * backtracking regex: the body holds other people's text.
 */
export function cutHtmlQuote(html: string): string {
  const capped = html.length > MAX_QUOTE_SCAN_HTML ? html.slice(0, MAX_QUOTE_SCAN_HTML) : html;
  const lower = capped.toLowerCase();
  let lastOpen = -1;
  let lastClose = -1;
  for (let i = 0; i < lower.length; i++) {
    const c = lower[i];
    if (c === '<') {
      if (lower.startsWith('<blockquote', i) && !/[a-z0-9-]/.test(lower[i + 11] ?? '')) return capped.slice(0, i);
      lastOpen = i;
    } else if (c === '>') {
      lastClose = i;
    } else if (lastOpen > lastClose && (c === 'g' || c === 'a' || c === 'd') && HTML_QUOTE_MARKERS.some((m) => lower.startsWith(m, i))) {
      return capped.slice(0, lastOpen);
    }
  }
  return capped;
}

/** True when an HTML body ran past MAX_QUOTE_SCAN_HTML with no quote marker in the part read: the
 *  rest was never seen, so `ownText` is a prefix of what the principal wrote, not all of it. */
export function htmlScanCut(html: string): boolean {
  return html.length > MAX_QUOTE_SCAN_HTML && cutHtmlQuote(html).length === MAX_QUOTE_SCAN_HTML;
}

/** What the principal wrote in a sent HTML body: quoted HTML cut, converted to text, quoted lines removed. */
export function ownText(html: string): string {
  return stripQuotedText(htmlToPlainText(cutHtmlQuote(html)));
}

/** The voice-sample body: `ownText`, capped at VOICE_BODY_MAX_CHARS. */
export function voiceBody(html: string): string {
  return ownText(html).slice(0, VOICE_BODY_MAX_CHARS);
}
