// agent-assembly.ts — turns agent YAML + resolved services into AgentRuntime configs.
//
// This is the one place an agent's final shape is decided: pin resolution, SKILL.md
// appends, ${...} interpolation, discovery tools, model/provider binding and the
// coordinator-only blocks. src/index.ts, the test-mode stack (smoke, scenarios) and
// scripts/render-coordinator-prompt.ts all go through it (#1966). Before this, the
// smoke harness and the render script each rebuilt agents by hand and each drifted
// from production in its own way, so they tested a prompt production never sent.
//
// If you add a new block or AgentRuntime option, add it HERE. A copy elsewhere is
// exactly the drift this module exists to stop.
//
// The module is pure assembly: it constructs no services, opens no connections and
// never calls process.exit. Failures throw AgentAssemblyError; the caller decides
// whether that is a fatal boot error (index.ts) or a thrown test error (stack).

import type { Logger } from '../logger.js';
import type { EventBus } from '../bus/bus.js';
import type { AgentConfig } from '../agents/runtime.js';
import type { SystemPromptSources } from '../agents/system-prompt.js';
import { agentCanSend, type PrincipalReach } from '../agents/principal-reach.js';
import type { AgentYamlConfig } from '../agents/loader.js';
import { interpolateRuntimeContext } from '../agents/loader.js';
import { parsePinnedContext, pinnedDocPaths, type PinnedContextReader } from '../agents/pinned-context.js';
import type { AgentRegistry } from '../agents/agent-registry.js';
import type { LLMProvider, LLMUsage, ToolDefinition } from '../agents/llm/provider.js';
import type { ModelRouter, Tier } from '../agents/llm/model-router.js';
import type { ModelRegistry } from '../agents/llm/model-registry.js';
import type { ReasoningSetting } from '../agents/llm/sampling-options.js';
import { DEFAULT_SAFETY_MARGIN } from '../agents/llm/token-estimator.js';
import { AutonomyService } from '../autonomy/autonomy-service.js';
import type { OfficeIdentityService } from '../identity/service.js';
import type { WorkingMemory } from '../memory/working-memory.js';
import type { EntityMemory } from '../memory/entity-memory.js';
import { BULLPEN_PENDING_WINDOW_MINUTES, type BullpenService } from '../memory/bullpen.js';
import type { ExecutionLayer } from '../skills/execution.js';
import type { TurnLanes } from '../dispatch/turn-lanes.js';
import type { TurnActivityRegistry } from '../dispatch/turn-activity.js';
import type { ToolRegistry } from '../skills/registry.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import {
  reportScheduledPinGaps,
  reportWithheldPinTools,
  resolvePinnedSkills,
  type PinResolution,
} from '../skills/pin-resolution.js';
import type { ChannelIdentity, PrincipalPrimaryEmailRef, PrincipalProfile, PrincipalProfileRef } from '../contacts/types.js';
import { findPrimaryEmailIdentity } from '../agents/principal-contact-block.js';
import type { ContactService } from '../contacts/contact-service.js';
import type { ConversationEntityState } from '../entity-context/conversation-entities.js';
import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import type { TaskRepo } from '../db/task-repo.js';
import { DEFAULT_ERROR_BUDGET } from '../errors/types.js';
import type { VerificationRuntime } from '../verification/index.js';
import type { RecipientContextSource } from '../drafting/recipient-context.js';
import type { SendRecipientSource } from '../drafting/send-recipients.js';
import { WRITING_AGENT_IDS } from '../drafting/recipient-ids.js';

/** Registry search — gated by `allow_discovery` only (#2764). */
const TOOL_REGISTRY = 'tool-registry';
/** Skill activation — every agent that lists skills gets it (#2764 / ADR-070). */
const SKILL_ACTIVATE = 'skill-activate';

/**
 * An agent could not be assembled. `agentName` and `details` carry the structured
 * context the caller logs; the message is human-readable on its own.
 */
