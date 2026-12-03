import { NylasSdkTimeoutError } from 'nylas';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { scanHistory, type ScanDeps } from '../../../../src/onboarding/deep-dive/scan.js';
import { summarise } from '../../../../src/onboarding/deep-dive/history-summary.js';
import { MAX_MESSAGES, MAX_REQUESTS, VOICE_PRE_AI_CUTOFF, VOICE_SAMPLE_SIZE } from '../../../../src/onboarding/deep-dive/limits.js';
import {
  NylasApiError,
  type CeoNylasClient,
  type NylasMessageFull,
  type NylasMessageSummary,
} from '../../../../src/channels/email/ceo-nylas-client.js';
import type { NylasCalendarClient, NylasCalendarEvent } from '../../../../src/channels/calendar/nylas-calendar-client.js';
import type { PrincipalMailboxView } from '../../../../src/principal-mailboxes/service.js';

const logger = pino({ level: 'silent' });
const NOW = new Date('2026-11-23T12:00:00.000Z');

type ListOpts = NonNullable<Parameters<CeoNylasClient['listAllMessages']>[0]>;

function message(id: string, folder: string, from: string, to: string, date = Math.floor(NOW.getTime() / 1000) - 3600): NylasMessageSummary {
  return {
    id, threadId: `t-${id}`, subject: 'hi', from: [{ email: from }], to: [{ email: to }], cc: [],
    snippet: '', date, unread: false, folders: [folder], attachments: [],
  };
}

function inRange(m: NylasMessageSummary, o: ListOpts): boolean {
  return (o.receivedAfter === undefined || m.date >= o.receivedAfter)
    && (o.receivedBefore === undefined || m.date <= o.receivedBefore);
}

/** A fake mailbox: `pages(folder, bounds)` yields pages; each page reports `requestsPerPage` requests. */
function fakeMail(opts: {
  pages: (folder: string, bounds: ListOpts) => NylasMessageSummary[][] | 'endless';
  requestsPerPage?: number | ((bounds: ListOpts) => number);
  pageSize?: number;
  /** Date of every endless-mode message. Default: an hour before NOW, inside the 90-day window. */
  endlessDate?: (page: number, index: number) => number;
  endlessSubject?: (page: number, index: number) => string;
  listError?: unknown;
  getError?: unknown;
  /** A listing for which this returns true gets an empty first page that still has a cursor. */
  emptyWithCursor?: (o: ListOpts) => boolean;
  /** The listing of this folder ('' = received) returns its first page, then ends on this error kind. */
  endsOn?: { folder: string; kind: 'rate_limited' | 'server_error' | 'network' };
}) {
  const listCalls: ListOpts[] = [];
  /** Pages actually served, one entry per listAllMessages call. */
  const pageCounts: number[] = [];
  const getCalls: string[] = [];
  const known = new Map<string, NylasMessageSummary>();
  const remember = (batch: readonly NylasMessageSummary[]): void => {
    for (const m of batch) known.set(m.id, m);
  };
  const requestsOf = (o: ListOpts): number =>
    typeof opts.requestsPerPage === 'function' ? opts.requestsPerPage(o) : (opts.requestsPerPage ?? 1);
  const client = {
    listAllMessages: vi.fn(async (o: ListOpts = {}) => {
      listCalls.push(o);
      if (opts.listError !== undefined) throw opts.listError;
      const src = opts.pages(o.folder ?? '', o);
      if (opts.endsOn && opts.endsOn.folder === (o.folder ?? '') && src !== 'endless') {
        o.onPage?.({ requests: 1, rateLimited: false });
        return { messages: src[0] ?? [], truncated: true, endedOn: opts.endsOn.kind };
      }
      if (opts.emptyWithCursor?.(o)) {
        o.onPage?.({ requests: 1, rateLimited: false, messages: [] });
        return { messages: [], truncated: true };
      }
      const maxScan = o.maxScan ?? 500;
      const pageSize = opts.pageSize ?? 20;
      // Static fixtures are filtered to the requested range and re-paged, as Nylas would.
      if (src !== 'endless') {
        const matched = src.flat().filter((m) => inRange(m, o));
        const out: NylasMessageSummary[] = [];
        let served = 0;
        if (matched.length === 0) {
          o.onPage?.({ requests: requestsOf(o), rateLimited: false, messages: [] });
          pageCounts.push(1);
          return { messages: [], truncated: false };
        }
        for (let i = 0; i < matched.length; i += pageSize) {
          const page = matched.slice(i, i + pageSize);
          remember(page);
          out.push(...page);
          served++;
          const more = i + pageSize < matched.length;
          const keepGoing = o.onPage?.({ requests: requestsOf(o), rateLimited: false, messages: page });
          if (keepGoing === false || out.length >= maxScan) {
            pageCounts.push(served);
            return { messages: out.slice(0, maxScan), truncated: more || out.length > maxScan };
          }
        }
        pageCounts.push(served);
        return { messages: out.slice(0, maxScan), truncated: false };
      }
      const out: NylasMessageSummary[] = [];
      for (let i = 0; ; i++) {
        const page = Array.from({ length: pageSize }, (_, k) => {
          const m = message(`${o.folder}-${i}-${k}`, o.folder ?? '', 'ceo@acme.example.com', `p${i}-${k}@ext.example.com`, opts.endlessDate?.(i, k));
          return opts.endlessSubject ? { ...m, subject: opts.endlessSubject(i, k) } : m;
        }).filter((m) => inRange(m, o));
        // Endless messages share one era. A page outside the range means the stream is too.
        if (page.length === 0) {
          o.onPage?.({ requests: requestsOf(o), rateLimited: false, messages: [] });
          pageCounts.push(i + 1);
          return { messages: out, truncated: false };
        }
        remember(page);
        out.push(...page);
        const keepGoing = o.onPage?.({ requests: requestsOf(o), rateLimited: false, messages: page });
        if (keepGoing === false || out.length >= maxScan) {
          pageCounts.push(i + 1);
          return { messages: out.slice(0, maxScan), truncated: true };
        }
      }
    }),
    getMessage: vi.fn(async (id: string): Promise<NylasMessageFull> => {
      getCalls.push(id);
      if (opts.getError !== undefined) throw opts.getError;
      const base = known.get(id) ?? message(id, 'SENT', 'ceo@acme.example.com', 'a@b.example.com');
      return { ...base, bcc: [], body: '<p>hello</p>', labels: [] };
    }),
  };
  return { client: client as unknown as CeoNylasClient, listCalls, getCalls, pageCounts };
}

