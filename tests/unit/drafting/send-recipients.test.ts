// Who a send or draft call is addressed to.

import { describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { SendRecipientResolver, type SendRecipientDeps } from '../../../src/drafting/send-recipients.js';
import type { Contact, ContactKind } from '../../../src/contacts/types.js';
import type { SkillPrincipalMailboxes } from '../../../src/principal-mailboxes/service.js';

const PRINCIPAL = '11111111-1111-4111-8111-111111111111';
const SAM = '22222222-2222-4222-8222-222222222222';
const ROBIN = '33333333-3333-4333-8333-333333333333';
const CURIA = '44444444-4444-4444-8444-444444444444';

const BY_ADDRESS: Record<string, string> = {
  'sam@example.test': SAM,
  'robin@example.test': ROBIN,
  'curia@example.test': CURIA,
  'avery@example.test': PRINCIPAL,
  'old@example.test': ROBIN,
};
const KIND: Record<string, ContactKind> = { [SAM]: 'person', [ROBIN]: 'organization', [CURIA]: 'agent', [PRINCIPAL]: 'principal' };

// An address whose identity row is defunct: it still resolves to its former owner.
const DEFUNCT = new Set(['old@example.test']);

function resolver(overrides: Partial<SendRecipientDeps> = {}): SendRecipientResolver {
  return new SendRecipientResolver({
    contactService: {
      getIdentitiesForContact: async (id: string) =>
        Object.entries(BY_ADDRESS).filter(([, owner]) => owner === id).map(([address]) => ({
          channel: 'email', channelIdentifier: address, status: DEFUNCT.has(address) ? 'defunct' : 'active',
        }) as Awaited<ReturnType<SendRecipientDeps['contactService']['getIdentitiesForContact']>>[number]),
      getContact: async (id: string) => (KIND[id] ? ({ id, kind: KIND[id] } as Contact) : undefined),
      resolveByChannelIdentity: async (_channel: string, address: string) =>
        BY_ADDRESS[address] ? ({ contactId: BY_ADDRESS[address], verified: true } as Awaited<ReturnType<SendRecipientDeps['contactService']['resolveByChannelIdentity']>>) : null,
    },
    principalContactId: PRINCIPAL,
    logger: createSilentLogger(),
    ...overrides,
  });
}

const participants = (from: string, ...to: string[]) => ({ from: [{ email: from }], to: to.map((email) => ({ email })), cc: [] });

describe('SendRecipientResolver', () => {
  it('reads contact ids from recipient fields and drops the principal and non-send tools', async () => {
    const r = resolver();
    expect(await r.recipientsFor('email-send', { to: `${SAM}#work, principal`, cc: ROBIN }, {})).toEqual([SAM, ROBIN]);
    expect(await r.recipientsFor('signal-send', { recipient: PRINCIPAL }, {})).toEqual([]);
    expect(await r.recipientsFor('contact-lookup', { to: SAM }, {})).toEqual([]);
  });

  it('reports one contact past the block cap, so a larger message is seen as larger (#2881)', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
    const r = resolver();
    expect(await r.recipientsFor('email-send', { to: ids[0], cc: ids.slice(1).join(',') }, {})).toEqual(ids.slice(0, 7));
  });

  it('reports one contact past the block cap on the address path too (#2881)', async () => {
    const owners = Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-00000000010${i}`);
    const byAddress = new Map(owners.map((id, i) => [`p${i}@example.test`, id]));
    const r = resolver({
      contactService: {
        getIdentitiesForContact: async (id: string) =>
          [...byAddress].filter(([, owner]) => owner === id).map(([address]) => ({
            channel: 'email', channelIdentifier: address, status: 'active',
          }) as Awaited<ReturnType<SendRecipientDeps['contactService']['getIdentitiesForContact']>>[number]),
        getContact: async (id: string) => ({ id, kind: 'person' } as Contact),
        resolveByChannelIdentity: async (_channel: string, address: string) =>
          byAddress.has(address) ? ({ contactId: byAddress.get(address), verified: true } as Awaited<ReturnType<SendRecipientDeps['contactService']['resolveByChannelIdentity']>>) : null,
      },
    });
    const ids = await r.recipientsFor('ceo-inbox-draft-compose', { to_addresses: [...byAddress.keys()] }, {});
    expect(ids).toEqual(owners.slice(0, 7));
  });

  it('maps raw addresses to contacts, never Curia or the principal', async () => {
    const ids = await resolver().recipientsFor('ceo-inbox-draft-compose', {
      to_addresses: ['sam@example.test', 'curia@example.test', 'avery@example.test', 'stranger@example.test'],
    }, {});
    expect(ids).toEqual([SAM]);
  });

  it('ignores a defunct address, and the raw fields of a send skill that takes references only', async () => {
    const r = resolver();
    expect(await r.recipientsFor('ceo-inbox-draft-compose', { to_addresses: ['old@example.test', 'sam@example.test'] }, {})).toEqual([SAM]);
    // email-send's retired cc_addresses refuses the whole call; its to_addresses is not an input at all.
    expect(await r.recipientsFor('email-send', { to: SAM, cc_addresses: ['robin@example.test'] }, {})).toEqual([]);
    expect(await r.recipientsFor('email-send', { to: SAM, to_addresses: ['robin@example.test'] }, {})).toEqual([SAM]);
  });

  it('looks up a bounded number of distinct addresses, however long the list', async () => {
    const lookups = vi.fn(async () => null);
    const r = resolver({
      contactService: { getContact: async () => undefined, resolveByChannelIdentity: lookups, getIdentitiesForContact: async () => [] },
    });
    const strangers = Array.from({ length: 200 }, (_, i) => `stranger${i}@example.test`);
    await r.recipientsFor('ceo-inbox-draft-compose', { to_addresses: ['Dup@example.test', 'dup@example.test', ...strangers] }, {});
    expect(lookups).toHaveBeenCalledTimes(12);
    expect(lookups).toHaveBeenNthCalledWith(1, 'email', 'dup@example.test');
    expect(lookups).toHaveBeenNthCalledWith(2, 'email', 'stranger0@example.test');
  });

  it("answers a sender-only reply to this turn's own inbound message from the sender, with no lookup", async () => {
    const inboundSender = vi.fn(async () => 'robin@example.test');
    const curiaMessage = vi.fn(async () => participants('sam@example.test'));
    const ids = await resolver({ inboundSender, curiaMessage, primaryAccountId: 'curia' }).recipientsFor(
      'email-reply',
      { body: 'Hi', reply_to_message_id: 'msg-1', cc: '' },
      { inboundMessageId: 'msg-1', inboundAccountId: 'curia', senderContactId: SAM },
    );
    expect(ids).toEqual([SAM]);
    expect(inboundSender).not.toHaveBeenCalled();
    expect(curiaMessage).not.toHaveBeenCalled();
  });

  it("reads the thread for a reply-all to this turn's own message, so the other To and Cc people are checked", async () => {
    const curiaMessage = vi.fn(async () => ({ from: [{ email: 'sam@example.test' }], to: [{ email: 'curia@example.test' }, { email: 'robin@example.test' }], cc: [] }));
    const ids = await resolver({ curiaMessage, primaryAccountId: 'curia', selfEmails: ['curia@example.test'] }).recipientsFor(
      'email-reply',
      { body: 'Hi', reply_to_message_id: 'msg-1' },
      { inboundMessageId: 'msg-1', inboundAccountId: 'curia', senderContactId: SAM },
    );
    expect(ids).toEqual([SAM, ROBIN]);
    expect(curiaMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps a sender-only reply to the sender when the mailbox read answers, whatever else the thread holds', async () => {
    const curiaMessage = vi.fn(async () => ({ from: [{ email: 'sam@example.test' }], to: [{ email: 'curia@example.test' }, { email: 'robin@example.test' }], cc: [] }));
    const deps = { curiaMessage, primaryAccountId: 'curia', selfEmails: ['curia@example.test'] };
    // An explicit account skips the inbound-log shortcuts and reads the mailbox.
    const named = await resolver(deps).recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-1', account: 'acct-2' }, { senderOnly: true });
    expect(named).toEqual([SAM]);
    const flagged = await resolver({ ...deps, inboundSender: async () => null })
      .recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-1', sender_only: true }, {});
    expect(flagged).toEqual([SAM]);
    // A message Curia sent: the handler refuses a sender-only reply, so nobody is checked.
    const own = vi.fn(async () => participants('curia@example.test', 'robin@example.test'));
    expect(await resolver({ ...deps, curiaMessage: own }).recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-2', sender_only: true }, {})).toEqual([]);
  });

  it("finds a later sender-only reply's recipient in the inbound log before reading Curia's mailbox", async () => {
    const curiaMessage = vi.fn(async () => participants('sam@example.test'));
    const ids = await resolver({ inboundSender: async () => 'robin@example.test', curiaMessage, primaryAccountId: 'curia' })
      .recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-old', cc: '' }, {});
    expect(ids).toEqual([ROBIN]);
    expect(curiaMessage).not.toHaveBeenCalled();
  });

  it("does not trust the turn's message or the log for another account's inbox, or when no primary account is known", async () => {
    const inboundSender = vi.fn(async () => 'robin@example.test');
    const curiaMessage = vi.fn(async () => participants('sam@example.test'));
    const other = await resolver({ inboundSender, curiaMessage, primaryAccountId: 'curia' }).recipientsFor(
      'email-reply',
      { body: 'Hi', reply_to_message_id: 'msg-1', cc: '' },
      { inboundMessageId: 'msg-1', inboundAccountId: 'acct-2', senderContactId: SAM },
    );
    // Not the turn's sender (Sam): the primary-account log answers.
    expect(other).toEqual([ROBIN]);
    const unknown = await resolver({ inboundSender, curiaMessage }).recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-1', cc: '' }, {});
    expect(unknown).toEqual([SAM]);
    expect(inboundSender).toHaveBeenCalledTimes(1);
  });

  it("reads no mailbox for input the reply handlers reject", async () => {
    const curiaMessage = vi.fn(async () => participants('sam@example.test'));
    // A reply without a body is refused before any read, email-reply included.
    expect(await resolver({ curiaMessage }).recipientsFor('email-reply', { reply_to_message_id: 'msg-1' }, {})).toEqual([]);
    const list = vi.fn(async () => [{ id: 'mb-1' }]);
    const mailboxes = { list, gatewayClient: async () => ({ getMessage: async () => participants('sam@example.test') }) } as unknown as Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;
    const r = resolver({ curiaMessage, mailboxes });
    expect(await r.recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: '..' }, {})).toEqual([]);
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { body: 'Hi', reply_to_message_id: 'a b' }, {})).toEqual([]);
    // An explicit blank mailbox is refused by the handler, not widened to every mailbox.
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { body: 'Hi', reply_to_message_id: 'msg-p', mailbox: '  ' }, {})).toEqual([]);
    expect(curiaMessage).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("sends a follow-up on a message Curia sent to the people it wrote to", async () => {
    const curiaMessage = async () => participants('curia@example.test', 'robin@example.test');
    const ids = await resolver({ curiaMessage, selfEmails: ['curia@example.test'] })
      .recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'm', cc: '' }, {});
    expect(ids).toEqual([ROBIN]);
  });

  it("falls back to Curia's mailbox, and treats a failed read as no recipients", async () => {
    const fromMailbox = await resolver({
      inboundSender: async () => null,
      curiaMessage: async () => participants('sam@example.test', 'curia@example.test'),
    }).recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-old' }, {});
    expect(fromMailbox).toEqual([SAM]);

    const failed = await resolver({
      curiaMessage: async () => { throw new Error('nylas down'); },
    }).recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'msg-old', cc: ROBIN }, {});
    expect(failed).toEqual([ROBIN]);
  });

  it("resolves a reply's literal cc address, and reads the thread's other people only for reply-all", async () => {
    const curiaMessage = async () => participants('sam@example.test', 'robin@example.test');
    const r = resolver({ inboundSender: async () => null, curiaMessage });
    // Sender-only (`cc: ""`): Robin, from the original's To, is not a recipient.
    expect(await r.recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'm', cc: '' }, {})).toEqual([SAM]);
    // A literal cc address is resolved, an already-covered sender notwithstanding.
    expect(await r.recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'm', cc: 'Robin@example.test' }, {})).toEqual([SAM, ROBIN]);
    expect(await r.recipientsFor(
      'email-reply',
      { body: 'Hi', reply_to_message_id: 'in', cc: 'robin@example.test, principal' },
      { inboundMessageId: 'in', senderContactId: SAM },
    )).toEqual([SAM, ROBIN]);
    // Reply-all (no cc): everyone on the message.
    expect(await r.recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'm' }, {})).toEqual([SAM, ROBIN]);
  });

  it('asks the mailbox, not the turn or the inbound log, when the reply names an account', async () => {
    const inboundSender = vi.fn(async () => 'robin@example.test');
    const curiaMessage = vi.fn(async () => participants('sam@example.test'));
    const ids = await resolver({ inboundSender, curiaMessage }).recipientsFor(
      'email-reply',
      { body: 'Hi', reply_to_message_id: 'in', account: 'acct-2' },
      { inboundMessageId: 'in', senderContactId: ROBIN },
    );
    expect(ids).toEqual([SAM]);
    expect(inboundSender).not.toHaveBeenCalled();
    expect(curiaMessage).toHaveBeenCalledWith('in', 'acct-2');
  });

  it('returns what it found when the lookup outlasts its one deadline', async () => {
    const r = resolver({
      lookupTimeoutMs: 20,
      inboundSender: () => new Promise<string | null>(() => {}),
      curiaMessage: () => new Promise(() => {}),
    });
    expect(await r.recipientsFor('email-reply', { body: 'Hi', reply_to_message_id: 'm', cc: ROBIN }, {})).toEqual([ROBIN]);
  });

  it("reads a ceo-inbox reply's sender from the principal's mailbox", async () => {
    const mailboxes = {
      list: async () => [{ id: 'mb-1' }, { id: 'mb-2' }],
      gatewayClient: async (id: string) => ({
        getMessage: async () => {
          if (id === 'mb-1') throw new Error('not found');
          return participants('sam@example.test', 'avery@example.test');
        },
      }),
    } as unknown as Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;
    const ids = await resolver({ mailboxes }).recipientsFor('ceo-inbox-draft-reply', { body: 'Hi', reply_to_message_id: 'msg-p' }, {});
    expect(ids).toEqual([SAM]);
  });

  it("reads no mailbox for a blank body, and keeps an explicit mailbox id verbatim", async () => {
    const getMessage = vi.fn(async () => participants('sam@example.test'));
    const list = vi.fn(async () => [{ id: 'work' }]);
    const gatewayClient = vi.fn(async () => ({ getMessage }));
    const mailboxes = { list, gatewayClient } as unknown as Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;
    const r = resolver({ mailboxes });
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { reply_to_message_id: 'msg-p', body: '  ' }, {})).toEqual([]);
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { reply_to_message_id: 'msg-p' }, {})).toEqual([]);
    // The handler treats ' work ' as an unknown mailbox id, so nothing is read for it.
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { body: 'Hi', reply_to_message_id: 'msg-p', mailbox: ' work ' }, {})).toEqual([]);
    expect(getMessage).not.toHaveBeenCalled();
    expect(await r.recipientsFor('ceo-inbox-draft-reply', { body: 'Hi', reply_to_message_id: 'msg-p', mailbox: 'work' }, {})).toEqual([SAM]);
  });

  it("answers the sender alone when the turn's requester is unverified or the input says sender_only", async () => {
    const curiaMessage = vi.fn(async () => ({ from: [{ email: 'sam@example.test' }], to: [{ email: 'robin@example.test' }], cc: [] }));
    const r = resolver({ curiaMessage, inboundSender: async () => 'sam@example.test', primaryAccountId: 'curia' });
    const input = { body: 'Hi', reply_to_message_id: 'msg-1' };
    expect(await r.recipientsFor('email-reply', input, { senderOnly: true })).toEqual([SAM]);
    expect(await r.recipientsFor('email-reply', { ...input, sender_only: true }, {})).toEqual([SAM]);
    expect(curiaMessage).not.toHaveBeenCalled();
  });
});
