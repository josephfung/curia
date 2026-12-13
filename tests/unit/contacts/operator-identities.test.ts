// The operator's outbound identities (operator conversations design §8): the shared array the
// gateway reads. It holds only verified, active identities, empties on a failed read (no stale
// exemption), and retries after a failure so a database blip does not leave replies to the
// operator fully checked until the next operator write (final review SF1).
import { describe, it, expect, vi } from 'vitest';
import { createOperatorIdentities } from '../../../src/contacts/operator-identities.js';

const OP = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';

function ident(overrides: Record<string, unknown> = {}) {
  return {
    id: 'i', contactId: OP, channel: 'signal', channelIdentifier: '+15555550100', label: null,
    verified: true, verifiedAt: null, status: 'active', source: 'signal_participant',
    createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
}

function setup(opts: { contactId?: () => Promise<string | undefined>; identities?: () => Promise<unknown[]> } = {}) {
  const timers: Array<() => void> = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const contacts = { getIdentitiesForContact: vi.fn(opts.identities ?? (async () => [ident()])) };
  const lookup = { contactId: vi.fn(opts.contactId ?? (async () => OP)) };
  const ids = createOperatorIdentities({
    lookup, contacts: contacts as never, logger: logger as never,
    retryMs: 60_000, schedule: (fn) => { timers.push(fn); },
  });
  return { ids, contacts, lookup, logger, timers };
}

describe('createOperatorIdentities', () => {
  it('holds only verified, active identities of the operator contact', async () => {
    const { ids } = setup({ identities: async () => [ident(), ident({ id: 'u', verified: false }), ident({ id: 'x', status: 'inactive' })] });
    await ids.refresh();
    expect(ids.identities.map((i) => i.id)).toEqual(['i']);
  });

  it('is empty when there is no operator', async () => {
    const { ids } = setup({ contactId: async () => undefined });
    await ids.refresh();
    expect(ids.identities).toEqual([]);
  });

  it('empties on a failed read, warns, and schedules a retry that restores it', async () => {
    let fail = false;
    const { ids, timers, logger } = setup({ identities: async () => { if (fail) throw new Error('down'); return [ident()]; } });
    await ids.refresh();
    fail = true;
    await ids.refresh();
    expect(ids.identities).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
    expect(timers).toHaveLength(1);

    fail = false;
    timers[0]!();
    await vi.waitFor(() => expect(ids.identities).toHaveLength(1));
  });

  it('refreshes on an identity change for the operator contact only', async () => {
    const { ids, contacts } = setup();
    await ids.onContactIdentitiesChanged('someone-else');
    expect(contacts.getIdentitiesForContact).not.toHaveBeenCalled();
    await ids.onContactIdentitiesChanged(OP);
    expect(contacts.getIdentitiesForContact).toHaveBeenCalledWith(OP);
  });
});
