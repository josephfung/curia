// calibration-gather.ts — the writing-voice calibration's one read of the principal's mail (#2802).
//
// Finds replies the principal sent from the voice sample's era and the email each one answered:
//   1. Each mailbox's Sent folder before VOICE_PRE_AI_CUTOFF, newest first, until enough replies
//      are listed (2 × CALIBRATION_POOL_SIZE) or CALIBRATION_MAX_LISTED.
//   2. Nothing listed before the cutoff, and every listing finished: the oldest-mail fallback. The
//      anchor is the earliest date among the stored voice sample's first messages (in that era the
//      sample is the oldest sent mail, oldest first); Sent mail from the anchor is listed forward in
//      30-day spans, up to CALIBRATION_FALLBACK_SPAN_DAYS later, until enough replies are listed. A pre-cutoff listing that ended early does
//      not prove there is no older mail, so the fallback does not run then (as in the scan).
//   3. Replies (`Re:` subject, a thread) are ordered by the voice picker (pickPreAiVoiceSample),
//      which also drops forwards and mail to no one but the principal. For each, in that order:
//      the thread up to the reply (1 request), the latest message in it from someone else, which
//      must come from a person (classifyEmailSender), then both bodies (2 requests). Quoted history
//      is cut as for the voice sample. Stops at CALIBRATION_POOL_SIZE cases.
//
// Budget: CALIBRATION_MAX_REQUESTS across the whole read; the listings stop early enough to leave
// 3 requests per pooled case. Requests a client retries internally are counted once, except in
// listings, whose page callback reports retries, so the count caps operations. The read's real bound
// is CALIBRATION_READ_BUDGET_MS: the clients get it as a CallBudget (they refuse a retry delay past
// it) and every step checks it, so retries cannot hold up the Review. Calls are paced PAGE_DELAY_MS apart.
//
// A transient Nylas failure (429, 5xx, a failed fetch) ends only that listing or skips that case;
// TRANSIENT_ERRORS_MAX of them end the read. A message that is gone (404) skips its case. Any other
// error (auth, a bad grant) propagates, and the calibration fails without spending on models.
import type { Logger } from '../../logger.js';
import type { PrincipalMailboxes } from '../../principal-mailboxes/service.js';
import {
  transientEndKind,
  type CeoNylasClient,
  type NylasMessageSummary,
} from '../../channels/email/ceo-nylas-client.js';
import { nylasStatus } from '../../channels/email/nylas-message-id.js';
import { budgetExpired, type CallBudget } from '../../util/call-budget.js';
import { createSecretPatterns } from '../../security/secret-patterns.js';
import { classifyEmailSender } from '../../contacts/contact-service.js';
import { classifyReply, isReplySubject, type CalibrationCase } from './calibration-sample.js';
import {
  CALIBRATION_FALLBACK_SPAN_DAYS,
  CALIBRATION_MAX_LISTED,
  CALIBRATION_MAX_REQUESTS,
  CALIBRATION_POOL_SIZE,
  CALIBRATION_READ_BUDGET_MS,
  PAGE_DELAY_MS,
  VOICE_PRE_AI_CUTOFF,
} from './limits.js';
import { normaliseAddress } from './summary-util.js';
import { pickPreAiVoiceSample, voiceBody } from './voice-sample.js';

const SENT_FOLDER = 'SENT';
const DAY_S = 86_400;
/** Requests one pooled case costs: its thread, then both bodies. */
const REQUESTS_PER_CASE = 3;
/** Voice-sample messages tried for the fallback's anchor date. */
const ANCHOR_TRIES = 3;
/** Thread messages read before a reply, newest first: enough to reach the one it answers. */
const THREAD_LIMIT = 20;
/** Days each fallback listing covers, walking forward from the anchor. */
const FALLBACK_STEP_DAYS = 30;
/** Transient Nylas failures tolerated before the read stops with what it has. */
const TRANSIENT_ERRORS_MAX = 5;

