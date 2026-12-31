import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { Pool, PoolClient, QueryResult } from 'pg';
import type { EventBus } from '../../../src/bus/bus.js';
import { DreamEngine } from '../../../src/memory/dream-engine.js';
import { createSilentLogger } from '../../../src/logger.js';
import type { AutonomyScoringPass } from '../../../src/autonomy/scoring-pass.js';

function makeBus(): EventBus {
  return { publish: vi.fn(), subscribe: vi.fn() } as unknown as EventBus;
}

const defaultConfig = {
  intervalMs: 86400000,
  archiveThreshold: 0.05,
  halfLifeDays: {
    permanent: null as null,
    slow_decay: 180,
    fast_decay: 21,
  },
  edgeCountPercentile: 0.95,
  edgeCountFloor: 5,
  warnHoldBackDays: 7,
};

// Default 9-response set for tests that only care about specific queries and don't
// need custom row counts. Provides a valid threshold row and zero-count results.
const defaultResponses = () => [
  { rowCount: 0 },                        // 1a slow nodes
  { rowCount: 0 },                        // 1b fast nodes
  { rowCount: 0 },                        // 1c slow edges
  { rowCount: 0 },                        // 1d fast edges
  { rows: [{ threshold: 10 }] },         // percentile threshold
  { rowCount: 0, rows: [] },             // warn pass
  { rowCount: 0 },                        // expire warnings
  { rowCount: 0 },                        // archive nodes
  { rowCount: 0 },                        // archive edges
];