export class AgentAssemblyError extends Error {
  constructor(
    message: string,
    readonly agentName: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AgentAssemblyError';
  }
}

/**
 * Pass 1: register every agent so the specialist roster is complete before any
 * prompt is interpolated. Without the split the coordinator (alphabetically first)
 * would be interpolated before any specialist was registered and see an empty list.
 */
export function registerAgentRoster(agentRegistry: AgentRegistry, agentConfigs: readonly AgentYamlConfig[]): void {
  for (const agentConfig of agentConfigs) {
    agentRegistry.register(agentConfig.name, {
      role: agentConfig.role ?? 'specialist',
      description: agentConfig.description ?? agentConfig.name,
      delegateWhen: agentConfig.delegate_when,
      ...(agentConfig.limits !== undefined && { limits: agentConfig.limits }),
      displayName: agentConfig.display_name,
      expectedDurationSeconds: agentConfig.expected_duration_seconds,
      pinnedDocPaths: pinnedDocPaths(parsePinnedContext(agentConfig.pinned_context, agentConfig.name)),
    });
  }
}

export interface ModelBindingDeps {
  modelRouter: ModelRouter;
  modelRegistry: ModelRegistry;
  providerRegistry: ReadonlyMap<string, LLMProvider>;
}

export interface AgentModelBinding {
  provider: LLMProvider;
  resolvedModel: string;
  tier: Tier;
  fallbackModel: string;
  fallbackProvider: LLMProvider;
  /** The primary tier's reasoning setting for agent turns (ADR-048 §3). */
  reasoning?: ReasoningSetting;
  /** The fallback tier's own setting, used when the fallback model serves a turn. */
  fallbackReasoning?: ReasoningSetting;
}

/**
 * Resolve the agent's capability tier to a concrete model, then look up the
 * provider from the model registry. This decouples tier→model from model→provider:
 * the registry is the single source of truth for which provider serves each model.
 * Also pre-resolves the fallback tier's model and provider (#813).
 */
export function resolveAgentModelBinding(agentConfig: AgentYamlConfig, deps: ModelBindingDeps): AgentModelBinding {
  const { modelRouter, modelRegistry, providerRegistry } = deps;
  const resolved = modelRouter.resolve(agentConfig.model.tier, agentConfig.model.needs);
  const providerName = modelRegistry.getProvider(resolved.model);
  if (!providerName) {
    throw new AgentAssemblyError(
      `Model '${resolved.model}' not found in registry — cannot resolve provider for agent '${agentConfig.name}'`,
      agentConfig.name,
      { model: resolved.model, tier: resolved.tier },
    );
  }
  const provider = providerRegistry.get(providerName);
  if (!provider) {
    throw new AgentAssemblyError(
      `No provider registered for '${providerName}' (model '${resolved.model}', agent '${agentConfig.name}') — set its API key or remap the tier`,
      agentConfig.name,
      { provider: providerName, model: resolved.model, tier: resolved.tier },
    );
  }

  // The fallback tier rules are fixed: fast→standard, standard→powerful, powerful→standard.
  // All tier models are validated when the ModelRouter is built, so a miss here means the
  // model registry and the provider registry disagree.
  const fallbackTier = modelRouter.getFallbackTier(resolved.tier);
  const fallbackResolved = modelRouter.resolve(fallbackTier);
  const fallbackProviderName = modelRegistry.getProvider(fallbackResolved.model);
  if (!fallbackProviderName) {
    throw new AgentAssemblyError(
      `Fallback model '${fallbackResolved.model}' has no registered provider — check model-registry.ts`,
      agentConfig.name,
      { fallbackModel: fallbackResolved.model },
    );
  }
  const fallbackProvider = providerRegistry.get(fallbackProviderName);
  if (!fallbackProvider) {
    throw new AgentAssemblyError(
      `Fallback provider '${fallbackProviderName}' not found in provider registry — check provider setup`,
      agentConfig.name,
      { fallbackModel: fallbackResolved.model, fallbackProviderName },
    );
  }

  return {
    provider,
    resolvedModel: resolved.model,
    tier: resolved.tier,
    fallbackModel: fallbackResolved.model,
    fallbackProvider,
    ...(resolved.reasoning !== undefined ? { reasoning: resolved.reasoning } : {}),
    ...(fallbackResolved.reasoning !== undefined ? { fallbackReasoning: fallbackResolved.reasoning } : {}),
  };
}