export interface GatherDeps {
  mailboxes: Pick<PrincipalMailboxes, 'list' | 'ceoClient'>;
  logger: Logger;
  now: Date;
  /** Pause between calls. Defaults to a real timer; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GatherInput {
  mailboxIds: string[];
  /** The stored summary's principal addresses. Senders of listed Sent mail are added (send-as aliases). */
  principalAddresses: string[];
  /** The stored voice sample's message ids, in sample order: the fallback's anchor comes from the first few. */
  voiceSampleIds: string[];
}

export type GatherEra = 'pre-cutoff' | 'oldest' | 'none';

export interface GatherResult {
  /** Cases in the voice picker's order, at most CALIBRATION_POOL_SIZE. */
  pool: CalibrationCase[];
  era: GatherEra;
  requests: number;
  listed: number;
  /** A cap or a Nylas failure ended a step early. */
  truncated: boolean;
  /** Why candidate replies were left out, by reason. */
  dropped: Record<string, number>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function redactSecrets(text: string): string {
  return createSecretPatterns().reduce((t, pattern) => t.replace(pattern, '[REDACTED]'), text);
}

const senderOf =(m: Pick<NylasMessageSummary, 'from'>): string => normaliseAddress(m.from[0]?.email ?? '');

export async function gatherCalibrationCases(deps: GatherDeps, input: GatherInput): Promise<GatherResult> {
  const { logger } = deps;
  const sleep = deps.sleep ?? realSleep;
  const nowS = Math.floor(deps.now.getTime() / 1000);
  const connected = new Set((await deps.mailboxes.list()).map((m) => m.id));
  const mailboxIds = input.mailboxIds.filter((id) => connected.has(id));
  const principal = new Set(input.principalAddresses.map(normaliseAddress).filter((a) => a !== ''));

  // The signal ends an in-flight fetch at the deadline; the deadline alone is only checked between calls.
  const budget: CallBudget = {
    deadline: Date.now() + CALIBRATION_READ_BUDGET_MS,
    signal: AbortSignal.timeout(CALIBRATION_READ_BUDGET_MS),
  };
  let requests = 0;
  let listed = 0;
  let truncated = false;
  let transientErrors = 0;
  let calls = 0;
  const dropped: Record<string, number> = {};
  const drop = (reason: string): void => {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
  };

  const clients = new Map<string, CeoNylasClient>();
  const ceo = async (id: string): Promise<CeoNylasClient> => {
    let c = clients.get(id);
    if (!c) {
      c = await deps.mailboxes.ceoClient(id, logger, budget);
      clients.set(id, c);
    }
    return c;
  };
  /** Pace every call but the first. */
  const pace = async (): Promise<void> => {
    if (calls++ > 0) await sleep(PAGE_DELAY_MS);
  };
  /** A transient failure is logged and counted; anything else is rethrown. Returns false for a 404. */
  const transient = (err: unknown, what: string, fields: Record<string, unknown>): boolean => {
    const status = nylasStatus(err);
    if (status === 404) return false;
    const kind = transientEndKind(status);
    if (kind === null) throw err;
    transientErrors++;
    truncated = true;
    logger.warn({ err, kind, what, ...fields, requests }, 'voice calibration: Nylas failed past its retries; skipping and moving on');
    return true;
  };
  const listingRequestLimit = CALIBRATION_MAX_REQUESTS - CALIBRATION_POOL_SIZE * REQUESTS_PER_CASE;

  const mailboxOf = new Map<string, string>();
  const sent: NylasMessageSummary[] = [];
  const replyCount = (ms: readonly NylasMessageSummary[]): number =>
    ms.filter((m) => isReplySubject(m.subject) && m.threadId !== '').length;

  /**
   * One mailbox's Sent listing in a window, inside the listing budget. Keeps what it reads.
   * `stopAtReplies`: stop paging once enough replies are listed. Nylas lists newest first, so the
   * fallback's short spans read each span whole and stop between spans instead.
   */
  const listSent = async (
    id: string,
    window: { receivedAfter?: number; receivedBefore: number },
    stopAtReplies = true,
  ): Promise<void> => {
    if (listed >= CALIBRATION_MAX_LISTED || requests >= listingRequestLimit || transientErrors >= TRANSIENT_ERRORS_MAX || budgetExpired(budget)) {
      truncated = true;
      return;
    }
    let replies = replyCount(sent);
    // Paging stopped because enough replies are listed: the listing is complete for our purposes, not cut short.
    let enough = false;
    await pace();
    try {
      const result = await (await ceo(id)).listAllMessages({
        folder: SENT_FOLDER,
        ...window,
        maxScan: CALIBRATION_MAX_LISTED - listed,
        pageDelayMs: PAGE_DELAY_MS,
        onPage: (page) => {
          requests += page.requests;
          if (page.messages) replies += replyCount(page.messages);
          if (requests >= listingRequestLimit || budgetExpired(budget)) return false;
          if (stopAtReplies && replies >= CALIBRATION_POOL_SIZE * 2) {
            enough = true;
            return false;
          }
          return true;
        },
      });
      if ((result.truncated && !enough) || result.endedOn) truncated = true;
      // A later page that failed past its retries returns what was read instead of throwing: still a transient failure.
      if (result.endedOn) transientErrors++;
      for (const m of result.messages) {
        if (mailboxOf.has(m.id)) continue;
        mailboxOf.set(m.id, id);
        sent.push(m);
        listed++;
      }
    } catch (err) {
      if (!transient(err, 'sent listing', { mailboxId: id })) {
        // A 404 on a listing: the mailbox or folder is gone. Logged; the read goes on without it.
        truncated = true;
        logger.warn({ mailboxId: id }, 'voice calibration: the Sent listing was not found; skipping this mailbox');
      }
    }
  };

  // 1. Before the cutoff, newest first.
  for (const id of mailboxIds) {
    if (replyCount(sent) >= CALIBRATION_POOL_SIZE * 2) break;
    await listSent(id, { receivedBefore: VOICE_PRE_AI_CUTOFF - 1 });
  }
  let era: GatherEra = sent.some((m) => m.date < VOICE_PRE_AI_CUTOFF) ? 'pre-cutoff' : 'none';

  // 2. The oldest-mail fallback, only when the pre-cutoff listings finished empty.
  if (era === 'none' && !truncated && mailboxIds.length > 0) {
    const anchor = await anchorDate();
    if (anchor !== null) {
      era = 'oldest';
      // Forward from the anchor in FALLBACK_STEP_DAYS spans, so the sample is the oldest mail, not
      // the newest end of a long window (as the scan's oldest-mail fallback walks forward).
      const end = Math.min(anchor + CALIBRATION_FALLBACK_SPAN_DAYS * DAY_S, nowS);
      for (let from = anchor; from <= end && replyCount(sent) < CALIBRATION_POOL_SIZE * 2; from += FALLBACK_STEP_DAYS * DAY_S) {
        const to = Math.min(from + FALLBACK_STEP_DAYS * DAY_S - 1, end);
        for (const id of mailboxIds) await listSent(id, { receivedAfter: from, receivedBefore: to }, false);
        if (listed >= CALIBRATION_MAX_LISTED || requests >= listingRequestLimit || transientErrors >= TRANSIENT_ERRORS_MAX || budgetExpired(budget)) break;
      }
    }
  }

  /** The earliest date among the first voice-sample messages any mailbox still holds; null when none. */
  async function anchorDate(): Promise<number | null> {
    let earliest: number | null = null;
    for (const messageId of input.voiceSampleIds.slice(0, ANCHOR_TRIES)) {
      for (const id of mailboxIds) {
        if (requests >= listingRequestLimit || transientErrors >= TRANSIENT_ERRORS_MAX || budgetExpired(budget)) return earliest;
        await pace();
        requests++;
        try {
          const m = await (await ceo(id)).getMessage(messageId);
          earliest = earliest === null ? m.date : Math.min(earliest, m.date);
          break;
        } catch (err) {
          transient(err, 'voice-sample anchor', { mailboxId: id });
        }
      }
    }
    return earliest;
  }

  // Senders of listed Sent mail are the principal too (send-as aliases), as the scan counts them.
  for (const m of sent) {
    const s = senderOf(m);
    if (s !== '') principal.add(s);
  }
  const replies = sent.filter((m) => isReplySubject(m.subject) && m.threadId !== '');
  const ordered = pickPreAiVoiceSample(replies, principal, replies.length);

  // 3. Each reply's thread, then both bodies.
  const pool: CalibrationCase[] = [];
  for (const reply of ordered) {
    if (pool.length >= CALIBRATION_POOL_SIZE) break;
    if (transientErrors >= TRANSIENT_ERRORS_MAX) {
      logger.warn({ transientErrors }, 'voice calibration: too many Nylas failures; keeping the cases read so far');
      break;
    }
    if (requests + REQUESTS_PER_CASE > CALIBRATION_MAX_REQUESTS || budgetExpired(budget)) {
      truncated = true;
      logger.warn({ requests, pooled: pool.length }, 'voice calibration: request cap or time budget reached; keeping the cases read so far');
      break;
    }
    const mailboxId = mailboxOf.get(reply.id)!;
    try {
      const client = await ceo(mailboxId);
      await pace();
      requests++;
      // Up to the reply, newest first: the first message from someone else is the one it answers.
      const thread = await client.listMessages({ threadId: reply.threadId, receivedBefore: reply.date, limit: THREAD_LIMIT });
      const original = thread
        .filter(
          (t) =>
            t.id !== reply.id &&
            t.date <= reply.date &&
            !t.folders.includes(SENT_FOLDER) &&
            !t.folders.includes('DRAFT') &&
            senderOf(t) !== '' &&
            !principal.has(senderOf(t)),
        )
        .sort((a, b) => b.date - a.date || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      if (original === undefined) {
        drop('no-original');
        continue;
      }
      if (classifyEmailSender(senderOf(original)) !== 'person') {
        drop('automated-sender');
        continue;
      }
      await pace();
      requests++;
      const fullReply = await client.getMessage(reply.id);
      await pace();
      requests++;
      const fullOriginal = await client.getMessage(original.id);
      // Credentials are redacted before the text reaches any prompt, as skill output is (sanitize.ts).
      const sentBody = redactSecrets(voiceBody(fullReply.body));
      const receivedBody = redactSecrets(voiceBody(fullOriginal.body));
      if (sentBody === '' || receivedBody === '') {
        drop('empty-body');
        continue;
      }
      // Never empty: the picker keeps only mail with an outside recipient.
      const recipients = [
        ...new Set([...reply.to, ...reply.cc].map((p) => normaliseAddress(p.email)).filter((a) => a !== '' && !principal.has(a))),
      ];
      pool.push({
        messageId: reply.id,
        threadId: reply.threadId,
        mailboxId,
        sentAt: new Date(reply.date * 1000).toISOString(),
        subject: reply.subject,
        recipients,
        received: { messageId: original.id, from: senderOf(original), subject: original.subject, body: receivedBody },
        sentBody,
        type: classifyReply(sentBody),
      });
    } catch (err) {
      drop(transient(err, 'reply thread', { mailboxId, messageId: reply.id }) ? 'nylas-error' : 'gone');
    }
  }

  logger.info(
    { era, listed, replies: ordered.length, pooled: pool.length, requests, truncated, dropped },
    'voice calibration: replies gathered',
  );
  return { pool, era, requests, listed, truncated, dropped };
}
