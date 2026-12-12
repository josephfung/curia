// Saved tool outputs round trip on Postgres (#2877): a large result is saved through the
// execution layer, its tail reads back exactly with doc-read offset/limit, and the
// saved-outputs listing finds it without reading bodies.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { WorkingDocsRepo } from '../../src/db/working-docs-repo.js';
import { createSilentLogger } from '../../src/logger.js';
import { ExecutionLayer } from '../../src/skills/execution.js';
import { ToolRegistry } from '../../src/skills/registry.js';
import type { ToolContext, ToolManifest } from '../../src/skills/types.js';
import { DocReadHandler } from '../../skills/documents/tools/doc-read/handler.js';
import { loadSavedOutputsBlock } from '../../src/agents/saved-outputs-block.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;
const CONV = 'email:it-2877-saved';

const manifest: ToolManifest = {
  name: 'big-report', description: 'test', version: '0.1.0', sensitivity: 'normal', action_risk: 'none',
  inputs: { query: 'string' }, outputs: {}, permissions: [], secrets: [], timeout: 5000,
};

describeIf('saved tool outputs (Postgres, #2877)', () => {
  let pool: pg.Pool;
  let repo: WorkingDocsRepo;
  let databaseValidated = false;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    databaseValidated = true;
    repo = new WorkingDocsRepo(pool, createSilentLogger());
    await pool.query(`DELETE FROM working_documents WHERE path LIKE '/scratch/email:it-2877-saved/%'`);
  });

  afterAll(async () => {
    // Vitest runs this even when beforeAll threw: delete only from a database that passed the check.
    if (databaseValidated) await pool.query(`DELETE FROM working_documents WHERE path LIKE '/scratch/email:it-2877-saved/%'`);
    await pool.end();
  });

  it('saves a 250k-character result, returns head plus pointer, and reads the tail back exactly', async () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `entry ${i + 1}: lorem ipsum dolor sit amet consectetur`);
    lines.push('final entry: the renewal date is 2027-03-31');
    const output = lines.join('\n');
    expect(output.length).toBeGreaterThan(250_000);

    const registry = new ToolRegistry();
    registry.register(manifest, { execute: async () => ({ success: true, data: output }) });
    const execution = new ExecutionLayer(registry, createSilentLogger(), { workingDocsRepo: repo });
    const result = await execution.invoke('big-report', { query: 'renewals' }, undefined, {
      conversationId: CONV, canReadSavedOutputs: true, agentId: 'coordinator',
    });
    if (!result.success) throw new Error(result.error);
    const inline = result.data as string;
    expect(inline.length).toBeLessThan(41_000);
    expect(inline).not.toContain('[truncated');
    const path = /Full output saved to (\S+)\.\s/.exec(inline)?.[1];
    expect(path).toMatch(/^\/scratch\/email:it-2877-saved\/tool-output\/.+-big-report-[0-9a-f]{6}\.md$/);

    const read = await new DocReadHandler().execute({
      input: { path, offset: lines.length - 1, limit: 2 },
      log: createSilentLogger(),
      timezone: 'America/Toronto',
      workingDocs: repo,
    } as unknown as ToolContext);
    if (!read.success) throw new Error(read.error);
    expect(read.data).toMatchObject({
      content: `${lines[lines.length - 2]}\nfinal entry: the renewal date is 2027-03-31`,
      total_lines: lines.length,
      next_offset: null,
    });

    const block = await loadSavedOutputsBlock(repo, CONV, 'America/Toronto');
    expect(block).toContain(`big-report "renewals" (${Math.round(output.length / 1000)}k chars): ${path}`);
  });

  it('saves an object with a long multi-line field so its last line is reachable by range', async () => {
    const page = Array.from({ length: 3_000 }, (_, i) => `paragraph ${i + 1}: lorem ipsum dolor sit amet`).join('\n');
    const registry = new ToolRegistry();
    registry.register({ ...manifest, name: 'page-fetch' }, { execute: async () => ({ success: true, data: { status: 200, body: page } }) });
    const execution = new ExecutionLayer(registry, createSilentLogger(), { workingDocsRepo: repo });
    const result = await execution.invoke('page-fetch', { url: 'https://example.com/report' }, undefined, {
      conversationId: CONV, canReadSavedOutputs: true,
    });
    if (!result.success) throw new Error(result.error);
    const { saved_output } = result.data as { saved_output: { path: string; total_lines: number } };

    const read = await new DocReadHandler().execute({
      input: { path: saved_output.path, offset: saved_output.total_lines - 2, limit: 5 },
      log: createSilentLogger(),
      timezone: 'America/Toronto',
      workingDocs: repo,
    } as unknown as ToolContext);
    if (!read.success) throw new Error(read.error);
    expect((read.data as { content: string }).content).toContain('paragraph 3000: lorem ipsum dolor sit amet');
  });
});
