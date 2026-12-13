// A late-delegation wake carries no senderContext: nobody sent a message, Curia is reporting a
// result to itself (#2811). It does carry the originator the harness stamped when the request
// arrived. The runtime used to ignore that on a real channel and render the unresolved-sender
// LOW-TRUST block, so a woken turn refused to give the principal the calendar they asked for.

import { describe, expect, it, vi } from 'vitest';
import { AgentRuntime } from '../../../src/agents/runtime.js';
import type { LLMProvider } from '../../../src/agents/llm/provider.js';
import { EventBus } from '../../../src/bus/bus.js';
import { createAgentTask } from '../../../src/bus/events.js';
import { createLogger } from '../../../src/logger.js';
import { makeWakeContext } from '../../../src/autonomy/effective-standing.js';
import { UNRESOLVED_SENDER_HEAD } from '../../../src/agents/prompts/sender-line.js';

const PROVENANCE = { requestedModel: 'mock-model', actualModel: 'mock-model', providerRequestId: 'msg_mock' } as const;

const LOW_TRUST = 'AUTHORIZATION: LOW-TRUST SENDER';
const NOT_PRINCIPAL = 'This sender is not the principal.';
const UNAUTH_PRINCIPAL = 'its channel did not prove they sent it';

function originator(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contactId: 'contact-principal',
    systemRole: 'principal',
    channel: 'signal',
    initiatedAt: '2026-11-28T14:00:00.000Z',
    tier: 'principal',
    authenticated: true,
    ...overrides,
  };
}

/** Run one wake turn through the runtime and return every system message it was given. */
async function wakeSystemMessages(opts: {
  originator?: unknown;
  syntheticTurn?: boolean;
  lateDelegation?: boolean;
  channelId?: string;
  systemPrompt?: string;
  logger?: ReturnType<typeof createLogger>;
}): Promise<string> {
  const bus = new EventBus(createLogger('error'));
  const provider: LLMProvider & { chat: ReturnType<typeof vi.fn> } = {
    id: 'mock',
    chat: vi.fn(async () => ({
      type: 'text' as const,
      content: 'Here is your calendar.',
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
      provenance: PROVENANCE,
    })),
  };
  new AgentRuntime({
    agentId: 'coordinator',
    systemPrompt: opts.systemPrompt ?? 'You are helpful.',
    provider,
    resolvedModel: 'mock-model',
    bus,
    logger: opts.logger ?? createLogger('error'),
  }).register();

  // Shaped like publishLateWake's event (src/agents/late-delegation.ts).
  await bus.publish('system', createAgentTask({
    agentId: 'coordinator',
    conversationId: 'conv-late-wake',
    channelId: opts.channelId ?? 'signal',
    senderId: '+15555550100',
    content: 'The calendar delegation you were waiting on has finished. Result: ...',
    syntheticTurn: opts.syntheticTurn ?? true,
    metadata: {
      ...(opts.originator !== undefined && { originator: opts.originator }),
      wakeContext: makeWakeContext(true),
      ...((opts.lateDelegation ?? true) && { lateDelegation: { agent: 'calendar', task: 'tomorrow' } }),
    },
    parentEventId: 'delegate-evt-1',
  }));

  const messages = provider.chat.mock.calls[0]![0].messages as Array<{ role: string; content: string }>;
  return messages.filter(m => m.role === 'system').map(m => m.content).join('\n---\n');
}

