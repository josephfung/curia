// The after-the-turn intent check through the dispatcher (#2765): a live principal turn's own
// words are handed to the check once the turn has finished, and never before or for anyone else.

import { describe, it, expect } from 'vitest';
import { EventBus } from '../../../src/bus/bus.js';
import { createAgentResponse, createInboundMessage, type AgentTaskEvent, type OutboundMessageEvent } from '../../../src/bus/events.js';
import type { ContactResolver } from '../../../src/contacts/contact-resolver.js';
import { Dispatcher } from '../../../src/dispatch/dispatcher.js';
import type { InjectableInput, TurnLanes } from '../../../src/dispatch/turn-lanes.js';
import type { IntentCheckInput } from '../../../src/intent/intent-check.js';
import { createLogger } from '../../../src/logger.js';

function resolverFor(tier: 'principal' | 'external'): ContactResolver {
  return {
    resolve: async () => ({
      resolved: true,
      contactId: tier === 'principal' ? 'principal-1' : 'contact-1',
      displayName: tier === 'principal' ? 'Principal' : 'Someone',
      role: null,
      systemRole: tier,
      tier,
      kind: 'person',
      verified: tier === 'principal',
      kgNodeId: null,
      knowledgeSummary: '',
      authorization: null,
      contactConfidence: 0.9,
    }),
  } as unknown as ContactResolver;
}

interface Run {
  checks: IntentCheckInput[];
  checksBeforeReply: number;
  outbound: OutboundMessageEvent[];
  task: AgentTaskEvent;
}

async function runTurn(content: string, opts: { tier?: 'principal' | 'external'; hang?: boolean } = {}): Promise<Run> {
  const logger = createLogger('error');
  const bus = new EventBus(logger);
  const checks: IntentCheckInput[] = [];
  new Dispatcher({
    bus,
    logger,
    contactResolver: resolverFor(opts.tier ?? 'principal'),
    // A check that never settles must not hold the reply back.
    intentCheck: { check: (input) => { checks.push(input); return opts.hang ? new Promise<void>(() => {}) : Promise.resolve(); } },
  }).register();
  const tasks: AgentTaskEvent[] = [];
  const outbound: OutboundMessageEvent[] = [];
  bus.subscribe('agent.task', 'agent', (e) => { tasks.push(e as AgentTaskEvent); });
  bus.subscribe('outbound.message', 'channel', (e) => { outbound.push(e as OutboundMessageEvent); });
  await bus.publish('channel', createInboundMessage({
    conversationId: 'signal:+15551234567',
    channelId: 'signal',
    senderId: '+15551234567',
    content,
    metadata: { isGroup: false },
  }));
  expect(tasks).toHaveLength(1);
  const task = tasks[0]!;
  const checksBeforeReply = checks.length;
  await bus.publish('agent', createAgentResponse({
    agentId: 'coordinator',
    conversationId: task.payload.conversationId,
    content: 'Done.',
    parentEventId: task.id,
  }));
  return { checks, checksBeforeReply, outbound, task };
}

describe('Dispatcher — intent check (#2765)', () => {
  it("hands a live principal turn's own words to the check once the turn has finished", async () => {
    const run = await runTurn('cant do 2, bump to fri?');
    expect(run.checksBeforeReply).toBe(0);
    expect(run.checks).toEqual([{
      taskEventId: run.task.id,
      conversationId: 'signal:+15551234567',
      channelId: 'signal',
      text: 'cant do 2, bump to fri?',
    }]);
  });

  it('sends only the principal\'s own words, not text they quoted', async () => {
    const run = await runTurn('Sure, go ahead\n\n> Can we move to Friday?');
    expect(run.checks).toHaveLength(1);
    expect(run.checks[0]!.text).not.toContain('Can we move to Friday');
    expect(run.checks[0]!.text).toContain('Sure, go ahead');
  });

  it('does not check a turn from anyone but the principal', async () => {
    const run = await runTurn('Can we move our 2pm to Friday?', { tier: 'external' });
    expect(run.checks).toHaveLength(0);
  });

  it('relays the reply without waiting for the check', async () => {
    const run = await runTurn('Push my 2pm to Thursday', { hang: true });
    expect(run.checks).toHaveLength(1);
    expect(run.outbound).toHaveLength(1);
  });

  it('does not check the operator\'s chat with the setup guide', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    const checks: IntentCheckInput[] = [];
    new Dispatcher({ bus, logger, contactResolver: resolverFor('principal'), intentCheck: { check: async (i) => { checks.push(i); } } }).register();
    const tasks: AgentTaskEvent[] = [];
    bus.subscribe('agent.task', 'agent', (e) => { tasks.push(e as AgentTaskEvent); });
    await bus.publish('channel', createInboundMessage({
      conversationId: 'web-thread', channelId: 'web', senderId: 'ceo-web-user',
      content: 'Move my 2pm to Friday', metadata: { trustLevel: 'medium', setupGuide: true },
    }));
    expect(tasks[0]!.payload.agentId).toBe('setup-wizard');
    await bus.publish('agent', createAgentResponse({ agentId: 'setup-wizard', conversationId: 'web-thread', content: 'Ok.', parentEventId: tasks[0]!.id }));
    expect(checks).toHaveLength(0);
  });

  it('labels a principal message drained into the turn together with the first', async () => {
    const logger = createLogger('error');
    const bus = new EventBus(logger);
    let drained: ((host: string, input: InjectableInput) => void) | undefined;
    // Lanes off, so only the drain hook matters (as in dispatcher-lane-drain.test.ts).
    const turnLanes = {
      enabled: false,
      markIntakeSettled: () => undefined,
      onDrained: (listener: (host: string, input: InjectableInput) => void) => { drained = listener; },
    } as unknown as TurnLanes;
    const checks: IntentCheckInput[] = [];
    new Dispatcher({ bus, logger, contactResolver: resolverFor('principal'), turnLanes, intentCheck: { check: async (i) => { checks.push(i); } } }).register();
    const tasks: AgentTaskEvent[] = [];
    bus.subscribe('agent.task', 'agent', (e) => { tasks.push(e as AgentTaskEvent); });
    await bus.publish('channel', createInboundMessage({
      conversationId: 'signal:+15551234567', channelId: 'signal', senderId: '+15551234567',
      content: 'Thanks for the summary', metadata: { isGroup: false },
    }));
    const host = tasks[0]!;
    drained!(host.id, { liveTurn: true, channelId: 'signal', originalContent: 'and move my 3pm to Friday' } as InjectableInput);
    await bus.publish('agent', createAgentResponse({ agentId: 'coordinator', conversationId: host.payload.conversationId, content: 'Done.', parentEventId: host.id }));
    expect(checks).toHaveLength(1);
    expect(checks[0]!.text).toBe('Thanks for the summary\n\nand move my 3pm to Friday');
  });
});
