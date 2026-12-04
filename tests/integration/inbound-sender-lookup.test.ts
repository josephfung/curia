// The inbound-log lookup a held reply uses to find who it answers.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createInboundSenderLookup } from '../../src/drafting/send-recipients.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('createInboundSenderLookup', () => {
  let pool: pg.Pool;
  const tag = `inbound-sender-${Date.now()}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    const insert = (age: string, messageId: string, senderId: string, accountId?: string) => pool.query(
      // Acknowledged, so the inbound replay never picks these rows up. audit_log is
      // append-only, so they stay; the tag keeps them apart from every other test.
      `INSERT INTO audit_log (timestamp, event_type, source_layer, source_id, payload, acknowledged)
       VALUES (now() - $1::interval, 'inbound.message', 'channel', $2, $3::jsonb, true)`,
      [age, tag, JSON.stringify({ senderId, channelId: 'email', ...(accountId ? { accountId } : {}), metadata: { nylasMessageId: messageId } })],
    );
    await insert('1 hour', `${tag}-recent`, 'sam@example.test');
    await insert('1 hour', `${tag}-primary`, 'sam@example.test', 'curia');
    await insert('1 hour', `${tag}-second`, 'robin@example.test', 'acct-2');
    await insert('200 days', `${tag}-old`, 'robin@example.test');
    await insert('1 hour', `${tag}-signal`, '+15555550123');
  });

  afterAll(async () => {
    await pool.end();
  });

  it('returns the sender address of a recent inbound email and nothing outside the window', async () => {
    const lookup = createInboundSenderLookup(pool, 'curia');
    expect(await lookup(`${tag}-recent`)).toBe('sam@example.test');
    expect(await lookup(`${tag}-primary`)).toBe('sam@example.test');
    // Another inbox's message is not the one a reply without `account` answers.
    expect(await lookup(`${tag}-second`)).toBeNull();
    expect(await lookup(`${tag}-old`)).toBeNull();
    expect(await lookup(`${tag}-signal`)).toBeNull();
    expect(await lookup(`${tag}-missing`)).toBeNull();
  });
});
