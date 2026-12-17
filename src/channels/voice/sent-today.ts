// What Curia sent today, for a principal's call (#2922).
//
// Asked "who sent that email today?", the voice model answered from memory or
// delegated to the inbox specialist. The audit log already records every send
// tool's result: recipient, subject, and whether it went from the principal's
// own mailbox (ceo-inbox-send-draft) or from Curia's address. This block puts
// today's sends in front of the model, so it answers from the record.

import { DateTime } from 'luxon';
import type { AuditLogRepo, AuditLogRow } from '../../audit/audit-log-repo.js';
import { readAuditToolName } from '../../audit/legacy-tool-events.js';

/** How each send tool reads in the block. Tools not listed are not sends. */
const SEND_TOOLS: Readonly<Record<string, string>> = {
  'ceo-inbox-send-draft': "email from the principal's mailbox",
  'email-send': 'email from your own address',
  'email-reply': 'email reply from your own address',
  'send-draft': 'email from your own address',
  'signal-send': 'Signal message',
  'sms-send': 'text message',
  'slack-send': 'Slack message',
};

export const SENT_TODAY_TOOL_NAMES: readonly string[] = Object.keys(SEND_TOOLS);

/** Newest sends shown; older ones are counted, not listed. */
export const SENT_TODAY_MAX_ENTRIES = 20;

/** Rows read from the audit log. Above the cap, so a busy day still lists the newest. */
const READ_LIMIT = 200;

/** A recipient or subject longer than this is cut: it is a label, not content. */
const MAX_FIELD_CHARS = 120;

export const SENT_TODAY_HEADING = '## Sent today';

export interface SentTodayEntry {
  at: Date;
  tool: string;
  to: string | null;
  subject: string | null;
}

/** Today's successful sends, oldest first, from the audit log's tool results. */
export async function readSentToday(
  repo: Pick<AuditLogRepo, 'findToolResults'>,
  timezone: string,
  now: Date,
): Promise<SentTodayEntry[]> {
  const since = DateTime.fromJSDate(now, { zone: timezone }).startOf('day').toJSDate();
  const rows = await repo.findToolResults({
    since,
    until: now,
    toolNames: [...SENT_TODAY_TOOL_NAMES],
    limit: READ_LIMIT,
  });
  return rows.map(toEntry).filter((e): e is SentTodayEntry => e !== null);
}

function toEntry(row: AuditLogRow): SentTodayEntry | null {
  const tool = readAuditToolName(row.payload, {
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
  });
  if (!tool || !(tool in SEND_TOOLS)) return null;
  const result = row.payload.result as { success?: unknown; data?: unknown } | undefined;
  if (result?.success !== true) return null;
  const data = typeof result.data === 'object' && result.data !== null
    ? result.data as Record<string, unknown>
    : {};
  // A relay held for the principal's digest was not delivered (#1320).
  if (data.deferred_to_digest === true) return null;
  return {
    at: row.timestamp,
    tool,
    to: recipient(data),
    subject: typeof data.subject === 'string' && data.subject.trim() !== '' ? data.subject : null,
  };
}

function recipient(data: Record<string, unknown>): string | null {
  const to = data.to ?? data.delivered_to;
  if (typeof to === 'string' && to.trim() !== '') return to;
  if (Array.isArray(to)) {
    const list = to.filter((t): t is string => typeof t === 'string' && t.trim() !== '');
    if (list.length > 0) return list.join(', ');
  }
  return null;
}

/**
 * A field as quoted prompt text. Recipients and reply subjects can come from
 * outside mail, so line breaks are removed and the value is JSON-quoted with
 * angle brackets escaped, as caller names are (greeting.ts).
 */
function quoted(value: string): string {
  const flat = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const cut = flat.length > MAX_FIELD_CHARS ? `${flat.slice(0, MAX_FIELD_CHARS - 1)}…` : flat;
  return JSON.stringify(cut).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/**
 * The prompt block. Always says something, even with no sends: an empty list is
 * the answer to "did you send it?", and leaving the block out invites a guess.
 */
export function formatSentTodayBlock(entries: readonly SentTodayEntry[], timezone: string): string {
  const lines = [
    SENT_TODAY_HEADING,
    'What you sent today, from the activity log. Mail the principal wrote and sent themselves is not here. ' +
      'When asked whether something was sent, or who sent it, answer from this list. ' +
      'If it is not here, say you did not send it today; for earlier days, offer to check after the call.',
  ];
  if (entries.length === 0) {
    lines.push('Nothing sent yet today.');
    return lines.join('\n');
  }
  const shown = entries.slice(-SENT_TODAY_MAX_ENTRIES);
  const hidden = entries.length - shown.length;
  if (hidden > 0) lines.push(`(${hidden} earlier today not listed.)`);
  for (const e of shown) {
    const time = DateTime.fromJSDate(e.at, { zone: timezone }).toFormat('h:mm a');
    const parts = [`- ${time}: ${SEND_TOOLS[e.tool] ?? e.tool}`];
    if (e.to) parts.push(`to ${quoted(e.to)}`);
    if (e.subject) parts.push(`subject ${quoted(e.subject)}`);
    lines.push(parts.join(', '));
  }
  return lines.join('\n');
}
