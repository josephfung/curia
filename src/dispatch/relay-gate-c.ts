/**
 * Gate C for the dispatcher auto-reply relay (#1733).
 *
 * handleAgentResponse used to publish outbound.message with no Gate C at all, so a
 * skill-level escalate quietly diverted the send onto an ungated path. The relay's policy
 * review is the gateway's band review, which asks a relayed reply all five questions
 * (#2159); the contact-tier decision this module made was removed in #2194. What stays is
 * the integrity check: an external originator with no resolved tier fails closed (#1059).
 */

import type { TaskOriginator } from '../contacts/types.js';
import { getInitiatingTier, isExternalOriginatorMissingTier } from '../contacts/principal.js';
import type { OutboundMessageEvent } from '../bus/events.js';

/** Human-facing outbound skills whose Gate C escalate must suppress the relay. */
export const REPLY_SKILLS_GATE_C = new Set([
  'email-reply',
  'email-send',
  'signal-send',
  'sms-send',
  'slack-send',
  'dispatcher-relay',
]);

/** Audit `action` on authorization.decision for the relay path.
 * Approval rows use the same name so approve-action re-invokes the
 * `dispatcher-relay` skill (which publishes the withheld outbound.message).
 */
export const RELAY_GATE_C_ACTION = 'dispatcher-relay';

/** Terminal HTTP/EventRouter status when Gate C withholds the real reply (#1733). */
export const RELAY_GATE_C_HTTP_PENDING_MESSAGE =
  'Approval required — Curia withheld this reply pending principal approval.';

/** Max body length for a relayed reply — shared by approval creation and dispatcher-relay. */
export const RELAY_BODY_MAX_LENGTH = 50_000;

/** action_risk equivalent for a relayed agent.response reply. */
export const RELAY_ACTION_RISK = 'medium' as const;

export type RelayGateCOutcome =
  | { kind: 'skip'; reason: 'originator_absent' | 'system_or_agent' | 'band_review' }
  | {
      kind: 'decide';
      decision: 'escalate';
      tier: 'unresolved';
      reason: 'external_originator_missing_tier';
    };

/**
 * Decide Gate C for a dispatcher-relayed reply. Escalates only an external originator with
 * no resolved tier (#1059); every other relay is left to the gateway's band review.
 */
export function decideRelayGateC(opts: { originator: TaskOriginator | undefined }): RelayGateCOutcome {
  const { originator } = opts;
  if (!originator) {
    return { kind: 'skip', reason: 'originator_absent' };
  }

  const metadata: Record<string, unknown> = { originator };
  if (getInitiatingTier(metadata) !== null) {
    // The gateway's band review asks a relayed reply all five questions, and an ask-first
    // verdict raises the approval there (#2159).
    return { kind: 'skip', reason: 'band_review' };
  }
  if (isExternalOriginatorMissingTier(metadata)) {
    return {
      kind: 'decide',
      decision: 'escalate',
      tier: 'unresolved',
      reason: 'external_originator_missing_tier',
    };
  }
  return { kind: 'skip', reason: 'system_or_agent' };
}

/**
 * Gateway send options for a dispatcher-relayed reply, used by the channel adapters (#2159).
 * No agent turn is waiting on the result, so a held approval wakes the coordinator
 * (`postTurn`), and a band hold replays the reply through dispatcher-relay on approval —
 * the same skill relay Gate C's approvals use. An approved relay is sent as
 * humanApproved so it is not held for review again.
 */
export function relaySendOptions(
  outbound: OutboundMessageEvent,
  to: string,
): {
  postTurn: true;
  humanApproved?: true;
  reportedToPrincipal?: string;
  requesterUnverified?: true;
  holdRecipe: { toolName: string; partialPayload: Record<string, unknown>; description: string };
} {
  const p = outbound.payload;
  return {
    postTurn: true,
    ...(p.principalApproved === true ? { humanApproved: true as const } : {}),
    ...(p.reportedToPrincipal ? { reportedToPrincipal: p.reportedToPrincipal } : {}),
    // A reply to an unverified principal match: a hold's approval is marked so (GHSA-p49r-jqh2-v668).
    ...(p.requesterUnverified === true ? { requesterUnverified: true as const } : {}),
    holdRecipe: {
      toolName: RELAY_GATE_C_ACTION,
      partialPayload: buildRelayApprovalInput({
        channelId: p.channelId,
        senderId: to,
        content: p.content,
        conversationId: p.conversationId,
        ...(p.accountId ? { accountId: p.accountId } : {}),
      }),
      description: `Reply to ${to} on ${p.channelId}`,
    },
  };
}

/** Build the approval payload for the dispatcher-relay skill (approve-action re-exec). */
export function buildRelayApprovalInput(args: {
  channelId: string;
  senderId: string;
  content: string;
  conversationId: string;
  accountId?: string;
}): Record<string, unknown> {
  return {
    channelId: args.channelId,
    to: args.senderId,
    body: args.content,
    conversationId: args.conversationId,
    ...(args.accountId ? { accountId: args.accountId } : {}),
  };
}
