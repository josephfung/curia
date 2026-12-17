// What Curia sent today, for a principal's call (#2922).
//
// Asked "who sent that email today?", the voice model answered from memory or
// delegated to the inbox specialist. The audit log records every message that
// reached its channel (`outbound.delivered`), whatever sent it: a send tool, a
// hold the principal approved, a queue flush, a reply in a conversation. This
// block puts today's deliveries in front of the model, so it answers from the
// record. A send still queued or held has no delivery row, so it is not listed.
//
// A delivery row has no subject and does not say which mailbox an email left
// from. The send tool's result has both, and its message_id matches the
// delivery's, so the two are joined where a tool result exists.

import { DateTime } from 'luxon';
import type { AuditLogRepo, AuditLogRow } from '../../audit/audit-log-repo.js';
import { readAuditToolName } from '../../audit/legacy-tool-events.js';

/** Send tools whose result names the subject; ceo-inbox-send-draft sends from the principal's mailbox. */
const EMAIL_SEND_TOOLS: Readonly<Record<string, 'principal' | 'curia'>> = {
  'ceo-inbox-send-draft': 'principal',
  'email-send': 'curia',
  'email-reply': 'curia',
  'send-draft': 'curia',
};

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  email: 'email',
  signal: 'Signal message',
  sms: 'text message',
  slack: 'Slack message',
};

/** Newest sends shown; older ones are counted, not listed. */
export const SENT_TODAY_MAX_ENTRIES = 20;

/** Delivery rows read, newest first. Prod's busiest day had 33 sends to others. */
const READ_LIMIT = 200;

/** Characters of a message body shown when there is no subject. */
const PREVIEW_CHARS = 80;

/** A recipient or subject longer than this is cut: it is a label, not content. */
const MAX_FIELD_CHARS = 120;

export const SENT_TODAY_HEADING = '## Sent today';

export interface SentTodayEntry {
  at: Date;
  channel: string;
  to: string | null;
  /** Which address an email left from, when its send tool's result says. */
  from: 'principal' | 'curia' | null;
  subject: string | null;
  /** The start of the body, for messages with no subject. */
  preview: string | null;
}

/** Who the principal is, to leave out messages sent only to them. */
export interface SentTodayPrincipal {
  contactId: string | null;
  /** Verified channel identifiers: email addresses, phone numbers. */
  identifiers: readonly string[];
}

export interface SentToday {
  entries: SentTodayEntry[];
  /** The read hit its row limit, so earlier sends today may be missing. */
  truncated: boolean;
}

/**
 * Today's deliveries to anyone but the principal, oldest first. Messages only to
 * the principal (chat replies, relays) are left out: the question is what went to
 * other people. Web deliveries only ever reach the principal's own app.
 *
 * A delivery row names only an email's first To. Where the send tool's result is
 * joined, its full To and Cc decide, so "email me and Sam" still lists Sam. A
 * queue flush writes no contact id, so the principal's own identifiers are
 * matched too.
 */
export async function readSentToday(
  repo: Pick<AuditLogRepo, 'findDeliveries' | 'findToolResults'>,
  timezone: string,
  now: Date,
  principal: SentTodayPrincipal,
): Promise<SentToday> {
  const principalIds = new Set(principal.identifiers.map(normalizeIdentifier));
  const isPrincipal = (address: string): boolean => principalIds.has(normalizeIdentifier(address));
  const since = DateTime.fromJSDate(now, { zone: timezone }).startOf('day').toJSDate();
  const [deliveries, results] = await Promise.all([
    repo.findDeliveries({ since, until: now, limit: READ_LIMIT }),
    repo.findToolResults({ since, until: now, toolNames: Object.keys(EMAIL_SEND_TOOLS), limit: READ_LIMIT }),
  ]);
  const byMessageId = new Map<string, EmailToolResult>();
  for (const row of results) {
    const sent = emailToolResult(row);
    if (sent) byMessageId.set(sent.messageId, sent);
  }
  const entries: SentTodayEntry[] = [];
  for (const row of deliveries) {
    const p = row.payload;
    const channel = typeof p.channel === 'string' ? p.channel : null;
    if (!channel || channel === 'web') continue;
    const tool = typeof p.messageId === 'string' ? byMessageId.get(p.messageId) : undefined;
    const recipientId = typeof p.recipientId === 'string' && p.recipientId.trim() !== '' ? p.recipientId : null;
    let to: string | null;
    if (tool && tool.recipients.length > 0) {
      const others = tool.recipients.filter((r) => !isPrincipal(r));
      if (others.length === 0) continue;
      to = others.join(', ');
    } else {
      const toPrincipal = (principal.contactId !== null && p.recipientContactId === principal.contactId)
        || (recipientId !== null && isPrincipal(recipientId));
      if (toPrincipal) continue;
      to = recipientId;
    }
    const content = typeof p.content === 'string' ? p.content : '';
    entries.push({
      at: row.timestamp,
      channel,
      to,
      from: tool?.from ?? null,
      subject: tool?.subject ?? null,
      preview: tool?.subject || content.trim() === '' ? null : content,
    });
  }
  // Read newest first so a cut keeps the latest; listed oldest first.
  entries.reverse();
  return { entries, truncated: deliveries.length >= READ_LIMIT };
}