/**
 * Resolve the bootstrap-time ${...} placeholders in an agent's YAML prompt.
 *
 * - Coordinator: only ${principal_contact_id}. The identity block, specialist roster,
 *   own contact ID, date and timezone are injected per turn by AgentRuntime, so
 *   identity hot-reloads take effect without a restart.
 * - inject_specialists agents: roster + both contact IDs.
 * - Everyone else: both contact IDs. interpolateRuntimeContext runs its full replace
 *   chain unconditionally — a value not passed here would be blanked to '' by the
 *   UUID-format check, so every contact ID a prompt could reference MUST be passed.
 */
export function interpolateAgentSystemPrompt(
  agentConfig: AgentYamlConfig,
  ctx: { agentRegistry: AgentRegistry; agentContactId?: string; principalContactId?: string },
): string {
  if (agentConfig.role === 'coordinator') {
    // Do NOT pass officeIdentityBlock here — it is prepended per turn by AgentRuntime.
    return interpolateRuntimeContext(agentConfig.system_prompt, {
      principalContactId: ctx.principalContactId,
    });
  }
  if (agentConfig.inject_specialists) {
    return interpolateRuntimeContext(agentConfig.system_prompt, {
      availableSpecialists: ctx.agentRegistry.specialistSummary(),
      agentContactId: ctx.agentContactId,
      principalContactId: ctx.principalContactId,
    });
  }
  return interpolateRuntimeContext(agentConfig.system_prompt, {
    agentContactId: ctx.agentContactId,
    principalContactId: ctx.principalContactId,
  });
}

/**
 * What resolveSystemPromptSources() reads: the deployment-wide prompt inputs, before
 * they are narrowed to one agent. A full AgentAssemblyContext satisfies it.
 */
export type SystemPromptSourceContext = Pick<
  AgentAssemblyContext,
  | 'agentRegistry'
  | 'autonomyService'
  | 'officeIdentityService'
  | 'securityContextBlock'
  | 'timezone'
  | 'channelAccounts'
  | 'principalIdentities'
  | 'principalPrimaryEmail'
  | 'principalProfile'
  | 'agentContactId'
  | 'verification'
  | 'browserSessionAlive'
  | 'pinnedContextReader'
  | 'principalReach'
>;

/**
 * Every key of SystemPromptSourceContext, at runtime. An external renderer (curia-deploy's
 * eval loader) asserts it supplies each one, so an input added here cannot reach it as
 * `undefined` and silently drop its block — buildBaseSystemPrompt omits a block whose
 * input is absent by design. The check below fails the build when a key is added to the
 * type but not to this list.
 */
export const SYSTEM_PROMPT_SOURCE_CONTEXT_KEYS = [
  'agentRegistry',
  'autonomyService',
  'officeIdentityService',
  'securityContextBlock',
  'timezone',
  'channelAccounts',
  'principalIdentities',
  'principalPrimaryEmail',
  'principalProfile',
  'agentContactId',
  'verification',
  'browserSessionAlive',
  'pinnedContextReader',
  'principalReach',
] as const satisfies readonly (keyof SystemPromptSourceContext)[];

type UnlistedSourceContextKey = Exclude<
  keyof SystemPromptSourceContext,
  (typeof SYSTEM_PROMPT_SOURCE_CONTEXT_KEYS)[number]
