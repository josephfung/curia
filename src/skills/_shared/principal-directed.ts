// principal-directed.ts — is this send one the principal directed? (#1870)
//
// Send skills pass the result to OutboundGateway.send() as `principalDirected`, which
// narrows the band review to grounding and lets the Stage 2 judge read the principal's
// directive (#2159, scenario 34d). Without it a disclosure the principal explicitly asked
// for would be reviewed as one Curia chose to make.
//
// The relay-budget helpers (#1320) live here too: send skills pass the task's originator
// beside `principalDirected` and report a deferral the same way, and the digest tools refuse
// a task an outside contact started.

import { isLivePrincipalTurn, isOutsiderOriginated } from '../../contacts/principal.js';
import { isLiveTurnGrantActive } from '../../autonomy/live-turn-grants.js';
import type { ToolContext } from '../types.js';
import type { TaskOriginator } from '../../contacts/types.js';

/**
 * True when the principal is directing this send right now (a live principal turn), or
 * approved this exact action (`humanApproved`, set only by approve-action and reaction
 * approvals).
 *
 * Principal *lineage* is deliberately not enough. A heartbeat-woken or scheduled
 * principal-lineage task can keep principal standing through the bypass ladder, but it
 * composes its message autonomously, long after the instruction. Lineage alone would let
 * that content skip the disclosure gate. This is the same distinction the `elevated`
 * gate draws: a live turn, not lineage. See isLivePrincipalTurn() and ADR-017.
 */
export function isPrincipalDirectedSend(
  ctx: Pick<ToolContext, 'taskMetadata' | 'humanApproved' | 'liveTurn'>,
): boolean {
  return ctx.humanApproved === true || isLivePrincipalTurn(ctx.liveTurn, ctx.taskMetadata);
}

/**
 * Whether the principal vouches for this call right now: a replay they approved, or a live
 * turn that is not a wake and whose live-turn grant, if it has one, is still active (#2515).
 * Stricter than isPrincipalDirectedSend: a wake of a principal task is not the principal
 * speaking. The grant can end mid-call, so a caller that awaits slow checks between deciding
 * and writing reads it again at the write (contact-link-identity does).
 * Used where a change is the principal's alone to make: verifying a contact identity
 * (contact-link-identity) and the principal's home timezone (contact-update).
 */
export function principalVouchesNow(
  ctx: Pick<ToolContext, 'taskMetadata' | 'humanApproved' | 'liveTurn' | 'liveTurnGrantId'>,
): boolean {
  if (ctx.humanApproved === true) return true;
  return isLivePrincipalTurn(ctx.liveTurn, ctx.taskMetadata)
    && ctx.taskMetadata?.['wakeContext'] === undefined
    && (ctx.liveTurnGrantId === undefined || isLiveTurnGrantActive(ctx.liveTurnGrantId));
}

/**
 * The task's originator as a send() option, for the relay budget (#1320): the gateway counts a
 * relay to the principal against the outside contact who started the work. Every send skill
 * reads it here so they all read it the same way. Empty when the task has none.
 */
export function originatorOption(ctx: Pick<ToolContext, 'taskMetadata'>): { originator?: TaskOriginator } {
  const raw: unknown = (ctx.taskMetadata as Record<string, unknown> | undefined)?.['originator'];
  // The budget is keyed by contactId: without a real one, every such send would share one
  // bucket and throttle unrelated contacts. The gateway then warns that the send can't be counted.
  if (typeof raw !== 'object' || raw === null) return {};
  const contactId = (raw as Record<string, unknown>)['contactId'];
  if (typeof contactId !== 'string' || contactId.trim() === '') return {};
  // Shape checked above (stamped by stamp-originator.ts); cast through unknown per repo policy.
  return { originator: raw as unknown as TaskOriginator };
}

/** What a send skill tells the agent when the relay budget held its message (#1320). */
export const RELAY_DEFERRED_NOTE =
  'Not sent now: this contact has reached the limit on messages to the principal for this hour, ' +
  'so the message is queued in the principal\'s digest. Do not re-send it on another channel.';

/** Result-data fields for a send the relay budget held; empty for a delivered send. */
export function relayDeferredData(result: { deferredToDigest?: boolean }): Record<string, unknown> {
  return result.deferredToDigest ? { deferred_to_digest: true, note: RELAY_DEFERRED_NOTE } : {};
}

/** What a send skill tells the agent when the gateway removed details before delivery (#2312). */
export const REDACTION_NOTE =
  'Some details were removed before sending (see redactions). They were not shared: do not say they were. ' +
  'If the recipient needs them, ask the principal.';

/** Result-data fields for a send that had details removed; empty when nothing was. Labels only, never values. */
export function redactionData(
  result: { redactions?: ReadonlyArray<{ label: string; field: string }> },
): Record<string, unknown> {
  if (!result.redactions || result.redactions.length === 0) return {};
  return {
    redactions: result.redactions.map((r) => ({ label: r.label, field: r.field })),
    redaction_note: REDACTION_NOTE,
  };
}

/**
 * Why a digest tool refused (#1320): the task was started by an outside contact. The
 * principal's digest holds other contacts' held messages and Curia's notes for the principal,
 * so a contact who writes in must not be able to read it, or acknowledge it away.
 */
export const DIGEST_OUTSIDER_REFUSAL =
  'The principal\'s digest is only for the principal and Curia\'s own scheduled work, not for a task an outside contact started. Nothing was read or changed.';

/** The refusal result when an outside contact started this task; null when the tool may run. */
export function refuseOutsiderDigestAccess(ctx: Pick<ToolContext, 'taskMetadata'>): { success: false; error: string } | null {
  return isOutsiderOriginated(ctx.taskMetadata as Record<string, unknown> | undefined)
    ? { success: false, error: DIGEST_OUTSIDER_REFUSAL }
    : null;
}

/** email-reply's refusal of an explicit cc on a sender-only reply (GHSA-p49r-jqh2-v668). */
export const SENDER_ONLY_CC_REFUSAL =
  'This message could not be verified as the principal\'s, so a reply goes only to the original sender: cc is not allowed. Nothing was sent.';
