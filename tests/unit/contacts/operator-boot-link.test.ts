// The boot link (operator conversations design §1): an install set up before the operator was a
// contact holds { name, email }. Each boot links that pair to a contact once, rewrites the setting
// as { contactId }, and turns on diagnostics; afterwards it has nothing to do.
import { describe, it, expect, vi } from 'vitest';
import { linkLegacyOperatorAtBoot } from '../../../src/contacts/operator-boot-link.js';

const ID = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';

function pool(stored: unknown) {
  const writes: unknown[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT value FROM settings')) return { rows: stored === undefined ? [] : [{ value: stored }] };
      if (sql.includes('INSERT INTO settings') && !sql.includes('settings_history')) writes.push(JSON.parse(String(params![1])));
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return {
    writes,
    pool: {
      connect: vi.fn(async () => client),
      query: vi.fn(async (sql: string) => (
        sql.includes('FROM settings') && stored !== undefined ? { rows: [{ key: 'operator', value: stored, updated_by: 'console' }] } : { rows: [] }
      )),
    },
  };
}

function deps(stored: unknown, linkResult: unknown = { ok: true, contactId: ID, created: true }) {
  const p = pool(stored);
  const operators = { link: vi.fn(async () => linkResult), enableDiagnostics: vi.fn(async () => undefined) };
  const lookup = { remember: vi.fn(), contactId: vi.fn(), email: vi.fn() };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { p, operators, lookup, logger, run: () => linkLegacyOperatorAtBoot({ pool: p.pool as never, operators: operators as never, lookup, logger: logger as never }) };
}

describe('linkLegacyOperatorAtBoot', () => {
  it('links a legacy pair, rewrites the setting, refreshes the cache and enables diagnostics', async () => {
    const d = deps({ name: 'Sam Rivera', email: 'sam@example.com' });
    expect(await d.run()).toBe('linked');
    expect(d.operators.link).toHaveBeenCalledWith({ name: 'Sam Rivera', email: 'sam@example.com' });
    expect(d.p.writes).toEqual([{ contactId: ID }]);
    expect(d.lookup.remember).toHaveBeenCalledWith({ contactId: ID }, 'sam@example.com');
    expect(d.operators.enableDiagnostics).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a linked setting or none at all', async () => {
    for (const stored of [{ contactId: ID }, undefined]) {
      const d = deps(stored);
      expect(await d.run()).toBe('nothing_to_do');
      expect(d.operators.link).not.toHaveBeenCalled();
      expect(d.p.writes).toEqual([]);
    }
  });

  it('leaves the setting as it is and logs at error when the address cannot be the operator', async () => {
    const d = deps({ name: 'Sam Rivera', email: 'sam@example.com' }, { ok: false, reason: 'blocked', message: 'blocked' });
    expect(await d.run()).toBe('refused');
    expect(d.p.writes).toEqual([]);
    expect(d.operators.enableDiagnostics).not.toHaveBeenCalled();
    expect(d.logger.error).toHaveBeenCalled();
  });
});
