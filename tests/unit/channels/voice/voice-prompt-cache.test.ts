// voice-prompt-cache.test.ts — the Anthropic request two voice turns produce
// shares its cached prefix even when the clock and the agenda change (#2831).
//
// Builds each turn's messages with the same builders the runtime uses, sends
// them through AnthropicProvider with the SDK mocked, and compares the `system`
// param up to its last cache_control breakpoint.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnthropicProvider } from '../../../../src/agents/llm/anthropic.js';
import { ModelRegistry } from '../../../../src/agents/llm/model-registry.js';
import { historyCacheSegments } from '../../../../src/agents/llm/provider.js';
import type { Message, ToolDefinition } from '../../../../src/agents/llm/provider.js';
import { createSilentLogger } from '../../../../src/logger.js';
import { formatAgendaPromptBlock } from '../../../../src/meetings/agenda-prompt.js';
import { formatTimeContextBlock } from '../../../../src/time/time-context.js';
import {
  buildVoiceSystemPromptParts,
  voiceSystemMessages,
  VOICE_GREETING_INSTRUCTION,
} from '../../../../src/channels/voice/voice-runtime.js';

const mockCreate = vi.hoisted(() => vi.fn());

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockCreate, stream: vi.fn() };
  },
}));

type SystemBlock = { type: 'text'; text: string; cache_control?: { type: string } };

const TIMEZONE = 'America/Toronto';
const CONTACT_RECENT = '## Recent with this contact\n- signal · Dec 8 · Principal: hello';
const PRIORITIES = '## Principal priorities\nClose the Series A.';
const TOOLS: ToolDefinition[] = [
  { name: 'contact-lookup', description: 'Find a contact.', input_schema: { type: 'object', properties: {} } },
];

/** One spoken turn's messages, as the runtime assembles them. */
function turnMessages(opts: {
  at: Date;
  recap: boolean | null;
  greeting?: boolean;
}): Message[] {
  const prompt = buildVoiceSystemPromptParts({
    identityBlock: 'You are Vera, Chief of Staff.',
    specialistRoster: "- @calendar: Manages the principal's calendar",
    // Carries its own age, so it differs from turn to turn like the real block.
    outboundContextBlock: opts.greeting ? null : `## Outbound context\nPlaced ${opts.at.toISOString()}.`,
    timeContextBlock: formatTimeContextBlock(TIMEZONE, opts.at),
    prioritiesBlock: opts.greeting ? null : PRIORITIES,
    agendaBlock: formatAgendaPromptBlock(
      { loaded: [], index: [], notes: opts.recap === null ? null : { recap: opts.recap } },
      TIMEZONE,
    ),
    audience: { liveTurn: true },
  });
  return [
    ...voiceSystemMessages(prompt, CONTACT_RECENT, opts.greeting ? VOICE_GREETING_INSTRUCTION : undefined),
    { role: 'user', content: 'what is next' },
  ];
}

interface SentRequest {
  tools: unknown[];
  system: SystemBlock[];
  tool_choice?: unknown;
}

/** The Anthropic request for one voice turn. The greeting lists the tools but may not call them, as the runtime sends it. */
async function sent(messages: Message[], greeting = false): Promise<SentRequest> {
  mockCreate.mockClear();
  const provider = new AnthropicProvider('test-key', createSilentLogger(), new ModelRegistry(createSilentLogger()));
  await provider.chat({
    model: 'claude-haiku-4-5',
    messages,
    tools: TOOLS,
    ...(greeting ? { options: { toolChoice: 'none' } } : {}),
  });
  return mockCreate.mock.calls[0]![0] as SentRequest;
}

async function systemSent(messages: Message[]): Promise<SystemBlock[]> {
  return (await sent(messages)).system;
}

/** The system blocks up to and including the last one with a breakpoint. */
function cachedPrefix(system: SystemBlock[]): SystemBlock[] {
  const last = system.map(b => b.cache_control !== undefined).lastIndexOf(true);
  return system.slice(0, last + 1);
}

