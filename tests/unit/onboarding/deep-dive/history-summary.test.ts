import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { summarise, type HistorySummary, type SummariseInput } from '../../../../src/onboarding/deep-dive/history-summary.js';
import { voiceBody } from '../../../../src/onboarding/deep-dive/voice-sample.js';
import {
  ENGAGED_THREADS_TOP,
  SNIPPET_MAX_CHARS,
  STARTED_THREADS_TOP,
  SUBJECT_MAX_CHARS,
} from '../../../../src/onboarding/deep-dive/history-workstreams.js';
import type { NylasMessageFull, NylasMessageSummary } from '../../../../src/channels/email/ceo-nylas-client.js';
import type { NylasCalendarEvent } from '../../../../src/channels/calendar/nylas-calendar-client.js';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/deep-dive');
const load = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;

const mail = load<NylasMessageSummary[]>('mail.json');
const sentBodies = load<NylasMessageFull[]>('sent-bodies.json');
const calendar = load<NylasCalendarEvent[]>('calendar.json');

const TO = new Date('2026-11-23T12:00:00.000Z');
const FROM = new Date(TO.getTime() - 90 * 86_400_000);
const COVERAGE: HistorySummary['coverage'] = { messagesRead: 16, eventsRead: 16, requests: 40, rateLimited: 1, errors: 0, truncated: false };

function input(overrides: Partial<SummariseInput> = {}): SummariseInput {
  return {
    messages: mail,
    sentBodies,
    events: calendar,
    principalAddresses: ['CEO@acme.example.com'],
    window: { from: FROM, to: TO },
    coverage: COVERAGE,
    timezone: 'America/Toronto',
    ...overrides,
  };
}

const byEmail = (s: HistorySummary, email: string) => s.correspondents.find((c) => c.email === email);

