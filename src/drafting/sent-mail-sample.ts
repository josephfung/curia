// One page of mail the principal sent to a contact (#2753).
//
// The contact's own mail is not read: an outsider could steer the tone from it.
// A single page per mailbox, no follow-up cursor. Nylas next-page tokens drop
// the search filters (#2377), so a second page would not be the same search.

import type { NylasClient } from '../channels/email/nylas-client.js';
import { htmlToPlainText } from '../channels/email/ceo-nylas-client.js';
import type { Logger } from '../logger.js';
import type { SkillPrincipalMailboxes } from '../principal-mailboxes/service.js';
import { grantSafeErrorFields } from '../principal-mailboxes/error-fields.js';
import { plainDraftingText } from './recipient-block.js';

const SENT_ATTRIBUTE = '\\Sent';
const PAGE_LIMIT = 20;
const BODY_CHARS = 700;
export const SENT_SAMPLE_TIMEOUT_MS = 8_000;

export interface SentMailExcerpt {
  subject: string;
  body: string;
  sentAt: string;
}

export type SentMailSampleResult =
  | { ok: true; excerpts: SentMailExcerpt[] }
  | { ok: false; reason: 'no-mailboxes' | 'unreadable' | 'timeout' | 'no-address' };

type Mailboxes = Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;

function namedError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(namedError('TimeoutError', `sent-mail sample timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sentTo(address: string, message: { to: Array<{ email: string }>; cc: Array<{ email: string }>; bcc: Array<{ email: string }> }): boolean {
  const want = address.trim().toLowerCase();
  return [...message.to, ...message.cc, ...message.bcc].some((p) => p.email.trim().toLowerCase() === want);
}

/**
 * Last ~20 messages the principal sent to `email`, across every live mailbox.
 * One page each. A reply can still quote the earlier message in its opening
 * lines; the excerpt is data for the note, not a guarantee it is only the
 * principal's words. If nothing matched and any mailbox failed, the result is
 * `unreadable`, so a false no-history marker is not stored. A partial sample
 * that did find mail is still used.
 */
export async function sampleSentToContact(
  mailboxes: Mailboxes,
  email: string,
  log: Pick<Logger, 'warn'>,
  timeoutMs: number = SENT_SAMPLE_TIMEOUT_MS,
): Promise<SentMailSampleResult> {
  const address = email.trim().toLowerCase();
  if (!address.includes('@')) return { ok: false, reason: 'no-address' };
  try {
    return await withTimeout(collect(mailboxes, address, log), timeoutMs);
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      log.warn({ timeoutMs }, 'recipient context: sent-mail sample timed out');
      return { ok: false, reason: 'timeout' };
    }
    log.warn({ ...grantSafeErrorFields(err) }, 'recipient context: sent-mail sample failed');
    return { ok: false, reason: 'unreadable' };
  }
}

async function collect(
  mailboxes: Mailboxes,
  address: string,
  log: Pick<Logger, 'warn'>,
): Promise<SentMailSampleResult> {
  const live = await mailboxes.list();
  if (live.length === 0) return { ok: false, reason: 'no-mailboxes' };
  const pages = await Promise.all(live.map(async (mailbox) => {
    try {
      const client: NylasClient = await mailboxes.gatewayClient(mailbox.id);
      const folders = await client.listFolders();
      const sent = folders.find((folder) => folder.attributes?.includes(SENT_ATTRIBUTE));
      if (!sent) {
        log.warn({ mailboxId: mailbox.id }, 'recipient context: mailbox has no Sent folder');
        return { ok: false as const, messages: [] };
      }
      // One page. Do not follow next_cursor: the token drops any_email and the folder (#2377).
      const messages = await client.listMessages({ anyEmail: address, folders: [sent.id], limit: PAGE_LIMIT });
      return { ok: true as const, messages };
    } catch (err) {
      log.warn({ mailboxId: mailbox.id, ...grantSafeErrorFields(err) }, 'recipient context: a mailbox could not be read');
      return { ok: false as const, messages: [] };
    }
  }));
  const excerpts: Array<SentMailExcerpt & { date: number }> = [];
  const seen = new Set<string>();
  for (const page of pages) {
    for (const message of page.messages) {
      if (!sentTo(address, message) || seen.has(message.id)) continue;
      seen.add(message.id);
      const body = plainDraftingText(htmlToPlainText(message.body) || message.snippet || '', BODY_CHARS);
      excerpts.push({
        subject: plainDraftingText(message.subject, 120),
        body,
        sentAt: new Date(message.date * 1000).toISOString(),
        date: message.date,
      });
    }
  }
  if (excerpts.length === 0 && pages.some((page) => !page.ok)) return { ok: false, reason: 'unreadable' };
  excerpts.sort((a, b) => b.date - a.date);
  return { ok: true, excerpts: excerpts.slice(0, PAGE_LIMIT).map(({ subject, body, sentAt }) => ({ subject, body, sentAt })) };
}
