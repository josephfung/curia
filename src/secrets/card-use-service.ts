/**
 * CardUseService — the "principal confirms every checkout" flow for saved cards (#1358, ADR-060).
 *
 * Wraps CardUseRepo, SecretsService.getCardPublic, ApprovalTriggerService and the bus:
 *  - request(): records a card-use request and files a critical approval for the internal
 *    card-use-confirm tool. It never writes a grant.
 *  - confirm(): runs only as an approval replay (the tool refuses without humanApproved). It
 *    writes the grant, and tells the originating conversation how to continue.
 *  - decline(): the no / expiry path, called by the deny and expiry code directly.
 *
 * Events carry brand and last four only, never the card number.
 */

import { DateTime } from 'luxon';
import type { Logger } from '../logger.js';
import type { EventBus } from '../bus/bus.js';
import { createCardUseDecided, createCardUseRequested } from '../bus/events.js';
import type { ApprovalTriggerService } from '../autonomy/approval-trigger.js';
import type { ApprovalVia } from '../skills/types.js';
import type { CardUseRepo, PriorCardPurchase } from './card-use-repo.js';
import type { SecretsService } from './secrets-service.js';
import type { CaptureOrigin } from './secret-capture-service.js';
import { describeCard } from './structured-secret-schema.js';
import { registrableDomain } from '../verification/domain.js';

/** A card-use approval is good for 30 minutes, not the usual 24 hours. */
export const CARD_USE_APPROVAL_TTL_MS = 30 * 60_000;

const PUBLISH_ATTEMPTS = 3;
const PUBLISH_RETRY_DELAY_MS = 200;

/** The name of the internal tool a card-use approval replays. */
export const CARD_USE_CONFIRM_TOOL = 'card-use-confirm';

