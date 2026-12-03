// Recipient-aware drafting (#2753): the two fact keys, the block, the id
// collector, and the first-draft fill. Postgres persistence is the integration test.

import { describe, expect, it, vi } from 'vitest';
import type { Contact } from '../../../src/contacts/types.js';
import type { NylasMessage } from '../../../src/channels/email/nylas-client.js';
import { RecipientContextAssembler } from '../../../src/drafting/recipient-context.js';
import {
  collectRecipientContactIds,
  RECIPIENT_ID_CANDIDATE_CAP,
} from '../../../src/drafting/recipient-ids.js';
import {
  formatRecipientBlock,
  guardRank,
  RECIPIENT_BLOCK_CHAR_CAP,
  type RecipientView,
} from '../../../src/drafting/recipient-block.js';
import {
  HOW_PRINCIPAL_WRITES,
  NO_PRIOR_MAIL_PREFIX,
  RELATIONSHIP_TO_PRINCIPAL,
  readDraftingFact,
  routeDraftingFactKey,
  writeDraftingFact,
} from '../../../src/drafting/recipient-keys.js';
import { createSilentLogger } from '../../../src/logger.js';
import { EmbeddingService } from '../../../src/memory/embedding.js';
import { EntityMemory } from '../../../src/memory/entity-memory.js';
import { KnowledgeGraphStore } from '../../../src/memory/knowledge-graph.js';
import { MemoryValidator } from '../../../src/memory/validation.js';
import type { InfraLlmService } from '../../../src/skills/infra-llm.js';
import type { SkillPrincipalMailboxes } from '../../../src/principal-mailboxes/service.js';

type MailboxApi = Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;

const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SAM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROBIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function memory(): EntityMemory {
  const embedding = EmbeddingService.createForTesting();
  const store = KnowledgeGraphStore.createInMemory(embedding);
  return new EntityMemory(store, new MemoryValidator(store, embedding), embedding, createSilentLogger());
}

function contact(overrides: Partial<Contact> & Pick<Contact, 'id' | 'displayName'>): Contact {
  return {
    kgNodeId: null,
    role: null,
    systemRole: null,
    tier: 'known',
    kind: 'person',
    contactConfidence: 1,
    lastSeenAt: null,
    inboundMessageCount: 3,
    outboundMessageCount: 5,
    notes: null,
    preferredName: null,
    title: null,
    organization: null,
    primaryEmail: null,
    primaryPhone: null,
    timezone: null,
    locale: null,
    location: null,
    pronouns: null,
    linkedinUrl: null,
    bio: null,
    birthday: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function view(overrides: Partial<RecipientView> & Pick<RecipientView, 'contactId' | 'displayName'>): RecipientView {
  return {
    title: null,
    organization: null,
    role: null,
    relationship: null,
    howTheyWrite: null,
    inboundCount: 0,
    outboundCount: 0,
    connections: [],
    ...overrides,
  };
}

function message(email: string, body: string): NylasMessage {
  return {
    id: `m-${body.length}`,
    threadId: 't1',
    subject: 'Hello',
    from: [{ email: 'principal@example.com' }],
    to: [{ email }],
    cc: [],
    bcc: [],
    body,
    snippet: body,
    date: 1_700_000_000,
    unread: false,
    folders: ['sent'],
    attachments: [],
  };
}

function mailboxes(messages: NylasMessage[] | 'hang' | 'throw'): {
  client: { listMessages: ReturnType<typeof vi.fn> };
  api: MailboxApi;
} {
  const listMessages = vi.fn(async () => {
    if (messages === 'hang') return new Promise<NylasMessage[]>(() => {});
    if (messages === 'throw') throw new Error('grant down');
    return messages;
  });
  return {
    client: { listMessages },
    api: {
      list: async () => [{ id: 'mb-1', label: 'Work', address: 'principal@example.com', isDefault: true, triageStartAt: null }],
      gatewayClient: async () => ({
        listFolders: async () => [{ id: 'sent', name: 'Sent', attributes: ['\\Sent'] }],
        listMessages,
      }),
    } as unknown as MailboxApi,
  };
}

function llm(note: string | 'hang'): InfraLlmService {
  return {
    scoped: () => ({
      classify: async () => ({ ok: true, text: 'yes' }),
      extract: async () => {
        if (note === 'hang') return new Promise(() => ({ ok: true, text: '' }));
        return { ok: true, text: JSON.stringify({ note }) };
      },
    }),
  } as unknown as InfraLlmService;
}

describe('routeDraftingFactKey', () => {
  it('routes a relationship statement and a writing note onto the fixed keys', () => {
    expect(routeDraftingFactKey('relationship', 'a close friend')).toBe(RELATIONSHIP_TO_PRINCIPAL);
    expect(routeDraftingFactKey('Relationship To Me', 'family')).toBe(RELATIONSHIP_TO_PRINCIPAL);
    expect(routeDraftingFactKey('how_principal_writes', 'Hi Sam')).toBe(HOW_PRINCIPAL_WRITES);
    expect(routeDraftingFactKey('how_i_write', 'short, no sign-off')).toBe(HOW_PRINCIPAL_WRITES);
  });

  it('leaves a job title and a preference alone', () => {
    expect(routeDraftingFactKey('job_title', 'Director')).toBeNull();
    expect(routeDraftingFactKey('dietary_preference', 'vegetarian')).toBeNull();
    expect(routeDraftingFactKey('home_city', 'Toronto')).toBeNull();
  });
});

describe('writeDraftingFact', () => {
  it('does not let inference replace a fact the principal stated', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Sam', properties: {}, source: 'test' });
    const stated = await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: HOW_PRINCIPAL_WRITES,
      value: 'Opens with Hi Sam.',
      statedByPrincipal: true,
      source: 'system:extract-facts',
    });
    expect(stated).toEqual({ written: true });

    const inferred = await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: HOW_PRINCIPAL_WRITES,
      value: 'Opens with Dear Sam.',
      statedByPrincipal: false,
      source: 'system:voice-learn',
    });
    expect(inferred).toEqual({ written: false, reason: 'principal-stated' });

    const facts = await entityMemory.getFacts(entity.id);
    expect(readDraftingFact(facts, HOW_PRINCIPAL_WRITES)).toMatchObject({
      value: 'Opens with Hi Sam.',
      statedByPrincipal: true,
    });

    const again = await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: HOW_PRINCIPAL_WRITES,
      value: 'Opens with Hey Sam.',
      statedByPrincipal: true,
      source: 'system:extract-facts',
    });
    expect(again).toEqual({ written: true });
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES)?.value).toBe('Opens with Hey Sam.');
  });

  it('locks relationship_to_principal the same way', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Robin', properties: {}, source: 'test' });
    await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: RELATIONSHIP_TO_PRINCIPAL,
      value: 'board chair',
      statedByPrincipal: true,
      source: 'system:extract-facts',
    });
    const inferred = await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: RELATIONSHIP_TO_PRINCIPAL,
      value: 'a friend',
      statedByPrincipal: false,
      source: 'system:recipient-context',
    });
    expect(inferred.written).toBe(false);
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), RELATIONSHIP_TO_PRINCIPAL)?.value).toBe('board chair');
  });
});