describe('summarise', () => {
  it('counts two-way correspondents and reply latency', () => {
    const s = summarise(input());
    expect(byEmail(s, 'alice.smith@partner.example.com')).toMatchObject({
      name: 'Alice Smith', domain: 'partner.example.com', kind: 'person',
      received: 2, sent: 2, twoWay: true, medianReplyMinutes: 60,
    });
    // Sorted by volume, ties by address.
    expect(s.correspondents.map((c) => c.email)).toEqual([
      'alice.smith@partner.example.com',
      'bob.jones@vendor.example.net',
      'frank.moss@client.example.org',
      'noreply@saas.example.net',
      'carol.white@partner.example.com',
      'dave.lee@lawfirm.example.org',
      'erin.park@client.example.org',
      'info@vendor.example.net',
    ]);
  });

  it('marks one-way and automated senders', () => {
    const s = summarise(input());
    expect(byEmail(s, 'bob.jones@vendor.example.net')).toMatchObject({ received: 2, sent: 0, twoWay: false, medianReplyMinutes: null });
    // One message each way is below TWO_WAY_MIN_MESSAGES (3): still one-way, latency still measured.
    expect(byEmail(s, 'frank.moss@client.example.org')).toMatchObject({ received: 1, sent: 1, twoWay: false, medianReplyMinutes: 120 });
    expect(byEmail(s, 'carol.white@partner.example.com')).toMatchObject({ received: 0, sent: 1, twoWay: false });
    expect(byEmail(s, 'noreply@saas.example.net')).toMatchObject({ kind: 'automated', twoWay: false });
    expect(byEmail(s, 'info@vendor.example.net')).toMatchObject({ kind: 'organization', name: null });
    expect(s.unopened).toEqual([
      { fromDomain: 'saas.example.net', count: 2, evidence: { messageIds: ['m07', 'm06'] } },
      // m16 is unread but only 3 days old: not unopened yet.
      { fromDomain: 'vendor.example.net', count: 1, evidence: { messageIds: ['m05'] } },
    ]);
    expect(s.handedOff).toEqual([{ threadId: 't-contract', to: 'dave.lee@lawfirm.example.org', subject: 'Fwd: Contract draft', evidence: { messageIds: ['m09'] } }]);
  });

  it("excludes the principal's own addresses", () => {
    const s = summarise(input());
    const emails = s.correspondents.map((c) => c.email);
    // Self-sent (m10), CC to self (m04, m12) and the alias seen as a Sent-folder sender (m11, m12).
    expect(emails).not.toContain('ceo@acme.example.com');
    expect(emails).not.toContain('principal@example.com');
    expect(s.principalAddresses).toEqual(['ceo@acme.example.com', 'principal@example.com']);
    // The alias's sent mail still counts as the principal's.
    expect(byEmail(s, 'erin.park@client.example.org')).toMatchObject({ sent: 1, received: 0 });
    expect(s.recurringMeetings[0]!.attendees).toEqual(['alice.smith@partner.example.com']);
    expect(s.timeSpent.map((t) => t.key)).not.toContain('ceo@acme.example.com');
  });

  it('finds a weekly recurring meeting with 12 occurrences', () => {
    const s = summarise(input());
    expect(s.recurringMeetings).toHaveLength(1);
    expect(s.recurringMeetings[0]).toMatchObject({
      title: 'Leadership sync', seriesId: 'ser-1', cadence: 'weekly', minutesPerOccurrence: 60,
    });
    expect(s.recurringMeetings[0]!.evidence.eventIds).toHaveLength(10);
    // The moved occurrence (ev-ls-05) and the declined pitch.
    expect(s.meetingShape.declinedOrMoved).toBe(2);
    expect(s.meetingShape.medianMinutes).toBe(60);
  });

  describe("recurring series need the principal's participation", () => {
    const ME = 'ceo@acme.example.com';
    const START = DateTime.fromISO('2026-10-05T10:00', { zone: 'America/Toronto' }); // a Monday
    // Four weekly occurrences of one series; `status(i)` is the principal's answer to occurrence i.
    function series(id: string, status: (i: number) => string | null, organizerEmail?: string): NylasCalendarEvent[] {
      return Array.from({ length: 4 }, (_, i) => ({
        id: `${id}-${i}`, masterEventId: id, title: `Series ${id}`, description: '', location: '',
        startTime: START.plus({ weeks: i }).toSeconds(), endTime: START.plus({ weeks: i, minutes: 30 }).toSeconds(),
        startDate: null, endDate: null,
        participants: [
          ...(status(i) === null ? [] : [{ email: ME, name: 'Avery', status: status(i)! }]),
          { email: `guest-${id}@example.net`, name: '', status: 'yes' },
        ],
        conferencing: null, status: 'confirmed', calendarId: 'primary', busy: true, metadata: null,
        ...(organizerEmail ? { organizerEmail } : {}),
      }));
    }
    const recurringIds = (events: NylasCalendarEvent[]) =>
      summarise(input({ messages: [], sentBodies: [], events })).recurringMeetings.map((r) => r.seriesId).sort();

    it('drops a series the principal never answered or was never on', () => {
      expect(recurringIds([...series('unanswered', () => 'noreply'), ...series('absent', () => null)])).toEqual([]);
    });

    it('drops a series the principal declined every time, so its attendees reach no backfill', () => {
      const events = series('declined', () => 'no', 'spam@example.org');
      const s = summarise(input({ messages: [], sentBodies: [], events }));
      expect(s.recurringMeetings).toEqual([]);
    });

    it('keeps a series the principal organised, even with no answer recorded', () => {
      expect(recurringIds(series('mine', () => 'noreply', 'CEO@acme.example.com'))).toEqual(['mine']);
    });

    it('keeps a series the principal accepted at least once', () => {
      expect(recurringIds(series('once', (i) => (i === 2 ? 'yes' : 'noreply')))).toEqual(['once']);
    });

    it("counts a one-off meeting's attendees as time spent only when the principal took part", () => {
      // Three 30-minute one-offs per guest; `status` is the principal's answer.
      const oneOffs = (guest: string, status: string, organizerEmail?: string): NylasCalendarEvent[] =>
        Array.from({ length: 3 }, (_, i) => ({
          id: `${guest}-${i}`, title: 'Chat', description: '', location: '',
          startTime: START.plus({ days: i }).toSeconds(), endTime: START.plus({ days: i, minutes: 30 }).toSeconds(),
          startDate: null, endDate: null,
          participants: [{ email: ME, name: 'Avery', status }, { email: guest, name: '', status: 'yes' }],
          conferencing: null, status: 'confirmed', calendarId: 'primary', busy: true, metadata: null,
          ...(organizerEmail ? { organizerEmail } : {}),
        }));
      const events = [
        ...oneOffs('pitch@outsider.example.org', 'noreply', 'pitch@outsider.example.org'),
        ...oneOffs('kim@client.example.com', 'yes'),
        ...oneOffs('lee@team.example.com', 'noreply', ME),
      ];
      const s = summarise(input({ messages: [], sentBodies: [], events }));
      expect(s.timeSpent.filter((t) => t.calendarHours > 0).map((t) => t.key).sort())
        .toEqual(['client.example.com', 'kim@client.example.com', 'lee@team.example.com', 'team.example.com']);
    });
  });

  it('finds a kept-clear Friday-afternoon block', () => {
    const zone = 'America/Toronto';
    const events: NylasCalendarEvent[] = [];
    const first = DateTime.fromISO('2026-11-02T00:00', { zone }); // a Monday
    for (let day = 0; day < 28; day++) {
      const d = first.plus({ days: day });
      if (d.weekday > 5) continue;
      const end = d.weekday === 5 ? d.set({ hour: 12 }) : d.set({ hour: 18 });
      events.push({
        id: `busy-${day}`, title: 'Busy', description: '', location: '',
        startTime: d.set({ hour: 8 }).toSeconds(), endTime: end.toSeconds(), startDate: null, endDate: null,
        participants: [{ email: 'ceo@acme.example.com', name: 'Avery', status: 'yes' }], conferencing: null,
        status: 'confirmed', calendarId: 'primary', busy: true, metadata: null,
      });
    }
    const s = summarise(input({
      messages: [], sentBodies: [], events,
      window: { from: first.toJSDate(), to: first.plus({ days: 28 }).toJSDate() },
      timezone: zone,
    }));
    expect(s.meetingShape.keptClearBlocks).toEqual([{ weekday: 5, start: '12:00', end: '18:00' }]);
  });

  it('groups time spent by organisation', () => {
    const s = summarise(input());
    const org = (key: string) => s.timeSpent.find((t) => t.by === 'organization' && t.key === key);
    expect(org('partner.example.com')).toEqual({ by: 'organization', key: 'partner.example.com', calendarHours: 13, messages: 5 });
    expect(org('vendor.example.net')).toEqual({ by: 'organization', key: 'vendor.example.net', calendarHours: 2, messages: 3 });
    // Declined events are not time spent.
    expect(org('client.example.org')).toEqual({ by: 'organization', key: 'client.example.org', calendarHours: 0, messages: 3 });
    expect(s.timeSpent.find((t) => t.by === 'series')).toEqual({ by: 'series', key: 'ser-1', calendarHours: 12, messages: 0 });
    expect(s.timeSpent.find((t) => t.by === 'person' && t.key === 'alice.smith@partner.example.com'))
      .toEqual({ by: 'person', key: 'alice.smith@partner.example.com', calendarHours: 12, messages: 4 });
    expect(s.timeSpent.some((t) => t.key === 'saas.example.net' || t.key === 'noreply@saas.example.net')).toBe(false);
  });

  it('every item carries evidence ids', () => {
    const s = summarise(input());
    const items = [
      ...s.correspondents.map((c) => c.evidence.messageIds),
      ...s.unopened.map((u) => u.evidence.messageIds),
      ...s.handedOff.map((h) => h.evidence.messageIds),
      ...s.recurringMeetings.map((r) => r.evidence.eventIds),
      s.meetingShape.evidence.eventIds,
    ];
    expect(items.length).toBeGreaterThan(10);
    for (const ids of items) {
      expect(ids!.length).toBeGreaterThan(0);
      expect(ids!.length).toBeLessThanOrEqual(10);
    }
    expect(s.meetingShape.evidence.eventIds!.slice(0, 2)).toEqual(['ev-declined', 'ev-ls-05']);
  });

  it('builds the voice sample from distinct recipients first, HTML and quotes stripped', () => {
    const s = summarise(input());
    expect(s.voiceSample.map((v) => v.messageId)).toEqual(['m02', 'm08', 'm12', 'm14', 'm04']); // none is pre-AI, so oldest first
    const m02 = s.voiceSample.find((v) => v.messageId === 'm02')!;
    expect(m02).toMatchObject({ to: 'alice.smith@partner.example.com', subject: 'Re: t-alice' });
    // Adjacent <div>s break on open and on close, so the two lines are separated by a blank line (#2853).
    expect(m02.body).toBe('Works for me, Alice.\n\nThursday it is.');
    expect(s.voiceSample.find((v) => v.messageId === 'm12')!.body).toBe('Thanks Erin, looping in my work address.');
  });

  it('summarises a near-empty mailbox', () => {
    const coverage = { messagesRead: 3, eventsRead: 0, requests: 3, rateLimited: 0, errors: 0, truncated: false };
    const three = mail.filter((m) => ['m06', 'm07', 'm16'].includes(m.id));
    const s = summarise(input({ messages: three, sentBodies: [], events: [], coverage }));
    expect(s.coverage).toEqual(coverage);
    expect(s.window).toEqual({ from: FROM.toISOString(), to: TO.toISOString() });
    expect(s.correspondents.every((c) => !c.twoWay)).toBe(true);
    expect(s.correspondents).toHaveLength(2);
    expect(s.handedOff).toEqual([]);
    expect(s.recurringMeetings).toEqual([]);
    expect(s.timeSpent).toEqual([
      { by: 'person', key: 'bob.jones@vendor.example.net', calendarHours: 0, messages: 1 },
      { by: 'organization', key: 'vendor.example.net', calendarHours: 0, messages: 1 },
    ]);
    expect(s.voiceSample).toEqual([]);
    expect(s.meetingShape).toEqual({ medianMinutes: 0, bufferMinutesMedian: 0, keptClearBlocks: [], declinedOrMoved: 0, evidence: {} });
  });

  it('counts archived mail as received, but only inbox mail as unopened', () => {
    const old = Math.floor(TO.getTime() / 1000) - 20 * 86_400;
    const msg = (id: string, folders: string[], from: string, to: string, date: number, unread = false): NylasMessageSummary => ({
      id, threadId: 't-pat', subject: 'hi', from: [{ email: from }], to: [{ email: to }], cc: [],
      snippet: '', date, unread, folders, attachments: [],
    });
    const messages = [
      msg('a1', ['CATEGORY_PERSONAL'], 'pat@ext.example.com', 'ceo@acme.example.com', old, true),
      msg('a2', ['SENT'], 'ceo@acme.example.com', 'pat@ext.example.com', old + 600),
      msg('a3', ['IMPORTANT'], 'pat@ext.example.com', 'ceo@acme.example.com', old + 1200, true),
    ];
    const s = summarise(input({ messages, sentBodies: [], events: [] }));
    expect(byEmail(s, 'pat@ext.example.com')).toMatchObject({ received: 2, sent: 1, twoWay: true });
    expect(s.unopened).toEqual([]);
  });

  it('counts sent only for Sent-folder mail: a spoofed From in the inbox earns no known tier', () => {
    const old = Math.floor(TO.getTime() / 1000) - 20 * 86_400;
    const msg = (id: string, folders: string[], from: string, to: string, date: number): NylasMessageSummary => ({
      id, threadId: `t-${id}`, subject: 'hi', from: [{ email: from }], to: [{ email: to }], cc: [],
      snippet: '', date, unread: false, folders, attachments: [],
    });
    // Anyone can write the principal's address in From: these arrived in the inbox, so are not the principal's replies.
    const messages = [
      ...[0, 1, 2].map((i) => msg(`s${i}`, ['INBOX'], 'ceo@acme.example.com', 'mark@evil.example.com', old + i * 60)),
      ...[0, 1, 2].map((i) => msg(`r${i}`, ['INBOX'], 'mark@evil.example.com', 'ceo@acme.example.com', old + 600 + i * 60)),
    ];
    const s = summarise(input({ messages, sentBodies: [], events: [] }));
    expect(byEmail(s, 'mark@evil.example.com')).toMatchObject({ received: 3, sent: 0, twoWay: false });
  });

  it('links nothing through a missing threadId: no reply time, one hand-off per forward', () => {
    const t = Math.floor(TO.getTime() / 1000) - 5 * 86_400;
    const msg = (id: string, from: string, to: string, date: number, subject = 'hi'): NylasMessageSummary => ({
      id, threadId: '', subject, from: [{ email: from }], to: [{ email: to }], cc: [],
      snippet: '', date, unread: false, folders: ['INBOX'], attachments: [],
    });
    const messages = [
      msg('x1', 'pat@ext.example.com', 'ceo@acme.example.com', t),
      msg('x2', 'ceo@acme.example.com', 'sam@ext.example.com', t + 600),
      { ...msg('f1', 'ceo@acme.example.com', 'dana@ext.example.com', t + 700, 'Fwd: one'), folders: ['SENT'] },
      { ...msg('f2', 'ceo@acme.example.com', 'dana@ext.example.com', t + 800, 'Fwd: two'), folders: ['SENT'] },
      // Spoofed: the principal's From, but filed in the inbox, so no hand-off.
      msg('f3', 'ceo@acme.example.com', 'dana@ext.example.com', t + 900, 'Fwd: spoofed'),
    ];
    const s = summarise(input({ messages, sentBodies: [], events: [] }));
    expect(byEmail(s, 'pat@ext.example.com')).toMatchObject({ received: 1, medianReplyMinutes: null });
    expect(s.handedOff.map((h) => h.evidence.messageIds)).toEqual([['f2'], ['f1']]);
  });

  it('orders recurring meetings by total attended minutes', () => {
    const base = Math.floor(FROM.getTime() / 1000) + 86_400;
    const occ = (series: string, n: number, minutes: number): NylasCalendarEvent => ({
      id: `${series}-${n}`, title: series, description: '', location: '',
      startTime: base + n * 7 * 86_400, endTime: base + n * 7 * 86_400 + minutes * 60, startDate: null, endDate: null,
      participants: [{ email: 'ceo@acme.example.com', name: 'Avery', status: 'yes' }], conferencing: null,
      status: 'confirmed', calendarId: 'primary', busy: true, metadata: null,
      masterEventId: series,
    });
    // Short median, long total (15 + 15 + 180 = 210) beats three 45-minute meetings (135).
    const events = [occ('a-even', 0, 45), occ('a-even', 1, 45), occ('a-even', 2, 45), occ('b-spiky', 3, 15), occ('b-spiky', 4, 15), occ('b-spiky', 5, 180)];
    const s = summarise(input({ messages: [], sentBodies: [], events }));
    expect(s.recurringMeetings.map((r) => [r.seriesId, r.minutesPerOccurrence])).toEqual([['b-spiky', 15], ['a-even', 45]]);
  });

  describe('workstreams (#2887)', () => {
    const ME = 'ceo@acme.example.com';
    const t0 = Math.floor(TO.getTime() / 1000) - 30 * 86_400;
    const msg = (
      id: string, threadId: string, from: string, to: string[], at: number,
      subject: string, snippet = '', name = '',
    ): NylasMessageSummary => ({
      id, threadId, subject, from: [{ email: from, name }], to: to.map((email) => ({ email })), cc: [],
      snippet, date: at, unread: false, folders: from === ME ? ['SENT'] : ['INBOX'], attachments: [],
    });

    it('is version 2 and keeps the threads the principal wrote in, with their topics and snippets', () => {
      const messages = [
        msg('a1', 't-deal', 'kim@client.example.com', [ME], t0, 'Series B term sheet', 'Attached is the revised term sheet for review', 'Kim Park'),
        msg('a2', 't-deal', ME, ['kim@client.example.com'], t0 + 600, 'Re: Series B term sheet', 'Looks right, two notes on the pro rata'),
        msg('a3', 't-deal', 'kim@client.example.com', [ME], t0 + 1200, 'RE: Re: Series B term sheet', 'Updated, see section 4'),
        // Received only: the principal never wrote in it, so it is no workstream.
        msg('b1', 't-news', 'news@media.example.org', [ME], t0, 'Weekly digest', 'Top stories'),
        // An automated sender only: dropped even though the principal replied.
        msg('c1', 't-bot', 'noreply@saas.example.net', [ME], t0, 'Your invoice', 'Invoice 42'),
        msg('c2', 't-bot', ME, ['noreply@saas.example.net'], t0 + 60, 'Re: Your invoice', 'Paid'),
        // A note to self is no workstream either.
        msg('d1', 't-self', ME, [ME], t0, 'note to self', 'remember'),
        // Started by the principal: listed as a started thread too.
        msg('e1', 't-hire', ME, ['lee@recruit.example.com'], t0 + 3000, 'VP Sales search kickoff', 'Can we start the search next week?'),
      ];
      const s = summarise(input({ messages, sentBodies: [], events: [] }));
      expect(s.version).toBe(2);
      const w = s.workstreams!;
      expect(w.engagedThreadsTotal).toBe(2);
      expect(w.engagedThreads).toEqual([
        {
          subject: 'Series B term sheet',
          people: [{ name: 'Kim Park', domain: 'client.example.com' }],
          sent: 1, received: 2,
          first: new Date(t0 * 1000).toISOString(), last: new Date((t0 + 1200) * 1000).toISOString(),
          lastFrom: 'other',
          latestReceivedSnippet: 'Updated, see section 4',
          latestSentSnippet: 'Looks right, two notes on the pro rata',
        },
        expect.objectContaining({ subject: 'VP Sales search kickoff', sent: 1, received: 0, lastFrom: 'principal', latestReceivedSnippet: null }),
      ]);
      expect(w.startedThreads).toEqual([
        { subject: 'VP Sales search kickoff', toDomains: ['recruit.example.com'], at: new Date((t0 + 3000) * 1000).toISOString() },
      ]);
    });

    it('redacts credentials in snippets and subjects before they are stored', () => {
      const key = 'sk-abcdefghijklmnopqrstuvwxyz0123';
      // Assembled at runtime so no literal AKIA key trips secret scanning (as in sanitize.test.ts).
      const aws = 'AKIA' + 'A'.repeat(16);
      const messages = [
        msg('k1', 't-key', 'kim@client.example.com', [ME], t0, 'Deploy', `here is my key ${key} ok`),
        msg('k2', 't-key', ME, ['kim@client.example.com'], t0 + 60, `Re: Deploy ${aws}`, `thanks, rotating ${key}, SSN 078-05-1120`),
      ];
      const w = summarise(input({ messages, sentBodies: [], events: [] })).workstreams!;
      const text = JSON.stringify(w);
      expect(text).not.toContain('078-05-1120');
      expect(text).not.toContain(key);
      expect(text).not.toContain(aws);
      expect(text).toContain('[REDACTED]');
    });

    it('redacts participant display names too', () => {
      const aws = 'AKIA' + 'B'.repeat(16);
      const messages = [
        msg('n1', 't-name', 'kim@client.example.com', [ME], t0, 'Deploy', 'hello', `Kim ${aws}`),
        msg('n2', 't-name', ME, ['kim@client.example.com'], t0 + 60, 'Re: Deploy', 'ok'),
      ];
      const w = summarise(input({ messages, sentBodies: [], events: [] })).workstreams!;
      expect(JSON.stringify(w)).not.toContain(aws);
      expect(JSON.stringify(w.engagedThreads[0]!.people)).toContain('[REDACTED]');
    });

    it('ignores a message claiming a principal address that is not in Sent', () => {
      const messages = [
        // Spoofed: received in the inbox with the principal's From, so the thread is not theirs.
        { ...msg('x1', 't-spoof', ME, ['kim@client.example.com'], t0, 'Wire instructions', 'send funds'), folders: ['INBOX'] },
        msg('x2', 't-spoof', 'kim@client.example.com', [ME], t0 + 60, 'Re: Wire instructions', 'ok'),
        // The same shape in a started-thread position: no started thread either.
        { ...msg('x3', 't-spoof2', ME, ['lee@recruit.example.com'], t0, 'Secret search', 'hi'), folders: ['INBOX'] },
      ];
      const w = summarise(input({ messages, sentBodies: [], events: [] })).workstreams!;
      expect(w.engagedThreads).toEqual([]);
      expect(w.startedThreads).toEqual([]);
    });

    it('caps the threads and clips subjects and snippets', () => {
      const long = 'x'.repeat(500);
      const messages = Array.from({ length: ENGAGED_THREADS_TOP + 5 }, (_, i) =>
        msg(`s${i}`, `t${i}`, ME, [`p${i}@ext.example.com`], t0 + i, `${long} ${i}`, long));
      const w = summarise(input({ messages, sentBodies: [], events: [] })).workstreams!;
      expect(w.engagedThreadsTotal).toBe(ENGAGED_THREADS_TOP + 5);
      expect(w.engagedThreads).toHaveLength(ENGAGED_THREADS_TOP);
      expect(w.startedThreads).toHaveLength(STARTED_THREADS_TOP);
      expect(w.engagedThreads[0]!.subject).toHaveLength(SUBJECT_MAX_CHARS);
      expect(w.engagedThreads[0]!.latestSentSnippet).toHaveLength(SNIPPET_MAX_CHARS);
    });

    it("lists one-off meetings the principal joined, not recurring, declined or solo ones", () => {
      const w = summarise(input()).workstreams!;
      // ev-bob and ev-carol; not the declined pitch, the all-day offsite or the weekly series.
      expect(w.oneOffMeetings).toEqual([
        { title: 'Vendor pricing', attendeeDomains: ['vendor.example.net'], hours: 2, at: expect.any(String) },
        { title: 'Partner review', attendeeDomains: ['partner.example.com'], hours: 1, at: expect.any(String) },
      ]);
    });
  });

  it('refuses an unusable timezone rather than silently finding no kept-clear blocks', () => {
    expect(() => summarise(input({ timezone: 'Eastern Time - Toronto' }))).toThrow(/timezone/);
  });

  it('is deterministic', () => {
    const a = summarise(input());
    const b = summarise(input());
    const reversed = summarise(input({
      messages: [...mail].reverse(), sentBodies: [...sentBodies].reverse(), events: [...calendar].reverse(),
    }));
    expect(b).toEqual(a);
    expect(reversed).toEqual(a);
    expect(a.generatedAt).toBe(TO.toISOString());
  });
});

