// tests/unit/dispatch/dispatcher-principal-backlog.test.ts
//
// The backlog counts on principal turns (prompt trim PR 7): the dispatcher counts what is
// waiting on the principal and sets `principalBacklog` on the agent.task when anything is.
// Only on a live principal turn, never inside `content`, and a failed count costs only the
// line.

import { describe, it, expect, vi } from 'vitest';
import type { PrincipalBacklogCounts } from '../../../src/agents/prompts/backlog-line.js';
import { EventBus } from '../../../src/bus/bus.js';
import { createInboundMessage, type AgentTaskEvent } from '../../../src/bus/events.js';
import type { ContactResolver } from '../../../src/contacts/contact-resolver.js';
import { Dispatcher } from '../../../src/dispatch/dispatcher.js';
import type { PrincipalBacklogSource } from '../../../src/dispatch/principal-backlog.js';
import { createLogger } from '../../../src/logger.js';

function resolverFor(principal: boolean): ContactResolver {
  return {
    resolve: async () => ({
      resolved: true,
      contactId: principal ? 'principal-1' : 'contact-other-1',
      displayName: principal ? 'Principal' : 'Other Contact',
      role: null,
      systemRole: principal ? 'principal' : null,
      tier: principal ? 'principal' : 'known',
      kind: 'person',
      verified: true,
      kgNodeId: null,
      knowledgeSummary: '',
      authorization: null,
      contactConfidence: 0.9,
    }),
  } as unknown as ContactResolver;
}

function buildHarness(principal: boolean, counts: () => Promise<PrincipalBacklogCounts>) {
  const logger = createLogger('error');
  const errorSpy = vi.spyOn(logger, 'error');
  const bus = new EventBus(logger);
  const tasks: AgentTaskEvent[] = [];
  const source = { counts: vi.fn(counts) } satisfies PrincipalBacklogSource;
  new Dispatcher({ bus, logger, contactResolver: resolverFor(principal), principalBacklog: source }).register();
  bus.subscribe('agent.task', 'agent', (e) => {
    tasks.push(e as AgentTaskEvent);
  });
  const send = () => bus.publish('channel', createInboundMessage({
    conversationId: 'signal:+15551234567',
    channelId: 'signal',
    senderId: '+15551234567',
    content: 'Can you book the usual table for Friday?',
  }));
  return { tasks, source, send, errorSpy };
}

describe('Dispatcher principal backlog (prompt trim PR 7)', () => {
  it('sets the counts on a principal turn with something waiting, beside the content', async () => {
    const counts = { decayWarnings: 1, pendingApprovals: 2, principalTasks: 0 };
    const { tasks, send } = buildHarness(true, async () => counts);
    await send();
    expect(tasks[0]!.payload.principalBacklog).toEqual(counts);
    expect(tasks[0]!.payload.content).toBe('Can you book the usual table for Friday?');
  });

  it('sets nothing when nothing is waiting', async () => {
    const { tasks, send } = buildHarness(true, async () => ({ decayWarnings: 0, pendingApprovals: 0, principalTasks: 0 }));
    await send();
    expect(tasks[0]!.payload).not.toHaveProperty('principalBacklog');
  });

  it('never counts on a turn from anyone else', async () => {
    const { tasks, source, send } = buildHarness(false, async () => ({ decayWarnings: 1, pendingApprovals: 1, principalTasks: 1 }));
    await send();
    expect(source.counts).not.toHaveBeenCalled();
    expect(tasks[0]!.payload).not.toHaveProperty('principalBacklog');
  });

  it('routes the turn without the counts when counting fails, and logs it', async () => {
    const { tasks, send, errorSpy } = buildHarness(true, async () => {
      throw new Error('connection reset');
    });
    await send();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.payload).not.toHaveProperty('principalBacklog');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('principal backlog'),
    );
  });
});

