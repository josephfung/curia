// escalation-judge.ts — EscalationJudge: the LLM that answers band gating's brief (#2159).
//
// Band Gate C (execution.ts) and the gateway's send review (band-send-review.ts) ask it
// the brief's questions (judge-brief.ts) about a proposed action or message. Code, not
// the prompt, decides what an answer does at the current band.
//
// Security boundary: this is a security gate, not a skill. It never throws, and it never
// reports a failure as a pass: an unreachable, timed-out or malformed verdict comes back
// as a failure for the caller to act on. (The contact-tier classifiers it also held were
// removed with tier gating in #2194.)

import { createHash } from 'node:crypto';
import type { LLMProvider, LLMUsage, LLMCallProvenance, ReasoningOmission } from '../agents/llm/provider.js';
import type { ModelRegistry } from '../agents/llm/model-registry.js';
import type { EventBus } from '../bus/bus.js';
import type { Logger } from '../logger.js';
import { buildLlmArchiveResponse } from '../audit/llm-archive-response.js';
import { createLlmCall } from '../bus/events.js';
import { createEstimateCostUsd } from '../agents/llm/pricing.js';
import { NO_REASONING, sentTemperature } from '../agents/llm/sampling-options.js';
import { llmCallReasoningFields } from '../agents/llm/llm-call-reasoning.js';
import {
  BRIEF_SYSTEM_PROMPT,
  buildBriefUserPrompt,
  parseBriefVerdict,
  type BriefInput,
  type BriefVerdict,
} from './judge-brief.js';

export interface EscalationJudgeConfig {
  /** When false, review() returns a 'disabled' failure without calling the model. */
  enabled: boolean;
  /** Model string passed to the provider router. Validated against the registry at startup. */
  model: string;
  /**
   * Timeout for the band brief (review(), #2159). It reads the drafting turn's evidence and
   * can quote several sentences back, so it needs longer than a one-word classification.
   * Default 15000.
   */
  reviewTimeoutMs?: number;
}

const TIMEOUT = Symbol('escalation-judge-timeout');

/** Deterministic verdict sampling — used for both the chat() call and llm.call audit. */
const JUDGE_TEMPERATURE = 0;

const DEFAULT_REVIEW_TIMEOUT_MS = 15_000;
// The brief can quote several sentences back (#2159), so it gets the most room.
// A four-question brief over a six-claim message measured 229 tokens on Haiku 4.5
// and up to 408 on Haiku 5.5; 1200 keeps the ~3x headroom 800 used to give (#2077).
// The disclosure question adds one ~60-token ruling per detected item (#2312): 10 items
// would not fit beside the rest in 1200, so it is 1800.
const REVIEW_MAX_TOKENS = 1800;

interface LlmCallResult {
  content: string;
  usage: LLMUsage;
  provenance: LLMCallProvenance;
  latencyMs: number;
  reasoning?: string;
  reasoningOmitted?: ReasoningOmission;
}

export class EscalationJudge {
  private readonly estimateCost: (actualModel: string, usage: LLMUsage, logger?: Logger) => number;

  constructor(
    private readonly provider: LLMProvider,
    private readonly config: EscalationJudgeConfig,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly modelRegistry: ModelRegistry,
  ) {
    this.estimateCost = createEstimateCostUsd(modelRegistry);
  }

  /** Returns false when the judge's kill switch is off. Used by callers to skip invocation entirely. */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * Ask the band brief's questions (#2159). Never throws. A failure is returned as such,
   * never as a pass: the caller decides what a failure does at the current band.
   */
  async review(input: BriefInput): Promise<BriefVerdict> {
    if (!this.config.enabled) return { ok: false, failure: 'disabled' };
    // No questions would parse as a vacuous pass. A caller that built an empty list has a bug;
    // treat it as a failure so it cannot read as a clean review.
    if (input.questions.length === 0) {
      this.logger.error({ conversationId: input.conversationId }, 'escalation-judge: review called with no questions');
      return { ok: false, failure: 'malformed' };
    }
    const userPrompt = buildBriefUserPrompt(input);
    const result = await this.callLlm(
      userPrompt,
      BRIEF_SYSTEM_PROMPT,
      input.conversationId,
      this.config.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    );
    if (result === null) return { ok: false, failure: 'unreachable' };
    // Before parsing, so a malformed verdict's raw response is archived too: under band
    // gating a malformed verdict can send unreviewed at 80+, and the archive is how to tell
    // a truncated answer from a garbled one. Fire-and-forget: never delays the review.
    void this.publishTelemetry(result, userPrompt, input.conversationId);
    const answers = parseBriefVerdict(result.content, input.questions, {
      detectedIds: input.detectedItems?.map((i) => i.id),
    });
    if (answers === null) {
      this.logger.error(
        {
          responseHash: createHash('sha256').update(result.content).digest('hex'),
          conversationId: input.conversationId,
          questions: input.questions,
          outputTokens: result.usage.outputTokens,
          maxTokens: REVIEW_MAX_TOKENS,
          likelyTruncated: result.usage.outputTokens >= REVIEW_MAX_TOKENS,
        },
        'escalation-judge: unparseable brief verdict',
      );
      return { ok: false, failure: 'malformed' };
    }
    return { ok: true, ...answers };
  }

