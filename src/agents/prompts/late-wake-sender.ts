// Sender block for a late-delegation wake (#2811).
//
// When a delegation's result arrives after the coordinator stopped waiting, publishLateWake()
// (src/agents/late-delegation.ts) re-enters the coordinator in the original conversation, on the
// original channel. That turn has no senderContext: nobody sent a message, Curia is reporting a
// result to itself. Without this block the runtime fell through to the unresolved-sender LOW-TRUST
// block, and the woken turn refused to deliver the result to the principal who asked for it.
//
// The block is built from the originator the harness stamped when the request arrived. It is stored
// server-side on the pending-delegation handle and re-validated by parseStoredOriginator, so neither
// the model nor message content can set it. That is enough to say WHO the follow-up is for. It says
// nothing about authority: the wake stays derived (wakeContext, no liveTurn), and the execution
// layer's gates are unchanged. Only the prompt's description of the audience changes.
//
// Fail closed: anything this function cannot place returns undefined, and the caller renders the
// unresolved-sender LOW-TRUST block exactly as before.

import type { ContactTier, TaskOriginator } from '../../contacts/types.js';
import { harnessRequesterIdentity, identityLine, identityValue } from '../delegated-task-context.js';
import {
  OPERATOR_LINE,
  UNAUTHENTICATED_OPERATOR_LINE,
  BLOCKED_TIER_AUTHORIZATION,
  renderSenderLine,
  UNAUTHENTICATED_PRINCIPAL_LINE,
} from './sender-line.js';

/**
 * A wake publishLateWake() minted: a synthetic turn (a top-level payload field the dispatcher never
 * sets on an inbound) whose metadata carries the lateDelegation marker. Both are required, so a
 * channel-supplied `lateDelegation` key on a real inbound does not reach this path.
 */
export function isLateDelegationWake(
  syntheticTurn: boolean | undefined,
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (syntheticTurn !== true) return false;
  const marker = metadata?.['lateDelegation'];
  return typeof marker === 'object' && marker !== null && !Array.isArray(marker);
}

/** Fixed framing line of the late-wake block. Registered as a marker source (#1959). */
export const LATE_WAKE_FRAMING =
  'LATE DELEGATION FOLLOW-UP. No one sent a new message. This turn delivers a delegated result '
  + 'to the person who made the original request, identified by the harness when they asked.';

/**
 * known/trusted: the live turn showed an AuthorizationService permission set. The wake has none,
 * and must not read as a blanket grant in its absence: the turn may finish what the original
 * request covered, but takes no new action. Registered as a marker source (#1959).
 */
export const LATE_WAKE_KNOWN_TIER_AUTHORIZATION =
  'AUTHORIZATION: their permission set was not re-evaluated for this follow-up. Share the result '
  + 'of what they asked for; take no new action on their behalf that the original request did not cover.';

/**
 * Contact tiers a non-principal originator may render as. 'principal' is reserved for systemRole.
 * 'unknown' is left out on purpose: stampOriginator stamps an UNRESOLVED sender as tier 'unknown'
 * with the raw channel sender id as contactId, indistinguishable from a resolved unknown-tier
 * contact. Both fall to the unresolved-sender LOW-TRUST block, the stricter reading.
 * The tier is the one stamped when the request arrived; it is not re-read at wake time, so a
 * contact demoted since then still renders at the old tier. Gates at execution are unchanged.
 */
const CONTACT_TIERS = new Set<ContactTier>(['blocked', 'known', 'trusted']);

/**
 * The follow-up framing, then the sender block for the originator's actual role and tier.
 * Undefined when the originator is missing, or is neither the principal nor a contact with a
 * recognised tier (system/agent lineages, tier missing or null): the caller fails closed.
 */
export function renderLateWakeSenderBlock(
  originator: TaskOriginator | undefined,
  senderId: string,
): string | undefined {
  if (!originator) return undefined;
  // Allowlists systemRole and tier before anything reaches the prompt.
  const identity = harnessRequesterIdentity(originator);

  // A principal stamp with no tier is incomplete: fail closed rather than trust systemRole alone.
  const isPrincipal = identity.systemRole === 'principal' && !!identity.tier;
  const contactTier = identity.systemRole === null && identity.tier && CONTACT_TIERS.has(identity.tier)
    ? identity.tier
    : undefined;
  if (!isPrincipal && !contactTier) return undefined;

  const lines: string[] = [
    // A follow-up for the person who asked earlier, not a new message from them.
    LATE_WAKE_FRAMING,
  ];
  if (identity.initiatedAt) lines.push(identityLine('Original request at', identity.initiatedAt, 64));

  lines.push(renderSenderLine({
    // The originator carries no display name, and the contact ID is not one.
    displayName: isPrincipal ? 'the principal' : `contact ${identityValue(identity.contactId, 200)}`,
    systemRole: isPrincipal ? 'principal' : null,
    role: null,
  }));
  lines.push(`${identityLine('Channel', identity.channel, 64)} | ${identityLine('Sender identifier', senderId, 200)}`);

  if (isPrincipal) {
    // Same treatment the live turn gives an unauthenticated principal match (GHSA-p49r-jqh2-v668):
    // identity yes, authority no. Missing reads as false, as everywhere else.
    if (originator.authenticated !== true) lines.push(UNAUTHENTICATED_PRINCIPAL_LINE);
    return lines.join('\n');
  }

  // Operator conversations design §2: the same proven / unproven split the live turn gives.
  const operator = identity.operator;
  if (operator === 'authenticated') lines.push(OPERATOR_LINE);
  else if (operator === 'unauthenticated') lines.push(UNAUTHENTICATED_OPERATOR_LINE);

  lines.push(`tier: ${contactTier}`);
  if (contactTier === 'blocked') {
    lines.push('', BLOCKED_TIER_AUTHORIZATION);
  } else {
    lines.push('', LATE_WAKE_KNOWN_TIER_AUTHORIZATION);
  }
  return lines.join('\n');
}