describe('formatRecipientBlock', () => {
  it('lists the most guarded recipient first and tells the model not to quote the block', () => {
    const block = formatRecipientBlock([
      view({ contactId: SAM, displayName: 'Sam Lee', relationship: 'a close friend', howTheyWrite: 'Hi Sam' }),
      view({ contactId: ROBIN, displayName: 'Robin Adey', relationship: 'board chair', title: 'Partner', organization: 'Northwind' }),
    ]);
    expect(block).toContain('## Recipient context');
    expect(block).toContain('Never quote or paraphrase');
    expect(block!.indexOf('Robin Adey')).toBeLessThan(block!.indexOf('Sam Lee'));
    expect(block).toContain('(most guarded — sets the tone)');
    expect(block).toContain('Title: Partner');
    expect(block).toContain('Organisation: Northwind');
    expect(guardRank(view({ contactId: ROBIN, displayName: 'Robin', relationship: 'board chair' })))
      .toBeGreaterThan(guardRank(view({ contactId: SAM, displayName: 'Sam', relationship: 'a close friend' })));
  });

  it('stays within the character cap', () => {
    const views = Array.from({ length: 6 }, (_, i) => view({
      contactId: `00000000-0000-4000-8000-00000000000${i}`,
      displayName: `Person ${i}`,
      relationship: 'x'.repeat(400),
      howTheyWrite: 'y'.repeat(500),
      connections: ['outbound knows'.repeat(10)],
    }));
    const block = formatRecipientBlock(views);
    expect(block).not.toBeNull();
    expect(block!.length).toBeLessThanOrEqual(RECIPIENT_BLOCK_CHAR_CAP);
  });
});

describe('collectRecipientContactIds', () => {
  it('takes the sender and resolved entities before bare ids, and skips the principal', () => {
    const resolved = `<resolved_entities><contact id="${ROBIN}" name="Robin" /></resolved_entities>`;
    const ids = collectRecipientContactIds(
      [`noise ${SAM}`, resolved],
      { principalContactId: PRINCIPAL, senderContactId: SAM },
    );
    expect(ids[0]).toBe(SAM);
    expect(ids).toContain(ROBIN);
    expect(ids).not.toContain(PRINCIPAL);
    expect(ids.length).toBeLessThanOrEqual(RECIPIENT_ID_CANDIDATE_CAP);
  });
});