interface EmailToolResult {
  messageId: string;
  from: 'principal' | 'curia';
  subject: string | null;
  /** Every To and Cc address the tool recorded. */
  recipients: string[];
}

/** Email addresses compare case-insensitively; phone numbers without spaces. */
function normalizeIdentifier(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

/** A tool's `to` or `cc`: a comma-separated string or a list of addresses. */
function addressList(value: unknown): string[] {
  const parts = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return parts.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter((v) => v !== '');
}

function emailToolResult(row: AuditLogRow): EmailToolResult | null {
  const tool = readAuditToolName(row.payload, {
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
  });
  const from = tool ? EMAIL_SEND_TOOLS[tool] : undefined;
  if (!from) return null;
  const result = row.payload.result as { success?: unknown; data?: unknown } | undefined;
  if (result?.success !== true || typeof result.data !== 'object' || result.data === null) return null;
  const data = result.data as Record<string, unknown>;
  if (typeof data.message_id !== 'string' || data.message_id === '') return null;
  const subject = typeof data.subject === 'string' && data.subject.trim() !== '' ? data.subject : null;
  return { messageId: data.message_id, from, subject, recipients: [...addressList(data.to), ...addressList(data.cc)] };
}

/**
 * A field as quoted prompt text. Recipients, reply subjects and message bodies
 * can carry outside text, so line breaks are removed and the value is
 * JSON-quoted with angle brackets escaped, as caller names are (greeting.ts).
 */
function quoted(value: string, max = MAX_FIELD_CHARS): string {
  const flat = value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const cut = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return JSON.stringify(cut).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function label(e: SentTodayEntry): string {
  if (e.channel === 'email' && e.from === 'principal') return "email from the principal's mailbox";
  if (e.channel === 'email' && e.from === 'curia') return 'email from your own address';
  return CHANNEL_LABELS[e.channel] ?? `${e.channel} message`;
}

/**
 * The prompt block. Always says something, even with no sends: an empty list is
 * the answer to "did you send it?", and leaving the block out invites a guess.
 */
export function formatSentTodayBlock(sent: SentToday, timezone: string): string {
  const lines = [
    SENT_TODAY_HEADING,
    'Messages you sent to other people today that reached them, from the activity log. ' +
      'Mail the principal wrote and sent themselves is not here, and neither is anything still queued or held. ' +
      'When asked whether something was sent, or who sent it, answer from this list. ' +
      "If it is not here, say you don't see it going out today; for earlier days, offer to check after the call.",
  ];
  if (sent.truncated) lines.push('(Only the latest sends were read; earlier ones today may be missing.)');
  if (sent.entries.length === 0) {
    lines.push('Nothing sent yet today.');
    return lines.join('\n');
  }
  const shown = sent.entries.slice(-SENT_TODAY_MAX_ENTRIES);
  const hidden = sent.entries.length - shown.length;
  if (hidden > 0) lines.push(`(${hidden} earlier today not listed.)`);
  for (const e of shown) {
    const time = DateTime.fromJSDate(e.at, { zone: timezone }).toFormat('h:mm a');
    const parts = [`- ${time}: ${label(e)}`];
    if (e.to) parts.push(`to ${quoted(e.to)}`);
    if (e.subject) parts.push(`subject ${quoted(e.subject)}`);
    else if (e.preview) parts.push(`starting ${quoted(e.preview, PREVIEW_CHARS)}`);
    lines.push(parts.join(', '));
  }
  return lines.join('\n');
}
