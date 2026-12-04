// The first-draft fill persists on Postgres and the next block reads it (#2753).
// Skips when DATABASE_URL is unset. Refuses any database other than curia_test.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { ContactService } from '../../src/contacts/contact-service.js';
import { KnowledgeGraphStore } from '../../src/memory/knowledge-graph.js';
import { EmbeddingService } from '../../src/memory/embedding.js';
import { EntityMemory } from '../../src/memory/entity-memory.js';
import { MemoryValidator } from '../../src/memory/validation.js';
import { createSilentLogger } from '../../src/logger.js';
import { RecipientContextAssembler } from '../../src/drafting/recipient-context.js';
import { HOW_PRINCIPAL_WRITES, readDraftingFact } from '../../src/drafting/recipient-keys.js';
import type { InfraLlmService } from '../../src/skills/infra-llm.js';
import type { SkillPrincipalMailboxes } from '../../src/principal-mailboxes/service.js';
import type { NylasMessage } from '../../src/channels/email/nylas-client.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const { Pool } = pg;
const DATABASE_URL = process.env['DATABASE_URL'];
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('recipient drafting fill (#2753)', () => {
  let pool: pg.Pool;
  let entityMemory: EntityMemory;
  let onTestDb = false;
  const contactIds: string[] = [];
  const nodeIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    onTestDb = true;
    const logger = createSilentLogger();
    const embedding = EmbeddingService.createForTesting();
    const store = KnowledgeGraphStore.createWithPostgres(pool, embedding, logger);
    entityMemory = new EntityMemory(store, new MemoryValidator(store, embedding), embedding, logger);
  });

  afterAll(async () => {
    try {
      if (!onTestDb) return;
      if (contactIds.length > 0) {
        await pool.query(`DELETE FROM contacts WHERE id = ANY($1::uuid[])`, [contactIds]);
      }
      if (nodeIds.length > 0) {
        await pool.query(
          `DELETE FROM kg_nodes WHERE id = ANY($1::uuid[]) OR id IN (
             SELECT target_node_id FROM kg_edges WHERE source_node_id = ANY($1::uuid[])
           )`,
          [nodeIds],
        );
      }
    } finally {
      await pool?.end();
    }
  });

  it('writes how_principal_writes once and the next assembler reads it without searching again', async () => {
    const logger = createSilentLogger();
    const contacts = ContactService.createWithPostgres(pool, entityMemory, logger);
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const email = `sam.${runId}@example.test`;
    const created = await contacts.createContact({
      displayName: `Sam Fill ${runId}`,
      source: 'ceo_stated',
      tier: 'known',
      primaryEmail: email,
      title: 'Partner',
    });
    contactIds.push(created.id);
    if (created.kgNodeId) nodeIds.push(created.kgNodeId);

    let searches = 0;
    const message: NylasMessage = {
      id: 'm1',
      threadId: 't1',
      subject: 'Dinner',
      from: [{ email: 'principal@example.com' }],
      to: [{ email }],
      cc: [],
      bcc: [],
      body: 'Hi Sam, thanks for dinner.',
      snippet: 'Hi Sam',
      date: 1_700_000_000,
      unread: false,
      folders: ['sent'],
      attachments: [],
    };
    const mailboxes = {
      list: async () => [{ id: 'mb', label: 'Work', address: 'principal@example.com', isDefault: true, triageStartAt: null }],
      gatewayClient: async () => ({
        listFolders: async () => [{ id: 'sent', name: 'Sent', attributes: ['\\Sent'] }],
        listMessages: async () => {
          searches += 1;
          if (searches > 1) throw new Error('second search');
          return [message];
        },
      }),
    } as unknown as Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;
    const infraLlm = {
      scoped: () => ({
        classify: async () => ({ ok: true, text: 'yes' }),
        extract: async () => ({ ok: true, text: '{"note":"Opens with Hi Sam."}' }),
      }),
    } as unknown as InfraLlmService;

    const first = new RecipientContextAssembler({
      contactService: contacts,
      entityMemory,
      principalContactId: null,
      logger,
      infraLlm,
      mailboxes,
      timezone: 'America/Toronto',
    });
    const block = (await first.blockFor([created.id]))?.block;
    expect(block).toContain('Opens with Hi Sam.');
    expect(searches).toBe(1);
    const stored = readDraftingFact(await entityMemory.getFacts(created.kgNodeId!), HOW_PRINCIPAL_WRITES);
    expect(stored?.value).toBe('Opens with Hi Sam.');
    if (created.kgNodeId) {
      for (const fact of await entityMemory.getFacts(created.kgNodeId)) nodeIds.push(fact.id);
    }

    const second = new RecipientContextAssembler({
      contactService: contacts,
      entityMemory,
      principalContactId: null,
      logger,
      infraLlm,
      mailboxes,
    });
    const again = (await second.blockFor([created.id]))?.block;
    expect(again).toContain('Opens with Hi Sam.');
    expect(searches).toBe(1);
  });
});
