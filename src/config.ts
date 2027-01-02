import * as yaml from 'js-yaml';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { parseSensitivityRules, type SensitivityRule } from './memory/sensitivity.js';
import { parseEmbeddingProfiles, type EmbeddingProfile } from './memory/embedding-profiles.js';
import { parseProxyConfig } from './browser/proxy-config.js';
import type { VerificationConfig } from './verification/types.js';
import { registrableDomain } from './verification/domain.js';
import type { NylasRegion } from './nylas/region.js';
import type { TierConfig } from './agents/llm/model-router.js';
import { FALLBACK_CHANNELS, REACH_CHANNELS, type ReachChannel } from './agents/principal-reach.js';

/** Where the bundled embedding model's files live, relative to the working directory. */
export const DEFAULT_EMBEDDING_MODEL_DIR = 'models/embedding/all-MiniLM-L6-v2';

// ---------------------------------------------------------------------------
// Multi-account email config types
// ---------------------------------------------------------------------------

/**
 * Fully resolved per-account email config. Account identity comes from the
 * email_accounts table; the grant is read from the vault. (#1101)
 */
export interface ResolvedEmailAccount {
  /** Logical account name (e.g. "curia"). */
  name: string;
  nylasGrantId: string;
  selfEmail: string;
}

export interface Config {
  databaseUrl: string;
  anthropicApiKey: string | undefined;
  openaiApiKey: string | undefined;
  openrouterApiKey: string | undefined;
  // AWS Bedrock — credentials are vault-only (ADR-021), resolved by applyVaultSecrets()
  // after the vault is constructed, same as anthropicApiKey. Region and timeout are
  // non-secret operational config read straight from env, like TIMEZONE/HTTP_PORT.
  awsAccessKeyId: string | undefined;
  awsSecretAccessKey: string | undefined;
  awsRegion: string | undefined;
  awsBedrockTimeoutMs: number;
  // OpenAI-compatible embeddings endpoint (EMBEDDING_BASE_URL: OpenAI, a local llama.cpp
  // server, Ollama...). Unset means the bundled model, run in-process from
  // embeddingModelDir; resolveEmbedding() decides. embeddingApiKey comes from the vault.
  embeddingBaseUrl: string | undefined;
  embeddingModel: string | undefined;
  embeddingApiKey: string | undefined;
  // The bundled model's files (EMBEDDING_MODEL_DIR). Defaults to where `pnpm fetch:embedder`
  // and the image put them, relative to the working directory like the manifest (R3).
  embeddingModelDir: string;
  logLevel: string;
  httpPort: number;
  apiToken: string | undefined;
  webAppBootstrapSecret: string | undefined;
  // Public origin of the app (e.g. "https://curia.example.com"). Used to restrict
  // CORS to a single origin and to set the Secure flag on session cookies.
  // Leave unset in local development — CORS is disabled and cookies are HTTP-only.
  appOrigin: string | undefined;
  timezone: string;
  // DevTools endpoint of the browser container (BROWSER_CDP_URL, e.g. http://browser:9222).
  // Unset → the web-browser skill launches Chrome in-process (#2541).
  browserCdpUrl: string | undefined;
  nylasApiKey: string | undefined;
  /** Nylas data-center region (channel.email.nylas_region ▸ NYLAS_REGION); selects the API host. Default 'us'. */
  nylasRegion: NylasRegion;
  nylasPollingIntervalMs: number;
  // principal's Signal phone number in E.164 format (e.g. "+14155551234").
  // Used by OutboundGateway to exempt principal-bound Signal messages from the autonomy gate.
  ceoSignalNumber: string | undefined;
  // Signal channel config. Both must be set to enable the Signal adapter.
  // signalSocketPath: path to the signal-cli daemon Unix socket (e.g. /run/signal-cli/socket).
  //   In Docker Compose, this is mounted from the signal-cli container's socket volume.
  // signalPhoneNumber: the agent's E.164 number (e.g. +12223334444). This is the Signal account
  //   that was registered via `signal-cli register` + `signal-cli verify`.
  signalSocketPath: string | undefined;
  signalPhoneNumber: string | undefined;
  // Signal voice calls (#1672) — dark by default. Requires the Signal channel
  // AND the full voice channel enabled. Signal calls never use LiveKit rooms at
  // runtime (they carry audio over the shared PulseAudio socket), but the
  // bridge reuses the VoiceRuntime that today is only constructed inside the
  // LiveKit-gated voice-adapter block — so LiveKit creds are currently a
  // prerequisite too, alongside Deepgram/Cartesia. See index.ts.
  signalVoiceCallsEnabled: boolean;
  // PulseAudio native socket shared from the signal-cli container.
  signalPulseSocketPath: string | undefined;
  // Per-call duration cap for anyone but the principal (answer-everyone guardrail).
  signalVoiceMaxCallSeconds: number;
  // Per-call duration cap for the principal (#2922); 0 means none.
  signalVoicePrincipalMaxCallSeconds: number;
  // Slack channel config (Socket Mode). Both must be set to enable the Slack adapter.
  // slackBotToken: Bot User OAuth Token (xoxb-…).
  // slackAppToken: App-Level Token (xapp-…) with connections:write for Socket Mode.
  slackBotToken: string | undefined;
  slackAppToken: string | undefined;
  // SMS channel config (Telnyx Messaging). All three must be set to enable the SMS adapter.
  // smsApiKey: Telnyx API v2 key.
  // smsFromNumber: office DID in E.164 (voice+SMS capable preferred).
  // smsWebhookPublicKey: account public key for Ed25519 webhook verify (base64).
  smsApiKey: string | undefined;
  smsFromNumber: string | undefined;
  smsWebhookPublicKey: string | undefined;
  // Voice channel config (LiveKit + STT/TTS). Vault-only provider credentials.
  voiceLivekitUrl: string | undefined;
  voiceLivekitApiKey: string | undefined;
  voiceLivekitApiSecret: string | undefined;
  /**
   * HTTP(S) base for LiveKit RoomService admin calls (DeleteRoom, etc.). Distinct from
   * `voiceLivekitUrl` (browser WebSocket signaling). Compose default: `http://livekit:7880`.
   * Plain YAML config (`channels.voice.livekit_management_url`), not vault.
   */
  voiceLivekitManagementUrl: string;
  voiceDeepgramApiKey: string | undefined;
  voiceCartesiaApiKey: string | undefined;
  /** Cartesia voice to synthesize with (a voice id from the Cartesia library). Not a
   * secret, but lives alongside the other voice credentials so it is console-settable.
   * Required when Cartesia is the selected TTS provider. */
  voiceCartesiaVoiceId: string | undefined;
  /** Spoken voice (`channel.voice.tts_voice`), falling back to the previous Cartesia id. */
  voiceTtsVoice: string | undefined;
  /** `deepgram` or `local`. Absent means cloud when the Deepgram key is saved. */
  voiceSttProvider: string | undefined;
  /** `cartesia` or `local`. Absent means cloud when the Cartesia key is saved. */
  voiceTtsProvider: string | undefined;
  /**
   * Base URL of the local speech service. Unset uses `http://speech:8701` when
   * a side is `local`. Cloud-only installs leave it unset and do not probe it.
   */
  speechServiceUrl: string | undefined;
  /** Optional model override for voice turns; defaults to the fast tier when unset. */
  voiceModel?: string;
}

/** Kill switch for the outbound identity gate (#1818). */
export type IdentityGateMode = 'off' | 'shadow' | 'enforce';

/**
 * `enforce` blocks a non-principal send that has an unconfirmed-name hedge or
 * an unresolved name next to an invitation or attendance cue. `shadow` logs that block and sends.
 * `off` does not inspect the text. Default `enforce`.
 */
export function resolveIdentityGateMode(filter: YamlConfig['filter']): IdentityGateMode {
  const mode = filter?.identityGate ?? 'enforce';
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'enforce') {
    throw new Error(`filter.identityGate must be "off", "shadow", or "enforce", got: ${String(mode)}`);
  }
  return mode;
}

/** Per-resumable-task aggregate ceilings — progress-based circuit breaker (#1176). */
export interface ResumableCeilingsConfig {
  /** Consecutive paused slices with no forward progress before fail/escalate (K). */
  maxStalls: number;
  maxIterations: number;
  maxWallclockHours: number;
  maxCostUsd: number;
  /** Max plan-decomposition depth per subtree (#1266). */
  maxPlanDepth: number;
  /** Max adaptive re-plans per planned task (#1266). */
  maxReplansPerSubtree: number;
  /** Hours a child may stay blocked before a divergence signal (#1266). */
  blockedStepHours: number;
  /** Measured units/slice below this fraction of implied pace triggers divergence (#1266). */
  throughputDivergenceRatio: number;
}

/**
 * Default LiveKit RoomService base URL for the self-hosted compose topology
 * (`livekit` service on the internal Docker network). Browser signaling uses a
 * separate public `wss://` URL from the vault (`channel.voice.livekit_url`).
 */
/** Default `documentWorkspace.consoleEditMaxBytes` — sits in the gap between prod's 53 KiB and 211 kB documents (#1822). */
export const DEFAULT_CONSOLE_EDIT_MAX_BYTES = 64 * 1024;
/** Upper bound for `documentWorkspace.consoleEditMaxBytes`; the save route sizes its body limit from the cap. */
export const MAX_CONSOLE_EDIT_BYTES = 4 * 1024 * 1024;

export const DEFAULT_VOICE_LIVEKIT_MANAGEMENT_URL = 'http://livekit:7880';

export const DEFAULT_RESUMABLE_CEILINGS: ResumableCeilingsConfig = {
  maxStalls: 3,
  maxIterations: 100,
  maxWallclockHours: 24,
  maxCostUsd: 10,
  maxPlanDepth: 3,
  maxReplansPerSubtree: 5,
  blockedStepHours: 48,
  throughputDivergenceRatio: 0.5,
};

export interface TasksConfig {
  heartbeatIntervalMinutes: number;
  heartbeatMaxWakesPerTick: number;
  idleThresholdHours: number;
  staleWaitThresholdHours: number;
  /** Seconds until a paused resumable task's self-continuation wake fires. */
  resumableContinuationSeconds: number;
  /** Progress-based circuit-breaker defaults for resumable tasks (#1176). */
  resumableCeilings: ResumableCeilingsConfig;
}

export const DEFAULT_TASKS_CONFIG: TasksConfig = {
  heartbeatIntervalMinutes: 60,
  heartbeatMaxWakesPerTick: 5,
  idleThresholdHours: 4,
  staleWaitThresholdHours: 48,
  resumableContinuationSeconds: 30,
  resumableCeilings: DEFAULT_RESUMABLE_CEILINGS,
};

function resolveResumableCeilings(yaml: YamlConfig['tasks']): ResumableCeilingsConfig {
  const r = yaml?.resumableCeilings;
  return {
    maxStalls: r?.maxStalls ?? DEFAULT_RESUMABLE_CEILINGS.maxStalls,
    maxIterations: r?.maxIterations ?? DEFAULT_RESUMABLE_CEILINGS.maxIterations,
    maxWallclockHours: r?.maxWallclockHours ?? DEFAULT_RESUMABLE_CEILINGS.maxWallclockHours,
    maxCostUsd: r?.maxCostUsd ?? DEFAULT_RESUMABLE_CEILINGS.maxCostUsd,
    maxPlanDepth: r?.maxPlanDepth ?? DEFAULT_RESUMABLE_CEILINGS.maxPlanDepth,
    maxReplansPerSubtree: r?.maxReplansPerSubtree ?? DEFAULT_RESUMABLE_CEILINGS.maxReplansPerSubtree,
    blockedStepHours: r?.blockedStepHours ?? DEFAULT_RESUMABLE_CEILINGS.blockedStepHours,
    throughputDivergenceRatio: r?.throughputDivergenceRatio ?? DEFAULT_RESUMABLE_CEILINGS.throughputDivergenceRatio,
  };
}

// ---------------------------------------------------------------------------
// Late delegation delivery config (#1799)
// ---------------------------------------------------------------------------

export interface LateDeliveryConfig {
  enabled: boolean;
  ttlMinutes: number;
  sweepIntervalMinutes: number;
  maxResultChars: number;
}

const DEFAULT_LATE_DELIVERY_CONFIG: LateDeliveryConfig = {
  enabled: true,
  ttlMinutes: 60,
  sweepIntervalMinutes: 5,
  maxResultChars: 8000,
};

/** Resolve the optional delegate.lateDelivery block to a fully-populated config. */
export function resolveLateDeliveryConfig(yaml: YamlConfig['delegate']): LateDeliveryConfig {
  const l = yaml?.lateDelivery;
  return {
    enabled: l?.enabled ?? DEFAULT_LATE_DELIVERY_CONFIG.enabled,
    ttlMinutes: l?.ttlMinutes ?? DEFAULT_LATE_DELIVERY_CONFIG.ttlMinutes,
    sweepIntervalMinutes: l?.sweepIntervalMinutes ?? DEFAULT_LATE_DELIVERY_CONFIG.sweepIntervalMinutes,
    maxResultChars: l?.maxResultChars ?? DEFAULT_LATE_DELIVERY_CONFIG.maxResultChars,
  };
}

// ---------------------------------------------------------------------------
// Turn lanes + mid-turn injection (#2018, ADR-053)
// ---------------------------------------------------------------------------

export interface TurnInjectionConfig {
  enabled: boolean;
  maxInjectionsPerTurn: number;
  extraRoundsPerInjection: number;
  laneWaitTimeoutMs: number;
}

const DEFAULT_TURN_INJECTION_CONFIG: TurnInjectionConfig = {
  enabled: false,
  maxInjectionsPerTurn: 5,
  extraRoundsPerInjection: 2,
  laneWaitTimeoutMs: 1_200_000,
};

