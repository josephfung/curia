// types.ts — shared types for the health observability module.

import type { KnowledgeGraphReason } from '../memory/kg-health.js';
import type { EventLoopLagReading } from '../monitoring/event-loop-lag.js';
import type { MemoryUsage } from '../monitoring/memory-usage.js';

export type CheckResult = 'ok' | 'fail' | 'skipped';

export type HealthStatus = 'ok' | 'degraded' | 'down';

export interface HealthResponse {
  status: HealthStatus;
  uptime_s: number;
  /**
   * When this process started (ISO). A sign-in done page waits for it to change after the
   * restart the sign-in scheduled (#2697). Says nothing uptime_s doesn't already.
   */
  started_at?: string;
  checks: {
    db: CheckResult;
    bus: CheckResult;
    signal: CheckResult;
    email: CheckResult;
    browser: CheckResult;
    /** Per enabled MCP server (hyphens → underscores). Empty when none enabled. */
    mcp: Record<string, CheckResult>;
    /** Calendar through the router (every live principal mailbox's calendars; one failing
     *  mailbox fails it); skipped without a router or while no principal mailbox is connected. */
    nylas_calendar: CheckResult;
    /** Slack Socket Mode; skipped when Slack adapter not constructed (#1567). */
    slack: CheckResult;
    /** SMS/Telnyx webhook readiness; skipped when SMS adapter not constructed (#1567). */
    sms: CheckResult;
    /** Voice/LiveKit management reachability; skipped when voice adapter absent (#1567). */
    voice: CheckResult;
    /**
     * Signal voice-CALL audio path: the shared PulseAudio socket (#1760). Skipped
     * when the Signal call bridge was not constructed.
     *
     * Deliberately a sibling of `voice` rather than nesting it as
     * `voice: { livekit, signal }`. The nested shape reads better, but `checks` is a
     * public API surface consumed by the console and by external monitoring, and
     * changing `voice` from CheckResult to an object breaks every existing consumer.
     * Additive keys cost nothing: the console derives its chips by iterating
     * `Object.entries(checks)`, so this renders with no console change.
     */
    signal_voice: CheckResult;
    scheduler: CheckResult;
    /** Inbox triage heartbeat (#2475, R67): ticks, unread probes, stuck mailboxes, a suspended
     *  drain. Skipped when the heartbeat is not running (no ceo-inbox, setup mode). */
    principal_mailbox_triage: CheckResult;
    /**
     * Whether entity memory (the knowledge graph) is running. Skipped in setup-mode
     * boots, where it is not evaluated. `fail` means it is off; `details.knowledge_graph`
     * says why.
     *
     * Additive to a public surface (`checks` and the top level are read by the console
     * and by external monitoring): a new check key and an optional `details` object,
     * nothing renamed or retyped. `fail` only ever degrades the status, never `down`.
     */
    knowledge_graph: CheckResult;
    /**
     * Local speech service (FastConformer, Parakeet, Pocket). Skipped when no
     * side is `local`. `fail` while the models are downloading or the service
     * is unreachable; `details.speech` carries the progress. Never `down`.
     */
    speech: CheckResult;
    /**
     * Whether the database's text indexes match the system's sort rules (#3054). `fail` means
     * the boot repair did not finish; the boot log names the index. Never `down`.
     */
    db_collation: CheckResult;
  };
  /**
   * Machine-readable reasons behind a check, keyed by check name. Optional and absent
   * when there is nothing to say. Kept out of `checks` so consumers that iterate
   * `Object.entries(checks)` as pass/fail pills never see it. A reason can accompany an
   * `ok` check (a drift finding such as `weights_shifted`).
   */
  details?: {
    knowledge_graph?: KnowledgeGraphReason;
    speech?: SpeechHealthDetail;
  };
  /**
   * Figures only (#2270): they never change `status`, and cover Curia's own container, not the
   * browser's. Absent when the health check itself failed.
   */
  resources?: {
    memory: MemoryUsage;
    /** How late the main thread ran its timers, over the last minute or two. */
    event_loop_lag: EventLoopLagReading;
  };
}

/** Progress the speech service reports while its models download, and once ready. */
export interface SpeechHealthDetail {
  ready: boolean;
  phase?: string;
  /** 0 to 1 across the download. Absent once the service is only reporting readiness. */
  progress?: number;
  file?: string;
  message?: string;
}

export interface CanaryResult {
  name: string;
  status: 'ok' | 'fail' | 'skipped';
  detail?: string;
}

// Keys the LlmOutcomeTracker records against.
// LLM tiers match the model_routing tier names.
// 'embeddings' and 'image_gen' track OpenAI-backed capability calls.
export type TrackerKey = 'fast' | 'standard' | 'powerful' | 'embeddings' | 'image_gen';

export interface TierOutcome {
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  /** Which kind of call was recorded most recently. Authoritative for health derivation —
   *  comparing lastErrorAt > lastSuccessAt is unreliable when both land in the same
   *  millisecond (Date has 1ms granularity), which would silently mask a same-ms error. */
  lastOutcome: 'success' | 'error' | null;
}
