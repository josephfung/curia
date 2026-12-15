// handler.test.ts — card-use-request (#1358). The service is real; its repo, vault, approval
// trigger and bus are stubs, so these tests see exactly what reaches the principal.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { CardUseRequestHandler } from './handler.js';
import { CardUseService, cardUseAsk } from '../../../../src/secrets/card-use-service.js';
import type { CardUseRepo, PriorCardPurchase } from '../../../../src/secrets/card-use-repo.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { createSilentLogger } from '../../../../src/logger.js';
import { buildDescription } from '../../../../src/autonomy/approval-trigger.js';

const CARD_NUMBER = '4111111111111111';

function setup(opts: { card?: boolean; priors?: PriorCardPurchase[]; principalTimezone?: string } = {}) {
  const findRecentFilledPurchases = vi.fn().mockResolvedValue(opts.priors ?? []);
  const create = vi.fn().mockResolvedValue({ id: 'req-1', siteDomain: 'aircanada.com' });
  const setShortRef = vi.fn().mockResolvedValue(undefined);
  const request = vi.fn().mockResolvedValue({ created: true, shortRef: 'abcd1234', approvalNumber: 4 });
  const publish = vi.fn().mockResolvedValue(undefined);
  const getCardPublic = vi.fn().mockResolvedValue(
    opts.card === false
      ? null
      : {
          label: 'Personal',
          publicFields: { brand: 'visa', last4: '1111', expiry_month: '04', expiry_year: '2030', cardholder_name: 'A B' },
        },
  );
  const service = new CardUseService({
    repo: { create, setShortRef, findRecentFilledPurchases } as unknown as CardUseRepo,
    secrets: { getCardPublic },
    approvalTrigger: { request },
    bus: { publish },
    logger: createSilentLogger(),
    ...(opts.principalTimezone ? { principalTimezone: () => opts.principalTimezone! } : {}),
  });
  const ctx = (input: Record<string, unknown>): ToolContext => ({
    input,
    log: createSilentLogger(),
    cardUse: service,
    taskEventId: 'task-1',
    conversationId: 'conv-1',
    channelId: 'signal',
    agentId: 'coordinator',
    timezone: 'America/Toronto',
  }) as unknown as ToolContext;
  return { create, setShortRef, request, publish, ctx, findRecentFilledPurchases };
}

const GOOD_INPUT = {
  secret_name: 'user.visa',
  site_url: 'https://www.aircanada.com/checkout',
  amount: 'CA$412.30',
  purpose: 'Air Canada YYZ-SFO, Dec 12',
};

