import { describe, it, expect, vi } from 'vitest';
import { DeliverApprovalHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { ApprovalDelivery, DeliverResult } from '../../../../src/autonomy/approval-delivery.js';
import { createSilentLogger } from '../../../../src/logger.js';

function makeCtx(input: Record<string, unknown>, result?: DeliverResult, throws = false): ToolContext {
  const deliver = throws ? vi.fn().mockRejectedValue(new Error('boom')) : vi.fn().mockResolvedValue(result);
  return {
    input,
    secret: () => { throw new Error('no secrets'); },
    log: createSilentLogger(),
    approvalDelivery: { deliver } as unknown as ApprovalDelivery,
  } as unknown as ToolContext;
}

const handler = new DeliverApprovalHandler();

describe('DeliverApprovalHandler', () => {
  it('delivers on the chosen channel', async () => {
    const ctx = makeCtx({ short_ref: 'abcd1234', channel: 'signal' }, { delivered: true, channel: 'signal' });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    expect(ctx.approvalDelivery!.deliver).toHaveBeenCalledWith('abcd1234', 'signal');
    expect((result as { data: string }).data).toMatch(/do not send reminders/i);
  });

  it('tells the coordinator to send nothing when the card ask is already in this chat (#2744)', async () => {
    const ctx = makeCtx(
      { short_ref: 'abcd1234', channel: 'signal' },
      { delivered: true, channel: 'signal', conversational: true },
    );
    ctx.channelId = 'signal';
    ctx.conversationId = 'signal:+15555550100';
    const result = await handler.execute(ctx);
    expect((result as { data: string }).data).toMatch(/exactly NO_REPLY/);
    expect((result as { data: string }).data).toMatch(/ask twice/);
  });

  it('is silent in a Slack DM but not in a Slack channel thread or a Signal group (#2744)', async () => {
    const cases: Array<['slack' | 'signal', string, boolean]> = [
      ['slack', 'slack:D0123ABC', true],
      ['slack', 'slack:C0123ABC:1700000000.000100', false],
      ['slack', 'slack:D0123ABC:1700000000.000100', false],
      ['signal', 'signal:group=abc', false],
    ];
    for (const [channel, conversationId, silent] of cases) {
      const ctx = makeCtx(
        { short_ref: 'abcd1234', channel },
        { delivered: true, channel, conversational: true },
      );
      ctx.channelId = channel;
      ctx.conversationId = conversationId;
      const data = ((await handler.execute(ctx)) as { data: string }).data;
      expect(/NO_REPLY/.test(data), conversationId).toBe(silent);
    }
  });

  it('allows one line when the card ask went to a different channel (#2744)', async () => {
    const ctx = makeCtx(
      { short_ref: 'abcd1234', channel: 'signal' },
      { delivered: true, channel: 'signal', conversational: true },
    );
    ctx.channelId = 'web';
    const result = await handler.execute(ctx);
    const data = (result as { data: string }).data;
    expect(data).toMatch(/one short line/i);
    expect(data).toMatch(/Do not restate the checkout/);
  });

  it('does not silence the turn when the card ask is only queued in this chat', async () => {
    const ctx = makeCtx(
      { short_ref: 'abcd1234', channel: 'signal' },
      { delivered: true, channel: 'signal', conversational: true, queued: true },
    );
    ctx.channelId = 'signal';
    ctx.conversationId = 'signal:+15555550100';
    const data = ((await handler.execute(ctx)) as { data: string }).data;
    expect(data).not.toMatch(/NO_REPLY/);
    expect(data).toMatch(/Queued for Signal/);
  });

  it('names the channels still available when a send fails, so the agent tries the next', async () => {
    const result = await handler.execute(makeCtx(
      { short_ref: 'abcd1234', channel: 'signal' },
      { delivered: false, reason: 'send_failed', available: ['slack', 'email'] },
    ));

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe('Signal delivery failed. Channels still available: slack, email.');
  });

  // GHSA-p49r-jqh2-v668: SMS cannot carry an approval, and an unverified request goes only to a
  // verified channel, at most a few an hour.
  it('refuses sms as a channel', async () => {
    const ctx = makeCtx({ short_ref: 'abcd1234', channel: 'sms' }, { delivered: true, channel: 'signal' });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe('channel must be one of: signal, web, slack, email');
    expect(ctx.approvalDelivery!.deliver).not.toHaveBeenCalled();
  });

  it('names the verified channels when an unverified request asks for email', async () => {
    const result = await handler.execute(makeCtx(
      { short_ref: 'abcd1234', channel: 'email' },
      { delivered: false, reason: 'verified_channel_required', available: ['signal', 'slack'] },
    ));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe(
      'This request came from a channel that cannot prove it was the principal, so it goes only to a verified channel. Channels available: signal, slack.',
    );
  });

  it('says a rate-limited approval waits in the digest and must not be retried', async () => {
    const result = await handler.execute(makeCtx(
      { short_ref: 'abcd1234', channel: 'signal' },
      { delivered: false, reason: 'rate_limited', available: [] },
    ));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe(
      'Too many unverified requests this hour, so approval abcd1234 waits in the console and the next digest. Do not try another channel. Tell the requester it is waiting for the principal.',
    );
  });

  it('says to stop when it was already delivered — one ping per approval', async () => {
    const result = await handler.execute(makeCtx(
      { short_ref: 'abcd1234', channel: 'email' },
      { delivered: false, reason: 'already_delivered', available: ['email'] },
    ));

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/already delivered.*do not send it again/i);
  });

  it('explains an unavailable channel and an unknown reference', async () => {
    const unavailable = await handler.execute(makeCtx(
      { short_ref: 'abcd1234', channel: 'slack' },
      { delivered: false, reason: 'channel_unavailable', available: ['email'] },
    ));
    expect((unavailable as { error: string }).error).toBe('The principal has no verified Slack identity. Channels available: email.');

    const unknown = await handler.execute(makeCtx(
      { short_ref: 'zzzz0000', channel: 'email' },
      { delivered: false, reason: 'not_found', available: ['email'] },
    ));
    expect((unknown as { error: string }).error).toMatch(/no pending approval.*zzzz0000/i);
  });

  it('validates its inputs and capability, and never throws', async () => {
    expect((await handler.execute(makeCtx({ channel: 'signal' }))).success).toBe(false);
    expect((await handler.execute(makeCtx({ short_ref: 'abcd1234', channel: 'pigeon' }))).success).toBe(false);
    expect((await handler.execute({ ...makeCtx({ short_ref: 'a', channel: 'email' }), approvalDelivery: undefined } as ToolContext)).success).toBe(false);
    expect((await handler.execute(makeCtx({ short_ref: 'abcd1234', channel: 'email' }, undefined, true))).success).toBe(false);
  });
});
