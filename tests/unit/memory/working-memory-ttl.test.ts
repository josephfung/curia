/**
 * Unit tests for WorkingMemory TTL — issue #220.
 *
 * Verifies:
 *   - expires_at is populated in INSERT when ttlDays is configured
 *   - expires_at is NULL in INSERT when ttlDays is omitted
 *   - purgeExpired() issues the right DELETE and returns rowCount
 */
import { describe, it, expect, vi } from 'vitest';
import { WorkingMemory } from '../../../src/memory/working-memory.js';
import type { SummarizationConfig } from '../../../src/memory/working-memory.js';
import type { DbPool } from '../../../src/db/connection.js';

// ---------------------------------------------------------------------------
// Minimal mock pool builder
// ---------------------------------------------------------------------------

type QueryResult = { rows: unknown[]; rowCount?: number };

function buildSimplePool(
  handler: (sql: string, params?: unknown[]) => QueryResult,
): DbPool {
  return {
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) =>
      Promise.resolve(handler(sql, params)),
    ),
    connect: vi.fn(),
  } as unknown as DbPool;
}

function silentLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkingMemory — TTL', () => {
  const CONV = 'conv-ttl';
  const AGENT = 'coordinator';

  describe('addTurn() — expires_at', () => {
    it('populates expires_at when ttlDays is set', async () => {
      let capturedParams: unknown[] | undefined;

      const pool = buildSimplePool((sql, params) => {
        if (sql.includes('INSERT INTO working_memory')) {
          capturedParams = params;
        }
        return { rows: [] };
      });

      const memory = WorkingMemory.createWithPostgres(pool, silentLogger(), undefined, 30);
      const before = Date.now();
      await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Hello' });
      const after = Date.now();

      expect(capturedParams).toBeDefined();
      const expiresAt = capturedParams![4] as Date;
      expect(expiresAt).toBeInstanceOf(Date);
      // Should be approximately 30 days from now
      const expectedMs = 30 * 24 * 60 * 60 * 1000;
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + expectedMs - 1000);
      expect(expiresAt.getTime()).toBeLessThanOrEqual(after + expectedMs + 1000);
    });

    it('sets expires_at to NULL when ttlDays is omitted', async () => {
      let capturedParams: unknown[] | undefined;

      const pool = buildSimplePool((sql, params) => {
        if (sql.includes('INSERT INTO working_memory')) {
          capturedParams = params;
        }
        return { rows: [] };
      });

      // No ttlDays — fourth positional param omitted
      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Hello' });

      expect(capturedParams).toBeDefined();
      expect(capturedParams![4]).toBeNull();
    });

    it('INSERT includes expires_at column', async () => {
      let capturedSql: string | undefined;

      const pool = buildSimplePool((sql) => {
        if (sql.includes('INSERT INTO working_memory')) {
          capturedSql = sql;
        }
        return { rows: [] };
      });

      const memory = WorkingMemory.createWithPostgres(pool, silentLogger(), undefined, 7);
      await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Hello' });

      expect(capturedSql).toContain('expires_at');
      expect(capturedSql).toContain('injected_into_task_id');
    });

    it('ignores a non-UUID host-task column when reading history (#2018)', async () => {
      const pool = buildSimplePool((sql) => {
        if (sql.includes('injected_into_task_id')) {
          return {
            rows: [
              { role: 'user', content: 'hello', injected_into_task_id: 'not-a-uuid' },
              { role: 'user', content: 'follow', injected_into_task_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            ],
          };
        }
        return { rows: [] };
      });
      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      await expect(memory.getHistory(CONV, AGENT, { raw: true })).resolves.toEqual([
        { role: 'user', content: 'hello' },
        { role: 'user', content: 'follow', injected: true },
      ]);
    });

    it('writes the host task id and leaves a normal turn null (#2018)', async () => {
      const captured: unknown[][] = [];
      const pool = buildSimplePool((sql, params) => {
        if (sql.includes('INSERT INTO working_memory')) captured.push(params ?? []);
        return { rows: [] };
      });
      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      const host = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      await memory.addTurn(CONV, AGENT, { role: 'user', content: 'hello' });
      await memory.addTurn(CONV, AGENT, { role: 'user', content: 'use email' }, {
        injectedIntoTaskId: host,
      });
      expect(captured[0]?.[8]).toBeNull();
      expect(captured[1]?.[8]).toBe(host);
    });
  });

  describe('purgeExpired()', () => {
    it('issues DELETE WHERE expires_at IS NOT NULL AND expires_at < now() AND archived = false', async () => {
      let capturedSql: string | undefined;

      const pool = buildSimplePool((sql) => {
        if (sql.includes('DELETE FROM working_memory')) {
          capturedSql = sql;
        }
        return { rows: [], rowCount: 0 };
      });

      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      await memory.purgeExpired();

      expect(capturedSql).toBeDefined();
      const normalized = capturedSql!.replace(/\s+/g, ' ').trim();
      expect(normalized).toContain('DELETE FROM working_memory');
      expect(normalized).toContain('expires_at IS NOT NULL');
      expect(normalized).toContain('expires_at < now()');
      // Archived rows must not be purged — they are retained for audit
      expect(normalized).toContain('archived = false');
    });

    it('returns the number of rows deleted', async () => {
      const pool = buildSimplePool((sql) => {
        if (sql.includes('DELETE FROM working_memory')) {
          return { rows: [], rowCount: 5 };
        }
        return { rows: [] };
      });

      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      const deleted = await memory.purgeExpired();

      expect(deleted).toBe(5);
    });

    it('returns 0 when rowCount is undefined', async () => {
      const pool = buildSimplePool(() => ({ rows: [], rowCount: undefined }));

      const memory = WorkingMemory.createWithPostgres(pool, silentLogger());
      const deleted = await memory.purgeExpired();

      expect(deleted).toBe(0);
    });
  });

  describe('InMemoryBackend', () => {
    it('purgeExpired() returns 0 — no-op in in-memory backend', async () => {
      const memory = WorkingMemory.createInMemory();
      const deleted = await memory.purgeExpired();
      expect(deleted).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Helpers for the summarization-path expires_at tests
// ---------------------------------------------------------------------------

function makeSummarizationPool() {
  const client = {
    query: vi.fn().mockImplementation(() => Promise.resolve({ rows: [], rowCount: 1 })),
    release: vi.fn(),
  };
  const pool = {
    query: vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('SELECT COUNT(*) AS n')) {
        // Over the token trigger, so the pass reads the rows
        return Promise.resolve({ rows: [{ n: '2', chars: '1000000' }] });
      }
      if (sql.includes('AND id != ALL')) {
        // Oldest kept turn — 1ms after the archived turn
        return Promise.resolve({ rows: [{ created_at: new Date(1_000_000) }] });
      }
      if (sql.includes('SELECT id, role, content')) {
        // Every active row: the old turn is archived, the newest is kept
        return Promise.resolve({
          rows: [
            { id: 'aaaaaaaa-0000-0000-0000-000000000001', role: 'user', content: 'old turn', created_at: new Date(0), actions: null },
            { id: 'aaaaaaaa-0000-0000-0000-000000000002', role: 'user', content: 'new turn', created_at: new Date(1_000_000), actions: null },
          ],
        });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }),
    connect: vi.fn().mockResolvedValue(client),
  } as unknown as DbPool;
  return { pool, client };
}

describe('addTurn() — summarization path respects expires_at', () => {
  const CONV = 'conv-summarization';
  const AGENT = 'coordinator';

  it('summary INSERT includes expires_at when ttlDays is set', async () => {
    const { pool, client } = makeSummarizationPool();
    let capturedSummarySql: string | undefined;
    let capturedSummaryParams: unknown[] | undefined;

    // Capture the summary INSERT from the transaction client
    (client.query as ReturnType<typeof vi.fn>).mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO working_memory')) {
        capturedSummarySql = sql;
        capturedSummaryParams = params;
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });

    const mockProvider = {
      chat: vi.fn().mockResolvedValue({ type: 'text', content: 'Conversation summary.' }),
    };
    const summarization = {
      triggerTokens: 2,
      keepTokens: 1,
      maxActiveRows: 200,
      provider: mockProvider,
      model: 'test-model',
    } as unknown as SummarizationConfig;

    const memory = WorkingMemory.createWithPostgres(pool, silentLogger(), summarization, 30);
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'new turn' });

    expect(capturedSummarySql).toBeDefined();
    expect(capturedSummarySql).toContain('expires_at');
    const expiresAt = capturedSummaryParams![4] as Date;
    expect(expiresAt).toBeInstanceOf(Date);
    const expectedMs = 30 * 24 * 60 * 60 * 1000;
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() - 2000 + expectedMs);
  });

  it('summary INSERT sets expires_at to NULL when ttlDays is not set', async () => {
    const { pool, client } = makeSummarizationPool();
    let capturedSummaryParams: unknown[] | undefined;

    (client.query as ReturnType<typeof vi.fn>).mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO working_memory')) {
        capturedSummaryParams = params;
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });

    const mockProvider = {
      chat: vi.fn().mockResolvedValue({ type: 'text', content: 'Conversation summary.' }),
    };
    const summarization = {
      triggerTokens: 2,
      keepTokens: 1,
      maxActiveRows: 200,
      provider: mockProvider,
      model: 'test-model',
    } as unknown as SummarizationConfig;

    const memory = WorkingMemory.createWithPostgres(pool, silentLogger(), summarization); // no ttlDays
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'new turn' });

    expect(capturedSummaryParams).toBeDefined();
    expect(capturedSummaryParams![4]).toBeNull();
  });
});
