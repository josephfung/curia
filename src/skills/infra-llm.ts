// infra-llm.ts — constrained LLM service for infrastructure skills.
//
// Purpose-built operations (classify, extract) that:
// 1. Route through ModelRouter for tier selection
// 2. Publish llm.call bus events for telemetry
// 3. Do NOT expose raw chat() — skills cannot use this for arbitrary LLM access
//
// This is the replacement for the raw llmProvider + modelRouter capabilities
// that were temporarily exposed on ToolContext (#637). The narrow API surface
// IS the security policy: any skill can declare 'infraLlm', but all it gets
// is classify/extract with full telemetry, not unbounded LLM access.

import { createHash } from 'node:crypto';
import type { EventBus } from '../bus/bus.js';
import type { LLMProvider, LLMResponse, LLMUsage } from '../agents/llm/provider.js';
import type { ModelRouter } from '../agents/llm/model-router.js';
import type { ModelRegistry } from '../agents/llm/model-registry.js';
import { buildLlmArchiveResponse } from '../audit/llm-archive-response.js';
import { createLlmCall } from '../bus/events.js';
import { createEstimateCostUsd } from '../agents/llm/pricing.js';
import { llmCallReasoningFields } from '../agents/llm/llm-call-reasoning.js';
import { NO_REASONING } from '../agents/llm/sampling-options.js';
import type { Logger } from '../logger.js';

/**
 * Result from an InfraLlm operation — errors as values, never thrown.
 */
export type InfraLlmResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

/** A classify call's options: a 10-token answer, with no room for thinking (ADR-048 §3). */
export const CLASSIFY_OPTIONS: Readonly<Record<string, unknown>> = Object.freeze({ max_tokens: 10, reasoning: NO_REASONING });

export interface InfraLlmExtractOptions {
  maxTokens?: number;
  /** For vision: base64 image + MIME type. */
  image?: { base64: string; mediaType: string };
  /**
   * Model tier. Default 'standard'. Pick 'fast' for short structured verdicts: every call
   * here asks for no reasoning, but a model whose registry entry can't turn reasoning off
   * (the standard tier can be one) ignores that and may spend the whole output budget
   * thinking. The shadow judge did exactly that for a month (#2191).
   */
  tier?: 'fast' | 'standard';
}

/**
 * Constrained LLM interface exposed to skills via ctx.infraLlm.
 * Only classify and extract operations — no raw chat.
 */
export interface InfraLlm {
  /** Quick yes/no classification — routed to 'fast' tier. */
  classify(prompt: string): Promise<InfraLlmResult>;

  /** Structured extraction — routed to the 'standard' tier unless `tier` says otherwise. */
  extract(prompt: string, options?: InfraLlmExtractOptions): Promise<InfraLlmResult>;
}

/**
 * Per-invocation telemetry context — set by ExecutionLayer when injecting
 * infraLlm into ToolContext, so bus events carry the correct IDs.
 */
export interface InfraLlmScope {
  agentId?: string;
  taskEventId?: string;
  conversationId?: string;
  toolName: string;
}

/**
 * InfraLlmService — the singleton created at bootstrap. Call .scoped() to
 * create per-invocation wrappers that carry telemetry context.
 */
export class InfraLlmService {
  private readonly estimateCost: (actualModel: string, usage: LLMUsage, logger?: Logger) => number;
  private readonly modelRegistry: ModelRegistry;

  constructor(
    private readonly providerRouter: LLMProvider,
    private readonly modelRouter: ModelRouter,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    modelRegistry: ModelRegistry,
  ) {
    this.modelRegistry = modelRegistry;
    this.estimateCost = createEstimateCostUsd(modelRegistry);
  }

  /**
   * Create a scoped InfraLlm instance for a single skill invocation.
   * The scope carries agent/task/conversation IDs for telemetry events.
   */
  scoped(scope: InfraLlmScope): InfraLlm {
    return {
      classify: (prompt: string) => this.doClassify(prompt, scope),
      extract: (prompt: string, options?) => this.doExtract(prompt, options, scope),
    };
  }

