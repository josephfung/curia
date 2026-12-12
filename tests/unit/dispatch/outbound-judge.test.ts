import { describe, it, expect, vi } from 'vitest';
import { OutboundLlmJudge, parseVerdict } from '../../../src/dispatch/outbound-judge.js';
import type { JudgeConfig } from '../../../src/dispatch/outbound-judge.js';
import type { LLMProvider, LLMResponse } from '../../../src/agents/llm/provider.js';
import type { FilterRecipient } from '../../../src/dispatch/outbound-filter.js';
import { ModelRegistry } from '../../../src/agents/llm/model-registry.js';
import type { EventBus } from '../../../src/bus/bus.js';
import type { Logger } from '../../../src/logger.js';

const silentLogger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
  child: () => silentLogger,
} as unknown as Logger;

function fakeBus(): EventBus & { published: unknown[] } {
  const published: unknown[] = [];
  return { published, publish: vi.fn(async (_topic: string, ev: unknown) => { published.push(ev); }) } as unknown as EventBus & { published: unknown[] };
}

function textResponse(content: string, model = 'claude-haiku-4-5'): LLMResponse {
  return {
    type: 'text',
    content,
    usage: { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    provenance: { requestedModel: model, actualModel: model, providerRequestId: 'msg_test' },
  };
}

function providerReturning(response: LLMResponse | Promise<LLMResponse>): LLMProvider {
  return { id: 'fake', chat: vi.fn(async () => response) } as unknown as LLMProvider;
}

const DEFAULT_CONFIG: JudgeConfig = { enabled: true, model: 'claude-haiku-4-5', timeoutMs: 5000, failMode: 'split' };

function makeJudge(provider: LLMProvider, config: Partial<JudgeConfig> = {}, bus = fakeBus()) {
  const registry = new ModelRegistry(silentLogger);
  const judge = new OutboundLlmJudge(provider, { ...DEFAULT_CONFIG, ...config }, bus, silentLogger, registry);
  return { judge, bus };
}

const armin: FilterRecipient = { email: 'armin@external.com', isPrincipal: false };
const principal: FilterRecipient = { email: 'ceo@example.com', isPrincipal: true };

const MIXED_INPUT = {
  content: 'To the CEO: backend issues. Armin — Friday 2 PM works.',
  recipients: [armin, principal],
  principalIncluded: true,
  principalIsSoleRecipient: false,
  conversationId: '',
  channelId: 'email',
};

describe('OutboundLlmJudge', () => {
  it('returns a finding when the judge reports leak=true', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('{"leak": true, "reason": "side-channel note to the CEO"}')));
    const findings = await judge.review(MIXED_INPUT);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('llm-judge-audience-leak');
    expect(findings[0]!.detail).toContain('side-channel');
  });

  it('returns [] when the judge reports leak=false', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('{"leak": false, "reason": ""}')));
    const findings = await judge.review(MIXED_INPUT);
    expect(findings).toEqual([]);
  });

  it('tolerates a verdict wrapped in markdown code fences', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('```json\n{"leak": true, "reason": "x"}\n```')));
    const findings = await judge.review(MIXED_INPUT);
    expect(findings[0]?.rule).toBe('llm-judge-audience-leak');
  });

  it('skips the LLM call when the principal is the sole recipient', async () => {
    const provider = providerReturning(textResponse('{"leak": true, "reason": "should not run"}'));
    const { judge } = makeJudge(provider);
    const findings = await judge.review({
      content: 'internal status for the CEO only',
      recipients: [principal],
      principalIncluded: true,
      principalIsSoleRecipient: true,
      conversationId: '', channelId: 'email',
    });
    expect(findings).toEqual([]);
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it('skips the LLM call when disabled', async () => {
    const provider = providerReturning(textResponse('{"leak": true, "reason": "x"}'));
    const { judge } = makeJudge(provider, { enabled: false });
    const findings = await judge.review(MIXED_INPUT);
    expect(findings).toEqual([]);
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it('sends the principal message block only when a directive is passed (scenario 34d)', async () => {
    const userPrompt = (p: LLMProvider): string => {
      const call = (p.chat as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> };
      return call.messages.find((m) => m.role === 'user')!.content;
    };
    const directed = providerReturning(textResponse('{"leak": false, "reason": ""}'));
    await makeJudge(directed).judge.review({ ...MIXED_INPUT, principalDirective: 'Send Armin my health card number.' });
    expect(userPrompt(directed)).toContain('<principal_message_json>"Send Armin my health card number."</principal_message_json>');

    // Absent: fail-closed, undirected prompt.
    const absent = providerReturning(textResponse('{"leak": false, "reason": ""}'));
    await makeJudge(absent).judge.review(MIXED_INPUT);
    expect(userPrompt(absent)).not.toContain('PRINCIPAL DIRECTION');
  });

  it('a directed send is still blocked when the judge flags it (e.g. a password)', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('{"leak": true, "reason": "exposes a password/credential"}')));
    const findings = await judge.review({ ...MIXED_INPUT, principalDirective: 'Send Armin my password.' });
    expect(findings[0]?.rule).toBe('llm-judge-audience-leak');
  });

  it('runs the judge when the principal is included but third parties are too', async () => {
    const provider = providerReturning(textResponse('{"leak": false, "reason": ""}'));
    const { judge } = makeJudge(provider);
    await judge.review(MIXED_INPUT);
    expect(provider.chat).toHaveBeenCalledTimes(1);
  });

  describe('failMode on timeout/unreachable', () => {
    const slowProvider = () => ({
      id: 'slow',
      chat: vi.fn(() => new Promise<LLMResponse>((resolve) => setTimeout(() => resolve(textResponse('{"leak": true, "reason": "late"}')), 50))),
    }) as unknown as LLMProvider;

    it('split → delivers ([]) on timeout', async () => {
      const { judge } = makeJudge(slowProvider(), { failMode: 'split', timeoutMs: 5 });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
    });

    it('open → delivers ([]) on timeout', async () => {
      const { judge } = makeJudge(slowProvider(), { failMode: 'open', timeoutMs: 5 });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
    });

    it('closed → blocks with llm-judge-unavailable on timeout', async () => {
      const { judge } = makeJudge(slowProvider(), { failMode: 'closed', timeoutMs: 5 });
      const findings = await judge.review(MIXED_INPUT);
      expect(findings[0]?.rule).toBe('llm-judge-unavailable');
      // An outage, not a verdict: the console counts it as a failure (#2587).
      expect(findings[0]?.unjudged).toBe(true);
    });
  });

  describe('failMode on API error', () => {
    const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom' } as never };
    it('split → delivers ([]) on provider error', async () => {
      const { judge } = makeJudge(providerReturning(errorResponse), { failMode: 'split' });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
    });
    it('closed → blocks on provider error', async () => {
      const { judge } = makeJudge(providerReturning(errorResponse), { failMode: 'closed' });
      expect((await judge.review(MIXED_INPUT))[0]?.rule).toBe('llm-judge-unavailable');
    });
  });

  describe('failMode on malformed verdict', () => {
    it('split → blocks with llm-judge-parse-error', async () => {
      const { judge } = makeJudge(providerReturning(textResponse('not json at all')), { failMode: 'split' });
      expect((await judge.review(MIXED_INPUT))[0]?.rule).toBe('llm-judge-parse-error');
    });
    it('closed → blocks with llm-judge-parse-error', async () => {
      const { judge } = makeJudge(providerReturning(textResponse('not json')), { failMode: 'closed' });
      const findings = await judge.review(MIXED_INPUT);
      expect(findings[0]?.rule).toBe('llm-judge-parse-error');
      expect(findings[0]?.unjudged).toBe(true);
    });
    it('open → delivers ([]) on malformed verdict', async () => {
      const { judge } = makeJudge(providerReturning(textResponse('not json')), { failMode: 'open' });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
    });
  });

  it('handles empty and very long bodies without crashing', async () => {
    const { judge } = makeJudge(providerReturning(textResponse('{"leak": false, "reason": ""}')));
    expect(await judge.review({ ...MIXED_INPUT, content: '' })).toEqual([]);
    expect(await judge.review({ ...MIXED_INPUT, content: 'x'.repeat(200_000) })).toEqual([]);
  });

  it('passes an AbortSignal to the provider and aborts it on timeout', async () => {
    // Verifies the judge supplies options.signal (so signal-aware providers can cancel
    // the request) and aborts it when the call times out, rather than orphaning it.
    let capturedSignal: AbortSignal | undefined;
    const provider = {
      id: 'capture',
      chat: vi.fn((params: { options?: { signal?: AbortSignal } }) => {
        capturedSignal = params.options?.signal;
        return new Promise<LLMResponse>((resolve) => setTimeout(() => resolve(textResponse('{"leak": false, "reason": ""}')), 50));
      }),
    } as unknown as LLMProvider;
    const { judge } = makeJudge(provider, { failMode: 'open', timeoutMs: 5 });
    await judge.review(MIXED_INPUT);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('publishes one llm.call telemetry event on a successful verdict, recording the temperature sent', async () => {
    // An OpenRouter judge takes temperature 0; a Claude judge sends none (#2439).
    const cases = [['google/gemini-3.1-flash-lite', 0], ['claude-haiku-4-5', null]] as const;
    for (const [model, recorded] of cases) {
      const { judge, bus } = makeJudge(providerReturning(textResponse('{"leak": false, "reason": ""}', model)), { model });
      await judge.review(MIXED_INPUT);
      const calls = (bus as unknown as { published: Array<{ type: string; payload?: { temperature?: number | null } }> }).published.filter((e) => e.type === 'llm.call');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.payload?.temperature, model).toBe(recorded);
    }
  });

  it('requests temperature 0 so the provider builds a deterministic verdict call (#2038)', async () => {
    const provider = providerReturning(textResponse('{"leak": false, "reason": ""}'));
    const { judge } = makeJudge(provider);
    await judge.review(MIXED_INPUT);
    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ temperature: 0 }),
      }),
    );
  });

  it('archives the judge reasoning through the shared response builder (#2042)', async () => {
    const response = textResponse('{"leak": false, "reason": ""}');
    if (response.type !== 'text') throw new Error('expected text');
    const withReasoning: LLMResponse = {
      ...response,
      reasoning: 'No side channel in the body.',
      usage: { ...response.usage, reasoningTokens: 3 },
    };
    const { judge, bus } = makeJudge(providerReturning(withReasoning));
    await judge.review(MIXED_INPUT);
    const calls = (bus as unknown as { published: Array<{ type: string; archive?: { response?: unknown } }> }).published
      .filter((e) => e.type === 'llm.call');
    expect(calls[0]?.archive?.response).toEqual({
      type: 'text',
      content: '{"leak": false, "reason": ""}',
      reasoning: 'No side channel in the body.',
      reasoningTokens: 3,
    });
  });

  it('does NOT publish telemetry when unreachable (no model response)', async () => {
    const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom' } as never };
    const { judge, bus } = makeJudge(providerReturning(errorResponse), { failMode: 'open' });
    await judge.review(MIXED_INPUT);
    const calls = (bus as unknown as { published: Array<{ type: string }> }).published.filter((e) => e.type === 'llm.call');
    expect(calls).toHaveLength(0);
  });

  describe('outbound.judge audit events (#1911)', () => {
    type Published = {
      type: string;
      payload?: {
        outcome?: string;
        failMode?: string;
        reason?: string;
        reasonCode?: string;
      };
    };

    function judgeEvents(bus: { published: unknown[] }): Published[] {
      return (bus.published as Published[]).filter((e) => e.type === 'outbound.judge');
    }

    it('emits judged_pass on leak=false', async () => {
      const { judge, bus } = makeJudge(providerReturning(textResponse('{"leak": false, "reason": ""}')));
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
      expect(judgeEvents(bus)).toEqual([
        expect.objectContaining({
          type: 'outbound.judge',
          payload: expect.objectContaining({ outcome: 'judged_pass', failMode: 'split' }),
        }),
      ]);
    });

    it('emits judged_block with reasonCode audience_leak on leak=true', async () => {
      const { judge, bus } = makeJudge(providerReturning(textResponse('{"leak": true, "reason": "side-channel"}')));
      await judge.review(MIXED_INPUT);
      expect(judgeEvents(bus)[0]?.payload).toEqual(
        expect.objectContaining({ outcome: 'judged_block', reasonCode: 'audience_leak' }),
      );
    });

    it('emits skipped_principal_sole without failMode when principal is sole recipient', async () => {
      const provider = providerReturning(textResponse('{"leak": true, "reason": "x"}'));
      const { judge, bus } = makeJudge(provider);
      await judge.review({
        content: 'internal only',
        recipients: [principal],
        principalIncluded: true,
        principalIsSoleRecipient: true,
        conversationId: 'c1',
        channelId: 'signal',
      });
      expect(provider.chat).not.toHaveBeenCalled();
      const ev = judgeEvents(bus)[0];
      expect(ev?.payload?.outcome).toBe('skipped_principal_sole');
      expect(ev?.payload?.failMode).toBeUndefined();
      expect(ev?.payload?.reasonCode).toBeUndefined();
    });

    it('emits skipped_operator_notice, without calling the model, for a notice to the operator (#2885)', async () => {
      const provider = providerReturning(textResponse('{"leak": true, "reason": "discloses internal system status"}'));
      const { judge, bus } = makeJudge(provider);
      const findings = await judge.review({
        content: 'Curia wrote its drafts but could not hand them over for review.',
        recipients: [{ email: 'operator@example.com', isPrincipal: false }],
        principalIncluded: false,
        principalIsSoleRecipient: false,
        operatorNotice: true,
        conversationId: '',
        channelId: 'email',
      });
      expect(findings).toEqual([]);
      expect(provider.chat).not.toHaveBeenCalled();
      const ev = judgeEvents(bus)[0];
      expect(ev?.payload?.outcome).toBe('skipped_operator_notice');
      expect(ev?.payload?.failMode).toBeUndefined();
    });

    it('emits failed_open (not silence) when unreachable under failMode: split, and still delivers', async () => {
      const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom', type: 'PROVIDER_ERROR' } as never };
      const { judge, bus } = makeJudge(providerReturning(errorResponse), { failMode: 'split' });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
      expect(judgeEvents(bus)).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            outcome: 'failed_open',
            failMode: 'split',
            reasonCode: 'unreachable',
          }),
        }),
      ]);
      // Alarm is outbound.judge — not llm.error (HealthService only tracks tier models).
      expect((bus.published as Published[]).filter((e) => e.type === 'llm.error')).toHaveLength(0);
    });

    it('emits failed_open on timeout under failMode: split while still delivering', async () => {
      const slow = {
        id: 'slow',
        chat: vi.fn(() => new Promise<LLMResponse>((resolve) => setTimeout(() => resolve(textResponse('{"leak": true, "reason": "late"}')), 50))),
      } as unknown as LLMProvider;
      const { judge, bus } = makeJudge(slow, { failMode: 'split', timeoutMs: 5 });
      expect(await judge.review(MIXED_INPUT)).toEqual([]);
      expect(judgeEvents(bus)[0]?.payload?.outcome).toBe('failed_open');
      expect(judgeEvents(bus)[0]?.payload?.reasonCode).toBe('unreachable');
    });

    it('emits failed_closed (not judged_block) when unreachable under failMode: closed', async () => {
      const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom' } as never };
      const { judge, bus } = makeJudge(providerReturning(errorResponse), { failMode: 'closed' });
      const findings = await judge.review(MIXED_INPUT);
      expect(findings[0]?.rule).toBe('llm-judge-unavailable');
      expect(judgeEvents(bus)[0]?.payload).toEqual(
        expect.objectContaining({ outcome: 'failed_closed', reasonCode: 'unreachable' }),
      );
    });

    it('emits judged_block with reasonCode unparseable on malformed verdict under split', async () => {
      const { judge, bus } = makeJudge(providerReturning(textResponse('not json at all')), { failMode: 'split' });
      expect((await judge.review(MIXED_INPUT))[0]?.rule).toBe('llm-judge-parse-error');
      expect(judgeEvents(bus)[0]?.payload).toEqual(
        expect.objectContaining({ outcome: 'judged_block', reasonCode: 'unparseable' }),
      );
    });

    it('emits skipped_operator_sole without an LLM call for an operator-only audience (operator conversations §8)', async () => {
      const provider = providerReturning(textResponse('{"leak": true, "reason": "x"}'));
      const { judge, bus } = makeJudge(provider);
      await judge.review({
        content: 'internal only',
        recipients: [{ email: '+15555550100', isPrincipal: false, isOperator: true }],
        principalIncluded: false,
        principalIsSoleRecipient: false,
        privilegedSoleAudience: true,
        conversationId: 'c1',
        channelId: 'signal',
      });
      expect(provider.chat).not.toHaveBeenCalled();
      const ev = judgeEvents(bus)[0];
      expect(ev?.payload?.outcome).toBe('skipped_operator_sole');
      expect(ev?.payload?.failMode).toBeUndefined();
    });

    it('distinguishes failed_open from skipped_principal_sole by outcome alone', async () => {
      const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom' } as never };
      const { judge: failJudge, bus: failBus } = makeJudge(providerReturning(errorResponse), { failMode: 'split' });
      await failJudge.review(MIXED_INPUT);

      const { judge: skipJudge, bus: skipBus } = makeJudge(providerReturning(textResponse('{"leak": true, "reason": "x"}')));
      await skipJudge.review({
        ...MIXED_INPUT,
        recipients: [principal],
        principalIncluded: true,
        principalIsSoleRecipient: true,
      });

      const failOutcome = judgeEvents(failBus)[0]?.payload?.outcome;
      const skipOutcome = judgeEvents(skipBus)[0]?.payload?.outcome;
      expect(failOutcome).toBe('failed_open');
      expect(skipOutcome).toBe('skipped_principal_sole');
      expect(failOutcome).not.toBe(skipOutcome);
    });

    it('distinguishes failed_closed from judged_block (audience_leak) by outcome alone', async () => {
      const errorResponse: LLMResponse = { type: 'error', error: { message: 'boom' } as never };
      const { judge: outageJudge, bus: outageBus } = makeJudge(providerReturning(errorResponse), { failMode: 'closed' });
      await outageJudge.review(MIXED_INPUT);

      const { judge: leakJudge, bus: leakBus } = makeJudge(
        providerReturning(textResponse('{"leak": true, "reason": "side-channel"}')),
        { failMode: 'closed' },
      );
      await leakJudge.review(MIXED_INPUT);

      expect(judgeEvents(outageBus)[0]?.payload?.outcome).toBe('failed_closed');
      expect(judgeEvents(leakBus)[0]?.payload?.outcome).toBe('judged_block');
    });
  });
});