/** One line of page or card text: a newline must not forge an approval fingerprint (#2744). */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Why the agent asks again for a card already approved and filled on this site at this amount
 * (#2743). `retry_after_decline` is accepted only in the conversation that saw the decline.
 */
export const REPEAT_REASONS = ['retry_after_decline', 'new_purchase'] as const;
export type RepeatReason = (typeof REPEAT_REASONS)[number];

/**
 * The principal-facing facts of a card checkout (#2744). First person, one paragraph.
 * The delivery closer (how to answer, how long it is held) is added when the message is sent,
 * because that depends on the channel. `repeatOf` is an earlier approved and filled payment on
 * the same card, site and amount (#2743): the ask opens by saying it is a retry after a decline,
 * or a second charge.
 */
export function cardUseAsk(facts: {
  amount: string;
  site: string;
  card: string;
  purpose: string;
  repeatOf?: { amount: string; when: string; reason: RepeatReason };
}): string {
  const amount = oneLine(facts.amount);
  const site = oneLine(facts.site);
  const card = oneLine(facts.card);
  const purpose = oneLine(facts.purpose).replace(/[.?!]+$/u, '');
  const bought = purpose.length > 0 ? ` for ${purpose}` : '';
  let repeat = '';
  if (facts.repeatOf) {
    const earlier = oneLine(facts.repeatOf.amount);
    const when = oneLine(facts.repeatOf.when);
    repeat = facts.repeatOf.reason === 'retry_after_decline'
      ? `The site declined the ${earlier} payment you approved ${when}, so I'm retrying it. `
      : `You approved a ${earlier} payment at ${site} ${when}. This would be a second charge. `;
  }
  return `${repeat}The checkout is ready to go. The page shows ${amount} at ${site} with ${card}${bought}. I can't process the payment without your approval.`;
}

/**
 * When an earlier payment was approved, as the principal reads it: "at 8:46 PM" the same day,
 * "on Sunday, November 22" before that.
 */
function paymentWhen(at: Date, timezone: string | undefined, now: Date): string {
  const zone = timezone ?? 'UTC';
  const then = DateTime.fromJSDate(at, { zone });
  return then.hasSame(DateTime.fromJSDate(now, { zone }), 'day')
    ? `at ${then.toFormat('h:mm a')}`
    : `on ${then.toFormat('cccc, MMMM d')}`;
}

/**
 * An amount as the page showed it, in hundredths, ignoring the currency: "CA$20.11" and "$20.11"
 * are both 2011. A comma or dot followed by one or two final digits is the decimal mark; any
 * other is a thousands separator. Null when the text holds no number, or more than one.
 */
export function amountHundredths(text: string): number | null {
  const runs = text.match(/\d(?:[\d.,]*\d)?/g);
  if (runs === null || runs.length !== 1) return null;
  const run = runs[0]!;
  const decimal = /[.,](\d{1,2})$/.exec(run);
  const whole = (decimal ? run.slice(0, decimal.index) : run).replace(/[.,]/g, '');
  const fraction = decimal ? decimal[1]!.padEnd(2, '0') : '00';
  return Number(whole) * 100 + Number(fraction);
}

/** Same amount, ignoring the currency. An amount that can't be read matches, so it is held. */
export function sameAmount(a: string, b: string): boolean {
  const x = amountHundredths(a);
  const y = amountHundredths(b);
  return x === null || y === null || x === y;
}

/**
 * The card-use request an approval row answers, or null for any other row. The deny, dismiss
 * and expiry paths use it to settle the request and resume the conversation.
 */
export function cardUseRequestIdOf(row: { toolName: string; payload: Record<string, unknown> | null }): string | null {
  if (row.toolName !== CARD_USE_CONFIRM_TOOL) return null;
  const id = row.payload?.['request_id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export interface CardUseConfirmResult {
  outcome: 'approved' | 'expired' | 'already_resolved';
  /** True when a card_use.decided event asked the bus to re-enter the originating conversation. */
  resumed: boolean;
  /** For the agent that ran the approval, when it gets the result. */
  message: string;
}

export interface CardUseRequestInput {
  secretName: string;
  siteUrl: string;
  amount: string;
  purpose: string;
  /**
   * Ask even though this card was already approved and filled on this site at this amount
   * recently (#2743). The principal's message opens with the reason.
   */
  repeatReason?: RepeatReason;
}

export interface CardUseRequestContext {
  taskEventId: string;
  conversationId: string;
  origin: CaptureOrigin;
  /**
   * The turn matched the principal without the channel proving it (an SMS, or email failing
   * sender checks): the approval goes only to a verified channel, under the hourly cap
   * (GHSA-p49r-jqh2-v668).
   */
  requesterUnverified?: boolean;
  /** IANA zone the principal reads dates in; dates the ask quotes use it. */
  timezone?: string;
}

export type CardUseRequestResult = CardUseRequestFiled | CardUseRequestHeld;

export interface CardUseRequestFiled {
  filed: true;
  shortRef: string;
  /** Null only when all 999 numbers are in use; the reference still works. */
  approvalNumber: number | null;
  expiresAt: Date;
  card: string;
}

/** Nothing was filed: this card was already approved and filled on this site (#2743). */
export interface CardUseRequestHeld {
  filed: false;
  card: string;
  siteDomain: string;
  prior: PriorCardPurchase;
  /** The zone the principal reads dates in, for the caller to render `prior.approvedAt`. */
  timezone?: string;
}

/** Surface exposed to skills as `ctx.cardUse`. `decline` is for dismiss-action. */
export interface CardUseCapability {
  request(input: CardUseRequestInput, ctx: CardUseRequestContext): Promise<CardUseRequestResult>;
  confirm(requestId: string, via?: ApprovalVia, approvingConversationId?: string): Promise<CardUseConfirmResult>;
  decline(requestId: string, status?: 'denied' | 'expired' | 'failed', via?: ApprovalVia): Promise<void>;
}

/** approve-action refuses a card-use row the principal was never shown (#1358). */
export const UNSHOWN_CARD_USE_ERROR =
  "This card confirmation hasn't reached the principal yet; deliver it first.";

/** approve-action refuses a card-use row filed in the same turn (#1358). */
export const SAME_TURN_CARD_USE_ERROR =
  'The principal has to answer this confirmation themselves in a later message — ask them to reply "approve N" again or react 👍.';

/** approve-action refuses a card-use row when the message it answers predates the confirmation (#1358). */
export const PREDATING_CARD_USE_ERROR =
  'That message was sent before the confirmation reached the principal. Ask them to reply "approve N" again or react 👍.';

export const CARD_USE_CONTINUE_MESSAGE = 'Approved. Continue the checkout now in the same browser session.';
export const CARD_USE_EXPIRED_MESSAGE =
  'The approval came after the 30 minutes ran out, so no grant was written. Ask again with card-use-request if the principal still wants this purchase.';
export const CARD_USE_ALREADY_RESOLVED_MESSAGE = 'This card-use request was already resolved; nothing changed.';
export const CARD_USE_RESUME_FAILED_MESSAGE =
  'Approved and the grant is written, but the originating conversation could not be resumed. Tell the principal the card is approved and ask them to message you to continue the checkout.';
export const CARD_USE_APPROVED_RESUMING_MESSAGE =
  'Approved. The conversation that asked is being resumed to continue the checkout.';

export class CardUseService implements CardUseCapability {
  constructor(
    private readonly deps: {
      repo: CardUseRepo;
      secrets: Pick<SecretsService, 'getCardPublic'>;
      approvalTrigger: Pick<ApprovalTriggerService, 'request'>;
      bus: Pick<EventBus, 'publish'>;
      logger: Logger;
      /** The principal's saved timezone, falling back to the instance's. */
      principalTimezone?: () => string;
    },
  ) {}

  async request(input: CardUseRequestInput, ctx: CardUseRequestContext): Promise<CardUseRequestResult> {
    const { repo, secrets, approvalTrigger, bus, logger } = this.deps;
    const pub = await secrets.getCardPublic(input.secretName);
    if (!pub) throw new Error(`\`${input.secretName}\` is not a saved card.`);
    const card = describeCard(pub.publicFields, pub.label);

    // A purchase that may already have gone through is not asked for again by default (#2743):
    // the agent is told about it and verifies the order first.
    const priors = (await repo.findRecentFilledPurchases({ secretName: input.secretName, siteUrl: input.siteUrl }))
      .filter((p) => sameAmount(p.amount, input.amount));
    const prior = priors[0];
    // Dates quoted to the principal use their saved timezone, not the instance's.
    const zone = this.deps.principalTimezone?.() ?? ctx.timezone;
    if (prior && input.repeatReason === undefined) {
      const siteDomain = registrableDomain(input.siteUrl) ?? input.siteUrl;
      logger.info({ priorRequestId: prior.id, siteDomain }, 'card-use: held a request for a card already used on this site');
      return { filed: false, card, siteDomain, prior, ...(zone ? { timezone: zone } : {}) };
    }
    // Only the conversation that drove the checkout saw the site decline it. Any matching payment
    // from another conversation may have gone through, so a retry claim can't cover it.
    const elsewhere = priors.find((p) => p.conversationId !== ctx.conversationId);
    if (input.repeatReason === 'retry_after_decline' && elsewhere) {
      // The handler logs this message, so it names no amount or channel id (a Signal id is a phone number).
      logger.info({ priorRequestId: elsewhere.id }, 'card-use: refused a retry_after_decline covering another conversation\'s payment');
      throw new Error(
        'retry_after_decline covers only a payment this conversation saw declined. A payment of this amount ' +
        'was approved in a different conversation and may have gone through. Check the order first; ' +
        'if the principal wants another purchase, ask with repeat_reason new_purchase.',
      );
    }

    const { id, siteDomain } = await repo.create({
      secretName: input.secretName,
      last4: pub.publicFields.last4,
      cardId: pub.cardId,
      siteUrl: input.siteUrl,
      conversationId: ctx.conversationId,
      taskId: ctx.taskEventId,
      amount: input.amount,
      purpose: input.purpose,
      origin: ctx.origin,
    });

    // Read just before filing, so it matches the row's own expiry to within the call.
    const expiresAt = new Date(Date.now() + CARD_USE_APPROVAL_TTL_MS);
    const filed = await approvalTrigger.request({
      toolName: CARD_USE_CONFIRM_TOOL,
      input: { request_id: id },
      // What the principal sees: the masked card, never the number.
      displayInput: {
        card, site: siteDomain, amount: input.amount, purpose: input.purpose,
        ...(prior && input.repeatReason ? { repeat: input.repeatReason } : {}),
      },
      actionRisk: 'critical',
      // The whole ask (#2744): first person, the facts, no "Curia wants to…". The closer is added
      // at delivery, once the channel is known.
      conversational: true,
      reason: cardUseAsk({
        amount: input.amount,
        site: siteDomain,
        card,
        purpose: input.purpose,
        ...(prior && input.repeatReason
          ? { repeatOf: { amount: prior.amount, when: paymentWhen(prior.approvedAt, zone, new Date()), reason: input.repeatReason } }
          : {}),
      }),
      expiresInMs: CARD_USE_APPROVAL_TTL_MS,
      taskId: ctx.taskEventId,
      conversationId: ctx.conversationId,
      ...(ctx.requesterUnverified === true ? { requesterUnverified: true } : {}),
      // Unused: the reason above replaces the score-based preamble.
      currentScore: 0,
      requiredScore: 90,
    });
    if (!filed.created) {
      // The input carries a fresh request id, so a duplicate means something is badly wrong.
      throw new Error('The card-use approval could not be filed.');
    }
    if (filed.approvalNumber === null) {
      logger.warn({ requestId: id }, 'card-use: approval has no number; the principal answers by reference');
    }
    try {
      await repo.setShortRef(id, filed.shortRef);

      await bus.publish('execution', createCardUseRequested({
        requestId: id,
        secretName: input.secretName,
        siteDomain,
        conversationId: ctx.conversationId,
        amount: input.amount,
        brand: pub.publicFields.brand,
        last4: pub.publicFields.last4,
        ...(pub.label ? { label: pub.label } : {}),
      }, ctx.taskEventId));
    } catch (err) {
      // Settle the request so approving the orphaned approval later returns already_resolved and writes no grant.
      try {
        await repo.decide(id, 'expired');
      } catch (settleErr) {
        logger.error({ err: settleErr, requestId: id }, 'card-use: could not settle a request whose filing failed');
      }
      throw err;
    }

    logger.info({ requestId: id, siteDomain, shortRef: filed.shortRef, repeatOf: prior?.id, repeatReason: input.repeatReason }, 'card-use: request filed');
    return {
      filed: true,
      shortRef: filed.shortRef,
      approvalNumber: filed.approvalNumber,
      expiresAt,
      card,
    };
  }

  async confirm(
    requestId: string,
    via?: ApprovalVia,
    approvingConversationId?: string,
  ): Promise<CardUseConfirmResult> {
    const { repo, logger } = this.deps;
    const row = await repo.get(requestId);
    if (!row) throw new Error('Unknown card-use request.');

    const outcome = await repo.approve(requestId);
    if (outcome === 'already_resolved') {
      return { outcome, resumed: false, message: CARD_USE_ALREADY_RESOLVED_MESSAGE };
    }

    // approve-action answered in the requesting conversation: its result tells the agent to
    // continue, so two turns never drive the same browser session.
    const inline = via === 'coordinator' && approvingConversationId !== undefined
      && approvingConversationId === row.conversationId;
    const resume = !inline;
    const published = await this.publishDecided(row, outcome, via, resume);
    const resumed = resume && published;
    logger.info({ requestId, outcome, via, resume }, 'card-use: confirmation processed');

    if (outcome === 'expired') {
      return { outcome, resumed, message: CARD_USE_EXPIRED_MESSAGE };
    }
    if (resume && !published) {
      return { outcome, resumed, message: CARD_USE_RESUME_FAILED_MESSAGE };
    }
    return {
      outcome,
      resumed,
      message: inline ? CARD_USE_CONTINUE_MESSAGE : CARD_USE_APPROVED_RESUMING_MESSAGE,
    };
  }

  /** Resolve a pending request as denied (default), expired, or failed (the principal approved
   *  but the replay broke), and resume the conversation. A failed request is stored as expired. */
  async decline(
    requestId: string,
    status: 'denied' | 'expired' | 'failed' = 'denied',
    via?: ApprovalVia,
  ): Promise<void> {
    const { repo, logger } = this.deps;
    const row = await repo.get(requestId);
    if (!row) {
      logger.warn({ requestId }, 'card-use: decline for an unknown request');
      return;
    }
    const changed = await repo.decide(requestId, status === 'failed' ? 'expired' : status);
    if (!changed) return;
    await this.publishDecided(row, status, via, true);
    logger.info({ requestId, status }, 'card-use: request declined');
  }

  /**
   * Settle requests the expiry sweep stranded: it expires the approval row first, so a failed
   * decline() there is never retried by the sweep itself. Returns how many were settled.
   */
  async reconcileExpired(): Promise<number> {
    const { repo, logger } = this.deps;
    let settled = 0;
    for (const requestId of await repo.findStrandedByExpiry()) {
      try {
        await this.decline(requestId, 'expired');
        settled += 1;
      } catch (err) {
        logger.error({ err, requestId }, 'card-use: could not settle a request stranded by expiry; will retry next sweep');
      }
    }
    return settled;
  }

  private async publishDecided(
    row: NonNullable<Awaited<ReturnType<CardUseRepo['get']>>>,
    decision: 'approved' | 'denied' | 'expired' | 'failed',
    via: ApprovalVia | undefined,
    resume: boolean,
  ): Promise<boolean> {
    // The resolution is already committed, so a failed publish can't undo it. Retry a few
    // times (a transient bus or database error is the likely cause), then log loudly: the
    // conversation will not be resumed.
    for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
      try {
        await this.deps.bus.publish('execution', createCardUseDecided({
          requestId: row.id,
          secretName: row.secretName,
          siteDomain: row.siteDomain,
          conversationId: row.conversationId,
          decision,
          ...(via ? { via } : {}),
          resume,
          origin: row.origin,
          purpose: row.purpose,
        }, row.taskId));
        return true;
      } catch (err) {
        const last = attempt === PUBLISH_ATTEMPTS;
        this.deps.logger[last ? 'error' : 'warn'](
          { err, requestId: row.id, decision, attempt },
          last
            ? 'card-use: failed to publish card_use.decided; the conversation is not resumed'
            : 'card-use: card_use.decided publish failed; retrying',
        );
        if (!last) await new Promise((resolve) => setTimeout(resolve, PUBLISH_RETRY_DELAY_MS * attempt));
      }
    }
    return false;
  }
}
