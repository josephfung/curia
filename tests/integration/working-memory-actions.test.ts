// Turn action records in Postgres (#2914): the column round-trips, history shows it after its
// turn, and a summarization pass carries it onto the summary row.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createLogger } from '../../src/logger.js';
import { WorkingMemory } from '../../src/memory/working-memory.js';
import { SUMMARY_ACTIONS_HEADER, turnActionsHeader } from '../../src/memory/turn-actions.js';
import type { LLMProvider } from '../../src/agents/llm/provider.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;
const CONVERSATION = 'working-memory-2914:actions';
const AGENT = 'coordinator';

describeIf('working memory action records (Postgres, #2914)', () => {
  let pool: pg.Pool;

  let databaseValidated = false;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    databaseValidated = true;
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM working_memory WHERE conversation_id = $1', [CONVERSATION]);
  });

  afterAll(async () => {
    // Vitest runs this even when beforeAll threw: delete only from a database that passed the check.
    if (databaseValidated) await pool.query('DELETE FROM working_memory WHERE conversation_id = $1', [CONVERSATION]);
    await pool.end();
  });

  it('stores a turn\'s actions in their own column and shows them after the turn', async () => {
    const memory = WorkingMemory.createWithPostgres(pool, createLogger('error'));
    await memory.addTurn(CONVERSATION, AGENT, { role: 'user', content: 'I will share a drive later' });
    await memory.addTurn(CONVERSATION, AGENT, {
      role: 'assistant',
      content: 'I\'ll check back this afternoon.',
      actions: ['created task t1 "Follow up on drive access", wake 16:00'],
    });

    const { rows } = await pool.query<{ content: string; actions: string[] | null }>(
      `SELECT content, actions FROM working_memory WHERE conversation_id = $1 ORDER BY created_at`,
      [CONVERSATION],
    );
    expect(rows.map(r => r.actions)).toEqual([null, ['created task t1 "Follow up on drive access", wake 16:00']]);
    expect(rows[1]!.content).toBe('I\'ll check back this afternoon.');

    const history = await memory.getHistory(CONVERSATION, AGENT);
    expect(history.map(t => t.role)).toEqual(['user', 'assistant', 'system']);
    expect(history[2]!.content).toBe(`${turnActionsHeader('I\'ll check back this afternoon.')}\n- created task t1 "Follow up on drive access", wake 16:00`);
  });

  it('carries archived turns\' actions onto the summary row', async () => {
    const provider: LLMProvider = {
      id: 'mock',
      chat: vi.fn().mockResolvedValue({ type: 'text', content: 'They will share a drive later.', usage: { inputTokens: 1, outputTokens: 1 } }),
    };
    const memory = WorkingMemory.createWithPostgres(pool, createLogger('error'), {
      // Row-count trigger: tokens stay far under triggerTokens.
      triggerTokens: 100_000,
      keepTokens: 50_000,
      maxActiveRows: 4,
      provider,
      model: 'mock-model',
    });
    const at = (s: number) => ({ createdAt: new Date(Date.UTC(2026, 11, 7, 16, 38, s)) });
    await memory.addTurn(CONVERSATION, AGENT, { role: 'user', content: 'share later' }, at(0));
    await memory.addTurn(CONVERSATION, AGENT, {
      role: 'assistant',
      content: 'I\'ll check back.',
      actions: ['created task t1 "Follow up", wake 16:00'],
    }, at(1));
    await memory.addTurn(CONVERSATION, AGENT, { role: 'user', content: 'thanks' }, at(2));
    await memory.addTurn(CONVERSATION, AGENT, { role: 'assistant', content: 'Any time.' }, at(3));
    // Fifth active row crosses maxActiveRows: the newest two are kept, the oldest three summarized.
    await memory.addTurn(CONVERSATION, AGENT, { role: 'user', content: 'one more thing' }, at(4));

    expect(provider.chat).toHaveBeenCalledOnce();
    const history = await memory.getHistory(CONVERSATION, AGENT);
    expect(history[0]!.content).toContain('[Conversation summary]');
    expect(history[1]).toEqual({
      role: 'system',
      content: `${SUMMARY_ACTIONS_HEADER}\n- created task t1 "Follow up", wake 16:00`,
      actionRecord: true,
    });
  });
});