>;
// A type error here names the key missing from SYSTEM_PROMPT_SOURCE_CONTEXT_KEYS.
const sourceContextKeysAreExhaustive: [UnlistedSourceContextKey] extends [never] ? true : UnlistedSourceContextKey = true;
void sourceContextKeysAreExhaustive;

/**
 * Decide which prompt inputs one agent receives: the half of its runtime config that
 * buildBaseSystemPrompt() reads. `systemPrompt` is the bootstrap body —
 * interpolateAgentSystemPrompt() plus the pinned SKILL.md appends.
 *
 * The per-agent rules live here so they are written once: identity, security, the
 * specialist roster and the own contact ID are coordinator-only; autonomy follows
 * AutonomyService.receivesInjection(); time and both contact-details blocks go to
 * every agent. assembleAgent() spreads this into the runtime config, and the
 * curia-deploy eval harness calls it with snapshot-backed inputs (curia-deploy#261),
 * so a renderer outside this repo never re-derives who gets which block.
 */
export function resolveSystemPromptSources(
  agentConfig: AgentYamlConfig,
  systemPrompt: string,
  ctx: SystemPromptSourceContext,
  pinnedTools: readonly string[] = [],
): SystemPromptSources {
  const isCoordinator = agentConfig.role === 'coordinator';
  return {
    agentId: agentConfig.name,
    systemPrompt,
    // Coordinator + ceo-inbox receive autonomyService for per-task band injection
    // (spec 14 checklist / ADR-029). ceo-inbox's draft-vs-punt aggressiveness
    // tracks the live band; it must never write the global score itself.
    autonomyService: AutonomyService.receivesInjection(agentConfig) ? ctx.autonomyService : undefined,
    // All agents receive the per-turn time block. Specialists need a reliable "now"
    // too — scheduled agents make time-sensitive decisions (backoff gates, date math).
    timezone: ctx.timezone,
    // Every agent (#2143): the office has one voice, and every agent that writes outward
    // uses it. The coordinator gets the identity block, every other agent the writes-as
    // block (buildBaseSystemPrompt). Prepended per turn, so identity edits apply on the
    // next turn without a restart.
    officeIdentityService: ctx.officeIdentityService,
    // Coordinator-only: specialists operate in a trust-elevated context (tasks arrive
    // from the coordinator after the security layer has evaluated the sender). The
    // runtime states that contract on delegated tasks (#1871); withholding this
    // block is not itself the signal.
    securityContextBlock: isCoordinator ? ctx.securityContextBlock : undefined,
    // Curia's own contact details — injected into ALL agents (#387) so specialists
    // like essay-editor don't hallucinate account identifiers.
    channelAccounts: {
      email: ctx.channelAccounts.email || undefined,
      signal: ctx.channelAccounts.signal || undefined,
      sms: ctx.channelAccounts.sms || undefined,
    },
    // Principal's verified channel identities — injected into ALL agents (#786, #1950).
    principalIdentities: ctx.principalIdentities,
    principalPrimaryEmail: ctx.principalPrimaryEmail,
    principalProfile: ctx.principalProfile,
    // Coordinator-only roster block. Specialists that opt in via inject_specialists
    // keep the bootstrap ${available_specialists} placeholder instead.
    availableSpecialists: isCoordinator ? ctx.agentRegistry.specialistSummary() : undefined,
    // skillList is filled by assembleAgent after pin resolution (on_demand only).
    skillList: undefined,
    // Coordinator-only own contact ID in "## Your Contact Details". Specialists keep
    // the ${agent_contact_id} bootstrap placeholder.
    agentContactId: isCoordinator ? ctx.agentContactId : undefined,
    // Live sign-in verifications (#2017): coordinator and ceo-inbox only. ceo-inbox reads the
    // code emails; no other agent is told a sign-in is in flight.
    verification: isCoordinator || agentConfig.name === 'ceo-inbox' ? ctx.verification : undefined,
    browserSessionAlive: isCoordinator || agentConfig.name === 'ceo-inbox' ? ctx.browserSessionAlive : undefined,
    // Declared `/shared/` documents and config keys, read fresh every turn (#2338).
    // Any agent may declare them; an agent with none gets no block.
    pinnedContext: parsePinnedContext(agentConfig.pinned_context, agentConfig.name),
    pinnedContextReader: ctx.pinnedContextReader,
    principalReach: agentCanSend(pinnedTools) && ctx.principalReach
      ? () => ctx.principalReach!(pinnedTools)
      : undefined,
    // Map YAML snake_case to AgentConfig camelCase, defaulting omitted fields.
    errorBudget: agentConfig.error_budget ? {
      maxTurns: agentConfig.error_budget.max_turns ?? DEFAULT_ERROR_BUDGET.maxTurns,
      maxConsecutiveErrors: agentConfig.error_budget.max_errors ?? DEFAULT_ERROR_BUDGET.maxConsecutiveErrors,
    } : undefined,
  };
}

