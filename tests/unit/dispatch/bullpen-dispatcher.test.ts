import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BULLPEN_REPLY_RULE } from '../../../src/agents/prompts/bullpen-reply-rule.js';
import {
  BULLPEN_FOLLOW_UP_NOTE,
  BULLPEN_WAKE_WAIT_MAX_MS,
  BullpenDispatcher,
} from '../../../src/dispatch/bullpen-dispatcher.js';
import { BullpenService } from '../../../src/memory/bullpen.js';
import { AgentRegistry } from '../../../src/agents/agent-registry.js';
import { createLogger } from '../../../src/logger.js';
import { createAgentDiscuss } from '../../../src/bus/events.js';
import type { EventBus } from '../../../src/bus/bus.js';
import type { Logger } from '../../../src/logger.js';
import type { TaskOriginator } from '../../../src/contacts/types.js';
import {
  getInitiatingTier,
  hasPrincipalIdentity,
  hasUnauthenticatedPrincipalLineage,
  isOutsiderOriginated,
  isPrincipalOriginated,
  isUnauthenticatedPrincipal,
} from '../../../src/contacts/principal.js';
import { isDiagnosticsRequester } from '../../../src/diagnostics/requester-guard.js';
import { outsiderOriginatorContactId } from '../../../src/dispatch/outbound-entry-access.js';
import type { BullpenOriginTurnLookup } from '../../../src/dispatch/bullpen-dispatcher.js';

/** Tests that do not model a roster. Production passes the real registry. */
const allowAllAgents = { has: () => true } as unknown as AgentRegistry;

function makeBus() {
  const handlers = new Map<string, ((event: unknown) => void)[]>();
  return {
    subscribe: vi.fn((type: string, _layer: string, handler: (event: unknown) => void) => {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    }),
    publish: vi.fn(async (_layer: string, _event: unknown) => {
      // Simulate bus delivery so tests can inspect published events
    }),
    _trigger: async (type: string, event: unknown) => {
      for (const h of handlers.get(type) ?? []) await h(event);
    },
  };
}