describe('voiceBody', () => {
  it('drops a quoted <blockquote> that has no reply header, nested or not', () => {
    expect(voiceBody('<div>Yes, thanks.</div><blockquote>Earlier sender text</blockquote>')).toBe('Yes, thanks.');
    expect(voiceBody('<p>Sounds good.</p><BLOCKQUOTE class="q">a<blockquote>b</blockquote>c</BLOCKQUOTE>')).toBe('Sounds good.');
  });

  it('keeps signature lines and the profile URL, and still cuts quoted history (#2853)', () => {
    const signature = [
      '<div>Thanks,',
      '<div class="gmail_signature" data-smartmail="gmail_signature">',
      '<div>-- </div>',
      '<div>555-555-0100</div>',
      '<div><a href="https://example.com/in/ada">Ada Lovelace</a></div>',
      '</div></div>',
    ].join('');
    expect(voiceBody(signature).split('\n').map((line) => line.trim()).filter(Boolean)).toEqual([
      'Thanks,',
      '--',
      '555-555-0100',
      'Ada Lovelace (https://example.com/in/ada)',
    ]);

    const quoted = voiceBody(
      `${signature}<div>On Tue, Dec 2, 2026 at 9:00 AM Dana &lt;<a href="mailto:dana@example.com">dana@example.com</a>&gt; wrote:</div><blockquote>older</blockquote>`,
    );
    expect(quoted).not.toContain('older');
    expect(quoted).not.toContain('wrote:');
    expect(quoted).toContain('Ada Lovelace (https://example.com/in/ada)');

    // No closing tag between the reply and the forward marker: the marker still has to land on its own line.
    const forwarded = voiceBody(
      '<div>Please handle.<div>---------- Forwarded message ---------</div><div>From: Dana</div></div>',
    );
    expect(forwarded).toBe('Please handle.');

    // Adjacent Outlook header divs leave a blank line between From: and Sent:; the cut still lands.
    expect(
      voiceBody('<div>Yes, thanks.</div><div>From: Dana</div><div>Sent: Tuesday</div><div>Earlier reply</div>'),
    ).toBe('Yes, thanks.');
  });
});