/** Resolve the optional dispatch.turnInjection block. Missing fields keep the defaults. */
export function resolveTurnInjectionConfig(yaml: YamlConfig['dispatch']): TurnInjectionConfig {
  const t = yaml?.turnInjection;
  return {
    enabled: t?.enabled ?? DEFAULT_TURN_INJECTION_CONFIG.enabled,
    maxInjectionsPerTurn: t?.maxInjectionsPerTurn ?? DEFAULT_TURN_INJECTION_CONFIG.maxInjectionsPerTurn,
    extraRoundsPerInjection: t?.extraRoundsPerInjection ?? DEFAULT_TURN_INJECTION_CONFIG.extraRoundsPerInjection,
    laneWaitTimeoutMs: t?.laneWaitTimeoutMs ?? DEFAULT_TURN_INJECTION_CONFIG.laneWaitTimeoutMs,
  };
}

// ---------------------------------------------------------------------------
// Delegated sign-in verification config (#2017)
// ---------------------------------------------------------------------------

/** Channels the principal can be asked on for a sign-in code. */
export const VERIFICATION_ASK_CHANNELS = FALLBACK_CHANNELS;

const VERIFICATION_NUMERIC_KEYS = [
  'defaultExpiryMinutes',
  'recentWindowMinutes',
  'codeTtlMinutesAfterClose',
  'emailWaitSeconds',
] as const;

/**
 * Identity providers whose embedded sign-in frame may receive a sign-in code. Deliberately
 * short and well-known; a deployment extends it with verification.identityProviderDomains.
 */
export const DEFAULT_IDENTITY_PROVIDER_DOMAINS = [
  'b2clogin.com',
  'ciamlogin.com',
  'microsoftonline.com',
  'okta.com',
  'auth0.com',
  'onelogin.com',
  'pingidentity.com',
  'pingone.com',
  'duosecurity.com',
] as const;

const DEFAULT_VERIFICATION_CONFIG: VerificationConfig = {
  askChannelOrder: [...VERIFICATION_ASK_CHANNELS],
  defaultExpiryMinutes: 10,
  recentWindowMinutes: 120,
  codeTtlMinutesAfterClose: 120,
  emailWaitSeconds: 180,
  identityProviderDomains: [...DEFAULT_IDENTITY_PROVIDER_DOMAINS],
};

/** Resolve the optional YAML verification block to a fully-populated config. */
export function resolveVerificationConfig(yaml: YamlConfig['verification']): VerificationConfig {
  return {
    askChannelOrder: [...(yaml?.askChannelOrder ?? DEFAULT_VERIFICATION_CONFIG.askChannelOrder)],
    defaultExpiryMinutes: yaml?.defaultExpiryMinutes ?? DEFAULT_VERIFICATION_CONFIG.defaultExpiryMinutes,
    recentWindowMinutes: yaml?.recentWindowMinutes ?? DEFAULT_VERIFICATION_CONFIG.recentWindowMinutes,
    codeTtlMinutesAfterClose: yaml?.codeTtlMinutesAfterClose ?? DEFAULT_VERIFICATION_CONFIG.codeTtlMinutesAfterClose,
    emailWaitSeconds: yaml?.emailWaitSeconds ?? DEFAULT_VERIFICATION_CONFIG.emailWaitSeconds,
    identityProviderDomains: (yaml?.identityProviderDomains ?? DEFAULT_VERIFICATION_CONFIG.identityProviderDomains)
      .map((d) => d.toLowerCase()),
  };
}

// ---------------------------------------------------------------------------
// Approval expiry sweep config (#2013)
// ---------------------------------------------------------------------------

export interface ApprovalExpiryConfig {
  sweepIntervalMinutes: number;
}

const DEFAULT_APPROVAL_EXPIRY_CONFIG: ApprovalExpiryConfig = {
  // Every 15 minutes since #2159: the sweep is also the safety net that delivers approvals no
  // agent delivered within 15 minutes, so an hourly tick would stretch that to 75. Each tick
  // is two or three queries.
  sweepIntervalMinutes: 15,
};

/** Resolve the optional autonomy.approval_expiry block to a fully-populated config. */
export function resolveApprovalExpiryConfig(yaml: YamlConfig['autonomy']): ApprovalExpiryConfig {
  return {
    sweepIntervalMinutes:
      yaml?.approval_expiry?.sweep_interval_minutes ?? DEFAULT_APPROVAL_EXPIRY_CONFIG.sweepIntervalMinutes,
  };
}

// ---------------------------------------------------------------------------
// Weekly fallback digest config (#2159)
// ---------------------------------------------------------------------------

export interface ReportFallbackConfig {
  /** Send the fallback summary once the oldest unreported item is older than this. */
  maxAgeDays: number;
  checkIntervalHours: number;
}

const DEFAULT_REPORT_FALLBACK_CONFIG: ReportFallbackConfig = {
  maxAgeDays: 7,
  checkIntervalHours: 24,
};

/** Resolve the optional autonomy.report_fallback block to a fully-populated config. */
export function resolveReportFallbackConfig(yaml: YamlConfig['autonomy']): ReportFallbackConfig {
  return {
    maxAgeDays: yaml?.report_fallback?.max_age_days ?? DEFAULT_REPORT_FALLBACK_CONFIG.maxAgeDays,
    checkIntervalHours:
      yaml?.report_fallback?.check_interval_hours ?? DEFAULT_REPORT_FALLBACK_CONFIG.checkIntervalHours,
  };
}

// ---------------------------------------------------------------------------
// Relay budget (#1320)
// ---------------------------------------------------------------------------

export interface RelayBudgetConfig {
  /** Immediate relays to the principal one outside contact may cause per hour. 0 = off. */
  perHour: number;
}

const DEFAULT_RELAY_BUDGET_PER_HOUR = 3;

/** Resolve autonomy.relay_budget. Validated in loadYamlConfig. */
export function resolveRelayBudgetConfig(yaml: YamlConfig['autonomy']): RelayBudgetConfig {
  return { perHour: yaml?.relay_budget?.per_hour ?? DEFAULT_RELAY_BUDGET_PER_HOUR };
}

/** The outbound content filter's Stage 2 judge settings (filter.llmJudge), defaults applied. */
export interface OutboundJudgeSettings {
  enabled: boolean;
  model: string;
  timeoutMs: number;
  failMode: 'split' | 'open' | 'closed';
}

/** Thrown for a filter.llmJudge value production refuses to boot on (the timeout). */
export class OutboundConfigError extends Error {
  constructor(message: string, readonly detail: Record<string, unknown>) {
    super(message);
    this.name = 'OutboundConfigError';
  }
}

/**
 * Resolve filter.llmJudge (#547). local.yaml overrides are deep-merged but not schema-checked,
 * so the timeout is validated here: with the default 'split' failMode a 0, negative or tiny
 * timeout would make every judge call time out and fail open, silently disabling Stage 2.
 * The 250ms floor rejects values too low for any real model round-trip, and is fatal. An
 * unknown failMode on an enabled judge is reported through `warn` and read as the default
 * 'split', as an unvalidated value was before. The model is checked against the registry by the
 * caller, which holds it. Shared by src/index.ts and test mode.
 */
export function resolveOutboundJudgeConfig(
  yaml: YamlConfig['filter'],
  warn: ConfigWarn = () => {},
): OutboundJudgeSettings {
  const judge = yaml?.llmJudge;
  const settings: OutboundJudgeSettings = {
    enabled: judge?.enabled ?? true,
    model: judge?.model ?? 'claude-haiku-5-5',
    timeoutMs: judge?.timeout_ms ?? 5000,
    failMode: judge?.failMode ?? 'split',
  };
  if (!settings.enabled) return settings;
  if (!Number.isInteger(settings.timeoutMs) || settings.timeoutMs < 250) {
    throw new OutboundConfigError(
      'filter.llmJudge.timeout_ms must be an integer >= 250 (ms) — fix config (default.yaml or local.yaml)',
      { timeoutMs: settings.timeoutMs },
    );
  }
  if (!['split', 'open', 'closed'].includes(settings.failMode)) {
    warn({ failMode: settings.failMode }, "filter.llmJudge.failMode must be split, open or closed — using 'split'");
    settings.failMode = 'split';
  }
  return settings;
}

/** Where a resolver reports a value it replaced with its default (logger.warn's shape). */
export type ConfigWarn = (detail: Record<string, unknown>, message: string) => void;

/** The outbound PII redaction policy (pii.outbound_redaction), defaults applied. */
export interface OutboundRedactionSettings {
  enabled: boolean;
  default: 'block' | 'allow';
  channel_policies: Record<string, { allow: string[] }>;
}

/**
 * Resolve pii.outbound_redaction: enabled and 'block' by default, each channel's allow list
 * defaulting to []. An unknown default is reported through `warn` and read as 'block', the
 * fail-safe choice. Shared by src/index.ts and test mode.
 */
export function resolveOutboundRedactionConfig(yaml: YamlConfig['pii'], warn: ConfigWarn = () => {}): OutboundRedactionSettings {
  const redaction = yaml?.outbound_redaction;
  const configured: string = redaction?.default ?? 'block';
  let fallback: OutboundRedactionSettings['default'] = 'block';
  if (configured === 'block' || configured === 'allow') {
    fallback = configured;
  } else {
    warn({ default: configured }, "pii.outbound_redaction.default must be 'block' or 'allow' — using 'block'");
  }
  return {
    enabled: redaction?.enabled ?? true,
    default: fallback,
    channel_policies: Object.fromEntries(
      Object.entries(redaction?.channel_policies ?? {}).map(([ch, policy]) => [ch, { allow: policy.allow ?? [] }]),
    ),
  };
}

/** Resolve the optional YAML tasks block to a fully-populated config with defaults. */
export function resolveTasksConfig(yaml: YamlConfig['tasks']): TasksConfig {
  return {
    heartbeatIntervalMinutes: yaml?.heartbeatIntervalMinutes ?? DEFAULT_TASKS_CONFIG.heartbeatIntervalMinutes,
    heartbeatMaxWakesPerTick: yaml?.heartbeatMaxWakesPerTick ?? DEFAULT_TASKS_CONFIG.heartbeatMaxWakesPerTick,
    idleThresholdHours: yaml?.idleThresholdHours ?? DEFAULT_TASKS_CONFIG.idleThresholdHours,
    staleWaitThresholdHours: yaml?.staleWaitThresholdHours ?? DEFAULT_TASKS_CONFIG.staleWaitThresholdHours,
    resumableContinuationSeconds: yaml?.resumableContinuationSeconds ?? DEFAULT_TASKS_CONFIG.resumableContinuationSeconds,
    resumableCeilings: resolveResumableCeilings(yaml),
  };
}

// ---------------------------------------------------------------------------
// Health observability config types
// ---------------------------------------------------------------------------

export interface HealthLivenessConfig {
  /** Fail email check if last poll is older than N × pollingIntervalMs. */
  emailStallFactor: number;
  /** Fail scheduler check if watchdog last ticked more than N seconds ago. */
  schedulerMaxTickS: number;
}

export interface HealthHeartbeats {
  llm_fast: string | null;
  llm_standard: string | null;
  llm_powerful: string | null;
  embeddings: string | null;
  image_gen: string | null;
  nylas: string | null;
  /** The default principal mailbox's canary (calendar and mail), distinct from email `nylas`. */
  nylas_calendar: string | null;
  signal: string | null;
  google_workspace: string | null;
  tavily: string | null;
}

export interface HealthConfig {
  liveness: HealthLivenessConfig;
  canarySchedule: string;
  heartbeats: HealthHeartbeats;
}

export const DEFAULT_HEALTH_CONFIG: HealthConfig = {
  liveness: {
    emailStallFactor: 3,
    schedulerMaxTickS: 120,
  },
  canarySchedule: '0 6 * * *',
  heartbeats: {
    llm_fast: null,
    llm_standard: null,
    llm_powerful: null,
    embeddings: null,
    image_gen: null,
    nylas: null,
    nylas_calendar: null,
    signal: null,
    google_workspace: null,
    tavily: null,
  },
};

/**
 * Validate a heartbeat URL: must be https:// to be safe to ping.
 * Returns null (without throwing) for empty, non-https, or malformed URLs.
 * The `key` parameter is reserved for future caller-side logging — this
 * function intentionally has no logger access.
 */
function validateHeartbeatUrl(raw: string | undefined | null, _key: string): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // Non-https URLs are not safe to ping — discard them silently.
    if (url.protocol !== 'https:') return null;
    return raw;
  } catch {
    // Malformed URL — not parseable by the URL constructor.
    return null;
  }
}

/** Resolve the optional YAML watchdog block (#2270). On unless turned off. */
export function resolveWatchdogConfig(
  yamlWatchdog: YamlConfig['watchdog'] | undefined,
): { enabled: boolean; hangThresholdMs: number } {
  return {
    enabled: yamlWatchdog?.enabled ?? true,
    hangThresholdMs: yamlWatchdog?.hangThresholdMs ?? 60_000,
  };
}

/** Resolve the optional YAML health block to a fully-populated config with defaults. */
export function resolveHealthConfig(
  yamlHealth: YamlConfig['health'] | undefined,
): HealthConfig {
  const hb = yamlHealth?.heartbeats;
  return {
    liveness: {
      emailStallFactor:
        yamlHealth?.liveness?.email_stall_factor ??
        DEFAULT_HEALTH_CONFIG.liveness.emailStallFactor,
      schedulerMaxTickS:
        yamlHealth?.liveness?.scheduler_max_tick_s ??
        DEFAULT_HEALTH_CONFIG.liveness.schedulerMaxTickS,
    },
    canarySchedule: yamlHealth?.canary_schedule ?? DEFAULT_HEALTH_CONFIG.canarySchedule,
    heartbeats: {
      llm_fast: validateHeartbeatUrl(hb?.llm_fast, 'llm_fast'),
      llm_standard: validateHeartbeatUrl(hb?.llm_standard, 'llm_standard'),
      llm_powerful: validateHeartbeatUrl(hb?.llm_powerful, 'llm_powerful'),
      embeddings: validateHeartbeatUrl(hb?.embeddings, 'embeddings'),
      image_gen: validateHeartbeatUrl(hb?.image_gen, 'image_gen'),
      nylas: validateHeartbeatUrl(hb?.nylas, 'nylas'),
      nylas_calendar: validateHeartbeatUrl(hb?.nylas_calendar, 'nylas_calendar'),
      signal: validateHeartbeatUrl(hb?.signal, 'signal'),
      google_workspace: validateHeartbeatUrl(hb?.google_workspace, 'google_workspace'),
      tavily: validateHeartbeatUrl(hb?.tavily, 'tavily'),
    },
  };
}