describe('BullpenDispatcher', () => {
  let bus: ReturnType<typeof makeBus>;
  let bullpenService: BullpenService;
  let dispatcher: BullpenDispatcher;

  beforeEach(() => {
    bus = makeBus();
    bullpenService = BullpenService.createInMemory();
    dispatcher = new BullpenDispatcher(bus as unknown as EventBus, createLogger('error'), bullpenService, allowAllAgents);
    dispatcher.register();
  });

  it('registers a subscriber for agent.discuss', () => {
    expect(bus.subscribe).toHaveBeenCalledWith('agent.discuss', 'dispatch', expect.any(Function));
  });

  it('creates agent.task for all participants except sender', async () => {
    const { thread } = await bullpenService.openThread(
      'Test thread', 'coordinator', ['coordinator', 'agent-b', 'agent-c'], 'Hello', ['agent-b'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id,
      messageId: 'msg-1',
      topic: 'Test thread',
      senderAgentId: 'coordinator',
      participants: ['coordinator', 'agent-b', 'agent-c'],
      mentionedAgentIds: ['agent-b'],
      content: 'Hello',
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    // Should create 2 tasks: agent-b (mentioned) and agent-c (FYI), NOT coordinator
    const publishedTasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_layer, e]) => (e as { type: string }).type === 'agent.task');
    expect(publishedTasks).toHaveLength(2);
    const agentIds = publishedTasks.map(([_layer, e]) => (e as { payload: { agentId: string } }).payload.agentId);
    expect(agentIds).toContain('agent-b');
    expect(agentIds).toContain('agent-c');
    expect(agentIds).not.toContain('coordinator');
  });

  it('sets channelId to "bullpen" and metadata.taskOrigin to "bullpen"', async () => {
    const { thread } = await bullpenService.openThread(
      'Meta test', 'coordinator', ['coordinator', 'agent-b'], 'Hi', ['agent-b'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Meta test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as { payload: { channelId: string; metadata: Record<string, unknown> } };
    expect(task?.payload.channelId).toBe('bullpen');
    expect(task?.payload.metadata?.taskOrigin).toBe('bullpen');
    expect(task?.payload.metadata?.threadId).toBe(thread.id);
  });

  // #2969: drafts made in any wake of the thread link to the task it serves.
  it('carries the thread\'s task id as servesTaskId on every wake', async () => {
    const taskId = '00000000-0000-4000-8000-0000000000aa';
    const { thread } = await bullpenService.openThread(
      'Book the call', 'coordinator', ['coordinator', 'ceo-inbox'], 'Draft it', ['ceo-inbox'], undefined, undefined, taskId,
    );
    // A later message in the thread, not the opening post: the id comes from the thread row.
    await bus._trigger('agent.discuss', createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-2', topic: 'Book the call',
      senderAgentId: 'coordinator', participants: ['coordinator', 'ceo-inbox'],
      mentionedAgentIds: ['ceo-inbox'], content: 'Go ahead', parentEventId: 'task-2',
    }));
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as { payload: { metadata: Record<string, unknown> } };
    expect(task.payload.metadata.servesTaskId).toBe(taskId);
  });

  // The turn is also handed every other pending thread, and a draft for one of those must not
  // inherit this thread's task.
  it('does not carry the task id while another thread is pending for the agent', async () => {
    const taskId = '00000000-0000-4000-8000-0000000000aa';
    await bullpenService.openThread(
      'Earlier consult', 'coordinator', ['coordinator', 'ceo-inbox'], 'Which slot?', ['ceo-inbox'],
    );
    const { thread } = await bullpenService.openThread(
      'Book the call', 'coordinator', ['coordinator', 'ceo-inbox'], 'Draft it', ['ceo-inbox'], undefined, undefined, taskId,
    );
    await bus._trigger('agent.discuss', createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-2', topic: 'Book the call',
      senderAgentId: 'coordinator', participants: ['coordinator', 'ceo-inbox'],
      mentionedAgentIds: ['ceo-inbox'], content: 'Go ahead', parentEventId: 'task-2',
    }));
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as { payload: { metadata: Record<string, unknown> } };
    expect(task.payload.metadata).not.toHaveProperty('servesTaskId');
  });

  it('stamps the agent that opened the thread on every task (#1972)', async () => {
    // A send the coordinator makes on this wake is a relay for the thread's opener,
    // even when a later post in the thread came from someone else.
    const { thread } = await bullpenService.openThread(
      'Urgent: Dana', 'agent-b', ['agent-b', 'coordinator', 'agent-c'], 'Please tell the principal', ['coordinator'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-2', topic: 'Urgent: Dana',
      senderAgentId: 'agent-c', participants: ['agent-b', 'coordinator', 'agent-c'],
      mentionedAgentIds: ['coordinator'], content: 'Adding context', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { agentId: string; metadata: Record<string, unknown> } });
    expect(tasks.length).toBeGreaterThan(0);
    for (const t of tasks) {
      expect(t.payload.metadata?.threadCreatorAgentId).toBe('agent-b');
    }
  });

  // #1959: the reply rule left the coordinator's always-on prompt for the wake itself.
  it('carries the bullpen reply rule on open-thread wakes, mentioned and FYI alike', async () => {
    const { thread } = await bullpenService.openThread(
      'Rule test', 'coordinator', ['coordinator', 'agent-b', 'agent-c'], 'Hi', ['agent-b'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Rule test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b', 'agent-c'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { content: string } });
    expect(tasks).toHaveLength(2);
    for (const t of tasks) expect(t.payload.content).toContain(BULLPEN_REPLY_RULE);
  });

  it('leaves the reply rule off a closed-thread wake, which takes no reply', async () => {
    const { thread } = await bullpenService.openThread(
      'Closed rule test', 'coordinator', ['coordinator', 'agent-b'], 'Start', [],
    );
    await bullpenService.postMessage(thread.id, 'agent-b', 'Done', [], true);
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-closed', topic: 'Closed rule test',
      senderAgentId: 'agent-b', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['coordinator'], content: 'Done', threadClosed: true, parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as { payload: { content: string } };
    expect(task.payload.content).not.toContain(BULLPEN_REPLY_RULE);
  });

  it('marks mentioned agents with mentioned: true in metadata', async () => {
    const { thread } = await bullpenService.openThread(
      'Mention test', 'coordinator', ['coordinator', 'agent-b', 'agent-c'], 'Hi', ['agent-b'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Mention test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b', 'agent-c'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { agentId: string; metadata: Record<string, unknown> } });
    const bTask = tasks.find(t => t.payload.agentId === 'agent-b');
    const cTask = tasks.find(t => t.payload.agentId === 'agent-c');
    expect(bTask?.payload.metadata?.mentioned).toBe(true);
    expect(cTask?.payload.metadata?.mentioned).toBe(false);
  });

  it('forwards originator from discuss event to task metadata', async () => {
    const { thread } = await bullpenService.openThread(
      'Originator test', 'coordinator', ['coordinator', 'agent-b'], 'Hi', ['agent-b'],
    );
    const originator = {
      contactId: 'ceo-contact-id',
      systemRole: 'principal' as const,
      channel: 'email',
      initiatedAt: '2026-05-01T10:00:00.000Z',
    };
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Originator test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', originator, parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as
      { payload: { metadata: Record<string, unknown> } };
    expect(task?.payload.metadata?.originator).toEqual(originator);
  });

  it('omits originator from task metadata when discuss event has none and thread has none', async () => {
    const { thread } = await bullpenService.openThread(
      'No originator', 'coordinator', ['coordinator', 'agent-b'], 'Hi', [],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'No originator',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as
      { payload: { metadata: Record<string, unknown> } };
    // originator key should be absent — not present as undefined
    expect(task?.payload.metadata).not.toHaveProperty('originator');
  });

  it('uses thread stored originator as fallback when discuss event carries none', async () => {
    // Simulate the poll-fallback path: the original agent.discuss publish failed
    // so the event has no originator, but the thread was opened with one and it
    // is stored on bullpen_threads.
    const originator = {
      contactId: 'ceo-contact-id',
      systemRole: 'principal' as const,
      channel: 'email',
      initiatedAt: '2026-05-01T10:00:00.000Z',
    };
    const { thread } = await bullpenService.openThread(
      'Fallback test', 'coordinator', ['coordinator', 'agent-b'], 'Hi', ['agent-b'],
      originator,
    );
    // Event has no originator (simulates a reply on the poll-fallback path)
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Fallback test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as
      { payload: { metadata: Record<string, unknown> } };
    expect(task?.payload.metadata?.originator).toEqual(originator);
  });

  it('event originator takes precedence over thread stored originator', async () => {
    const threadOriginator = {
      contactId: 'original-contact-id',
      systemRole: 'principal' as const,
      channel: 'email',
      initiatedAt: '2026-05-01T10:00:00.000Z',
    };
    const eventOriginator = {
      contactId: 'override-contact-id',
      systemRole: 'principal' as const,
      channel: 'email',
      initiatedAt: '2026-05-02T12:00:00.000Z',
    };
    const { thread } = await bullpenService.openThread(
      'Precedence test', 'coordinator', ['coordinator', 'agent-b'], 'Hi', ['agent-b'],
      threadOriginator,
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Precedence test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', originator: eventOriginator,
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as
      { payload: { metadata: Record<string, unknown> } };
    expect(task?.payload.metadata?.originator).toEqual(eventOriginator);
  });

  it('skips task creation when thread message_count >= 100', async () => {
    const { thread } = await bullpenService.openThread(
      'Cap test', 'coordinator', ['coordinator', 'agent-b'], 'Start', [],
    );
    // Post 99 more to reach the cap (thread starts at 1)
    for (let i = 0; i < 99; i++) {
      await bullpenService.postMessage(thread.id, 'coordinator', `Msg ${i}`, []);
    }
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-cap', topic: 'Cap test',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Over cap', parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    // No tasks should be created (thread is at 100)
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task');
    expect(tasks).toHaveLength(0);
  });

  it('creates agent.task for originator when thread is closed via close_after', async () => {
    // Handler auto-mentions the thread opener on close_after; dispatcher acts only on mentions.
    const { thread } = await bullpenService.openThread(
      'Scheduling consult', 'ceo-inbox', ['ceo-inbox', 'calendar'], 'CONSULT REQUEST', [],
    );
    await bullpenService.postMessage(thread.id, 'calendar', 'CONSULT REPLY\nResult: ok\n...', [], true);
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-closed', topic: 'Scheduling consult',
      senderAgentId: 'calendar', participants: ['ceo-inbox', 'calendar'],
      mentionedAgentIds: ['ceo-inbox'], content: 'CONSULT REPLY\nResult: ok', threadClosed: true,
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { agentId: string; content: string; metadata: Record<string, unknown> } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.payload.agentId).toBe('ceo-inbox');
    expect(tasks[0]!.payload.content).toContain('thread is now closed');
    expect(tasks[0]!.payload.content).toContain('bullpen-read');
    expect(tasks[0]!.payload.content).toContain('do not reply in-thread');
    expect(tasks[0]!.payload.content).not.toContain('reply with bullpen-reply');
    expect(tasks[0]!.payload.metadata?.threadClosed).toBe(true);
  });

  it('closed thread with no mentions: non-mentioned participants get FYI only', async () => {
    const { thread } = await bullpenService.openThread(
      'Closed FYI test', 'coordinator', ['coordinator', 'agent-b', 'agent-c'], 'Start', [],
    );
    await bullpenService.postMessage(thread.id, 'agent-b', 'Done', [], true);
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-closed', topic: 'Closed FYI test',
      senderAgentId: 'agent-b', participants: ['coordinator', 'agent-b', 'agent-c'],
      mentionedAgentIds: [], content: 'Done', threadClosed: true,
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { agentId: string; content: string } });
    expect(tasks).toHaveLength(2);
    for (const task of tasks) {
      expect(task.payload.content).toContain('FYI: Final message');
      expect(task.payload.content).not.toContain('act on the conclusion');
    }
  });

  it('closed thread with explicit mentions: only mentioned agents get act prompt', async () => {
    const { thread } = await bullpenService.openThread(
      'Multi-party close', 'coordinator', ['coordinator', 'agent-b', 'agent-c'], 'Start', [],
    );
    await bullpenService.postMessage(thread.id, 'agent-b', 'Done', ['coordinator'], true);
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-closed', topic: 'Multi-party close',
      senderAgentId: 'agent-b', participants: ['coordinator', 'agent-b', 'agent-c'],
      mentionedAgentIds: ['coordinator'], content: 'Done', threadClosed: true,
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const tasks = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => e as { payload: { agentId: string; content: string } });
    expect(tasks).toHaveLength(2);
    const coordTask = tasks.find(t => t.payload.agentId === 'coordinator');
    const cTask = tasks.find(t => t.payload.agentId === 'agent-c');
    expect(coordTask?.payload.content).toContain('act on the conclusion');
    expect(cTask?.payload.content).toContain('FYI: Final message');
    expect(cTask?.payload.content).not.toContain('act on the conclusion');
  });

  it('skips an unresolvable participant and still dispatches the rest (#1898)', async () => {
    const localBus = makeBus();
    const localService = BullpenService.createInMemory();
    const error = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() } as unknown as Logger;
    const registry = new AgentRegistry();
    registry.register('coordinator', { role: 'coordinator', description: 'Coordinator' });
    registry.register('agent-b', { role: 'specialist', description: 'B' });
    const localDispatcher = new BullpenDispatcher(
      localBus as unknown as EventBus,
      logger,
      localService,
      registry,
    );
    localDispatcher.register();

    const { thread } = await localService.openThread(
      'Mixed roster', 'coordinator', ['coordinator', 'agent-b', 'ghost-agent'], 'Hello', ['agent-b', 'ghost-agent'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id,
      messageId: 'msg-1',
      topic: 'Mixed roster',
      senderAgentId: 'coordinator',
      participants: ['coordinator', 'agent-b', 'ghost-agent'],
      mentionedAgentIds: ['agent-b', 'ghost-agent'],
      content: 'Hello',
      parentEventId: 'task-1',
    });
    await localBus._trigger('agent.discuss', event);

    const tasks = (localBus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task')
      .map(([_l, e]) => (e as { payload: { agentId: string } }).payload.agentId);
    expect(tasks).toEqual(['agent-b']);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: thread.id, agentId: 'ghost-agent' }),
      'BullpenDispatcher: participant is not a registered agent — skipping task',
    );
  });

  it('logs one error when the only other participant is unregistered (#1898)', async () => {
    const localBus = makeBus();
    const localService = BullpenService.createInMemory();
    const error = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() } as unknown as Logger;
    const registry = new AgentRegistry();
    registry.register('coordinator', { role: 'coordinator', description: 'Coordinator' });
    const localDispatcher = new BullpenDispatcher(
      localBus as unknown as EventBus,
      logger,
      localService,
      registry,
    );
    localDispatcher.register();

    const { thread } = await localService.openThread(
      'Solo ghost', 'coordinator', ['coordinator', 'ghost-agent'], 'Hello', ['ghost-agent'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id,
      messageId: 'msg-1',
      topic: 'Solo ghost',
      senderAgentId: 'coordinator',
      participants: ['coordinator', 'ghost-agent'],
      mentionedAgentIds: ['ghost-agent'],
      content: 'Hello',
      parentEventId: 'task-1',
    });
    await localBus._trigger('agent.discuss', event);

    const tasks = (localBus.publish as ReturnType<typeof vi.fn>).mock.calls
      .filter(([_l, e]) => (e as { type: string }).type === 'agent.task');
    expect(tasks).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: thread.id, agentId: 'ghost-agent' }),
      'BullpenDispatcher: participant is not a registered agent — skipping task',
    );
  });

  it('sets threadClosed false on open-thread dispatch tasks', async () => {
    const { thread } = await bullpenService.openThread(
      'Open thread', 'coordinator', ['coordinator', 'agent-b'], 'Hi', ['agent-b'],
    );
    const event = createAgentDiscuss({
      threadId: thread.id, messageId: 'msg-1', topic: 'Open thread',
      senderAgentId: 'coordinator', participants: ['coordinator', 'agent-b'],
      mentionedAgentIds: ['agent-b'], content: 'Hi', threadClosed: false,
      parentEventId: 'task-1',
    });
    await bus._trigger('agent.discuss', event);
    const task = (bus.publish as ReturnType<typeof vi.fn>).mock.calls
      .find(([_l, e]) => (e as { type: string }).type === 'agent.task')?.[1] as
      { payload: { metadata: Record<string, unknown> } };
    expect(task?.payload.metadata?.threadClosed).toBe(false);
  });
});