describe('late-delegation wake: sender block from the stored originator (#2811)', () => {
  it('renders an authenticated principal originator as the principal, not LOW-TRUST', async () => {
    const block = await wakeSystemMessages({ originator: originator() });
    expect(block).toContain('Current sender: the principal (principal)');
    expect(block).not.toContain(UNRESOLVED_SENDER_HEAD);
    expect(block).not.toContain(LOW_TRUST);
    expect(block).not.toContain(NOT_PRINCIPAL);
    expect(block).not.toContain(UNAUTH_PRINCIPAL);
    // Framed as a follow-up to the earlier request, not a fresh message from them.
    expect(block).toContain('No one sent a new message');
    expect(block).toContain('2026-11-28T14:00:00.000Z');
  });

  it('renders a known-tier contact originator as not the principal, without an authorization grant', async () => {
    const block = await wakeSystemMessages({
      originator: originator({ contactId: 'contact-k', systemRole: null, tier: 'known' }),
    });
    expect(block).toContain(NOT_PRINCIPAL);
    expect(block).toContain('not re-evaluated');
    // May finish what the original request covered; no new action.
    expect(block).toContain('take no new action on their behalf that the original request did not cover');
    expect(block).not.toContain('(principal)');
    expect(block).not.toContain(UNRESOLVED_SENDER_HEAD);
  });

  // Operator conversations design §2: a late follow-up for the operator says so, with the same
  // proven / unproven split as the live turn.
  it('renders an operator originator with the operator line, or the unproven line when not authenticated', async () => {
    const proven = await wakeSystemMessages({ originator: originator({ contactId: 'contact-o', systemRole: null, tier: 'known', operator: true, authenticated: true }) });
    expect(proven).toContain('This sender is the operator');
    const unproven = await wakeSystemMessages({ originator: originator({ contactId: 'contact-o', systemRole: null, tier: 'known', operator: true, authenticated: false }) });
    expect(unproven).toContain('This message matches the operator\'s address, but its channel did not prove they sent it.');
    expect(unproven).not.toContain('This sender is the operator');
  });

  it('renders a trusted-tier contact originator report-only, like known', async () => {
    const block = await wakeSystemMessages({
      originator: originator({ contactId: 'contact-t', systemRole: null, tier: 'trusted' }),
    });
    expect(block).toContain('take no new action on their behalf that the original request did not cover');
  });

  it('drops the block with an error when the sender_context budget refuses it, without falling to LOW-TRUST', async () => {
    const logger = createLogger('error');
    const errorSpy = vi.spyOn(logger, 'error');
    // A system prompt larger than the whole window leaves no room for sender context.
    const block = await wakeSystemMessages({
      originator: originator(),
      systemPrompt: 'x'.repeat(2_000_000),
      logger,
    });
    expect(block).not.toContain('LATE DELEGATION FOLLOW-UP');
    expect(block).not.toContain(LOW_TRUST);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-late-wake' }),
      expect.stringContaining('Late-wake sender block dropped by context budget'),
    );
  });

  it('renders a blocked-tier contact originator as BLOCKED', async () => {
    const block = await wakeSystemMessages({
      originator: originator({ contactId: 'contact-b', systemRole: null, tier: 'blocked' }),
    });
    expect(block).toContain('This sender is BLOCKED');
  });

  it.each([
    ['authenticated: false', { authenticated: false }],
    ['authenticated absent', { authenticated: undefined }],
  ])('does not render a principal originator with %s as an authenticated principal', async (_label, overrides) => {
    const block = await wakeSystemMessages({ originator: originator({ channel: 'sms', ...overrides }) });
    expect(block).toContain('Current sender: the principal (principal)');
    // The same line the live turn gives an unauthenticated principal match.
    expect(block).toContain(UNAUTH_PRINCIPAL);
  });

  it.each([
    ['no originator', undefined],
    ['a malformed originator', { channel: 'signal' }],
    ['an originator with an unrecognised tier', originator({ systemRole: null, tier: 'vip' })],
    ['a non-principal originator with no tier', originator({ systemRole: null, tier: null })],
    // stampOriginator's unresolved-sender shape: raw channel id as contactId, tier 'unknown'.
    ['an unresolved-sender stamp', originator({ contactId: '+15555550100', systemRole: null, tier: 'unknown' })],
    ['a resolved unknown-tier contact', originator({ contactId: 'contact-x', systemRole: null, tier: 'unknown' })],
    ['a principal originator with a null tier', originator({ tier: null })],
    ['an agent originator',originator({ systemRole: 'agent', tier: null })],
    ['a non-principal role claiming the principal tier', originator({ systemRole: null, tier: 'principal' })],
  ])('still fails closed to LOW-TRUST with %s', async (_label, orig) => {
    const block = await wakeSystemMessages({ originator: orig });
    expect(block).toContain(UNRESOLVED_SENDER_HEAD);
    expect(block).toContain(LOW_TRUST);
  });

  it('does not apply to a non-synthetic task carrying lateDelegation metadata', async () => {
    const block = await wakeSystemMessages({ originator: originator(), syntheticTurn: false });
    expect(block).toContain(UNRESOLVED_SENDER_HEAD);
    expect(block).not.toContain('Current sender: the principal');
  });

  it('does not apply to a synthetic turn that is not a late-delegation wake', async () => {
    const block = await wakeSystemMessages({ originator: originator(), lateDelegation: false });
    expect(block).toContain(UNRESOLVED_SENDER_HEAD);
    expect(block).not.toContain('Current sender: the principal');
  });
});