/** Everything agent assembly reads. Optional services are simply not wired when absent. */
export interface AgentAssemblyContext {
  logger: Logger;
  bus: EventBus;
  toolRegistry: ToolRegistry;
  skillRegistry: SkillRegistry;
  /** Must already hold every agent (registerAgentRoster) — the roster is read from it. */
  agentRegistry: AgentRegistry;
  models: ModelBindingDeps;
  executionLayer: ExecutionLayer;
  memory?: WorkingMemory;
  entityMemory?: EntityMemory;
  estimateCostUsd?: (actualModel: string, usage: LLMUsage, logger?: Logger) => number;
  autonomyService?: AutonomyService;
  officeIdentityService?: OfficeIdentityService;
  securityContextBlock?: string;
  timezone: string;
  /** Curia's own addresses for the "## Your Contact Details" block. */
  channelAccounts: { email?: string; signal?: string; sms?: string };
  selfEmails: readonly string[];
  /** Shared, hot-reloaded array (#1514) — passed by reference, never copied. */
  principalIdentities: ChannelIdentity[];
  principalPrimaryEmail: PrincipalPrimaryEmailRef;
  principalProfile: PrincipalProfileRef;
  agentContactId?: string;
  principalContactId?: string;
  /** Delegated sign-in verifications (#2017); injected per turn into the coordinator and ceo-inbox. */
  verification?: VerificationRuntime;
  /** True while a browser session id is live. Absent when no browser service runs. */
  browserSessionAlive?: (sessionId: string) => boolean;
  /** Reads for the per-turn `## Pinned context` block (#2338). Absent: a declared
   *  entry renders as unavailable. */
  pinnedContextReader?: PinnedContextReader;
  defaultDelegateTimeoutMs?: number;
  lateDelivery: { enabled?: boolean; ttlMinutes: number; sweepIntervalMinutes: number };
  bullpenService?: BullpenService;
  conversationEntities?: ConversationEntityState;
  workingDocsRepo?: WorkingDocsRepo;
  taskRepo?: TaskRepo;
  /** Shared with the dispatcher. Absent in callers that predate turn lanes. */
  turnLanes?: TurnLanes;
  /** One registry shared by every runtime (#2588). */
  turnActivity?: TurnActivityRegistry;
  /** Conversation-scoped active skills (#2764). Absent: no cross-message carry. */
  conversationActiveSkills?: import('../db/conversation-active-skills.js').ConversationActiveSkillsStore;
  /**
   * Reach block for one agent's pinned tools. Absent: no agent is told a
   * default channel order. Called every turn.
   */
  principalReach?: (pinnedTools: readonly string[]) => Promise<PrincipalReach | null> | PrincipalReach | null;
  /** Recipient block for drafting agents (#2753). Omitted on every other agent. */
  recipientContext?: RecipientContextSource;
  /** Recipients of a send or draft call, for the hold that covers them. */
  sendRecipients?: SendRecipientSource;
}