describe('parseVerdict', () => {
  it('parses a plain verdict', () => {
    expect(parseVerdict('{"leak": true, "reason": "x"}')).toEqual({ leak: true, reason: 'x' });
  });
  it('defaults reason to empty string when missing', () => {
    expect(parseVerdict('{"leak": false}')).toEqual({ leak: false, reason: '' });
  });
  it('strips a ```json code fence', () => {
    expect(parseVerdict('```json\n{"leak": true, "reason": "y"}\n```')).toEqual({ leak: true, reason: 'y' });
  });
  it('extracts a verdict embedded in surrounding prose', () => {
    expect(parseVerdict('Here is my answer: {"leak": false, "reason": ""} done')).toEqual({ leak: false, reason: '' });
  });
  it('accepts extra keys but keeps only leak+reason', () => {
    expect(parseVerdict('{"leak": true, "reason": "z", "note": "ignored"}')).toEqual({ leak: true, reason: 'z' });
  });
  it('rejects a non-boolean leak (numeric)', () => {
    expect(parseVerdict('{"leak": 1, "reason": "x"}')).toBeNull();
  });
  it('rejects a non-boolean leak (string "true")', () => {
    expect(parseVerdict('{"leak": "true", "reason": "x"}')).toBeNull();
  });
  it('rejects truncated/invalid JSON', () => {
    expect(parseVerdict('{"leak": false, "reason": "aaa')).toBeNull();
  });
  it('rejects entirely non-JSON text', () => {
    expect(parseVerdict('not json at all')).toBeNull();
  });
  it('extracts only the first balanced object when trailing brace text follows a leading verdict', () => {
    // Regression: a greedy first-{ to last-} match would over-capture and fail to parse.
    expect(parseVerdict('{"leak": false, "reason": "ok"} Note: see {appendix}')).toEqual({ leak: false, reason: 'ok' });
  });
  it('extracts the first verdict when prose precedes it and brace text follows', () => {
    expect(parseVerdict('Verdict: {"leak": true, "reason": "y"}\n\nExtra: { more }')).toEqual({ leak: true, reason: 'y' });
  });
  it('does not end the object early on a brace inside the reason string', () => {
    expect(parseVerdict('{"leak": true, "reason": "contains } brace"} trailing')).toEqual({ leak: true, reason: 'contains } brace' });
  });
});