  /** Make a single LLM call with timeout and abort. Returns null on any failure. */
  private async callLlm(
    userPrompt: string,
    systemPrompt: string,
    conversationId: string,
    timeoutMs: number,
  ): Promise<LlmCallResult | null> {
    // Telemetry and log label; the brief is the judge's only call since #2194.
    const kind = 'review';
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();

    // Truncated JSON → parseBriefVerdict returns null → a 'malformed' failure.
    const maxTokens = REVIEW_MAX_TOKENS;

    try {
      const chatPromise = this.provider.chat({
        model: this.config.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        // Verdict caps leave no room for thinking (ADR-048 §3).
        options: { temperature: JUDGE_TEMPERATURE, max_tokens: maxTokens, reasoning: NO_REASONING, signal: controller.signal },
      });
      // Suppress unhandled-rejection for post-timeout orphaned provider calls.
      // The primary error path is the outer catch; this handles the late-rejection race edge case.
      chatPromise.catch((err) => {
        this.logger.warn({ err, kind, conversationId }, 'escalation-judge: orphaned provider rejection after race/abort');
      });

      const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
      });

      const raced = await Promise.race([chatPromise, timeoutPromise]);

      if (raced === TIMEOUT) {
        controller.abort();
        this.logger.warn({ timeoutMs, kind, conversationId }, 'escalation-judge: timed out');
        return null;
      }

      if (raced.type === 'error') {
        this.logger.error({ error: raced.error.message, kind, conversationId }, 'escalation-judge: provider error');
        return null;
      }

      if (raced.type !== 'text') {
        this.logger.warn({ responseType: raced.type, kind, conversationId }, 'escalation-judge: unexpected non-text response');
        return null;
      }

      return {
        content: raced.content,
        usage: raced.usage,
        provenance: raced.provenance,
        latencyMs: Date.now() - start,
        reasoning: raced.reasoning,
        reasoningOmitted: raced.reasoningOmitted,
      };
    } catch (err) {
      // Provider threw despite the non-throwing contract — treat as a gate failure and escalate.
      this.logger.error({ err, kind, conversationId }, 'escalation-judge: provider threw');
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Publish an llm.call telemetry event. Failure is logged and swallowed. */
  private async publishTelemetry(
    result: LlmCallResult,
    userPrompt: string,
    conversationId: string,
  ): Promise<void> {
    try {
      const event = createLlmCall({
        agentId: 'escalation-judge-review',
        conversationId: conversationId || 'system',
        requestedModel: result.provenance.requestedModel,
        actualModel: result.provenance.actualModel,
        provider: this.modelRegistry.getProvider(result.provenance.actualModel) ?? 'unknown',
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheCreationInputTokens: result.usage.cacheCreationInputTokens,
        cacheReadInputTokens: result.usage.cacheReadInputTokens,
        estimatedCostUsd: this.estimateCost(result.provenance.actualModel, result.usage, this.logger),
        latencyMs: result.latencyMs,
        providerRequestId: result.provenance.providerRequestId,
        promptHash: createHash('sha256').update(userPrompt).digest('hex'),
        responseHash: createHash('sha256').update(result.content).digest('hex'),
        // What the request carried, not the constant: a model that rejects
        // sampling parameters is sent no temperature at all (#2077).
        temperature: sentTemperature(
          { temperature: JUDGE_TEMPERATURE },
          this.modelRegistry.rejectsSamplingParams(result.provenance.requestedModel),
          result.provenance,
        ),
        ...llmCallReasoningFields(result.usage, result.provenance),
        parentEventId: 'system',
        archive: {
          prompt: {
            system: BRIEF_SYSTEM_PROMPT,
            user: userPrompt,
          },
          response: buildLlmArchiveResponse({
            type: 'text',
            content: result.content,
            usage: result.usage,
            reasoning: result.reasoning,
            reasoningOmitted: result.reasoningOmitted,
          }),
        },
      });
      await this.bus.publish('agent', event);
    } catch (err) {
      this.logger.warn({ err }, 'escalation-judge: failed to publish llm.call telemetry');
    }
  }
}
