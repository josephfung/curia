// scan.ts — the deep dive's one read of the principal's mail and calendar (#2362).
//
// Reads WINDOW_DAYS of history from the given mailboxes, slowly and within a shared budget
// (MAX_MESSAGES, MAX_REQUESTS), and returns the raw material for `summarise`. Order matters
// because the budget is shared: calendars first (about 14 requests a mailbox), then every Sent
// folder in the window, then the older Sent listing the voice sample is drawn from, then the
// voice-sample bodies, then all received mail (the bulk: every folder but Sent, Drafts, Spam
// and Trash, so archived mail counts). So a busy mailbox can use up the budget without starving
// the parts the two-way and voice heuristics need. The older listing spends the same budget; it
// does not join the 90-day summary.
//
// Hitting a cap ends that step early with `coverage.truncated = true`. So does a transient Nylas
// failure that outlasts the retries: a 429, a 5xx, or status 0 (the fetch itself failed: DNS, a
// reset, a timeout). The listing keeps the pages it read before the failure; `coverage.errors`
// counts the steps a 5xx or failed fetch ended. Later steps still run, what was read is kept, and
// the summary says how much it covers. A scan that read nothing at all and had a step end on an
// error throws (an outage, not an empty mailbox). Any other error (auth, a bad grant) propagates:
// the run fails rather than summarising nothing.
import type { Logger } from '../../logger.js';
import type { PrincipalMailboxes } from '../../principal-mailboxes/service.js';
import {
  NYLAS_MAX_LIST_LIMIT,
  transientEndKind,
  type CeoNylasClient,
  type ListingEndKind,
  type NylasMessageFull,
  type NylasMessageSummary,
} from '../../channels/email/ceo-nylas-client.js';
import {
  LIST_EVENTS_MAX_TOTAL,
  type NylasCalendarEvent,
} from '../../channels/calendar/nylas-calendar-client.js';
import { NylasSdkTimeoutError } from 'nylas';
import { nylasStatus } from '../../channels/email/nylas-message-id.js';
import type { HistorySummary } from './history-summary.js';
import {
  CALENDAR_WINDOW_DAYS,
  MAX_MESSAGES,
  MAX_REQUESTS,
  PAGE_DELAY_MS,
  VOICE_PRE_AI_CUTOFF,
  VOICE_SAMPLE_SIZE,
  WINDOW_DAYS,
} from './limits.js';
import { compareStrings, normaliseAddress } from './summary-util.js';
import { pickPreAiVoiceSample, pickVoiceCandidates } from './voice-sample.js';

/** Nylas folder ids, as the Sent-folder sweep and triage listing name them. */
const SENT_FOLDER = 'SENT';
/** Not received mail: a message in any of these is left out of the received listing. */
const NOT_RECEIVED_FOLDERS: ReadonlySet<string> = new Set([SENT_FOLDER, 'DRAFT', 'SPAM', 'TRASH']);
const DAY_MS = 86_400_000;
const DAY_S = DAY_MS / 1000;

export interface ScanDeps {
  mailboxes: Pick<PrincipalMailboxes, 'list' | 'ceoClient' | 'calendarClient'>;
  logger: Logger;
  now: Date;
  /** Pause between the scan's calls and before a calendar retry. Defaults to a real timer; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ScanResult {
  messages: NylasMessageSummary[];
  sentBodies: NylasMessageFull[];
  events: NylasCalendarEvent[];
  principalAddresses: string[];
  coverage: HistorySummary['coverage'];
  /** Senders seen on older Sent mail: for the voice sample only, never the summary's principal. */
  voiceAddresses?: string[];
}

/** Longest pause before a calendar retry, as for the mail listing's backoff. */
const MAX_CALENDAR_DELAY_MS = 30_000;

/** nylasStatus, plus the calendar SDK's timeout (no status of its own) as status 0: a failed fetch. */
function scanStatus(err: unknown): number | undefined {
  return err instanceof NylasSdkTimeoutError ? 0 : nylasStatus(err);
}

