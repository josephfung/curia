// The turn's action record (#2914): what one turn did is in the next turn's history,
// and never in what the turn said.
import { describe, it, expect, vi } from 'vitest';
import { AgentRuntime } from '../../../src/agents/runtime.js';
import { EventBus } from '../../../src/bus/bus.js';
import { createAgentTask, type AgentResponseEvent } from '../../../src/bus/events.js';
import type { LLMProvider, Message } from '../../../src/agents/llm/provider.js';
import type { ExecutionLayer } from '../../../src/skills/execution.js';
import { createLogger } from '../../../src/logger.js';
import { WorkingMemory } from '../../../src/memory/working-memory.js';
import type { AgentError } from '../../../src/errors/types.js';

const MOCK_PROVENANCE = { requestedModel: 'mock-model', actualModel: 'mock-model', providerRequestId: 'msg_mock_000' } as const;
const USAGE = { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const TASK_ID = '01734aea-1111-4222-8333-444455556666';
const WAKE = '2026-12-07T16:00:00-05:00';

const toolDef = (name: string) => ({ name, description: name, input_schema: { type: 'object' as const, properties: {}, required: [] as string[] } });

describe('runtime turn action record (#2914)', () => {
  it('shows the previous turn\'s task, with id, title and wake, in the next turn\'s prompt', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    const memory = WorkingMemory.createInMemory();
    const prompts: Message[][] = [];
    // Turn 1: a read-only lookup, then a task with a wake, then the reply. Turn 2: just a reply.
    const script: Array<{ name: string; input: Record<string, unknown> } | string> = [
      { name: 'task-list', input: { status: 'open' } },
      { name: 'task-create', input: { title: 'Follow up on drive access', wake_at: WAKE } },
      'Perfect, no rush. I\'ll check back this afternoon.',
      'You\'re welcome!',
    ];
    let round = 0;
    const provider: LLMProvider = {
      id: 'mock',
      chat: async ({ messages }) => {
        prompts.push(messages.map(m => ({ ...m })));
        const step = script[round++];
        if (typeof step === 'object') {
          return { type: 'tool_use' as const, toolCalls: [{ id: `call-${round}`, ...step }], usage: USAGE, provenance: MOCK_PROVENANCE };
        }
        return { type: 'text' as const, content: step ?? 'done', usage: USAGE, provenance: MOCK_PROVENANCE };
      },
    };
    const executionLayer = {
      invoke: vi.fn(async (name: string) => (name === 'task-create'
        ? { success: true, data: { task_id: TASK_ID, title: 'Follow up on drive access' } }
        : { success: true, data: { tasks: [{ title: 'Some other task from the list' }] } })),
    } as unknown as ExecutionLayer;

    const runtime = new AgentRuntime({
      agentId: 'coordinator',
      systemPrompt: 'You are an assistant.',
      provider,
      resolvedModel: 'mock-model',
      bus,
      logger,
      executionLayer,
      memory,
      pinnedTools: ['task-list', 'task-create'],
      skillToolDefs: [toolDef('task-list'), toolDef('task-create')],
    });
    runtime.register();

    const responses: AgentResponseEvent[] = [];
    bus.subscribe('agent.response', 'dispatch', (event) => {
      responses.push(event as AgentResponseEvent);
    });

    const send = (content: string, id: string) => bus.publish('dispatch', createAgentTask({
      agentId: 'coordinator',
      conversationId: 'conv-drive',
      channelId: 'signal',
      senderId: 'user',
      content,
      parentEventId: id,
    }));
    await send('I\'ll share a drive later today after checking with IT.', 'inbound-1');
    await send('Sounds good. Thanks!', 'inbound-2');

    // The turn-2 prompt holds one line for the task, and none for the lookup.
    const turn2 = prompts[prompts.length - 1]!;
    const recordRows = turn2.filter(m => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Actions Curia took'));
    expect(recordRows).toHaveLength(1);
    expect(recordRows[0]!.content).toContain(`created task ${TASK_ID} "Follow up on drive access", wake ${WAKE}`);
    expect(recordRows[0]!.content).not.toContain('task-list');
    expect(recordRows[0]!.content).not.toContain('Some other task from the list');

    // Nothing of the record is in what was said.
    expect(responses.length).toBe(2);
    for (const response of responses) {
      expect(response.payload.content).not.toContain(TASK_ID);
      expect(response.payload.content).not.toContain('[Actions');
    }
    // The coordinator's response carries the record for a delegating caller.
    expect(responses[0]!.payload.actions).toEqual([`created task ${TASK_ID} "Follow up on drive access", wake ${WAKE}`]);
    expect(responses[1]!.payload.actions).toBeUndefined();
  });

  it('keeps the record of a turn that ends in an LLM failure, so a retry does not redo it', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    const memory = WorkingMemory.createInMemory();
    const failure: AgentError = {
      type: 'AUTH_FAILURE',
      source: 'anthropic',
      message: 'API failed',
      retryable: false,
      context: {},
      timestamp: new Date(),
    };
    let round = 0;
    const provider: LLMProvider = {
      id: 'mock',
      chat: async () => (round++ === 0
        ? { type: 'tool_use' as const, toolCalls: [{ id: 'call-1', name: 'task-create', input: { title: 'Follow up', wake_at: WAKE } }], usage: USAGE, provenance: MOCK_PROVENANCE }
        : { type: 'error' as const, error: failure }),
    };
    const executionLayer = {
      invoke: vi.fn(async () => ({ success: true, data: { task_id: TASK_ID } })),
    } as unknown as ExecutionLayer;
    new AgentRuntime({
      agentId: 'coordinator',
      systemPrompt: 'You are an assistant.',
      provider,
      resolvedModel: 'mock-model',
      bus,
      logger,
      executionLayer,
      memory,
      pinnedTools: ['task-create'],
      skillToolDefs: [toolDef('task-create')],
    }).register();
    const responses: AgentResponseEvent[] = [];
    // What a follow-up that starts once the lane is released would load.
    let historyAtPublish: string[] = [];
    bus.subscribe('agent.response', 'dispatch', async (event) => {
      responses.push(event as AgentResponseEvent);
      historyAtPublish = (await memory.getHistory('conv-fail', 'coordinator')).map(turn => turn.content);
    });

    await bus.publish('dispatch', createAgentTask({
      agentId: 'coordinator',
      conversationId: 'conv-fail',
      channelId: 'signal',
      senderId: 'user',
      content: 'Remind me this afternoon.',
      parentEventId: 'inbound-1',
    }));

    const line = `created task ${TASK_ID} "Follow up", wake ${WAKE}`;
    expect(responses).toHaveLength(1);
    expect(responses[0]!.payload.isError).toBe(true);
    // A delegating caller learns what the failed run still did.
    expect(responses[0]!.payload.actions).toEqual([line]);
    // The failure marker turn carries the record into the next turn's history.
    const history = await memory.getHistory('conv-fail', 'coordinator');
    expect(history.at(-1)!.role).toBe('system');
    expect(history.at(-1)!.content).toContain(line);
    // The record is stored before the reply is published, so a queued follow-up sees it.
    expect(historyAtPublish.at(-1)).toContain(line);
  });

  it('keeps the record when the turn throws after a side effect, through the outer error boundary', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    const memory = WorkingMemory.createInMemory();
    // The side effect succeeds, then storing the turn's final reply throws once.
    const realAddTurn = memory.addTurn.bind(memory);
    let rejected = false;
    vi.spyOn(memory, 'addTurn').mockImplementation(async (...args: Parameters<typeof realAddTurn>) => {
      const turn = args[2];
      if (!rejected && turn.role === 'assistant' && turn.content.includes('All set')) {
        rejected = true;
        throw new Error('memory write failed');
      }
      return realAddTurn(...args);
    });
    let round = 0;
    const provider: LLMProvider = {
      id: 'mock',
      chat: async () => (round++ === 0
        ? { type: 'tool_use' as const, toolCalls: [{ id: 'call-1', name: 'task-create', input: { title: 'Follow up', wake_at: WAKE } }], usage: USAGE, provenance: MOCK_PROVENANCE }
        : { type: 'text' as const, content: 'All set.', usage: USAGE, provenance: MOCK_PROVENANCE }),
    };
    const executionLayer = {
      invoke: vi.fn(async () => ({ success: true, data: { task_id: TASK_ID } })),
    } as unknown as ExecutionLayer;
    new AgentRuntime({
      agentId: 'coordinator',
      systemPrompt: 'You are an assistant.',
      provider,
      resolvedModel: 'mock-model',
      bus,
      logger,
      executionLayer,
      memory,
      pinnedTools: ['task-create'],
      skillToolDefs: [toolDef('task-create')],
    }).register();
    const responses: AgentResponseEvent[] = [];
    bus.subscribe('agent.response', 'dispatch', (event) => {
      responses.push(event as AgentResponseEvent);
    });

    await bus.publish('dispatch', createAgentTask({
      agentId: 'coordinator',
      conversationId: 'conv-throw',
      channelId: 'signal',
      senderId: 'user',
      content: 'Remind me this afternoon.',
      parentEventId: 'inbound-1',
    }));

    const line = `created task ${TASK_ID} "Follow up", wake ${WAKE}`;
    expect(rejected).toBe(true);
    expect(responses).toHaveLength(1);
    expect(responses[0]!.payload.isError).toBe(true);
    expect(responses[0]!.payload.actions).toEqual([line]);
    const history = await memory.getHistory('conv-throw', 'coordinator');
    expect(history.at(-1)!.role).toBe('system');
    expect(history.at(-1)!.content).toContain(line);
  });
});
