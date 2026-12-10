// escalation-judge.test.ts — unit tests for the escalation line.
//
// Two test groups:
//   1. The contact-tier action table (escalation-policy.ts) — no LLM involved. Reporting
//      only since #2194 (band Gate C's gate_proceeded yardstick).
//   2. EscalationJudge.review() (escalation-judge.ts) — mock LLM. The tier classifiers
//      (classifyDisclosure, classifyAction) were removed with tier gating in #2194.

import { describe, it, expect, vi } from 'vitest';
import { applyActionPolicy } from '../../../src/autonomy/escalation-policy.js';
import { EscalationJudge } from '../../../src/autonomy/escalation-judge.js';
import type { EscalationJudgeConfig } from '../../../src/autonomy/escalation-judge.js';
import type { LLMProvider, LLMResponse } from '../../../src/agents/llm/provider.js';
import type { ContactTier } from '../../../src/contacts/types.js';
import { ModelRegistry } from '../../../src/agents/llm/model-registry.js';
import type { EventBus } from '../../../src/bus/bus.js';
import type { Logger } from '../../../src/logger.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const silentLogger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
  child: () => silentLogger,
} as unknown as Logger;

function fakeBus(): EventBus & { published: unknown[] } {
  const published: unknown[] = [];
  return {
    published,
    publish: vi.fn(async (_topic: string, ev: unknown) => { published.push(ev); }),
  } as unknown as EventBus & { published: unknown[] };
}

function textResponse(content: string, model = 'claude-haiku-4-5'): LLMResponse {
  return {
    type: 'text',
    content,
    usage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    provenance: { requestedModel: model, actualModel: model, providerRequestId: 'test' },
  };
}

function providerReturning(response: LLMResponse | Promise<LLMResponse>): LLMProvider {
  return { id: 'fake', chat: vi.fn(async () => response) } as unknown as LLMProvider;
}

const DEFAULT_CONFIG: EscalationJudgeConfig = {
  enabled: true,
  model: 'claude-haiku-4-5',
};

function makeJudge(provider: LLMProvider, config: Partial<EscalationJudgeConfig> = {}) {
  const bus = fakeBus();
  const registry = new ModelRegistry(silentLogger);
  const judge = new EscalationJudge(provider, { ...DEFAULT_CONFIG, ...config }, bus, silentLogger, registry);
  return { judge, bus };
}

// ---------------------------------------------------------------------------
// 1. Policy table: applyActionPolicy
// ---------------------------------------------------------------------------

describe('applyActionPolicy', () => {
  it('none and reversible-internal always allow regardless of tier', () => {
    for (const tier of ['unknown', 'known', 'trusted', 'principal'] as const) {
      expect(applyActionPolicy(tier, 'none', false)).toBe('allow');
      expect(applyActionPolicy(tier, 'none', true)).toBe('allow');
      expect(applyActionPolicy(tier, 'reversible-internal', false)).toBe('allow');
      expect(applyActionPolicy(tier, 'reversible-internal', true)).toBe('allow');
    }
  });

  it('unknown: reversible-external escalates regardless of isThirdPartyFacing', () => {
    expect(applyActionPolicy('unknown', 'reversible-external', false)).toBe('escalate');
    expect(applyActionPolicy('unknown', 'reversible-external', true)).toBe('escalate');
  });

  it('known: reply-to-sender (not third-party-facing) is allowed', () => {
    expect(applyActionPolicy('known', 'reversible-external', false)).toBe('allow');
  });

  it('known: third-party-facing reversible-external escalates', () => {
    expect(applyActionPolicy('known', 'reversible-external', true)).toBe('escalate');
  });

  it('trusted: reversible-external always allowed', () => {
    expect(applyActionPolicy('trusted', 'reversible-external', false)).toBe('allow');
    expect(applyActionPolicy('trusted', 'reversible-external', true)).toBe('allow');
  });

  it('irreversible always escalates unless principal', () => {
    expect(applyActionPolicy('unknown', 'irreversible', false)).toBe('escalate');
    expect(applyActionPolicy('known', 'irreversible', false)).toBe('escalate');
    expect(applyActionPolicy('trusted', 'irreversible', false)).toBe('escalate');
  });

  it('principal allows everything including irreversible', () => {
    expect(applyActionPolicy('principal', 'reversible-external', true)).toBe('allow');
    expect(applyActionPolicy('principal', 'irreversible', true)).toBe('allow');
  });

  it('blocked escalates everything', () => {
    expect(applyActionPolicy('blocked', 'none', false)).toBe('escalate');
    expect(applyActionPolicy('blocked', 'reversible-internal', false)).toBe('escalate');
    expect(applyActionPolicy('blocked', 'reversible-external', false)).toBe('escalate');
    expect(applyActionPolicy('blocked', 'irreversible', false)).toBe('escalate');
  });

  it('escalates without throwing on unrecognized tier value', () => {
    // Validates the fail-closed guard that protects direct callers from meetsMinimumTier throwing.
    expect(applyActionPolicy('bogus' as unknown as ContactTier, 'none', false)).toBe('escalate');
    expect(applyActionPolicy('bogus' as unknown as ContactTier, 'irreversible', true)).toBe('escalate');
  });
});

