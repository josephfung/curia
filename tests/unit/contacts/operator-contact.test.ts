// Linking the operator to a contact (operator conversations design §1).
//
// Setup, the console and the boot link all go through linkOperatorContact, so each match case is
// pinned here once: the address was typed on an authenticated page, so a new or unverified email
// identity becomes verified, an unknown contact becomes known, and the principal or a blocked
// contact can never become the operator.
import { describe, it, expect, vi } from 'vitest';
import { linkOperatorContact, enableOperatorDiagnostics, bootEnableOperatorEntry } from '../../../src/contacts/operator-contact.js';

const ID = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';
const INPUT = { name: 'Avery Park', email: 'avery@example.com' };

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
}

function resolved(overrides: Record<string, unknown> = {}) {
  return {
    contactId: ID, displayName: 'Avery Park', role: null, systemRole: null, tier: 'known', kind: 'person',
    kgNodeId: null, verified: true, contactConfidence: 1, ...overrides,
  };
}

function contacts(match: unknown, identities: unknown[] = [], stored?: Record<string, unknown>) {
  const m = match as Record<string, unknown> | null;
  return {
    resolveByChannelIdentity: vi.fn(async () => match),
    // The stored row: by default what the resolver reported; a test can make them differ.
    getContact: vi.fn(async () => (m ? { id: m['contactId'], systemRole: m['systemRole'], tier: m['tier'], kind: m['kind'], ...stored } : null)),
    createContact: vi.fn(async () => ({ id: ID })),
    linkIdentity: vi.fn(async () => ({ id: 'i-new' })),
    verifyIdentity: vi.fn(async () => ({})),
    setTier: vi.fn(async () => ({})),
    getIdentitiesForContact: vi.fn(async () => identities),
  };
}

describe('linkOperatorContact', () => {
  it('creates a known person with a verified email identity when nobody has the address', async () => {
    const c = contacts(null);
    expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toEqual({ ok: true, contactId: ID, created: true });
    expect(c.resolveByChannelIdentity).toHaveBeenCalledWith('email', 'avery@example.com');
    expect(c.createContact).toHaveBeenCalledWith(expect.objectContaining({
      displayName: 'Avery Park', kind: 'person', tier: 'known', source: 'operator_setup', primaryEmail: 'avery@example.com',
    }));
    expect(c.linkIdentity).toHaveBeenCalledWith(expect.objectContaining({
      contactId: ID, channel: 'email', channelIdentifier: 'avery@example.com', verified: true,
    }));
  });

  it("refuses the principal's own address", async () => {
    const c = contacts(resolved({ systemRole: 'principal', tier: 'principal', kind: 'principal' }));
    expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toEqual({
      ok: false, reason: 'is_principal', message: 'That address is the principal\'s. Choose "Myself" instead.',
    });
    expect(c.setTier).not.toHaveBeenCalled();
  });

  it('refuses a contact carrying any principal marker, even without the system role', async () => {
    for (const marker of [{ tier: 'principal' }, { kind: 'principal' }]) {
      const c = contacts(resolved(marker));
      expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toMatchObject({ ok: false, reason: 'is_principal' });
    }
  });

  it('refuses an address that is not an active identity, changing nothing', async () => {
    // Bounced and defunct are the non-active statuses; a different address on the contact does not help.
    for (const status of ['bounced', 'defunct']) {
      const c = contacts(resolved({ tier: 'unknown', verified: false }), [
        { id: 'i-old', channel: 'email', channelIdentifier: 'avery@example.com', verified: false, status },
        { id: 'i-other', channel: 'email', channelIdentifier: 'other@example.com', verified: true, status: 'active' },
      ]);
      expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toMatchObject({ ok: false, reason: 'inactive_email' });
      expect(c.verifyIdentity).not.toHaveBeenCalled();
      expect(c.setTier).not.toHaveBeenCalled();
    }
  });

  it('refuses the principal even through an inactive address the resolver reports as an unknown person (final review I1)', async () => {
    const c = contacts(resolved({ systemRole: null, tier: 'unknown', kind: 'person' }), [], { systemRole: 'principal', tier: 'principal', kind: 'principal' });
    expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toMatchObject({ ok: false, reason: 'is_principal' });
    expect(c.setTier).not.toHaveBeenCalled();
  });

  it('decides the tier from the stored contact, not the resolver', async () => {
    const c = contacts(resolved({ tier: 'unknown' }), [{ id: 'i1', channel: 'email', channelIdentifier: 'avery@example.com', verified: true, status: 'active' }], { tier: 'trusted' });
    await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT);
    expect(c.setTier).not.toHaveBeenCalled();
  });

  it('refuses a blocked contact', async () => {
    const c = contacts(resolved({ tier: 'blocked' }));
    const result = await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT);
    expect(result).toMatchObject({ ok: false, reason: 'blocked' });
    expect(c.setTier).not.toHaveBeenCalled();
  });

  it('raises an unknown contact to known', async () => {
    const c = contacts(resolved({ tier: 'unknown' }), [{ id: 'i1', channel: 'email', channelIdentifier: 'avery@example.com', verified: true, status: 'active' }]);
    expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toEqual({ ok: true, contactId: ID, created: false });
    expect(c.setTier).toHaveBeenCalledWith(ID, 'known');
  });

  it('verifies an unverified email identity', async () => {
    const c = contacts(resolved({ verified: false }), [
      { id: 'i-sig', channel: 'signal', channelIdentifier: '+15555550100', verified: false, status: 'active' },
      { id: 'i1', channel: 'email', channelIdentifier: 'Avery@Example.com', verified: false, status: 'active' },
    ]);
    await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT);
    expect(c.verifyIdentity).toHaveBeenCalledWith('i1');
    expect(c.verifyIdentity).toHaveBeenCalledTimes(1);
  });

  it('leaves a trusted contact at its tier', async () => {
    const c = contacts(resolved({ tier: 'trusted' }), [{ id: 'i1', channel: 'email', channelIdentifier: 'avery@example.com', verified: true, status: 'active' }]);
    expect(await linkOperatorContact({ contacts: c as never, logger: logger() }, INPUT)).toEqual({ ok: true, contactId: ID, created: false });
    expect(c.setTier).not.toHaveBeenCalled();
    expect(c.verifyIdentity).not.toHaveBeenCalled();
  });
});

