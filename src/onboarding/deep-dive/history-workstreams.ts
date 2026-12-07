// history-workstreams.ts — what the principal is working on, for the Priorities draft (#2887).
//
// The scan already holds every message's subject and snippet; the rest of the summary keeps only
// counts and addresses, which leaves the Priorities draft nothing to infer workstreams from. This
// keeps a bounded, topical slice: the threads the principal wrote in, the threads they started,
// and (from history-calendar.ts) their one-off meetings. Every list has a fixed cap and every text
// field a character clip, so the prompt's size does not grow with the mailbox. Pure: no I/O, no
// clock. Subjects and snippets are outsiders' text: the prompt passes them as untrusted JSON.
import type { NylasMessageSummary } from '../../channels/email/ceo-nylas-client.js';
import { classifyEmailSender } from '../../contacts/contact-service.js';
import { scrubPii } from '../../pii/scrubber.js';
import { createSecretPatterns } from '../../security/secret-patterns.js';
import { compareStrings, domainOf, normaliseAddress, SENT_FOLDER } from './summary-util.js';
import { isForward } from './voice-sample.js';

/** Threads the principal wrote in that are kept, by principal-sent count, then total, then recency. */
export const ENGAGED_THREADS_TOP = 80;
/** Subjects of threads the principal started that are kept, newest first. */
export const STARTED_THREADS_TOP = 30;
/** Characters kept of a subject or a meeting title. */
export const SUBJECT_MAX_CHARS = 120;
/** Characters kept of a snippet. */
export const SNIPPET_MAX_CHARS = 200;
/** Other people named per thread. */
export const THREAD_PEOPLE_MAX = 5;

export type EngagedThread = {
  subject: string;
  /** Non-principal, non-automated people on the thread: display name (null if none) and domain. */
  people: Array<{ name: string | null; domain: string }>;
  /** Messages the principal sent, and received from others, in the window. */
  sent: number;
  received: number;
  /** ISO times of the first and last message in the window. */
  first: string;
  last: string;
  /** Who wrote the thread's last message in the window. */
  lastFrom: 'principal' | 'other';
  /** The latest snippet from someone else, and the principal's latest, clipped; null when none. */
  latestReceivedSnippet: string | null;
  latestSentSnippet: string | null;
};

export type StartedThread = { subject: string; toDomains: string[]; at: string };

export type OneOffMeeting = { title: string; attendeeDomains: string[]; hours: number; at: string };

export type Workstreams = {
  /** Threads the principal sent at least one message in, before the cap. */
  engagedThreadsTotal: number;
  engagedThreads: EngagedThread[];
  startedThreads: StartedThread[];
  oneOffMeetings: OneOffMeeting[];
};

/**
 * Clip to `max` characters (whitespace collapsed), marking a cut with an ellipsis. Known credential
 * formats and PII (government and card numbers, as the voice calibration scrubs) are redacted first,
 * so one cut by the clip cannot slip past the patterns: the text is an outsider's and is stored in
 * the summary and sent to the drafting model.
 */
export function clipText(text: string, max: number): string {
  const redacted = scrubPii(createSecretPatterns().reduce((t, pattern) => t.replace(pattern, '[REDACTED]'), text));
  const flat = redacted.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The subject without its leading Re:/Fwd: prefixes, clipped. */
function topicOf(subject: string): string {
  let s = subject;
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s.replace(/^\s*(re|fwd?|aw|sv)(\[\d+\])?\s*:\s*/i, '');
  }
  return clipText(s, SUBJECT_MAX_CHARS);
}

const isReply = (subject: string): boolean => /^\s*re(\[\d+\])?\s*:/i.test(subject);
const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString();

interface ThreadAcc {
  key: string;
  messages: NylasMessageSummary[];
}

/**
 * The threads the principal wrote in, and the threads they started. `messages` is deduplicated
 * and sorted oldest first (history-summary.ts dedupeMessages); `principal` holds their addresses.
 */
