import { describe, it, expect, vi } from 'vitest';
import type { ToolContext } from '../../src/skills/types.js';
import { storeSentFacts } from './sent-observe-fact-store.js';
import type { FactSend, SentFact } from './sent-observe-facts.js';

const SOURCE = 'sent-mail:mb1:1000';
const sends: FactSend[] = [
  { subject: 'Offsite', recipients: [{ email: 'Ann@Example.com', name: 'Ann' }], text: 'x' },
];
const named: SentFact = {
  send: 0,
  subject: { kind: 'named', label: 'corporate offsite', type: 'event' },
  attribute: 'date',
  value: '2027-03-01',
  decayClass: 'slow_decay',
};
const recipientFact = (attribute: string, value: string): SentFact => ({
  send: 0,
  subject: { kind: 'recipient', index: 0 },
  attribute,
  value,
  decayClass: 'permanent',
});

function setup(over: { entity?: Record<string, unknown>; contact?: Record<string, unknown> } = {}) {
  const entityMemory = {
    resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'created', node: { id: 'n1', type: 'event' } }),
    storeFact: vi.fn().mockResolvedValue({ stored: true, action: 'created', nodeId: 'f1' }),
    resetRateLimit: vi.fn(),
    ...over.entity,
  };
  const contactService = {
    resolveByChannelIdentity: vi.fn().mockResolvedValue({ contactId: 'c1', kgNodeId: 'p1' }),
    findContactByKgNodeId: vi.fn().mockResolvedValue({ id: 'c1', systemRole: null }),
    updateContactFields: vi.fn().mockResolvedValue(undefined),
    ...over.contact,
  };
  const ctx = {
    entityMemory,
    contactService,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as ToolContext;
  return { ctx, entityMemory, contactService };
}

