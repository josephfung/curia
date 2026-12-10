// Recipient-aware drafting (#2753): the two fact keys, the block, the id
// collector, and the first-draft fill. Postgres persistence is the integration test.

import { describe, expect, it, vi } from 'vitest';
import type { Contact } from '../../../src/contacts/types.js';
import type { NylasMessage } from '../../../src/channels/email/nylas-client.js';
import { RecipientContextAssembler } from '../../../src/drafting/recipient-context.js';
import { sampleSentToContact } from '../../../src/drafting/sent-mail-sample.js';
import {
  collectRecipientContactIds,
  contactIdsInToolResult,
  RECIPIENT_ID_CANDIDATE_CAP,
  uuidsInBrief,
} from '../../../src/drafting/recipient-ids.js';
import {
  formatRecipientBlock,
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
import { createSilentLogger, type Logger } from '../../../src/logger.js';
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
    isOrganization: false,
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

function llm(note: string | 'hang', relationship: string | null = null): InfraLlmService & { prompts: string[] } {
  const prompts: string[] = [];
  const service = {
    prompts,
    scoped: () => ({
      classify: async () => ({ ok: true, text: 'yes' }),
      extract: async (prompt: string) => {
        prompts.push(prompt);
        if (note === 'hang') return new Promise(() => ({ ok: true, text: '' }));
        return { ok: true, text: JSON.stringify({ note, relationship }) };
      },
    }),
  };
  return service as unknown as InfraLlmService & { prompts: string[] };
}

describe('routeDraftingFactKey', () => {
  it('routes an attribute only when it already names a fixed key', () => {
    expect(routeDraftingFactKey('relationship_to_principal')).toBe(RELATIONSHIP_TO_PRINCIPAL);
    expect(routeDraftingFactKey('How Principal Writes')).toBe(HOW_PRINCIPAL_WRITES);
    expect(routeDraftingFactKey('how-principal-writes')).toBe(HOW_PRINCIPAL_WRITES);
  });

  it('leaves aliases, a job title and a preference alone', () => {
    expect(routeDraftingFactKey('relationship')).toBeNull();
    expect(routeDraftingFactKey('Relationship To Me')).toBeNull();
    expect(routeDraftingFactKey('how_i_write')).toBeNull();
    expect(routeDraftingFactKey('job_title')).toBeNull();
    expect(routeDraftingFactKey('dietary_preference')).toBeNull();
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
  it('keeps the collected order and tells the model not to quote the block', () => {
    const built = formatRecipientBlock([
      view({ contactId: SAM, displayName: 'Sam Lee', relationship: 'a close friend', howTheyWrite: 'Hi Sam' }),
      view({ contactId: ROBIN, displayName: 'Robin Adey', relationship: 'board chair', title: 'Partner', organization: 'Northwind' }),
    ]);
    expect(built?.contactIds).toEqual([SAM, ROBIN]);
    const block = built?.block;
    expect(block).toContain('## Recipient context');
    expect(block).toContain('Never quote or paraphrase');
    expect(block).toContain('from the thread itself');
    expect(block).toContain('Only where both leave you unsure, write professional-warm');
    expect(block).toContain('write for the one who needs the most care');
    expect(block!.indexOf('Sam Lee')).toBeLessThan(block!.indexOf('Robin Adey'));
    expect(block).not.toContain('most guarded');
    expect(block).toContain('Title: Partner');
    expect(block).toContain('Organisation: Northwind');
  });

  it('tells the model an organisation inbox takes its tone from the people the thread names', () => {
    const block = formatRecipientBlock([
      view({ contactId: SAM, displayName: 'Sam Lee' }),
      view({ contactId: ROBIN, displayName: 'Foundation Events', isOrganization: true, organization: 'Foundation' }),
    ])?.block;
    const orgSection = block!.slice(block!.indexOf('### Foundation Events'));
    const personSection = block!.slice(block!.indexOf('### Sam Lee'), block!.indexOf('### Foundation Events'));
    expect(orgSection).toContain('An organisation: write to the people the thread names');
    expect(personSection).not.toContain('An organisation');
  });

  it('stays within the character cap and names only the recipients it kept', () => {
    const views = Array.from({ length: 6 }, (_, i) => view({
      contactId: `00000000-0000-4000-8000-00000000000${i}`,
      displayName: `Person ${i}`,
      relationship: 'x'.repeat(400),
      howTheyWrite: 'y'.repeat(500),
      connections: ['outbound knows'.repeat(10)],
    }));
    const built = formatRecipientBlock(views);
    expect(built).not.toBeNull();
    expect(built!.block.length).toBeLessThanOrEqual(RECIPIENT_BLOCK_CHAR_CAP);
    expect(built!.contactIds.length).toBeLessThan(views.length);
    for (const [i, id] of built!.contactIds.entries()) {
      expect(id).toBe(views[i]!.contactId);
      expect(built!.block).toContain(`### Person ${i}`);
    }
    expect(built!.block).not.toContain(`### Person ${views.length - 1}`);
  });
});

describe('collectRecipientContactIds', () => {
  it('takes the sender, then To and Cc, and skips bare ids and the principal', () => {
    const noise = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const cc = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const ids = collectRecipientContactIds({
      principalContactId: PRINCIPAL,
      senderContactId: SAM,
      toolInputs: [{ to: `${ROBIN}#work`, cc: `not-a-person, ${cc}, ${PRINCIPAL}`, subject: noise }],
    });
    expect(ids).toEqual([SAM, ROBIN, cc]);
    expect(ids).not.toContain(PRINCIPAL);
    expect(ids).not.toContain(noise);
    expect(ids.length).toBeLessThanOrEqual(RECIPIENT_ID_CANDIDATE_CAP);
  });

  it('puts the latest tool call\'s recipients first, To before Cc, earlier calls after', () => {
    const earlier = Array.from({ length: 6 }, (_, i) => ({ to: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    const ids = collectRecipientContactIds({ toolInputs: [...earlier, { to: ROBIN, cc: SAM }], limit: 6 });
    expect(ids.slice(0, 2)).toEqual([ROBIN, SAM]);
    expect(ids[2]).toBe(earlier[5]!.to);
    expect(ids).toHaveLength(6);
  });

  it('ranks context ids after every recipient source (#2881)', () => {
    const looked = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const ids = collectRecipientContactIds({
      senderContactId: SAM,
      toolInputs: [{ to: ROBIN }],
      contextIds: [looked, ROBIN, PRINCIPAL],
      principalContactId: PRINCIPAL,
    });
    expect(ids).toEqual([SAM, ROBIN, looked]);
  });
});

describe('contactIdsInToolResult (#2881)', () => {
  it.each([
    ['delegate', { response: `See ${ROBIN}.`, resolvedContactIds: [SAM.toUpperCase(), 'not-an-id'] }, [SAM]],
    ['delegate', { response: 'Done.', lookedUpContactIds: [ROBIN] }, [ROBIN]],
    ['contact-lookup', { contacts: [{ contact_id: SAM, kg_node_id: ROBIN }], count: 1 }, [SAM]],
    ['contact-create', { contact_id: SAM, display_name: 'Sam' }, [SAM]],
    ['entity-context', { entities: [{ entityId: ROBIN, contact: { contactId: SAM } }], nodeless: [{ inputId: ROBIN, contactId: ROBIN }], unresolved: [] }, [SAM, ROBIN]],
    // Any other tool's result is free text, even when it carries a contact-shaped field.
    ['email-read', { contact_id: SAM, resolvedContactIds: [SAM] }, []],
    ['contact-lookup', [SAM], []],
  ])('%s', (tool, data, expected) => {
    expect(contactIdsInToolResult(tool, data)).toEqual(expected);
  });
});

describe('uuidsInBrief (#2881)', () => {
  it('takes each id in the brief once, lowercased, in order', () => {
    expect(uuidsInBrief(`Draft to Sam — contact ID ${SAM.toUpperCase()}, cc ${ROBIN}. Again: ${SAM}.`)).toEqual([SAM, ROBIN]);
    expect(uuidsInBrief('No ids here.')).toEqual([]);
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
    const model = llm('Opens with Hi Sam and stays short.', 'a close friend from school');
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async (id) => (id === SAM ? sam : undefined) },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      infraLlm: model,
      mailboxes: box.api,
      timezone: 'America/Toronto',
      now: () => new Date('2026-12-02T18:00:00Z'),
    });

    const first = (await assembler.blockFor([SAM]))?.block;
    expect(first).toContain('Opens with Hi Sam and stays short.');
    expect(first).toContain('a close friend from school');
    expect(model.prompts[0]).toContain('do not infer closeness from job titles');
    expect(model.prompts[0]).toContain('a close friend from school');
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

    const second = (await assembler.blockFor([SAM]))?.block;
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
    const block = (await assembler.blockFor([SAM]))?.block;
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
    const block = (await assembler.blockFor([SAM]))?.block;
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
    const timed = (await slow.blockFor([SAM]))?.block;
    expect(timed).toContain('(no note yet)');
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES)).toBeNull();

    const again = (await slow.blockFor([SAM]))?.block;
    expect(again).toContain('(no note yet)');
    expect(hanging.client.listMessages).toHaveBeenCalledTimes(1);
  });

  it('does not wait on a mailbox when the refresh is mid-turn', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Avery', properties: {}, source: 'test' });
    const avery = contact({
      id: SAM,
      displayName: 'Avery Chen',
      kgNodeId: entity.id,
      primaryEmail: 'avery@example.com',
    });
    const hanging = mailboxes('hang');
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => avery },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      mailboxes: hanging.api,
      sampleTimeoutMs: 2_000,
    });
    const started = Date.now();
    const block = (await assembler.blockFor([SAM], {}, { fill: 'background' }))?.block;
    expect(Date.now() - started).toBeLessThan(200);
    expect(block).toContain('Avery Chen');
    expect(block).toContain('(no note yet)');
    expect(readDraftingFact(await entityMemory.getFacts(entity.id), HOW_PRINCIPAL_WRITES)).toBeNull();
  });

  it('clears only the fill\'s own rate-limit key, and bumps the revision, when a background fill settles', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Avery', properties: {}, source: 'test' });
    const avery = contact({ id: SAM, displayName: 'Avery Chen', kgNodeId: entity.id, primaryEmail: 'avery@example.com' });
    const reset = vi.spyOn(entityMemory, 'resetRateLimit');
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => avery },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      mailboxes: mailboxes([]).api,
    });
    await assembler.blockFor([SAM], { agentId: 'coordinator', taskId: 'task-1', channelId: 'email' }, { fill: 'background' });
    await vi.waitFor(() => expect(reset).toHaveBeenCalledWith('agent:coordinator/task:task-1/channel:email/fill:recipient-context'));
    expect(reset).not.toHaveBeenCalledWith('agent:coordinator/task:task-1/channel:email');
    expect(assembler.revision()).toBe(1);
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
    const block = (await assembler.blockFor([SAM]))?.block;
    expect(block).toContain('nickname only');
    expect(box.client.listMessages).not.toHaveBeenCalled();
  });

  it('renders title and organisation when there is no knowledge graph, and does not search or call a model', async () => {
    const listMessages = vi.fn();
    const extract = vi.fn();
    const info = vi.fn();
    const warn = vi.fn();
    const logger = { info, warn, error: vi.fn(), debug: vi.fn(), fatal: vi.fn(), trace: vi.fn(), child: vi.fn() } as unknown as Logger;
    const assembler = new RecipientContextAssembler({
      contactService: {
        getContact: async () => contact({
          id: SAM,
          displayName: 'Sam Lee',
          title: 'Partner',
          organization: 'Northwind',
          primaryEmail: 'sam@example.com',
          role: 'Investor',
          inboundMessageCount: 4,
          outboundMessageCount: 2,
        }),
      },
      principalContactId: null,
      logger,
      infraLlm: { scoped: () => ({ classify: async () => ({ ok: true, text: '' }), extract }) } as unknown as InfraLlmService,
      mailboxes: {
        list: async () => [{ id: 'mb', label: 'Work', address: 'p@example.com', isDefault: true, triageStartAt: null }],
        gatewayClient: async () => ({
          listFolders: async () => [{ id: 'sent', name: 'Sent', attributes: ['\\Sent'] }],
          listMessages,
        }),
      } as unknown as MailboxApi,
    });
    const block = (await assembler.blockFor([SAM]))?.block;
    expect(block).toContain('Title: Partner');
    expect(block).toContain('Organisation: Northwind');
    expect(block).toContain('Role: Investor');
    expect(block).toContain('4 in, 2 out');
    expect(block).toContain('Relationship to the principal: (not stated)');
    expect(block).toContain('How the principal writes to them: (no note yet)');
    expect(listMessages).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    await assembler.blockFor([SAM]);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('backs off when the writing note is not stored, and counts the write on the task', async () => {
    const entityMemory = memory();
    const { entity } = await entityMemory.createEntity({ type: 'person', label: 'Sam Lee', properties: {}, source: 'test' });
    const storeFact = vi.spyOn(entityMemory, 'storeFact').mockResolvedValue({
      stored: false,
      action: 'rate_limited',
      reason: 'cap',
    });
    const sam = contact({ id: SAM, displayName: 'Sam Lee', kgNodeId: entity.id, primaryEmail: 'sam@example.com' });
    const box = mailboxes([message('sam@example.com', 'Hi Sam')]);
    const assembler = new RecipientContextAssembler({
      contactService: { getContact: async () => sam },
      entityMemory,
      principalContactId: null,
      logger: createSilentLogger(),
      infraLlm: llm('Opens with Hi Sam.'),
      mailboxes: box.api,
    });
    await assembler.blockFor([SAM], { agentId: 'coordinator', taskId: 'task-1', channelId: 'signal' });
    await assembler.blockFor([SAM], { agentId: 'coordinator', taskId: 'task-1', channelId: 'signal' });
    expect(box.client.listMessages).toHaveBeenCalledTimes(1);
    expect(storeFact).toHaveBeenCalledWith(expect.objectContaining({
      source: 'agent:coordinator/task:task-1/channel:signal/fill:recipient-context',
    }));
  });
});