// The approvals the principal may be answering (#2333).
describe('Dispatcher awaiting answers (#2333)', () => {
  const ask = { number: 1, shortRef: 'abcd1234', description: 'Reply to Dana on signal', question: 'Dana is asking for your email address. Share it?' };
  const none = { decayWarnings: 0, pendingApprovals: 1, principalTasks: 0 };

  function harness(principal: boolean, awaiting: (o: { replyThreadId?: string }) => Promise<typeof ask[]>) {
    const logger = createLogger('error');
    const errorSpy = vi.spyOn(logger, 'error');
    const bus = new EventBus(logger);
    const tasks: AgentTaskEvent[] = [];
    const source = { counts: vi.fn(async () => none), awaitingAnswers: vi.fn(awaiting) } satisfies PrincipalBacklogSource;
    new Dispatcher({ bus, logger, contactResolver: resolverFor(principal), principalBacklog: source }).register();
    bus.subscribe('agent.task', 'agent', (e) => {
      tasks.push(e as AgentTaskEvent);
    });
    return { tasks, source, errorSpy, bus };
  }

  it('lists them on a principal turn, passing the email thread the message is on', async () => {
    const { tasks, source, bus } = harness(true, async () => [ask]);
    await bus.publish('channel', createInboundMessage({
      conversationId: 'email:thread-9',
      channelId: 'email',
      senderId: 'principal@example.com',
      content: 'Yes, share it with Dana.',
      metadata: { nylasThreadId: 'thread-9', senderVerified: true, senderSpfAligned: true },
    }));
    expect(source.awaitingAnswers).toHaveBeenCalledWith({ replyThreadId: 'thread-9' });
    expect(tasks[0]!.payload.awaitingAnswers).toEqual([ask]);
    expect(tasks[0]!.payload.content).toContain('Yes, share it with Dana.');
  });

  it('passes no thread off email, and sets nothing when none are waiting', async () => {
    const { tasks, source, bus } = harness(true, async () => []);
    await bus.publish('channel', createInboundMessage({
      conversationId: 'signal:+15551234567', channelId: 'signal', senderId: '+15551234567', content: 'yes',
    }));
    expect(source.awaitingAnswers).toHaveBeenCalledWith({});
    expect(tasks[0]!.payload).not.toHaveProperty('awaitingAnswers');
  });

  it('never reads them on a turn from anyone else', async () => {
    const { tasks, source, bus } = harness(false, async () => [ask]);
    await bus.publish('channel', createInboundMessage({
      conversationId: 'signal:+15551234567', channelId: 'signal', senderId: '+15551234567', content: 'yes',
    }));
    expect(source.awaitingAnswers).not.toHaveBeenCalled();
    expect(tasks[0]!.payload).not.toHaveProperty('awaitingAnswers');
  });

  it('routes the turn without them when the read fails, and logs it', async () => {
    const { tasks, errorSpy, bus } = harness(true, async () => {
      throw new Error('connection reset');
    });
    await bus.publish('channel', createInboundMessage({
      conversationId: 'signal:+15551234567', channelId: 'signal', senderId: '+15551234567', content: 'yes',
    }));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.payload).not.toHaveProperty('awaitingAnswers');
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('awaiting'));
  });
});

// The open tasks a conversation created (#2742).
describe('Dispatcher conversation tasks (#2742)', () => {
  const task = { taskId: '11111111-1111-4111-8111-111111111111', title: 'Order from the bakery', status: 'waiting' };
  const none = { decayWarnings: 0, pendingApprovals: 0, principalTasks: 0 };

  function harness(principal: boolean, read: (conversationId: string) => Promise<typeof task[]>) {
    const logger = createLogger('error');
    const errorSpy = vi.spyOn(logger, 'error');
    const bus = new EventBus(logger);
    const tasks: AgentTaskEvent[] = [];
    const source = { counts: vi.fn(async () => none), conversationTasks: vi.fn(read) } satisfies PrincipalBacklogSource;
    new Dispatcher({ bus, logger, contactResolver: resolverFor(principal), principalBacklog: source }).register();
    bus.subscribe('agent.task', 'agent', (e) => {
      tasks.push(e as AgentTaskEvent);
    });
    return { tasks, source, errorSpy, bus };
  }
  const inbound = () => createInboundMessage({
    conversationId: 'signal:+15551234567', channelId: 'signal', senderId: '+15551234567', content: 'Approved',
  });

  it('lists the conversation\'s open tasks on a principal turn', async () => {
    const { tasks, source, bus } = harness(true, async () => [task]);
    await bus.publish('channel', inbound());
    expect(source.conversationTasks).toHaveBeenCalledWith('signal:+15551234567');
    expect(tasks[0]!.payload.conversationTasks).toEqual([task]);
  });

  it('never reads them on a turn from anyone else', async () => {
    const { tasks, source, bus } = harness(false, async () => [task]);
    await bus.publish('channel', inbound());
    expect(source.conversationTasks).not.toHaveBeenCalled();
    expect(tasks[0]!.payload).not.toHaveProperty('conversationTasks');
  });

  it('routes the turn without them when the read fails, and logs it', async () => {
    const { tasks, errorSpy, bus } = harness(true, async () => {
      throw new Error('connection reset');
    });
    await bus.publish('channel', inbound());
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.payload).not.toHaveProperty('conversationTasks');
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('open tasks'));
  });
});