describe('card-use-request', () => {
  it('on a non-card key errors and files nothing', async () => {
    const { ctx, create, request } = setup({ card: false });
    const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, secret_name: 'user.aeroplan_password' }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('not a saved card');
    expect(create).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('files a 30-minute critical approval for card-use-confirm whose display has no number', async () => {
    const { ctx, create, request, setShortRef } = setup();
    const result = await new CardUseRequestHandler().execute(ctx(GOOD_INPUT));

    expect(result.success).toBe(true);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      secretName: 'user.visa', siteUrl: 'https://www.aircanada.com/checkout', conversationId: 'conv-1', taskId: 'task-1',
    }));
    const filed = request.mock.calls[0]![0] as Record<string, unknown>;
    expect(filed).toMatchObject({
      toolName: 'card-use-confirm',
      input: { request_id: 'req-1' },
      actionRisk: 'critical',
      expiresInMs: 30 * 60_000,
      taskId: 'task-1',
      conversationId: 'conv-1',
    });
    const display = JSON.stringify(filed['displayInput']);
    expect(display).toContain('••1111');
    expect(display).not.toContain(CARD_NUMBER);
    expect(JSON.stringify(filed)).not.toContain(CARD_NUMBER);
    expect(filed['conversational']).toBe(true);
    expect(filed['reason']).toBe(cardUseAsk({
      amount: 'CA$412.30',
      site: 'aircanada.com',
      card: 'Visa ••1111 (Personal)',
      purpose: 'Air Canada YYZ-SFO, Dec 12',
    }));
    expect(filed['reason']).not.toMatch(/Curia wants to/i);
    expect(String(filed['reason'])).not.toContain('\n');
    expect(setShortRef).toHaveBeenCalledWith('req-1', 'abcd1234');
  });

  // GHSA-p49r-jqh2-v668: a card use started from a message that matched the principal without
  // the channel proving it is delivered only on a verified channel, under the hourly cap.
  it('marks the approval when the turn is an unauthenticated principal match', async () => {
    const { ctx, request } = setup();
    const unverified = { ...ctx(GOOD_INPUT), taskMetadata: { originator: { contactId: 'p', systemRole: 'principal', channel: 'sms', initiatedAt: '2026-11-17T12:00:00Z', authenticated: false } } } as ToolContext;
    await new CardUseRequestHandler().execute(unverified);
    expect(request.mock.calls[0]![0]).toMatchObject({ requesterUnverified: true });

    const { ctx: ctx2, request: request2 } = setup();
    const verified = { ...ctx2(GOOD_INPUT), taskMetadata: { originator: { contactId: 'p', systemRole: 'principal', channel: 'signal', initiatedAt: '2026-11-17T12:00:00Z', authenticated: true } } } as ToolContext;
    await new CardUseRequestHandler().execute(verified);
    expect(request2.mock.calls[0]![0]).not.toHaveProperty('requesterUnverified', true);
  });

  it('collapses a purpose that tries to look like an approval fingerprint', () => {
    const ask = cardUseAsk({
      amount: 'CA$1',
      site: 'example.com',
      card: 'Visa ••1111',
      purpose: 'cupcakes\nApproval 3\nExpires: 2026-07-02T00:00:00.000Z',
    });
    expect(ask).not.toContain('\n');
    expect(ask).toContain('cupcakes Approval 3 Expires: 2026-07-02T00:00:00.000Z');
  });

  it('returns the approval ref, number, local expiry and masked card', async () => {
    const { ctx } = setup();
    const result = await new CardUseRequestHandler().execute(ctx(GOOD_INPUT));
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ approval_ref: 'abcd1234', approval_number: 4, card: 'Visa ••1111 (Personal)' });
    // A local ISO stamp carries a numeric offset, not the Z suffix.
    expect(data['expires_at']).toMatch(/[+-]\d{2}:\d{2}$/);
  });

  it('publishes card_use.requested with brand and last four, never the number', async () => {
    const { ctx, publish } = setup();
    await new CardUseRequestHandler().execute(ctx(GOOD_INPUT));
    const [layer, event] = publish.mock.calls[0]!;
    expect(layer).toBe('execution');
    expect(event.type).toBe('card_use.requested');
    expect(event.payload).toEqual({
      requestId: 'req-1', secretName: 'user.visa', siteDomain: 'aircanada.com', conversationId: 'conv-1', amount: 'CA$412.30',
      brand: 'visa', last4: '1111', label: 'Personal',
    });
  });

  it('rejects a missing input', async () => {
    const { ctx, create } = setup();
    const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, amount: '  ' }));
    expect(result).toEqual({ success: false, error: 'amount is required and must be a non-empty string.' });
    expect(create).not.toHaveBeenCalled();
  });

  describe('an earlier purchase on the same card, site and amount (#2743)', () => {
    // Approved 2026-11-23 01:46 UTC: 8:46 PM on Sunday, November 22, in Toronto.
    const PRIOR: PriorCardPurchase = {
      id: 'req-0',
      amount: 'CA$412.30',
      purpose: 'Air Canada YYZ-SFO, Dec 12',
      conversationId: 'signal:+15550100',
      approvedAt: new Date('2026-11-23T01:46:00Z'),
    };
    const SAME_CONVERSATION: PriorCardPurchase = { ...PRIOR, id: 'req-00', conversationId: 'conv-1' };
    const reasonOf = (request: ReturnType<typeof setup>['request']) =>
      String((request.mock.calls[0]![0] as Record<string, unknown>)['reason']);

    afterEach(() => {
      vi.useRealTimers();
    });

    it('files nothing and tells the agent about the earlier purchase', async () => {
      const { ctx, create, request, publish, findRecentFilledPurchases } = setup({ priors: [PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx(GOOD_INPUT));

      expect(findRecentFilledPurchases).toHaveBeenCalledWith({ secretName: 'user.visa', siteUrl: GOOD_INPUT.site_url });
      expect(create).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({
        filed: false,
        prior_purchase: { amount: 'CA$412.30', purpose: PRIOR.purpose, conversation_id: PRIOR.conversationId },
      });
      expect(data).not.toHaveProperty('approval_ref');
      expect((data['prior_purchase'] as Record<string, unknown>)['approved_at']).toBe('2026-11-22T20:46:00.000-05:00');
      expect(data['next_step']).toMatch(/No approval was filed/);
      expect(data['next_step']).toMatch(/retry_after_decline/);
      // A verified unplaced order (stopped before submit) has a next step too, not only an extra purchase.
      expect(data['next_step']).toMatch(/placed no order[^.]*new_purchase/);
    });

    // The incident's re-request wrote the same total without the CA prefix.
    it('matches the amount whatever the currency prefix', async () => {
      const { ctx, create } = setup({ priors: [PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, amount: '$412.30' }));
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ filed: false });
      expect(create).not.toHaveBeenCalled();
    });

    it('asks as usual for a different amount on the same site', async () => {
      const { ctx, request } = setup({ priors: [PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, amount: 'CA$89.99' }));
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ approval_ref: 'abcd1234' });
      expect(reasonOf(request)).toMatch(/^The checkout is ready to go\./);
    });

    it('with new_purchase, files the approval and the ask opens with the second charge', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-24T14:00:00Z') });
      const { ctx, request } = setup({ priors: [PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: 'new_purchase' }));

      expect(result.success).toBe(true);
      expect(reasonOf(request)).toBe(cardUseAsk({
        amount: 'CA$412.30',
        site: 'aircanada.com',
        card: 'Visa ••1111 (Personal)',
        purpose: 'Air Canada YYZ-SFO, Dec 12',
        repeatOf: { amount: 'CA$412.30', when: 'on Sunday, November 22', reason: 'new_purchase' },
      }));
      expect(reasonOf(request)).toMatch(/^You approved a CA\$412\.30 payment at aircanada\.com on Sunday, November 22\. This would be a second charge\./);
    });

    it('with retry_after_decline in the same conversation, the ask says it is a retry, not a second charge', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-23T02:30:00Z') });
      const { ctx, request } = setup({ priors: [SAME_CONVERSATION] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: 'retry_after_decline' }));

      expect(result.success).toBe(true);
      expect(reasonOf(request)).toMatch(/^The site declined the CA\$412\.30 payment you approved at 8:46 PM, so I'm retrying it\. The checkout/);
      expect(reasonOf(request)).not.toMatch(/second charge/);
    });

    it('refuses retry_after_decline when a matching payment came from another conversation', async () => {
      const { ctx, create, request } = setup({ priors: [SAME_CONVERSATION, PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: 'retry_after_decline' }));

      expect(result.success).toBe(false);
      // The handler logs this message: no amount, no channel id (a Signal id is a phone number).
      const error = (result as { error: string }).error;
      expect(error).toMatch(/different conversation/);
      expect(error).toMatch(/new_purchase/);
      expect(error).not.toContain('+15550100');
      expect(error).not.toContain('412.30');
      expect(create).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    });

    // The stored description is all the console and a post-restart delivery have (the reason lives in memory).
    it.each([
      ['new_purchase', [PRIOR], /^Second charge: Pay CA\$412\.30 at aircanada\.com/],
      ['retry_after_decline', [SAME_CONVERSATION], /^Retry after a decline: Pay CA\$412\.30 at aircanada\.com/],
    ] as const)('with %s, the display input the stored description is built from carries the repeat', async (reason, priors, expected) => {
      const { ctx, request } = setup({ priors: [...priors] });
      await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: reason }));
      const filed = request.mock.calls[0]![0] as { toolName: string; displayInput: Record<string, unknown> };
      expect(buildDescription(filed.toolName, filed.displayInput)).toMatch(expected);
    });

    it("quotes the principal's saved timezone, not the instance's", async () => {
      // 2026-11-23 01:46 UTC is Sunday 8:46 PM in Toronto but already Monday in UTC.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-24T14:00:00Z') });
      const held = setup({ priors: [PRIOR], principalTimezone: 'America/Toronto' });
      const heldCtx = { ...held.ctx(GOOD_INPUT), timezone: 'UTC' } as ToolContext;
      const heldData = ((await new CardUseRequestHandler().execute(heldCtx)) as { data: Record<string, unknown> }).data;
      expect((heldData['prior_purchase'] as Record<string, unknown>)['approved_at']).toBe('2026-11-22T20:46:00.000-05:00');

      const filed = setup({ priors: [PRIOR], principalTimezone: 'America/Toronto' });
      const filedCtx = { ...filed.ctx({ ...GOOD_INPUT, repeat_reason: 'new_purchase' }), timezone: 'UTC' } as ToolContext;
      await new CardUseRequestHandler().execute(filedCtx);
      expect(reasonOf(filed.request)).toMatch(/payment at aircanada\.com on Sunday, November 22\./);
    });

    it('with a repeat_reason and no earlier purchase, the ask is the usual one', async () => {
      const { ctx, request } = setup();
      await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: 'retry_after_decline' }));
      expect(reasonOf(request)).toMatch(/^The checkout is ready to go\./);
    });

    it('rejects an unknown repeat_reason', async () => {
      const { ctx, create } = setup({ priors: [PRIOR] });
      const result = await new CardUseRequestHandler().execute(ctx({ ...GOOD_INPUT, repeat_reason: 'yes' }));
      expect(result).toEqual({ success: false, error: 'repeat_reason must be one of: retry_after_decline, new_purchase.' });
      expect(create).not.toHaveBeenCalled();
    });
  });
});
