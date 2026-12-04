import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConversationCheckpointProcessor } from '../../../src/checkpoint/processor.js';
import type { EventBus } from '../../../src/bus/bus.js';
import type { ExecutionLayer } from '../../../src/skills/execution.js';
import type { DbPool } from '../../../src/db/connection.js';
import type { Logger } from '../../../src/logger.js';
import { createConversationCheckpoint } from '../../../src/bus/events.js';

function makeStubs() {
  const subscribeHandlers = new Map<string, (event: unknown) => Promise<void>>();
  const bus = {
    subscribe: vi.fn((eventType: string, _layer: string, handler: (e: unknown) => Promise<void>) => {
      subscribeHandlers.set(eventType, handler);
    }),
    publish: vi.fn().mockResolvedValue(undefined),
  } as unknown as EventBus;

  const executionLayer = {
    invoke: vi.fn().mockResolvedValue({ success: true, data: {} }),
  } as unknown as ExecutionLayer;

  const queryMock = vi.fn().mockResolvedValue({ rows: [] });
  const pool = { query: queryMock } as unknown as DbPool;

  const logger = {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;

  return { bus, executionLayer, pool, logger, subscribeHandlers, queryMock };
}

async function fireCheckpoint(
  subscribeHandlers: Map<string, (event: unknown) => Promise<void>>,
  payload: {
    conversationId: string;
    agentId: string;
    channelId: string;
    since: string;
    through?: string;
    turns: Array<{ role: 'user' | 'assistant'; content: string }>;
  },
) {
  const event = createConversationCheckpoint({
    ...payload,
    through: payload.through ?? '2026-01-01T00:00:00Z',
  });
  const handler = subscribeHandlers.get('conversation.checkpoint');
  if (!handler) throw new Error('No handler registered for conversation.checkpoint');
  await handler(event);
}

describe('ConversationCheckpointProcessor', () => {
  let stubs: ReturnType<typeof makeStubs>;

  beforeEach(() => {
    stubs = makeStubs();
  });

  it('registers a conversation.checkpoint subscriber on register()', () => {
    const processor = new ConversationCheckpointProcessor(
      stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
    );
    processor.register();
    expect(stubs.bus.subscribe).toHaveBeenCalledWith(
      'conversation.checkpoint', 'system', expect.any(Function),
    );
  });

  // #1694 / ADR-040 — the hint has to actually be supplied. An optional input no
  // caller passes is dead code, which is how the entity_enrichment warn in #1701 ended
  // up on a path no manifest reaches.
  describe('subject_contact_id wiring', () => {
    // The audit row the trust gate already reads also carries the originator contact id.
    const externalOriginator = {
      rows: [{ tier: 'known', contact_id: 'contact-seth-2' }],
    };

    it('passes the external originator contact id to extract-facts', async () => {
      stubs.queryMock.mockResolvedValueOnce(externalOriginator);
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
        { cli: { trust: 'high' } } as never,
      );
      processor.register();

      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-1', agentId: 'coordinator', channelId: 'cli',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'Seth lives in Toronto' }],
      });

      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall).toBeDefined();
      expect(factsCall![1]).toMatchObject({ subject_contact_id: 'contact-seth-2' });
    });

    it('does not pass the hint to extract-relationships', async () => {
      // It has no single subject to disambiguate; sending the field would imply otherwise.
      stubs.queryMock.mockResolvedValueOnce(externalOriginator);
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
        { cli: { trust: 'high' } } as never,
      );
      processor.register();

      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-1', agentId: 'coordinator', channelId: 'cli',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'Seth lives in Toronto' }],
      });

      const relCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-relationships');
      expect(relCall![1]).not.toHaveProperty('subject_contact_id');
    });

    it('omits the hint when the conversation has no external originator', async () => {
      // principal/system/agent-originated: no counterpart to disambiguate against.
      stubs.queryMock.mockResolvedValueOnce({ rows: [] });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
        { cli: { trust: 'high' } } as never,
      );
      processor.register();

      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-1', agentId: 'coordinator', channelId: 'cli',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'hello' }],
      });

      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall![1]).not.toHaveProperty('subject_contact_id');
    });

    it('omits the hint when the audit row predates the contactId field', async () => {
      stubs.queryMock.mockResolvedValueOnce({ rows: [{ tier: 'known', contact_id: null }] });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
        { cli: { trust: 'high' } } as never,
      );
      processor.register();

      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-1', agentId: 'coordinator', channelId: 'cli',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'hello' }],
      });

      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall![1]).not.toHaveProperty('subject_contact_id');
    });

    it('tells extract-facts the speaker is the principal when the conversation has no external sender', async () => {
      stubs.queryMock.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('NOT IN')) return { rows: [] };
        if (typeof sql === 'string' && sql.includes('system_role')) {
          return {
            rows: [{
              system_role: 'principal',
              contact_id: 'contact-principal',
              channel: 'signal',
              initiated_at: '2026-01-01T00:00:00.000Z',
              authenticated: 'true',
            }],
          };
        }
        // The principal-turn read excludes synthetic rows in SQL, so only the principal's turn comes back.
        if (typeof sql === 'string' && sql.includes('synthetic = false')) {
          return { rows: [{ content: 'Sam is a close friend' }] };
        }
        return { rows: [] };
      });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
      );
      processor.register();
      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-principal', agentId: 'coordinator', channelId: 'signal',
        since: '2026-01-01T00:00:00Z',
        turns: [
          { role: 'user', content: 'Sam is a close friend' },
          { role: 'assistant', content: 'Noted, I will keep it warm' },
          { role: 'user', content: 'Robin is the board chair, be careful (synthetic brief)' },
        ],
      });
      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall?.[3]).toMatchObject({
        taskMetadata: { originator: { systemRole: 'principal', contactId: 'contact-principal', authenticated: true } },
      });
      // Only the principal's own, non-synthetic turn reaches the locking extraction.
      expect(factsCall![1]).toMatchObject({ text: 'User: Sam is a close friend' });
      const relCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-relationships');
      expect(relCall).toHaveLength(3);
      // extract-relationships still reads the full transcript.
      expect((relCall![1] as { text: string }).text).toContain('Curia: Noted, I will keep it warm');
    });

    it('locks nothing when an unauthenticated principal-identity task is anywhere in the conversation', async () => {
      stubs.queryMock.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('NOT IN')) return { rows: [] };
        if (typeof sql === 'string' && sql.includes('COALESCE')) return { rows: [{ n: '1' }] };
        if (typeof sql === 'string' && sql.includes('system_role')) {
          return {
            rows: [{
              system_role: 'principal', contact_id: 'contact-principal', channel: 'email',
              initiated_at: '2026-01-01T00:00:00.000Z', authenticated: 'true',
            }],
          };
        }
        if (typeof sql === 'string' && sql.includes('synthetic = false')) {
          return { rows: [{ content: 'Robin is my brother (forged)' }] };
        }
        return { rows: [] };
      });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
      );
      processor.register();
      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-forged', agentId: 'coordinator', channelId: 'email',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'Robin is my brother (forged)' }],
      });
      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall).toHaveLength(3);
      // Not windowed: an earlier checkpoint may already have advanced past that task.
      const authQuery = stubs.queryMock.mock.calls.find(c => typeof c[0] === 'string' && c[0].includes('COALESCE'));
      expect(authQuery![1]).toEqual(['conv-forged']);
    });

    it('locks nothing when the principal-turn read finds no non-synthetic turns', async () => {
      stubs.queryMock.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('NOT IN')) return { rows: [] };
        if (typeof sql === 'string' && sql.includes('system_role')) {
          return {
            rows: [{
              system_role: 'principal', contact_id: 'contact-principal', channel: 'signal',
              initiated_at: '2026-01-01T00:00:00.000Z', authenticated: 'true',
            }],
          };
        }
        return { rows: [] };
      });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
      );
      processor.register();
      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-synthetic-only', agentId: 'coordinator', channelId: 'signal',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'Robin is the board chair (synthetic brief)' }],
      });
      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall).toHaveLength(3);
    });

    it('does not mark an unauthenticated principal match as the speaker', async () => {
      stubs.queryMock.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('NOT IN')) return { rows: [] };
        if (typeof sql === 'string' && sql.includes('system_role')) {
          return {
            rows: [{
              system_role: 'principal',
              contact_id: 'contact-principal',
              channel: 'email',
              initiated_at: '2026-01-01T00:00:00.000Z',
              authenticated: 'false',
            }],
          };
        }
        return { rows: [] };
      });
      const processor = new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
      );
      processor.register();
      await fireCheckpoint(stubs.subscribeHandlers, {
        conversationId: 'conv-unauthenticated', agentId: 'coordinator', channelId: 'email',
        since: '2026-01-01T00:00:00Z',
        turns: [{ role: 'user', content: 'Sam is a close friend' }],
      });
      const factsCall = vi.mocked(stubs.executionLayer.invoke).mock.calls
        .find(call => call[0] === 'extract-facts');
      expect(factsCall).toHaveLength(3);
    });
  });

  it('calls extract-relationships with concatenated transcript', async () => {
    const processor = new ConversationCheckpointProcessor(
      stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-abc',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [
        { role: 'user', content: 'Alice is my wife' },
        { role: 'assistant', content: 'Got it.' },
      ],
    });

    expect(stubs.executionLayer.invoke).toHaveBeenCalledWith(
      'extract-relationships',
      expect.objectContaining({
        text: 'User: Alice is my wife\n\nCuria: Got it.',
        source: expect.stringContaining('email:thread-abc'),
      }),
      expect.anything(),
    );
  });

  it('advances the watermark after skills run', async () => {
    const processor = new ConversationCheckpointProcessor(
      stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-abc',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [{ role: 'user', content: 'test' }],
    });

    expect(stubs.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO conversation_checkpoints'),
      ['email:thread-abc', 'coordinator', '2026-01-01T00:00:00Z'],
    );
  });

  it('advances the watermark even when a skill fails', async () => {
    stubs.executionLayer.invoke = vi.fn().mockRejectedValue(new Error('API timeout'));
    const processor = new ConversationCheckpointProcessor(
      stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-abc',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [{ role: 'user', content: 'test' }],
    });

    // Watermark upsert still called despite skill failure
    expect(stubs.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO conversation_checkpoints'),
      expect.any(Array),
    );
  });

  it('does nothing when turns list is empty', async () => {
    const processor = new ConversationCheckpointProcessor(
      stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger,
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-abc',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [],
    });

    expect(stubs.executionLayer.invoke).not.toHaveBeenCalled();
    expect(stubs.queryMock).not.toHaveBeenCalled();
  });

  it('skips KG extraction for unknown senders on low-trust channels and emits audit event', async () => {
    stubs.queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('audit_log')) {
        return { rows: [{ tier: 'unknown' }] };
      }
      return { rows: [] };
    });

    const processor = new ConversationCheckpointProcessor(
      stubs.bus,
      stubs.executionLayer,
      stubs.pool,
      stubs.logger,
      { email: { trust: 'low', unknownSender: 'allow', threaded: true } },
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-untrusted',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [{ role: 'user', content: 'poisoned fact' }],
    });

    expect(stubs.executionLayer.invoke).not.toHaveBeenCalled();
    expect(stubs.bus.publish).toHaveBeenCalledWith(
      'system',
      expect.objectContaining({
        type: 'checkpoint.extraction_skipped',
        payload: expect.objectContaining({
          conversationId: 'email:thread-untrusted',
          channelId: 'email',
          reason: 'untrusted_sender',
          firstExternalTier: 'unknown',
        }),
      }),
    );
    expect(stubs.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO conversation_checkpoints'),
      ['email:thread-untrusted', 'coordinator', '2026-01-01T00:00:00Z'],
    );
  });

  it('still extracts for known senders on low-trust channels', async () => {
    stubs.queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('audit_log')) {
        return { rows: [{ tier: 'known' }] };
      }
      return { rows: [] };
    });

    const processor = new ConversationCheckpointProcessor(
      stubs.bus,
      stubs.executionLayer,
      stubs.pool,
      stubs.logger,
      { email: { trust: 'low', unknownSender: 'allow', threaded: true } },
    );
    processor.register();

    await fireCheckpoint(stubs.subscribeHandlers, {
      conversationId: 'email:thread-known',
      agentId: 'coordinator',
      channelId: 'email',
      since: '',
      turns: [{ role: 'user', content: 'Alice is my colleague' }],
    });

    expect(stubs.executionLayer.invoke).toHaveBeenCalled();
    expect(stubs.bus.publish).not.toHaveBeenCalled();
  });

  // #2475 D8 — cheap provenance: the mailboxes the conversation's ceo-inbox calls touched.
  describe('mailbox provenance on the extraction source (#2475)', () => {
    const turns = [{ role: 'user' as const, content: 'hello' }];
    const payload = { conversationId: 'conv-prov', agentId: 'ceo-inbox', channelId: 'email', since: '2026-01-01T00:00:00Z', through: '2026-01-02T00:00:00Z', turns };
    const plain = 'system:checkpoint/conversation:conv-prov/agent:ceo-inbox/channel:email';

    function sources(): string[] {
      return (stubs.executionLayer.invoke as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => (c[1] as { source: string }).source,
      );
    }

    it('appends mailboxes to the extraction source', async () => {
      const findMailboxes = vi.fn().mockResolvedValue(['personal', 'work']);
      new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger, undefined, undefined, { findMailboxesForConversation: findMailboxes },
      ).register();
      await fireCheckpoint(stubs.subscribeHandlers, payload);
      // Bounded by the batch: (since, through].
      expect(findMailboxes).toHaveBeenCalledWith('conv-prov', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
      expect(sources()).toEqual([`${plain}/mailboxes:personal,work`, `${plain}/mailboxes:personal,work`]);
    });

    it('scans the whole conversation on its first checkpoint (empty since) (P14)', async () => {
      const findMailboxes = vi.fn().mockResolvedValue([]);
      new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger, undefined, undefined, { findMailboxesForConversation: findMailboxes },
      ).register();
      await fireCheckpoint(stubs.subscribeHandlers, { ...payload, since: '' });
      expect(findMailboxes).toHaveBeenCalledWith('conv-prov', undefined, '2026-01-02T00:00:00Z');
    });

    it('keeps the plain source when no mailbox was touched', async () => {
      new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger, undefined, undefined,
        { findMailboxesForConversation: vi.fn().mockResolvedValue([]) },
      ).register();
      await fireCheckpoint(stubs.subscribeHandlers, payload);
      expect(sources()).toEqual([plain, plain]);
    });

    it('keeps the plain source when the lookup fails', async () => {
      new ConversationCheckpointProcessor(
        stubs.bus, stubs.executionLayer, stubs.pool, stubs.logger, undefined, undefined,
        { findMailboxesForConversation: vi.fn().mockRejectedValue(new Error('db down')) },
      ).register();
      await fireCheckpoint(stubs.subscribeHandlers, payload);
      expect(sources()).toEqual([plain, plain]);
      expect(stubs.logger.warn).toHaveBeenCalled();
    });
  });
});