describe('DreamEngine.runDecayPass', () => {
  it('runs all three passes and returns counts', async () => {
    // Query order: BEGIN, slow nodes, fast nodes, slow edges, fast edges,
    //   percentile threshold, warn pass, expire warnings, archive nodes, archive edges, COMMIT
    const { pool, queries } = makePoolWithResponses([
      { rowCount: 5 },                         // 1a slow nodes
      { rowCount: 3 },                         // 1b fast nodes
      { rowCount: 2 },                         // 1c slow edges
      { rowCount: 1 },                         // 1d fast edges
      { rows: [{ threshold: 10 }] },          // percentile threshold
      { rowCount: 1, rows: [                   // warn pass
        { id: 'n1', type: 'fact', label: 'L', confidence: 0.04,
          sensitivity: 'confidential', edge_count: '2', warn_reason: 'high_sensitivity', warned_at: new Date() },
      ] },
      { rowCount: 0 },                         // expire warnings
      { rowCount: 4 },                         // archive nodes
      { rowCount: 2 },                         // archive edges
    ]);
    const bus = makeBus();
    const engine = new DreamEngine(pool, bus, createSilentLogger(), warnConfig);
    const result = await engine.runDecayPass();

    expect(queries.length).toBe(12);  // BEGIN + SET LOCAL + 9 data queries + COMMIT
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.nodesDecayed).toBe(8);   // 5 + 3
    expect(result.edgesDecayed).toBe(3);   // 2 + 1
    expect(result.nodesWarned).toBe(1);
    expect(result.nodesExpired).toBe(0);
    expect(result.nodesArchived).toBe(4);
    expect(result.edgesArchived).toBe(2);
  });

  it('invokes onArchived after COMMIT when the pass archived nodes or edges', async () => {
    const { pool } = makePoolWithResponses([
      { rowCount: 0 },
      { rowCount: 0 },
      { rowCount: 0 },
      { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 },
      { rowCount: 2 },
      { rowCount: 0 },
    ]);
    const onArchived = vi.fn();
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    engine.setOnArchived(onArchived);

    await engine.runDecayPass();

    expect(onArchived).toHaveBeenCalledTimes(1);
    const client = await (pool.connect as ReturnType<typeof vi.fn>).mock.results[0]!.value;
    const allSqls = (client.query as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => (c as [string])[0],
    );
    expect(allSqls[allSqls.length - 1]).toBe('COMMIT');
  });

  it('does not invoke onArchived when the pass archived nothing', async () => {
    const { pool } = makePoolWithResponses(defaultResponses());
    const onArchived = vi.fn();
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    engine.setOnArchived(onArchived);

    await engine.runDecayPass();

    expect(onArchived).not.toHaveBeenCalled();
  });

  it('does not fail the decay pass when onArchived throws', async () => {
    const { pool } = makePoolWithResponses([
      { rowCount: 0 },
      { rowCount: 0 },
      { rowCount: 0 },
      { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 },
      { rowCount: 1 },
      { rowCount: 0 },
    ]);
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    engine.setOnArchived(() => {
      throw new Error('cache flush failed');
    });

    await expect(engine.runDecayPass()).resolves.toMatchObject({ nodesArchived: 1 });
  });

  it('does not run any SQL for permanent nodes (halfLifeDays.permanent is null)', async () => {
    const { pool, queries } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();
    // No data query should reference 'permanent' as a decay_class parameter
    const permanentQueries = queries.filter(q =>
      q.params.some(p => p === 'permanent'),
    );
    expect(permanentQueries).toHaveLength(0);
  });

  it('uses the configured half-life for slow_decay nodes', async () => {
    const { pool, queries } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();
    // Find the slow_decay node decay query — it should include 180 (the half-life)
    const slowDecayNodeQuery = queries.find(q =>
      q.params.includes('slow_decay') && q.sql.includes('kg_nodes'),
    );
    expect(slowDecayNodeQuery).toBeDefined();
    expect(slowDecayNodeQuery!.params).toContain(180);
  });

  it('uses the configured half-life for fast_decay nodes', async () => {
    const { pool, queries } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();
    const fastDecayNodeQuery = queries.find(q =>
      q.params.includes('fast_decay') && q.sql.includes('kg_nodes'),
    );
    expect(fastDecayNodeQuery).toBeDefined();
    expect(fastDecayNodeQuery!.params).toContain(21);
  });

  it('uses the configured archiveThreshold in the archive pass', async () => {
    const { pool, queries } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();
    // Pass 2b archives regular nodes — it uses archiveThreshold as its sole param.
    // Find it by looking for a kg_nodes archive query whose params include the threshold value.
    const archiveNodeQuery = queries.find(q =>
      q.sql.trimStart().startsWith('UPDATE kg_nodes') &&
      q.sql.includes('archived_at = now()') &&
      q.params.includes(0.05),
    );
    expect(archiveNodeQuery).toBeDefined();
    expect(archiveNodeQuery!.params).toContain(0.05);
  });

  it('archives edges whose endpoints were archived in the same pass', async () => {
    const { pool, queries } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();
    const archiveEdgeQuery = queries.find(q =>
      q.sql.includes('kg_edges') && q.sql.includes('archived_at = now()'),
    );
    expect(archiveEdgeQuery).toBeDefined();
    // The edge archive query must reference archived node endpoints
    expect(archiveEdgeQuery!.sql).toMatch(/source_node_id|target_node_id/);
  });

  it('wraps the pass in a transaction and releases the client on success', async () => {
    const { pool } = makePoolWithResponses(defaultResponses());
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), defaultConfig);
    await engine.runDecayPass();

    // pool.connect() should have been called once to get the client
    expect(pool.connect).toHaveBeenCalledTimes(1);
    const client = await (pool.connect as ReturnType<typeof vi.fn>).mock.results[0]!.value;
    // client.release() should be called in the finally block
    expect(client.release).toHaveBeenCalledTimes(1);
    // The first query should be BEGIN and last data-less query should be COMMIT
    const allSqls = (client.query as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => (c as [string])[0],
    );
    expect(allSqls[0]).toBe('BEGIN');
    expect(allSqls[allSqls.length - 1]).toBe('COMMIT');
  });
});

// Richer mock: each response maps to a query call in order.
// { rowCount, rows } — rows defaults to [], rowCount defaults to 0.
function makePoolWithResponses(responses: Array<{ rowCount?: number; rows?: unknown[] }>): {
  pool: Pool;
  queries: Array<{ sql: string; params: unknown[] }>;
} {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let callIndex = 0;

  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) {
        return { rowCount: 0, rows: [] } as unknown as QueryResult;
      }
      const resp = responses[callIndex++] ?? { rowCount: 0, rows: [] };
      return { rowCount: resp.rowCount ?? 0, rows: resp.rows ?? [] } as unknown as QueryResult;
    }),
    release: vi.fn(),
  } as unknown as PoolClient;

  const pool = {
    connect: vi.fn(async () => client),
  } as unknown as Pool;

  return { pool, queries };
}

