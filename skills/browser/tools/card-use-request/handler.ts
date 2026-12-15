// handler.ts — card-use-request skill (#1358, ADR-060).
//
// Files the principal's per-checkout approval to pay with a saved card. It never writes a
// grant: CardUseService.request records the request and files a pending approval for the
// internal card-use-confirm tool, which only an approval replay can run. The result carries
// the masked card and the approval reference, never the number.
//
// A card already approved and filled on the same site, at the same amount, in the last two days
// is not asked for again by default (#2743): the result describes that purchase and files nothing.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { buildCaptureOrigin } from '../../../../src/secrets/build-capture-origin.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import { hasUnauthenticatedPrincipalLineage } from '../../../../src/contacts/principal.js';
import { REPEAT_REASONS, type RepeatReason } from '../../../../src/secrets/card-use-service.js';

function requiredString(input: Record<string, unknown>, key: string): string | null {
  const v = input[key];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export class CardUseRequestHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.cardUse) {
      return { success: false, error: 'card-use-request requires the cardUse capability in context.' };
    }
    if (!ctx.taskEventId || !ctx.conversationId) {
      return { success: false, error: 'card-use-request needs a conversation and task to attach the approval to.' };
    }

    const secretName = requiredString(ctx.input, 'secret_name');
    const siteUrl = requiredString(ctx.input, 'site_url');
    const amount = requiredString(ctx.input, 'amount');
    const purpose = requiredString(ctx.input, 'purpose');
    for (const [key, value] of [['secret_name', secretName], ['site_url', siteUrl], ['amount', amount], ['purpose', purpose]] as const) {
      if (value === null) return { success: false, error: `${key} is required and must be a non-empty string.` };
    }

    const rawReason = ctx.input['repeat_reason'];
    if (rawReason !== undefined && !REPEAT_REASONS.includes(rawReason as RepeatReason)) {
      return { success: false, error: `repeat_reason must be one of: ${REPEAT_REASONS.join(', ')}.` };
    }
    const repeatReason = rawReason as RepeatReason | undefined;

    // Re-enter this agent (or the coordinator, for a delegated specialist) when the principal answers.
    const origin = buildCaptureOrigin(ctx, `Continue the purchase: ${purpose}`);

    try {
      const result = await ctx.cardUse.request(
        { secretName: secretName!, siteUrl: siteUrl!, amount: amount!, purpose: purpose!, ...(repeatReason ? { repeatReason } : {}) },
        {
          taskEventId: ctx.taskEventId,
          conversationId: ctx.conversationId,
          origin,
          requesterUnverified: hasUnauthenticatedPrincipalLineage(ctx.taskMetadata),
          ...(ctx.timezone ? { timezone: ctx.timezone } : {}),
        },
      );
      if (!result.filed) {
        const { prior } = result;
        const zone = result.timezone ?? ctx.timezone;
        return {
          success: true,
          data: {
            filed: false,
            card: result.card,
            prior_purchase: {
              approved_at: toLocalIso(Math.floor(prior.approvedAt.getTime() / 1000), zone),
              amount: prior.amount,
              purpose: prior.purpose,
              conversation_id: prior.conversationId,
            },
            displayTimezone: zone ? formatDisplayTimezone(zone, new Date()) : undefined,
            next_step: `No approval was filed. The principal already approved ${result.card} at ${result.siteDomain} for this amount and it was filled, so that purchase may have gone through. Check first: an order confirmation email, or the site's order history. If it went through and that order already covers what the principal asked for now, don't buy again. If the principal explicitly asked for an additional purchase, or you verified that the earlier attempt placed no order (it stopped before submitting) and the principal still wants the purchase, call card-use-request again with repeat_reason: new_purchase. If the site declined it in this conversation, call it again with repeat_reason: retry_after_decline. The principal is told which.`,
          },
        };
      }
      return {
        success: true,
        data: {
          approval_ref: result.shortRef,
          approval_number: result.approvalNumber,
          expires_at: toLocalIso(Math.floor(result.expiresAt.getTime() / 1000), ctx.timezone),
          card: result.card,
          displayTimezone: ctx.timezone ? formatDisplayTimezone(ctx.timezone, new Date()) : undefined,
          next_step: 'Call deliver-approval with approval_ref now. Then wait for the decision. Do not approve it yourself. deliver-approval says what, if anything, to tell the principal.',
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.warn({ err }, 'card-use-request failed');
      return { success: false, error: message };
    }
  }
}