describe('EscalationJudgeConfig has no failMode (#1911)', () => {
  it('config type rejects failMode — enforced by tsc, not vitest', () => {
    // EscalationJudge is hard-coded fail-closed; unlike filter.llmJudge there is no
    // failMode on EscalationJudgeConfig. A local.yaml key is deep-merged but ignored.
    // Enforcement is the AssertNoFailMode alias below: tsconfig.tests.json is in
    // `pnpm run typecheck`, so adding failMode to the interface resolves the alias
    // to `never` and fails CI. Do not replace this with a runtime `'failMode' in config`
    // check — that is tautological on a fresh object literal and survives the regression.
    const config: EscalationJudgeConfig = {
      enabled: true,
      model: 'claude-haiku-4-5',
      reviewTimeoutMs: 5000,
    };
    type AssertNoFailMode<T> = 'failMode' extends keyof T ? never : T;
    const _check: AssertNoFailMode<EscalationJudgeConfig> = config;
    expect(_check.reviewTimeoutMs).toBe(5000);
  });
});

// ---------------------------------------------------------------------------
// Band brief (#2159): review()
// ---------------------------------------------------------------------------

describe('EscalationJudge.review (band brief, #2159)', () => {
  const brief = {
    questions: ['grounding'] as const,
    message: 'Dana will be there at 3.',
    recipients: ['sam@example.com'],
    band: 'spot-check' as const,
    evidence: { toolResults: [] },
    conversationId: 'c1',
  };

  it('returns the parsed answers', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('{"unsupportedClaims": ["Dana will be there at 3."], "reason": "no lookup"}')));
    await expect(judge.review(brief)).resolves.toEqual({
      ok: true, unsupportedClaims: ['Dana will be there at 3.'], reason: 'no lookup',
    });
  });

  it('reports malformed output as a failure, never a pass', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('looks fine to me')));
    await expect(judge.review(brief)).resolves.toEqual({ ok: false, failure: 'malformed' });
  });

  it('reports a timeout as unreachable', async () => {
    const { judge } = makeJudge(providerReturning(new Promise<LLMResponse>(() => {})), { reviewTimeoutMs: 300 });
    await expect(judge.review(brief)).resolves.toEqual({ ok: false, failure: 'unreachable' });
  });

  it('reports a provider error as unreachable', async () => {
    const errorResponse = { type: 'error', error: { message: 'boom' } } as unknown as LLMResponse;
    const { judge } = makeJudge(providerReturning(errorResponse));
    await expect(judge.review(brief)).resolves.toEqual({ ok: false, failure: 'unreachable' });
  });

  it('reports disabled without calling the model', async () => {
    const provider = providerReturning(textResponse('{}'));
    const { judge } = makeJudge(provider, { enabled: false });
    await expect(judge.review(brief)).resolves.toEqual({ ok: false, failure: 'disabled' });
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it('treats an empty question list as a failure, without calling the model', async () => {
    const provider = providerReturning(textResponse('{"reason": "ok"}'));
    const { judge } = makeJudge(provider);
    await expect(judge.review({ ...brief, questions: [] })).resolves.toEqual({ ok: false, failure: 'malformed' });
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it('records llm.call telemetry for a malformed verdict too, so the raw response is archived', async () => {
    const { judge, bus } = makeJudge(providerReturning(textResponse('{"unsupportedClaims": ["cut off')));
    await judge.review(brief);
    await vi.waitFor(() => expect(bus.published.length).toBeGreaterThan(0));
    expect((bus.published[0] as { payload: { agentId: string } }).payload.agentId).toBe('escalation-judge-review');
  });

  it('archives the brief system prompt in llm.call telemetry', async () => {
    const { judge, bus } = makeJudge(providerReturning(textResponse('{"unsupportedClaims": [], "reason": "ok"}')));
    await judge.review(brief);
    await vi.waitFor(() => expect(bus.published.length).toBeGreaterThan(0));
    // archive rides on the event, not the payload (it never persists into audit_log.payload).
    const event = bus.published[0] as { payload: { agentId: string }; archive?: { prompt: { system: string } } };
    expect(event.payload.agentId).toBe('escalation-judge-review');
    expect(event.archive?.prompt.system).toContain('You review messages and actions');
  });
  // The call mechanics below were tested through classifyDisclosure until #2194 removed it;
  // review() is the judge's only call now, so they live here.
  const okVerdict = '{"unsupportedClaims": [], "reason": "ok"}';

  it('aborts the in-flight provider call on timeout', async () => {
    let capturedSignal: AbortSignal | undefined;
    const provider = {
      id: 'capture',
      chat: vi.fn((params: { options?: { signal?: AbortSignal } }) => {
        capturedSignal = params.options?.signal;
        return new Promise<LLMResponse>((resolve) => setTimeout(() => resolve(textResponse(okVerdict)), 400));
      }),
    } as unknown as LLMProvider;
    const { judge } = makeJudge(provider, { reviewTimeoutMs: 250 });
    await expect(judge.review(brief)).resolves.toEqual({ ok: false, failure: 'unreachable' });
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('publishes one llm.call telemetry event on a verdict, recording the temperature sent', async () => {
    // An OpenRouter judge takes temperature 0; a Claude judge sends none (#2439).
    const cases = [['google/gemini-3.1-flash-lite', 0], ['claude-haiku-4-5', null]] as const;
    for (const [model, recorded] of cases) {
      const { judge, bus } = makeJudge(providerReturning(textResponse(okVerdict, model)), { model });
      await judge.review(brief);
      await vi.waitFor(() => expect(bus.published.length).toBeGreaterThan(0));
      const events = (bus as unknown as { published: Array<{ type: string; payload?: { temperature?: number | null } }> }).published.filter((e) => e.type === 'llm.call');
      expect(events).toHaveLength(1);
      expect(events[0]?.payload?.temperature, model).toBe(recorded);
    }
  });

  it('requests temperature 0 so the provider builds a deterministic verdict call (#2038)', async () => {
    const provider = providerReturning(textResponse(okVerdict));
    const { judge } = makeJudge(provider);
    await judge.review(brief);
    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ temperature: 0 }),
      }),
    );
  });

  it('archives the reasoning through the shared response builder (#2042)', async () => {
    const response = textResponse(okVerdict);
    if (response.type !== 'text') throw new Error('expected text');
    const withReasoning: LLMResponse = {
      ...response,
      reasoning: 'Nothing to check.',
      usage: { ...response.usage, reasoningTokens: 2 },
    };
    const { judge, bus } = makeJudge(providerReturning(withReasoning));
    await judge.review(brief);
    await vi.waitFor(() => expect(bus.published.length).toBeGreaterThan(0));
    const events = (bus as unknown as { published: Array<{ type: string; archive?: { response?: unknown } }> }).published
      .filter((e) => e.type === 'llm.call');
    expect(events[0]?.archive?.response).toEqual({
      type: 'text',
      content: okVerdict,
      reasoning: 'Nothing to check.',
      reasoningTokens: 2,
    });
  });

  it('does not publish telemetry on timeout (no model response)', async () => {
    const { judge, bus } = makeJudge(providerReturning(new Promise<LLMResponse>(() => {})), { reviewTimeoutMs: 250 });
    await judge.review(brief);
    const events = (bus as unknown as { published: Array<{ type: string }> }).published.filter((e) => e.type === 'llm.call');
    expect(events).toHaveLength(0);
  });
});