describe('RecipientContextAssembler', () => {
  it('fills both keys from one page of sent mail and does not search again', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Sam Lee', properties: {}, source: 'test' });
    await entityMemory.storeFact({
      entityNodeId: entity.id,
      label: 'note: a close friend from school',
      properties: { attribute: 'note', value: 'a close friend from school' },
      source: 'test',
    });
    const sam = contact({
      id: SAM,
      displayName: 'Sam Lee',
      kgNodeId: entity.id,
      primaryEmail: 'sam@example.com',
      title: 'Partner',
      role: 'Partner',
    });
    const box = mailboxes([message('sam@example.com', '<p>Hi Sam, thanks for dinner.</p>')]);
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async (id) => (id === SAM ? sam : undefined) },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      infraLlm: llm('Opens with Hi Sam and stays short.'),
      mailboxes: box.api,
      timezone: 'America/Toronto',
      now: () => new Date('2026-12-02T18:00:00Z'),
    });

    const first = await assembler.blockFor([SAM]);
    expect(first).toContain('Opens with Hi Sam and stays short.');
    expect(first).toContain('a close friend from school');
    expect(box.client.listMessages).toHaveBeenCalledTimes(1);
    expect(box.client.listMessages).toHaveBeenCalledWith(expect.objectContaining({
      anyEmail: 'sam@example.com',
      limit: 20,
      folders: ['sent'],
    }));

    const facts = await entityMemory.getFacts(entity.id);
    expect(readDraftingFact(facts, HOW_PRINCIPAL_WRITES)?.value).toBe('Opens with Hi Sam and stays short.');
    expect(readDraftingFact(facts, RELATIONSHIP_TO_PRINCIPAL)?.value).toContain('close friend');
    expect(facts.some((fact) => fact.label.startsWith('note:'))).toBe(true);

    const second = await assembler.blockFor([SAM]);
    expect(second).toContain('Opens with Hi Sam and stays short.');
    expect(box.client.listMessages).toHaveBeenCalledTimes(1);
  });

  it('writes a no-history marker when the page is empty', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Avery', properties: {}, source: 'test' });
    const avery = contact({
      id: SAM,
      displayName: 'Avery Chen',
      kgNodeId: entity.id,
      primaryEmail: 'avery@example.com',
      title: 'General Counsel',
    });
    const box = mailboxes([]);
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => avery },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      mailboxes: box.api,
      timezone: 'America/Toronto',
      now: () => new Date('2026-12-02T18:00:00Z'),
    });
    const block = await assembler.blockFor([SAM]);
    expect(block).toContain(`${NO_PRIOR_MAIL_PREFIX}2026-12-02)`);
    const note = readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES);
    expect(note?.value).toBe(`${NO_PRIOR_MAIL_PREFIX}2026-12-02)`);
    expect(note?.sentSampleCount).toBe(0);
  });

  it('does not write a marker when the mailbox cannot be read or the pass times out', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Avery', properties: {}, source: 'test' });
    const avery = contact({
      id: SAM,
      displayName: 'Avery Chen',
      kgNodeId: entity.id,
      primaryEmail: 'avery@example.com',
    });
    const unread = mailboxes('throw');
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => avery },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      mailboxes: unread.api,
    });
    const block = await assembler.blockFor([SAM]);
    expect(block).toContain('(no note yet)');
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES)).toBeNull();

    const hanging = mailboxes('hang');
    const slow = new RecipientContextAssembler({
      contactService: { getContact: async () => avery },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      mailboxes: hanging.api,
      sampleTimeoutMs: 30,
    });
    const timed = await slow.blockFor([SAM]);
    expect(timed).toContain('(no note yet)');
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES)).toBeNull();
  });

  it('does not overwrite a principal-stated writing note from sent mail', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Sam', properties: {}, source: 'test' });
    await writeDraftingFact(entityMemory, {
      entityNodeId: entity.id,
      key: HOW_PRINCIPAL_WRITES,
      value: 'The principal said: nickname only.',
      statedByPrincipal: true,
      source: 'system:extract-facts',
    });
    const sam = contact({
      id: SAM,
      displayName: 'Sam Lee',
      kgNodeId: entity.id,
      primaryEmail: 'sam@example.com',
    });
    const box = mailboxes([message('sam@example.com', 'Dear Sam,')]);
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => sam },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      infraLlm: llm('Opens with Dear Sam.'),
      mailboxes: box.api,
    });
    const block = await assembler.blockFor([SAM]);
    expect(block).toContain('nickname only');
    expect(box.client.listMessages).not.toHaveBeenCalled();
  });
});