const warnConfig = {
  ...defaultConfig,
  edgeCountPercentile: 0.90,  // different from defaultConfig (0.95)
  edgeCountFloor: 3,           // different from defaultConfig (5)
  warnHoldBackDays: 14,        // different from defaultConfig (7)
};

describe('DreamEngine warn pass', () => {
  it('emits memory.decay_warning for each newly warned node', async () => {
    const warnedRows = [
      { id: 'node-1', type: 'person', label: 'Alice', confidence: 0.04,
        sensitivity: 'confidential', edge_count: '3', warn_reason: 'high_sensitivity', warned_at: new Date() },
      { id: 'node-2', type: 'fact', label: 'Budget 2025', confidence: 0.04,
        sensitivity: 'internal', edge_count: '12', warn_reason: 'high_connectivity', warned_at: new Date() },
    ];
    const { pool } = makePoolWithResponses([
      { rowCount: 5 },                             // 1a: slow nodes
      { rowCount: 3 },                             // 1b: fast nodes
      { rowCount: 2 },                             // 1c: slow edges
      { rowCount: 1 },                             // 1d: fast edges
      { rows: [{ threshold: 10 }] },              // percentile threshold
      { rowCount: 2, rows: warnedRows },           // warn pass RETURNING
      { rowCount: 0 },                             // expire stale warnings
      { rowCount: 0 },                             // archive regular nodes
      { rowCount: 0 },                             // archive edges
    ]);
    const bus = makeBus();
    const engine = new DreamEngine(pool, bus, createSilentLogger(), warnConfig);
    const result = await engine.runDecayPass();

    expect(result.nodesWarned).toBe(2);
    expect(bus.publish).toHaveBeenCalledTimes(2);
    const firstCall = (bus.publish as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(firstCall[0]).toBe('system');
    expect(firstCall[1].type).toBe('memory.decay_warning');
    expect(firstCall[1].payload.nodeId).toBe('node-1');
    expect(firstCall[1].payload.reason).toBe('high_sensitivity');
    const secondCall = (bus.publish as ReturnType<typeof vi.fn>).mock.calls[1]!;
    expect(secondCall[1].payload.nodeId).toBe('node-2');
    expect(secondCall[1].payload.reason).toBe('high_connectivity');
  });

  it('does not emit events when no nodes are warned', async () => {
    const { pool } = makePoolWithResponses([
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
    ]);
    const bus = makeBus();
    const engine = new DreamEngine(pool, bus, createSilentLogger(), warnConfig);
    const result = await engine.runDecayPass();

    expect(result.nodesWarned).toBe(0);
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('passes edgeCountPercentile and edgeCountFloor to the threshold query', async () => {
    const { pool, queries } = makePoolWithResponses([
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
    ]);
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), warnConfig);
    await engine.runDecayPass();

    const thresholdQuery = queries.find(q => q.sql.includes('percentile_disc'));
    expect(thresholdQuery).toBeDefined();
    expect(thresholdQuery!.params).toContain(0.90);
    expect(thresholdQuery!.params).toContain(3);
  });

  it('sets warned_at and warn_reason in the warn UPDATE query', async () => {
    const { pool, queries } = makePoolWithResponses([
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
    ]);
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), warnConfig);
    await engine.runDecayPass();

    const warnQuery = queries.find(q =>
      q.sql.includes('warned_at') && q.sql.includes('warn_reason') && q.sql.includes('RETURNING'),
    );
    expect(warnQuery).toBeDefined();
    expect(warnQuery!.sql).toMatch(/HAVING/);
  });

  it('returns nodesExpired count from expired-warning archive pass', async () => {
    const { pool } = makePoolWithResponses([
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 3 },   // expire stale warnings
      { rowCount: 1 },   // archive regular nodes
      { rowCount: 2 },   // archive edges
    ]);
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), warnConfig);
    const result = await engine.runDecayPass();

    expect(result.nodesExpired).toBe(3);
    expect(result.nodesArchived).toBe(1);
  });

  it('excludes warned nodes (within hold-back window) from the regular archive pass', async () => {
    const { pool, queries } = makePoolWithResponses([
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
      { rows: [{ threshold: 10 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 },
    ]);
    const engine = new DreamEngine(pool, makeBus(), createSilentLogger(), warnConfig);
    await engine.runDecayPass();

    // Filter to queries that UPDATE kg_nodes and set archived_at (excludes the edge
    // archive query, which updates kg_edges even though it subqueries kg_nodes).
    const regularArchiveQuery = queries.filter(q =>
      q.sql.trimStart().startsWith('UPDATE kg_nodes') && q.sql.includes('archived_at = now()'),
    );
    expect(regularArchiveQuery.length).toBeGreaterThanOrEqual(2);
    const pass2b = regularArchiveQuery[regularArchiveQuery.length - 1]!;
    expect(pass2b.sql).toMatch(/warned_at IS NULL/);
  });
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
const DECAY_KEY = 'maintenance.decay_completed_at';
const SCORING_KEY = 'maintenance.autonomy_scoring_started_at';

// A pool backed by an in-memory settings table that outlives any one engine, so a test can
// "restart" by building a second engine on it. `failing` holds SQL fragments that reject.
function makeSettingsPool(initial: Record<string, string> = {}) {
  const settings = new Map<string, string>(Object.entries(initial));
  const failing = new Set<string>();
  const stalling = new Set<string>();
  const storeThenStall = { value: false };
  const decayPassesAt: number[] = [];
  const purgesAt: number[] = [];

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    for (const fragment of stalling) {
      if (sql.includes(fragment)) await new Promise(() => {});
    }
    for (const fragment of failing) {
      if (sql.includes(fragment)) throw new Error(`query failed: ${fragment}`);
    }
    if (sql.includes('SELECT key, value, updated_by FROM settings')) {
      const rows = (params[0] as string[])
        .filter((key) => settings.has(key))
        .map((key) => ({ key, value: settings.get(key), updated_by: 'test' }));
      return { rowCount: rows.length, rows };
    }
    if (sql.includes('INSERT INTO settings (')) {
      settings.set(String(params[0]), JSON.parse(String(params[1])) as string);
      // The write lands, but the response never arrives: an uncertain outcome.
      if (storeThenStall.value) await new Promise(() => {});
    }
    if (sql.includes('percentile_disc')) decayPassesAt.push(Date.now());
    if (sql.includes('DELETE FROM llm_call_archive')) purgesAt.push(Date.now());
    return { rowCount: 0, rows: [] };
  });
  const pool = { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) } as unknown as Pool;
  return { pool, settings, failing, stalling, storeThenStall, decayPassesAt, purgesAt };
}

