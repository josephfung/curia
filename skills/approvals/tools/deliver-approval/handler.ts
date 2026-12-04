// handler.ts — deliver-approval (#2159).
//
// Sends a pending approval to the principal on ONE channel the agent chose from the
// principal's standing preferences. Raise sites no longer notify anyone; this is the ping.
// On a failure the error lists the channels still available, so the agent tries the next
// one in its preference order. Nothing is ever sent on two channels at once.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { parseSlackConversationId } from '../../../../src/channels/slack/message-converter.js';
import { isOneToOneAudience } from '../../../../src/dispatch/audience.js';
import { APPROVAL_CHANNELS, type ApprovalChannel } from '../../../../src/autonomy/approval-delivery.js';

const CHANNEL_NAMES: Record<ApprovalChannel, string> = {
  signal: 'Signal',
  web: 'the phone app',
  slack: 'Slack',
  email: 'Email',
};

function list(channels: ApprovalChannel[]): string {
  return channels.length > 0 ? channels.join(', ') : 'none';
}

/**
 * True only where the ask lands in the very conversation the principal is in: a 1:1 chat.
 * A Slack channel thread, a Signal group and an email thread all get the ask as a separate
 * message elsewhere, so the turn there still needs its one line. Unknown shapes fail closed.
 */
function isPrincipalOneToOne(channel: ApprovalChannel, conversationId: string | undefined): boolean {
  if (!conversationId || channel === 'email') return false;
  // A Slack DM thread: the ask is posted at the top of the DM, not in the thread the principal is watching.
  if (channel === 'slack' && parseSlackConversationId(conversationId)?.threadTs !== undefined) return false;
  return isOneToOneAudience(channel, conversationId, undefined, []);
}

/**
 * What the coordinator is told after a delivery (#2744). A card checkout's message is
 * already the ask. On the channel the principal is talking on, a second message ("see the
 * ask above") asks them twice, so the turn ends with nothing further.
 */
function deliveredNote(channel: ApprovalChannel, conversational: boolean, queued: boolean, conversationChannel: string | undefined, conversationId: string | undefined): string {
  const name = CHANNEL_NAMES[channel];
  if (!conversational) {
    return `Delivered on ${name}. It will be mentioned once more in the next digest; do not send reminders.`;
  }
  if (queued) {
    // Nothing has reached the principal yet, so a silent turn would leave them with no answer at all.
    return `Queued for ${name}: it goes out when ${name} reconnects. Do not restate the checkout. One short line that the ask is on its way is enough.`;
  }
  if (conversationChannel === channel && isPrincipalOneToOne(channel, conversationId)) {
    return `Delivered on ${name}. That message is the ask, already in this chat. Your entire reply must be exactly NO_REPLY — another message would ask twice.`;
  }
  return `Delivered on ${name}. Do not restate the checkout or point at the ask. One short line that you asked there is enough.`;
}

export class DeliverApprovalHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.approvalDelivery) {
      return { success: false, error: 'deliver-approval requires approvalDelivery capability' };
    }
    const shortRef = typeof ctx.input.short_ref === 'string' ? ctx.input.short_ref.trim() : '';
    if (shortRef === '') {
      return { success: false, error: 'short_ref is required (the reference from the blocked action)' };
    }
    const channel = ctx.input.channel;
    if (typeof channel !== 'string' || !(APPROVAL_CHANNELS as readonly string[]).includes(channel)) {
      return { success: false, error: `channel must be one of: ${APPROVAL_CHANNELS.join(', ')}` };
    }
    const chosen = channel as ApprovalChannel;

    try {
      const result = await ctx.approvalDelivery.deliver(shortRef, chosen);
      if (result.delivered) {
        return { success: true, data: deliveredNote(chosen, result.conversational === true, result.queued === true, ctx.channelId, ctx.conversationId) };
      }
      switch (result.reason) {
        case 'send_failed':
          return { success: false, error: `${CHANNEL_NAMES[chosen]} delivery failed. Channels still available: ${list(result.available)}.` };
        case 'already_delivered':
          return { success: false, error: `Approval ${shortRef} was already delivered. Do not send it again; it will be mentioned in the next digest.` };
        case 'channel_unavailable':
          return { success: false, error: `The principal has no verified ${CHANNEL_NAMES[chosen]} identity. Channels available: ${list(result.available)}.` };
        case 'not_found':
        // deliver() looks up one exact reference, so it never finds several.
        case 'ambiguous':
          return { success: false, error: `No pending approval with reference ${shortRef}; it may have been resolved or expired.` };
        // GHSA-p49r-jqh2-v668: an approval raised on an unauthenticated principal turn.
        case 'verified_channel_required':
          return { success: false, error: `This request came from a channel that cannot prove it was the principal, so it goes only to a verified channel. Channels available: ${list(result.available)}.` };
        case 'rate_limited':
          return { success: false, error: `Too many unverified requests this hour, so approval ${shortRef} waits in the console and the next digest. Do not try another channel. Tell the requester it is waiting for the principal.` };
        default: {
          // Exhaustive: a new reason must be given its own wording here.
          const unhandled: never = result.reason;
          ctx.log.error({ reason: unhandled }, 'deliver-approval: unhandled delivery result');
          return { success: false, error: 'deliver-approval failed' };
        }
      }
    } catch (err) {
      ctx.log.error({ err, shortRef, channel }, 'deliver-approval: unexpected failure');
      return { success: false, error: 'deliver-approval failed unexpectedly' };
    }
  }
}