describe('enableOperatorDiagnostics', () => {
  it('enables the diagnostics agent and skill bundle', async () => {
    const enable = vi.fn(async () => ({}));
    await enableOperatorDiagnostics(enable, logger());
    expect(enable.mock.calls).toEqual([['agent', 'diagnostics'], ['skill', 'diagnostics']]);
  });

  it('still enables the skill when the agent fails, and logs the failure at error', async () => {
    const enable = vi.fn().mockRejectedValueOnce(new Error('registry down')).mockResolvedValueOnce({});
    const log = logger() as unknown as { error: ReturnType<typeof vi.fn> };
    await enableOperatorDiagnostics(enable, log as never);
    expect(enable).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

describe('bootEnableOperatorEntry', () => {
  const make = (members: Map<string, string[] | null>) => {
    const enableBundle = vi.fn().mockResolvedValue(undefined);
    const enableAgent = vi.fn().mockResolvedValue(undefined);
    return { enableBundle, enableAgent, enable: bootEnableOperatorEntry({ bundleMembers: members, enableBundle, enableAgent }) };
  };

  it('enables the bundle together with every member tool', async () => {
    const { enable, enableBundle, enableAgent } = make(new Map([['diagnostics', ['diag-a', 'diag-b']]]));
    await enable('skill', 'diagnostics');
    expect(enableBundle).toHaveBeenCalledWith('diagnostics', ['diag-a', 'diag-b']);
    expect(enableAgent).not.toHaveBeenCalled();
  });

  it('enables an agent by name', async () => {
    const { enable, enableBundle, enableAgent } = make(new Map());
    await enable('agent', 'diagnostics');
    expect(enableAgent).toHaveBeenCalledWith('diagnostics');
    expect(enableBundle).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown bundle', new Map<string, string[] | null>()],
    ['unreadable member list', new Map<string, string[] | null>([['diagnostics', null]])],
  ])('throws, enabling nothing, for an %s', async (_label, members) => {
    const { enable, enableBundle } = make(members);
    await expect(enable('skill', 'diagnostics')).rejects.toThrow(/member tool list cannot be read/);
    expect(enableBundle).not.toHaveBeenCalled();
  });
});