// #3009: two posts to one thread seconds apart started two turns for the same agent, and each
// undid the other's Drive upload. publish() resolves when the woken turn ends, so a bus that
// holds each agent.task until released models a turn that is still running.
describe('BullpenDispatcher — one running wake per agent and thread (#3009)', () => {
  type Task = { id: string; payload: { agentId: string; content: string; metadata: Record<string, unknown> } };

  /** Only `held` agents' turns wait for release; the rest end at once. */
  function makeHoldingBus(held: ReadonlySet<string>) {
    const handlers = new Map<string, ((event: unknown) => Promise<void>)[]>();
    const started: Task[] = [];
    const releases = new Map<string, (outcome?: Error) => void>();
    let running = 0;
    let maxRunning = 0;
    const runningByKey = new Map<string, number>();
    let maxRunningPerKey = 0;
    const bus = {
      subscribe: vi.fn((type: string, _layer: string, handler: (event: unknown) => Promise<void>) => {
        handlers.set(type, [...(handlers.get(type) ?? []), handler]);
      }),
      publish: vi.fn(async (_layer: string, event: unknown) => {
        const task = event as Task & { type: string };
        if (task.type !== 'agent.task') return;
        const key = `${task.payload.agentId}/${String(task.payload.metadata['threadId'])}`;
        started.push(task);
        if (!held.has(task.payload.agentId)) return;
        running++;
        maxRunning = Math.max(maxRunning, running);
        runningByKey.set(key, (runningByKey.get(key) ?? 0) + 1);
        maxRunningPerKey = Math.max(maxRunningPerKey, runningByKey.get(key)!);
        try {
          await new Promise<void>((resolve, reject) => {
            releases.set(task.id, (outcome) => (outcome ? reject(outcome) : resolve()));
          });
        } finally {
          running--;
          runningByKey.set(key, runningByKey.get(key)! - 1);
        }
      }),
    };
    return {
      bus,
      started,
      /** End the turn for a task. An error models a publish that rejects. */
      release: (task: Task, outcome?: Error) => releases.get(task.id)!(outcome),
      trigger: (event: unknown) => {
        for (const h of handlers.get('agent.discuss') ?? []) void h(event);
      },
      maxRunningPerKey: () => maxRunningPerKey,
      maxRunning: () => maxRunning,
    };
  }

  /** Let pending promise chains run (the dispatcher's awaits on the in-memory service). */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  let h: ReturnType<typeof makeHoldingBus>;
  let service: BullpenService;
  let logger: Logger;

  function setUp(held: string[] = ['coordinator'], lookup?: BullpenOriginTurnLookup): void {
    h = makeHoldingBus(new Set(held));
    service = BullpenService.createInMemory();
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
    new BullpenDispatcher(h.bus as unknown as EventBus, logger, service, allowAllAgents, lookup).register();
  }

  beforeEach(() => setUp());

  async function post(
    threadId: string,
    participants: string[],
    sender: string,
    mentioned: string[],
    opts: { closeAfter?: boolean; scheduler?: boolean; originator?: TaskOriginator } = {},
  ): Promise<void> {
    await service.postMessage(threadId, sender, `from ${sender}`, mentioned, opts.closeAfter);
    h.trigger(createAgentDiscuss({
      threadId, messageId: `m-${Math.random()}`, topic: 'Filing', senderAgentId: sender,
      participants, mentionedAgentIds: mentioned, content: `from ${sender}`,
      ...(opts.closeAfter ? { threadClosed: true } : {}),
      ...(opts.scheduler ? { senderChannelId: 'scheduler' } : {}),
      ...(opts.originator ? { originator: opts.originator } : {}),
      parentEventId: 'task-x',
    }));
    await settle();
  }

  const P = ['ceo-inbox', 'coordinator'];
  const forAgent = (agentId: string) => h.started.filter((t) => t.payload.agentId === agentId);

  it('a reply and then a correction give one turn at a time, then one follow-up', async () => {
    const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']); // the correction, mid-turn
    expect(forAgent('coordinator')).toHaveLength(1);

    h.release(forAgent('coordinator')[0]!);
    await settle();
    const tasks = forAgent('coordinator');
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.payload.content).toContain(BULLPEN_FOLLOW_UP_NOTE);
    expect(tasks[0]!.payload.content).not.toContain(BULLPEN_FOLLOW_UP_NOTE);

    h.release(tasks[1]!);
    await settle();
    expect(forAgent('coordinator')).toHaveLength(2);
    expect(h.maxRunningPerKey()).toBe(1);
  });

  it('several posts mid-turn collapse into one follow-up that keeps a mention', async () => {
    const parts = ['ceo-inbox', 'coordinator', 'calendar'];
    const { thread } = await service.openThread('Filing', 'calendar', parts, 'Start', ['coordinator']);
    await post(thread.id, parts, 'calendar', ['coordinator']);
    const first = forAgent('coordinator')[0]!;
    await post(thread.id, parts, 'ceo-inbox', ['coordinator']);
    await post(thread.id, parts, 'calendar', []); // a later FYI must not drop the mention
    await post(thread.id, parts, 'ceo-inbox', []);

    h.release(first);
    await settle();
    const tasks = forAgent('coordinator');
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.payload.metadata['mentioned']).toBe(true);
    expect(tasks[1]!.payload.content).toContain('by ceo-inbox, calendar');
  });

  it('delivers the follow-up when the running turn posted last without seeing the queued post', async () => {
    const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);
    await service.markThreadsSeen('coordinator', [thread.id]); // shown the first post only
    await post(thread.id, P, 'ceo-inbox', ['coordinator']); // the correction, queued
    // The running turn acks in-thread: its own post is now the newest, so the thread is
    // not "pending", though the turn never saw the correction.
    await service.postMessage(thread.id, 'coordinator', 'on it', ['ceo-inbox']);

    h.release(forAgent('coordinator')[0]!);
    await settle();
    expect(forAgent('coordinator')).toHaveLength(2);
    // The correction is not in injected context (the ack hides it), so the task says to read it.
    expect(forAgent('coordinator')[1]!.payload.content).toContain('Call bullpen-read');
  });

  describe('originator of a merged follow-up fails closed', () => {
    const principal: TaskOriginator = {
      contactId: 'c-principal', systemRole: 'principal', channel: 'signal',
      initiatedAt: '2026-12-19T00:00:00Z', tier: null, authenticated: true,
    };
    const other: TaskOriginator = { ...principal, contactId: 'c-other', systemRole: null, authenticated: false };

    async function followUpAfter(posts: (TaskOriginator | undefined)[]): Promise<Task> {
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      const first = forAgent('coordinator')[0]!;
      for (const originator of posts) {
        await post(thread.id, P, 'ceo-inbox', ['coordinator'], originator ? { originator } : {});
      }
      h.release(first);
      await settle();
      return forAgent('coordinator')[1]!;
    }

    /** The explicit standing-less originator: present (so a bullpen-reply forwards it and no thread fallback applies), but no authority. */
    function expectNoStanding(metadata: Record<string, unknown>): void {
      expect(metadata['originator']).toMatchObject({ systemRole: 'agent', contactId: '', authenticated: false });
      expect(isPrincipalOriginated(metadata)).toBe(false);
      expect(isDiagnosticsRequester(metadata)).toBe(false);
    }

    it('gives a post with none merged with a principal one an explicit no-standing originator', async () => {
      expectNoStanding((await followUpAfter([undefined, principal])).payload.metadata);
    });

    it('gives differing posts that include no restricted one an explicit no-standing originator', async () => {
      const system: TaskOriginator = { ...principal, contactId: 'system', systemRole: 'system' };
      expectNoStanding((await followUpAfter([principal, system])).payload.metadata);
    });

    it('does not let a mixed wake restore principal standing through a reply', async () => {
      // The reply handler forwards the wake's originator; an absent one would fall back to the
      // thread's stored principal. Here it is present, so the recipient dispatch uses it.
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox'], principal);
      await post(thread.id, P, 'ceo-inbox', ['coordinator'], { originator: principal });
      const first = forAgent('coordinator')[0]!;
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator'], { originator: principal });
      h.release(first);
      await settle();
      const wake = forAgent('coordinator')[1]!;
      expectNoStanding(wake.payload.metadata);
      await post(thread.id, P, 'coordinator', ['ceo-inbox'], {
        originator: wake.payload.metadata['originator'] as TaskOriginator,
      });
      expectNoStanding(forAgent('ceo-inbox').at(-1)!.payload.metadata);
    });

    it('never lets an operator grant survive a merge with another restricted sender', async () => {
      const operator: TaskOriginator = { ...other, contactId: 'c-op', operator: true, authenticated: true };
      for (const posts of [[operator, other], [other, operator]]) {
        setUp();
        const task = await followUpAfter(posts);
        expect(isDiagnosticsRequester(task.payload.metadata)).toBe(false);
        expect(isOutsiderOriginated(task.payload.metadata)).toBe(true);
        expect(outsiderOriginatorContactId(task.payload.metadata)).toBe('');
      }
      // A batch of only the operator's own posts keeps the grant.
      setUp();
      expect(isDiagnosticsRequester((await followUpAfter([operator, { ...operator }])).payload.metadata)).toBe(true);
    });

    it('keeps the unauthenticated-principal restriction when an outsider is merged with it, whatever the order', async () => {
      const unverified: TaskOriginator = { ...principal, tier: 'principal', authenticated: false };
      for (const posts of [[other, unverified], [unverified, other]]) {
        setUp();
        const task = await followUpAfter(posts);
        expect(hasUnauthenticatedPrincipalLineage(task.payload.metadata)).toBe(true);
        expect(isPrincipalOriginated(task.payload.metadata)).toBe(false);
        // The outsider's restrictions survive too: digest refusal, no principal identity or tier.
        expect(isOutsiderOriginated(task.payload.metadata)).toBe(true);
        expect(hasPrincipalIdentity(task.payload.metadata)).toBe(false);
        expect(getInitiatingTier(task.payload.metadata)).not.toBe('principal');
        expect(outsiderOriginatorContactId(task.payload.metadata)).toBe('');
      }
    });

    it('keeps the originator when every merged post shares it', async () => {
      const task = await followUpAfter([principal, { ...principal }]);
      expect(task.payload.metadata['originator']).toEqual(principal);
    });

    it('keeps an outsider originator when it is merged with a principal post, whatever the order', async () => {
      for (const posts of [[other, principal], [principal, other], [undefined, other]]) {
        setUp();
        const task = await followUpAfter(posts);
        expect(isOutsiderOriginated(task.payload.metadata)).toBe(true);
        expect(task.payload.metadata['originator']).toEqual(other);
      }
    });

    it('keeps an unauthenticated principal originator when merged with an authenticated one, whatever the order', async () => {
      const unverified: TaskOriginator = { ...principal, authenticated: false };
      for (const posts of [[principal, unverified], [unverified, principal]]) {
        setUp();
        const task = await followUpAfter(posts);
        expect(isUnauthenticatedPrincipal(task.payload.metadata)).toBe(true);
        expect(outsiderOriginatorContactId(task.payload.metadata)).toBe('c-principal');
      }
    });

    it('does not lend one outsider\'s contact scope to another merged with it', async () => {
      const a: TaskOriginator = { ...other, contactId: 'c-A' };
      const b: TaskOriginator = { ...other, contactId: 'c-B' };
      for (const posts of [[a, b], [b, a]]) {
        setUp();
        const task = await followUpAfter(posts);
        expect(isOutsiderOriginated(task.payload.metadata)).toBe(true);
        expect(outsiderOriginatorContactId(task.payload.metadata)).toBe('');
      }
    });

    it('keeps a contact scope when the same outsider posts twice with differing standing elsewhere', async () => {
      const task = await followUpAfter([other, principal, { ...other }]);
      expect(outsiderOriginatorContactId(task.payload.metadata)).toBe('c-other');
    });

    it('gives a queued post with none no standing from a principal thread', async () => {
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox'], principal);
      await post(thread.id, P, 'ceo-inbox', ['coordinator'], { originator: principal });
      const first = forAgent('coordinator')[0]!;
      await post(thread.id, P, 'ceo-inbox', ['coordinator']); // none: only the thread holds the principal
      await post(thread.id, P, 'ceo-inbox', ['coordinator'], { originator: principal });
      h.release(first);
      await settle();
      expectNoStanding(forAgent('coordinator')[1]!.payload.metadata);
    });

    it('falls back to the thread originator when no queued post carried one', async () => {
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox'], principal);
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      const first = forAgent('coordinator')[0]!;
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      h.release(first);
      await settle();
      expect(forAgent('coordinator')[1]!.payload.metadata['originator']).toEqual(principal);
    });
  });

  it('a thread closed while a post waited gets a no-reply follow-up', async () => {
    const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']); // queued, not itself closing
    await service.closeThread(thread.id, 'coordinator'); // the running turn closes it

    h.release(forAgent('coordinator')[0]!);
    await settle();
    const followUp = forAgent('coordinator')[1]!;
    expect(followUp.payload.metadata['threadClosed']).toBe(true);
    expect(followUp.payload.content).toContain('do not reply in-thread');
    expect(followUp.payload.content).not.toContain('reply with bullpen-reply');
  });

  it('a closing post mid-turn still wakes the opener to act on the conclusion', async () => {
    const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator'], { closeAfter: true });

    h.release(forAgent('coordinator')[0]!);
    await settle();
    const tasks = forAgent('coordinator');
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.payload.metadata['threadClosed']).toBe(true);
    expect(tasks[1]!.payload.content).toContain('act on the conclusion');
  });

  it('does not hold other agents on the thread, or the same agent on another thread', async () => {
    setUp(['coordinator', 'ceo-inbox']);
    const parts = ['ceo-inbox', 'coordinator', 'calendar'];
    const { thread } = await service.openThread('Filing', 'calendar', parts, 'Start', ['coordinator']);
    const { thread: other } = await service.openThread('Other', 'ceo-inbox', P, 'Hi', ['coordinator']);
    await post(thread.id, parts, 'ceo-inbox', ['coordinator']);
    expect(forAgent('coordinator')).toHaveLength(1);

    // calendar posts on the same thread: coordinator is queued, ceo-inbox starts at once.
    await post(thread.id, parts, 'calendar', ['coordinator', 'ceo-inbox']);
    expect(forAgent('ceo-inbox')).toHaveLength(1);
    expect(forAgent('coordinator')).toHaveLength(1);

    await post(other.id, P, 'ceo-inbox', ['coordinator']);
    expect(forAgent('coordinator').map((t) => t.payload.metadata['threadId'])).toEqual([thread.id, other.id]);
    expect(h.maxRunning()).toBe(3);
  });

  // #1917: the stamp refuses every human-channel send from the wake, so a follow-up carries
  // it only when each post's own wake would have.
  describe('reply-ownership stamp on a follow-up', () => {
    const claim = {
      originAgentId: 'coordinator', delegateEventId: 'delegate-1',
      originConversationId: 'conv-1', originChannelId: 'signal',
    };
    // Only ceo-inbox has an open delegation from the coordinator.
    const lookup: BullpenOriginTurnLookup = {
      findRunning: async (target) => (target === 'ceo-inbox' ? [claim] : []),
    };
    const stamped = (t: Task) => 'originTurnOwnsReply' in t.payload.metadata;

    it('keeps the stamp when every queued post is from the delegatee', async () => {
      setUp(['coordinator'], lookup);
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      h.release(forAgent('coordinator')[0]!);
      await settle();
      expect(forAgent('coordinator').map(stamped)).toEqual([true, true]);
    });

    it('drops it when a scheduled run\'s post is merged in (#2822)', async () => {
      setUp(['coordinator'], lookup);
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator']);
      await post(thread.id, P, 'ceo-inbox', ['coordinator'], { scheduler: true });
      h.release(forAgent('coordinator')[0]!);
      await settle();
      expect(forAgent('coordinator').map(stamped)).toEqual([true, false]);
    });

    it('drops it when another sender\'s post is merged in', async () => {
      const parts = ['ceo-inbox', 'coordinator', 'calendar'];
      setUp(['coordinator'], lookup);
      const { thread } = await service.openThread('Filing', 'coordinator', parts, 'File this', ['ceo-inbox']);
      await post(thread.id, parts, 'ceo-inbox', ['coordinator']);
      await post(thread.id, parts, 'ceo-inbox', ['coordinator']);
      await post(thread.id, parts, 'calendar', ['coordinator']);
      h.release(forAgent('coordinator')[0]!);
      await settle();
      expect(forAgent('coordinator').map(stamped)).toEqual([true, false]);
    });
  });

  it('delivers queued posts when the running wake fails', async () => {
    const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);
    await post(thread.id, P, 'ceo-inbox', ['coordinator']);

    h.release(forAgent('coordinator')[0]!, new Error('turn crashed'));
    await settle();
    expect(forAgent('coordinator')).toHaveLength(2);
  });

  it('delivers queued posts after the wait limit when the running turn never ends', async () => {
    vi.useFakeTimers();
    try {
      const { thread } = await service.openThread('Filing', 'coordinator', P, 'File this', ['ceo-inbox']);
      await service.postMessage(thread.id, 'ceo-inbox', 'one', ['coordinator']);
      h.trigger(createAgentDiscuss({
        threadId: thread.id, messageId: 'm1', topic: 'Filing', senderAgentId: 'ceo-inbox',
        participants: P, mentionedAgentIds: ['coordinator'], content: 'one', parentEventId: 'task-x',
      }));
      await vi.advanceTimersByTimeAsync(0);
      await service.postMessage(thread.id, 'ceo-inbox', 'two', ['coordinator']);
      h.trigger(createAgentDiscuss({
        threadId: thread.id, messageId: 'm2', topic: 'Filing', senderAgentId: 'ceo-inbox',
        participants: P, mentionedAgentIds: ['coordinator'], content: 'two', parentEventId: 'task-x',
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(forAgent('coordinator')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(BULLPEN_WAKE_WAIT_MAX_MS - 1_000);
      expect(forAgent('coordinator')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(forAgent('coordinator')).toHaveLength(2);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: thread.id }),
        expect.stringContaining('has not ended within the wait limit'),
      );

      // The stuck turn ending later does not release the follow-up's slot.
      h.release(forAgent('coordinator')[0]!);
      await vi.advanceTimersByTimeAsync(0);
      await service.postMessage(thread.id, 'ceo-inbox', 'three', ['coordinator']);
      h.trigger(createAgentDiscuss({
        threadId: thread.id, messageId: 'm3', topic: 'Filing', senderAgentId: 'ceo-inbox',
        participants: P, mentionedAgentIds: ['coordinator'], content: 'three', parentEventId: 'task-x',
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(forAgent('coordinator')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