  private async doClassify(prompt: string, scope: InfraLlmScope): Promise<InfraLlmResult> {
    const resolved = this.modelRouter.resolve('fast');
    const start = Date.now();

    let response;
    try {
      response = await this.providerRouter.chat({
        model: resolved.model,
        messages: [{ role: 'user', content: prompt }],
        // A 10-token classifier cap leaves no room for thinking (ADR-048 §3).
        options: CLASSIFY_OPTIONS,
      });
    } catch (err) {
      // LLMProvider contract says chat() never throws, but network-level exceptions
      // can slip through. Catch here to honour our own errors-as-values contract.
      this.logger.error({ err, toolName: scope.toolName }, 'infraLlm.classify: provider threw unexpectedly');
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const latencyMs = Date.now() - start;

    if (response.type !== 'text') {
      const errorMsg = response.type === 'error' ? response.error.message : 'Unexpected non-text response';
      this.logger.error(
        { type: response.type, toolName: scope.toolName, model: resolved.model },
        'infraLlm.classify failed',
      );
      return { ok: false, error: errorMsg };
    }

    await this.publishTelemetry(response, latencyMs, prompt, scope);
    return { ok: true, text: response.content };
  }

  private async doExtract(
    prompt: string,
    options: InfraLlmExtractOptions | undefined,
    scope: InfraLlmScope,
  ): Promise<InfraLlmResult> {
    // Validate before resolve(): resolve throws on an unknown tier, and this service returns
    // errors as values. Only fast and standard are offered — not powerful — to keep the
    // surface (and its cost) narrow.
    const tier = options?.tier ?? 'standard';
    if (tier !== 'fast' && tier !== 'standard') {
      this.logger.error({ tier, toolName: scope.toolName }, 'infraLlm.extract: invalid tier');
      return { ok: false, error: `invalid infraLlm tier "${String(tier)}"` };
    }
    const resolved = this.modelRouter.resolve(tier);
    const start = Date.now();

    // Build message — plain text or mixed vision content
    const message = options?.image
      ? {
          role: 'user' as const,
          content: [
            {
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: options.image.mediaType as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
                data: options.image.base64,
              },
            },
            { type: 'text' as const, text: prompt },
          ],
        }
      : { role: 'user' as const, content: prompt };

    let response;
    try {
      response = await this.providerRouter.chat({
        model: resolved.model,
        messages: [message],
        options: { max_tokens: options?.maxTokens ?? 4000, reasoning: NO_REASONING },
      });
    } catch (err) {
      this.logger.error({ err, toolName: scope.toolName }, 'infraLlm.extract: provider threw unexpectedly');
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const latencyMs = Date.now() - start;

    if (response.type !== 'text') {
      const errorMsg = response.type === 'error' ? response.error.message : 'Unexpected non-text response';
      this.logger.error(
        { type: response.type, toolName: scope.toolName, model: resolved.model },
        'infraLlm.extract failed',
      );
      return { ok: false, error: errorMsg };
    }

    await this.publishTelemetry(response, latencyMs, prompt, scope, options?.image);
    return { ok: true, text: response.content };
  }

  private async publishTelemetry(
    response: Extract<LLMResponse, { type: 'text' }>,
    latencyMs: number,
    prompt: string,
    scope: InfraLlmScope,
    image?: { base64: string; mediaType: string },
  ): Promise<void> {
    try {
      const { usage, provenance } = response;
      // Include image data in the hash when present — without this, two different
      // images with the same text prompt would produce identical promptHash values,
      // breaking audit traceability for vision calls.
      const hasher = createHash('sha256').update(prompt);
      if (image) {
        hasher.update(image.mediaType);
        hasher.update(image.base64);
      }
      const promptHash = hasher.digest('hex');
      const responseHash = createHash('sha256').update(response.content).digest('hex');

      const event = createLlmCall({
        agentId: scope.agentId ?? `skill:${scope.toolName}`,
        conversationId: scope.conversationId ?? 'system',
        requestedModel: provenance.requestedModel,
        actualModel: provenance.actualModel,
        provider: this.modelRegistry.getProvider(provenance.actualModel) ?? 'unknown',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationInputTokens: usage.cacheCreationInputTokens,
        cacheReadInputTokens: usage.cacheReadInputTokens,
        estimatedCostUsd: this.estimateCost(provenance.actualModel, usage, this.logger),
        latencyMs,
        providerRequestId: provenance.providerRequestId,
        promptHash,
        responseHash,
        // Infra extract calls do not set temperature — record the omission.
        temperature: null,
        ...llmCallReasoningFields(usage, provenance),
        parentEventId: scope.taskEventId ?? 'system',
        archive: {
          prompt: image
            ? { text: prompt, image: { mediaType: image.mediaType, base64: '[omitted from archive — binary]' } }
            : { text: prompt },
          response: buildLlmArchiveResponse(response),
        },
      });

      await this.bus.publish('agent', event);
    } catch (err) {
      // Telemetry failure must not break the skill — log and continue.
      this.logger.warn(
        { err, toolName: scope.toolName },
        'infraLlm: failed to publish llm.call telemetry event',
      );
    }
  }
}