export interface AssembledAgent {
  /** The parsed YAML this agent was built from. */
  agentConfig: AgentYamlConfig;
  pinResolution: PinResolution;
  /** Bootstrap system prompt (after interpolation and SKILL.md appends) — the
   *  AgentRuntime body. The per-turn string is buildBaseSystemPrompt(runtimeConfig). */
  systemPrompt: string;
  /** Tool names after pin expansion (excludes discovery tools). */
  pinnedToolNames: string[];
  /** Tool definitions the LLM sees, including discovery tools. */
  toolDefs: ToolDefinition[];
  /** Pass to `new AgentRuntime(...)`. Also a valid SystemPromptSources. */
  runtimeConfig: AgentConfig;
}

/**
 * Pass 2: assemble one agent. Call after registerAgentRoster().
 * Throws AgentAssemblyError when the agent's model cannot be bound to a provider.
 */
export function assembleAgent(agentConfig: AgentYamlConfig, ctx: AgentAssemblyContext): AssembledAgent {
  const { logger, toolRegistry, skillRegistry } = ctx;
  const isCoordinator = agentConfig.role === 'coordinator';

  // Skill pins list name + description; bodies and member tools load on activation
  // (#2764 / ADR-070). Synthetic singletons and tool pins stay always-on.
  const pinResolution = resolvePinnedSkills(
    agentConfig.pinned_skills ?? [],
    skillRegistry,
    toolRegistry,
    logger,
    agentConfig.name,
  );
  // Scheduled agents with unresolved pins still boot and keep their cron jobs
  // (#1501) — error-level log only, so monitoring can catch reduced toolsets.
  reportScheduledPinGaps(
    agentConfig.name,
    pinResolution,
    (agentConfig.schedule?.length ?? 0) > 0,
    logger,
  );
  reportWithheldPinTools(agentConfig.name, pinResolution, logger);

  const systemPrompt = interpolateAgentSystemPrompt(agentConfig, ctx);

  const pinnedToolNames = pinResolution.toolNames;
  const toolDefs = toolRegistry.toToolDefinitions(pinnedToolNames);

  const injectTool = (toolName: string, reason: string): void => {
    if (pinnedToolNames.includes(toolName) || toolDefs.some((t) => t.name === toolName)) return;
    const defs = toolRegistry.toToolDefinitions([toolName]);
    if (defs.length === 0) {
      logger.error(
        { agent: agentConfig.name, tool: toolName },
        `${reason} but ${toolName} is not registered — check startup logs for skill load errors`,
      );
    } else {
      toolDefs.push(...defs);
    }
  };

  // allow_discovery gates tool-registry. skill-activate is offered to every agent that
  // lists a skill, and to every discovery agent: tool-registry returns bundles as
  // kind:'skill', which only skill-activate can load (#2764).
  if (agentConfig.allow_discovery) {
    injectTool(TOOL_REGISTRY, 'allow_discovery is true');
    injectTool(SKILL_ACTIVATE, 'allow_discovery is true');
  }
  if (pinResolution.listedSkills.length > 0) {
    injectTool(SKILL_ACTIVATE, 'agent lists skills');
  }

  // principalReach must see tools the agent can eventually send with, including
  // member tools of listed skills (sends live in email/messaging).
  const reachToolNames = [...pinnedToolNames];
  {
    const seen = new Set(reachToolNames);
    for (const listed of pinResolution.listedSkills) {
      const skill = skillRegistry.get(listed.name);
      if (!skill) continue;
      for (const t of skill.manifest.tools) {
        if (!seen.has(t)) {
          seen.add(t);
          reachToolNames.push(t);
        }
      }
    }
  }

  const binding = resolveAgentModelBinding(agentConfig, ctx.models);

  // context_budget.response_reserve sizes the runtime's ContextBudget (the runtime
  // defaults it to 8192 when absent). Reject a value that would mis-size it rather
  // than letting it silently shrink or inflate the history allowance.
  const responseReserve = agentConfig.context_budget?.response_reserve;
  if (responseReserve !== undefined && !(Number.isInteger(responseReserve) && responseReserve > 0)) {
    throw new AgentAssemblyError(
      `context_budget.response_reserve must be a positive integer (agent '${agentConfig.name}')`,
      agentConfig.name,
      { responseReserve },
    );
  }
  // ContextBudget subtracts the reserve and a safety margin from the resolved model's
  // window with no floor, so a reserve that leaves nothing would yield a negative
  // input budget on every turn. The model is registry-validated by the binding above.
  const contextWindow = ctx.models.modelRegistry.getContextWindow(binding.resolvedModel);
  if (responseReserve !== undefined && contextWindow !== undefined) {
    const inputBudget = contextWindow - responseReserve - Math.ceil(contextWindow * DEFAULT_SAFETY_MARGIN);
    if (inputBudget <= 0) {
      throw new AgentAssemblyError(
        `context_budget.response_reserve ${responseReserve} leaves no input budget in ${binding.resolvedModel}'s ${contextWindow}-token window (agent '${agentConfig.name}')`,
        agentConfig.name,
        { responseReserve, model: binding.resolvedModel, contextWindow },
      );
    }
  }

  const runtimeConfig: AgentConfig = {
    // agentId, systemPrompt, and every field buildBaseSystemPrompt() reads — including
    // the coordinator-only gating. Decided in one place; see resolveSystemPromptSources.
    ...resolveSystemPromptSources(agentConfig, systemPrompt, ctx, reachToolNames),
    // The principal contact's canonical id, which holds even when no verified identity is
    // loaded (principalIdentities can be empty). Not a prompt input.
    principalContactId: ctx.principalContactId,
    provider: binding.provider,
    resolvedModel: binding.resolvedModel,
    tier: binding.tier,
    fallbackModel: binding.fallbackModel,
    fallbackProvider: binding.fallbackProvider,
    ...(binding.reasoning !== undefined ? { reasoning: binding.reasoning } : {}),
    ...(binding.fallbackReasoning !== undefined ? { fallbackReasoning: binding.fallbackReasoning } : {}),
    bus: ctx.bus,
    logger,
    memory: ctx.memory,
    entityMemory: ctx.entityMemory,
    executionLayer: ctx.executionLayer,
    pinnedTools: pinnedToolNames,
    skillToolDefs: toolDefs,
    pinnedSkillNames: pinResolution.resolvedSkills,
    allowDiscovery: agentConfig.allow_discovery === true,
    skillList: pinResolution.listedSkills,
    skillRegistry,
    conversationActiveSkills: ctx.conversationActiveSkills,
    // Registry-backed context window lookups and cost estimation (DI so runtime is testable).
    modelRegistry: ctx.models.modelRegistry,
    estimateCostUsd: ctx.estimateCostUsd,
    contextBudget: responseReserve !== undefined ? { responseReserve } : undefined,
    // Every owned mailbox. Email recall requires one of these on the thread
    // so a BCC (Curia absent from To/CC) cannot look like a 1:1 (#1599).
    selfEmails: ctx.selfEmails,
    // Lets the runtime look up a delegate target's expected_duration_seconds (#387).
    agentRegistry: ctx.agentRegistry,
    defaultDelegateTimeoutMs: ctx.defaultDelegateTimeoutMs,
    lateDeliveryEnabled: ctx.lateDelivery.enabled ?? true,
    lateDeliveryTtlMinutes: ctx.lateDelivery.ttlMinutes,
    lateDeliverySweepIntervalMinutes: ctx.lateDelivery.sweepIntervalMinutes,
    bullpenService: ctx.bullpenService,
    bullpenWindowMinutes: BULLPEN_PENDING_WINDOW_MINUTES,
    // Coordinator only (#1818). A specialist's delegate conversation has no stored
    // identities, and begin() on an empty set would fail closed on any person-shaped
    // send from that specialist.
    conversationEntities: isCoordinator ? ctx.conversationEntities : undefined,
    documentWorkspaceEnabled: pinResolution.documentWorkspaceEnabled,
    workingDocsRepo: ctx.workingDocsRepo,
    // taskRepo serves both task-wake scheduler refresh (tasks/heartbeat) and document
    // project-root resolution (documents). Wire whenever either skill is pinned.
    taskRepo: (pinResolution.heartbeatEligible || pinResolution.documentWorkspaceEnabled)
      ? ctx.taskRepo
      : undefined,
    turnLanes: ctx.turnLanes,
    turnActivity: ctx.turnActivity,
    recipientContext: WRITING_AGENT_IDS.has(agentConfig.name) ? ctx.recipientContext : undefined,
    sendRecipients: WRITING_AGENT_IDS.has(agentConfig.name) ? ctx.sendRecipients : undefined,
  };

  return { agentConfig, pinResolution, systemPrompt, pinnedToolNames, toolDefs, runtimeConfig };
}

