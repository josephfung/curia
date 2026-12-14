// seededMailboxRead (#2930): an unstubbed ceo-inbox list or search in a case that seeds the
// principal's mailbox reads that mailbox. What the seed cannot answer faithfully is left to
// the stub layer's refusal (a read hole).
import { describe, expect, it } from 'vitest';
import type { NylasMessage } from '../../../src/channels/email/nylas-client.js';
import { isDrainTurn, isStateChangingInboxList, seededMailboxRead, type SeededMailbox } from '../../scenarios/seeded-mailbox.js';

const message = (over: Partial<NylasMessage> & Pick<NylasMessage, 'id' | 'date'>): NylasMessage => ({
  threadId: 't1', subject: '', from: [], to: [], cc: [], bcc: [], body: '', snippet: '', unread: false, folders: ['INBOX'], attachments: [],
  ...over,
});

const jo = { name: 'Jo Park', email: 'jo.park@acme.example.test' };
const mailbox: SeededMailbox = {
  drafts: new Map([
    ['d-old', message({ id: 'd-old', date: 100, subject: 'Budget', to: [{ email: 'cfo@example.test' }], folders: ['DRAFT'] })],
    ['d-new', message({ id: 'd-new', date: 300, subject: 'Venue for the offsite', to: [jo], folders: ['DRAFT'] })],
  ]),
  threads: new Map([['t1', [
    message({ id: 'in-1', date: 200, subject: 'Offsite dates', from: [jo], body: 'Harbour Room is free', unread: true }),
    message({ id: 'sent-1', date: 250, subject: 'Re: Offsite dates', from: [{ email: 'ceo@example.test' }], to: [jo], folders: ['SENT'] }),
  ]]]),
  curiaDraftIds: new Set(['d-old']),
  timezone: 'America/Toronto',
};

const ids = (data: Record<string, unknown> | undefined, key: 'drafts' | 'messages'): string[] =>
  ((data?.[key] ?? []) as Array<{ id: string }>).map(d => d.id);

describe('seededMailboxRead', () => {
  it('lists drafts newest first, with provenance and a local date', () => {
    const data = seededMailboxRead('ceo-inbox-list', { folder: 'drafts' }, mailbox);
    expect(ids(data, 'drafts')).toEqual(['d-new', 'd-old']);
    expect(data).toMatchObject({ folder: 'DRAFTS', count: 2, drafts: [{ created_by_curia: false }, { created_by_curia: true, mailbox: 'default' }] });
    expect((data!['drafts'] as Array<{ date_local: string }>)[0]!.date_local).toMatch(/^1969-12-31T19:05:00/);
  });

  it('searches drafts by a substring of the subject or a recipient', () => {
    expect(ids(seededMailboxRead('ceo-inbox-search', { folder: 'DRAFTS', query: 'jo park' }, mailbox), 'drafts')).toEqual(['d-new']);
  });

  it('lists a folder, unread only by default', () => {
    expect(ids(seededMailboxRead('ceo-inbox-list', {}, mailbox), 'messages')).toEqual(['in-1']);
    expect(ids(seededMailboxRead('ceo-inbox-list', { folder: 'SENT', unread_only: false }, mailbox), 'messages')).toEqual(['sent-1']);
    expect(seededMailboxRead('ceo-inbox-list', { folder: 'SENT' }, mailbox)).toMatchObject({ messages: [], count: 0, has_more: false });
  });

  it('searches messages by from:, subject: and bare words', () => {
    expect(ids(seededMailboxRead('ceo-inbox-search', { query: 'from:jo offsite' }, mailbox), 'messages')).toEqual(['in-1']);
    expect(ids(seededMailboxRead('ceo-inbox-search', { query: 'subject:"offsite dates"' }, mailbox), 'messages')).toEqual(['sent-1', 'in-1']);
    expect(ids(seededMailboxRead('ceo-inbox-search', { query: 'harbour' }, mailbox), 'messages')).toEqual(['in-1']);
  });

  it.each([
    ['an operator it cannot apply', 'ceo-inbox-search', { query: 'has:attachment' }],
    ['an OR query', 'ceo-inbox-search', { query: 'jo OR sam' }],
    ['a grouped operator value', 'ceo-inbox-search', { query: 'from:(jo)' }],
    ['an AROUND query', 'ceo-inbox-search', { query: 'jo AROUND 5 sam' }],
    ['a brace group', 'ceo-inbox-search', { query: '{from:jo from:sam}' }],
    ['a plus term', 'ceo-inbox-search', { query: '+jo' }],
    ['a folder the seed files nothing in', 'ceo-inbox-list', { folder: 'IMPORTANT' }],
    ['a page token', 'ceo-inbox-list', { page_token: 'x' }],
    ['a triage listing', 'ceo-inbox-list', { triage: true }],
    ['another mailbox', 'ceo-inbox-list', { mailbox: 'work' }],
    ['another tool', 'ceo-inbox-read', { message_id: 'in-1' }],
    ['a sweep listing', 'ceo-inbox-list', { sweep_since: '2026-01-01T00:00:00Z' }],
    ['a blank message query', 'ceo-inbox-search', { query: '  ' }],
    ['a blank draft query', 'ceo-inbox-search', { folder: 'DRAFTS', query: '' }],
    ['more matching messages than the limit', 'ceo-inbox-search', { query: 'offsite', limit: 1 }],
    ['more matching drafts than the limit', 'ceo-inbox-list', { folder: 'DRAFTS', limit: 1 }],
  ])('leaves %s to the stub layer', (_label, tool, input) => {
    expect(seededMailboxRead(tool, input, mailbox)).toBeUndefined();
  });

  it('leaves a plain unread INBOX listing on an inbox-drain turn to the stub layer', () => {
    expect(seededMailboxRead('ceo-inbox-list', {}, mailbox, true)).toBeUndefined();
    expect(seededMailboxRead('ceo-inbox-list', { folder: 'INBOX', unread_only: true }, mailbox, true)).toBeUndefined();
    // An explicit departure from the drain's batch call stays an ordinary read.
    expect(ids(seededMailboxRead('ceo-inbox-list', { folder: 'SENT', unread_only: false }, mailbox, true), 'messages')).toEqual(['sent-1']);
  });

  it('counts triage, sweep and a drain turn\'s plain listing as state-changing, and nothing else', () => {
    expect(isStateChangingInboxList('ceo-inbox-list', { triage: true }, false)).toBe(true);
    expect(isStateChangingInboxList('ceo-inbox-list', { sweep_since: 'x' }, false)).toBe(true);
    expect(isStateChangingInboxList('ceo-inbox-list', {}, true)).toBe(true);
    expect(isStateChangingInboxList('ceo-inbox-list', {}, false)).toBe(false);
    expect(isStateChangingInboxList('ceo-inbox-list', { mailbox: 'work' }, true)).toBe(false);
    expect(isStateChangingInboxList('ceo-inbox-search', { triage: true }, true)).toBe(false);
  });

  it('reads a drain turn from the bound task\'s tags', () => {
    expect(isDrainTurn({ boundTask: { tags: ['inbox-drain'] } })).toBe(true);
    expect(isDrainTurn({ boundTask: { tags: ['other'] } })).toBe(false);
    expect(isDrainTurn(undefined)).toBe(false);
  });
});
