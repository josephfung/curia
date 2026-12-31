// Rebuilds text indexes after the operating system's sort rules change (#3054). A Postgres
// image on a newer Debian brings a newer glibc, which can order text differently from the
// order stored in existing btree indexes: lookups miss rows and unique indexes let
// duplicates through. Postgres only warns, on every connection.
//
// Runs before migrations, which read and build on these indexes. When nothing changed it
// costs one short connection.
import pg from 'pg';
import type { Logger } from '../logger.js';
import { DEFAULT_CONNECTION_TIMEOUT_MS } from './resilience.js';

export type CollationRepairResult =
  | { status: 'current' }
  | { status: 'repaired'; rebuilt: number }
  /** Logged here with the reason. The recorded version is unchanged, so the next boot retries. */
  | { status: 'failed' };

// Two-key advisory lock beside INSTANCE_LOCK_KEYS: "CURI" and 2.
const REPAIR_LOCK_KEYS = [0x43555249, 2] as const;

/** Waits for a table or index another session holds, then gives up until the next boot. */
const LOCK_TIMEOUT = '60s';

/** True when both versions are known and differ. Databases in the C locale record none. */
export const COLLATION_MISMATCH_SQL =
  'coalesce(datcollversion <> pg_database_collation_actual_version(oid), false)';

const UNIQUE_VIOLATION = '23505';

/**
 * Repairs the database at `databaseUrl`, then the server's `template1` and `postgres`: a stale
 * `template1` makes CREATE DATABASE fail. Those two are best effort, because a role on a
 * shared server may not own them. Never throws; a failure is logged and boot goes on.
 */
export async function repairCollation(databaseUrl: string, logger: Logger): Promise<CollationRepairResult> {
  let result: CollationRepairResult;
  let others: string[] = [];
  try {
    ({ result, others } = await withClient(databaseUrl, logger, async (client) => ({
      result: await repairDatabase(client, logger),
      others: await staleMaintenanceDatabases(client),
    })));
  } catch (err) {
    logger.error(
      { reason: describeError(err) },
      'Could not check or repair the text indexes after a change in the system sort rules; the next start tries again',
    );
    return { status: 'failed' };
  }

  for (const database of others) {
    try {
      const url = new URL(databaseUrl);
      url.pathname = `/${database}`;
      await withClient(url.toString(), logger, client => repairDatabase(client, logger));
    } catch (err) {
      logger.warn(
        { database, reason: describeError(err) },
        'Could not refresh the collation version of a maintenance database; Curia itself is unaffected',
      );
    }
  }
  return result;
}

async function repairDatabase(client: pg.Client, logger: Logger): Promise<CollationRepairResult> {
  if (!(await readVersions(client)).mismatch) return { status: 'current' };

  // Held until this connection closes. Another process may finish the repair while this one
  // waits for the lock, so the versions are read again after it.
  logger.info('Text indexes need a rebuild; waiting for any repair already running to finish');
  await client.query('SELECT pg_advisory_lock($1, $2)', [...REPAIR_LOCK_KEYS]);
  const { database, mismatch, recorded, actual } = await readVersions(client);
  if (!mismatch) return { status: 'current' };

  const indexes = await listCollatedIndexes(client);
  logger.warn(
    { database, recorded, actual, indexes: indexes.length },
    'The system sort rules changed under this database; rebuilding its text indexes before starting',
  );
  await client.query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);

  let failed = 0;
  for (const index of indexes) {
    try {
      // Not CONCURRENTLY: a plain rebuild is atomic, so a crash leaves the old index in place
      // rather than an invalid copy. `index` is quoted by Postgres in listCollatedIndexes.
      await client.query(`REINDEX INDEX ${index}`);
    } catch (err) {
      failed++;
      logger.error(
        { database, index, reason: describeError(err) },
        'Could not rebuild a text index; lookups through it may miss rows',
      );
      // Duplicates are one index's own problem. Anything else (a held lock, a missing
      // privilege, a lost connection) would likely stop every remaining index too.
      if ((err as { code?: string }).code !== UNIQUE_VIOLATION) break;
    }
  }
  if (failed > 0) {
    logger.error(
      { database, failed },
      'Text index repair is incomplete, so the recorded collation version is unchanged; the next start tries again',
    );
    return { status: 'failed' };
  }

  // Last, because the recorded version is what marks the repair as done.
  const { rows } = await client.query<{ name: string }>('SELECT quote_ident(current_database()) AS name');
  try {
    await client.query(`ALTER DATABASE ${rows[0]!.name} REFRESH COLLATION VERSION`);
  } catch (err) {
    logger.error(
      { database, reason: describeError(err) },
      'Text indexes were rebuilt, but the new collation version could not be recorded, so every start rebuilds them again. The database owner must run ALTER DATABASE ... REFRESH COLLATION VERSION',
    );
    return { status: 'failed' };
  }
  logger.info({ database, rebuilt: indexes.length, version: actual }, 'Text indexes rebuilt for the new sort rules');
  return { status: 'repaired', rebuilt: indexes.length };
}

interface Versions {
  database: string;
  recorded: string | null;
  actual: string | null;
  mismatch: boolean;
}

async function readVersions(client: pg.Client): Promise<Versions> {
  const { rows } = await client.query<Versions>(
    `SELECT datname AS database, datcollversion AS recorded,
            pg_database_collation_actual_version(oid) AS actual, ${COLLATION_MISMATCH_SQL} AS mismatch
       FROM pg_database WHERE datname = current_database()`,
  );
  return rows[0]!;
}

/** The indexes sorted by the database's default collation, as quoted names, smallest first. */
async function listCollatedIndexes(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'i'
        AND c.relpersistence <> 't'
        AND EXISTS (SELECT 1 FROM unnest(i.indcollation::oid[]) AS used(coll)
                      JOIN pg_collation co ON co.oid = used.coll
                     WHERE co.collprovider = 'd')
      ORDER BY pg_relation_size(c.oid), c.oid`,
  );
  return rows.map(row => row.name);
}

async function staleMaintenanceDatabases(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ datname: string }>(
    `SELECT datname FROM pg_database
      WHERE datname IN ('template1', 'postgres') AND datname <> current_database()
        AND ${COLLATION_MISMATCH_SQL}`,
  );
  return rows.map(row => row.datname);
}

async function withClient<T>(databaseUrl: string, logger: Logger, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
    application_name: 'curia-collation-repair',
  });
  // Without a listener, a connection dropped between queries would crash the process.
  client.on('error', err => logger.warn({ reason: describeError(err) }, 'Collation repair connection error'));
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Code and message only: a duplicate-key error's `detail` holds the duplicated value. */
function describeError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return code ? `${message} (${code})` : message;
}
