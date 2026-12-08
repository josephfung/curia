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

/**
 * Drops quoted history so the sample is the principal's own words: cuts at the first reply or
 * forward header ("On … wrote:", "-----Original Message-----", "---------- Forwarded message",
 * an Outlook "From:" line followed by "Sent:"/"Date:") and removes lines starting with `>`.
 */
export function stripQuotedText(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^On\s.{0,300}wrote:$/i.test(line)) break;
    if (/^-{2,}\s*(original message|forwarded message)\s*-*$/i.test(line)) break;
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

/**
 * Cut at the first `<blockquote>` (quoted history, which flattening would keep with no marker),
 * HTML converted (the repo's `htmlToPlainText`, which keeps link URLs and block breaks),
 * quoted text removed, capped at VOICE_BODY_MAX_CHARS.
 */
export function voiceBody(html: string): string {
  const quote = html.search(/<blockquote\b/i);
  return stripQuotedText(htmlToPlainText(quote === -1 ? html : html.slice(0, quote))).slice(0, VOICE_BODY_MAX_CHARS);
}
