// escalation-policy.ts — the contact-tier × consequence action table (#948).
//
// Tier no longer gates anything: band gating replaced it (#2159), and the tier gates and the
// tier × disclosure table were removed in #2194. The action table stays as a yardstick: band
// Gate C reports, as a `gate_proceeded` digest item, a non-send it let through that this
// table would have held (execution.ts, runBandGateC).

import type { ContactTier } from '../contacts/types.js';
import { meetsMinimumTier, TIER_RANK } from '../contacts/types.js';

// ---------------------------------------------------------------------------
// Action-consequence classes
// ---------------------------------------------------------------------------

/**
 * What is the consequence class of a proposed action?
 *
 * Reversibility is the primary axis. "Drafting is not an action; the send is."
 * Policy source: issue #948.
 */
export type ActionConsequenceClass =
  // Read, summarize, lookup — no external effect.
  | 'none'
  // Draft, reminder, note — internal, easily undone.
  | 'reversible-internal'
  // Send a reply, calendar invite to others, make a commitment.
  | 'reversible-external'
  // Payment, permanent deletion — cannot be undone.
  | 'irreversible';

export type EscalationDecision = 'allow' | 'escalate';

/** Skills that persist durable KG facts/edges — require tier >= known for external originators (#1290). */
export const KG_WRITE_TOOLS = new Set([
  'memory-store',
  'extract-facts',
  'extract-relationships',
]);

// ---------------------------------------------------------------------------
// Action policy
// ---------------------------------------------------------------------------

/**
 * Map a skill manifest's action_risk label to the canonical ActionConsequenceClass.
 *
 * Mapping follows the policy ladder from issue #948:
 *   none     → read/summarise      → 'none'
 *   low      → internal write      → 'reversible-internal'
 *   medium   → outbound comms      → 'reversible-external'
 *   high     → calendar/commitment → 'reversible-external'
 *   critical → payment/deletion    → 'irreversible'
 *
 * Numeric risks: treated as 'irreversible' (fail-closed — numeric values are
 * author-specified precision scores with no canonical consequence class).
 * No skill uses numeric action_risk today.
 */
export function mapActionRiskToConsequenceClass(
  risk: 'none' | 'low' | 'medium' | 'high' | 'critical' | number,
): ActionConsequenceClass {
  if (typeof risk === 'number') return 'irreversible';
  switch (risk) {
    case 'none':     return 'none';
    case 'low':      return 'reversible-internal';
    case 'medium':   return 'reversible-external';
    case 'high':     return 'reversible-external';
    case 'critical': return 'irreversible';
    // Belt-and-suspenders: an unrecognized label fails closed (mirrors applyActionPolicy).
    default:         return 'irreversible';
  }
}

/**
 * Whether the tier table allows an action of the given class for the contact who initiated
 * the task. Reporting only since #2194 (see the header).
 *
 * @param initiatingTier     - Tier of the contact who triggered this task.
 * @param actionClass        - Consequence class of the proposed action.
 * @param isThirdPartyFacing - For 'reversible-external' only: true when the action
 *                             targets parties OTHER than the initiating sender.
 * @param isPrincipalSoleRecipient - When true, the action's recipient set is exclusively
 *                                   the structurally-verified principal (#1301).
 *
 * Policy (issue #948 resolved section):
 *   blocked   — nothing; blocked contacts cannot initiate tasks.
 *   unknown   — read-only and drafting only. Any external send/resource write escalates.
 *   known     — reply to sender is fine; third-party-facing external actions escalate.
 *   trusted   — reversible-external within granted bounds; only irreversible escalates.
 *   principal — everything allowed.
 */
export function applyActionPolicy(
  initiatingTier: ContactTier,
  actionClass: ActionConsequenceClass,
  isThirdPartyFacing: boolean,
  isPrincipalSoleRecipient = false,
): EscalationDecision {
  // Belt-and-suspenders: unrecognized tier → fail closed.
  // TIER_RANK is the canonical tier registry; a tier absent from it is not a valid ContactTier.
  if (!(initiatingTier in TIER_RANK)) return 'escalate';

  if (initiatingTier === 'blocked') return 'escalate';

  // Principal bypasses all action gates — the principal can request anything.
  if (meetsMinimumTier(initiatingTier, 'principal')) return 'allow';

  switch (actionClass) {
    case 'none':
    case 'reversible-internal':
      // Read-only and internal writes (drafting, reminders, notes) are always allowed.
      return 'allow';

    case 'reversible-external':
      if (meetsMinimumTier(initiatingTier, 'trusted')) return 'allow';
      if (meetsMinimumTier(initiatingTier, 'known')) {
        // Delivery exclusively to the principal is not third-party-facing (#1301).
        if (isPrincipalSoleRecipient) return 'allow';
        // Known contacts: reply to the sender is fine; third-party-facing escalates.
        return isThirdPartyFacing ? 'escalate' : 'allow';
      }
      // Unknown: any external send escalates.
      return 'escalate';

    case 'irreversible':
      // Irreversible always escalates (principal bypass handled above).
      return 'escalate';

    default:
      // Belt-and-suspenders: unrecognized action class → fail closed.
      return 'escalate';
  }
}