describe('sampleSentToContact', () => {
  function twoMailboxes(
    first: NylasMessage[] | 'throw',
    second: NylasMessage[] | 'throw',
  ): MailboxApi {
    const clients = [first, second].map((messages) => ({
      listFolders: async () => [{ id: 'sent', name: 'Sent', attributes: ['\\Sent'] }],
      listMessages: async () => {
        if (messages === 'throw') throw new Error('grant down');
        return messages;
      },
    }));
    return {
      list: async () => [
        { id: 'personal', label: 'Personal', address: 'p@example.com', isDefault: false, triageStartAt: null },
        { id: 'work', label: 'Work', address: 'p@example.com', isDefault: true, triageStartAt: null },
      ],
      gatewayClient: async (id: string) => clients[id === 'work' ? 1 : 0]!,
    } as unknown as MailboxApi;
  }

  it('does not report an empty sample when one mailbox could not be read', async () => {
    const result = await sampleSentToContact(
      twoMailboxes([], 'throw'),
      'sam@example.com',
      createSilentLogger(),
    );
    expect(result).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('keeps mail from the mailbox that could be read', async () => {
    const result = await sampleSentToContact(
      twoMailboxes('throw', [message('sam@example.com', 'Hi Sam')]),
      'sam@example.com',
      createSilentLogger(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.excerpts).toHaveLength(1);
  });
});
