import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  NylasApiError,
  type CeoNylasClient,
  type NylasMessageFull,
  type NylasMessageSummary,
} from '../../../../src/channels/email/ceo-nylas-client.js';
import { gatherCalibrationCases, type GatherDeps } from '../../../../src/onboarding/deep-dive/calibration-gather.js';
import {
  CALIBRATION_MAX_REQUESTS,
  CALIBRATION_POOL_SIZE,
  VOICE_PRE_AI_CUTOFF,
} from '../../../../src/onboarding/deep-dive/limits.js';

const logger = pino({ level: 'silent' });
const NOW = new Date('2026-11-30T12:00:00.000Z');
const CEO = 'ceo@acme.example.com';
const DAY = 86_400;

type ListOpts = NonNullable<Parameters<CeoNylasClient['listAllMessages']>[0]>;
type Msg = NylasMessageFull;

function msg(over: Partial<Msg> & Pick<Msg, 'id' | 'date'>): Msg {
  return {
    threadId: `t-${over.id}`,
    subject: 'hello',
    from: [{ email: CEO }],
    to: [],
    cc: [],
    bcc: [],
    snippet: '',
    unread: false,
    folders: ['SENT'],
    attachments: [],
    labels: [],
    body: `<p>body of ${over.id}</p>`,
    ...over,
  };
}

/** A received email from `from` and the principal's reply ten minutes later, in one thread. */
function exchange(i: number, date: number, over: { from?: string; replySubject?: string; replyBody?: string } = {}): Msg[] {
  const from = over.from ?? `p${i}@ext.example.com`;
  return [
    msg({ id: `in${i}`, threadId: `t${i}`, date, from: [{ email: from }], to: [{ email: CEO }], folders: ['INBOX'], subject: `Topic ${i}`, body: `<p>Question ${i}?</p>` }),
    msg({
      id: `re${i}`,
      threadId: `t${i}`,
      date: date + 600,
      to: [{ email: from }],
      subject: over.replySubject ?? `Re: Topic ${i}`,
      body: over.replyBody ?? `<p>Answer ${i}.</p><blockquote>On Monday you wrote: Question ${i}?</blockquote>`,
    }),
  ];
}

function fakeMailbox(messages: Msg[], opts: { getError?: (id: string) => unknown; listEndsOn?: 'server_error' } = {}) {
  const listCalls: ListOpts[] = [];
  const threadCalls: string[] = [];
  const client = {
    listAllMessages: vi.fn(async (o: ListOpts = {}) => {
      listCalls.push(o);
      const matched = messages
        .filter((m) => (o.folder === undefined || m.folders.includes(o.folder)))
        .filter((m) => (o.receivedAfter === undefined || m.date >= o.receivedAfter) && (o.receivedBefore === undefined || m.date <= o.receivedBefore))
        .sort((a, b) => b.date - a.date);
      if (opts.listEndsOn) {
        o.onPage?.({ requests: 1, rateLimited: false });
        return { messages: [], truncated: true, endedOn: opts.listEndsOn };
      }
      const out: NylasMessageSummary[] = [];
      for (let i = 0; i < Math.max(1, matched.length); i += 50) {
        const page = matched.slice(i, i + 50);
        out.push(...page);
        const keep = o.onPage?.({ requests: 1, rateLimited: false, messages: page });
        if (keep === false || out.length >= (o.maxScan ?? 500)) return { messages: out.slice(0, o.maxScan ?? 500), truncated: i + 50 < matched.length };
      }
      return { messages: out, truncated: false };
    }),
    listMessages: vi.fn(async (o: { threadId?: string; receivedBefore?: number; limit?: number }) => {
      threadCalls.push(o.threadId ?? '');
      return messages
        .filter((m) => m.threadId === o.threadId && (o.receivedBefore === undefined || m.date <= o.receivedBefore))
        .sort((a, b) => b.date - a.date)
        .slice(0, o.limit ?? 50);
    }),
    getMessage: vi.fn(async (id: string) => {
      const err = opts.getError?.(id);
      if (err !== undefined) throw err;
      const m = messages.find((x) => x.id === id);
      if (!m) throw new NylasApiError(404, 'getMessage', 'not found');
      return m;
    }),
  };
  return { client, listCalls, threadCalls };
}

