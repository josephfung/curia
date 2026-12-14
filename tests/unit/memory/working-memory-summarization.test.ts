/**
 * Unit tests for WorkingMemory context summarization.
 *
 * We test the PostgresBackend indirectly via the WorkingMemory.createWithPostgres()
 * factory, using a carefully controlled mock pool. This avoids a real DB while still
 * exercising the summarization logic paths.
 *
 * Acceptance criteria from issue #232:
 *   - Threshold triggers summarization
 *   - LLM condenses the oldest turns into a summary preserving decisions/entities/commitments
 *   - Summarized originals are marked archived = true
 *   - Condensed summary inserted as synthetic system turn at head of kept window
 *   - get() loads the summary instead of archived originals
 *   - Failed LLM call: skips summarization without aborting the agent turn
 */
import { describe, it, expect, vi, type MockedFunction } from 'vitest';
import {
  WorkingMemory,
  selectRowsToArchive,
  staleSummarizationKeys,
  type SummarizationConfig,
} from '../../../src/memory/working-memory.js';
import { LLM_FAILURE_TURN_CONTENT, LLM_FAILURE_USER_MESSAGE } from '../../../src/memory/llm-failure-turn.js';
import type { LLMProvider } from '../../../src/agents/llm/provider.js';
import type { DbPool } from '../../../src/db/connection.js';
import { NO_REASONING } from '../../../src/agents/llm/sampling-options.js';

// ---------------------------------------------------------------------------
// Minimal mock pool builder
// ---------------------------------------------------------------------------

type QueryResult<T> = { rows: T[] };

/**
 * Builds a mock pg.Pool that routes `pool.query()` calls to the supplied handler,
 * and provides a mock client for transaction use via `pool.connect()`.
 */
/** The summarizer's size pre-check, reported over both triggers unless a test answers it. */
const OVER_TRIGGER_SIZE = { rows: [{ n: '1000', chars: '1000000' }] };

function buildMockPool(
  handler: (sql: string, params?: unknown[]) => QueryResult<unknown>,
): DbPool {
  const queryHandler = (sql: string, params?: unknown[]): QueryResult<unknown> => {
    const result = handler(sql, params);
    if (sql.replace(/\s+/g, ' ').trim().startsWith('SELECT COUNT(*) AS n') && result.rows.length === 0) {
      return OVER_TRIGGER_SIZE;
    }
    return result;
  };
  // Mock client used inside transactions (BEGIN/COMMIT/ROLLBACK + DML)
  const mockClient = {
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) =>
      Promise.resolve(queryHandler(sql, params)),
    ),
    release: vi.fn(),
  };

  const pool = {
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) =>
      Promise.resolve(queryHandler(sql, params)),
    ),
    connect: vi.fn().mockResolvedValue(mockClient),
  } as unknown as DbPool;

  return pool;
}

// ---------------------------------------------------------------------------
// Helper: mock LLMProvider
// ---------------------------------------------------------------------------