/**
 * Typed shape for config/default.yaml.
 *
 * All fields are optional — the file may be partially populated or entirely
 * absent in test/CI environments. Callers must supply their own defaults.
 *
 * NOTE: Not every field here is sourced from the YAML yet — some are still read
 * with hardcoded defaults in index.ts rather than from config. Verify a field is
 * actually consumed before relying on it being configurable.
 */
export interface YamlConfig {
  channels?: {
    cli?: { enabled?: boolean };
    /** Max inbound message content size in bytes. Default: 102400 (100KB).
     *  Messages exceeding this are rejected by the dispatcher before routing. */
    max_message_bytes?: number;
    slack?: {
      /** Slack channel ids (C…) where @mentions are accepted. Empty/absent = all. */
      allowed_channel_ids?: string[];
    };
    email?: {
      /**
       * Max inbound email turns in flight per account. Same-thread messages stay
       * serial; further threads wait for a slot. Default: 4 (#2254).
       */
      max_concurrent_turns?: number;
    };
    voice?: {
      /** Optional concrete model override for voice turns. Empty/absent = fast tier. */
      model?: string;
      /**
       * HTTP(S) base URL for LiveKit RoomService (DeleteRoom, etc.). Server→LiveKit
       * only — not the browser signaling URL. Empty/absent → compose default
       * `http://livekit:7880`.
       */
      livekit_management_url?: string;
      /**
       * Wait (ms) after the STT end-of-speech signal before a spoken turn
       * starts (#2240, #2379). Absent → VoiceRuntime's default; 0 → no hold.
       */
      turn_hold_ms?: number;
      /**
       * Start the reply's model call when the caller stops speaking, during the
       * hold; nothing is said or saved until the hold closes (#2831). Absent → true.
       */
      speculative_turn_start?: boolean;
      /**
       * Words a reply's first chunk needs before it goes to TTS at a clause
       * boundary rather than a sentence end (#2831). Absent → VoiceRuntime's default; 0 → off.
       */
      first_clause_min_words?: number;
      /**
       * Barge in on the STT's speech-onset event, before any words (#2401).
       * Absent → true.
       */
      barge_in_on_speech_start?: boolean;
      /** Caller level (dBFS) that onset barge-in requires. Absent → VoiceRuntime's default. */
      barge_in_speech_start_min_dbfs?: number;
    };
  };
  browser?: {
    sessionTtlMs?: number;
    sweepIntervalMs?: number;
    /**
     * Persistent browser profile directory. Empty/absent → ${HOME}/.curia/browser-profile.
     * Must be on a mounted volume in production so cookies/session survive restarts.
     */
    profileDir?: string;
    /** Browser channel, e.g. "chrome" for real Chrome. Empty/absent → bundled Chromium. */
    channel?: string;
    /**
     * Optional egress proxy for browser traffic (full URL or bare host:port, e.g.
     * "http://browser-proxy:8888"). Empty/absent → direct egress. Set per-deployment to
     * route the browser through a residential exit and avoid a datacenter-IP bot signal.
     */
    proxy?: string;
    /** Context locale (BCP 47). Default "en-US". */
    locale?: string;
    /**
     * Ordered languages for navigator.languages and Accept-Language, e.g.
     * ["en-CA", "en-US", "en"]. `locale` is always first. Empty/absent → [locale].
     */
    languages?: string[];
    /**
     * Longest the web-browser skill waits for a page to finish redirecting (a single-sign-on
     * chain) before reading it, in ms (#2244). Default 35000. At most 90000, so a call
     * stays inside the skill's 120s timeout.
     */
    settleCapMs?: number;
    /** Most browser sessions open at once (#2270). Default 3. */
    maxSessions?: number;
  };
  agents?: {
    coordinator?: { config_path?: string };
  };
  workingMemory?: {
    /** Days before a working memory turn expires and is purged by the nightly DreamEngine pass. Default: 30. */
    ttlDays?: number;
    summarization?: {
      /** Estimated tokens of active rows that trigger a summarization pass. Default: 40000. */
      triggerTokens?: number;
      /** Estimated tokens of newest rows kept word for word after a pass. Default: 20000. Must be < triggerTokens. */
      keepTokens?: number;
      /** Active row count that also triggers a pass. Default: 200. Must be >= 2. */
      maxActiveRows?: number;
      /** Removed in #2877 (row-count trigger). Ignored, with a boot warning. */
      threshold?: unknown;
      /** Removed in #2877 (row-count trigger). Ignored, with a boot warning. */
      keepWindow?: unknown;
    };
  };
  documentWorkspace?: {
    /** Days of inactivity before `/scratch/<conversation-id>/…` documents are archived by DreamEngine. Default: 7. */
    scratchTtlDays?: number;
    /**
     * Largest document (serialized OKF bytes) the console edits in place (#1822). Larger
     * documents are read-only in the console and edited offline via download + import.
     * Default: 65536 (64 KiB).
     */
    consoleEditMaxBytes?: number;
    /**
     * Characters above which an injected `pinned_context` item logs a warning (#2338).
     * Never truncates. Default: 16000.
     */
    pinnedContextWarnChars?: number;
    /** KG promotion when a planned parent completes (#1241). */
    kgPromotion?: {
      enabled?: boolean;
      maxFacts?: number;
      maxRelationships?: number;
    };
  };
  skillOutput?: {
    /** Max character length for skill results before truncation. Default: 200_000. */
    maxLength?: number;
    /** Results at or above this many characters are saved in full to scratch (#2877). Default: 8000. */
    saveThreshold?: number;
    /** Most characters returned inline; a saved result above it returns head + pointer. Default: 40000. */
    inlineMaxLength?: number;
  };
  dispatch?: {
    /** Milliseconds of inactivity before a conversation.checkpoint event is published.
     *  Defaults to 600000 (10 minutes). */
    conversationCheckpointDebounceMs?: number;
    /**
     * Turn lanes and mid-turn injection (#2018, ADR-053). Absent fields use
     * {@link DEFAULT_TURN_INJECTION_CONFIG}. The shipped config sets `enabled` true.
     * An absent field stays false.
     */
    turnInjection?: {
      /** Master switch. Absent means false. The shipped config sets it true. */
      enabled?: boolean;
      /** Live same-sender follow-ups drained into one turn before the rest wait. Default: 5. */
      maxInjectionsPerTurn?: number;
      /** Added to the host's maxTurns for each drained follow-up. Default: 2. */
      extraRoundsPerInjection?: number;
      /** How long a waiter blocks on a busy lane before it runs anyway, in ms. Default: 1200000. */
      laneWaitTimeoutMs?: number;
    };
    rate_limit?: {
      /** Duration of each rate-limit window in milliseconds. Default: 60000 (1 minute). */
      window_ms?: number;
      /** Maximum messages allowed per sender per window. Default: 15. */
      max_per_sender?: number;
      /** Maximum total messages allowed per window across all senders. Default: 100. */
      max_global?: number;
    };
  };
  security?: {
    /** Operator-supplied prompt-injection patterns, parsed by parseExtraInjectionPatterns()
     *  (src/dispatch/security-config-loader.ts). Overridable via config/local.yaml; like
     *  every other array in this config, an override REPLACES this list rather than
     *  extending it (see deepMerge below) (#1397). */
    extra_injection_patterns?: Array<{ regex: string; label: string }>;
    trust_score?: {
      /** Weight for the channel trust component (0–1). Default: 0.4 */
      channel_weight?: number;
      /** Weight for the contact confidence component (0–1). Default: 0.4 */
      contact_weight?: number;
      /** Maximum penalty for injection risk (0–1). Default: 0.2 */
      max_risk_penalty?: number;
    };
    /** Minimum trust score; messages below this are held unless channel policy is 'ignore'. Default: 0.2 */
    trust_score_floor?: number;
    /** Action threshold values compiled into the ${security_context_block} prompt injection. */
    trust_thresholds?: {
      information_query: number;
      scheduling: number;
      data_export: number;
      financial: number;
    };
    /** The principal's organization email domains (#2227); a verified sender at one is elevated to known. */
    principal_org_domains?: string[];
  };
  pii?: {
    /**
     * Extra PII patterns to scrub from LLM-facing error strings, beyond the
     * built-in defaults (email, phone, credit card, SSN).
     *
     * Each entry must have:
     *   regex       — a valid JavaScript regex string (gi flags applied automatically)
     *   replacement — the placeholder to substitute, e.g. "[EMPLOYEE_ID]"
     *
     * Changes take effect on restart.
     */
    extra_patterns?: Array<{ regex: string; replacement: string }>;
    /**
     * Outbound PII redaction policy - controls which PII patterns are redacted
     * in outbound channel messages (email, Signal).
     *
     * Detection uses the same openredaction library as the log/LLM scrubber.
     * This config controls only the policy: which detected patterns are allowed
     * on which channels. Patterns not in a channel's allow list are redacted.
     */
    outbound_redaction?: {
      /** Kill switch. Default: true. */
      enabled?: boolean;
      /** Default action for unlisted pattern/channel combos. Default: 'block'. */
      default?: 'block' | 'allow';
      /** Per-channel allow lists. Patterns listed here pass through unredacted. */
      channel_policies?: Record<string, {
        /** Pattern labels (lowercase) allowed on this channel. */
        allow?: string[];
      }>;
    };
  };
  /**
   * Outbound content filter — Stage 2 LLM-as-judge (audience-leak detection).
   * Stage 1 (deterministic rules) has no config and always runs.
   */
  filter?: {
    llmJudge?: {
      /** Kill switch. When false, Stage 2 is skipped entirely. Default: true. */
      enabled?: boolean;
      /**
       * Model the judge runs on. A dedicated model string (NOT a tier reference)
       * so the judge can use a different vendor independently of the agent tiers.
       * Validated against the model registry at startup. Default: 'claude-haiku-5-5'.
       */
      model?: string;
      /** Hard timeout for the judge call in ms. Default: 5000. */
      timeout_ms?: number;
      /**
       * Failure handling. Default: 'split'.
       *   'split'  — judge unreachable (timeout/API error) → deliver; malformed verdict → block.
       *   'open'   — any judge failure → deliver.
       *   'closed' — any judge failure → block.
       */
      failMode?: 'split' | 'open' | 'closed';
    };
    /**
     * Identity gate for non-principal sends (#1818). Default: 'enforce'.
     *   'enforce' — block an unconfirmed-name hedge or a name beside an attendance cue
     *   'shadow'  — log the block and send
     *   'off'     — do not inspect the text
     */
    identityGate?: IdentityGateMode;
  };
  /** Bulk export gates for attachments and MCP record exports (#201). */
  exportControls?: {
    confidentialThreshold?: number;
    allowedDestinations?: {
      driveFolderIds?: string[];
      urls?: string[];
      filePaths?: string[];
    };
  };
  /**
   * KG node sensitivity classification rules, used for bulk-export gating (#200).
   * Each entry maps a category + keyword pattern list to a sensitivity level;
   * the most restrictive matching rule wins (see SensitivityClassifier).
   *
   * Merge semantics: like every other array in this config, an override in
   * config/local.yaml REPLACES the shipped default list wholesale rather than
   * extending it (see deepMerge below) — an operator who only wants to add a
   * category must copy the full shipped list into local.yaml and append to it (#1369).
   */
  sensitivity_rules?: SensitivityRule[];
  /**
   * Embedding settings that do not fit env (ADR-051). `profiles` is keyed by the exact
   * EMBEDDING_MODEL value; loadYamlConfig() validates each entry and resolves its `base`,
   * so after loading every entry is a complete profile.
   */
  embedding?: {
    profiles?: Record<string, EmbeddingProfile>;
  };
  /**
   * Escalation-line policy judge (issue #948).
   * Classifies disclosure sensitivity and action consequence, then maps
   * tier × class → allow / escalate. Consumed by disclosure gate (#949)
   * and action gate (#950). Fail-closed by design.
   */
  escalation?: {
    judge?: {
      /** Kill switch. When false, both classifiers escalate without calling the model. Default: true. */
      enabled?: boolean;
      /**
       * Model for the judge. A dedicated string (NOT a tier reference) so it can
       * differ from the coordinator model. Validated against the registry at startup.
       * Default: 'claude-haiku-5-5'.
       */
      model?: string;
      /**
       * Retired in #2194: it timed the tier classifiers, which are gone. Accepted and ignored
       * so configs that still set it keep booting. Safe to remove.
       */
      timeout_ms?: unknown;
      /** Timeout for the band brief (#2159), which reads the drafting turn's evidence. Default: 15000. */
      review_timeout_ms?: number;
      // No failMode — EscalationJudge is hard-coded fail-closed. A local.yaml
      // `failMode` key is deep-merged into the object but ignored by the type and
      // constructor (see #1911). Do not add it here.
    };
  };
  intentDrift?: {
    /** Enable intent drift detection. Default: true. */
    enabled?: boolean;
    /** Check every N bursts. Must be >= 1. Default: 1. */
    checkEveryNBursts?: number;
    /** Minimum LLM confidence required to pause the task. Default: 'high'. */
    minConfidenceToPause?: 'high' | 'medium' | 'low';
  };
  dreaming?: {
    decay?: {
      /** How often the decay pass runs in milliseconds. Default: 86400000 (daily). */
      intervalMs?: number;
      /** Confidence at or below this value triggers soft-delete. Default: 0.05. */
      archiveThreshold?: number;
      /** Half-life in days per decay class. null = never decays. */
      halfLifeDays?: {
        permanent?: null;
        slow_decay?: number;
        fast_decay?: number;
      };
      /** Percentile (0–1) for computing edge-count threshold. Default: 0.95 (top 5%). */
      edgeCountPercentile?: number;
      /** Minimum edge count threshold. Default: 5. */
      edgeCountFloor?: number;
      /** Days a warned node is held back from archiving. Default: 7. */
      warnHoldBackDays?: number;
    };
    autonomy_scoring?: {
      intervalMs?: number;
      model_tier?: string;
      batchSize?: number;
      minScoredActions?: number;
      halfLifeDays?: number;
      ceoCooldownDays?: number;
      errorRateThreshold?: number;
      /** Oldest row, in days, the error-rate guard's last-30 window may reach. Default: 90. */
      errorRateWindowDays?: number;
      /** Days a parse failure may retry before null-flag dead-letter. Default: 3. */
      unparseableAfterDays?: number;
    };
  };
  /**
   * Audit log hardening (spec 10 / #1383). Controls the llm_call_archive side
   * table — kill-switch + hot retention TTL for the plaintext prompt store.
   */
  audit?: {
    llmCallArchive?: {
      /** When false, skip archive writes even if llm.call carries archive content. Default true. */
      enabled?: boolean;
      /** Delete archive rows older than this many days (DreamEngine decay pass). Default 90. */
      hotRetentionDays?: number;
      /**
       * When false, archive rows omit the reasoning string. Token counts still
       * store, and the rest of the archive still writes. Default true.
       */
      includeReasoning?: boolean;
    };
  };
  contact_creation_limits?: {
    /** Maximum new contacts created from a single email's participant list. Default: 10. */
    max_per_message?: number;
    /** Maximum new contacts created per hour, per email account. Default: 100. */
    max_per_hour?: number;
  };
  /** Capability-tier model routing (ADR-014).
   *  Maps tier names to model names. Provider is resolved from the ModelRegistry.
   *  Agents declare a tier in their YAML; the operator controls which model each tier resolves to. */
  model_routing?: {
    tiers: {
      fast: TierConfig;
      standard: TierConfig;
      powerful: TierConfig;
    };
    default_tier: 'fast' | 'standard' | 'powerful';
  };