function setup(messages: Msg[], opts: Parameters<typeof fakeMailbox>[1] = {}, mailboxIds = ['mb1']) {
  const box = fakeMailbox(messages, opts);
  const ceoClient = vi.fn(async (..._args: unknown[]) => box.client as unknown as CeoNylasClient);
  const deps: GatherDeps = {
    mailboxes: {
      list: async () => [{ id: 'mb1' }] as never,
      ceoClient: ceoClient as never,
    },
    logger,
    now: NOW,
    sleep: async () => {},
  };
  const run = (voiceSampleIds: string[] = []) =>
    gatherCalibrationCases(deps, { mailboxIds, principalAddresses: [CEO], voiceSampleIds });
  return { ...box, run, mailboxes: { ceoClient } };
}

const PRE = VOICE_PRE_AI_CUTOFF - 30 * DAY;
const POST = VOICE_PRE_AI_CUTOFF + 30 * DAY;

describe('gatherCalibrationCases', () => {
  it('takes replies from before the cutoff, newest first, with the email each one answered', async () => {
    const mail = [...exchange(1, PRE - 2 * DAY), ...exchange(2, PRE), ...exchange(3, POST)];
    const { run, listCalls } = setup(mail);
    const result = await run();

    expect(result.era).toBe('pre-cutoff');
    expect(listCalls[0]).toMatchObject({ folder: 'SENT', receivedBefore: VOICE_PRE_AI_CUTOFF - 1 });
    expect(result.pool.map((c) => c.messageId)).toEqual(['re2', 're1']);
    expect(result.pool[0]).toMatchObject({
      threadId: 't2',
      mailboxId: 'mb1',
      subject: 'Re: Topic 2',
      recipients: ['p2@ext.example.com'],
      received: { messageId: 'in2', from: 'p2@ext.example.com', subject: 'Topic 2', body: 'Question 2?' },
      // Quoted history is cut, as for the voice sample.
      sentBody: 'Answer 2.',
      sentAt: new Date((PRE + 600) * 1000).toISOString(),
    });
  });

  it('redacts credentials from both bodies before they can reach a prompt, and gives the read an abort signal', async () => {
    const key = 'sk-abcdefghijklmnopqrstuvwxyz0123';
    const hex = 'a'.repeat(40);
    const mail = exchange(1, PRE, { replyBody: `<p>Use ${key} please.</p>` });
    mail[0]!.body = `<p>My token is ${hex}</p>`;
    const { run, mailboxes } = setup(mail);
    const result = await run();

    expect(result.pool[0]!.sentBody).toBe('Use [REDACTED] please.');
    expect(result.pool[0]!.received.body).toBe('My token is [REDACTED]');
    // A deadline is only checked between calls; the signal ends a fetch already in flight.
    expect(mailboxes.ceoClient.mock.calls[0]![2]).toMatchObject({ signal: expect.any(AbortSignal) });
  });

  it('counts listings that end early on a failure, and stops listing at the transient-failure limit', async () => {
    const { run, listCalls } = setup(exchange(1, PRE), { listEndsOn: 'server_error' }, Array.from({ length: 8 }, () => 'mb1'));
    const result = await run();
    expect(listCalls).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it('skips automated senders, non-replies, forwards and threads with no one else in them', async () => {
    const mail = [
      ...exchange(1, PRE, { from: 'noreply@service.example.com' }),
      ...exchange(2, PRE + DAY, { replySubject: 'Lunch?' }),
      ...exchange(3, PRE + 2 * DAY, { replySubject: 'Fwd: Topic 3' }),
      msg({ id: 'lonely', threadId: 'tl', date: PRE + 3 * DAY, to: [{ email: 'x@ext.example.com' }], subject: 'Re: nothing' }),
      ...exchange(4, PRE + 4 * DAY),
    ];
    const result = await setup(mail).run();
    expect(result.pool.map((c) => c.messageId)).toEqual(['re4']);
    expect(result.dropped).toEqual({ 'automated-sender': 1, 'no-original': 1 });
  });

  it('falls back to the oldest mail from the voice sample\'s anchor when nothing predates the cutoff', async () => {
    const anchor = POST + 100 * DAY;
    const mail = [
      msg({ id: 'v1', date: anchor, to: [{ email: 'z@ext.example.com' }] }),
      ...exchange(1, anchor + DAY),
      ...exchange(2, anchor + 10 * DAY),
      ...exchange(3, anchor + 400 * DAY),
    ];
    const { run, listCalls } = setup(mail);
    const result = await run(['v1']);

    expect(result.era).toBe('oldest');
    // Forward from the anchor in 30-day spans, up to a year.
    expect(listCalls[1]).toMatchObject({ folder: 'SENT', receivedAfter: anchor, receivedBefore: anchor + 30 * DAY - 1 });
    expect(listCalls[2]).toMatchObject({ receivedAfter: anchor + 30 * DAY });
    expect(listCalls.at(-1)!.receivedBefore).toBe(anchor + 365 * DAY);
    // Oldest first, as the voice picker orders the fallback; the third is past the span.
    expect(result.pool.map((c) => c.messageId)).toEqual(['re1', 're2']);
  });

  it('in the fallback, stops walking forward once enough replies are listed', async () => {
    const anchor = POST + 100 * DAY;
    // 200 replies in the first 30 days: the oldest span alone fills the pool.
    const mail = [msg({ id: 'v1', date: anchor, to: [{ email: 'z@ext.example.com' }] }), ...Array.from({ length: 200 }, (_, i) => exchange(i, anchor + 60 + i * 600)).flat()];
    const { run, listCalls } = setup(mail);
    const result = await run(['v1']);
    expect(listCalls).toHaveLength(2);
    expect(result.pool[0]!.messageId).toBe('re0');
  });

  it('does not fall back when the pre-cutoff listing ended early', async () => {
    const { run } = setup([...exchange(1, POST)], { listEndsOn: 'server_error' });
    const result = await run(['re1']);
    expect(result.era).toBe('none');
    expect(result.truncated).toBe(true);
    expect(result.pool).toEqual([]);
  });

  it('finds nothing with no sent mail and no voice sample', async () => {
    const result = await setup([]).run([]);
    expect(result).toMatchObject({ era: 'none', pool: [] });
  });

  it('stops at the pool size and stays inside the request cap', async () => {
    const mail = Array.from({ length: 300 }, (_, i) => exchange(i, PRE - i * DAY)).flat();
    const { run, threadCalls } = setup(mail);
    const result = await run();
    expect(result.pool).toHaveLength(CALIBRATION_POOL_SIZE);
    expect(threadCalls).toHaveLength(CALIBRATION_POOL_SIZE);
    expect(result.requests).toBeLessThanOrEqual(CALIBRATION_MAX_REQUESTS);
    // Stopping the listing on enough replies is not a read cut short.
    expect(result.truncated).toBe(false);
  });

  it('skips a message that is gone, and stops after repeated transient failures', async () => {
    const mail = Array.from({ length: 20 }, (_, i) => exchange(i, PRE - i * DAY)).flat();
    const gone = setup(mail, { getError: (id) => (id === 're0' ? new NylasApiError(404, 'getMessage', 'gone') : undefined) });
    const first = await gone.run();
    expect(first.pool).toHaveLength(19);
    expect(first.dropped).toEqual({ gone: 1 });

    const flaky = setup(mail, { getError: () => new NylasApiError(503, 'getMessage', 'unavailable') });
    const second = await flaky.run();
    expect(second.pool).toEqual([]);
    expect(second.dropped).toEqual({ 'nylas-error': 5 });
    expect(second.truncated).toBe(true);
  });

  it('propagates an auth failure', async () => {
    const mail = exchange(1, PRE);
    const { run } = setup(mail, { getError: () => new NylasApiError(401, 'getMessage', 'unauthorized') });
    await expect(run()).rejects.toThrow('unauthorized');
  });

  it('reads only mailboxes that are still connected', async () => {
    const { run, listCalls } = setup(exchange(1, PRE), {}, ['mb1', 'gone-mailbox']);
    await run();
    expect(listCalls).toHaveLength(1);
  });
});
