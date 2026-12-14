import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { BULLPEN_PENDING_WINDOW_MINUTES, BullpenService } from '../../src/memory/bullpen.js';
import { createLogger } from '../../src/logger.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { EventBus } from '../../src/bus/bus.js';
import { createAgentTask } from '../../src/bus/events.js';
import type { LLMProvider } from '../../src/agents/llm/provider.js';
import type { ExecutionLayer } from '../../src/skills/execution.js';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL;
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('BullpenService integration (Postgres)', () => {
  let pool: pg.Pool;
  let service: BullpenService;
  // Per-run ID ensures concurrent test runs don't clobber each other's rows
  let runId: string;

  beforeAll(async () => {
    runId = randomUUID();
    pool = new Pool({ connectionString: DATABASE_URL });
    await pool.query('SELECT 1 FROM bullpen_threads LIMIT 0');
    const logger = createLogger('error');
    service = BullpenService.createWithPostgres(pool, logger);
  });

  afterAll(async () => {
    // Delete only rows created by this run, scoped by the runId topic prefix.
    // ON DELETE CASCADE handles bullpen_messages automatically.
    await pool.query(
      `DELETE FROM bullpen_threads WHERE topic LIKE $1`,
      [`${runId}%`],
    );
    await pool.end();
  });

  // #2969: the dispatcher reads the task a thread serves from the stored row.
  it('persists the task a thread serves', async () => {
    const taskId = randomUUID();
    const { thread } = await service.openThread(
      `${runId} — Task thread`, 'coordinator', ['coordinator', 'ceo-inbox'], 'Draft it', ['ceo-inbox'],
      undefined, undefined, taskId,
    );
    expect((await service.getThread(thread.id))?.thread.taskId).toBe(taskId);
  });

  it('opens a thread and persists to Postgres', async () => {
    const { thread, message } = await service.openThread(
      `${runId} — Integration test thread`,
      'coordinator',
      ['coordinator', 'agent-b'],
      'Hello agent-b',
      ['agent-b'],
    );
    const fetched = await service.getThread(thread.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.thread.topic).toBe(`${runId} — Integration test thread`);
    expect(fetched!.messages).toHaveLength(1);
    expect(fetched!.messages[0]!.id).toBe(message.id);
  });

  it('postMessage increments message_count and updates last_message_at', async () => {
    const { thread } = await service.openThread(`${runId} — Count test`, 'coordinator', ['coordinator', 'agent-b'], 'Msg 1', []);
    const before = await service.getThread(thread.id);
    await service.postMessage(thread.id, 'agent-b', 'Msg 2', []);
    const after = await service.getThread(thread.id);
    expect(after!.thread.messageCount).toBe(before!.thread.messageCount + 1);
    expect(after!.thread.lastMessageAt!.getTime()).toBeGreaterThanOrEqual(before!.thread.lastMessageAt!.getTime());
  });

  async function backdateThread(threadId: string, age: string): Promise<void> {
    await pool.query(
      `UPDATE bullpen_threads SET last_message_at = NOW() - $2::interval WHERE id = $1`,
      [threadId, age],
    );
  }

  // The recency predicate runs in Postgres. A mock cannot tell minutes from
  // milliseconds: excluding a two-hour-old row also passes when `60` is read as
  // 60ms. The 30-minute row is what fails that regression. (#1899)
  it('getPendingThreadsForAgent applies the window in minutes against real rows (#1899)', async () => {
    const agentId = `agent-${runId}-minutes`;
    const creator = `creator-${runId}-minutes`;
    const { thread: inside } = await service.openThread(
      `${runId} — 30 min`,
      creator,
      [creator, agentId],
      'recent',
      [agentId],
    );
    const { thread: outside } = await service.openThread(
      `${runId} — 90 min`,
      creator,
      [creator, agentId],
      'stale',
      [agentId],
    );
    await backdateThread(inside.id, '30 minutes');
    await backdateThread(outside.id, '90 minutes');

    const ids = (await service.getPendingThreadsForAgent(agentId, 60)).map(p => p.threadId);
    expect(ids).toContain(inside.id);
    expect(ids).not.toContain(outside.id);
  });

  it('default window recovers an hours-old handoff and keeps the seen and self-sender guards (#1899)', async () => {
    const agentId = `agent-${runId}-default`;
    const creator = `creator-${runId}-default`;

    const { thread: halfHour } = await service.openThread(
      `${runId} — 30 min default`,
      creator,
      [creator, agentId],
      'please handle this',
      [agentId],
    );
    const { thread: elevenHours } = await service.openThread(
      `${runId} — 11 hours`,
      creator,
      [creator, agentId],
      'please handle this',
      [agentId],
    );
    const { thread: eightDays } = await service.openThread(
      `${runId} — 8 days`,
      creator,
      [creator, agentId],
      'please handle this',
      [agentId],
    );
    const { thread: seen } = await service.openThread(
      `${runId} — seen`,
      creator,
      [creator, agentId],
      'please handle this',
      [agentId],
    );
    const { thread: selfLast } = await service.openThread(
      `${runId} — self last`,
      creator,
      [creator, agentId],
      'please handle this',
      [agentId],
    );
    await service.postMessage(selfLast.id, agentId, 'done', []);

    await backdateThread(halfHour.id, '30 minutes');
    await backdateThread(elevenHours.id, '11 hours');
    await backdateThread(eightDays.id, '8 days');
    await backdateThread(seen.id, '11 hours');
    await service.markThreadsSeen(agentId, [seen.id]);
    await backdateThread(selfLast.id, '11 hours');

    const ids = (await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES)).map(p => p.threadId);
    expect(ids).toContain(halfHour.id);
    expect(ids).toContain(elevenHours.id);
    expect(ids).not.toContain(eightDays.id);
    expect(ids).not.toContain(seen.id);
    expect(ids).not.toContain(selfLast.id);
  });

  it('reserves one of the five slots for the oldest eligible thread (#1899)', async () => {
    const agentId = `agent-${runId}-cap`;
    const creator = `creator-${runId}-cap`;
    const idsByAge = new Map<number, string>();
    for (let ageDays = 1; ageDays <= 6; ageDays++) {
      const { thread } = await service.openThread(
        `${runId} — age ${ageDays}d`,
        creator,
        [creator, agentId],
        `message ${ageDays}`,
        [agentId],
      );
      await backdateThread(thread.id, `${ageDays} days`);
      idsByAge.set(ageDays, thread.id);
    }

    const ids = (await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES)).map(p => p.threadId);
    expect(ids).toContain(idsByAge.get(6));
    expect(ids).toContain(idsByAge.get(1));
    expect(ids).toContain(idsByAge.get(2));
    expect(ids).toContain(idsByAge.get(3));
    expect(ids).toContain(idsByAge.get(4));
    expect(ids).not.toContain(idsByAge.get(5));
    expect(ids).toHaveLength(5);

    // A bullpen wake asks for its own thread by id, so the cap cannot crowd it out (#2858).
    const own = await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES, idsByAge.get(5));
    expect(own.map(p => p.threadId)).toEqual([idsByAge.get(5)]);
  });

  it('closeThread prevents further posts', async () => {
    const { thread } = await service.openThread(`${runId} — Close test`, 'coordinator', ['coordinator'], 'Hi', []);
    await service.closeThread(thread.id, 'coordinator');
    // Verify the DB write actually persisted the closed status
    const closed = await service.getThread(thread.id);
    expect(closed!.thread.status).toBe('closed');
    // Also verify the application-layer guard blocks further posts
    await expect(service.postMessage(thread.id, 'coordinator', 'After close', [])).rejects.toThrow('closed');
  });

  it('postMessage with closeAfter=true persists the reply and closes the thread atomically (#881)', async () => {
    // Full open → reply with close_after → thread is closed flow.
    const { thread } = await service.openThread(`${runId} — Close-after test`, 'coordinator', ['coordinator', 'agent-b'], 'Opening', []);
    const reply = await service.postMessage(thread.id, 'agent-b', 'Concluding reply', [], true);

    const after = await service.getThread(thread.id);
    expect(after).not.toBeNull();
    // The reply was written first and persisted...
    expect(after!.thread.status).toBe('closed');
    expect(after!.thread.messageCount).toBe(2);
    expect(after!.messages.some(m => m.id === reply.id)).toBe(true);
    // ...and the thread is now closed, so further posts are rejected.
    await expect(service.postMessage(thread.id, 'coordinator', 'Too late', [])).rejects.toThrow('closed');
  });

  // Read watermark (#1065): markThreadsSeen stops re-surfacing a handled thread until
  // newer activity arrives. Exercises the bullpen_thread_reads table + the LEFT JOIN.
  it('markThreadsSeen suppresses a pending thread until a newer message arrives', async () => {
    const { thread } = await service.openThread(
      `${runId} — Watermark test`,
      'meeting-debrief',
      ['meeting-debrief', 'coordinator'],
      'Please relay this to the principal',
      ['coordinator'],
    );
    // Pending for the coordinator before it has been seen.
    expect((await service.getPendingThreadsForAgent('coordinator', 60)).map(p => p.threadId)).toContain(thread.id);

    // The coordinator handles it out of band; the runtime stamps the watermark.
    await service.markThreadsSeen('coordinator', [thread.id]);
    // Still open, but no longer pending for the coordinator.
    expect((await service.getThread(thread.id))!.thread.status).toBe('open');
    expect((await service.getPendingThreadsForAgent('coordinator', 60)).map(p => p.threadId)).not.toContain(thread.id);

    // A new message advances last_message_at past the watermark → re-surfaces.
    await service.postMessage(thread.id, 'meeting-debrief', 'one more thing', []);
    expect((await service.getPendingThreadsForAgent('coordinator', 60)).map(p => p.threadId)).toContain(thread.id);
  });

  it('markThreadsSeen is monotonic and per-agent', async () => {
    const { thread } = await service.openThread(
      `${runId} — Watermark monotonic`,
      'creator',
      ['creator', 'coordinator', 'agent-c'],
      'Hi',
      [],
    );
    // Advance the watermark to the current latest message.
    await service.markThreadsSeen('coordinator', [thread.id]);
    // A redundant stamp at the same state is a no-op and must not lower the watermark or throw.
    await service.markThreadsSeen('coordinator', [thread.id]);
    expect((await service.getPendingThreadsForAgent('coordinator', 60)).map(p => p.threadId)).not.toContain(thread.id);
    // A different participant who never saw it still has it pending.
    expect((await service.getPendingThreadsForAgent('agent-c', 60)).map(p => p.threadId)).toContain(thread.id);
  });

  // #1901: an ignored ambient @mention stays pending; an out-of-band handle is
  // watermarked until a newer message; the thread a bullpen wake was for is
  // watermarked even when the agent does not reply. Real Postgres, mock LLM.
  it('keeps an ignored @mention pending and watermarks a handled out-of-band thread (#1901)', async () => {
    const agentId = `agent-${runId}-wm`;
    const creator = `creator-${runId}-wm`;
    const ignoredText = 'qqqq ignored-alpha-1901-token qqqq keep this mention pending qqqq';
    const handledText = 'zzzz handled-beta-1901-token zzzz relay this mention out of band zzzz';
    const originText = 'yyyy origin-gamma-1901-token yyyy this wake belongs to the thread yyyy';

    const { thread: ignored } = await service.openThread(
      `${runId} — ignored mention`,
      creator,
      [creator, agentId],
      ignoredText,
      [agentId],
    );
    const { thread: handled } = await service.openThread(
      `${runId} — handled mention`,
      creator,
      [creator, agentId],
      handledText,
      [agentId],
    );
    const { thread: origin } = await service.openThread(
      `${runId} — origin mention`,
      creator,
      [creator, agentId],
      originText,
      [agentId],
    );

    const pendingIds = async (): Promise<string[]> => (
      await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES)
    ).map(p => p.threadId);

    // One wake does both jobs: the handled thread is quoted out of band, and the
    // other two mentions are left untouched. A second wake of those same messages
    // would be the bounded retry and would watermark them (#1901).
    await runBullpenWake({
      agentId,
      service,
      provider: toolThenTextProvider('signal-send', { to: '+15551212', message: handledText }),
      executionLayer: {
        invoke: vi.fn().mockResolvedValue({ success: true, data: 'sent' }),
      } as unknown as ExecutionLayer,
      content: 'anything waiting?',
      conversationId: `conv-${runId}-1`,
      channelId: 'signal',
    });
    let ids = await pendingIds();
    expect(ids).toContain(ignored.id);
    expect(ids).not.toContain(handled.id);
    expect(ids).toContain(origin.id);
    expect((await service.getThread(handled.id))!.thread.status).toBe('open');
    expect((await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES))
      .find(p => p.threadId === ignored.id)?.alreadyInjected).toBe(true);

    await service.postMessage(
      handled.id,
      creator,
      'wwww newest-delta-1901-token wwww a newer message brings the thread back wwww',
      [agentId],
    );
    ids = await pendingIds();
    expect(ids).toContain(handled.id);

    await runBullpenWake({
      agentId,
      service,
      provider: textProvider('nothing to add'),
      content: 'You were mentioned. No reply required.',
      conversationId: origin.id,
      channelId: 'bullpen',
      metadata: { taskOrigin: 'bullpen', threadId: origin.id },
    });
    ids = await pendingIds();
    expect(ids).not.toContain(origin.id);
    // A bullpen wake sees only its own thread (#2858), so it is no look at all at the
    // ignored mention or the handled thread: both stay pending.
    expect(ids).toContain(ignored.id);
    expect(ids).toContain(handled.id);

    // The next interactive turn is the second look at the ignored mention, so the
    // bounded retry marks it seen. The handled thread's newer message is a new state
    // shown for the first time, and stays.
    await runBullpenWake({
      agentId,
      service,
      provider: textProvider('nothing to add'),
      content: 'anything else?',
      conversationId: `conv-${runId}-2`,
      channelId: 'signal',
    });
    ids = await pendingIds();
    expect(ids).not.toContain(ignored.id);
    expect(ids).toContain(handled.id);
  });

  it('watermarks an ignored @mention the second time the same messages are shown (#1901)', async () => {
    const agentId = `agent-${runId}-retry`;
    const creator = `creator-${runId}-retry`;
    const { thread } = await service.openThread(
      `${runId} — retry mention`,
      creator,
      [creator, agentId],
      'qqqq retry-once-1901-token qqqq please relay this mention qqqq',
      [agentId],
    );

    await runBullpenWake({
      agentId,
      service,
      provider: textProvider('busy'),
      content: 'unrelated',
      conversationId: `conv-${runId}-retry-1`,
      channelId: 'signal',
    });
    const afterFirst = await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES);
    expect(afterFirst.map(p => p.threadId)).toContain(thread.id);
    expect(afterFirst.find(p => p.threadId === thread.id)?.alreadyInjected).toBe(true);

    await runBullpenWake({
      agentId,
      service,
      provider: textProvider('still busy'),
      content: 'still unrelated',
      conversationId: `conv-${runId}-retry-2`,
      channelId: 'signal',
    });
    const afterSecond = await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES);
    expect(afterSecond.map(p => p.threadId)).not.toContain(thread.id);
  });

  it('markThreadsSeen stops at the message the agent was shown (#1901)', async () => {
    const agentId = `agent-${runId}-shown`;
    const creator = `creator-${runId}-shown`;
    const { thread } = await service.openThread(
      `${runId} — shown bound`,
      creator,
      [creator, agentId],
      'status only',
      [],
    );
    const shown = (await service.getThread(thread.id))!.messages[0]!.createdAt;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(shown.getTime() + 5_000));
    try {
      await service.postMessage(thread.id, creator, 'please handle this new mention', [agentId]);
      await service.markThreadsSeen(agentId, [thread.id], new Map([[thread.id, shown]]));
    } finally {
      vi.useRealTimers();
    }
    expect((await service.getPendingThreadsForAgent(agentId, 60)).map(p => p.threadId)).toContain(thread.id);
  });

  it('does not give the oldest slot to a handoff already shown and left untouched (#1901)', async () => {
    const agentId = `agent-${runId}-age`;
    const creator = `creator-${runId}-age`;
    const idsByAge = new Map<number, string>();
    for (let ageDays = 1; ageDays <= 6; ageDays++) {
      const { thread } = await service.openThread(
        `${runId} — shown-age ${ageDays}d`,
        creator,
        [creator, agentId],
        `message ${ageDays}`,
        [agentId],
      );
      await backdateThread(thread.id, `${ageDays} days`);
      idsByAge.set(ageDays, thread.id);
    }
    const oldestId = idsByAge.get(6)!;
    const shown = (await service.getThread(oldestId))!.thread.lastMessageAt!;
    await service.recordUnhandledInjection(agentId, [{ threadId: oldestId, shownThrough: shown }]);

    const ids = (await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES)).map(p => p.threadId);
    expect(ids).toContain(idsByAge.get(5));
    expect(ids).toContain(idsByAge.get(1));
    expect(ids).toContain(idsByAge.get(2));
    expect(ids).toContain(idsByAge.get(3));
    expect(ids).toContain(idsByAge.get(4));
    expect(ids).not.toContain(oldestId);
    expect(ids).toHaveLength(5);
  });

  it('keeps five slots when every thread older than the four newest was already shown (#1901)', async () => {
    const agentId = `agent-${runId}-age7`;
    const creator = `creator-${runId}-age7`;
    const idsByAge = new Map<number, string>();
    // Hours, not days: a thread exactly seven days old is outside the window.
    for (const ageHours of [10, 20, 30, 40, 50, 60, 70]) {
      const { thread } = await service.openThread(
        `${runId} — filled-age ${ageHours}h`,
        creator,
        [creator, agentId],
        `message ${ageHours}`,
        [agentId],
      );
      await backdateThread(thread.id, `${ageHours} hours`);
      idsByAge.set(ageHours, thread.id);
    }
    const injected = await Promise.all([50, 60, 70].map(async ageHours => {
      const threadId = idsByAge.get(ageHours)!;
      const shown = (await service.getThread(threadId))!.thread.lastMessageAt!;
      return { threadId, shownThrough: shown };
    }));
    await service.recordUnhandledInjection(agentId, injected);

    const ids = (await service.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES)).map(p => p.threadId);
    expect(ids).toContain(idsByAge.get(70));
    expect(ids).toContain(idsByAge.get(10));
    expect(ids).toContain(idsByAge.get(20));
    expect(ids).toContain(idsByAge.get(30));
    expect(ids).toContain(idsByAge.get(40));
    expect(ids).not.toContain(idsByAge.get(50));
    expect(ids).not.toContain(idsByAge.get(60));
    expect(ids).toHaveLength(5);
  });
});

