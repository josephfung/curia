import type { Pool, PoolClient } from 'pg';
import { purgeExpiredLlmCallArchive } from '../audit/llm-call-archive.js';
import type { EventBus } from '../bus/bus.js';
import { createMemoryDecayWarning } from '../bus/events.js';
import type { MemoryDecayWarningPayload } from '../bus/events.js';
import type { Logger } from '../logger.js';
import type { AutonomyScoringPass } from '../autonomy/scoring-pass.js';
import type { WorkingMemory } from './working-memory.js';
import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import { getSetting, setSetting } from '../settings/store.js';
import type { SettingsClient, SettingsPool } from '../settings/store.js';

/** Wait after startup before an overdue pass, so it does not compete with boot. */
const STARTUP_DELAY_MS = 60_000;
/** Wait before another try when a pass, or a read or write of its schedule, fails. */
const RETRY_DELAY_MS = 3_600_000;
/** `updated_by` on the settings rows this engine writes. */
const SETTINGS_ACTOR = 'dream-engine';

/** A recurring pass whose schedule survives restarts (#3049). */
interface ScheduledPass {
  /** The setting holding the time the current interval is counted from. */
  settingKey: 'maintenance.decay_completed_at' | 'maintenance.autonomy_scoring_started_at';
  intervalMs: number;
  /**
   * Run once. Returns the time (ms since epoch) the next interval is counted from, which is
   * the same time recorded in the setting; undefined means the interval was not used, so try
   * again sooner.
   */
  run: () => Promise<number | undefined>;
  /**
   * After an unused interval, read the stored time again instead of re-running directly. For a
   * pass whose recorded write may have committed even though it reported failure (a deadline
   * expired first): the retry then honours the committed time, as a restart would.
   */
  rereadOnRetry?: boolean;
}

/** Bound on one read or write of a pass's schedule, so a stalled query cannot stop the timer. */
const SETTINGS_IO_TIMEOUT_MS = 30_000;

/**
 * Database-side bound on one schedule statement, lock waits included. Shorter than the
 * deadline above so Postgres cancels the query and the connection returns to the pool:
 * the deadline alone stops the wait but leaves the query holding its connection, and the
 * hourly retries would pile up behind a lock until the pool is exhausted.
 */
const SETTINGS_STATEMENT_TIMEOUT_MS = 20_000;
/** Bound on lock waits inside the decay transaction, so a stalled lock fails the pass. */
const DECAY_LOCK_TIMEOUT_MS = 60_000;

/**
 * A settings pool whose every transaction starts with `SET LOCAL statement_timeout`, so a
 * schedule read or write cannot hold a connection past it. Reads run in their own short
 * transaction for the same reason (SET LOCAL needs one).
 */