  contextBridge?: {
    /**
     * TTL in hours for auto-registered entries on channels with no
     * `channelDefaultExpiryHours` entry. Default: 6.
     */
    defaultExpiryHours?: number;
    /** TTL in hours for entries with explicit context_bridge metadata. Default: 24. */
    explicitExpiryHours?: number;
    /**
     * Per-channel auto-registration TTL in hours, keyed by channel id. Overrides
     * the built-in per-channel defaults (email: 72). Channels named neither here
     * nor in the built-ins use `defaultExpiryHours`.
     */
    channelDefaultExpiryHours?: Record<string, number>;
  };

  /** Delegated sign-in verification (#2017). Every field optional; see resolveVerificationConfig. */
  verification?: {
    /** Channels to ask the principal on, in preference order. Default: signal, sms, slack, email. */
    askChannelOrder?: string[];
    /** Minutes until a pending verification is treated as expired (a hint, not a cliff). Default: 10. */
    defaultExpiryMinutes?: number;
    /** Minutes a closed verification still counts as recent. Default: 120. */
    recentWindowMinutes?: number;
    /** Minutes a tracked code value lives after its verification closes. Default: 120. */
    codeTtlMinutesAfterClose?: number;
    /** Seconds to wait for an emailed code before asking the principal. Default: 180. */
    emailWaitSeconds?: number;
    /**
     * Registrable domains of identity providers whose embedded frame may receive a sign-in
     * code. Replaces the default list (DEFAULT_IDENTITY_PROVIDER_DOMAINS).
     */
    identityProviderDomains?: string[];
  };

  /** Meeting debrief agent configuration (spec §17-meeting-debrief.md). */
  debrief?: {
    /** Channel for debrief prompts, when the deployment pins one. Any reach channel. Default: unset, the principal's usual channel (the coordinator's Reaching the principal order). */
    channel?: ReachChannel;
    /** Minutes before a reminder is sent for unanswered debriefs. Default: 120. */
    reminderDelayMinutes?: number;
    /** TTL in hours for context bridge entries linking replies to the debrief agent. Default: 48. */
    contextBridgeTtlHours?: number;
  };

  delegate?: {
    /** Default timeout in ms for specialist delegations when the runtime resolves no
     *  expected duration (neither a scheduled task's expectedDurationSeconds nor the target
     *  agent's expected_duration_seconds). Default: 450000 — pooled p99 of delegate
     *  runs before 2026-09-20, rounded up (#1857).
     *  Override in local.yaml to match your deployment's standard-tier model latency.
     *  A value below 450000 warns at startup. */
    defaultTimeoutMs?: number;
    /** Late delivery of specialist responses that arrive after the wait timed out (#1799). */
    lateDelivery?: {
      /** Master switch. When false no handles are opened, matched, or swept — the pre-#1799
       *  behaviour, where a late response is simply orphaned. Default: true. */
      enabled?: boolean;
      /** Minutes a pending handle stays open before it is abandoned. The effective window is
       *  at least twice the delegate wait that elapsed. Default: 60. */
      ttlMinutes?: number;
      /** Sweep interval in minutes (restart recovery + expiry). Default: 5. */
      sweepIntervalMinutes?: number;
      /** Cap on how much of a late result is copied into the review task note. Default: 8000. */
      maxResultChars?: number;
    };
  };
  /** Restarts Curia when its main thread hangs (#2270). See resolveWatchdogConfig. */
  watchdog?: {
    /** Default true. Turn off to sit on a breakpoint for longer than the threshold. */
    enabled?: boolean;
    /** How long the main thread may stand still before the process is killed. Default 60000. */
    hangThresholdMs?: number;
  };
  scheduler?: {
    /** Default assumed duration in seconds for scheduled jobs that declare no expectedDurationSeconds.
     *  Used by the watchdog to compute recovery timeouts. Default: 600. */
    defaultExpectedDurationSeconds?: number;
    /** Max agent runs the scheduler will execute at once. Further due jobs stay
     *  pending until a slot frees. Default: 8 (headroom above the observed peak of 6). */
    maxInFlight?: number;
  };
  tasks?: {
    /** BacklogHeartbeat tick interval in minutes. Default 60. */
    heartbeatIntervalMinutes?: number;
    /** Max task wakes enqueued per heartbeat tick (global cap). Default 5. */
    heartbeatMaxWakesPerTick?: number;
    /** Hours an unblocked curia-owned task may sit untouched before the heartbeat
     *  pokes it. Default 4. */
    idleThresholdHours?: number;
    /** Hours a waiting/blocked task with no pending wake may sit before the
     *  heartbeat surfaces it as an orphaned wait. Default 48. */
    staleWaitThresholdHours?: number;
    /** Seconds until a paused resumable task's self-continuation wake fires. Default 30. */
    resumableContinuationSeconds?: number;
    /** Progress-based circuit-breaker ceilings for resumable tasks (#1176). */
    resumableCeilings?: {
      /** Consecutive no-progress pauses before fail/escalate (K). Default 3. */
      maxStalls?: number;
      /** Max continuation slices. Default 100. */
      maxIterations?: number;
      /** Max wallclock hours from first pause. Default 24. */
      maxWallclockHours?: number;
      /** Max aggregate LLM cost (USD) across slices. Default 10. */
      maxCostUsd?: number;
      /** Max plan-decomposition depth per subtree. Default 3. */
      maxPlanDepth?: number;
      /** Max adaptive re-plans per planned task. Default 5. */
      maxReplansPerSubtree?: number;
      /** Hours a blocked child may sit before a divergence signal. Default 48. */
      blockedStepHours?: number;
      /** Throughput divergence ratio threshold (0–1). Default 0.5. */
      throughputDivergenceRatio?: number;
    };
  };
  health?: {
    liveness?: {
      email_stall_factor?: number;
      scheduler_max_tick_s?: number;
    };
    canary_schedule?: string;
    heartbeats?: {
      llm_fast?: string;
      llm_standard?: string;
      llm_powerful?: string;
      embeddings?: string;
      image_gen?: string;
      nylas?: string;
      nylas_calendar?: string;
      signal?: string;
      google_workspace?: string;
      tavily?: string;
    };
  };
  autonomy?: {
    /**
     * Retired in #2194: band gating is the only policy. Accepted and ignored so configs that
     * still set it keep booting. Safe to remove.
     */
    gating?: unknown;
    /**
     * Bypass-ladder thresholds (#1125) — raw autonomy scores governing how much LINEAGE
     * standing a heartbeat-woken task inherits. The live score can only ever DOWNGRADE
     * inherited standing, never grant it. Defaults: same_task 70, derived_child 90.
     */
    bypass_ladder?: {
      /** Min live score for a same-task heartbeat wake to keep lineage standing (posture B).
       *  Should not drop below 60 (see effective-standing.ts). Default 70. */
      same_task?: number;
      /** Min live score for a freshly-derived child task to keep lineage standing (posture D).
       *  Default 90. */
      derived_child?: number;
    };
    /**
     * Emoji sets mapped to approve/reject for inbound.reaction (#1479).
     * Channel-agnostic — include Slack shortcodes and unicode glyphs.
     */
    reaction_intents?: {
      approve?: string[];
      reject?: string[];
    };
    /** System-interval sweep that expires stale pending approvals (#2013). */
    approval_expiry?: {
      /** Sweep interval in minutes. Default 60. */
      sweep_interval_minutes?: number;
    };
    /** Weekly summary of unreported principal.report items for installs with no digest (#2159). */
    report_fallback?: {
      /** Send once the oldest unreported item is older than this many days. Default 7. */
      max_age_days?: number;
      /** How often to check, in hours. Default 24. */
      check_interval_hours?: number;
    };
    /** Cap on immediate relays to the principal that one outside contact can cause (#1320). */
    relay_budget?: {
      /** Relays per originator per hour; over it, relays go to the digest. 0 turns it off. Default 3. */
      per_hour?: number;
    };
  };
}

/**
 * Recursively merge two plain objects. `override` wins on all scalar and
 * array conflicts; nested plain objects are merged recursively.
 *
 * Neither input is mutated — a new object is always returned.
 * Arrays are replaced, not concatenated: config arrays (e.g.
 * extra_injection_patterns) are self-contained lists, not additive.
 */
function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, overrideVal] of Object.entries(override)) {
    // Guard against prototype pollution via crafted YAML keys.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const baseVal = result[key];
    if (
      overrideVal !== null &&
      typeof overrideVal === 'object' &&
      !Array.isArray(overrideVal) &&
      baseVal !== null &&
      typeof baseVal === 'object' &&
      !Array.isArray(baseVal)
    ) {
      // Both sides are plain objects — merge recursively.
      result[key] = deepMerge(
        baseVal as Record<string, unknown>,
        overrideVal as Record<string, unknown>,
      );
    } else {
      // Scalar, array, or type mismatch — override wins outright.
      result[key] = overrideVal;
    }
  }
  return result;
}

// Node stores a timer delay in a signed 32-bit int: setTimeout/setInterval silently
// truncate anything past 2^31-1 ms and then fire almost immediately, forever. An operator
// who raises an interval to slow a background pass down would get the fastest possible pass
// instead, with nothing in the logs to say why (#1797, #1799, #1807).
const NODE_MAX_TIMER_MS = 2_147_483_647;

/**
 * Reject an operator-set interval or timeout large enough to overflow a Node timer.
 *
 * Only for values that reach setTimeout/setInterval. Keys that feed date arithmetic or SQL
 * intervals (tasks.idleThresholdHours, delegate.lateDelivery.ttlMinutes, ...) have no such
 * ceiling and must not be passed here.
 *
 * @param key - Dotted config key, reproduced verbatim in the error so an operator reading a
 *   startup failure knows which line of YAML to edit.
 * @param value - The configured value, or undefined (no-op). Callers check that it is a
 *   positive integer first; this only enforces the upper bound.
 * @param msPerUnit - Milliseconds per unit of `value`: 1 for a `...Ms` key, 60_000 for a
 *   `...Minutes` one. The ceiling is reported in the key's own unit, not in milliseconds.
 * @param unit - Name of that unit, for the error message.
 * @throws If `value` exceeds what Node can hold as a timer delay.
 */
function assertFitsNodeTimer(
  key: string,
  value: number | undefined,
  msPerUnit = 1,
  unit = 'ms',
): void {
  if (value === undefined) return;
  const max = Math.floor(NODE_MAX_TIMER_MS / msPerUnit);
  if (value > max) {
    throw new Error(`${key} exceeds the Node.js timer limit (${max} ${unit}), got: ${value}`);
  }
}

/**
 * Load and parse config/default.yaml, then deep-merge config/local.yaml on
 * top if it exists. local.yaml is gitignored in this repo and supplied by
 * deployment repos (e.g. curia-deploy) at deploy time.
 *
 * @param configDir - Absolute path to the directory containing default.yaml.
 *   Pass `path.resolve(import.meta.dirname, '../config')` from index.ts.
 * @returns Merged and validated YAML config, or an empty object if
 *   default.yaml is absent (test/CI environments).
 * @throws If either file exists but cannot be parsed, or if the merged config
 *   fails validation — a broken config should cause a loud startup failure,
 *   not silently apply wrong defaults.
 */
