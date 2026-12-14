// resume-token.ts — shared encode/decode for delegate resume tokens.
//
// A resume token carries the context needed to resume a paused/blocked specialist task: the
// agent, its original brief, and a progress (or intent) note. Base64-encoded so it survives
// JSON round-trips through context_bridge metadata and the secret_capture_tokens row. Versioned
// for forward-compatible format changes. Holds NO secret material — names and NL only.

import { isUuid } from '../util/uuid.js';

/** Version marker — allows forward-compatible format changes. */
export const RESUME_TOKEN_VERSION = 1;

/** Caps on variable-length fields so the base64 token fits the 16 KB context_bridge metadata
 *  budget (8 KB raw JSON → ~10.7 KB base64). */
export const MAX_RESUME_TASK_LENGTH = 2000;
export const MAX_RESUME_CONTEXT_LENGTH = 4000;

export interface ResumeTokenPayload {
  v: number;
  agent: string;
  original_task: string;
  context: string;
  /** The task the delegation serves (#2969), so a resumed delegation still links its drafts. */
  serves_task_id?: string;
}

function truncateToMax(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + '…' : value;
}

/**
 * The exact form `encodeResumeToken` will store for an original task.
 *
 * Exported because a caller that has to PREDICT a token's contents — the already-delivered guard
 * key in #1799 — would otherwise re-implement this truncation and drift from it the moment either
 * side changed. A brief over MAX_RESUME_TASK_LENGTH reaches the token truncated with an ellipsis,
 * so a key built from the untruncated brief would never match the token's.
 */
export function resumeTokenOriginalTaskForm(originalTask: string): string {
  return truncateToMax(originalTask, MAX_RESUME_TASK_LENGTH);
}

/** Build a base64 resume token, truncating over-budget fields with an ellipsis. */
export function encodeResumeToken(args: { agent: string; originalTask: string; context: string; servesTaskId?: string }): string {
  const payload: ResumeTokenPayload = {
    v: RESUME_TOKEN_VERSION,
    agent: args.agent,
    original_task: resumeTokenOriginalTaskForm(args.originalTask),
    context: truncateToMax(args.context, MAX_RESUME_CONTEXT_LENGTH),
    ...(args.servesTaskId ? { serves_task_id: args.servesTaskId } : {}),
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

/** Decode a resume token. Returns null (NOT throws) when the token is not valid base64 JSON with
 *  the required string fields — callers MUST handle null and log, rather than trust a malformed
 *  token. Version is not enforced here (lenient decode); callers can inspect `.v` if they care. */
export function decodeResumeToken(token: string): ResumeTokenPayload | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf-8'));
  } catch {
    // Malformed input is an expected, handled outcome (return null); not an error to propagate.
    return null;
  }
  // JSON.parse can return null (e.g. base64 of the string "null") — guard before field access.
  if (!decoded || typeof decoded !== 'object') {
    return null;
  }
  const rec = decoded as Record<string, unknown>;
  if (
    typeof rec.agent !== 'string' ||
    typeof rec.original_task !== 'string' ||
    typeof rec.context !== 'string'
  ) {
    return null;
  }
  const v = typeof rec.v === 'number' ? rec.v : RESUME_TOKEN_VERSION;
  // Dropped unless a UUID: the token passes through the model, which may mangle it.
  const servesTaskId = typeof rec.serves_task_id === 'string' && isUuid(rec.serves_task_id) ? rec.serves_task_id : undefined;
  return {
    v, agent: rec.agent, original_task: rec.original_task, context: rec.context,
    ...(servesTaskId ? { serves_task_id: servesTaskId } : {}),
  };
}