const MOCK_PROVENANCE = {
  requestedModel: 'mock-model',
  actualModel: 'mock-model',
  providerRequestId: 'msg_mock_000',
} as const;

function textProvider(content: string): LLMProvider {
  return {
    id: 'mock',
    chat: vi.fn().mockResolvedValue({
      type: 'text' as const,
      content,
      usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
      provenance: MOCK_PROVENANCE,
    }),
  };
}

function toolThenTextProvider(name: string, input: Record<string, unknown>): LLMProvider {
  let calls = 0;
  return {
    id: 'mock',
    chat: vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          type: 'tool_use' as const,
          toolCalls: [{ id: 'call-1', name, input }],
          usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
          provenance: MOCK_PROVENANCE,
        };
      }
      return {
        type: 'text' as const,
        content: 'done',
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
        provenance: MOCK_PROVENANCE,
      };
    }),
  };
}

async function runBullpenWake(args: {
  agentId: string;
  service: BullpenService;
  provider: LLMProvider;
  executionLayer?: ExecutionLayer;
  content: string;
  conversationId: string;
  channelId: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const logger = createLogger('error');
  const bus = new EventBus(logger);
  bus.subscribe('agent.response', 'dispatch', () => {});
  const agent = new AgentRuntime({
    agentId: args.agentId,
    systemPrompt: 'You are the coordinator.',
    provider: args.provider,
    resolvedModel: 'mock-model',
    bus,
    logger,
    ...(args.executionLayer ? { executionLayer: args.executionLayer } : {}),
    bullpenService: args.service,
    pinnedTools: ['signal-send'],
    skillToolDefs: [{
      name: 'signal-send',
      description: 'Send a Signal message',
      input_schema: { type: 'object' as const, properties: {}, required: [] },
    }],
  });
  agent.register();
  await bus.publish('dispatch', createAgentTask({
    agentId: args.agentId,
    conversationId: args.conversationId,
    channelId: args.channelId,
    senderId: 'user',
    content: args.content,
    parentEventId: randomUUID(),
    ...(args.metadata ? { metadata: args.metadata } : {}),
  }));
}
