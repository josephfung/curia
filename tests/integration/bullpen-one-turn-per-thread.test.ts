// #3009: in prod, ceo-inbox replied on a bullpen thread and posted a correction about 2 s
// later. Each post woke its own coordinator turn; both uploaded the same file to Drive and
// each trashed the other's copy. This replays the sequence through the real bus, dispatcher,
// coordinator runtime and Postgres-backed bullpen, and checks the turns never overlap.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { BullpenService } from '../../src/memory/bullpen.js';
import { BULLPEN_FOLLOW_UP_NOTE, BullpenDispatcher } from '../../src/dispatch/bullpen-dispatcher.js';
import { AgentRegistry } from '../../src/agents/agent-registry.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { EventBus } from '../../src/bus/bus.js';
import { createAgentDiscuss, type AgentTaskEvent } from '../../src/bus/events.js';
import { createLogger } from '../../src/logger.js';
import type { LLMProvider } from '../../src/agents/llm/provider.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('bullpen: one coordinator turn per thread (#3009)', () => {
  let pool: pg.Pool;
  let service: BullpenService;
  let guarded = false;
  const runId = randomUUID();

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    guarded = true;
    await pool.query('SELECT 1 FROM bullpen_threads LIMIT 0');
    service = BullpenService.createWithPostgres(pool, createLogger('error'));
  });

  afterAll(async () => {
    if (guarded) await pool.query('DELETE FROM bullpen_threads WHERE topic LIKE $1', [`${runId}%`]);
    await pool.end();
  });

  it('a reply and a correction seconds later give one coordinator turn at a time', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    bus.subscribe('agent.response', 'dispatch', () => {});
    const coordinatorTasks: AgentTaskEvent[] = [];
    bus.subscribe('agent.task', 'system', (event) => {
      const task = event as AgentTaskEvent;
      if (task.payload.agentId === 'coordinator') coordinatorTasks.push(task);
    });

    // Each coordinator turn makes one model call, held open until the test releases it.
    // Two calls open at once would be two overlapping turns.
    let open = 0;
    let maxOpen = 0;
    const releases: (() => void)[] = [];
    const provider: LLMProvider = {
      id: 'mock',
      chat: vi.fn(async () => {
        open++;
        maxOpen = Math.max(maxOpen, open);
        await new Promise<void>((resolve) => releases.push(resolve));
        open--;
        return {
          type: 'text' as const,
          content: 'Filed.',
          usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
          provenance: { requestedModel: 'mock-model', actualModel: 'mock-model', providerRequestId: 'msg_mock' },
        };
      }),
    };
    new AgentRuntime({
      agentId: 'coordinator',
      systemPrompt: 'You are the coordinator.',
      provider,
      resolvedModel: 'mock-model',
      bus,
      logger,
      bullpenService: service,
    }).register();

    const registry = new AgentRegistry();
    registry.register('coordinator', { role: 'coordinator', description: 'Coordinator' });
    registry.register('ceo-inbox', { role: 'specialist', description: 'Inbox' });
    new BullpenDispatcher(bus, logger, service, registry).register();

    const participants = ['coordinator', 'ceo-inbox'];
    const { thread } = await service.openThread(
      `${runId} — file the attachment`, 'coordinator', participants, 'Save the attachment to Drive', ['ceo-inbox'],
    );
    // As bullpen-reply does: persist, then publish without waiting for the woken turns.
    const reply = async (content: string): Promise<void> => {
      const message = await service.postMessage(thread.id, 'ceo-inbox', content, ['coordinator']);
      void bus.publish('agent', createAgentDiscuss({
        threadId: thread.id, messageId: message.id, topic: thread.topic, senderAgentId: 'ceo-inbox',
        participants, mentionedAgentIds: ['coordinator'], content, parentEventId: randomUUID(),
      }));
    };

    await reply('@coordinator The file is at /tmp/attachment.pdf');
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // The correction lands while the first turn is still running.
    await reply('@coordinator Correction: name it Q4-report.pdf');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(coordinatorTasks).toHaveLength(1);

    releases[0]!();
    // The first turn was shown the thread before the correction, so one follow-up wakes for it.
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(coordinatorTasks).toHaveLength(2);
    expect(coordinatorTasks[1]!.payload.content).toContain(BULLPEN_FOLLOW_UP_NOTE);

    releases[1]!();
    await vi.waitFor(() => expect(open).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(coordinatorTasks).toHaveLength(2);
    expect(maxOpen).toBe(1);
  });
});