/** A calendar error worth one paced retry: a 429, or status 0. */
function isRateLimitEnd(err: unknown): boolean {
  const status = scanStatus(err);
  return status === 429 || status === 0;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function scanHistory(deps: ScanDeps, mailboxIds: string[]): Promise<ScanResult> {
  const { logger, now } = deps;
  const sleep = deps.sleep ?? realSleep;
  const from = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
  const receivedAfter = Math.floor(from.getTime() / 1000);
  const receivedBefore = Math.floor(now.getTime() / 1000);

  const coverage: HistorySummary['coverage'] = { messagesRead: 0, eventsRead: 0, requests: 0, rateLimited: 0, errors: 0, truncated: false };
  /** Steps ended by a transient error of any kind (429 included); a total outage throws on it. */
  let stepsEndedOnError = 0;
  const messages: NylasMessageSummary[] = [];
  /** Sent mail read only for the voice sample. Not part of the 90-day summary. */
  const voiceSent: NylasMessageSummary[] = [];
  /** How many of those are kept. They count toward MAX_MESSAGES; `messages` does not include them. */
  let voiceListed = 0;
  // Rows the oldest-date probes read and did not keep: they still count toward MAX_MESSAGES.
  let probeListed = 0;
  /** Pre-cutoff listing stopped on a cap or error, so an empty result does not prove there is no older mail. */
  let preAiIncomplete = false;
  const sentBodies: NylasMessageFull[] = [];
  const events = new Map<string, NylasCalendarEvent>();
  const mailboxOf = new Map<string, string>();
  const started = Date.now();

  const views = await deps.mailboxes.list();
  const wanted = new Set(mailboxIds);
  const selected = views.filter((v) => wanted.has(v.id));
  const missing = mailboxIds.filter((id) => !views.some((v) => v.id === id));
  if (missing.length > 0) {
    logger.warn({ missing }, 'deep-dive scan: mailboxes no longer connected; scanning the rest');
    coverage.truncated = true;
  }
  // Senders seen only on older Sent mail: voice eligibility only, never the summary's principal.
  const voiceSenders = new Set<string>();
  const principal = new Set(selected.map((v) => normaliseAddress(v.address)).filter((a) => a !== ''));

  const clients = new Map<string, CeoNylasClient>();
  const ceo = async (id: string): Promise<CeoNylasClient> => {
    let c = clients.get(id);
    if (!c) {
      c = await deps.mailboxes.ceoClient(id, logger);
      clients.set(id, c);
    }
    return c;
  };

  // A cap skips the rest of that step (and any later step that needs requests) and marks the
  // scan truncated; it does not throw, so the steps after it still get their reserved share.
  const capped = (reason: string, fields: Record<string, unknown> = {}): void => {
    logger.warn({ reason, requests: coverage.requests, ...fields }, 'deep-dive scan: cap reached; summarising what was read');
    coverage.truncated = true;
  };
  const haveBudget = (limit: number, what: string): boolean => {
    if (coverage.requests < limit) return true;
    capped(`request cap before ${what}`);
    return false;
  };

  // A transient end (429, 5xx, failed fetch) is scoped to the step it happened in: that step
  // stops, the scan is marked truncated, and the remaining steps still run.
  const endedOnError = (kind: ListingEndKind, what: string, fields: Record<string, unknown>, err?: unknown): void => {
    coverage.truncated = true;
    // A failed historical lookup or body fetch only costs the voice sample, so it is not evidence of an outage.
    if (what !== 'older sent' && what !== 'oldest sent' && what !== 'voice bodies') stepsEndedOnError++;
    if (kind !== 'rate_limited') coverage.errors++;
    logger.warn(
      { ...(err !== undefined ? { err } : {}), kind, what, ...fields, requests: coverage.requests, rateLimited: coverage.rateLimited },
      'deep-dive scan: Nylas failed past its retries; ending this step early and moving on',
    );
  };
  // Any other error propagates (the run fails).
  async function step(what: string, fields: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      const kind = transientEndKind(scanStatus(err));
      if (kind === null) throw err;
      endedOnError(kind, what, fields, err);
    }
  }

  // A PAGE_DELAY_MS pause before each call the scan makes, except its first, so step and mailbox
  // boundaries keep the pace too. listAllMessages paces its own later pages.
  let calledBefore = false;
  const pace = async (): Promise<void> => {
    if (calledBefore) await sleep(PAGE_DELAY_MS);
    calledBefore = true;
  };

  // The calendar client (Nylas SDK) does not retry a 429, so give each calendar call one retry
  // after a pause that doubles with every 429 this scan has seen on the calendar side. `run`
  // counts its own requests (a retried listing starts again from its first page).
  let calendarDelayMs = PAGE_DELAY_MS;
  async function calendarCall<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (!isRateLimitEnd(err)) throw err;
      coverage.rateLimited++;
      calendarDelayMs = Math.min(calendarDelayMs * 2, MAX_CALENDAR_DELAY_MS);
      await sleep(calendarDelayMs);
      return run();
    }
  }

  async function readCalendar(id: string): Promise<void> {
    if (!haveBudget(MAX_REQUESTS, 'listCalendars')) return;
    const client = await deps.mailboxes.calendarClient(id);
    await pace();
    const primary = (await calendarCall(() => {
      coverage.requests++;
      return client.listCalendars();
    })).find((c) => c.isPrimary);
    if (!primary) {
      // Nothing read from this calendar: the coverage must not read as complete.
      logger.warn({ mailboxId: id }, 'deep-dive scan: no primary calendar; skipping this calendar');
      coverage.truncated = true;
      return;
    }
    for (let start = from.getTime(); start < now.getTime(); start += CALENDAR_WINDOW_DAYS * DAY_MS) {
      if (!haveBudget(MAX_REQUESTS, 'listEvents')) return;
      await pace();
      const end = Math.min(start + CALENDAR_WINDOW_DAYS * DAY_MS, now.getTime());
      let incomplete = false;
      const batch = await calendarCall(() =>
        client.listEvents(primary.id, new Date(start).toISOString(), new Date(end).toISOString(), {
          limit: LIST_EVENTS_MAX_TOTAL,
          expandRecurring: true,
          onIncomplete: () => {
            incomplete = true;
          },
          // Count every page request as it goes out; pace the pages after the first.
          beforePage: async (page) => {
            if (page > 0) await sleep(PAGE_DELAY_MS);
            coverage.requests++;
          },
        }),
      );
      for (const e of batch) if (!events.has(e.id)) events.set(e.id, e);
      if (incomplete || batch.length >= LIST_EVENTS_MAX_TOTAL) {
        capped('calendar window listing incomplete', { mailboxId: id, windowStart: new Date(start).toISOString() });
      }
    }
  }

  /** List one mailbox's mail: the Sent folder (`folder` set), or all received mail (`folder` null). */
  async function readFolder(id: string, folder: string | null, requestLimit: number): Promise<void> {
    const what = folder ?? 'received';
    const maxScan = MAX_MESSAGES - messages.length - voiceListed - probeListed;
    if (maxScan <= 0) {
      capped(`message cap before ${what}`);
      return;
    }
    if (!haveBudget(requestLimit, what)) return;
    const client = await ceo(id);
    await pace();
    const result = await client.listAllMessages({
      ...(folder !== null ? { folder } : {}),
      receivedAfter,
      receivedBefore,
      maxScan,
      pageDelayMs: PAGE_DELAY_MS,
      onPage: ({ requests, rateLimited }) => {
        coverage.requests += requests;
        if (rateLimited) coverage.rateLimited++;
        return coverage.requests < requestLimit;
      },
    });
    for (const m of result.messages) {
      // A message can sit in both listings (self-sent mail is labelled INBOX and SENT): count it once.
      if (mailboxOf.has(m.id)) continue;
      if (folder === null && m.folders.some((f) => NOT_RECEIVED_FOLDERS.has(f))) continue;
      messages.push(m);
      mailboxOf.set(m.id, id);
      if (folder === SENT_FOLDER) {
        const sender = normaliseAddress(m.from[0]?.email);
        if (sender !== '') principal.add(sender);
      }
    }
    if (result.endedOn !== undefined) endedOnError(result.endedOn, what, { mailboxId: id, kept: result.messages.length });
    else if (result.truncated) capped(`${what} listing hit a cap`, { mailboxId: id });
  }

  // Listings for the voice sample stop here, so the body fetches keep their reserved requests.
  const voiceRequestLimit = MAX_REQUESTS - VOICE_SAMPLE_SIZE;

  function voiceRoom(): number {
    return MAX_MESSAGES - messages.length - voiceListed - probeListed;
  }

  /** `incoming`: pages not kept yet, whose senders count as the principal's, as final selection will. */
  function voiceSampleFull(
    batch: readonly NylasMessageSummary[],
    order: 'newest' | 'oldest' = 'newest',
    incoming: readonly NylasMessageSummary[] = [],
  ): boolean {
    const own = voiceOwn();
    for (const m of incoming) {
      const sender = normaliseAddress(m.from[0]?.email);
      if (sender !== '') own.add(sender);
    }
    return pickVoiceCandidates(batch, own, VOICE_SAMPLE_SIZE, order).length >= VOICE_SAMPLE_SIZE;
  }

  function voiceOwn(): Set<string> {
    return new Set([...principal, ...voiceSenders]);
  }

  /** `probed`: rows an oldest-date probe already charged; keeping one moves its charge to `voiceListed`. */
  function keepVoice(id: string, batch: readonly NylasMessageSummary[], probed = false): void {
    for (const m of batch) {
      if (probed) probeListed--;
      if (mailboxOf.has(m.id)) {
        if (probed) probeListed++;
        continue;
      }
      if (!probed && voiceRoom() <= 0) {
        capped('message cap during older sent');
        preAiIncomplete = true;
        return;
      }
      voiceSent.push(m);
      mailboxOf.set(m.id, id);
      voiceListed++;
      const sender = normaliseAddress(m.from[0]?.email);
      if (sender !== '') voiceSenders.add(sender);
    }
  }

  interface ListedSent {
    messages: NylasMessageSummary[];
    /** The range was fully read. False on a cap, an error, or a cursor left unread. */
    complete: boolean;
  }

  /** One Sent listing inside the voice-sample budget. `stop` sees messages as each page arrives. */
  async function listSent(
    id: string,
    bounds: { receivedAfter?: number; receivedBefore?: number },
    opts: { maxScan?: number; stop?: (soFar: readonly NylasMessageSummary[]) => boolean; probe?: boolean } = {},
  ): Promise<ListedSent> {
    const maxScan = Math.min(opts.maxScan ?? voiceRoom(), voiceRoom());
    if (maxScan <= 0) {
      capped('message cap before older sent');
      preAiIncomplete = true;
      return { messages: [], complete: false };
    }
    if (!haveBudget(voiceRequestLimit, 'older sent')) {
      preAiIncomplete = true;
      return { messages: [], complete: false };
    }
    const client = await ceo(id);
    await pace();
    const soFar: NylasMessageSummary[] = [];
    let stopNow = false;
    const result = await client.listAllMessages({
      folder: SENT_FOLDER,
      ...bounds,
      maxScan,
      pageDelayMs: PAGE_DELAY_MS,
      onPage: ({ requests, rateLimited, messages: page }) => {
        coverage.requests += requests;
        if (rateLimited) coverage.rateLimited++;
        if (page) soFar.push(...page);
        if (opts.stop?.(soFar)) stopNow = true;
        return coverage.requests < voiceRequestLimit && !stopNow;
      },
    });
    if (result.endedOn !== undefined) {
      endedOnError(result.endedOn, 'older sent', { mailboxId: id, kept: result.messages.length });
      return { messages: result.messages, complete: false };
    }
    // Oldest-date probe rows count against the message cap; keepVoice moves the charge of rows it keeps.
    if (opts.probe) probeListed += result.messages.length;
    // Stopping because the sample is full leaves older pages unread on purpose: not a truncation.
    if (result.truncated && !stopNow) capped('older sent listing hit a cap', { mailboxId: id });
    return { messages: result.messages, complete: !result.truncated };
  }

  /** Newest sent mail from before the cutoff. Enough to fill the sample, not the whole history. */
  async function readPreAi(id: string): Promise<void> {
    try {
      // Each mailbox lists its own newest pre-cutoff mail: the final pick takes the newest across all.
      const listed = await listSent(id, { receivedBefore: VOICE_PRE_AI_CUTOFF - 1 }, {
        stop: (soFar) => {
          const pre = soFar.filter((m) => m.date < VOICE_PRE_AI_CUTOFF);
          return voiceSampleFull(pre, 'newest', pre);
        },
      });
      keepVoice(id, listed.messages.filter((m) => m.date < VOICE_PRE_AI_CUTOFF));
      if (!listed.complete) preAiIncomplete = true;
    } catch (err) {
      preAiIncomplete = true;
      throw err;
    }
  }

  interface OldestSource {
    id: string;
    /** The whole gap fit in one page. */
    all?: NylasMessageSummary[];
    earliest?: number;
  }

  /**
   * Earliest sent date in [low, high). Nylas lists newest first, so this probes by halving
   * the range. A complete page's oldest message is the answer; a full page only narrows it.
   * 'none' means the range was read and is empty. 'unknown' means a cap or error stopped the search.
   */
  async function findEarliest(id: string, low: number, high: number): Promise<number | 'none' | 'unknown'> {
    let lo = low;
    let hi = high;
    // The smallest date a full page has shown: mail exists there even if every probe below it is empty.
    let found: number | undefined;
    for (let n = 0; n < 40 && lo < hi; n++) {
      const span = hi - lo;
      const probeAfter = lo;
      const probeBefore = span === 1 ? lo : lo + Math.floor(span / 2) - 1;
      const page = await listSent(id, { receivedAfter: probeAfter, receivedBefore: probeBefore }, {
        maxScan: NYLAS_MAX_LIST_LIMIT,
        stop: () => true,
        probe: true,
      });
      const hit = page.messages.filter((m) => m.date >= probeAfter && m.date <= probeBefore);
      if (hit.length === 0) {
        if (!page.complete) return 'unknown';
        lo = probeBefore + 1;
        continue;
      }
      const oldest = Math.min(...hit.map((m) => m.date));
      if (page.complete || oldest <= lo) return oldest;
      // A full newest-first page: anything older than its oldest row is still unread.
      found = oldest;
      hi = oldest;
    }
    return lo < hi ? 'unknown' : (found ?? 'none');
  }

  /**
   * Where this mailbox's oldest sent mail is, when nothing predates the cutoff. A gap that
   * fits in one page is the whole answer; a longer one is found by probing, then read forward.
   */
  async function discoverOldest(id: string): Promise<OldestSource | null> {
    if (receivedAfter <= VOICE_PRE_AI_CUTOFF) return null;
    const probe = await listSent(id, { receivedAfter: VOICE_PRE_AI_CUTOFF, receivedBefore: receivedAfter - 1 }, {
      maxScan: NYLAS_MAX_LIST_LIMIT,
      stop: () => true,
      probe: true,
    });
    const inGap = probe.messages.filter((m) => m.date >= VOICE_PRE_AI_CUTOFF && m.date < receivedAfter);
    // `complete` means the first page had no further cursor, so it is the whole gap.
    if (probe.complete) {
      // The whole gap stays charged as probe rows until the walk keeps them.
      return inGap.length > 0 ? { id, all: inGap } : null;
    }
    if (inGap.length === 0) {
      // A cursor is left but the page showed nothing: the oldest date is unknown, not absent.
      capped('oldest sent probe returned no usable page', { mailboxId: id });
      return null;
    }
    const upper = Math.min(...inGap.map((m) => m.date));
    const earlier = await findEarliest(id, VOICE_PRE_AI_CUTOFF, upper);
    if (earlier === 'unknown') {
      capped('oldest sent search incomplete', { mailboxId: id });
      return null;
    }
    return { id, earliest: earlier === 'none' ? upper : earlier };
  }

  async function readVoiceBodies(): Promise<void> {
    const sent = messages.filter((m) => m.folders.includes(SENT_FOLDER));
    const own = voiceOwn();
    const chosen = pickPreAiVoiceSample(voiceSent, own, VOICE_SAMPLE_SIZE);
    // Fallback (no pre-cutoff mail): the older mail comes first; the 90-day mail only fills what is left.
    if (!voiceSent.some((m) => m.date < VOICE_PRE_AI_CUTOFF) && chosen.length < VOICE_SAMPLE_SIZE) {
      const taken = new Set(chosen.map((m) => m.id));
      chosen.push(...pickVoiceCandidates(sent.filter((m) => !taken.has(m.id)), own, VOICE_SAMPLE_SIZE - chosen.length, 'oldest'));
    }
    for (const m of chosen) {
      if (!haveBudget(MAX_REQUESTS, 'getMessage')) return;
      await pace();
      coverage.requests++;
      try {
        sentBodies.push(await (await ceo(mailboxOf.get(m.id)!)).getMessage(m.id));
      } catch (err) {
        // Deleted since it was listed: one fewer sample, not a failed scan.
        if (nylasStatus(err) !== 404) throw err;
        logger.warn({ messageId: m.id }, 'deep-dive scan: sent message gone before its body was read; skipping it');
      }
    }
  }

  for (const v of selected) await step('calendar', { mailboxId: v.id }, () => readCalendar(v.id));
  // Leave room for the voice bodies after Sent and the older Sent listing.
  for (const v of selected) {
    await step(SENT_FOLDER, { mailboxId: v.id }, () => readFolder(v.id, SENT_FOLDER, voiceRequestLimit));
  }
  for (const v of selected) await step('older sent', { mailboxId: v.id }, () => readPreAi(v.id));
  // No mail before the cutoff, and the listing actually finished: the oldest sent mail is the
  // least likely to be AI-written. A cap leaves that unknown, so the 90-day sent mail stands.
  if (!voiceSent.some((m) => m.date < VOICE_PRE_AI_CUTOFF) && !preAiIncomplete) {
    const sources: OldestSource[] = [];
    for (const v of selected) {
      await step('oldest sent', { mailboxId: v.id }, async () => {
        const found = await discoverOldest(v.id);
        if (found) sources.push(found);
      });
    }
    // Read the mailboxes in time order. One mailbox's later mail must not fill the sample
    // while another's older mail is still unread (a long run of forwards, for instance).
    interface Walk {
      id: string;
      cursor: number;
      end: number;
      span: number;
      pending?: NylasMessageSummary[];
    }
    const walks: Walk[] = [];
    for (const s of sources) {
      if (s.all && s.all.length > 0) {
        const at = Math.min(...s.all.map((m) => m.date));
        walks.push({ id: s.id, cursor: at, end: at, span: 0, pending: s.all });
      } else if (s.earliest !== undefined) {
        walks.push({ id: s.id, cursor: s.earliest, end: receivedAfter, span: 7 * DAY_S });
      }
    }
    while (walks.length > 0 && !voiceSampleFull(voiceSent, 'oldest')) {
      walks.sort((a, b) => a.cursor - b.cursor || compareStrings(a.id, b.id));
      const w = walks[0]!;
      if (w.pending) {
        // Keep only what is older than the next walk starts, so a whole-gap page's later mail
        // does not fill the sample ahead of older mail from another mailbox.
        const until = walks[1]?.cursor ?? Number.POSITIVE_INFINITY;
        const take = w.pending.filter((m) => m.date <= until);
        const rest = w.pending.filter((m) => m.date > until);
        keepVoice(w.id, take.length > 0 ? take : w.pending, true);
        if (take.length === 0 || rest.length === 0) {
          walks.shift();
        } else {
          w.pending = rest;
          w.cursor = Math.min(...rest.map((m) => m.date));
        }
        continue;
      }
      if (w.cursor >= w.end) {
        walks.shift();
        continue;
      }
      const from = w.cursor;
      // Stop at the next mailbox's cursor too, so a widened window never reads past older mail
      // that mailbox still has to offer.
      const nextCursor = walks[1]?.cursor ?? Number.POSITIVE_INFINITY;
      const to = Math.max(from, Math.min(from + w.span - 1, w.end - 1, nextCursor));
      let stopWalk = false;
      await step('oldest sent', { mailboxId: w.id }, async () => {
        const listed = await listSent(w.id, { receivedAfter: from, receivedBefore: to });
        keepVoice(w.id, listed.messages.filter((m) => m.date >= from && m.date <= to));
        if (!listed.complete) {
          stopWalk = true;
          return;
        }
        const next = to + 1;
        w.cursor = next <= from ? w.end : next;
        w.span = Math.min(w.span * 2, 180 * DAY_S);
      });
      if (stopWalk || w.cursor === from) walks.shift();
    }
  }
  await step('voice bodies', {}, readVoiceBodies);
  for (const v of selected) await step('received', { mailboxId: v.id }, () => readFolder(v.id, null, MAX_REQUESTS));

  coverage.messagesRead = messages.length;
  coverage.eventsRead = events.size;
  if (messages.length === 0 && events.size === 0 && stepsEndedOnError > 0) {
    // Nothing read and Nylas kept failing: an outage, not an empty mailbox. Fail the run rather
    // than store a summary that says there is no history.
    logger.error({ ...coverage, stepsEndedOnError }, 'deep-dive scan: read nothing and every source failed');
    throw new Error(`deep-dive scan: read nothing; ${stepsEndedOnError} step(s) ended on a Nylas error`);
  }
  logger.info(
    { ...coverage, mailboxes: selected.length, durationMs: Date.now() - started },
    'deep-dive scan: finished',
  );
  return {
    messages,
    sentBodies,
    events: [...events.values()],
    principalAddresses: [...principal].sort(compareStrings),
    voiceAddresses: [...voiceSenders].sort(compareStrings),
    coverage,
  };
}