function buildMockProvider(summaryText = 'SUMMARY: key decisions made.'): LLMProvider {
  return {
    id: 'mock',
    chat: vi.fn().mockResolvedValue({
      type: 'text' as const,
      content: summaryText,
      usage: { inputTokens: 10, outputTokens: 5 },
    }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkingMemory — context summarization', () => {
  const CONV = 'conv-summarize';
  const AGENT = 'coordinator';

  const makeId = (i: number) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;

  /** Limits small enough that any two rows cross the token trigger and only the newest is kept. */
  const SMALL = { triggerTokens: 2, keepTokens: 1, maxActiveRows: 200 };

  /** The active-row read returns every row, so append the newest row a pass keeps. */
  const withKept = <T extends object>(rows: T[]): Array<T | Record<string, unknown>> => [
    ...rows,
    { id: makeId(999), role: 'user', content: 'Trigger turn', created_at: new Date('2026-01-01T13:00:00Z'), actions: null },
  ];

  /**
   * Build a pool that simulates:
   *  - INSERT of a new turn (no-op returns)
   *  - SELECT of every active row (the archive candidates plus one kept row)
   *  - SELECT oldest kept turn created_at
   *  - Transaction: UPDATE archived=true, INSERT summary
   */
  function buildPool(toArchiveCount: number): { pool: DbPool; mockProvider: LLMProvider } {
    const now = new Date('2026-01-01T12:00:00Z');
    const archivedRows = Array.from({ length: toArchiveCount }, (_, i) => ({
      id: makeId(i),
      role: 'user',
      content: `Turn ${i}`,
      created_at: new Date(now.getTime() + i * 1000),
    }));
    const oldestKeptAt = new Date(now.getTime() + toArchiveCount * 1000);

    const mockProvider = buildMockProvider();

    const queryHandler = (sql: string, _params?: unknown[]): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('INSERT INTO working_memory')) {
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT id, role, content, created_at')) {
        return { rows: withKept(archivedRows) };
      }
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: oldestKeptAt }] };
      }
      // Transaction queries (BEGIN, COMMIT, UPDATE, INSERT summary)
      return { rows: [] };
    };

    return { pool: buildMockPool(queryHandler), mockProvider };
  }

  it('does not call LLM when active rows are under both triggers', async () => {
    const mockProvider = buildMockProvider();
    let insertCount = 0;
    let rowsQueried = false;

    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) {
        insertCount++;
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT COUNT(*) AS n')) {
        // 150 short rows: under 40k tokens and under 200 rows.
        return { rows: [{ n: '150', chars: '3000' }] };
      }
      if (normalized.startsWith('SELECT id, role, content, created_at')) {
        rowsQueried = true;
        return { rows: [] };
      }
      return { rows: [] };
    };

    const pool = buildMockPool(queryHandler);
    const config: SummarizationConfig = {
      triggerTokens: 40_000, keepTokens: 20_000, maxActiveRows: 200, provider: mockProvider, model: 'claude-3-5-haiku-20241022',
    };
    const memory = WorkingMemory.createWithPostgres(pool, { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never, config);

    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Hello' });

    expect(insertCount).toBe(1);
    // The size pre-check answers it; row content is never read.
    expect(rowsQueried).toBe(false);
    expect(mockProvider.chat).not.toHaveBeenCalled();
  });

  it('calls LLM when active rows exceed triggerTokens', async () => {
    const { pool, mockProvider } = buildPool(11); // 12 active, keep the newest, archive 11
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = { ...SMALL, provider: mockProvider, model: 'claude-3-5-haiku-20241022' };

    const memory = WorkingMemory.createWithPostgres(pool, logger, config);
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Trigger turn' });

    expect(mockProvider.chat).toHaveBeenCalledOnce();
    // Verify the prompt includes the transcript of archived turns
    const callArg = (mockProvider.chat as MockedFunction<LLMProvider['chat']>).mock.calls[0]![0];
    const promptContent = callArg.messages[0]!.content as string;
    expect(promptContent).toContain('Turn 0');
    expect(promptContent).toContain('Condense');
    // Summarization is infrastructure: it never inherits reasoning (ADR-048 §3).
    expect(callArg.options).toEqual({ reasoning: NO_REASONING });
  });

  it('rewrites LLM failure markers in the summarization transcript (#1767)', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const archivedRows = [
      { id: makeId(0), role: 'user', content: 'failed question', created_at: now },
      {
        id: makeId(1),
        role: 'assistant',
        content: LLM_FAILURE_TURN_CONTENT,
        created_at: new Date(now.getTime() + 1000),
      },
    ];
    const mockProvider = buildMockProvider();
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) return { rows: [] };
      if (normalized.startsWith('SELECT id, role, content, created_at')) return { rows: withKept(archivedRows) };
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: new Date(now.getTime() + 2000) }] };
      }
      return { rows: [] };
    };
    const pool = buildMockPool(queryHandler);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = {
      ...SMALL,
      provider: mockProvider,
      model: 'claude-3-5-haiku-20241022',
    };
    const memory = WorkingMemory.createWithPostgres(pool, logger, config);
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Trigger turn' });

    expect(mockProvider.chat).toHaveBeenCalledOnce();
    const callArg = (mockProvider.chat as MockedFunction<LLMProvider['chat']>).mock.calls[0]![0];
    const promptContent = callArg.messages[0]!.content as string;
    expect(promptContent).toContain('failed question');
    expect(promptContent).toContain(LLM_FAILURE_USER_MESSAGE);
    expect(promptContent).not.toContain('_curia_protocol');
  });

  it('carries archived action records onto the summary row (#2914)', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const archivedRows = [
      { id: makeId(0), role: 'system', content: '[Conversation summary]\nolder', created_at: now, actions: ['created task t0 "Old"'] },
      { id: makeId(1), role: 'user', content: 'share later', created_at: new Date(now.getTime() + 1000), actions: null },
      {
        id: makeId(2),
        role: 'assistant',
        content: 'I will check back.',
        created_at: new Date(now.getTime() + 2000),
        actions: ['created task t1 "Follow up", wake 16:00', 'and 2 more action(s) not listed'],
      },
    ];
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT id, role, content, created_at')) return { rows: withKept(archivedRows) };
      if (normalized.startsWith('SELECT created_at')) return { rows: [{ created_at: new Date(now.getTime() + 3000) }] };
      return { rows: [] };
    };
    const pool = buildMockPool(queryHandler);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = { ...SMALL, provider: buildMockProvider(), model: 'm' };
    const memory = WorkingMemory.createWithPostgres(pool, logger, config);
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Trigger turn' });

    const client = await (pool as unknown as { connect(): Promise<{ query: MockedFunction<() => unknown> }> }).connect();
    const insert = client.query.mock.calls.find(
      (c) => ((c as unknown[])[0] as string).startsWith('INSERT INTO working_memory'),
    ) as unknown as [string, unknown[]];
    // $6: the carried lines, oldest first, without the stale overflow line.
    expect(insert[1][5]).toEqual(['created task t0 "Old"', 'created task t1 "Follow up", wake 16:00']);
  });

  it('archives old turns and inserts synthetic summary in a transaction', async () => {
    const toArchiveCount = 11;
    const { pool, mockProvider } = buildPool(toArchiveCount);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = { ...SMALL, provider: mockProvider, model: 'claude-3-5-haiku-20241022' };

    const memory = WorkingMemory.createWithPostgres(pool, logger, config);
    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'Trigger turn' });

    // Retrieve the mock client used for the transaction
    const client = await (pool as unknown as { connect(): Promise<{ query: MockedFunction<() => unknown>; release: () => void }> }).connect();

    // BEGIN and COMMIT must have been called
    const clientCalls = (client.query as MockedFunction<() => unknown>).mock.calls.map((c) => ((c as unknown[])[0] as string).trim());
    expect(clientCalls).toContain('BEGIN');
    expect(clientCalls).toContain('COMMIT');

    // UPDATE archived = true must reference the archived IDs
    const updateCall = clientCalls.find((sql) => sql.startsWith('UPDATE working_memory'));
    expect(updateCall).toBeDefined();

    // INSERT of synthetic summary must be present
    const insertCall = clientCalls.find((sql) => sql.startsWith('INSERT INTO working_memory'));
    expect(insertCall).toBeDefined();

    // Verify the summary content is the LLM's response
    const insertParams = (client.query as MockedFunction<() => unknown>).mock.calls.find(
      (c) => ((c as unknown[])[0] as string).startsWith('INSERT INTO working_memory'),
    );
    // Third parameter ($3) is the summary content
    expect(((insertParams as unknown as unknown[])[1] as string[])[2]).toContain('[Conversation summary]');
    expect(((insertParams as unknown as unknown[])[1] as string[])[2]).toContain('SUMMARY: key decisions made.');
  });

  it('get() excludes archived rows (queries with archived = false)', async () => {
    const activeRows = [
      { role: 'system', content: '[Conversation summary]\nSome prior context.' },
      { role: 'user', content: 'Recent message' },
    ];
    let getQuery = '';
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT role, content')) {
        getQuery = normalized;
        return { rows: activeRows };
      }
      return { rows: [] };
    };

    const pool = buildMockPool(queryHandler);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const memory = WorkingMemory.createWithPostgres(pool, logger);

    const history = await memory.getHistory(CONV, AGENT);

    // The default read covers every active row the row-count trigger allows (#2877).
    const getCall = (pool.query as unknown as MockedFunction<() => unknown>).mock.calls
      .find((c) => ((c as unknown[])[0] as string).includes('SELECT role, content')) as unknown as [string, unknown[]];
    expect(getCall[1][2]).toBe(200);

    // get() must filter by archived = false
    expect(getQuery).toContain('archived = false');
    expect(history).toHaveLength(2);
    expect(history[0]?.role).toBe('system');
    expect(history[0]?.content).toContain('[Conversation summary]');
    expect(history[1]?.content).toBe('Recent message');
  });

  it('skips summarization without throwing when LLM returns an error response', async () => {
    const errorProvider: LLMProvider = {
      id: 'mock',
      chat: vi.fn().mockResolvedValue({
        type: 'error' as const,
        error: { type: 'PROVIDER_ERROR', source: 'mock', message: 'oops', retryable: false, timestamp: new Date() },
      }),
    };

    let insertCount = 0;
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) {
        insertCount++;
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT id, role')) {
        return { rows: withKept([{ id: makeId(0), role: 'user', content: 'Old', created_at: new Date() }]) };
      }
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: new Date() }] };
      }
      return { rows: [] };
    };

    const pool = buildMockPool(queryHandler);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = { ...SMALL, provider: errorProvider, model: 'claude-3-5-haiku-20241022' };

    const memory = WorkingMemory.createWithPostgres(pool, logger, config);

    // Should NOT throw — failed summarization is non-fatal
    await expect(memory.addTurn(CONV, AGENT, { role: 'user', content: 'Message' })).resolves.toBeUndefined();
    expect(insertCount).toBe(1); // The turn was still written
    expect((logger as unknown as { error: MockedFunction<() => void> }).error).toHaveBeenCalledOnce();
  });

  it('skips summarization without throwing when LLM call throws', async () => {
    const throwingProvider: LLMProvider = {
      id: 'mock',
      chat: vi.fn().mockRejectedValue(new Error('Network timeout')),
    };

    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) return { rows: [] };
      if (normalized.startsWith('SELECT id, role')) {
        return { rows: withKept([{ id: makeId(0), role: 'user', content: 'Old', created_at: new Date() }]) };
      }
      if (normalized.startsWith('SELECT created_at')) return { rows: [{ created_at: new Date() }] };
      return { rows: [] };
    };

    const pool = buildMockPool(queryHandler);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const config: SummarizationConfig = { ...SMALL, provider: throwingProvider, model: 'claude-3-5-haiku-20241022' };

    const memory = WorkingMemory.createWithPostgres(pool, logger, config);
    await expect(memory.addTurn(CONV, AGENT, { role: 'user', content: 'Message' })).resolves.toBeUndefined();
    expect((logger as unknown as { error: MockedFunction<() => void> }).error).toHaveBeenCalledOnce();
  });

  it('runs two background passes for one conversation one at a time (#2266)', async () => {
    const release: Record<string, () => void> = {};
    const gates: Record<string, Promise<void>> = {};
    const started: string[] = [];
    let inFlightA = 0;
    let maxInFlightA = 0;

    const openGate = (which: string): Promise<void> => {
      if (!gates[which]) {
        gates[which] = new Promise<void>(resolve => {
          release[which] = resolve;
        });
      }
      return gates[which];
    };

    const provider: LLMProvider = {
      id: 'mock',
      chat: async (params) => {
        const raw = params.messages[0]?.content;
        const prompt = typeof raw === 'string' ? raw : '';
        const which = prompt.includes('archived-conv-a')
          ? 'a'
          : prompt.includes('archived-conv-b')
            ? 'b'
            : 'other';
        started.push(which);
        if (which === 'a') {
          inFlightA += 1;
          maxInFlightA = Math.max(maxInFlightA, inFlightA);
          await openGate('a');
          inFlightA -= 1;
        }
        return {
          type: 'text' as const,
          content: 'summary',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
          provenance: { requestedModel: 'fake', actualModel: 'fake', providerRequestId: 'req_sum' },
        };
      },
    };

    const queryHandler = (sql: string, params?: unknown[]): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const conversationId = typeof params?.[0] === 'string' ? params[0] : '';
      if (normalized.startsWith('INSERT INTO working_memory')) return { rows: [] };
      if (normalized.startsWith('SELECT id, role, content, created_at')) {
        return {
          rows: withKept([{
            id: makeId(conversationId === 'conv-b' ? 2 : 1),
            role: 'user',
            content: `archived-${conversationId}`,
            created_at: new Date('2026-01-01T12:00:00Z'),
          }]),
        };
      }
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: new Date('2026-01-01T12:00:10Z') }] };
      }
      return { rows: [] };
    };

    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const memory = WorkingMemory.createWithPostgres(
      buildMockPool(queryHandler),
      logger,
      { ...SMALL, provider, model: 'claude-3-5-haiku-20241022' },
    );
    const voice = { summarize: 'background' as const };

    await memory.addTurn('conv-a', AGENT, { role: 'user', content: 'first' }, voice);
    await vi.waitFor(() => expect(started).toEqual(['a']));

    await memory.addTurn('conv-a', AGENT, { role: 'user', content: 'second' }, voice);
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    expect(started).toEqual(['a']);
    expect(maxInFlightA).toBe(1);

    // A different conversation is not held behind conv-a's pass.
    await memory.addTurn('conv-b', AGENT, { role: 'user', content: 'other' }, voice);
    await vi.waitFor(() => expect(started).toContain('b'));
    expect(started.filter(id => id === 'a')).toHaveLength(1);

    release['a']!();
    await vi.waitFor(() => expect(started.filter(id => id === 'a')).toHaveLength(2));
    expect(maxInFlightA).toBe(1);
  });

  it('logs a failed background pass at error and still returns the turn (#2266, #2812)', async () => {
    const provider: LLMProvider = {
      id: 'mock',
      chat: vi.fn().mockRejectedValue(new Error('summarizer down')),
    };
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) return { rows: [] };
      if (normalized.startsWith('SELECT id, role')) {
        return { rows: withKept([{ id: makeId(0), role: 'user', content: 'Old', created_at: new Date() }]) };
      }
      return { rows: [] };
    };
    const warn = vi.fn();
    const error = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error } as never;
    const memory = WorkingMemory.createWithPostgres(
      buildMockPool(queryHandler),
      logger,
      { ...SMALL, provider, model: 'claude-3-5-haiku-20241022' },
    );

    await expect(
      memory.addTurn(CONV, AGENT, { role: 'user', content: 'Message' }, { summarize: 'background' }),
    ).resolves.toBeUndefined();

    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV }),
      expect.stringContaining('background summarization failed'),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  function overThresholdPool(): DbPool {
    const queryHandler = (sql: string): QueryResult<unknown> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO working_memory')) return { rows: [] };
      if (normalized.startsWith('SELECT id, role')) {
        return { rows: withKept([{ id: makeId(0), role: 'user', content: 'Old', created_at: new Date() }]) };
      }
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: new Date('2026-01-01T12:00:10Z') }] };
      }
      return { rows: [] };
    };
    return buildMockPool(queryHandler);
  }

  const summaryResponse = {
    type: 'text' as const,
    content: 'summary',
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    },
    provenance: { requestedModel: 'fake', actualModel: 'fake', providerRequestId: 'req_sum' },
  };

  it('keeps a voice-channel write inline unless summarize is background', async () => {
    let releaseChat: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseChat = resolve; });
    let chats = 0;
    const provider: LLMProvider = {
      id: 'mock',
      chat: async () => {
        chats += 1;
        await gate;
        return summaryResponse;
      },
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const memory = WorkingMemory.createWithPostgres(overThresholdPool(), logger, {
      ...SMALL,
      provider,
      model: 'claude-3-5-haiku-20241022',
    });

    let settled = false;
    const pending = memory.addTurn(
      CONV,
      AGENT,
      { role: 'user', content: 'hi' },
      { channelId: 'voice' },
    ).then(() => { settled = true; });
    await vi.waitFor(() => expect(chats).toBe(1));
    expect(settled).toBe(false);
    releaseChat();
    await pending;
    expect(settled).toBe(true);
  });

  it('drainSummarization waits for an in-flight background pass', async () => {
    let releaseChat: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseChat = resolve; });
    const provider: LLMProvider = {
      id: 'mock',
      chat: async () => {
        await gate;
        return summaryResponse;
      },
    };
    const info = vi.fn();
    const logger = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() } as never;
    const memory = WorkingMemory.createWithPostgres(overThresholdPool(), logger, {
      ...SMALL,
      provider,
      model: 'claude-3-5-haiku-20241022',
    });

    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'hi' }, { summarize: 'background' });
    const draining = memory.drainSummarization(2_000);
    let drainSettled = false;
    void draining.then(() => { drainSettled = true; });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(drainSettled).toBe(false);

    releaseChat();
    await draining;
    expect(info.mock.calls.some(call => call[1] === 'working_memory: summarization complete')).toBe(true);
  });

  it('drainSummarization warns when a pass outlasts the timeout', async () => {
    let releaseChat: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseChat = resolve; });
    let started = false;
    const provider: LLMProvider = {
      id: 'mock',
      chat: async () => {
        started = true;
        await gate;
        return summaryResponse;
      },
    };
    const warn = vi.fn();
    const info = vi.fn();
    const logger = { debug: vi.fn(), info, warn, error: vi.fn() } as never;
    const memory = WorkingMemory.createWithPostgres(overThresholdPool(), logger, {
      ...SMALL,
      provider,
      model: 'claude-3-5-haiku-20241022',
    });

    await memory.addTurn(CONV, AGENT, { role: 'user', content: 'hi' }, { summarize: 'background' });
    await vi.waitFor(() => expect(started).toBe(true));
    await memory.drainSummarization(20);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ pending: 1 }),
      expect.stringContaining('summarization drain timed out'),
    );

    releaseChat();
    await vi.waitFor(() => expect(info).toHaveBeenCalled());
  });
});