/** The Nylas SDK's error shape: `statusCode`, read by nylasStatus. */
function sdkError(statusCode: number): Error {
  return Object.assign(new Error(`nylas ${statusCode}`), { statusCode });
}

type ListEventsOpts = { expandRecurring?: boolean; onIncomplete?: () => void; beforePage?: (page: number) => void | Promise<void> };

function fakeCalendar(
  events: NylasCalendarEvent[] = [],
  opts: {
    /** Replaces the default listing (first call returns `events`, later ones none); `n` counts from 1. */
    listEvents?: (n: number, o: ListEventsOpts) => Promise<NylasCalendarEvent[]>;
    noPrimary?: boolean;
  } = {},
) {
  const calls: Array<{ calendarId: string; timeMin: string; timeMax: string; opts: unknown }> = [];
  const client = {
    listCalendars: vi.fn(async () => [
      { id: 'other', name: 'Other', description: '', timezone: 'UTC', isPrimary: false, readOnly: false, isOwnedByUser: true },
      { id: 'primary-cal', name: 'Me', description: '', timezone: 'UTC', isPrimary: !opts.noPrimary, readOnly: false, isOwnedByUser: true },
    ]),
    listEvents: vi.fn(async (calendarId: string, timeMin: string, timeMax: string, o?: ListEventsOpts) => {
      calls.push({ calendarId, timeMin, timeMax, opts: o });
      // Like the real client: one beforePage per 200-event page, the first before anything is read.
      await o?.beforePage?.(0);
      const out = opts.listEvents ? await opts.listEvents(calls.length, o ?? {}) : calls.length === 1 ? events : [];
      for (let p = 1; p < Math.ceil(out.length / 200); p++) await o?.beforePage?.(p);
      return out;
    }),
  };
  return { client: client as unknown as NylasCalendarClient, calls };
}

function calEvent(id: string): NylasCalendarEvent {
  return {
    id, title: 'x', description: '', location: '', startTime: 1, endTime: 2, startDate: null, endDate: null,
    participants: [], conferencing: null, status: 'confirmed', calendarId: 'primary-cal', busy: true, metadata: null,
  };
}

function view(id: string, address: string): PrincipalMailboxView {
  return { id, label: id, address, isDefault: false, triageStartAt: null };
}

function deps(
  views: PrincipalMailboxView[],
  mail: Record<string, CeoNylasClient>,
  cal: Record<string, NylasCalendarClient>,
): ScanDeps & { ceoClient: ReturnType<typeof vi.fn>; calendarClient: ReturnType<typeof vi.fn> } {
  const ceoClient = vi.fn(async (id: string) => mail[id]!);
  const calendarClient = vi.fn(async (id: string) => cal[id]!);
  return {
    mailboxes: { list: async () => views, ceoClient, calendarClient },
    logger,
    now: NOW,
    sleep: async () => {},
    ceoClient,
    calendarClient,
  };
}