export function workstreamsFromMail(
  allMessages: readonly NylasMessageSummary[],
  principal: ReadonlySet<string>,
): Omit<Workstreams, 'oneOffMeetings'> {
  const sender = (m: NylasMessageSummary): string => normaliseAddress(m.from[0]?.email);
  // From is writable by anyone: a message claiming a principal address that is not in Sent is
  // neither theirs nor received (history-summary.ts correspondentsOf does the same), so it is dropped.
  const messages = allMessages.filter((m) => !principal.has(sender(m)) || m.folders.includes(SENT_FOLDER));
  const threads = new Map<string, ThreadAcc>();
  for (const m of messages) {
    // A message with no threadId is a thread of its own.
    const key = m.threadId === '' ? `\u0001${m.id}` : m.threadId;
    const t = threads.get(key) ?? { key, messages: [] };
    t.messages.push(m);
    threads.set(key, t);
  }

  type Ranked = EngagedThread & { key: string; lastAt: number };
  const engaged: Ranked[] = [];
  const started: Array<StartedThread & { key: string; atSec: number }> = [];
  for (const t of threads.values()) {
    const fromPrincipal = t.messages.filter((m) => principal.has(sender(m)));
    if (fromPrincipal.length === 0) continue;
    // Everyone else on the thread: senders of received mail, recipients of the principal's.
    const others = new Map<string, string | null>();
    for (const m of t.messages) {
      const parties = principal.has(sender(m)) ? [...m.to, ...m.cc] : m.from.slice(0, 1);
      for (const p of parties) {
        const email = normaliseAddress(p.email);
        if (email === '' || principal.has(email)) continue;
        // Display names are the sender's own text: scrub and clip them like subjects and snippets.
        const name = clipText((p.name ?? '').trim(), SUBJECT_MAX_CHARS);
        if (!others.has(email) || (others.get(email) === null && name !== '')) others.set(email, name === '' ? null : name);
      }
    }
    // Mail to no one but the principal (notes to self), or only with automated senders, is no workstream.
    const people = [...others.entries()].filter(([email]) => classifyEmailSender(email) !== 'automated');
    if (people.length === 0) continue;

    const received = t.messages.filter((m) => !principal.has(sender(m)));
    const first = t.messages[0]!;
    const last = t.messages[t.messages.length - 1]!;
    const latestReceived = received[received.length - 1];
    const latestSent = fromPrincipal[fromPrincipal.length - 1]!;
    engaged.push({
      key: t.key,
      lastAt: last.date,
      subject: topicOf(last.subject),
      people: people
        .sort(([a], [b]) => compareStrings(a, b))
        .slice(0, THREAD_PEOPLE_MAX)
        .map(([email, name]) => ({ name, domain: domainOf(email) })),
      sent: fromPrincipal.length,
      received: received.length,
      first: iso(first.date),
      last: iso(last.date),
      lastFrom: principal.has(sender(last)) ? 'principal' : 'other',
      latestReceivedSnippet: latestReceived && latestReceived.snippet.trim() !== '' ? clipText(latestReceived.snippet, SNIPPET_MAX_CHARS) : null,
      latestSentSnippet: latestSent.snippet.trim() !== '' ? clipText(latestSent.snippet, SNIPPET_MAX_CHARS) : null,
    });

    // Started by the principal: the thread's first message in the window is theirs and is neither
    // a reply nor a forward (a reply's start is older than the window, a forward is a hand-off).
    if (principal.has(sender(first)) && !isReply(first.subject) && !isForward(first.subject)) {
      const toDomains = [...new Set([...first.to, ...first.cc]
        .map((p) => normaliseAddress(p.email))
        .filter((e) => e !== '' && !principal.has(e))
        .map(domainOf))].sort(compareStrings);
      if (toDomains.length > 0) started.push({ key: t.key, atSec: first.date, subject: topicOf(first.subject), toDomains, at: iso(first.date) });
    }
  }

  engaged.sort((a, b) => b.sent - a.sent || (b.sent + b.received) - (a.sent + a.received) || b.lastAt - a.lastAt || compareStrings(a.key, b.key));
  started.sort((a, b) => b.atSec - a.atSec || compareStrings(a.key, b.key));
  return {
    engagedThreadsTotal: engaged.length,
    engagedThreads: engaged.slice(0, ENGAGED_THREADS_TOP).map(({ key: _key, lastAt: _lastAt, ...rest }) => rest),
    startedThreads: started.slice(0, STARTED_THREADS_TOP).map(({ key: _key, atSec: _atSec, ...rest }) => rest),
  };
}
