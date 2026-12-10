// types.ts — structured error types for agent error recovery.
//
// AgentError is cross-cutting: used by providers, runtime, bus, and skills.
// ErrorType is a discriminated union — never match error strings.

export type ErrorType =
  | 'AUTH_FAILURE'           // 401/403 — never retry, counts double against budget
  | 'RATE_LIMIT'             // 429 — retryable with backoff
  | 'TIMEOUT'                // request timeout, ETIMEDOUT
  | 'NOT_FOUND'              // 404, ENOENT
  | 'VALIDATION_ERROR'       // malformed input, schema violation
  | 'PROVIDER_ERROR'         // 5xx, upstream LLM failure
  | 'DATABASE_UNAVAILABLE'   // Postgres / pool unreachable — retryable, tracked separately (#1381)
  | 'SKILL_ERROR'            // skill returned { success: false }
  | 'BUDGET_EXCEEDED'        // turn or error budget exhausted
  | 'IDENTITY_MISMATCH'      // calendar (or similar) resolved to the wrong subject — fail closed, never retry (#1854)
  // A policy guard held or refused the action as designed (a band hold, a principal-send
  // refusal, a blocked recipient). Not a fault: the console counts it as "held for you",
  // never as a hiccup (#2587). Not retryable — the same call meets the same rule.
  | 'POLICY_HOLD'
  // The runtime paused the call for the agent's own loop (a recipient-context hold, a
  // cross-turn backstop hold); the model re-issues it. Not an outcome: the activity feed and
  // the Hiccups tile skip it, and it never counts against the error budget (#2937).
  | 'CROSS_TURN_HOLD'
  | 'UNKNOWN';               // fallback — something unexpected

export interface AgentError {
  type: ErrorType;
  source: string;           // e.g. 'anthropic', 'skill:email-send', 'runtime'
  message: string;          // human-readable, sanitized (max 400 chars, no injection vectors)
  retryable: boolean;       // deterministic from ErrorType via isRetryable()
  context: Record<string, unknown>;  // structured metadata (status code, tool name, etc.)
  timestamp: Date;
}

export interface ErrorBudget {
  maxTurns: number;              // max LLM round-trips per task (default: 20)
  maxConsecutiveErrors: number;  // max consecutive errors before abort (default: 5)
  turnsUsed: number;
  consecutiveErrors: number;
  /**
   * Transient DB outage failures observed this task. Tracked for observability
   * but do NOT increment consecutiveErrors — temporary infra blips must not
   * burn the agent's error budget (spec 05 / #1381).
   */
  dbFailures: number;
}

// Retryable is deterministic from ErrorType — no per-instance overrides.
// AUTH_FAILURE, BUDGET_EXCEEDED, and IDENTITY_MISMATCH are never retryable.
// RATE_LIMIT, TIMEOUT, PROVIDER_ERROR, and DATABASE_UNAVAILABLE are retryable
// (transient failures).
const RETRYABLE_TYPES: ReadonlySet<ErrorType> = new Set([
  'RATE_LIMIT',
  'TIMEOUT',
  'PROVIDER_ERROR',
  'DATABASE_UNAVAILABLE',
]);

export function isRetryable(type: ErrorType): boolean {
  return RETRYABLE_TYPES.has(type);
}

export const DEFAULT_ERROR_BUDGET = {
  maxTurns: 20,
  maxConsecutiveErrors: 5,
} as const;
