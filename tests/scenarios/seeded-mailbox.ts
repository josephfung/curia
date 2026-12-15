// tests/scenarios/seeded-mailbox.ts — ceo-inbox-list and ceo-inbox-search answered from a
// case's `seed.principal_mailbox` (#2930).
//
// A case that seeds the principal's mailbox has said what is in it: its drafts and its
// threads. A look around that no stub matches (list the inbox, search for mail from the
// draft's recipient) used to be refused, because test mode has no mail client, and the
// refusal counted against the case as a stub hole. Answering from the run's own mailbox
// state (the seed plus the run's draft writes, seed.ts: principalDrafts) gives the model
// data the case chose, in the real tools' result shape.
//
// Only what can be answered faithfully is answered. A folder other than INBOX, SENT and
// DRAFTS (the seed files nothing elsewhere), a Gmail operator other than from:, to: and
// subject:, a page token, a triage or sweep listing, or a mailbox other than the default
// gets undefined: the stub layer then refuses the call, which the gate counts as
// a read hole (reported, not gated).
import type { NylasMessage } from '../../src/channels/email/nylas-client.js';
import { formatDisplayTimezone, toLocalIso } from '../../src/time/timestamp.js';
import { TEST_MODE_PRINCIPAL_MAILBOX_ID } from '../../src/startup/test-mode-sends.js';

type Json = Record<string, unknown>;

/** The run's principal mailbox, read when a call needs it (each run sees its own). */
export interface SeededMailbox {
  /** Drafts by id: the seed's, as the run's stubbed draft writes left them. */
  drafts: ReadonlyMap<string, NylasMessage>;
  /** Non-draft messages by thread id (folders INBOX or SENT). */
  threads: ReadonlyMap<string, readonly NylasMessage[]>;
  /** Drafts Curia wrote: created_by_curia on a draft listing. */
  curiaDraftIds: ReadonlySet<string>;
  timezone?: string;
}

const MAILBOX_LABEL = 'Mailbox';
const labelled = { mailbox: TEST_MODE_PRINCIPAL_MAILBOX_ID, mailbox_label: MAILBOX_LABEL };

/** A turn of the heartbeat's inbox-drain task: its bound task is tagged inbox-drain (the handler also checks lineage; this fails closed). */
export function isDrainTurn(taskMetadata: Record<string, unknown> | undefined): boolean {
  const bound = taskMetadata?.['boundTask'];
  if (!bound || typeof bound !== 'object') return false;
  const { tags } = bound as { tags?: unknown };
  return Array.isArray(tags) && tags.includes('inbox-drain');
}

/**
 * True for a ceo-inbox-list call the real handler runs as a state change: a triage or sweep
 * call, or, on an inbox-drain turn, a plain unread INBOX listing (handler R66). It moves drain
 * state and the daily budget, so a refusal of it is a write hole and the seed never answers it.
 */
export function isStateChangingInboxList(toolName: string, input: Json, drainTurn: boolean): boolean {
  if (toolName !== 'ceo-inbox-list') return false;
  if (input['triage'] === true || input['sweep_since'] !== undefined) return true;
  if (!drainTurn) return false;
  const folder = typeof input['folder'] === 'string' ? input['folder'].trim() : '';
  const mailbox = typeof input['mailbox'] === 'string' ? input['mailbox'].trim() : '';
  const token = input['page_token'];
  return (folder === '' || folder.toUpperCase() === 'INBOX')
    && input['unread_only'] !== false
    && mailbox === ''
    && (token === undefined || token === null || token === '');
}