export function loadYamlConfig(configDir: string): YamlConfig {
  // ── Step 1: parse default.yaml ──────────────────────────────────────────
  // Separate I/O (ENOENT-able) from parsing and structural validation so that
  // a "must contain a YAML mapping" error isn't caught and re-wrapped with the
  // "Failed to load" prefix (which would produce a doubled message).
  // ENOENT → empty config (test/CI environments where the file is absent).
  // Any other error → hard startup failure.
  let base: Record<string, unknown>;
  let defaultRaw: string;
  try {
    defaultRaw = readFileSync(path.join(configDir, 'default.yaml'), 'utf-8');
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new Error(
      `Failed to load config/default.yaml: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let defaultParsed: unknown;
  // js-yaml v5 throws on empty input instead of returning undefined; guard here
  // to preserve the "empty file = no config" contract.
  if (defaultRaw.trim() === '') {
    defaultParsed = undefined;
  } else {
    try {
      defaultParsed = yaml.load(defaultRaw);
    } catch (err) {
      throw new Error(
        `Failed to load config/default.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (defaultParsed === undefined) {
    // Empty file — treat as no config.
    base = {};
  } else if (defaultParsed === null || typeof defaultParsed !== 'object' || Array.isArray(defaultParsed)) {
    // Explicit YAML null, a scalar, or a sequence — all invalid for a config root.
    throw new Error('config/default.yaml must contain a YAML mapping at the root');
  } else {
    base = defaultParsed as Record<string, unknown>;
  }

  // ── Step 2: merge config/local.yaml if present ──────────────────────────
  // local.yaml is gitignored and provided by deployment repos at deploy time.
  // ENOENT → silently skip (expected in dev, CI, and non-deployment envs).
  // Any other error → hard startup failure.
  // Same I/O/parse/validate separation as default.yaml above.
  const localPath = path.join(configDir, 'local.yaml');
  let localRaw: string | null = null;
  try {
    localRaw = readFileSync(localPath, 'utf-8');
  } catch (err) {
    if (!(err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT')) {
      throw new Error(
        `Failed to load config/local.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // ENOENT: local.yaml absent — proceed with default.yaml only.
  }
  if (localRaw !== null) {
    let localParsed: unknown;
    // js-yaml v5 throws on empty input; guard here to preserve the "empty file = no override" contract.
    if (localRaw.trim() === '') {
      localParsed = undefined;
    } else {
      try {
        localParsed = yaml.load(localRaw);
      } catch (err) {
        throw new Error(
          `Failed to load config/local.yaml: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (localParsed === undefined) {
      // Empty file — treat as no override.
    } else if (localParsed === null || typeof localParsed !== 'object' || Array.isArray(localParsed)) {
      // Explicit YAML null, a scalar, or a sequence — all invalid for a config root.
      throw new Error('config/local.yaml must contain a YAML mapping at the root');
    } else {
      base = deepMerge(base, localParsed as Record<string, unknown>);
    }
  }

  // ── Step 3: validate the merged config ──────────────────────────────────
  // All validation below is identical to the original — it now runs on the
  // merged object so local.yaml additions are subject to the same checks.
  const config = base as YamlConfig;

  // Validate skillOutput.maxLength if present — a non-positive or non-integer value
  // would silently distort truncation behavior (e.g., negative would truncate to zero,
  // a float would be misinterpreted by slice()).
  const maxLength = config.skillOutput?.maxLength;
  if (maxLength !== undefined && (!Number.isInteger(maxLength) || maxLength <= 0)) {
    throw new Error(`skillOutput.maxLength must be a positive integer, got: ${maxLength}`);
  }
  for (const key of ['saveThreshold', 'inlineMaxLength'] as const) {
    const value = config.skillOutput?.[key];
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      throw new Error(`skillOutput.${key} must be a positive integer, got: ${value}`);
    }
  }
  // Same defaults as src/skills/saved-output.ts. A save threshold above the inline
  // limit would return head + pointer for results that were never saved.
  const effectiveSaveThreshold = config.skillOutput?.saveThreshold ?? 8_000;
  const effectiveInlineMax = config.skillOutput?.inlineMaxLength ?? 40_000;
  if (effectiveSaveThreshold > effectiveInlineMax) {
    throw new Error(
      `skillOutput.saveThreshold (${effectiveSaveThreshold}) must not exceed inlineMaxLength (${effectiveInlineMax})`,
    );
  }

  resolveIdentityGateMode(config.filter);

  // channels must be a mapping too: a scalar or list there hides every channel's
  // settings, voice included, and the voice check below would read undefined.
  const channelsSection: unknown = config.channels;
  if (channelsSection !== undefined && channelsSection !== null
    && (typeof channelsSection !== 'object' || Array.isArray(channelsSection))) {
    throw new Error(`channels must be a YAML mapping, got: ${JSON.stringify(channelsSection)}`);
  }
  // channels.voice must be a mapping: a scalar or list there makes every read below
  // undefined, so a bad override would pass and leave onset barge-in on (#2401).
  // null is left alone: an empty `voice:` key (its children commented out) parses as
  // null, and refusing to boot over it would be worse than reading the defaults.
  const voiceSection: unknown = config.channels?.voice;
  if (voiceSection !== undefined && voiceSection !== null
    && (typeof voiceSection !== 'object' || Array.isArray(voiceSection))) {
    throw new Error(`channels.voice must be a YAML mapping, got: ${JSON.stringify(voiceSection)}`);
  }
  // channels.voice.turn_hold_ms is meant to be set in config/local.yaml (#2379), which
  // is merged but not schema-checked. It becomes a setTimeout delay on every spoken
  // turn, so a string, fraction, negative, or minutes-long value must fail at boot.
  const turnHoldMs: unknown = config.channels?.voice?.turn_hold_ms;
  if (turnHoldMs !== undefined && (!Number.isInteger(turnHoldMs) || (turnHoldMs as number) < 0 || (turnHoldMs as number) > 5_000)) {
    throw new Error(`channels.voice.turn_hold_ms must be an integer from 0 to 5000, got: ${String(turnHoldMs)}`);
  }
  // Same local.yaml path (#2831). A string or fraction would never match a word count.
  const firstClauseMinWords: unknown = config.channels?.voice?.first_clause_min_words;
  if (firstClauseMinWords !== undefined
    && (!Number.isInteger(firstClauseMinWords) || (firstClauseMinWords as number) < 0 || (firstClauseMinWords as number) > 50)) {
    throw new Error(`channels.voice.first_clause_min_words must be an integer from 0 to 50, got: ${String(firstClauseMinWords)}`);
  }
  // Same local.yaml path (#2831). A string "false" would read as enabled.
  const speculativeTurnStart: unknown = config.channels?.voice?.speculative_turn_start;
  if (speculativeTurnStart !== undefined && typeof speculativeTurnStart !== 'boolean') {
    throw new Error(`channels.voice.speculative_turn_start must be true or false, got: ${String(speculativeTurnStart)}`);
  }
  // Same local.yaml path (#2401). A string "false" would read as enabled.
  const bargeInOnSpeechStart: unknown = config.channels?.voice?.barge_in_on_speech_start;
  if (bargeInOnSpeechStart !== undefined && typeof bargeInOnSpeechStart !== 'boolean') {
    throw new Error(`channels.voice.barge_in_on_speech_start must be true or false, got: ${String(bargeInOnSpeechStart)}`);
  }
  const speechStartMinDbfs: unknown = config.channels?.voice?.barge_in_speech_start_min_dbfs;
  if (speechStartMinDbfs !== undefined
    && (typeof speechStartMinDbfs !== 'number' || !Number.isFinite(speechStartMinDbfs) || speechStartMinDbfs < -90 || speechStartMinDbfs > 0)) {
    throw new Error(`channels.voice.barge_in_speech_start_min_dbfs must be a number from -90 to 0, got: ${String(speechStartMinDbfs)}`);
  }

  // Validate the browser block. config/local.yaml is deep-merged above but not
  // schema-validated, so a bad override (e.g. sweepIntervalMs: 0 or -1) would otherwise
  // reach BrowserService and schedule near-continuous sweeps. Reject malformed values here.
  const browser = config.browser;
  if (browser !== undefined) {
    const { sessionTtlMs, sweepIntervalMs, profileDir, channel, proxy, locale, languages, settleCapMs, maxSessions } = browser;
    if (sessionTtlMs !== undefined && (!Number.isInteger(sessionTtlMs) || sessionTtlMs <= 0)) {
      throw new Error(`browser.sessionTtlMs must be a positive integer, got: ${sessionTtlMs}`);
    }
    if (sweepIntervalMs !== undefined && (!Number.isInteger(sweepIntervalMs) || sweepIntervalMs <= 0)) {
      throw new Error(`browser.sweepIntervalMs must be a positive integer, got: ${sweepIntervalMs}`);
    }
    if (maxSessions !== undefined && (!Number.isInteger(maxSessions) || maxSessions <= 0)) {
      throw new Error(`browser.maxSessions must be a positive integer, got: ${maxSessions}`);
    }
    // Bounded above so one settle can't use up the web-browser skill's 120s timeout.
    if (settleCapMs !== undefined && (!Number.isInteger(settleCapMs) || settleCapMs <= 0 || settleCapMs > 90_000)) {
      throw new Error(`browser.settleCapMs must be a positive integer of at most 90000, got: ${settleCapMs}`);
    }
    // Reaches BrowserService's sweep timer directly. sessionTtlMs needs no such ceiling:
    // it is only compared against elapsed time, never used as a timer delay.
    assertFitsNodeTimer('browser.sweepIntervalMs', sweepIntervalMs);
    for (const [key, value] of [['profileDir', profileDir], ['channel', channel], ['proxy', proxy], ['locale', locale]] as const) {
      if (value !== undefined && typeof value !== 'string') {
        throw new Error(`browser.${key} must be a string, got: ${typeof value}`);
      }
    }
    // Joined into Chrome's --accept-lang flag, so a comma inside one entry would split it.
    if (languages !== undefined && (
      !Array.isArray(languages)
      || !languages.every(l => typeof l === 'string' && /^[A-Za-z0-9-]+$/.test(l))
    )) {
      throw new Error('browser.languages must be a list of language tags (e.g. ["en-CA", "en-US", "en"])');
    }
    // Fail closed on a misconfigured proxy: browser.proxy exists so the web-browser skill
    // egresses through a residential exit instead of the datacenter IP. A non-empty but
    // unparseable value must abort boot loudly — NOT silently resolve to "no proxy" and let
    // the browser leak the real IP. parseProxyConfig throws on a bad non-empty value.
    if (typeof proxy === 'string' && proxy.trim().length > 0) {
      try {
        parseProxyConfig(proxy);
      } catch (err) {
        throw new Error(
          `browser.proxy is set but invalid — refusing to start (an unparseable proxy would ` +
          `egress directly and leak the real IP): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const checkpointDebounceMs = config.dispatch?.conversationCheckpointDebounceMs;
  if (checkpointDebounceMs !== undefined && (!Number.isInteger(checkpointDebounceMs) || checkpointDebounceMs <= 0)) {
    throw new Error(
      `dispatch.conversationCheckpointDebounceMs must be a positive integer, got: ${checkpointDebounceMs}`,
    );
  }

  const rateLimit = config.dispatch?.rate_limit;
  if (rateLimit !== undefined) {
    const { window_ms, max_per_sender, max_global } = rateLimit;
    if (window_ms !== undefined && (!Number.isInteger(window_ms) || window_ms <= 0)) {
      throw new Error(`dispatch.rate_limit.window_ms must be a positive integer, got: ${window_ms}`);
    }
    if (max_per_sender !== undefined && (!Number.isInteger(max_per_sender) || max_per_sender <= 0)) {
      throw new Error(`dispatch.rate_limit.max_per_sender must be a positive integer, got: ${max_per_sender}`);
    }
    if (max_global !== undefined && (!Number.isInteger(max_global) || max_global <= 0)) {
      throw new Error(`dispatch.rate_limit.max_global must be a positive integer, got: ${max_global}`);
    }
    // Cross-validate: global must be at least as large as per-sender, otherwise no single
    // sender can ever reach their per-sender quota — the global becomes the effective ceiling
    // for everyone, making per-sender meaningless. This is almost certainly a misconfiguration.
    // Uses effective values (same defaults as index.ts) so a partial config is also caught.
    const effectiveMaxPerSender = max_per_sender ?? 15;
    const effectiveMaxGlobal = max_global ?? 100;
    if (effectiveMaxGlobal < effectiveMaxPerSender) {
      throw new Error(
        `dispatch.rate_limit.max_global (${effectiveMaxGlobal}) must be >= max_per_sender (${effectiveMaxPerSender})`,
      );
    }
  }

  // Turn lanes (#2018). A mis-shaped block must fail at boot. laneWaitTimeoutMs reaches
  // setTimeout, so an overflowed value would fire the fail-open path immediately.
  const turnInjection = config.dispatch?.turnInjection;
  if (turnInjection !== undefined) {
    if (typeof turnInjection !== 'object' || turnInjection === null || Array.isArray(turnInjection)) {
      throw new Error(`dispatch.turnInjection must be a YAML mapping, got: ${typeof turnInjection}`);
    }
    if (turnInjection.enabled !== undefined && typeof turnInjection.enabled !== 'boolean') {
      throw new Error(`dispatch.turnInjection.enabled must be a boolean, got: ${typeof turnInjection.enabled}`);
    }
    for (const field of ['maxInjectionsPerTurn', 'extraRoundsPerInjection', 'laneWaitTimeoutMs'] as const) {
      const value = turnInjection[field];
      if (value === undefined) continue;
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`dispatch.turnInjection.${field} must be a positive integer, got: ${value}`);
      }
    }
    assertFitsNodeTimer('dispatch.turnInjection.laneWaitTimeoutMs', turnInjection.laneWaitTimeoutMs);
  }

  const workingMemory = config.workingMemory;
  if (workingMemory !== undefined) {
    if (workingMemory === null || typeof workingMemory !== 'object' || Array.isArray(workingMemory)) {
      throw new Error('workingMemory must be a YAML mapping');
    }

    if (workingMemory.ttlDays !== undefined) {
      const ttlDays = workingMemory.ttlDays;
      // Upper bound of 36500 (100 years) prevents JS date arithmetic overflow
      // (Date.now() + ttlDays * 86_400_000 must stay within the safe Date range).
      if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 36500) {
        throw new Error(`workingMemory.ttlDays must be a positive integer no greater than 36500, got: ${ttlDays}`);
      }
    }

    if (workingMemory.summarization !== undefined) {
      const { triggerTokens, keepTokens, maxActiveRows } = workingMemory.summarization;
      const positiveInt = (name: string, value: number | undefined, min: number): void => {
        if (value !== undefined && (!Number.isInteger(value) || value < min)) {
          throw new Error(`workingMemory.summarization.${name} must be an integer >= ${min}, got: ${value}`);
        }
      };
      positiveInt('triggerTokens', triggerTokens, 2);
      positiveInt('keepTokens', keepTokens, 1);
      positiveInt('maxActiveRows', maxActiveRows, 2);

      // Cross-validate using effective values (same defaults as
      // DEFAULT_SUMMARIZATION_LIMITS in src/memory/working-memory.ts) so a config
      // like { keepTokens: 50000 } alone is caught here rather than at runtime.
      const effectiveTrigger = triggerTokens ?? 40_000;
      const effectiveKeep = keepTokens ?? 20_000;
      if (effectiveKeep >= effectiveTrigger) {
        throw new Error(
          `workingMemory.summarization.keepTokens (${effectiveKeep}) must be less than triggerTokens (${effectiveTrigger})`,
        );
      }
    }
  }

  const documentWorkspace = config.documentWorkspace;
  if (documentWorkspace !== undefined) {
    if (documentWorkspace === null || typeof documentWorkspace !== 'object' || Array.isArray(documentWorkspace)) {
      throw new Error('documentWorkspace must be a YAML mapping');
    }

    if (documentWorkspace.scratchTtlDays !== undefined) {
      const scratchTtlDays = documentWorkspace.scratchTtlDays;
      if (!Number.isInteger(scratchTtlDays) || scratchTtlDays < 1 || scratchTtlDays > 36500) {
        throw new Error(
          `documentWorkspace.scratchTtlDays must be a positive integer no greater than 36500, got: ${scratchTtlDays}`,
        );
      }
    }

    if (documentWorkspace.consoleEditMaxBytes !== undefined) {
      const cap = documentWorkspace.consoleEditMaxBytes;
      if (!Number.isInteger(cap) || cap < 1024 || cap > MAX_CONSOLE_EDIT_BYTES) {
        throw new Error(
          `documentWorkspace.consoleEditMaxBytes must be an integer from 1024 to ${MAX_CONSOLE_EDIT_BYTES}, got: ${String(cap)}`,
        );
      }
    }

    if (documentWorkspace.pinnedContextWarnChars !== undefined) {
      const warnChars = documentWorkspace.pinnedContextWarnChars;
      if (!Number.isInteger(warnChars) || warnChars < 1) {
        throw new Error(
          `documentWorkspace.pinnedContextWarnChars must be a positive integer, got: ${String(warnChars)}`,
        );
      }
    }

    const kgPromotion = documentWorkspace.kgPromotion;
    if (kgPromotion !== undefined) {
      if (kgPromotion === null || typeof kgPromotion !== 'object' || Array.isArray(kgPromotion)) {
        throw new Error('documentWorkspace.kgPromotion must be a YAML mapping');
      }
      if (kgPromotion.enabled !== undefined && typeof kgPromotion.enabled !== 'boolean') {
        throw new Error(`documentWorkspace.kgPromotion.enabled must be a boolean, got: ${String(kgPromotion.enabled)}`);
      }
      if (kgPromotion.maxFacts !== undefined) {
        if (!Number.isInteger(kgPromotion.maxFacts) || kgPromotion.maxFacts < 0) {
          throw new Error(`documentWorkspace.kgPromotion.maxFacts must be a non-negative integer, got: ${String(kgPromotion.maxFacts)}`);
        }
      }
      if (kgPromotion.maxRelationships !== undefined) {
        if (!Number.isInteger(kgPromotion.maxRelationships) || kgPromotion.maxRelationships < 0) {
          throw new Error(
            `documentWorkspace.kgPromotion.maxRelationships must be a non-negative integer, got: ${String(kgPromotion.maxRelationships)}`,
          );
        }
      }
    }
  }

  const drift = config.intentDrift;
  if (drift !== undefined) {
    // Reject non-object roots (e.g. `intentDrift: false`, `intentDrift: "off"`, `intentDrift: []`).
    // Without this check, those values would pass the leaf validations below, then reach
    // index.ts where `yamlConfig.intentDrift?.enabled !== false` evaluates truthy-by-default,
    // silently enabling drift detection despite a clearly invalid config.
    if (typeof drift !== 'object' || drift === null || Array.isArray(drift)) {
      throw new Error('intentDrift must be a YAML mapping');
    }
    if (drift.enabled !== undefined && typeof drift.enabled !== 'boolean') {
      throw new Error(`intentDrift.enabled must be a boolean, got: ${String(drift.enabled)}`);
    }
    if (drift.checkEveryNBursts !== undefined) {
      if (!Number.isInteger(drift.checkEveryNBursts) || drift.checkEveryNBursts < 1) {
        throw new Error(
          `intentDrift.checkEveryNBursts must be a positive integer, got: ${drift.checkEveryNBursts}`,
        );
      }
    }
    const validConfidences = ['high', 'medium', 'low'];
    if (
      drift.minConfidenceToPause !== undefined &&
      !validConfidences.includes(drift.minConfidenceToPause)
    ) {
      throw new Error(
        `intentDrift.minConfidenceToPause must be one of: ${validConfidences.join(', ')}, got: "${drift.minConfidenceToPause}"`,
      );
    }
  }

  const dreaming = config.dreaming;
  if (dreaming !== undefined) {
    if (typeof dreaming !== 'object' || dreaming === null || Array.isArray(dreaming)) {
      throw new Error('dreaming must be a YAML mapping');
    }
    const decay = dreaming.decay;
    if (decay !== undefined) {
      if (typeof decay !== 'object' || decay === null || Array.isArray(decay)) {
        throw new Error('dreaming.decay must be a YAML mapping');
      }
      if (decay.intervalMs !== undefined && (!Number.isInteger(decay.intervalMs) || decay.intervalMs <= 0)) {
        throw new Error(`dreaming.decay.intervalMs must be a positive integer, got: ${decay.intervalMs}`);
      }
      // Reaches DreamEngine.start()'s decay interval directly.
      assertFitsNodeTimer('dreaming.decay.intervalMs', decay.intervalMs);
      if (decay.archiveThreshold !== undefined && (typeof decay.archiveThreshold !== 'number' || decay.archiveThreshold < 0 || decay.archiveThreshold > 1)) {
        throw new Error(`dreaming.decay.archiveThreshold must be a number between 0 and 1, got: ${decay.archiveThreshold}`);
      }
      const halfLifeDays = decay.halfLifeDays;
      if (halfLifeDays !== undefined) {
        if (typeof halfLifeDays !== 'object' || halfLifeDays === null || Array.isArray(halfLifeDays)) {
          throw new Error('dreaming.decay.halfLifeDays must be a YAML mapping');
        }
        for (const key of ['slow_decay', 'fast_decay'] as const) {
          const val = halfLifeDays[key];
          if (val !== undefined && (!Number.isInteger(val) || val <= 0)) {
            throw new Error(`dreaming.decay.halfLifeDays.${key} must be a positive integer, got: ${val}`);
          }
        }
        // permanent must be null (meaning it never decays) — any non-null value
        // would be silently ignored by the decay engine, which only loops over
        // slow_decay and fast_decay, making a non-null permanent a misconfiguration.
        if (halfLifeDays.permanent !== undefined && halfLifeDays.permanent !== null) {
          throw new Error(`dreaming.decay.halfLifeDays.permanent must be null (permanent nodes never decay), got: ${String(halfLifeDays.permanent)}`);
        }
      }
      if (decay.edgeCountPercentile !== undefined && (!Number.isFinite(decay.edgeCountPercentile) || decay.edgeCountPercentile < 0 || decay.edgeCountPercentile > 1)) {
        throw new Error(`dreaming.decay.edgeCountPercentile must be a number between 0 and 1, got: ${decay.edgeCountPercentile}`);
      }
      if (decay.edgeCountFloor !== undefined && (!Number.isInteger(decay.edgeCountFloor) || decay.edgeCountFloor < 0)) {
        throw new Error(`dreaming.decay.edgeCountFloor must be a non-negative integer, got: ${decay.edgeCountFloor}`);
      }
      if (decay.warnHoldBackDays !== undefined && (!Number.isInteger(decay.warnHoldBackDays) || decay.warnHoldBackDays < 0)) {
        throw new Error(`dreaming.decay.warnHoldBackDays must be a non-negative integer, got: ${decay.warnHoldBackDays}`);
      }
    }
    const autonomyScoring = dreaming.autonomy_scoring;
    if (autonomyScoring !== undefined) {
      if (typeof autonomyScoring !== 'object' || autonomyScoring === null || Array.isArray(autonomyScoring)) {
        throw new Error('dreaming.autonomy_scoring must be a YAML mapping');
      }
      // Reject the deprecated autonomy_scoring.model key so operators don't silently
      // use a config key that is no longer read. The replacement is model_tier.
      if ('model' in (autonomyScoring as object)) {
        throw new Error('dreaming.autonomy_scoring.model is deprecated — use dreaming.autonomy_scoring.model_tier instead');
      }
      if (autonomyScoring.intervalMs !== undefined && (!Number.isInteger(autonomyScoring.intervalMs) || autonomyScoring.intervalMs <= 0)) {
        throw new Error(`dreaming.autonomy_scoring.intervalMs must be a positive integer, got: ${autonomyScoring.intervalMs}`);
      }
      // Reaches DreamEngine.start()'s scoring interval directly.
      assertFitsNodeTimer('dreaming.autonomy_scoring.intervalMs', autonomyScoring.intervalMs);
      if (autonomyScoring.model_tier !== undefined && (typeof autonomyScoring.model_tier !== 'string' || autonomyScoring.model_tier.trim().length === 0)) {
        throw new Error(`dreaming.autonomy_scoring.model_tier must be a non-empty string, got: ${String(autonomyScoring.model_tier)}`);
      }
      if (autonomyScoring.batchSize !== undefined && (!Number.isInteger(autonomyScoring.batchSize) || autonomyScoring.batchSize <= 0)) {
        throw new Error(`dreaming.autonomy_scoring.batchSize must be a positive integer, got: ${autonomyScoring.batchSize}`);
      }
      if (autonomyScoring.minScoredActions !== undefined && (!Number.isInteger(autonomyScoring.minScoredActions) || autonomyScoring.minScoredActions <= 0)) {
        throw new Error(`dreaming.autonomy_scoring.minScoredActions must be a positive integer, got: ${autonomyScoring.minScoredActions}`);
      }
      if (autonomyScoring.halfLifeDays !== undefined && (typeof autonomyScoring.halfLifeDays !== 'number' || autonomyScoring.halfLifeDays <= 0)) {
        throw new Error(`dreaming.autonomy_scoring.halfLifeDays must be a positive number, got: ${autonomyScoring.halfLifeDays}`);
      }
      if (autonomyScoring.ceoCooldownDays !== undefined && (!Number.isInteger(autonomyScoring.ceoCooldownDays) || autonomyScoring.ceoCooldownDays < 0)) {
        throw new Error(`dreaming.autonomy_scoring.ceoCooldownDays must be a non-negative integer, got: ${autonomyScoring.ceoCooldownDays}`);
      }
      if (autonomyScoring.errorRateThreshold !== undefined && (typeof autonomyScoring.errorRateThreshold !== 'number' || autonomyScoring.errorRateThreshold < 0 || autonomyScoring.errorRateThreshold > 1)) {
        throw new Error(`dreaming.autonomy_scoring.errorRateThreshold must be a number between 0 and 1, got: ${autonomyScoring.errorRateThreshold}`);
      }
      if (autonomyScoring.errorRateWindowDays !== undefined && (!Number.isInteger(autonomyScoring.errorRateWindowDays) || autonomyScoring.errorRateWindowDays <= 0)) {
        throw new Error(`dreaming.autonomy_scoring.errorRateWindowDays must be a positive integer, got: ${autonomyScoring.errorRateWindowDays}`);
      }
      if (autonomyScoring.unparseableAfterDays !== undefined && (!Number.isInteger(autonomyScoring.unparseableAfterDays) || autonomyScoring.unparseableAfterDays < 0)) {
        throw new Error(`dreaming.autonomy_scoring.unparseableAfterDays must be a non-negative integer, got: ${autonomyScoring.unparseableAfterDays}`);
      }
    }
  }

  const audit = config.audit;
  if (audit !== undefined) {
    if (typeof audit !== 'object' || audit === null || Array.isArray(audit)) {
      throw new Error('audit must be a YAML mapping');
    }
    const llmCallArchive = audit.llmCallArchive;
    if (llmCallArchive !== undefined) {
      if (typeof llmCallArchive !== 'object' || llmCallArchive === null || Array.isArray(llmCallArchive)) {
        throw new Error('audit.llmCallArchive must be a YAML mapping');
      }
      if (llmCallArchive.enabled !== undefined && typeof llmCallArchive.enabled !== 'boolean') {
        throw new Error(`audit.llmCallArchive.enabled must be a boolean, got: ${String(llmCallArchive.enabled)}`);
      }
      if (
        llmCallArchive.hotRetentionDays !== undefined &&
        (!Number.isInteger(llmCallArchive.hotRetentionDays) || llmCallArchive.hotRetentionDays < 1)
      ) {
        throw new Error(
          `audit.llmCallArchive.hotRetentionDays must be a positive integer, got: ${llmCallArchive.hotRetentionDays}`,
        );
      }
      if (
        llmCallArchive.includeReasoning !== undefined &&
        typeof llmCallArchive.includeReasoning !== 'boolean'
      ) {
        throw new Error(
          `audit.llmCallArchive.includeReasoning must be a boolean, got: ${String(llmCallArchive.includeReasoning)}`,
        );
      }
    }
  }

  // Validate contextBridge if present
  if (config.contextBridge !== undefined) {
    // Validate the root before reading fields. `typeof [] === 'object'` and a
    // scalar root skips an `=== 'object'` guard entirely, so `contextBridge: []`
    // and `contextBridge: 5` both used to boot clean and silently fall back to
    // defaults — a TTL nobody set, which is the failure mode #1816 is about.
    if (
      config.contextBridge === null ||
      typeof config.contextBridge !== 'object' ||
      Array.isArray(config.contextBridge)
    ) {
      throw new Error(
        `contextBridge must be a YAML mapping, got: ${Array.isArray(config.contextBridge) ? 'list' : typeof config.contextBridge}`,
      );
    }
    const { defaultExpiryHours, explicitExpiryHours, channelDefaultExpiryHours } = config.contextBridge;
    if (defaultExpiryHours !== undefined && (!Number.isInteger(defaultExpiryHours) || defaultExpiryHours < 1)) {
      throw new Error(`contextBridge.defaultExpiryHours must be a positive integer, got: ${defaultExpiryHours}`);
    }
    if (explicitExpiryHours !== undefined && (!Number.isInteger(explicitExpiryHours) || explicitExpiryHours < 1)) {
      throw new Error(`contextBridge.explicitExpiryHours must be a positive integer, got: ${explicitExpiryHours}`);
    }
    if (channelDefaultExpiryHours !== undefined) {
      if (
        typeof channelDefaultExpiryHours !== 'object' ||
        channelDefaultExpiryHours === null ||
        Array.isArray(channelDefaultExpiryHours)
      ) {
        throw new Error('contextBridge.channelDefaultExpiryHours must be a YAML mapping of channel id to hours');
      }
      for (const [channelId, hours] of Object.entries(channelDefaultExpiryHours)) {
        if (!Number.isInteger(hours) || hours < 1) {
          throw new Error(
            `contextBridge.channelDefaultExpiryHours.${channelId} must be a positive integer, got: ${hours}`,
          );
        }
      }
    }
  }

  // Validate verification if present
  if (config.verification !== undefined) {
    // Same root guard as contextBridge: `verification: []` or `verification: 5` must
    // fail at boot, not fall back to defaults nobody chose.
    if (
      config.verification === null ||
      typeof config.verification !== 'object' ||
      Array.isArray(config.verification)
    ) {
      throw new Error(
        `verification must be a YAML mapping, got: ${Array.isArray(config.verification) ? 'list' : typeof config.verification}`,
      );
    }
    const { askChannelOrder, identityProviderDomains, ...numeric } = config.verification;
    if (identityProviderDomains !== undefined) {
      if (!Array.isArray(identityProviderDomains)) {
        throw new Error(
          `verification.identityProviderDomains must be a list of domains, got: ${typeof identityProviderDomains}`,
        );
      }
      for (const entry of identityProviderDomains as unknown[]) {
        // A bare registrable domain only (okta.com): not a URL, a subdomain, a public
        // suffix or an IP, so the entry means exactly the provider it names.
        if (typeof entry !== 'string' || registrableDomain(entry) !== entry.toLowerCase()) {
          throw new Error(
            `verification.identityProviderDomains entry ${JSON.stringify(entry)} must be a registrable domain such as okta.com`,
          );
        }
      }
    }
    if (askChannelOrder !== undefined) {
      if (!Array.isArray(askChannelOrder)) {
        throw new Error(`verification.askChannelOrder must be a list of channel names, got: ${typeof askChannelOrder}`);
      }
      if (askChannelOrder.length === 0) {
        throw new Error('verification.askChannelOrder must not be empty');
      }
      for (const channel of askChannelOrder) {
        if (!(VERIFICATION_ASK_CHANNELS as readonly unknown[]).includes(channel)) {
          throw new Error(
            `verification.askChannelOrder contains unknown channel ${JSON.stringify(channel)}; valid: ${VERIFICATION_ASK_CHANNELS.join(', ')}`,
          );
        }
      }
    }
    for (const key of VERIFICATION_NUMERIC_KEYS) {
      const value: unknown = numeric[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
        throw new Error(`verification.${key} must be a positive integer, got: ${String(value)}`);
      }
    }
  }

  // Validate channels.email if present. A zero cap would queue every inbound
  // message forever; a fraction is not a slot count (#2254).
  const emailChannel = config.channels?.email;
  if (emailChannel !== undefined) {
    if (typeof emailChannel !== 'object' || emailChannel === null || Array.isArray(emailChannel)) {
      throw new Error('channels.email must be a YAML mapping');
    }
    const maxConcurrentTurns = emailChannel.max_concurrent_turns;
    if (maxConcurrentTurns !== undefined && (!Number.isInteger(maxConcurrentTurns) || maxConcurrentTurns < 1)) {
      throw new Error(
        `channels.email.max_concurrent_turns must be a positive integer, got: ${String(maxConcurrentTurns)}`,
      );
    }
  }

  // Validate contact_creation_limits if present
  const contactLimits = config.contact_creation_limits;
  if (contactLimits !== undefined) {
    if (typeof contactLimits !== 'object' || contactLimits === null || Array.isArray(contactLimits)) {
      throw new Error('contact_creation_limits must be a YAML mapping');
    }
    const maxPerMessage = contactLimits.max_per_message;
    if (maxPerMessage !== undefined && (!Number.isInteger(maxPerMessage) || maxPerMessage <= 0)) {
      throw new Error(`contact_creation_limits.max_per_message must be a positive integer, got: ${maxPerMessage}`);
    }
    const maxPerHour = contactLimits.max_per_hour;
    if (maxPerHour !== undefined && (!Number.isInteger(maxPerHour) || maxPerHour <= 0)) {
      throw new Error(`contact_creation_limits.max_per_hour must be a positive integer, got: ${maxPerHour}`);
    }
  }

  // Validate debrief config if present
  const debrief = config.debrief;
  if (debrief !== undefined) {
    if (typeof debrief !== 'object' || debrief === null || Array.isArray(debrief)) {
      throw new Error('debrief must be a YAML mapping');
    }
    if (debrief.channel !== undefined && !(REACH_CHANNELS as readonly unknown[]).includes(debrief.channel)) {
      throw new Error(`debrief.channel must be one of ${REACH_CHANNELS.join(', ')}, got: "${String(debrief.channel)}"`);
    }
    if (debrief.reminderDelayMinutes !== undefined && (!Number.isInteger(debrief.reminderDelayMinutes) || debrief.reminderDelayMinutes < 1)) {
      throw new Error(`debrief.reminderDelayMinutes must be a positive integer, got: ${debrief.reminderDelayMinutes}`);
    }
    if (debrief.contextBridgeTtlHours !== undefined && (!Number.isInteger(debrief.contextBridgeTtlHours) || debrief.contextBridgeTtlHours < 1)) {
      throw new Error(`debrief.contextBridgeTtlHours must be a positive integer, got: ${debrief.contextBridgeTtlHours}`);
    }
  }

  // Validate delegate if present.
  // Guard: if set to a scalar (e.g. `delegate: 90000`) optional chaining would silently
  // return undefined and the override would be dropped — fail loudly instead.
  if (config.delegate !== undefined && (typeof config.delegate !== 'object' || Array.isArray(config.delegate) || config.delegate === null)) {
    throw new Error(`delegate must be a YAML mapping, got: ${typeof config.delegate}`);
  }
  const delegateTimeoutMs = config.delegate?.defaultTimeoutMs;
  if (delegateTimeoutMs !== undefined) {
    // A zero or negative value would let every delegation time out immediately.
    if (!Number.isInteger(delegateTimeoutMs) || delegateTimeoutMs <= 0) {
      throw new Error(`delegate.defaultTimeoutMs must be a positive integer (milliseconds), got: ${delegateTimeoutMs}`);
    }
    assertFitsNodeTimer('delegate.defaultTimeoutMs', delegateTimeoutMs);
  }

  // Validate delegate.lateDelivery if present (#1799). Same scalar-config guard as above: a
  // mis-shaped block must fail loudly rather than silently dropping the override.
  const lateDelivery = config.delegate?.lateDelivery;
  if (lateDelivery !== undefined) {
    if (typeof lateDelivery !== 'object' || Array.isArray(lateDelivery) || lateDelivery === null) {
      throw new Error(`delegate.lateDelivery must be a YAML mapping, got: ${typeof lateDelivery}`);
    }
    if (lateDelivery.enabled !== undefined && typeof lateDelivery.enabled !== 'boolean') {
      throw new Error(`delegate.lateDelivery.enabled must be a boolean, got: ${typeof lateDelivery.enabled}`);
    }
    for (const field of ['ttlMinutes', 'sweepIntervalMinutes', 'maxResultChars'] as const) {
      const value = lateDelivery[field];
      if (value === undefined) continue;
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`delegate.lateDelivery.${field} must be a positive integer, got: ${value}`);
      }
    }
    // sweepIntervalMinutes reaches setInterval as minutes × 60000; an overflowed delay would
    // hammer pending_delegations. ttlMinutes and maxResultChars need no ceiling: they feed
    // date arithmetic and slice(), never a timer.
    assertFitsNodeTimer(
      'delegate.lateDelivery.sweepIntervalMinutes',
      lateDelivery.sweepIntervalMinutes,
      60_000,
      'minutes',
    );
  }

  // Validate autonomy.approval_expiry if present (#2013). Same scalar-config guard as
  // lateDelivery above: a mis-shaped block must fail loudly, not silently fall back to hourly.
  const approvalExpiry = config.autonomy?.approval_expiry;
  if (approvalExpiry !== undefined) {
    if (typeof approvalExpiry !== 'object' || Array.isArray(approvalExpiry) || approvalExpiry === null) {
      throw new Error(`autonomy.approval_expiry must be a YAML mapping, got: ${typeof approvalExpiry}`);
    }
    const interval = approvalExpiry.sweep_interval_minutes;
    if (interval !== undefined && (!Number.isInteger(interval) || interval <= 0)) {
      throw new Error(
        `autonomy.approval_expiry.sweep_interval_minutes must be a positive integer, got: ${String(interval)}`,
      );
    }
    // Reaches setInterval as minutes × 60000; an overflowed delay would fire in a tight loop.
    assertFitsNodeTimer('autonomy.approval_expiry.sweep_interval_minutes', interval, 60_000, 'minutes');
  }

  // autonomy.relay_budget (#1320): a bad value must fail at boot, not silently drop the cap.
  const relayBudget = config.autonomy?.relay_budget;
  if (relayBudget !== undefined) {
    if (typeof relayBudget !== 'object' || Array.isArray(relayBudget) || relayBudget === null) {
      throw new Error(`autonomy.relay_budget must be a YAML mapping, got: ${typeof relayBudget}`);
    }
    const perHour = relayBudget.per_hour;
    if (perHour !== undefined && (!Number.isInteger(perHour) || perHour < 0)) {
      throw new Error(`autonomy.relay_budget.per_hour must be a non-negative integer, got: ${String(perHour)}`);
    }
  }
  // Band gating reviews every send with the escalation judge. With the judge off, every
  // review is a failure: every autonomous send holds, and at 80+ up to 5 principal-directed
  // sends an hour go out unreviewed (spec 14, outage table).
  // That is never what an operator means, so refuse it at boot. (`autonomy.gating`, retired
  // in #2194, is accepted and ignored: band is the only policy.)
  const judgeEnabled: unknown = config.escalation?.judge?.enabled;
  if (judgeEnabled !== undefined && typeof judgeEnabled !== 'boolean') {
    throw new Error(`escalation.judge.enabled must be a boolean, got: ${typeof judgeEnabled}`);
  }
  if (judgeEnabled === false) {
    throw new Error('escalation.judge.enabled: false is not supported — band gating reviews every send with the escalation judge; set escalation.judge.enabled: true');
  }

  // Validate autonomy.report_fallback if present (#2159). Same guard: a mis-shaped block
  // must fail loudly rather than fall back to the defaults.
  const reportFallback = config.autonomy?.report_fallback;
  if (reportFallback !== undefined) {
    if (typeof reportFallback !== 'object' || Array.isArray(reportFallback) || reportFallback === null) {
      throw new Error(`autonomy.report_fallback must be a YAML mapping, got: ${typeof reportFallback}`);
    }
    for (const key of ['max_age_days', 'check_interval_hours'] as const) {
      const value = reportFallback[key];
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new Error(`autonomy.report_fallback.${key} must be a positive integer, got: ${String(value)}`);
      }
    }
    // Reaches setInterval as hours × 3,600,000; an overflowed delay would fire in a tight loop.
    assertFitsNodeTimer('autonomy.report_fallback.check_interval_hours', reportFallback.check_interval_hours, 3_600_000, 'hours');
  }

  // Validate watchdog if present. It kills the process, so a bad value must fail at boot.
  const watchdog: unknown = config.watchdog;
  if (watchdog !== undefined) {
    if (typeof watchdog !== 'object' || watchdog === null || Array.isArray(watchdog)) {
      throw new Error(`watchdog must be a YAML mapping, got: ${String(watchdog)}`);
    }
    const { enabled, hangThresholdMs } = watchdog as Record<string, unknown>;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error(`watchdog.enabled must be true or false, got: ${String(enabled)}`);
    }
    if (hangThresholdMs !== undefined && (!Number.isInteger(hangThresholdMs) || (hangThresholdMs as number) < 10_000)) {
      // Lower would kill a process that is only busy.
      throw new Error(`watchdog.hangThresholdMs must be an integer of at least 10000, got: ${String(hangThresholdMs)}`);
    }
  }

  // Validate scheduler if present.
  // Guard: same scalar-config pitfall as delegate above.
  if (config.scheduler !== undefined && (typeof config.scheduler !== 'object' || Array.isArray(config.scheduler) || config.scheduler === null)) {
    throw new Error(`scheduler must be a YAML mapping, got: ${typeof config.scheduler}`);
  }
  const schedulerDefaultDuration = config.scheduler?.defaultExpectedDurationSeconds;
  if (schedulerDefaultDuration !== undefined && (!Number.isInteger(schedulerDefaultDuration) || schedulerDefaultDuration <= 0)) {
    // A zero or negative duration would make the watchdog immediately flag all jobs as stuck.
    throw new Error(
      `scheduler.defaultExpectedDurationSeconds must be a positive integer (seconds), got: ${schedulerDefaultDuration}`,
    );
  }
  const schedulerMaxInFlight = config.scheduler?.maxInFlight;
  if (schedulerMaxInFlight !== undefined && (!Number.isInteger(schedulerMaxInFlight) || schedulerMaxInFlight < 1)) {
    // Zero would claim nothing on every poll; a fraction is not a slot count.
    throw new Error(
      `scheduler.maxInFlight must be a positive integer, got: ${String(schedulerMaxInFlight)}`,
    );
  }

  // Validate tasks config if present.
  // Guard against non-object roots (e.g. `tasks: 60`) for the same reason as scheduler above.
  if (config.tasks !== undefined && (typeof config.tasks !== 'object' || Array.isArray(config.tasks) || config.tasks === null)) {
    throw new Error(`tasks must be a YAML mapping, got: ${typeof config.tasks}`);
  }
  if (config.tasks !== undefined) {
    const t = config.tasks;
    // A zero or negative interval would cause setInterval(fn, <=0) to fire in a tight loop.
    if (t.heartbeatIntervalMinutes !== undefined && (
      !Number.isInteger(t.heartbeatIntervalMinutes) || t.heartbeatIntervalMinutes < 1
    )) {
      throw new Error(`tasks.heartbeatIntervalMinutes must be a positive integer, got: ${String(t.heartbeatIntervalMinutes)}`);
    }
    // BacklogHeartbeat.start() multiplies this by 60_000 and hands it to setInterval. A
    // truncated delay here is the worst of the four: every tick enqueues task wakes, so an
    // overflowed interval is a wake-enqueue loop, not just a wasted query. The other tasks.*
    // durations (idleThresholdHours, staleWaitThresholdHours, resumableContinuationSeconds)
    // feed date arithmetic and SQL intervals, so they take no ceiling.
    assertFitsNodeTimer('tasks.heartbeatIntervalMinutes', t.heartbeatIntervalMinutes, 60_000, 'minutes');
    if (t.heartbeatMaxWakesPerTick !== undefined && (
      !Number.isInteger(t.heartbeatMaxWakesPerTick) || t.heartbeatMaxWakesPerTick < 1
    )) {
      throw new Error(`tasks.heartbeatMaxWakesPerTick must be a positive integer, got: ${String(t.heartbeatMaxWakesPerTick)}`);
    }
    if (t.idleThresholdHours !== undefined && (
      !Number.isFinite(t.idleThresholdHours) || t.idleThresholdHours < 0
    )) {
      throw new Error(`tasks.idleThresholdHours must be a non-negative finite number, got: ${String(t.idleThresholdHours)}`);
    }
    if (t.staleWaitThresholdHours !== undefined && (
      !Number.isFinite(t.staleWaitThresholdHours) || t.staleWaitThresholdHours < 0
    )) {
      throw new Error(`tasks.staleWaitThresholdHours must be a non-negative finite number, got: ${String(t.staleWaitThresholdHours)}`);
    }
    if (t.resumableContinuationSeconds !== undefined && (
      !Number.isInteger(t.resumableContinuationSeconds) || t.resumableContinuationSeconds < 1
    )) {
      throw new Error(`tasks.resumableContinuationSeconds must be a positive integer, got: ${String(t.resumableContinuationSeconds)}`);
    }
    if (t.resumableCeilings !== undefined) {
      const c = t.resumableCeilings;
      if (typeof c !== 'object' || c === null || Array.isArray(c)) {
        throw new Error(`tasks.resumableCeilings must be an object, got: ${String(c)}`);
      }
      if (c.maxStalls !== undefined && (!Number.isInteger(c.maxStalls) || c.maxStalls < 1)) {
        throw new Error(`tasks.resumableCeilings.maxStalls must be a positive integer, got: ${String(c.maxStalls)}`);
      }
      if (c.maxIterations !== undefined && (!Number.isInteger(c.maxIterations) || c.maxIterations < 1)) {
        throw new Error(`tasks.resumableCeilings.maxIterations must be a positive integer, got: ${String(c.maxIterations)}`);
      }
      if (c.maxWallclockHours !== undefined && (!Number.isFinite(c.maxWallclockHours) || c.maxWallclockHours <= 0)) {
        throw new Error(`tasks.resumableCeilings.maxWallclockHours must be a positive number, got: ${String(c.maxWallclockHours)}`);
      }
      if (c.maxCostUsd !== undefined && (!Number.isFinite(c.maxCostUsd) || c.maxCostUsd <= 0)) {
        throw new Error(`tasks.resumableCeilings.maxCostUsd must be a positive number, got: ${String(c.maxCostUsd)}`);
      }
      if (c.maxPlanDepth !== undefined && (!Number.isInteger(c.maxPlanDepth) || c.maxPlanDepth < 1)) {
        throw new Error(`tasks.resumableCeilings.maxPlanDepth must be a positive integer, got: ${String(c.maxPlanDepth)}`);
      }
      if (c.maxReplansPerSubtree !== undefined && (!Number.isInteger(c.maxReplansPerSubtree) || c.maxReplansPerSubtree < 1)) {
        throw new Error(`tasks.resumableCeilings.maxReplansPerSubtree must be a positive integer, got: ${String(c.maxReplansPerSubtree)}`);
      }
      if (c.blockedStepHours !== undefined && (!Number.isFinite(c.blockedStepHours) || c.blockedStepHours <= 0)) {
        throw new Error(`tasks.resumableCeilings.blockedStepHours must be a positive number, got: ${String(c.blockedStepHours)}`);
      }
      if (c.throughputDivergenceRatio !== undefined && (
        !Number.isFinite(c.throughputDivergenceRatio) || c.throughputDivergenceRatio <= 0 || c.throughputDivergenceRatio > 1
      )) {
        throw new Error(`tasks.resumableCeilings.throughputDivergenceRatio must be in (0, 1], got: ${String(c.throughputDivergenceRatio)}`);
      }
    }
  }

  // Validate + normalize sensitivity_rules if present. This governs KG bulk-export
  // gating, so a malformed override must fail startup loudly rather than being
  // silently ignored (#1369) — same fail-fast contract as every other block above.
  if (config.sensitivity_rules !== undefined) {
    config.sensitivity_rules = parseSensitivityRules(
      config.sensitivity_rules,
      'sensitivity_rules (config/default.yaml merged with config/local.yaml)',
    );
  }

  // A malformed profile must fail startup: wrong thresholds merge distinct people and facts.
  if (config.embedding?.profiles !== undefined) {
    config.embedding.profiles = parseEmbeddingProfiles(
      config.embedding.profiles,
      'embedding.profiles (config/default.yaml merged with config/local.yaml)',
    );
  }

  return config;
}

// ---------------------------------------------------------------------------
// Multi-account resolution
// ---------------------------------------------------------------------------

/**
 * Resolve an "env:VAR_NAME" reference to its actual env-var value, or pass
 * through a literal string unchanged.
 *
 * Throws at startup if a referenced env var is not set — a missing credential
 * should fail loudly rather than produce a silent no-op.
 */
export function resolveEnvValue(value: string, context: string): string {
  if (value.startsWith('env:')) {
    const varName = value.slice(4);
    const resolved = process.env[varName];
    if (!resolved) {
      throw new Error(`${context}: env var "${varName}" is not set`);
    }
    return resolved;
  }
  return value;
}

export function loadConfig(): Config {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const httpPort = parseInt(process.env.HTTP_PORT ?? '3000', 10);
  if (isNaN(httpPort) || httpPort < 1 || httpPort > 65535) {
    throw new Error(`HTTP_PORT must be a valid port number (1-65535), got: ${process.env.HTTP_PORT}`);
  }

  const nylasPollingIntervalMs = parseInt(process.env.NYLAS_POLL_INTERVAL_MS ?? '30000', 10);
  if (isNaN(nylasPollingIntervalMs) || nylasPollingIntervalMs < 1000) {
    throw new Error(`NYLAS_POLL_INTERVAL_MS must be a number >= 1000, got: ${process.env.NYLAS_POLL_INTERVAL_MS}`);
  }

  // AWS_BEDROCK_TIMEOUT is expressed in seconds (matching how it reads in .env,
  // e.g. "120"), converted to ms for the request abort timer.
  const awsBedrockTimeoutSeconds = parseInt(process.env.AWS_BEDROCK_TIMEOUT ?? '120', 10);
  if (isNaN(awsBedrockTimeoutSeconds) || awsBedrockTimeoutSeconds < 1) {
    throw new Error(`AWS_BEDROCK_TIMEOUT must be a positive number of seconds, got: ${process.env.AWS_BEDROCK_TIMEOUT}`);
  }
  // The value reaches setTimeout() in BedrockProvider; past Node's 32-bit limit the timer
  // fires after ~1 ms and every Bedrock call aborts immediately.
  assertFitsNodeTimer('AWS_BEDROCK_TIMEOUT', awsBedrockTimeoutSeconds, 1000, 'seconds');

  // Parsed once into a local (rather than twice inline below) so the
  // > 0 validity check and the value used on the valid branch can't drift.
  const parsedSignalVoiceMaxCallSeconds = Number.parseInt(process.env.SIGNAL_VOICE_MAX_CALL_SECONDS ?? '', 10);
  const parsedSignalVoicePrincipalMaxCallSeconds = Number.parseInt(process.env.SIGNAL_VOICE_PRINCIPAL_MAX_CALL_SECONDS ?? '', 10);
  // Past Node's 32-bit timer limit the cap would fire after ~1 ms and hang up every principal call.
  if (parsedSignalVoicePrincipalMaxCallSeconds > 0) {
    assertFitsNodeTimer('SIGNAL_VOICE_PRINCIPAL_MAX_CALL_SECONDS', parsedSignalVoicePrincipalMaxCallSeconds, 1000, 'seconds');
  }

  // Validate IANA timezone before any consumer sees it — bad config should fail at
  // startup, not silently produce wrong timestamps at runtime.
  const timezone = process.env.TIMEZONE ?? 'America/Toronto';
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    throw new Error(`Invalid TIMEZONE configuration: "${timezone}" is not a recognized IANA timezone`);
  }

  const browserCdpUrl = process.env.BROWSER_CDP_URL?.trim() || undefined;
  if (browserCdpUrl !== undefined) {
    let protocol: string;
    try {
      protocol = new URL(browserCdpUrl).protocol;
    } catch {
      // The value is not echoed: a hosted browser's URL can carry a token.
      throw new Error('BROWSER_CDP_URL must be a URL such as http://browser:9222');
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) {
      throw new Error(`BROWSER_CDP_URL must be an http(s) or ws(s) URL, got scheme ${protocol}`);
    }
  }

  return {
    databaseUrl,
    // Bootstrap/config secrets are resolved from the vault by applyVaultSecrets()
    // after the vault is constructed (#911). loadConfig() no longer reads them from
    // env — vault-only, no fallback. They are undefined here and overwritten at boot.
    anthropicApiKey: undefined,
    openaiApiKey: undefined,
    openrouterApiKey: undefined,
    awsAccessKeyId: undefined,
    awsSecretAccessKey: undefined,
    awsRegion: process.env.AWS_REGION?.trim() || undefined,
    awsBedrockTimeoutMs: awsBedrockTimeoutSeconds * 1000,
    embeddingBaseUrl: process.env.EMBEDDING_BASE_URL || undefined,
    embeddingModel: process.env.EMBEDDING_MODEL || undefined,
    embeddingApiKey: undefined,
    embeddingModelDir: path.resolve(process.cwd(), process.env.EMBEDDING_MODEL_DIR?.trim() || DEFAULT_EMBEDDING_MODEL_DIR),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    httpPort,
    apiToken: undefined,
    webAppBootstrapSecret: undefined,
    appOrigin: process.env.APP_ORIGIN || undefined,
    timezone,
    browserCdpUrl,
    nylasApiKey: undefined,
    nylasRegion: 'us',
    nylasPollingIntervalMs,
    ceoSignalNumber: process.env.CEO_SIGNAL_NUMBER?.trim() || undefined,
    // .trim() prevents a whitespace-only value (e.g. "  ") from activating the
    // Signal adapter with a bogus socket path or phone number.
    signalSocketPath: process.env.SIGNAL_SOCKET_PATH?.trim() || undefined,
    signalPhoneNumber: undefined,
    signalVoiceCallsEnabled: process.env.SIGNAL_VOICE_CALLS_ENABLED?.trim().toLowerCase() === 'true',
    signalPulseSocketPath: process.env.SIGNAL_PULSE_SOCKET_PATH?.trim() || undefined,
    signalVoiceMaxCallSeconds: parsedSignalVoiceMaxCallSeconds > 0 ? parsedSignalVoiceMaxCallSeconds : 1800,
    // 0 is allowed here (no cap); unset or invalid falls back to two hours.
    signalVoicePrincipalMaxCallSeconds: parsedSignalVoicePrincipalMaxCallSeconds >= 0
      ? parsedSignalVoicePrincipalMaxCallSeconds
      : 7200,
    slackBotToken: process.env.SLACK_BOT_TOKEN?.trim() || undefined,
    slackAppToken: process.env.SLACK_APP_TOKEN?.trim() || undefined,
    // SMS (Telnyx) is vault-only — resolved from channel.sms.* in
    // applyChannelVaultSecrets, never from TELNYX_* env vars.
    smsApiKey: undefined,
    smsFromNumber: undefined,
    smsWebhookPublicKey: undefined,
    voiceLivekitUrl: undefined,
    voiceLivekitApiKey: undefined,
    voiceLivekitApiSecret: undefined,
    // Overwritten from channels.voice.livekit_management_url after loadYamlConfig.
    voiceLivekitManagementUrl: DEFAULT_VOICE_LIVEKIT_MANAGEMENT_URL,
    voiceDeepgramApiKey: undefined,
    voiceCartesiaApiKey: undefined,
    voiceCartesiaVoiceId: undefined,
    voiceTtsVoice: undefined,
    voiceSttProvider: undefined,
    voiceTtsProvider: undefined,
    speechServiceUrl: process.env.SPEECH_SERVICE_URL?.trim() || undefined,
    voiceModel: undefined,
  };
}
