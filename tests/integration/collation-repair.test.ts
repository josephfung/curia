// The boot repair for a changed collation library (#3054), against real Postgres. The version
// change is simulated by editing the scratch database's recorded version;
// tests/docker/test-collation-upgrade.sh covers a real one. Skips without DATABASE_URL.
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { repairCollation } from '../../src/db/collation-repair.js';
import { checkCollation } from '../../src/health/health-checks.js';
import type { Logger } from '../../src/logger.js';
import { createScratchDatabase, type ScratchDatabase } from './scratch-database.js';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('repairCollation', () => {
  let scratch: ScratchDatabase;
  let pool: pg.Pool;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

  const filenodes = async (): Promise<Record<string, string>> => {
    const { rows } = await pool.query<{ name: string; node: string }>(
      `SELECT indexrelid::regclass::text AS name, pg_relation_filenode(indexrelid)::text AS node
         FROM pg_index WHERE indrelid = 'people'::regclass`,
    );
    return Object.fromEntries(rows.map(r => [r.name, r.node]));
  };
  const makeStale = () => pool.query(
    `UPDATE pg_database SET datcollversion = '0.0' WHERE datname = current_database()`,
  );

  beforeEach(async () => {
    vi.clearAllMocks();
    scratch = await createScratchDatabase(DATABASE_URL!, 'collation', { migrations: 1 });
    pool = new pg.Pool({ connectionString: scratch.url });
    await pool.query(`
      CREATE TABLE people (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, email text, code text COLLATE "C");
      CREATE UNIQUE INDEX people_email ON people (lower(email));
      CREATE INDEX people_name ON people (name) WHERE name IS NOT NULL;
      CREATE INDEX people_code ON people (code);
      INSERT INTO people (name, email, code) VALUES ('a-b', 'x@example.com', '1'), ('ab', 'y@example.com', '2');
    `);
  });
  afterEach(async () => {
    await pool.end();
    await scratch.drop();
  });
  afterAll(() => vi.restoreAllMocks());

  it('does nothing when the recorded version is current', async () => {
    const before = await filenodes();
    expect(await repairCollation(scratch.url, logger)).toEqual({ status: 'current' });
    expect(await filenodes()).toEqual(before);
    expect(await checkCollation(pool, logger)).toBe('ok');
  });

  it('rebuilds only the text indexes, refreshes the version, and does not repeat', async () => {
    const before = await filenodes();
    await makeStale();
    expect(await checkCollation(pool, logger)).toBe('fail');

    expect(await repairCollation(scratch.url, logger)).toEqual({ status: 'repaired', rebuilt: expect.any(Number) });

    const after = await filenodes();
    const changed = Object.keys(after).filter(name => after[name] !== before[name]).sort();
    expect(changed).toEqual(['people_email', 'people_name']);
    expect(await checkCollation(pool, logger)).toBe('ok');
    expect(await repairCollation(scratch.url, logger)).toEqual({ status: 'current' });
    expect(await filenodes()).toEqual(after);
  });

  it('keeps the old version when a unique index holds duplicates, names it, and retries next boot', async () => {
    // A unique index can only hold duplicates after a sort-order change, so make one directly.
    await pool.query(`
      DROP INDEX people_email;
      CREATE INDEX people_email ON people (lower(email));
      INSERT INTO people (name, email) VALUES ('dup', 'X@example.com');
      UPDATE pg_index SET indisunique = true WHERE indexrelid = 'people_email'::regclass;
    `);
    const before = await filenodes();
    await makeStale();

    expect(await repairCollation(scratch.url, logger)).toEqual({ status: 'failed' });
    expect((await filenodes())['people_name']).not.toBe(before['people_name']);
    expect(await checkCollation(pool, logger)).toBe('fail');
    const logged = JSON.stringify(vi.mocked(logger.error).mock.calls);
    expect(logged).toContain('people_email');
    // The duplicated value is personal data; Postgres puts it in the error's detail.
    expect(logged).not.toContain('x@example.com');

    await pool.query(`DELETE FROM people WHERE name = 'dup'`);
    expect(await repairCollation(scratch.url, logger)).toEqual({ status: 'repaired', rebuilt: expect.any(Number) });
  });

  it('says so when the rebuild works but the role may not record the version', async () => {
    const role = `collation_${Date.now()}`;
    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x'; ALTER TABLE people OWNER TO ${role}`);
    try {
      // The scratch database has other text indexes from migration 1, owned by the admin role.
      await pool.query(`DROP TABLE IF EXISTS pgmigrations; DO $$ DECLARE t regclass; BEGIN
        FOR t IN SELECT c.oid FROM pg_class c WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
        LOOP EXECUTE format('ALTER TABLE %s OWNER TO ${role}', t); END LOOP; END $$`);
      await makeStale();
      const url = new URL(scratch.url);
      url.username = role;
      url.password = 'x';
      expect(await repairCollation(url.toString(), logger)).toEqual({ status: 'failed' });
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).toContain('could not be recorded');
      expect(await checkCollation(pool, logger)).toBe('fail');
    } finally {
      await pool.query(`DROP OWNED BY ${role} CASCADE; DROP ROLE ${role}`);
    }
  });

  it('repairs once when two processes start together', async () => {
    await makeStale();
    const results = await Promise.all([repairCollation(scratch.url, logger), repairCollation(scratch.url, logger)]);
    expect(results.map(r => r.status).sort()).toEqual(['current', 'repaired']);
  });

  it('reports a database it cannot reach instead of throwing', async () => {
    const url = new URL(scratch.url);
    url.pathname = '/no_such_database';
    expect(await repairCollation(url.toString(), logger)).toEqual({ status: 'failed' });
    expect(logger.error).toHaveBeenCalled();
  });
});