/** The answer for an unstubbed list or search, or undefined when the seed cannot answer it. */
export function seededMailboxRead(toolName: string, input: Json, mailbox: SeededMailbox, drainTurn = false): Json | undefined {
  if (toolName !== 'ceo-inbox-list' && toolName !== 'ceo-inbox-search') return undefined;
  if (input['page_token'] !== undefined || isStateChangingInboxList(toolName, input, drainTurn)) return undefined;
  if (input['mailbox'] !== undefined && input['mailbox'] !== TEST_MODE_PRINCIPAL_MAILBOX_ID) return undefined;
  const folder = typeof input['folder'] === 'string' ? input['folder'].toUpperCase() : undefined;
  const isSearch = toolName === 'ceo-inbox-search';
  const limit = clamp(input['limit'], isSearch ? 10 : 20);

  if (folder === 'DRAFTS') {
    const since = typeof input['modified_since'] === 'string' ? Date.parse(input['modified_since']) : undefined;
    if (since !== undefined && Number.isNaN(since)) return undefined;
    const query = isSearch ? String(input['query'] ?? '').trim().toLowerCase() : '';
    // The real ceo-inbox-search rejects a blank query.
    if (isSearch && !query) return undefined;
    const matched = newestFirst([...mailbox.drafts.values()])
      .filter((d) => since === undefined || d.date * 1000 >= since)
      .filter((d) => !query || draftMatches(d, query));
    // More matches than the limit: the real tools report that more remain, which the seed can't, so refuse.
    if (matched.length > limit) return undefined;
    const drafts = matched
      .map((d) => ({
        id: d.id, threadId: d.threadId, subject: d.subject, to: d.to, cc: d.cc, snippet: d.snippet, date: d.date,
        ...labelled,
        created_by_curia: mailbox.curiaDraftIds.has(d.id),
        date_local: toLocalIso(d.date, mailbox.timezone),
      }));
    const displayTimezone = mailbox.timezone ? formatDisplayTimezone(mailbox.timezone, new Date()) : 'UTC';
    return { drafts, count: drafts.length, folder: 'DRAFTS', displayTimezone };
  }

  const messages = [...mailbox.threads.values()].flat();
  let kept: NylasMessage[];
  if (isSearch) {
    if (folder !== undefined) return undefined;
    const terms = parseQuery(String(input['query'] ?? ''));
    if (!terms || terms.length === 0) return undefined;
    // The seed files messages in INBOX or SENT only, so Spam and Trash are never in it.
    kept = messages.filter((m) => terms.every((t) => termMatches(m, t)));
  } else {
    const listed = folder ?? 'INBOX';
    if (listed !== 'INBOX' && listed !== 'SENT') return undefined;
    const unreadOnly = input['unread_only'] !== false;
    kept = messages.filter((m) => m.folders.includes(listed) && (!unreadOnly || m.unread));
  }
  if (kept.length > limit) return undefined;
  const page = newestFirst(kept).map((m) => ({
    id: m.id, threadId: m.threadId, subject: m.subject, from: m.from, to: m.to, cc: m.cc,
    snippet: m.snippet, date: m.date, unread: m.unread, folders: m.folders, attachments: [],
    ...labelled,
  }));
  return isSearch ? { messages: page, count: page.length } : { messages: page, count: page.length, has_more: false };
}

function clamp(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(n, 1), 50);
}

function newestFirst(list: NylasMessage[]): NylasMessage[] {
  return [...list].sort((a, b) => b.date - a.date);
}

/** ceo-inbox-search's draft match: a substring of the subject or a recipient's address or name. */
function draftMatches(d: NylasMessage, needle: string): boolean {
  if (d.subject.toLowerCase().includes(needle)) return true;
  return [...d.to, ...d.cc].some((p) => p.email.toLowerCase().includes(needle) || (p.name?.toLowerCase().includes(needle) ?? false));
}

interface Term { field: 'from' | 'to' | 'subject' | 'any'; value: string }

/** A Gmail query of bare words, "quoted phrases", from:, to: and subject:; null for anything else. */
function parseQuery(query: string): Term[] | null {
  const terms: Term[] = [];
  for (const [, field, quoted, bare] of query.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)) {
    const value = (quoted ?? bare ?? '').toLowerCase();
    if (field !== undefined && field !== 'from' && field !== 'to' && field !== 'subject') return null;
    // Unquoted OR/AND/AROUND, negation, and (), {} or + grouping are Gmail syntax the matcher can't evaluate.
    if (quoted === undefined && /^(or|and|around|[-+].*|.*[(){}].*)$/i.test(value)) return null;
    if (value) terms.push({ field: (field as Term['field'] | undefined) ?? 'any', value });
  }
  return terms;
}

function termMatches(m: NylasMessage, t: Term): boolean {
  const party = (list: NylasMessage['from']): boolean =>
    list.some((p) => p.email.toLowerCase().includes(t.value) || (p.name?.toLowerCase().includes(t.value) ?? false));
  if (t.field === 'from') return party(m.from);
  if (t.field === 'to') return party([...m.to, ...m.cc]);
  if (t.field === 'subject') return m.subject.toLowerCase().includes(t.value);
  return m.subject.toLowerCase().includes(t.value) || m.body.toLowerCase().includes(t.value) || party([...m.from, ...m.to, ...m.cc]);
}
