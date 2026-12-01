// Integration test — boot conversion of the executive profile into the writing-style
// document (#2837). Skips without DATABASE_URL; refuses to run off curia_test.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import pg from 'pg';
import pino from 'pino';
import { WorkingDocsRepo } from '../../src/db/working-docs-repo.js';
import { migrateWritingStyleFromProfile, SHIPPED_DEFAULT_VOICE } from '../../src/writing-style/migrate-profile.js';
import { WRITING_STYLE_PATH } from '../../src/writing-style/document.js';
import { logPathForDocument } from '../../src/agents/document-workspace.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;
const logger = pino({ level: 'silent' });
// Far above any real version number so the seeded rows never collide with a live profile.
const TEST_VERSION = 2_837_000;

describeIf('writing-style conversion from the executive profile', () => {
  let pool: pg.Pool;
  let docs: WorkingDocsRepo;
  // Set only after the guard passes: vitest runs afterAll even when beforeAll throws, and
  // cleanup must never touch a database the guard rejected.
  let guardPassed = false;
  let savedCurrentVersionId: number | null = null;
  // The shared directory log's body before the test (null = it did not exist).
  let savedLogBody: string | null = null;

  async function cleanDocs(): Promise<void> {
    await pool.query('DELETE FROM working_documents WHERE path = $1', [WRITING_STYLE_PATH]);
    // The directory log is shared and may predate this test: put it back exactly as it was
    // (delete it only if the test created it) instead of dropping other entries.
    const logPath = logPathForDocument(WRITING_STYLE_PATH);
    if (savedLogBody === null) {
      await pool.query('DELETE FROM working_documents WHERE path = $1', [logPath]);
    } else {
      await pool.query('UPDATE working_documents SET body = $2 WHERE path = $1', [logPath, savedLogBody]);
    }
  }

  async function seedProfile(writingVoice: unknown): Promise<void> {
    // singleton = TRUE is the table's only possible row; the WHERE keeps the delete scoped by form.
    await pool.query('DELETE FROM executive_profile_current WHERE singleton = TRUE');
    await pool.query('DELETE FROM executive_profile_versions WHERE version = $1', [TEST_VERSION]);
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO executive_profile_versions (version, config, changed_by) VALUES ($1, $2, 'test') RETURNING id`,
      [TEST_VERSION, JSON.stringify({ writingVoice })],
    );
    await pool.query('INSERT INTO executive_profile_current (version_id) VALUES ($1)', [rows[0]!.id]);
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    guardPassed = true;
    docs = new WorkingDocsRepo(pool, logger);
    const { rows } = await pool.query<{ version_id: number }>('SELECT version_id FROM executive_profile_current');
    savedCurrentVersionId = rows[0]?.version_id ?? null;
    const log = await pool.query<{ body: string }>(
      'SELECT body FROM working_documents WHERE path = $1',
      [logPathForDocument(WRITING_STYLE_PATH)],
    );
    savedLogBody = log.rows[0]?.body ?? null;
  });

  beforeEach(async () => {
    if (guardPassed) await cleanDocs();
  });

  afterAll(async () => {
    if (guardPassed) {
      await cleanDocs();
      await pool.query('DELETE FROM executive_profile_current WHERE singleton = TRUE');
      await pool.query('DELETE FROM executive_profile_versions WHERE version = $1', [TEST_VERSION]);
      // Restore whatever profile the database had before the test.
      if (savedCurrentVersionId !== null) {
        await pool.query('INSERT INTO executive_profile_current (version_id) VALUES ($1)', [savedCurrentVersionId]);
      }
    }
    await pool.end();
  });

  it('converts a non-default voice once, then reports exists', async () => {
    await seedProfile({ ...SHIPPED_DEFAULT_VOICE, formality: 30, guide: 'Write short.' });

    expect(await migrateWritingStyleFromProfile({ pool, docs, logger })).toBe('created');
    expect(await migrateWritingStyleFromProfile({ pool, docs, logger })).toBe('exists');

    const { rows } = await pool.query<{ body: string }>(
      'SELECT body FROM working_documents WHERE path = $1',
      [WRITING_STYLE_PATH],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('Formality: 30 (0 casual, 100 legalese)');
  });

  it('creates nothing for the shipped default', async () => {
    await seedProfile(SHIPPED_DEFAULT_VOICE);
    expect(await migrateWritingStyleFromProfile({ pool, docs, logger })).toBe('default');
    expect(await docs.existsAtPath(WRITING_STYLE_PATH)).toBe(false);
  });
});