describe('voice prompt cache prefix (#2831)', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockCreate.mockResolvedValue({
      id: 'msg_1',
      model: 'claude-haiku-4-5',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: 'end_turn',
    });
  });

  it('two turns a minute apart, with different agenda state, send a byte-identical cached prefix', async () => {
    const first = await systemSent(turnMessages({ at: new Date('2026-12-08T16:31:10Z'), recap: null }));
    const second = await systemSent(turnMessages({ at: new Date('2026-12-08T16:32:40Z'), recap: true }));

    expect(JSON.stringify(cachedPrefix(second))).toBe(JSON.stringify(cachedPrefix(first)));
    // The turns did differ — only after the last breakpoint.
    expect(JSON.stringify(second)).not.toBe(JSON.stringify(first));
  });

  it('per-turn sections still reach the model, after the last breakpoint', async () => {
    const system = await systemSent(turnMessages({ at: new Date('2026-12-08T16:31:10Z'), recap: true }));
    const prefix = JSON.stringify(cachedPrefix(system));
    const tail = system.slice(cachedPrefix(system).length);

    expect(tail).toHaveLength(1);
    expect(tail[0]!.cache_control).toBeUndefined();
    expect(tail[0]!.text).toContain('## Current Date & Time');
    expect(tail[0]!.text).toContain(formatAgendaPromptBlock({ loaded: [], index: [], notes: { recap: true } }, TIMEZONE)!);
    expect(tail[0]!.text).toContain('## Outbound context');
    expect(prefix).not.toContain('Current Date & Time');
    expect(prefix).not.toContain('Outbound context');
    // Breakpoints: base and extended system blocks only (the tool list adds one more).
    expect(system.filter(b => b.cache_control !== undefined)).toHaveLength(2);
  });

  it('the greeting and the next turn share the cached prefix: tools, then the base block', async () => {
    const greetingRequest = await sent(turnMessages({ at: new Date('2026-12-08T16:31:00Z'), recap: null, greeting: true }), true);
    const turnRequest = await sent(turnMessages({ at: new Date('2026-12-08T16:31:20Z'), recap: null }));
    const greeting = greetingRequest.system;
    const turn = turnRequest.system;

    // Tools render ahead of system in the cache key, so they must match too.
    // tool_choice is outside the tools and system cache.
    expect(JSON.stringify(greetingRequest.tools)).toBe(JSON.stringify(turnRequest.tools));
    expect(greetingRequest.tool_choice).toEqual({ type: 'none' });
    expect(turnRequest.tool_choice).toBeUndefined();
    expect(greeting[0]).toEqual(turn[0]);
    expect(greeting[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(greeting[0]!.text).not.toContain(VOICE_GREETING_INSTRUCTION);
    // The greeting instruction is per-turn; the priorities join the turn's extended block.
    expect(greeting.at(-1)!.text).toContain(VOICE_GREETING_INSTRUCTION);
    expect(greeting.at(-1)!.cache_control).toBeUndefined();
    expect(turn[1]!.text).toBe(`${CONTACT_RECENT}\n\n${PRIORITIES}`);
  });

  it('a new working-memory summary re-writes only the extended block, not the base block', async () => {
    const at = new Date('2026-12-08T16:31:10Z');
    const withSummary = (summary: string | null): Message[] => {
      const turn = turnMessages({ at, recap: null });
      const system = turn.slice(0, -1);
      const user = turn.at(-1)!;
      const history = historyCacheSegments([
        ...(summary ? [{ role: 'system' as const, content: `[Conversation summary]\n${summary}` }] : []),
        { role: 'user', content: 'earlier question' },
        { role: 'assistant', content: 'earlier answer' },
      ]);
      return [...system, ...history, user];
    };
    const first = await systemSent(withSummary('They discussed the offsite.'));
    const second = await systemSent(withSummary('They discussed the offsite and the budget.'));
    const none = await systemSent(withSummary(null));

    expect(second[0]).toEqual(first[0]);
    expect(none[0]).toEqual(first[0]);
    expect(first[0]!.text).not.toContain('[Conversation summary]');
    expect(first[1]!.text).toBe(`${CONTACT_RECENT}\n\n${PRIORITIES}\n\n[Conversation summary]\nThey discussed the offsite.`);
    expect(first[1]!.cache_control).toEqual({ type: 'ephemeral' });
  });
});