describe('storeSentFacts', () => {
  it('creates the named entity when unknown, then stores the fact', async () => {
    const { ctx, entityMemory } = setup();
    const out = await storeSentFacts(ctx, [named], sends, SOURCE);
    expect(entityMemory.resolveOrCreate).toHaveBeenCalledWith({
      label: 'corporate offsite', type: 'event', source: SOURCE, confidence: 0.6,
    });
    expect(entityMemory.storeFact).toHaveBeenCalledWith({
      entityNodeId: 'n1',
      label: 'date: 2027-03-01',
      properties: { attribute: 'date', value: '2027-03-01' },
      confidence: 0.8,
      decayClass: 'slow_decay',
      source: SOURCE,
    });
    expect(out).toEqual({ stored: 1, redirected: 0, conflicts: [], rateLimited: false });
    expect(entityMemory.resetRateLimit).toHaveBeenCalledWith(SOURCE);
  });

  it('uses the recipient contact\'s linked node, looked up by lowercased email', async () => {
    const { ctx, entityMemory, contactService } = setup();
    await storeSentFacts(ctx, [recipientFact('favorite_food', 'ramen')], sends, SOURCE);
    expect(contactService.resolveByChannelIdentity).toHaveBeenCalledWith('email', 'ann@example.com');
    expect(entityMemory.resolveOrCreate).not.toHaveBeenCalled();
    expect(entityMemory.storeFact).toHaveBeenCalledWith(expect.objectContaining({ entityNodeId: 'p1' }));
  });

  // P: the display name is the sender's choice and could match an existing person; the address can't.
  it('creates a person labelled by the lowercased address when the recipient has no linked node', async () => {
    const { ctx, entityMemory } = setup({
      contact: { resolveByChannelIdentity: vi.fn().mockResolvedValue(null) },
      entity: { resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'created', node: { id: 'p2', type: 'person' } }) },
    });
    await storeSentFacts(ctx, [recipientFact('favorite_food', 'ramen')], sends, SOURCE);
    expect(entityMemory.resolveOrCreate).toHaveBeenCalledWith({
      label: 'ann@example.com', type: 'person', source: SOURCE, confidence: 0.6,
    });
  });

  // Sent mail is read by the principal who wrote it, so a self-cc stores facts like any recipient's.
  it('stores a recipient fact when the recipient is the principal, keeping a locked field in the KG', async () => {
    const { ctx, entityMemory, contactService } = setup({
      contact: {
        resolveByChannelIdentity: vi.fn().mockResolvedValue({ contactId: 'c0', kgNodeId: 'p0', systemRole: 'principal' }),
        findContactByKgNodeId: vi.fn().mockResolvedValue({ id: 'c0', systemRole: 'principal' }),
      },
    });
    const out = await storeSentFacts(ctx, [recipientFact('timezone', 'America/Toronto')], sends, SOURCE);
    expect(contactService.updateContactFields).not.toHaveBeenCalled();
    expect(entityMemory.storeFact).toHaveBeenCalledWith(expect.objectContaining({ entityNodeId: 'p0' }));
    expect(out).toMatchObject({ stored: 1, redirected: 0 });
  });

  // A name is not an address: "Dana is now CFO" about a new Dana must not retitle the contact Dana.
  it.each([['job_title', 'CFO'], ['phone', '416-555-1234']])(
    'never redirects %s of a named subject found by name, whoever the contact is',
    async (attribute, value) => {
      const { ctx, entityMemory, contactService } = setup({
        entity: { resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'found', node: { id: 'p0', type: 'person' } }) },
        contact: { findContactByKgNodeId: vi.fn().mockResolvedValue({ id: 'c0', systemRole: null }) },
      });
      const fact: SentFact = { ...named, subject: { kind: 'named', label: 'Dana', type: 'person' }, attribute, value };
      const out = await storeSentFacts(ctx, [fact], sends, SOURCE);
      expect(contactService.updateContactFields).not.toHaveBeenCalled();
      expect(entityMemory.storeFact).toHaveBeenCalledWith(expect.objectContaining({ entityNodeId: 'p0' }));
      expect(out).toMatchObject({ stored: 1, redirected: 0 });
    },
  );

  it('keys ambiguous conflicts per fact, not per send position', async () => {
    const { ctx } = setup({
      entity: { resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'ambiguous', candidates: [{}, {}] }) },
    });
    const a: SentFact = { ...named, value: '2027-03-01' };
    const b: SentFact = { ...named, value: '2027-04-01' };
    const out = await storeSentFacts(ctx, [a, b], sends, SOURCE);
    const keys = out.conflicts.map((c) => c.key);
    expect(new Set(keys).size).toBe(2);
    const again = await storeSentFacts(ctx, [a], sends, SOURCE);
    expect(again.conflicts[0]!.key).toBe(keys[0]);
  });

  it('redirects a canonical attribute to the contact record', async () => {
    const { ctx, entityMemory, contactService } = setup();
    const out = await storeSentFacts(ctx, [recipientFact('job_title', 'CFO')], sends, SOURCE);
    expect(contactService.updateContactFields).toHaveBeenCalledWith('c1', expect.objectContaining({ title: 'CFO' }));
    expect(entityMemory.storeFact).not.toHaveBeenCalled();
    expect(out).toMatchObject({ stored: 0, redirected: 1 });
  });

  it('keeps a principal-locked canonical field in the KG', async () => {
    const { ctx, entityMemory, contactService } = setup({
      contact: { findContactByKgNodeId: vi.fn().mockResolvedValue({ id: 'c1', systemRole: 'principal' }) },
    });
    const out = await storeSentFacts(ctx, [recipientFact('timezone', 'America/Toronto')], sends, SOURCE);
    expect(contactService.updateContactFields).not.toHaveBeenCalled();
    expect(entityMemory.storeFact).toHaveBeenCalled();
    expect(out).toMatchObject({ stored: 1, redirected: 0 });
  });

  it.each([null, 'principal'])('never redirects a name-matched node (contact systemRole %s)', async (systemRole) => {
    const { ctx, entityMemory, contactService } = setup({
      contact: {
        resolveByChannelIdentity: vi.fn().mockResolvedValue(null),
        findContactByKgNodeId: vi.fn().mockResolvedValue({ id: 'c9', systemRole }),
      },
      entity: { resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'found', node: { id: 'p9', type: 'person' } }) },
    });
    const out = await storeSentFacts(ctx, [recipientFact('job_title', 'CFO')], sends, SOURCE);
    expect(contactService.updateContactFields).not.toHaveBeenCalled();
    expect(entityMemory.storeFact).toHaveBeenCalledWith(expect.objectContaining({ entityNodeId: 'p9' }));
    expect(out).toMatchObject({ stored: 1, redirected: 0 });
  });

  // As memory-store does: email and phone redirect to the contact, whose own validation applies.
  it.each([['phone', '416-555-1234'], ['email', 'new@example.com']])(
    'redirects %s to the contact of an email-resolved recipient',
    async (attribute, value) => {
      const { ctx, entityMemory, contactService } = setup();
      const out = await storeSentFacts(ctx, [recipientFact(attribute!, value!)], sends, SOURCE);
      expect(contactService.updateContactFields).toHaveBeenCalledWith('c1', expect.any(Object));
      expect(entityMemory.storeFact).not.toHaveBeenCalled();
      expect(out).toMatchObject({ stored: 0, redirected: 1 });
    },
  );

  it('keeps an email fact in the KG when the contact layer refuses it (an unverified address)', async () => {
    const { ctx, entityMemory } = setup({ contact: { updateContactFields: vi.fn().mockRejectedValue(new Error('primaryEmail must be a verified identity')) } });
    const out = await storeSentFacts(ctx, [recipientFact('email', 'new@example.com')], sends, SOURCE);
    expect(entityMemory.storeFact).toHaveBeenCalledWith(expect.objectContaining({ entityNodeId: 'p1' }));
    expect(out).toMatchObject({ stored: 1, redirected: 0 });
  });

  it('falls back to the KG when the canonical redirect throws', async () => {
    const { ctx, entityMemory } = setup({
      contact: { updateContactFields: vi.fn().mockRejectedValue(new Error('bad')) },
    });
    const out = await storeSentFacts(ctx, [recipientFact('job_title', 'CFO')], sends, SOURCE);
    expect(entityMemory.storeFact).toHaveBeenCalled();
    expect(out).toMatchObject({ stored: 1, redirected: 0 });
  });

  it('records a storeFact conflict with its key and fact label, and does not count it stored', async () => {
    const { ctx } = setup({
      entity: { storeFact: vi.fn().mockResolvedValue({ stored: false, action: 'conflict', conflict: 'differs', existingNodeId: 'f0' }) },
    });
    const out = await storeSentFacts(ctx, [named], sends, SOURCE);
    expect(out.stored).toBe(0);
    expect(out.conflicts).toEqual([{ key: 'fact-conflict:n1:date', label: 'date: 2027-03-01', reason: 'differs' }]);
  });

  it('records an ambiguous entity as a conflict', async () => {
    const { ctx, entityMemory } = setup({
      entity: { resolveOrCreate: vi.fn().mockResolvedValue({ kind: 'ambiguous', candidates: [{ id: 'a' }, { id: 'b' }] }) },
    });
    const out = await storeSentFacts(ctx, [named], sends, SOURCE);
    expect(entityMemory.storeFact).not.toHaveBeenCalled();
    expect(out.conflicts).toEqual([
      { key: expect.stringMatching(/^fact-conflict:ambiguous:date:[0-9a-f]{12}$/), label: 'date: 2027-03-01', reason: 'ambiguous entity' },
    ]);
  });

  it('stops at the first rate limit', async () => {
    const { ctx, entityMemory } = setup({
      entity: { storeFact: vi.fn().mockResolvedValue({ stored: false, action: 'rate_limited', reason: 'cap' }) },
    });
    const out = await storeSentFacts(ctx, [named, named], sends, SOURCE);
    expect(entityMemory.storeFact).toHaveBeenCalledTimes(1);
    expect(out.rateLimited).toBe(true);
  });

  it('propagates a storage error after resetting the rate limit', async () => {
    const { ctx, entityMemory } = setup({
      entity: { storeFact: vi.fn().mockRejectedValue(new Error('db down')) },
    });
    await expect(storeSentFacts(ctx, [named], sends, SOURCE)).rejects.toThrow('db down');
    expect(entityMemory.resetRateLimit).toHaveBeenCalledWith(SOURCE);
  });
});
