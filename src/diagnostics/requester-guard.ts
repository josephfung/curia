// Tool-boundary check for the diagnostics tools: diagnostics output is internal system state,
// so only the principal or the linked operator may get it. Prompt rules and the outbound
// filter are not the only enforcement (ADR-068 amendment, PR #2985 review).

import { isPrincipalOriginated } from '../contacts/principal.js';
import { operatorStanding } from '../contacts/stamp-originator.js';
import type { ToolResult } from '../skills/types.js';

const REFUSAL = 'diagnostics is for the principal and the operator only; the requester of this task is neither, or their message did not prove it';

/**
 * Whether the task's originator is the authenticated principal or the authenticated operator.
 * Fails closed: missing metadata, system and agent originators, outsiders, an unauthenticated
 * principal and an unauthenticated operator are all refused.
 */
export function isDiagnosticsRequester(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  return isPrincipalOriginated(metadata) || operatorStanding(metadata['originator']) === 'authenticated';
}

/** A refusal result when the requester may not use diagnostics, otherwise undefined. */
export function refuseUnlessDiagnosticsRequester(
  metadata: Record<string, unknown> | undefined,
): ToolResult | undefined {
  return isDiagnosticsRequester(metadata) ? undefined : { success: false, error: REFUSAL };
}
