// When contact dedup folds the operator's contact into another, the operator reference follows
// the surviving contact (operator conversations design §1), so the operator is still recognized
// and notices still find them.
import { describe, it, expect, vi } from 'vitest';
import { handleOperatorMerge } from '../../../src/contacts/operator-merge-subscriber.js';

const OPERATOR = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';
const SURVIVOR = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

function deps(operatorId: string | undefined) {
  const writes: unknown[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT value FROM settings')) return { rows: operatorId ? [{ value: { contactId: operatorId } }] : [] };
      if (sql.includes('INSERT INTO settings') && !sql.includes('settings_history')) writes.push(JSON.parse(String(params![1])));
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
    // The handler reads the setting itself (getSetting), not the cache.
    // The merge has committed: the operator's old contact is gone and only the survivor holds the address.
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM settings') && operatorId) return { rows: [{ key: 'operator', value: { contactId: operatorId }, updated_by: 'console' }] };
      if (sql.includes('FROM contacts c')) {
        return { rows: params?.[0] === SURVIVOR ? [{ display_name: 'Ops', email: 'ops@example.com' }] : [] };
      }
      return { rows: [] };
    }),
  };
  const lookup = { contactId: vi.fn(async () => operatorId), remember: vi.fn() };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { writes, lookup, logger, d: { pool: pool as never, lookup, logger: logger as never } };
}

describe('handleOperatorMerge', () => {
  it('moves the operator reference to the surviving contact', async () => {
    const { writes, lookup, d } = deps(OPERATOR);
    await handleOperatorMerge(d, { primaryContactId: SURVIVOR, secondaryContactId: OPERATOR });
    expect(writes).toEqual([{ contactId: SURVIVOR }]);
    // Same person: the notification address carries over (final review SF2).
    expect(lookup.remember).toHaveBeenCalledWith({ contactId: SURVIVOR }, 'ops@example.com');
  });

  it('reads the setting itself, so a failed read surfaces instead of silently skipping the merge', async () => {
    const { d } = deps(OPERATOR);
    (d.pool as unknown as { query: ReturnType<typeof vi.fn> }).query.mockRejectedValue(new Error('down'));
    await expect(handleOperatorMerge(d, { primaryContactId: SURVIVOR, secondaryContactId: OPERATOR })).rejects.toThrow('down');
  });

  it('does nothing, quietly, when there is no operator', async () => {
    const { writes, logger, d } = deps(undefined);
    await handleOperatorMerge(d, { primaryContactId: SURVIVOR, secondaryContactId: OPERATOR });
    expect(writes).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('ignores a merge that does not involve the operator', async () => {
    const { writes, lookup, d } = deps(OPERATOR);
    await handleOperatorMerge(d, { primaryContactId: SURVIVOR, secondaryContactId: 'ffffffff-0000-4000-8000-000000000000' });
    expect(writes).toEqual([]);
    expect(lookup.remember).not.toHaveBeenCalled();
  });

  it('does nothing when the operator survived the merge', async () => {
    const { writes, d } = deps(OPERATOR);
    await handleOperatorMerge(d, { primaryContactId: OPERATOR, secondaryContactId: SURVIVOR });
    expect(writes).toEqual([]);
  });
});