/** Pass 2 over every agent, in config order. */
export function assembleAgents(
  agentConfigs: readonly AgentYamlConfig[],
  ctx: AgentAssemblyContext,
): AssembledAgent[] {
  return agentConfigs.map(agentConfig => assembleAgent(agentConfig, ctx));
}

/**
 * Read the principal's promptable identities: verified + active only. Shared by
 * the boot-time hot-reload in index.ts and the test-mode stack so the
 * "## Who you serve" section is built from the same filter.
 */
export async function readPrincipalIdentitySnapshot(
  contactService: Pick<ContactService, 'getContactWithIdentities'>,
  principalContactId: string,
): Promise<{ identities: ChannelIdentity[]; primaryEmail: string | null; profile: PrincipalProfile | null; timezone: string | null }> {
  const withIdentities = await contactService.getContactWithIdentities(principalContactId);
  const identities = (withIdentities?.identities ?? []).filter((id) => id.verified && id.status === 'active');
  const contact = withIdentities?.contact;
  return {
    identities,
    primaryEmail: contact?.primaryEmail ?? null,
    // The principal's home timezone, for inbox triage. Refreshed with the rest so a console
    // edit reaches triage without a restart. Kept out of `profile`, which feeds the prompt.
    timezone: contact?.timezone ?? null,
    profile: contact
      ? {
        displayName: contact.displayName,
        preferredName: contact.preferredName,
        title: contact.title,
        pronouns: contact.pronouns,
      }
      : null,
  };
}

/**
 * Gaps in a principal identity snapshot that change what every agent's prompt says,
 * as operator-facing messages. Empty when there are none. The prompt builder drops
 * these cases quietly by design (it must never render a complete-set claim over
 * nothing, or an unverified address), so the boot-time refresh in index.ts logs
 * them and the test-mode stack reports them in its warnings. Both call this, so the
 * check cannot differ between production and the harnesses that render its prompt.
 */
export function principalIdentitySnapshotGaps(
  snapshot: { identities: readonly ChannelIdentity[]; primaryEmail: string | null; profile?: PrincipalProfile | null },
): string[] {
  if (snapshot.identities.length === 0) {
    // The section still renders with a profile (#2226); only the contact details go.
    return [
      snapshot.profile
        ? 'The principal has no verified, active channel identities: every agent runs without the ### Principal Contact Details block until one is verified.'
        : 'The principal has no verified, active channel identities: every agent runs without the ## Who you serve section until one is verified.',
    ];
  }
  if (snapshot.primaryEmail && !findPrimaryEmailIdentity(snapshot.identities, snapshot.primaryEmail)) {
    return [
      'The principal\'s primary_email matches no verified, active email identity: agents see no primary email until it is verified or changed.',
    ];
  }
  return [];
}
