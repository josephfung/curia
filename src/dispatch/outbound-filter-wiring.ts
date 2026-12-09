// outbound-filter-wiring.ts — bootstrap construction of the EscalationJudge and the
// OutboundContentFilter (#1870).
//
// This lives outside index.ts so the integration suite can build both the way production
// does (#1870: a unit-injected judge once hid that production never wired one).

import { EscalationJudge, type EscalationJudgeConfig } from '../autonomy/escalation-judge.js';
import { LLMProviderRouter } from '../agents/llm/provider-router.js';
import type { LLMProvider } from '../agents/llm/provider.js';
import type { ModelRegistry } from '../agents/llm/model-registry.js';
import type { EventBus } from '../bus/bus.js';
import type { YamlConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { OutboundContentFilter, type OutboundContentFilterConfig } from './outbound-filter.js';

/** Thrown for an escalation.judge config that would leave the band review broken. */
export class EscalationJudgeConfigError extends Error {
  constructor(message: string, readonly detail: Record<string, unknown>) {
    super(message);
    this.name = 'EscalationJudgeConfigError';
  }
}

/**
 * Build the EscalationJudge from the `escalation.judge` config block, or return
 * undefined when the block disables it. Band Gate C and the gateway's band review both
 * consume it. (Config load refuses `enabled: false`; the undefined return is for callers
 * that build from a block config load never saw.)
 *
 * Throws EscalationJudgeConfigError for a bad timeout, an unregistered model, or a model
 * whose provider is not registered. A typo should fail at startup, not fail every review
 * later.
 */
export function buildEscalationJudge(deps: {
  yaml: NonNullable<YamlConfig['escalation']>['judge'];
  modelRegistry: ModelRegistry;
  providerRegistry: Map<string, LLMProvider>;
  bus: EventBus;
  logger: Logger;
}): EscalationJudge | undefined {
  const { yaml, modelRegistry, providerRegistry, bus, logger } = deps;
  if (!(yaml?.enabled ?? true)) {
    logger.info('Escalation judge disabled via config (escalation.judge.enabled=false) — band Gate C and the send review fail every review');
    return undefined;
  }

  const config: EscalationJudgeConfig = {
    enabled: true,
    model: yaml?.model ?? 'claude-haiku-5-5',
    reviewTimeoutMs: yaml?.review_timeout_ms ?? 15000,
  };
  // local.yaml overrides are deep-merged but not schema-checked, so validate here.
  // The brief's timeout (#2159): a typo'd tiny value would time out every review, which
  // fails sends open at 80+. The ceiling is Node's timer limit: setTimeout fires a larger
  // delay after 1 ms, which would time out every review.
  const reviewTimeoutMs = config.reviewTimeoutMs ?? 0;
  if (!Number.isInteger(reviewTimeoutMs) || reviewTimeoutMs < 250 || reviewTimeoutMs > 2_147_483_647) {
    throw new EscalationJudgeConfigError(
      'escalation.judge.review_timeout_ms must be an integer >= 250 and <= 2147483647 (ms) — fix config (default.yaml or local.yaml)',
      { reviewTimeoutMs: config.reviewTimeoutMs },
    );
  }
  if (!modelRegistry.isKnownModel(config.model)) {
    throw new EscalationJudgeConfigError(
      'escalation.judge.model is not in the model registry — fix config (default.yaml or local.yaml)',
      { model: config.model },
    );
  }
  const providerName = modelRegistry.getProvider(config.model);
  if (!providerName || !providerRegistry.has(providerName)) {
    throw new EscalationJudgeConfigError(
      'escalation.judge.model maps to a provider that is not registered — set the corresponding API key or change the model',
      { model: config.model, provider: providerName },
    );
  }

  // Dedicated stateless router: the infra LLM router is constructed later in bootstrap.
  const router = new LLMProviderRouter(modelRegistry, providerRegistry);
  const judge = new EscalationJudge(router, config, bus, logger, modelRegistry);
  logger.info({ model: config.model }, 'Escalation judge enabled (band Gate C and send review)');
  return judge;
}

/** Construct the OutboundContentFilter and log that it is up. */
export function buildOutboundContentFilter(
  config: OutboundContentFilterConfig & { logger: Logger },
): OutboundContentFilter {
  const filter = new OutboundContentFilter(config);
  config.logger.info(
    { markerCount: config.systemPromptMarkers.length },
    'Outbound content filter initialized — sends are reviewed by the band review after the filter',
  );
  return filter;
}