describe('selectRowsToArchive (#2877)', () => {
  const limits = { triggerTokens: 1_000, keepTokens: 500, maxActiveRows: 20 };
  // estimateTokens is ceil(chars / 3.5): 350 chars ≈ 100 tokens.
  const row = (chars: number, actions: string[] | null = null) => ({ content: 'x'.repeat(chars), actions });

  it('archives nothing when many short rows stay under both triggers', () => {
    const rows = Array.from({ length: 20 }, () => row(35)); // 20 rows, ~200 tokens
    expect(selectRowsToArchive(rows, limits)).toEqual([]);
  });

  it('archives the oldest rows and keeps about keepTokens of the newest when tokens cross the trigger', () => {
    const rows = Array.from({ length: 6 }, () => row(700)); // ~200 tokens each, ~1,200 total
    const archived = selectRowsToArchive(rows, limits);
    // Two newest rows (~400 tokens) fit in 500; a third would not.
    expect(archived).toEqual(rows.slice(0, 4));
  });

  it('counts action lines toward the trigger', () => {
    const rows = [row(35, ['a'.repeat(3_500)]), row(35)];
    expect(selectRowsToArchive(rows, limits)).toEqual([rows[0]]);
  });

  it('fires on maxActiveRows and keeps at most half of it', () => {
    const rows = Array.from({ length: 21 }, () => row(4)); // tiny rows, far under triggerTokens
    const archived = selectRowsToArchive(rows, limits);
    expect(archived).toEqual(rows.slice(0, 11));
  });

  it('always keeps the newest row, even when it alone is over keepTokens', () => {
    const rows = [row(35), row(7_000)]; // newest ~2,000 tokens
    expect(selectRowsToArchive(rows, limits)).toEqual([rows[0]]);
  });
});

describe('staleSummarizationKeys (#2877)', () => {
  it('names the removed row-count keys a config still sets', () => {
    expect(staleSummarizationKeys({ threshold: 20, keepWindow: 10, triggerTokens: 1 })).toEqual(['threshold', 'keepWindow']);
    expect(staleSummarizationKeys({ triggerTokens: 1 })).toEqual([]);
    expect(staleSummarizationKeys(undefined)).toEqual([]);
  });
});
