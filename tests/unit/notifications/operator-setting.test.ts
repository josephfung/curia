// The operator: who they are (a contact) and the address notices go to (#2710, ADR-068).
//
// The address is cached because the notice that most needs it — database_unavailable — is raised
// while the settings read is failing. The risk the cache carries is staleness: an EA who has been
// replaced must not keep receiving that notice, so every write calls remember(). The contact id is
// read on every inbound turn, so it is cached too, and fails closed: an unreadable setting means
// "not the operator", never "the last operator".
import { describe, it, expect, vi } from 'vitest';
import { createOperatorLookup } from '../../../src/notifications/operator-setting.js';
import type { OperatorSetting } from '../../../src/settings/registry.js';

const OPERATOR_ID = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';
const OTHER_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

function dbReturning(value: OperatorSetting | undefined) {
  return {
    query: vi.fn(async (sql: string) => (
      sql.includes('FROM settings') && value ? { rows: [{ key: 'operator', value, updated_by: 'console' }] } : { rows: [] }
    )),
  };
}

function identity(overrides: Record<string, unknown>) {
  return {
    id: 'i1', contactId: OPERATOR_ID, channel: 'email', channelIdentifier: 'ops@example.com', label: null,
    verified: true, verifiedAt: new Date(), status: 'active', source: 'ceo_stated',
    createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
}

function contacts(identities: unknown[] = [identity({})]) {
  return { getIdentitiesForContact: vi.fn(async () => identities) };
}

function logger() {
  return { warn: vi.fn(), error: vi.fn() };
}

describe('createOperatorLookup — email()', () => {
  it('reads a legacy operator address from the setting', async () => {
    const lookup = createOperatorLookup(dbReturning({ name: 'Sam', email: 'sam@example.com' }) as never, contacts() as never, logger());
    expect(await lookup.email()).toBe('sam@example.com');
  });

  it('reads a linked operator address from the contact, ignoring unverified and inactive identities', async () => {
    const c = contacts([
      identity({ id: 'a', channelIdentifier: 'unverified@example.com', verified: false }),
      identity({ id: 'b', channelIdentifier: 'old@example.com', status: 'inactive' }),
      identity({ id: 'c', channel: 'signal', channelIdentifier: '+15555550100' }),
      identity({ id: 'd', channelIdentifier: 'ops@example.com' }),
    ]);
    const lookup = createOperatorLookup(dbReturning({ contactId: OPERATOR_ID }) as never, c as never, logger());
    expect(await lookup.email()).toBe('ops@example.com');
    expect(c.getIdentitiesForContact).toHaveBeenCalledWith(OPERATOR_ID);
  });

  it('answers null, not undefined, for a linked operator with no deliverable address', async () => {
    const c = contacts([identity({ id: 'a', channelIdentifier: 'gone@example.com', status: 'inactive' })]);
    const lookup = createOperatorLookup(dbReturning({ contactId: OPERATOR_ID }) as never, c as never, logger());
    expect(await lookup.email()).toBeNull();
  });

  it('does not let a read that started before a clear restore the cleared operator (#2710 review)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const db = {
      query: vi.fn(async () => {
        await gate;
        return { rows: [{ key: 'operator', value: { name: 'Sam', email: 'sam@example.com' }, updated_by: 'console' }] };
      }),
    };
    const lookup = createOperatorLookup(db as never, contacts() as never, logger());
    const pending = lookup.email();
    lookup.remember(null);
    release();
    expect(await pending).toBeUndefined();

    db.query.mockRejectedValue(new Error('down'));
    expect(await lookup.email()).toBeUndefined();
  });

  it('answers with the last address read when the database fails', async () => {
    const db = dbReturning({ contactId: OPERATOR_ID });
    const c = contacts();
    const log = logger();
    const lookup = createOperatorLookup(db as never, c as never, log);
    expect(await lookup.email()).toBe('ops@example.com');

    db.query.mockRejectedValue(new Error('down'));
    expect(await lookup.email()).toBe('ops@example.com');
    c.getIdentitiesForContact.mockRejectedValue(new Error('down'));
    db.query.mockResolvedValue({ rows: [{ key: 'operator', value: { contactId: OPERATOR_ID }, updated_by: 'console' }] });
    expect(await lookup.email()).toBe('ops@example.com');
    expect(log.warn).toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs at error when no read has ever succeeded, since the fallback may be the wrong person', async () => {
    const db = dbReturning(undefined);
    db.query.mockRejectedValue(new Error('down'));
    const log = logger();
    const lookup = createOperatorLookup(db as never, contacts() as never, log);

    expect(await lookup.email()).toBeUndefined();
    const [context, message] = log.error.mock.calls[0]!;
    expect(context).toHaveProperty('err');
    expect(String(message)).toContain('fall back to the principal');
  });

  it('remember() closes the stale-cache hole: a cleared operator is not the one dialled later', async () => {
    const db = dbReturning({ name: 'Former EA', email: 'former-ea@example.com' });
    const lookup = createOperatorLookup(db as never, contacts() as never, logger());
    await lookup.email();
    lookup.remember(null);

    db.query.mockRejectedValue(new Error('down'));
    expect(await lookup.email()).toBeUndefined();
  });

  it('remember() of a different linked operator never dials the previous one during an outage', async () => {
    const db = dbReturning({ contactId: OPERATOR_ID });
    const lookup = createOperatorLookup(db as never, contacts() as never, logger());
    expect(await lookup.email()).toBe('ops@example.com');

    db.query.mockRejectedValue(new Error('down'));
    lookup.remember({ contactId: OTHER_ID });
    expect(await lookup.email()).toBeUndefined();
    lookup.remember({ contactId: OTHER_ID }, 'new-ea@example.com');
    expect(await lookup.email()).toBe('new-ea@example.com');
  });
});

describe('createOperatorLookup — contactId()', () => {
  it('returns the linked contact id and reads the setting once', async () => {
    const db = dbReturning({ contactId: OPERATOR_ID });
    const lookup = createOperatorLookup(db as never, contacts() as never, logger());
    expect(await lookup.contactId()).toBe(OPERATOR_ID);
    expect(await lookup.contactId()).toBe(OPERATOR_ID);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('returns undefined for a legacy (unlinked) operator', async () => {
    const lookup = createOperatorLookup(dbReturning({ name: 'Sam', email: 'sam@example.com' }) as never, contacts() as never, logger());
    expect(await lookup.contactId()).toBeUndefined();
  });

  it('fails closed: an unreadable setting is "no operator", with a warning', async () => {
    const db = dbReturning({ contactId: OPERATOR_ID });
    db.query.mockRejectedValue(new Error('down'));
    const log = logger();
    const lookup = createOperatorLookup(db as never, contacts() as never, log);
    expect(await lookup.contactId()).toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
  });

  it('remember() replaces the cached operator without a read (cleared or changed in the console)', async () => {
    const db = dbReturning({ contactId: OPERATOR_ID });
    const lookup = createOperatorLookup(db as never, contacts() as never, logger());
    expect(await lookup.contactId()).toBe(OPERATOR_ID);

    lookup.remember(null);
    expect(await lookup.contactId()).toBeUndefined();
    lookup.remember({ contactId: OTHER_ID });
    expect(await lookup.contactId()).toBe(OTHER_ID);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