describe('scanHistory', () => {
  it('stops at MAX_REQUESTS and marks truncated', async () => {
    // Partial pages (5 messages) so the request cap, not the message cap, is what ends the scan.
    const mail = fakeMail({ pages: () => 'endless', pageSize: 5 });
    const cal = fakeCalendar();
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

    const result = await scanHistory(d, ['mb-1']);

    expect(result.coverage.truncated).toBe(true);
    expect(result.coverage.requests).toBe(MAX_REQUESTS);
    // Sent is read first and leaves room for the voice bodies; the inbox never starts.
    expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT']);
    expect(mail.getCalls).toHaveLength(VOICE_SAMPLE_SIZE);
    expect(result.coverage.messagesRead).toBe(result.messages.length);
    expect(result.sentBodies).toHaveLength(VOICE_SAMPLE_SIZE);
  });

  it('windows calendar listing in 7-day chunks across 90 days', async () => {
    const mail = fakeMail({ pages: () => [] });
    const event: NylasCalendarEvent = {
      id: 'e1', title: 'x', description: '', location: '', startTime: 1, endTime: 2, startDate: null, endDate: null,
      participants: [], conferencing: null, status: 'confirmed', calendarId: 'primary-cal', busy: true, metadata: null,
    };
    const cal = fakeCalendar([event]);
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

    const result = await scanHistory(d, ['mb-1']);

    expect(cal.calls).toHaveLength(13);
    expect(cal.calls.every((c) => c.calendarId === 'primary-cal')).toBe(true);
    expect(cal.calls.every((c) => (c.opts as { expandRecurring?: boolean }).expandRecurring === true)).toBe(true);
    expect(cal.calls[0]!.timeMin).toBe(new Date(NOW.getTime() - 90 * 86_400_000).toISOString());
    expect(cal.calls[12]!.timeMax).toBe(NOW.toISOString());
    for (let i = 1; i < cal.calls.length; i++) expect(cal.calls[i]!.timeMin).toBe(cal.calls[i - 1]!.timeMax);
    expect(result.events.map((e) => e.id)).toEqual(['e1']);
    expect(result.coverage).toMatchObject({ eventsRead: 1, truncated: false });
    // listCalendars + 13 listings; the 90-day Sent and received folders, plus the pre-cutoff
    // and gap probes (both empty), take one request each.
    expect(result.coverage.requests).toBe(18);
  });

  it('reads only the given mailbox ids', async () => {
    const one = fakeMail({ pages: () => [] });
    const two = fakeMail({
      pages: (folder) => (folder === 'SENT' ? [[message('s1', 'SENT', 'alias@two.example.com', 'pat@ext.example.com')]] : []),
    });
    const d = deps(
      [view('mb-1', 'one@acme.example.com'), view('mb-2', 'Two@Acme.example.com'), view('mb-3', 'three@acme.example.com')],
      { 'mb-1': one.client, 'mb-2': two.client, 'mb-3': one.client },
      { 'mb-1': fakeCalendar().client, 'mb-2': fakeCalendar().client, 'mb-3': fakeCalendar().client },
    );

    const result = await scanHistory(d, ['mb-2']);

    expect(d.ceoClient.mock.calls.map((c) => c[0])).toEqual(['mb-2']);
    expect(d.calendarClient.mock.calls.map((c) => c[0])).toEqual(['mb-2']);
    expect(one.listCalls).toEqual([]);
    expect(result.principalAddresses).toEqual(['alias@two.example.com', 'two@acme.example.com']);
  });

  it('ends the scan as truncated, not failed, when a listing exhausts its 429 retries', async () => {
    const mail = fakeMail({ pages: () => [], listError: new NylasApiError(429, 'listAllMessages', 'rate limited') });
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar([calEvent('e1')]).client });

    const result = await scanHistory(d, ['mb-1']);

    // Each listing step ends on its own. The older Sent listing is tried after the 90-day one
    // gives up, and it throws before the gap probe; the inbox is still tried.
    expect(result.coverage.truncated).toBe(true);
    expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', undefined]);
  });

  describe('transient Nylas failures', () => {
    it('keeps the pages read before a late failure and marks the step truncated', async () => {
      const mail = fakeMail({
        pages: (folder) => (folder === 'SENT' ? [] : [[message('r1', 'INBOX', 'pat@ext.example.com', 'ceo@acme.example.com')]]),
        endsOn: { folder: '', kind: 'server_error' },
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

      const result = await scanHistory(d, ['mb-1']);

      expect(result.messages.map((m) => m.id)).toEqual(['r1']);
      expect(result.coverage).toMatchObject({ truncated: true, errors: 1, messagesRead: 1 });
    });

    it.each([
      ['a 5xx', new NylasApiError(502, 'listAllMessages', 'bad gateway')],
      ['a failed fetch', new NylasApiError(0, 'listAllMessages', 'fetch failed')],
    ])('a step failing on its first request with %s is truncated, not fatal', async (_n, err) => {
      const mail = fakeMail({ pages: () => [], listError: err });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar([calEvent('e1')]).client });

      const result = await scanHistory(d, ['mb-1']);

      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', undefined]);
      expect(result.events.map((e) => e.id)).toEqual(['e1']);
      expect(result.coverage).toMatchObject({ truncated: true, errors: 3 });
    });

    it('a total outage (nothing read, steps failed) throws', async () => {
      const mail = fakeMail({ pages: () => [], listError: new NylasApiError(503, 'listAllMessages', 'unavailable') });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

      await expect(scanHistory(d, ['mb-1'])).rejects.toThrow(/read nothing/);
    });

    it('an empty mailbox with no errors succeeds', async () => {
      const mail = fakeMail({ pages: () => [] });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

      const result = await scanHistory(d, ['mb-1']);

      expect(result.coverage).toMatchObject({ messagesRead: 0, eventsRead: 0, errors: 0, truncated: false });
    });
  });

  describe('received mail', () => {
    it('lists every folder, keeps archived mail and drops spam, trash and drafts', async () => {
      const archived = message('arch', 'IMPORTANT', 'pat@ext.example.com', 'ceo@acme.example.com');
      const received = [
        archived,
        message('inb', 'INBOX', 'sam@ext.example.com', 'ceo@acme.example.com'),
        message('spam', 'SPAM', 'x@ext.example.com', 'ceo@acme.example.com'),
        message('trash', 'TRASH', 'y@ext.example.com', 'ceo@acme.example.com'),
        message('draft', 'DRAFT', 'ceo@acme.example.com', 'z@ext.example.com'),
        message('sent-late', 'SENT', 'ceo@acme.example.com', 'w@ext.example.com'),
      ];
      const mail = fakeMail({ pages: (folder) => (folder === 'SENT' ? [] : [received]) });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

      const result = await scanHistory(d, ['mb-1']);

      expect(mail.listCalls.filter((c) => c.folder === undefined)).toHaveLength(1);
      expect(result.messages.map((m) => m.id)).toEqual(['arch', 'inb']);
    });
  });

  it('propagates an auth failure', async () => {
    const mail = fakeMail({ pages: () => [], listError: new NylasApiError(401, 'listAllMessages', 'unauthorized') });
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

    await expect(scanHistory(d, ['mb-1'])).rejects.toMatchObject({ status: 401 });
  });

  describe('calendar and voice failure paths', () => {
    const event = (id: string): NylasCalendarEvent => ({
      id, title: 'x', description: '', location: '', startTime: 1, endTime: 2, startDate: null, endDate: null,
      participants: [], conferencing: null, status: 'confirmed', calendarId: 'primary-cal', busy: true, metadata: null,
    });
    const sentPage = [[message('s1', 'SENT', 'ceo@acme.example.com', 'pat@ext.example.com'), message('s2', 'SENT', 'ceo@acme.example.com', 'sam@ext.example.com')]];

    it('a calendar 429 storm ends the calendar step only: Sent and received mail are still read', async () => {
      const mail = fakeMail({ pages: (folder) => (folder === 'SENT' ? sentPage : [[message('i1', 'INBOX', 'pat@ext.example.com', 'ceo@acme.example.com')]]) });
      // Window 1 succeeds; window 2 is rate-limited on the call and on its one retry.
      const cal = fakeCalendar([], {
        listEvents: async (n) => {
          if (n === 1) return [event('e1')];
          throw sdkError(429);
        },
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(cal.calls).toHaveLength(3); // window 1, window 2, window 2 retried — then the step ends
      expect(result.events.map((e) => e.id)).toEqual(['e1']); // read before the storm, kept
      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', 'SENT', undefined]);
      expect(result.messages.map((m) => m.id)).toEqual(['s1', 's2', 'i1']);
      expect(result.coverage).toMatchObject({ truncated: true, rateLimited: 1 });
    });

    it('retries a rate-limited calendar window once and carries on', async () => {
      const mail = fakeMail({ pages: () => [] });
      let failed = false;
      const cal = fakeCalendar([], {
        listEvents: async (n) => {
          if (n === 2 && !failed) {
            failed = true;
            throw sdkError(429);
          }
          return [];
        },
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(cal.calls).toHaveLength(14); // 13 windows + the one retry
      expect(result.coverage).toMatchObject({ truncated: false, rateLimited: 1 });
    });

    it('treats an SDK timeout as transient: retried once, then only the calendar step ends', async () => {
      const mail = fakeMail({ pages: (folder) => (folder === 'SENT' ? sentPage : []) });
      const cal = fakeCalendar([], {
        listEvents: async (n) => {
          if (n === 1) return [event('e1')];
          throw new NylasSdkTimeoutError('https://api.example.com/v3/grants/g/events', 90_000);
        },
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(cal.calls).toHaveLength(3);
      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', 'SENT', undefined]);
      expect(result.coverage).toMatchObject({ truncated: true, errors: 1 });
    });

    it('caps the calendar retry pause and paces every call after the first', async () => {
      const mail = fakeMail({ pages: (folder) => (folder === 'SENT' ? sentPage : []) });
      const retried = new Set<number>();
      // Every window is rate-limited once, then succeeds on its retry.
      let window = 0;
      const cal = fakeCalendar([], {
        listEvents: async () => {
          if (!retried.has(window)) {
            retried.add(window);
            throw sdkError(429);
          }
          window++;
          return [];
        },
      });
      const sleeps: number[] = [];
      const d = { ...deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client }), sleep: async (ms: number) => { sleeps.push(ms); } };

      const result = await scanHistory(d, ['mb-1']);

      expect(result.coverage).toMatchObject({ truncated: false, rateLimited: 13 });
      expect(Math.max(...sleeps)).toBe(30_000);
      // listCalendars, 13 windows, Sent, pre-cutoff, gap, 2 bodies, received: 20 calls, 19 paced; plus 13 retry pauses.
      expect(sleeps.filter((ms) => ms === 1000)).toHaveLength(19);
      expect(sleeps).toHaveLength(19 + 13);
    });

    it('propagates a calendar auth failure', async () => {
      const mail = fakeMail({ pages: () => [] });
      const cal = fakeCalendar([], { listEvents: async () => { throw sdkError(401); } });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      await expect(scanHistory(d, ['mb-1'])).rejects.toMatchObject({ statusCode: 401 });
      expect(mail.listCalls).toEqual([]);
    });

    it('skips a mailbox with no primary calendar and still reads its mail', async () => {
      const mail = fakeMail({ pages: (folder) => (folder === 'SENT' ? sentPage : []) });
      const cal = fakeCalendar([], { noPrimary: true });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(cal.calls).toEqual([]);
      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', 'SENT', undefined]);
      expect(result.events).toEqual([]);
      expect(result.messages).toHaveLength(2);
      // An unread calendar is not complete coverage.
      expect(result.coverage.truncated).toBe(true);
    });

    it('counts and paces every page a calendar window takes, not one per window', async () => {
      const mail = fakeMail({ pages: () => [] });
      // Window 1 pages through 25 empty pages (the client's page cap) and returns nothing.
      const cal = fakeCalendar([], {
        listEvents: async (n, o) => {
          if (n === 1) for (let p = 1; p < 25; p++) await o.beforePage?.(p);
          return [];
        },
      });
      const sleeps: number[] = [];
      const d = { ...deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client }), sleep: async (ms: number) => { sleeps.push(ms); } };

      const result = await scanHistory(d, ['mb-1']);

      // listCalendars + 25 pages + 12 one-page windows + 90-day Sent, pre-cutoff, gap, received.
      expect(result.coverage.requests).toBe(1 + 25 + 12 + 4);
      // 17 calls paced by the scan, plus the window's 24 later pages.
      expect(sleeps.filter((ms) => ms === 1000)).toHaveLength(17 + 24);
    });

    it('marks truncated when a calendar window reports an incomplete listing', async () => {
      const mail = fakeMail({ pages: () => [] });
      const cal = fakeCalendar([], {
        listEvents: async (n, o) => {
          if (n === 4) o.onIncomplete?.();
          return [];
        },
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(cal.calls).toHaveLength(13); // the listing goes on; the window is just partial
      expect(result.coverage.truncated).toBe(true);
    });

    it('marks truncated when a calendar window hits the listing limit', async () => {
      const mail = fakeMail({ pages: () => [] });
      const full = Array.from({ length: 1000 }, (_, i) => event(`full-${i}`));
      const cal = fakeCalendar([], { listEvents: async (n) => (n === 1 ? full : []) });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': cal.client });

      const result = await scanHistory(d, ['mb-1']);

      expect(result.coverage.truncated).toBe(true);
      expect(result.coverage.eventsRead).toBe(1000);
      // 1 listCalendars + 5 pages for the full window + 12 empty windows + 4 mail listings.
      expect(result.coverage.requests).toBe(22);
    });

    it('a voice-body 429 ends the voice step only: received mail is still read', async () => {
      const mail = fakeMail({
        pages: (folder) => (folder === 'SENT' ? sentPage : [[message('i1', 'INBOX', 'pat@ext.example.com', 'ceo@acme.example.com')]]),
        getError: new NylasApiError(429, 'getMessage', 'rate limited'),
      });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

      const result = await scanHistory(d, ['mb-1']);

      expect(mail.getCalls).toEqual(['s1']); // same date, so oldest-first and newest-first agree; the step stops at the first 429
      expect(result.sentBodies).toEqual([]);
      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT', 'SENT', undefined]);
      expect(result.messages.map((m) => m.id)).toContain('i1');
      expect(result.coverage.truncated).toBe(true);
    });
  });

  it('marks coverage truncated when a requested mailbox is no longer connected', async () => {
    const mail = fakeMail({ pages: () => [] });
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

    const result = await scanHistory(d, ['mb-1', 'mb-gone']);

    expect(mail.listCalls).toHaveLength(4); // 90-day Sent, pre-cutoff, gap, received
    expect(result.coverage.truncated).toBe(true);
  });

  it('counts a message in both Inbox and Sent once', async () => {
    const self = message('self-1', 'SENT', 'ceo@acme.example.com', 'ceo@acme.example.com');
    const mail = fakeMail({ pages: () => [[self]] });
    const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });

    const result = await scanHistory(d, ['mb-1']);

    expect(result.messages.map((m) => m.id)).toEqual(['self-1']);
    expect(result.coverage.messagesRead).toBe(1);
  });

  describe('voice sample from before the AI cutoff', () => {
    const at = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
    const sent = (id: string, to: string, date: number, subject = 'hi') => ({
      ...message(id, 'SENT', 'ceo@acme.example.com', to, date),
      subject,
    });

    function scan(
      pages: (folder: string, bounds: ListOpts) => NylasMessageSummary[][] | 'endless',
      extra: Partial<Omit<Parameters<typeof fakeMail>[0], 'pages'>> = {},
    ) {
      const mail = fakeMail({ pages, ...extra });
      const d = deps([view('mb-1', 'ceo@acme.example.com')], { 'mb-1': mail.client }, { 'mb-1': fakeCalendar().client });
      return { mail, run: () => scanHistory(d, ['mb-1']) };
    }

    it('uses the newest pre-cutoff mail and leaves the 90-day summary alone', async () => {
      const old = [
        sent('old-jan', 'ann@old.example.com', at('2022-01-15T12:00:00Z')),
        sent('old-nov', 'bob@old.example.com', at('2022-11-01T12:00:00Z')),
        sent('old-fwd', 'sam@old.example.com', at('2022-11-20T12:00:00Z'), 'Fwd: notes'),
        sent('on-cutoff', 'edge@old.example.com', VOICE_PRE_AI_CUTOFF),
      ];
      const recent = sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'));
      const inbox = [message('inb', 'INBOX', 'new@recent.example.com', 'ceo@acme.example.com', at('2026-11-02T12:00:00Z'))];
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [[...old, recent]] : [inbox]));
      const result = await run();

      expect(mail.getCalls).toEqual(['old-nov', 'old-jan']);
      expect(result.sentBodies.map((m) => m.date < VOICE_PRE_AI_CUTOFF)).toEqual([true, true]);
      expect(result.messages.map((m) => m.id)).toEqual(['recent', 'inb']);
      expect(result.coverage.truncated).toBe(false);

      const summary = summarise({
        messages: result.messages,
        sentBodies: result.sentBodies,
        events: result.events,
        principalAddresses: result.principalAddresses,
        window: { from: new Date(NOW.getTime() - 90 * 86_400_000), to: NOW },
        coverage: result.coverage,
        timezone: 'America/Toronto',
      });
      expect(summary.voiceSample.map((v) => v.messageId)).toEqual(['old-nov', 'old-jan']);
      expect(summary.correspondents.map((c) => c.email)).toEqual(['new@recent.example.com']);
      expect(summary.correspondents[0]).toMatchObject({ received: 1, sent: 1 });
    });

    it('uses the oldest sent mail in the window when nothing is older', async () => {
      const rows = [
        sent('newer', 'a@x.example.com', at('2026-11-20T12:00:00Z')),
        sent('older', 'b@x.example.com', at('2026-09-01T12:00:00Z')),
        sent('mid', 'a@x.example.com', at('2026-10-01T12:00:00Z')),
      ];
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [rows] : []));
      const result = await run();

      expect(mail.getCalls).toEqual(['older', 'mid', 'newer']);
      expect(result.coverage.truncated).toBe(false);
    });

    it('uses the oldest mail between the cutoff and the window when the gap is long', async () => {
      // Newest first, more than one Nylas page, so the earliest date is not on the first page.
      const gap = Array.from({ length: 25 }, (_, i) =>
        sent(`gap-${i}`, `p${i}@old.example.com`, at('2025-06-01T12:00:00Z') - i * 30 * 86_400),
      );
      const recent = [sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'))];
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [[...gap, ...recent]] : []));
      const result = await run();

      expect(mail.getCalls[0]).toBe('gap-24');
      expect(mail.getCalls).toContain('gap-0');
      expect(mail.getCalls).toContain('recent');
      expect(result.messages.map((m) => m.id)).toEqual(['recent']);
      expect(result.coverage.truncated).toBe(false);
    });

    it('reads an older mailbox before a newer one can fill the sample', async () => {
      const later = Array.from({ length: 60 }, (_, i) =>
        sent(`a-${i}`, `p${i}@a.example.com`, at('2025-01-01T12:00:00Z') + i * 86_400));
      const forward = sent('a-fwd', 'x@a.example.com', at('2023-01-01T12:00:00Z'), 'Fwd: notes');
      const older = [
        sent('b-0', 'b0@b.example.com', at('2023-06-01T12:00:00Z')),
        sent('b-1', 'b1@b.example.com', at('2023-06-02T12:00:00Z')),
      ];
      const mailA = fakeMail({ pages: (folder) => (folder === 'SENT' ? [[...later].reverse().concat(forward)] : []) });
      const mailB = fakeMail({ pages: (folder) => (folder === 'SENT' ? [older] : []) });
      const d = deps(
        [view('mb-a', 'a@acme.example.com'), view('mb-b', 'b@acme.example.com')],
        { 'mb-a': mailA.client, 'mb-b': mailB.client },
        { 'mb-a': fakeCalendar().client, 'mb-b': fakeCalendar().client },
      );

      const result = await scanHistory(d, ['mb-a', 'mb-b']);

      expect(result.sentBodies[0]?.id).toBe('b-0');
      expect(result.sentBodies.map((m) => m.id)).toContain('b-1');
      expect(result.sentBodies.map((m) => m.id)).not.toContain('a-fwd');
      expect(result.coverage.truncated).toBe(false);
    });

    it('does not let a widening window read past another mailbox\'s older mail', async () => {
      const a = Array.from({ length: 60 }, (_, i) =>
        sent(`a-${i}`, `p${i}@a.example.com`, at('2025-01-01T12:00:00Z') + i * 86_400));
      const forward = sent('a-fwd', 'x@a.example.com', at('2023-01-01T12:00:00Z'), 'Fwd: notes');
      const b = [sent('b-0', 'b0@b.example.com', at('2025-01-03T18:00:00Z'))];
      const mailA = fakeMail({ pages: (folder) => (folder === 'SENT' ? [[...a].reverse().concat(forward)] : []) });
      const mailB = fakeMail({ pages: (folder) => (folder === 'SENT' ? [b] : []) });
      const d = deps(
        [view('mb-a', 'a@acme.example.com'), view('mb-b', 'b@acme.example.com')],
        { 'mb-a': mailA.client, 'mb-b': mailB.client },
        { 'mb-a': fakeCalendar().client, 'mb-b': fakeCalendar().client },
      );

      const result = await scanHistory(d, ['mb-a', 'mb-b']);
      const ids = result.sentBodies.map((m) => m.id);

      expect(ids).toContain('b-0');
      expect(ids.indexOf('a-2')).toBeLessThan(ids.indexOf('b-0'));
      expect(ids.indexOf('b-0')).toBeLessThan(ids.indexOf('a-3'));
    });

    it('marks truncated when an oldest-date probe returns an empty page with a cursor left', async () => {
      const { run } = scan(
        (folder) => (folder === 'SENT' ? [[sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'))]] : []),
        // The probe of the cutoff-to-window gap gets an empty page with a cursor left.
        { emptyWithCursor: (o) => o.receivedAfter === VOICE_PRE_AI_CUTOFF },
      );
      const result = await run();

      expect(result.coverage.truncated).toBe(true);
    });

    it('lets 90-day mail fill only the slots the older fallback mail leaves', async () => {
      const gap = Array.from({ length: VOICE_SAMPLE_SIZE }, (_, i) =>
        sent(`gap-${i}`, 'same@old.example.com', at('2025-01-01T12:00:00Z') + i * 86_400));
      const recent = sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'));
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [[...gap].reverse().concat(recent)] : []));
      await run();

      expect(mail.getCalls).toHaveLength(VOICE_SAMPLE_SIZE);
      expect(mail.getCalls).not.toContain('recent');
      expect(mail.getCalls[0]).toBe('gap-0');
    });

    it('reads every mailbox\'s newest pre-cutoff mail before choosing the sample', async () => {
      const a = Array.from({ length: VOICE_SAMPLE_SIZE }, (_, i) =>
        sent(`a-${i}`, `p${i}@a.example.com`, at('2020-01-01T12:00:00Z') + i * 86_400));
      const b = [sent('b-new', 'bn@b.example.com', at('2022-11-01T12:00:00Z'))];
      const mailA = fakeMail({ pages: (folder) => (folder === 'SENT' ? [[...a].reverse()] : []) });
      const mailB = fakeMail({ pages: (folder) => (folder === 'SENT' ? [b] : []) });
      const d = deps(
        [view('mb-a', 'ceo@acme.example.com'), view('mb-b', 'ceo@acme.example.com')],
        { 'mb-a': mailA.client, 'mb-b': mailB.client },
        { 'mb-a': fakeCalendar().client, 'mb-b': fakeCalendar().client },
      );

      const result = await scanHistory(d, ['mb-a', 'mb-b']);
      const ids = result.sentBodies.map((m) => m.id);

      expect(ids[0]).toBe('b-new');
      expect(ids).toHaveLength(VOICE_SAMPLE_SIZE);
      expect(ids).not.toContain('a-0');
    });

    it('keeps an unfetched historical alias in the voice principal, not the summary one', async () => {
      const alias = { ...sent('gap-0', 'client@outside.example.com', at('2025-01-01T12:00:00Z')), from: [{ email: 'alias@acme.example.com' }] };
      const second = {
        ...sent('gap-1', 'x@outside.example.com', at('2025-01-02T12:00:00Z')),
        to: [{ email: 'alias@acme.example.com' }, { email: 'client@outside.example.com' }],
      };
      const { run } = scan((folder) => (folder === 'SENT' ? [[second, alias]] : []));
      const result = await run();

      expect(result.principalAddresses).toEqual(['ceo@acme.example.com']);
      expect(result.voiceAddresses).toContain('alias@acme.example.com');
      const summary = summarise({
        messages: result.messages,
        sentBodies: result.sentBodies.filter((m) => m.id === 'gap-1'),
        events: result.events,
        principalAddresses: result.principalAddresses,
        voiceAddresses: result.voiceAddresses ?? [],
        window: { from: new Date(NOW.getTime() - 90 * 86_400_000), to: NOW },
        coverage: result.coverage,
        timezone: 'America/Toronto',
      });
      expect(summary.voiceSample[0]?.to).toBe('client@outside.example.com');
      expect(summary.principalAddresses).toEqual(['ceo@acme.example.com']);
    });

    it('keeps a historical send-as address out of the summary principal', async () => {
      const former = { ...sent('gap-0', 'a@old.example.com', at('2025-01-01T12:00:00Z')), from: [{ email: 'former@old.example.com' }] };
      const { run } = scan((folder) => (folder === 'SENT' ? [[former]] : []));
      const result = await run();

      expect(result.sentBodies.map((m) => m.id)).toEqual(['gap-0']);
      expect(result.principalAddresses).toEqual(['ceo@acme.example.com']);
    });

    it('does not fail an empty 90-day scan because a historical body fetch failed', async () => {
      const old = sent('old-1', 'ann@old.example.com', at('2022-01-15T12:00:00Z'));
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [[old]] : []), {
        getError: new NylasApiError(503, 'getMessage', 'unavailable'),
      });
      const result = await run();

      expect(mail.getCalls).toEqual(['old-1']);
      expect(result.sentBodies).toEqual([]);
      expect(result.coverage.truncated).toBe(true);
    });

    it('keeps a historical send-as address from reclassifying recent mail in the summary', async () => {
      const former = { ...sent('gap-0', 'a@old.example.com', at('2025-01-01T12:00:00Z')), from: [{ email: 'former@old.example.com' }] };
      const recent = message('in-1', 'INBOX', 'former@old.example.com', 'ceo@acme.example.com');
      const { run } = scan((folder) => (folder === 'SENT' ? [[former]] : [[recent]]));
      const result = await run();

      const summary = summarise({
        messages: result.messages,
        sentBodies: result.sentBodies,
        events: result.events,
        principalAddresses: result.principalAddresses,
        window: { from: new Date(NOW.getTime() - 90 * 86_400_000), to: NOW },
        coverage: result.coverage,
        timezone: 'America/Toronto',
      });
      expect(summary.principalAddresses).toEqual(['ceo@acme.example.com']);
      expect(summary.correspondents.map((c) => c.email)).toContain('former@old.example.com');
    });

    it('does not fail an empty 90-day scan because the older Sent listing failed', async () => {
      const { run } = scan((_folder, bounds) => {
        if (bounds.receivedBefore === VOICE_PRE_AI_CUTOFF - 1) throw new NylasApiError(503, 'listAllMessages', 'unavailable');
        return [];
      });
      const result = await run();

      expect(result.coverage.truncated).toBe(true);
    });

    it('stops listing pre-cutoff mail once the sample is full', async () => {
      const old = Array.from({ length: 200 }, (_, i) =>
        sent(`old-${i}`, `r${i}@old.example.com`, VOICE_PRE_AI_CUTOFF - 1 - i * 60),
      );
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [old] : []));
      const result = await run();

      expect(mail.pageCounts[1]).toBe(3); // 60 messages, three pages of 20
      expect(mail.getCalls).toHaveLength(VOICE_SAMPLE_SIZE);
      expect(mail.getCalls[0]).toBe('old-0');
      expect(result.coverage.truncated).toBe(false);
    });

    it('counts the older listing against the request cap and still fetches the reserved bodies', async () => {
      const { mail, run } = scan(
        (folder, bounds) => {
          if (folder !== 'SENT') return [];
          if (bounds.receivedBefore !== undefined && bounds.receivedBefore < VOICE_PRE_AI_CUTOFF) return 'endless';
          return [[sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'))]];
        },
        {
          pageSize: 5,
          endlessDate: () => VOICE_PRE_AI_CUTOFF - 86_400,
          endlessSubject: (page) => (page === 0 ? 'hello' : 'Fwd: note'),
        },
      );
      const result = await run();

      // Calendar (14) + 90-day Sent (1) + older pages up to the reserved limit + 5 bodies + received.
      const listed = 14 + 1;
      const olderPages = MAX_REQUESTS - VOICE_SAMPLE_SIZE - listed;
      expect(mail.getCalls).toEqual(['SENT-0-0', 'SENT-0-1', 'SENT-0-2', 'SENT-0-3', 'SENT-0-4']);
      expect(result.messages.map((m) => m.id)).toEqual(['recent']);
      expect(result.coverage.truncated).toBe(true);
      expect(result.coverage.requests).toBe(listed + olderPages + mail.getCalls.length + 1);
      expect(result.coverage.requests).toBeLessThanOrEqual(MAX_REQUESTS);
    });

    it('keeps whole-gap probe rows no mailbox consumed charged against the message cap', async () => {
      // Four mailboxes, each with one complete page of gap mail. The first fills the sample,
      // so the other three's pending rows are never kept and stay charged.
      const month = ['2025-01', '2025-02', '2025-03', '2025-04'];
      const boxes = month.map((m, b) => {
        const rows = Array.from({ length: 20 }, (_, i) =>
          sent(`m${b}-${i}`, `p${b}-${i}@old.example.com`, at(`${m}-01T12:00:00Z`) + i * 3600));
        return fakeMail({ pages: (folder) => (folder === 'SENT' ? [rows] : 'endless') });
      });
      const d = deps(
        boxes.map((_, b) => view(`mb-${b}`, 'ceo@acme.example.com')),
        Object.fromEntries(boxes.map((m, b) => [`mb-${b}`, m.client])),
        Object.fromEntries(boxes.map((_, b) => [`mb-${b}`, fakeCalendar().client])),
      );
      const result = await scanHistory(d, boxes.map((_, b) => `mb-${b}`));

      expect(result.sentBodies).toHaveLength(VOICE_SAMPLE_SIZE);
      expect(result.sentBodies.some((m) => m.id.startsWith('m3-'))).toBe(false);
      const received = boxes.flatMap((m) => m.listCalls).filter((c) => c.folder === undefined);
      // 60 kept from the first three + the fourth's 20 still charged = 80 rows off the cap, none refunded.
      expect(received.length).toBeGreaterThan(0);
      for (const c of received) expect(c.maxScan).toBeLessThanOrEqual(MAX_MESSAGES - 80);
      expect(result.messages.length + 80).toBeLessThanOrEqual(MAX_MESSAGES);
    });

    it('charges a kept whole-gap row once, not as a probe row and a voice row', async () => {
      const rows = Array.from({ length: 20 }, (_, i) =>
        sent(`gap-${i}`, `p${i}@old.example.com`, at('2025-01-01T12:00:00Z') + i * 3600));
      const { mail, run } = scan((folder) => (folder === 'SENT' ? [rows] : 'endless'));
      await run();

      const received = mail.listCalls.filter((c) => c.folder === undefined);
      expect(received.length).toBeGreaterThan(0);
      for (const c of received) expect(c.maxScan).toBe(MAX_MESSAGES - 20);
    });

    it('counts the older listing against the message cap without mixing it into the summary', async () => {
      const { mail, run } = scan(
        (folder, bounds) => {
          if (folder !== 'SENT') return [];
          if (bounds.receivedBefore !== undefined && bounds.receivedBefore < VOICE_PRE_AI_CUTOFF) return 'endless';
          return [[sent('recent', 'new@recent.example.com', at('2026-11-01T12:00:00Z'))]];
        },
        {
          pageSize: 20,
          endlessDate: () => VOICE_PRE_AI_CUTOFF - 86_400,
          endlessSubject: () => 'Fwd: note',
        },
      );
      const result = await run();

      expect(result.messages.map((m) => m.id)).toEqual(['recent']);
      expect(result.coverage.messagesRead).toBe(1);
      expect(result.coverage.truncated).toBe(true);
      expect(mail.getCalls).toEqual([]);
      expect(mail.listCalls.map((c) => c?.folder)).toEqual(['SENT', 'SENT']);
      expect(result.coverage.requests).toBeLessThan(MAX_REQUESTS - VOICE_SAMPLE_SIZE);
    });
  });
});