function boundedSettingsPool(pool: Pool, logger: Logger): SettingsPool {
  const connect = async (): Promise<SettingsClient> => {
    const client = await pool.connect();
    return {
      query: async (sql, params) => {
        const result = await client.query(sql, params);
        if (sql === 'BEGIN') {
          await client.query(`SET LOCAL statement_timeout = ${SETTINGS_STATEMENT_TIMEOUT_MS}`);
        }
        return result;
      },
      release: () => client.release(),
    };
  };
  return {
    connect,
    query: async (sql, params) => {
      const client = await connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(sql, params);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          // Never mask the failure that caused the rollback.
          logger.warn({ rollbackErr }, 'DreamEngine: rollback of a schedule read failed');
        }
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** Reject if `work` has not settled in time. Covers waiting for a pooled connection. */
async function withSettingsDeadline<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${SETTINGS_IO_TIMEOUT_MS}ms`)),
      SETTINGS_IO_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Config shape mirrors YamlConfig.dreaming.decay — all fields required at construction
// time (caller resolves defaults before passing in).
export interface DecayConfig {
  intervalMs: number;
  archiveThreshold: number;
  halfLifeDays: {
    permanent: null;
    slow_decay: number;
    fast_decay: number;
  };
  /** Percentile (0–1) used to compute the edge-count threshold for "high connectivity".
   *  A node is high-connectivity if its edge count >= percentile_disc(edgeCountPercentile)
   *  across all non-archived nodes, subject to edgeCountFloor. Default: 0.95 (top 5%). */
  edgeCountPercentile: number;
  /** Minimum edge count for the high-connectivity criterion regardless of percentile.
   *  Prevents warnings on trivially-connected nodes in a sparse graph. Default: 5. */
  edgeCountFloor: number;
  /** Days a warned node is held back from archiving while awaiting principal re-confirmation.
   *  After this window, the node is archived by the next decay pass. Default: 7. */
  warnHoldBackDays: number;
}

export interface DecayPassResult {
  nodesDecayed: number;
  edgesDecayed: number;
  nodesWarned: number;    // nodes newly flagged in this pass
  nodesExpired: number;   // warned nodes archived because hold-back expired
  nodesArchived: number;
  edgesArchived: number;
  /** Best-effort purges (working memory, scratch documents, LLM archive) that failed. */
  purgesFailed: number;
  durationMs: number;
}

/**
 * DreamEngine — background knowledge graph maintenance.
 *
 * Named after the neuroscience analogy: sleep is when the brain consolidates
 * short-term experiences into long-term memory and prunes weak connections.
 *
 * Currently implements memory decay (issue #27) with decay warnings (#280).
 * Future passes (contradiction resolution, synthesis) will be added as sibling
 * methods with their own config keys under `dreaming`.
 *
 * EventBus is injected and used by the decay warning pass (#280) to emit
 * `memory.decay_warning` before archiving important nodes.
 */
export class DreamEngine {
  private pool: Pool;
  private bus: EventBus;
  private logger: Logger;
  private config: DecayConfig;
  private timers = new Map<ScheduledPass['settingKey'], ReturnType<typeof setTimeout>>();
  private running = false;
  private scoringPass?: AutonomyScoringPass;
  private workingMemory?: WorkingMemory;
  private workingDocsRepo?: WorkingDocsRepo;
  private scratchTtlDays?: number;
  private llmCallArchiveRetentionDays?: number;
  /** Called after a decay pass COMMITs at least one node or edge archive. */
  private onArchived?: () => void;

  constructor(
    pool: Pool,
    bus: EventBus,
    logger: Logger,
    config: DecayConfig,
    scoringPass?: AutonomyScoringPass,
    workingMemory?: WorkingMemory,
    workingDocsRepo?: WorkingDocsRepo,
    scratchTtlDays?: number,
    /** When set, purge llm_call_archive rows older than this many days each decay pass. */
    llmCallArchiveRetentionDays?: number,
  ) {
    this.pool = pool;
    this.bus = bus;
    this.logger = logger;
    this.config = config;
    this.scoringPass = scoringPass;
    this.workingMemory = workingMemory;
    this.workingDocsRepo = workingDocsRepo;
    this.scratchTtlDays = scratchTtlDays;
    this.llmCallArchiveRetentionDays = llmCallArchiveRetentionDays;
  }

  /**
   * Register a callback fired after a decay pass commits at least one archive.
   * Used to drop the entity-context TTL cache so retired nodes/facts cannot
   * keep assembling from a hit (#1707). Invoked after COMMIT so a rolled-back
   * pass cannot evict live cache, and a failure here cannot roll back decay.
   */
  setOnArchived(handler: () => void): void {
    this.onArchived = handler;
  }

  /**
   * Start the recurring passes. Each one's next run is counted from its last run, stored in
   * the settings table, so a restart neither resets the clock nor adds a pass (#3049).
   * Logs the configured cadence so operators can verify the schedule at startup.
   *
   * The decay pass and scoring pass are scheduled independently so a slow scoring
   * pass (e.g. waiting on an LLM judge) never blocks the decay pass from running.
   */
  start(): void {
    this.running = true;

    void this.scheduleFromLastRun({
      settingKey: 'maintenance.decay_completed_at',
      intervalMs: this.config.intervalMs,
      run: () => this.runScheduledDecay(),
    });

    const scoringPass = this.scoringPass;
    if (scoringPass) {
      void this.scheduleFromLastRun({
        settingKey: 'maintenance.autonomy_scoring_started_at',
        intervalMs: scoringPass.intervalMs,
        run: () => this.runScheduledScoring(scoringPass),
      rereadOnRetry: true,
      });
    }

    this.logger.info(
      {
        intervalMs: this.config.intervalMs,
        scoringIntervalMs: this.scoringPass?.intervalMs ?? null,
        archiveThreshold: this.config.archiveThreshold,
        hasScoringPass: !!this.scoringPass,
        hasScratchDocPurge: !!(this.workingDocsRepo && this.scratchTtlDays != null),
        scratchTtlDays: this.scratchTtlDays ?? null,
      },
      'DreamEngine started (decay pass scheduled)',
    );
  }

  /** Stop all timers for clean shutdown. */
  stop(): void {
    this.running = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.logger.info('DreamEngine stopped');
  }

  /** Arm the first run after startup from the stored time of the last one. Never rejects. */
  private async scheduleFromLastRun(pass: ScheduledPass): Promise<void> {
    let lastRunAt: string | undefined;
    try {
      lastRunAt = await withSettingsDeadline(
        getSetting(boundedSettingsPool(this.pool, this.logger), pass.settingKey, this.logger),
        'reading the maintenance schedule',
      );
    } catch (err) {
      // Unknown is not "never ran": running now could bill an extra scoring pass. Read again later.
      this.logger.error(
        { err, settingKey: pass.settingKey },
        'DreamEngine: could not read when a pass last ran — will retry',
      );
      this.arm(pass, RETRY_DELAY_MS, () => this.scheduleFromLastRun(pass));
      return;
    }

    const remainingMs = lastRunAt === undefined ? 0 : Date.parse(lastRunAt) + pass.intervalMs - Date.now();
    // Capped at one interval: a clock that was set back must not put the pass off for longer.
    const delayMs = Math.max(STARTUP_DELAY_MS, Math.min(remainingMs, pass.intervalMs));
    this.logger.info(
      { settingKey: pass.settingKey, lastRunAt: lastRunAt ?? null, delayMs },
      'DreamEngine: next pass scheduled',
    );
    this.arm(pass, delayMs, () => this.runAndReschedule(pass));
  }

  /** The next run is armed only once this one ends, so a pass never overlaps itself. */
  private async runAndReschedule(pass: ScheduledPass): Promise<void> {
    const anchorMs = await pass.run();
    if (anchorMs === undefined && pass.rereadOnRetry) {
      this.arm(pass, Math.min(RETRY_DELAY_MS, pass.intervalMs), () => this.scheduleFromLastRun(pass));
      return;
    }
    // Counted from the recorded time, as at startup, so a slow pass does not shift the cadence.
    // The cap keeps a clock that was set back from putting the next run off for longer.
    const delayMs = anchorMs === undefined
      ? Math.min(RETRY_DELAY_MS, pass.intervalMs)
      : Math.min(Math.max(0, anchorMs + pass.intervalMs - Date.now()), pass.intervalMs);
    this.arm(pass, delayMs, () => this.runAndReschedule(pass));
  }

  private arm(pass: ScheduledPass, delayMs: number, action: () => Promise<void>): void {
    // stop() may have been called while a read or a pass was in flight.
    if (!this.running) return;
    this.timers.set(pass.settingKey, setTimeout(() => { void action(); }, delayMs));
  }

  /**
   * Record completion only when everything succeeded, purges included: a failed purge would
   * otherwise keep data past its retention for another interval. Repeating the pass is safe,
   * because decay is computed from last_decayed_at.
   */
  private async runScheduledDecay(): Promise<number | undefined> {
    try {
      const { purgesFailed } = await this.runDecayPass();
      if (purgesFailed > 0) {
        this.logger.warn({ purgesFailed }, 'DreamEngine: decay pass not recorded as complete — will retry');
        return undefined;
      }
    } catch (err) {
      this.logger.error({ err }, 'DreamEngine: decay pass failed — will retry');
      return undefined;
    }
    let completedAt = Date.now();
    try {
      completedAt = await this.recordRun('maintenance.decay_completed_at');
    } catch (err) {
      // The work is done, so this process keeps its normal cadence. Only a restart would
      // repeat the pass early, which is harmless.
      this.logger.error({ err }, 'DreamEngine: decay pass succeeded but its completion was not recorded');
    }
    return completedAt;
  }

  /**
   * Record the start, before running, unlike the decay pass: scoring bills LLM calls and moves
   * the autonomy score, so a pass that fails or is cut short must still use up its interval.
   * Fails closed: if the start cannot be recorded, the pass does not run.
   */
  private async runScheduledScoring(scoringPass: AutonomyScoringPass): Promise<number | undefined> {
    let startedAt: number;
    try {
      startedAt = await this.recordRun('maintenance.autonomy_scoring_started_at');
    } catch (err) {
      this.logger.error({ err }, 'DreamEngine: could not record AutonomyScoringPass start — not running it, will retry');
      return undefined;
    }
    try {
      await scoringPass.run();
    } catch (err) {
      this.logger.error({ err }, 'DreamEngine: unhandled error in AutonomyScoringPass');
    }
    return startedAt;
  }

  /** Store the current time under the key and return it, as ms since epoch. */
  private async recordRun(settingKey: ScheduledPass['settingKey']): Promise<number> {
    const now = new Date();
    await withSettingsDeadline(
      setSetting(boundedSettingsPool(this.pool, this.logger), settingKey, now.toISOString(), SETTINGS_ACTOR, this.logger),
      'recording the maintenance schedule',
    );
    return now.getTime();
  }

  /**
   * Run one full decay pass:
   *   1. Decay confidence on slow_decay and fast_decay nodes and edges
   *   2. Archive nodes whose confidence is at or below archiveThreshold
   *   3. Archive edges whose endpoints were archived, or whose own confidence crossed the threshold
   *
   * All queries run inside a single transaction so partial failures leave no torn state
   * (e.g. nodes archived but their dangling edges left live).
   * Per node-postgres docs, all statements in a transaction must share the same client.
   */
  async runDecayPass(): Promise<DecayPassResult> {
    const start = Date.now();
    this.logger.info('DreamEngine: decay pass starting');

    const { archiveThreshold, halfLifeDays } = this.config;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // A lock held elsewhere must fail the pass (the hourly retry takes over), not park it
      // here forever: the next run is armed only once this one settles.
      await client.query(`SET LOCAL lock_timeout = ${DECAY_LOCK_TIMEOUT_MS}`);

      const result = await this._runDecayPassOnClient(client, archiveThreshold, halfLifeDays);

      await client.query('COMMIT');

      // Entity-context cache is a correctness boundary once archival retires
      // knowledge (#1707). Flush after COMMIT so a rolled-back pass cannot
      // evict live entries, and a callback failure cannot roll back decay.
      if (result.nodesArchived + result.nodesExpired + result.edgesArchived > 0) {
        try {
          this.onArchived?.();
        } catch (err) {
          this.logger.error(
            { err },
            'DreamEngine: entity-context cache invalidation after archive failed',
          );
        }
      }

      // Emit bus events AFTER commit — DB state is now authoritative.
      // Bus/audit failures here don't affect the committed warn state.
      // We catch per-node to ensure one bad publish doesn't prevent the rest.
      for (const row of result.warnedRows) {
        try {
          await this.bus.publish('system', createMemoryDecayWarning({
            nodeId: row.id,
            nodeType: row.type as MemoryDecayWarningPayload['nodeType'],
            label: row.label,
            confidence: row.confidence,
            sensitivity: row.sensitivity as MemoryDecayWarningPayload['sensitivity'],
            edgeCount: parseInt(row.edge_count, 10),
            reason: row.warn_reason as 'high_sensitivity' | 'high_connectivity' | 'both',
          }));
        } catch (err) {
          // Log but do not rethrow — the DB write already committed.
          // The node IS warned in the DB; the audit gap is noted.
          this.logger.error(
            { err, nodeId: row.id },
            'DreamEngine: failed to emit memory.decay_warning — node is warned in DB but audit event was not delivered',
          );
        }
      }

      let purgesFailed = 0;

      // Working memory purge runs after the KG transaction so a purge failure
      // can never roll back committed decay state. Best-effort: log and continue.
      if (this.workingMemory) {
        try {
          const purgedTurns = await this.workingMemory.purgeExpired();
          this.logger.info({ purgedTurns }, 'DreamEngine: working memory purge complete');
        } catch (purgeErr) {
          purgesFailed++;
          this.logger.error(
            { err: purgeErr },
            'DreamEngine: working memory purge failed — will retry on next pass. ' +
            'To check backlog: SELECT COUNT(*) FROM working_memory WHERE expires_at IS NOT NULL AND expires_at < now() AND archived = false',
          );
        }
      }

      if (this.workingDocsRepo && this.scratchTtlDays != null) {
        try {
          const purgedScratchDocs = await this.workingDocsRepo.purgeExpiredScratch(this.scratchTtlDays);
          this.logger.info(
            { purgedScratchDocs, scratchTtlDays: this.scratchTtlDays },
            'DreamEngine: scratch document purge complete',
          );
        } catch (purgeErr) {
          purgesFailed++;
          this.logger.error(
            { err: purgeErr, scratchTtlDays: this.scratchTtlDays },
            'DreamEngine: scratch document purge failed — will retry on next pass. ' +
            'To check backlog: SELECT COUNT(*) FROM working_documents WHERE path LIKE \'/scratch/%\' AND archived_at IS NULL',
          );
        }
      }

      // Bound the plaintext llm_call_archive store (spec 10). Best-effort: a purge
      // failure must not roll back committed decay state.
      if (this.llmCallArchiveRetentionDays != null) {
        try {
          const purgedArchiveRows = await purgeExpiredLlmCallArchive(
            this.pool,
            this.llmCallArchiveRetentionDays,
            this.logger,
          );
          this.logger.info(
            {
              purgedArchiveRows,
              llmCallArchiveRetentionDays: this.llmCallArchiveRetentionDays,
            },
            'DreamEngine: llm_call_archive purge complete',
          );
        } catch (purgeErr) {
          purgesFailed++;
          this.logger.error(
            { err: purgeErr, llmCallArchiveRetentionDays: this.llmCallArchiveRetentionDays },
            'DreamEngine: llm_call_archive purge failed — will retry on next pass',
          );
        }
      }

      const durationMs = Date.now() - start;
      const { nodesDecayed, edgesDecayed, nodesWarned, nodesExpired, nodesArchived, edgesArchived } = result;
      this.logger.info(
        { nodesDecayed, edgesDecayed, nodesWarned, nodesExpired, nodesArchived, edgesArchived, purgesFailed, durationMs },
        'DreamEngine: decay pass complete',
      );

      return { nodesDecayed, edgesDecayed, nodesWarned, nodesExpired, nodesArchived, edgesArchived, purgesFailed, durationMs };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async _runDecayPassOnClient(
    client: PoolClient,
    archiveThreshold: number,
    halfLifeDays: DecayConfig['halfLifeDays'],
  ): Promise<Omit<DecayPassResult, 'durationMs' | 'purgesFailed'> & { warnedRows: Array<{ id: string; type: string; label: string; confidence: number; sensitivity: string; edge_count: string; warn_reason: string; warned_at: Date }> }> {
    // ADR-040 — "Identity does not decay". Every node pass that decays or archives is
    // restricted to identity_source = 'label'. A contact's node is the container for its memory, not a
    // memory itself: nothing refreshes an entity node's last_confirmed_at through ordinary
    // interaction (storeFact updates the FACT node), so decay here is monotonic and
    // universal — a contact emailed daily ages at exactly the rate of one met once. Left
    // in, every contact anchor would eventually archive out from under a live contact, and
    // archived_at would stop meaning "this contact is gone".
    //
    // Facts hanging off an anchored node are label-tier and keep decaying as before, so
    // this bounds nothing but the anchor. Edge passes (1c, 1d, 3) are untouched: edges
    // have no identity tier, and Pass 3 still archives edges incident to an archived node.
    //
    // The filter is on every node pass that decays OR archives — 1a, 1b, the Pass 1.5 warn
    // candidates, 2a and 2b. An earlier version of this change guarded only 1a/1b/2b, on the
    // reasoning that warning requires confidence <= archiveThreshold and an undecayed
    // anchored node never reaches it. That was wrong in the direction that matters: freezing
    // decay does not RAISE confidence, and 478 of 532 contact nodes in production were
    // already at or below the threshold when they were anchored. Pass 1.5 would re-warn the
    // sensitive or well-connected ones on the next run and Pass 2a would archive them
    // warnHoldBackDays later — the exclusion defeated by the one path left open.
    //
    // Pass 1a: Decay slow_decay nodes
    // Uses COALESCE(last_decayed_at, last_confirmed_at) so each run only applies
    // decay for the interval since the last run rather than re-applying the full
    // decay from last_confirmed_at to the already-decayed value (which would
    // compound faster than intended). Also sets last_decayed_at = now() so the
    // next run uses this timestamp as the reference point.
    const slowNodeResult = await client.query(
      `UPDATE kg_nodes
         SET confidence = confidence * power(0.5,
             EXTRACT(EPOCH FROM (now() - COALESCE(last_decayed_at, last_confirmed_at))) / 86400.0 / $1),
             last_decayed_at = now()
       WHERE archived_at IS NULL
         AND identity_source = 'label'
         AND decay_class = $2
         AND confidence > $3`,
      [halfLifeDays.slow_decay, 'slow_decay', archiveThreshold],
    );

    // Pass 1b: Decay fast_decay nodes
    const fastNodeResult = await client.query(
      `UPDATE kg_nodes
         SET confidence = confidence * power(0.5,
             EXTRACT(EPOCH FROM (now() - COALESCE(last_decayed_at, last_confirmed_at))) / 86400.0 / $1),
             last_decayed_at = now()
       WHERE archived_at IS NULL
         AND identity_source = 'label'
         AND decay_class = $2
         AND confidence > $3`,
      [halfLifeDays.fast_decay, 'fast_decay', archiveThreshold],
    );

    // Pass 1c: Decay slow_decay edges
    const slowEdgeResult = await client.query(
      `UPDATE kg_edges
         SET confidence = confidence * power(0.5,
             EXTRACT(EPOCH FROM (now() - COALESCE(last_decayed_at, last_confirmed_at))) / 86400.0 / $1),
             last_decayed_at = now()
       WHERE archived_at IS NULL
         AND decay_class = $2
         AND confidence > $3`,
      [halfLifeDays.slow_decay, 'slow_decay', archiveThreshold],
    );

    // Pass 1d: Decay fast_decay edges
    const fastEdgeResult = await client.query(
      `UPDATE kg_edges
         SET confidence = confidence * power(0.5,
             EXTRACT(EPOCH FROM (now() - COALESCE(last_decayed_at, last_confirmed_at))) / 86400.0 / $1),
             last_decayed_at = now()
       WHERE archived_at IS NULL
         AND decay_class = $2
         AND confidence > $3`,
      [halfLifeDays.fast_decay, 'fast_decay', archiveThreshold],
    );

    const nodesDecayed = (slowNodeResult.rowCount ?? 0) + (fastNodeResult.rowCount ?? 0);
    const edgesDecayed = (slowEdgeResult.rowCount ?? 0) + (fastEdgeResult.rowCount ?? 0);

    // Pass 1.5: Warn pass — flag important nodes approaching archive threshold.
    // "Important" = high sensitivity (confidential/restricted) OR high edge-count.
    // Edge-count threshold computed dynamically as p95 of all non-archived nodes,
    // with a floor of edgeCountFloor so the bar stays calibrated as the graph grows.

    // Step A: compute the edge-count threshold for this pass
    const thresholdResult = await client.query<{ threshold: number }>(
      `SELECT GREATEST(
         (SELECT percentile_disc($1) WITHIN GROUP (ORDER BY edge_count)
            FROM (
              SELECT n.id, COUNT(e.id) AS edge_count
                FROM kg_nodes n
                LEFT JOIN kg_edges e
                  ON (e.source_node_id = n.id OR e.target_node_id = n.id)
                 AND e.archived_at IS NULL
               WHERE n.archived_at IS NULL
               GROUP BY n.id
            ) sub
         ),
         $2
       ) AS threshold`,
      [this.config.edgeCountPercentile, this.config.edgeCountFloor],
    );
    const computedThreshold = thresholdResult.rows[0]?.threshold;
    if (computedThreshold == null) {
      this.logger.warn(
        { edgeCountFloor: this.config.edgeCountFloor },
        'DreamEngine: percentile query returned no rows — using edgeCountFloor as threshold (graph may be empty)',
      );
    }
    const edgeCountThreshold = computedThreshold ?? this.config.edgeCountFloor;

    // Step B: flag important nodes (skip already-warned nodes for idempotency)
    const warnResult = await client.query<{
      id: string;
      type: string;
      label: string;
      confidence: number;
      sensitivity: string;
      edge_count: string;
      warn_reason: string;
      warned_at: Date;
    }>(
      `WITH candidates AS (
         SELECT n.id, n.type, n.label, n.confidence, n.sensitivity,
                COUNT(e.id) AS edge_count,
                CASE
                  WHEN n.sensitivity IN ('confidential', 'restricted')
                   AND COUNT(e.id) >= $2 THEN 'both'
                  WHEN n.sensitivity IN ('confidential', 'restricted') THEN 'high_sensitivity'
                  ELSE 'high_connectivity'
                END AS reason
           FROM kg_nodes n
           LEFT JOIN kg_edges e
                  ON (e.source_node_id = n.id OR e.target_node_id = n.id)
                 AND e.archived_at IS NULL
          WHERE n.archived_at IS NULL
            AND n.identity_source = 'label'
            AND n.warned_at IS NULL
            AND n.decay_class != 'permanent'
            AND n.confidence <= $1
          GROUP BY n.id, n.type, n.label, n.confidence, n.sensitivity
         HAVING n.sensitivity IN ('confidential', 'restricted')
             OR COUNT(e.id) >= $2
       )
       UPDATE kg_nodes
          SET warned_at = now(),
              warn_reason = candidates.reason
         FROM candidates
        WHERE kg_nodes.id = candidates.id
       RETURNING candidates.id,
                 candidates.type,
                 candidates.label,
                 candidates.confidence,
                 candidates.sensitivity,
                 candidates.edge_count,
                 candidates.reason AS warn_reason,
                 kg_nodes.warned_at`,
      [archiveThreshold, edgeCountThreshold],
    );

    const nodesWarned = warnResult.rowCount ?? 0;

    // NOTE: bus events for warnedRows are emitted in runDecayPass() AFTER COMMIT,
    // so a publish failure cannot roll back committed DB state or cause audit/DB divergence.

    // Pass 2a: Archive expired warnings — nodes whose hold-back window has closed
    // without a principal response. These were warned but never confirmed or dismissed.
    // Also excludes contact-anchored nodes: a warning raised before the node was adopted
    // (anchorNode clears warned_at, but a row could still slip through a concurrent pass)
    // must not become the one archival path that survives ADR-040.
    const archiveExpiredResult = await client.query(
      `UPDATE kg_nodes
          SET archived_at = now(),
              warned_at = NULL,
              warn_reason = NULL
        WHERE archived_at IS NULL
          AND identity_source = 'label'
          AND warned_at IS NOT NULL
          AND warned_at <= now() - ($1 * INTERVAL '1 day')`,
      [this.config.warnHoldBackDays],
    );
    const nodesExpired = archiveExpiredResult.rowCount ?? 0;

    // Pass 2b: Archive regular nodes at or below threshold. Excludes:
    // - contact-anchored nodes (identity_source, ADR-040 — see the note above Pass 1a)
    // - permanent nodes (never archived by design)
    // - nodes with an active warning still within hold-back window (warned_at IS NOT NULL)
    const archiveNodeResult = await client.query(
      `UPDATE kg_nodes
          SET archived_at = now()
        WHERE archived_at IS NULL
          AND identity_source = 'label'
          AND decay_class != 'permanent'
          AND confidence <= $1
          AND warned_at IS NULL`,
      [archiveThreshold],
    );

    const nodesArchived = archiveNodeResult.rowCount ?? 0;

    // Pass 3: Archive edges whose endpoint was just archived, OR whose own confidence
    // is at or below threshold. Using archived_at IS NOT NULL for nodes catches both
    // the just-archived nodes from Passes 2a/2b and any previously archived nodes,
    // ensuring no edge is left dangling to an archived endpoint.
    const archiveEdgeResult = await client.query(
      `UPDATE kg_edges
         SET archived_at = now()
       WHERE archived_at IS NULL
         AND (
           confidence <= $1
           OR source_node_id IN (SELECT id FROM kg_nodes WHERE archived_at IS NOT NULL)
           OR target_node_id IN (SELECT id FROM kg_nodes WHERE archived_at IS NOT NULL)
         )`,
      [archiveThreshold],
    );

    const edgesArchived = archiveEdgeResult.rowCount ?? 0;

    return { nodesDecayed, edgesDecayed, nodesWarned, nodesExpired, nodesArchived, edgesArchived, warnedRows: warnResult.rows };
  }
}
