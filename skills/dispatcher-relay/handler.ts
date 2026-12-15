// handler.ts — dispatcher-relay skill.
//
// Re-publishes a Gate C–withheld auto-reply as outbound.message after the principal
// approves via approve-action (#1733). Invoked only with humanApproved: true —
// allowed_callers is ["system"] so agents cannot call it directly.
//
// Publishes as the dispatch layer so channel adapters (email, Signal, HTTP
// EventRouter, etc.) receive the same event shape as handleAgentResponse.

import type { ToolHandler, ToolContext, ToolResult } from '../../src/skills/types.js';
import { createOutboundMessage } from '../../src/bus/events.js';
import { RELAY_BODY_MAX_LENGTH } from '../../src/dispatch/relay-gate-c.js';
import { publishRelayAndObserve, type RelayOutcome } from '../../src/dispatch/relay-outcome.js';

export class DispatcherRelayHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.bus) {
      return { success: false, error: 'dispatcher-relay requires bus (capabilities: ["bus"])' };
    }

    const { channelId, to, body, conversationId, accountId } = ctx.input as {
      channelId?: string;
      to?: string;
      body?: string;
      conversationId?: string;
      accountId?: string;
    };

    if (!channelId || typeof channelId !== 'string') {
      return { success: false, error: 'Missing required input: channelId (string)' };
    }
    if (!to || typeof to !== 'string') {
      return { success: false, error: 'Missing required input: to (string)' };
    }
    if (!body || typeof body !== 'string') {
      return { success: false, error: 'Missing required input: body (string)' };
    }
    if (!conversationId || typeof conversationId !== 'string') {
      return { success: false, error: 'Missing required input: conversationId (string)' };
    }
    if (body.length > RELAY_BODY_MAX_LENGTH) {
      return { success: false, error: `body must be ${RELAY_BODY_MAX_LENGTH} characters or fewer` };
    }
    if (!ctx.taskEventId || typeof ctx.taskEventId !== 'string') {
      return { success: false, error: 'Missing required context: taskEventId (string)' };
    }

    const outbound = createOutboundMessage({
      conversationId,
      channelId,
      accountId,
      content: body,
      recipientId: to,
      taskEventId: ctx.taskEventId,
      parentEventId: ctx.taskEventId,
      // The principal approved this exact text (#2159). Derived from the verified context
      // flag, not assumed: allowed_callers keeps agents out, and this keeps a system caller
      // without an approval from marking a relay approved.
      ...(ctx.humanApproved === true ? { principalApproved: true } : {}),
    });

    // The bus runs the channel adapter's send before this returns, so the gateway's outcome is
    // known here (#2575). Report it: a send the provider refused must not reach approve-action as
    // delivered, or the coordinator tells the principal it went out.
    const bus = ctx.bus;
    let outcome: RelayOutcome;
    try {
      outcome = await publishRelayAndObserve(bus, outbound.id, () => bus.publish('dispatch', outbound));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, channelId, conversationId }, 'dispatcher-relay: failed to publish outbound.message');
      return { success: false, error: `Failed to publish outbound.message: ${message}` };
    }

    ctx.log.info(
      { channelId, conversationId, outboundEventId: outbound.id, outcome: outcome.status },
      'dispatcher-relay: published approved relay as outbound.message',
    );

    switch (outcome.status) {
      case 'delivered':
        return { success: true, data: { delivered: true, outboundEventId: outbound.id, to } };
      case 'failed':
        return { success: false, error: `Not sent: the ${channelId} provider refused the message (${outcome.reason}).` };
      case 'blocked':
        return { success: false, error: 'Not sent: Curia\'s outbound content check blocked the message.' };
      case 'unconfirmed':
        return {
          success: true,
          data: {
            delivered: false,
            deliveryStatus: 'pending',
            note: `Handed to the ${channelId} channel, but delivery is not confirmed yet (it may be queued until the channel reconnects). Do not say it was sent.`,
            outboundEventId: outbound.id,
            to,
          },
        };
    }
  }
}