function startEngine(pool: Pool, scoringPass?: { intervalMs: number; run: () => Promise<unknown> }): DreamEngine {
  const engine = new DreamEngine(
    pool, makeBus(), createSilentLogger(), defaultConfig,
    scoringPass as unknown as AutonomyScoringPass | undefined,
    undefined, undefined, undefined, 90,
  );
  engine.start();
  return engine;
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('DreamEngine schedule across restarts (#3049)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['never recorded', undefined],
    ['overdue', DAY + HOUR],
  ])('runs a decay pass shortly after startup when the last one is %s', async (_name, age) => {
    const db = makeSettingsPool(age === undefined ? {} : { [DECAY_KEY]: ago(age) });
    const engine = startEngine(db.pool);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.decayPassesAt).toHaveLength(1);
    expect(db.settings.get(DECAY_KEY)).toBe(new Date(db.decayPassesAt[0]!).toISOString());

    // And the next one follows a full interval later.
    await vi.advanceTimersByTimeAsync(DAY - 10 * 60_000);
    expect(db.decayPassesAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(db.decayPassesAt).toHaveLength(2);
    engine.stop();
  });

  it('runs the next pass when the original interval is up, not a full interval after the restart', async () => {
    const db = makeSettingsPool({ [DECAY_KEY]: ago(20 * HOUR) });
    const engine = startEngine(db.pool);

    await vi.advanceTimersByTimeAsync(4 * HOUR - 1000);
    expect(db.decayPassesAt).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(db.decayPassesAt).toHaveLength(1);
    engine.stop();
  });

  it('waits at most one interval when the recorded time is in the future', async () => {
    const db = makeSettingsPool({ [DECAY_KEY]: ago(-30 * DAY) });
    const engine = startEngine(db.pool);

    await vi.advanceTimersByTimeAsync(DAY);
    expect(db.decayPassesAt).toHaveLength(1);
    engine.stop();
  });

  it('purges the LLM archive and scores once per interval while restarting every 3 hours', async () => {
    const db = makeSettingsPool();
    const run = vi.fn(async () => ({}));
    for (let restart = 0; restart < 24; restart++) {
      const engine = startEngine(db.pool, { intervalMs: DAY, run });
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      engine.stop();
    }
    // 72 hours: one pass just after the first boot, then one a day.
    expect(db.purgesAt).toHaveLength(3);
    expect(run).toHaveBeenCalledTimes(3);
    const gaps = db.purgesAt.slice(1).map((at, i) => at - db.purgesAt[i]!);
    for (const gap of gaps) expect(gap).toBeLessThanOrEqual(DAY + HOUR);
  });

  it.each([
    ['the transaction', 'UPDATE kg_nodes'],
    ['the LLM archive purge', 'DELETE FROM llm_call_archive'],
  ])('does not record a pass when %s fails, and retries within the hour', async (_name, fragment) => {
    const db = makeSettingsPool();
    db.failing.add(fragment);
    const engine = startEngine(db.pool);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.pool.connect).toHaveBeenCalled();
    expect(db.settings.has(DECAY_KEY)).toBe(false);

    db.failing.clear();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(db.purgesAt).toHaveLength(1);
    expect(db.settings.has(DECAY_KEY)).toBe(true);
    engine.stop();
  });

  it('keeps its normal cadence when a pass succeeds but its completion cannot be recorded', async () => {
    const db = makeSettingsPool();
    db.failing.add('INSERT INTO settings (');
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(db.decayPassesAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(db.decayPassesAt).toHaveLength(2);
    engine.stop();
  });

  it('retries the schedule read when the database is unavailable at startup', async () => {
    const db = makeSettingsPool({ [DECAY_KEY]: ago(2 * DAY) });
    db.failing.add('FROM settings');
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.decayPassesAt).toHaveLength(0);

    db.failing.clear();
    await vi.advanceTimersByTimeAsync(HOUR + 60_000);
    expect(db.decayPassesAt).toHaveLength(1);
    engine.stop();
  });

  it('schedules nothing when stopped before the schedule read returns', async () => {
    const db = makeSettingsPool();
    startEngine(db.pool).stop();
    await vi.advanceTimersByTimeAsync(2 * DAY);
    expect(db.decayPassesAt).toHaveLength(0);
  });

  it('does not repeat a failed scoring pass until its interval is up, even after a restart', async () => {
    const db = makeSettingsPool();
    const run = vi.fn(async () => { throw new Error('judge exploded'); });
    const first = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(HOUR);
    first.stop();
    expect(run).toHaveBeenCalledTimes(1);

    const second = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(22 * HOUR);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(run).toHaveBeenCalledTimes(2);
    second.stop();
  });

  it('does not run the scoring pass when its start cannot be recorded', async () => {
    const db = makeSettingsPool();
    db.failing.add('INSERT INTO settings (');
    const run = vi.fn(async () => ({}));
    const engine = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(run).not.toHaveBeenCalled();

    db.failing.clear();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(run).toHaveBeenCalledTimes(1);
    expect(db.settings.has(SCORING_KEY)).toBe(true);
    engine.stop();
  });

  it('honours a scoring start that committed although its write timed out', async () => {
    const db = makeSettingsPool();
    db.storeThenStall.value = true;
    const run = vi.fn(async () => ({}));
    const engine = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.settings.has(SCORING_KEY)).toBe(true);
    expect(run).not.toHaveBeenCalled();

    // The retry re-reads the committed time, so scoring waits for its interval, as a restart would.
    db.storeThenStall.value = false;
    await vi.advanceTimersByTimeAsync(DAY - HOUR);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(run).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it('counts the next scoring pass from its recorded start, not from when it finished', async () => {
    const db = makeSettingsPool();
    const startsAt: number[] = [];
    const run = vi.fn(async () => {
      startsAt.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 15 * 60_000));
      return {};
    });
    const engine = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(2 * DAY + HOUR);
    expect(startsAt).toHaveLength(3);
    // The gap equals the interval, as it would be after a restart, despite the 15-minute pass.
    expect(startsAt[1]! - startsAt[0]!).toBe(DAY);
    expect(startsAt[2]! - startsAt[1]!).toBe(DAY);
    engine.stop();
  });

  it('counts the next decay pass from its recorded completion, however long the pass took', async () => {
    const db = makeSettingsPool();
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const recorded = Date.parse(db.settings.get(DECAY_KEY)!);
    await vi.advanceTimersByTimeAsync(DAY + 5 * 60_000);
    expect(db.decayPassesAt).toHaveLength(2);
    expect(db.decayPassesAt[1]! - recorded).toBe(DAY);
    engine.stop();
  });

  it('retries the schedule read when it stalls, instead of waiting on it forever', async () => {
    const db = makeSettingsPool({ [DECAY_KEY]: ago(2 * DAY) });
    db.stalling.add('FROM settings');
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.decayPassesAt).toHaveLength(0);

    db.stalling.clear();
    await vi.advanceTimersByTimeAsync(HOUR + 60_000);
    expect(db.decayPassesAt).toHaveLength(1);
    engine.stop();
  });

  it('does not run scoring when recording its start stalls, and retries within the hour', async () => {
    const db = makeSettingsPool();
    db.stalling.add('INSERT INTO settings (');
    const run = vi.fn(async () => ({}));
    const engine = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).not.toHaveBeenCalled();

    db.stalling.clear();
    await vi.advanceTimersByTimeAsync(HOUR + 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it('bounds every schedule read and write in the database, so a stalled one frees its connection', async () => {
    const db = makeSettingsPool();
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    engine.stop();

    const sqls = (db.pool.query as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]));
    for (const marker of ['SELECT key, value, updated_by FROM settings', 'INSERT INTO settings (']) {
      const at = sqls.findIndex((sql) => sql.includes(marker));
      expect(at).toBeGreaterThan(1);
      // The timeout is set right after BEGIN, before the statement (a write takes its key lock between).
      const timeoutAt = sqls.findIndex((sql) => /^SET LOCAL statement_timeout = \d+$/.test(sql));
      expect(sqls[timeoutAt - 1]).toBe('BEGIN');
      expect(timeoutAt).toBeLessThan(at);
      sqls.splice(0, at + 1);
    }
  });

  it('bounds lock waits inside the decay transaction, so a stalled lock fails the pass', async () => {
    const db = makeSettingsPool();
    const engine = startEngine(db.pool);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    engine.stop();

    const sqls = (db.pool.query as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]));
    const at = sqls.findIndex((sql) => sql.startsWith('UPDATE kg_nodes'));
    expect(sqls.slice(0, at).filter((sql) => /^SET LOCAL lock_timeout = \d+$/.test(sql))).toHaveLength(1);
    expect(sqls.lastIndexOf('BEGIN', at)).toBeLessThan(sqls.findIndex((sql) => sql.startsWith('SET LOCAL lock_timeout')));
  });

  it('never overlaps a scoring pass that outlasts its interval', async () => {
    const db = makeSettingsPool();
    const run = vi.fn(() => new Promise<unknown>(() => {}));
    const engine = startEngine(db.pool, { intervalMs: DAY, run });
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(run).toHaveBeenCalledTimes(1);
    engine.stop();
  });
});
