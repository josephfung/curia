// A relayed SMS reply the provider refuses (#2575): wired end to end through the real bus, SMS
// adapter, outbound gateway and dispatcher-relay, with only the Telnyx client and the
// gateway's lookups stubbed.
import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { EventBus } from '../../../src/bus/bus.js';
import { createOutboundMessage, type BusEvent } from '../../../src/bus/events.js';
import { SmsAdapter } from '../../../src/channels/sms/sms-adapter.js';
import { TelnyxSendError, type SmsClient } from '../../../src/channels/sms/sms-client.js';
import { SmsWebhookBridge } from '../../../src/channels/sms/webhook-bridge.js';
import { OutboundGateway } from '../../../src/skills/outbound-gateway.js';
import { OutboundQueueFullError, type OutboundQueueRepo } from '../../../src/skills/outbound-queue-repo.js';
import { createLogger } from '../../../src/logger.js';
import { DispatcherRelayHandler } from '../../../skills/dispatcher-relay/handler.js';
import type { ContactService } from '../../../src/contacts/contact-service.js';
import type { OutboundContentFilter } from '../../../src/dispatch/outbound-filter.js';
import type { ToolContext } from '../../../src/skills/types.js';

const DANA = '+14155551234';
const CONVERSATION = `sms:${DANA}`;

async function setup(sendSms: SmsClient['sendSms'], fullQueue = false) {
  const bus = new EventBus(createLogger('error'));
  const published: BusEvent[] = [];
  for (const type of ['outbound.delivered', 'outbound.failed', 'principal.report'] as const) {
    bus.subscribe(type, 'system', async (event) => { published.push(event); });
  }
  const contactService = {
    resolveByChannelIdentity: vi.fn().mockResolvedValue(null),
    ensureChannelContact: vi.fn().mockResolvedValue({ contactId: 'c1', tier: 'unknown', created: false }),
  } as unknown as ContactService;
  const enqueue = vi.fn().mockRejectedValue(new OutboundQueueFullError('sms', 100));
  const gateway = new OutboundGateway({
    smsClient: { sendSms } as unknown as SmsClient,
    contactService,
    contentFilter: { check: vi.fn().mockResolvedValue({ passed: true, findings: [] }) } as unknown as OutboundContentFilter,
    bus,
    logger: createLogger('error'),
    ...(fullQueue
      ? {
        outboundQueue: {
          enqueue,
        } as unknown as OutboundQueueRepo,
        outboundQueueReadiness: new Map([['sms', () => true]]),
      }
      : {}),
  });
  const adapter = new SmsAdapter({
    bus,
    logger: pino({ level: 'silent' }),
    client: { fromNumber: '+14155550000', webhookPublicKey: 'unused', sendSms } as unknown as SmsClient,
    outboundGateway: gateway,
    contactService,
    webhookBridge: new SmsWebhookBridge(),
  });
  await adapter.start();
  return { bus, published, enqueue };
}

function relay(bus: EventBus) {
  return new DispatcherRelayHandler().execute({
    input: { channelId: 'sms', to: DANA, body: 'Thursday at 3 works.', conversationId: CONVERSATION },
    taskEventId: 'task-approve',
    humanApproved: true,
    bus,
    log: pino({ level: 'silent' }),
  } as unknown as ToolContext);
}

const mobileOnly = () => Promise.reject(
  new TelnyxSendError(`Mobile-only setting is active but the destination ${DANA} is not mobile`, 40021),
);

describe('a relayed SMS reply the provider refuses (#2575)', () => {
  it('audits the failure and reports it as not sent on an approved relay', async () => {
    const { bus, published } = await setup(vi.fn(mobileOnly));

    const result = await relay(bus);

    // approve-action returns this as reExecutionResult: the coordinator is told it did not go out.
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/^Not sent on sms: /);
      expect(result.error).toContain('Mobile-only setting is active');
    }
    expect(published.some((e) => e.type === 'outbound.delivered')).toBe(false);
    const failed = published.find((e) => e.type === 'outbound.failed');
    expect(failed?.type === 'outbound.failed' && failed.payload).toMatchObject({
      channel: 'sms',
      recipientId: DANA,
      conversationId: CONVERSATION,
      taskEventId: 'task-approve',
    });
    // The provider echoed the number back: the audit row carries it scrubbed.
    expect(failed?.type === 'outbound.failed' && failed.payload.reason).not.toContain(DANA);
    expect(failed?.parentEventId).toBeDefined();
    // The approving turn reports it, so no digest item as well.
    expect(published.some((e) => e.type === 'principal.report')).toBe(false);
  });

  it('reports delivered only once the provider accepted the send', async () => {
    const { bus } = await setup(vi.fn().mockResolvedValue({ messageId: 'msg-1' }));

    const result = await relay(bus);

    expect(result.success && result.data).toMatchObject({ delivered: true, to: DANA });
  });

  it('does not report a send that timed out as failed: it may have been delivered', async () => {
    const { bus, published } = await setup(vi.fn(() => Promise.reject(new Error('Telnyx request timed out'))));

    const result = await relay(bus);

    expect(published.some((e) => e.type === 'outbound.failed')).toBe(false);
    expect(published.some((e) => e.type === 'principal.report')).toBe(false);
    expect(result.success ? '' : result.error).not.toMatch(/^Not sent/);
  });

  it('keeps a timed-out send unconfirmed when the outbound queue is full too', async () => {
    // Status 408 makes the failure queueable, so the send really reaches the (full) queue.
    const timedOut = Object.assign(new Error('Telnyx request timed out'), { status: 408 });
    const { bus, published, enqueue } = await setup(vi.fn(() => Promise.reject(timedOut)), true);

    const result = await relay(bus);

    expect(enqueue).toHaveBeenCalled();
    expect(published.some((e) => e.type === 'outbound.failed')).toBe(false);
    expect(published.some((e) => e.type === 'principal.report')).toBe(false);
    expect(result.success ? '' : result.error).not.toMatch(/^Not sent/);
  });

  it('still reports a definite failure when the queue is full', async () => {
    const { bus, published } = await setup(vi.fn(() => Promise.reject(new Error('ECONNREFUSED'))), true);

    const result = await relay(bus);

    expect(published.some((e) => e.type === 'outbound.failed')).toBe(true);
    expect(result.success ? '' : result.error).toMatch(/^Not sent on sms: /);
  });

  it('does not report a send the provider accepted without a message id as failed', async () => {
    const { bus, published } = await setup(vi.fn(
      () => Promise.reject(new TelnyxSendError('Telnyx send succeeded but response lacked data.id')),
    ));

    const result = await relay(bus);

    expect(published.some((e) => e.type === 'outbound.failed')).toBe(false);
    expect(published.some((e) => e.type === 'principal.report')).toBe(false);
    expect(result.success ? '' : result.error).not.toMatch(/^Not sent/);
  });

  it('does not report a Signal send accepted without a timestamp as failed', async () => {
    const { bus, published } = await setup(vi.fn());
    const gateway = new OutboundGateway({
      contactService: {} as unknown as ContactService,
      contentFilter: {} as unknown as OutboundContentFilter,
      bus,
      logger: createLogger('error'),
    });

    await (gateway as unknown as {
      publishFailed(p: { channel: 'signal'; recipientId: string; reason: string }, o?: object): Promise<void>;
    }).publishFailed({
      channel: 'signal',
      recipientId: '+15551230000',
      reason: 'Send failed: signal-cli send: response missing timestamp',
    });

    expect(published.some((e) => e.type === 'outbound.failed')).toBe(false);
    expect(published.some((e) => e.type === 'principal.report')).toBe(false);
  });

  it('caps the reason by code point, so an emoji at the cut leaves it well formed', async () => {
    // The 'Send failed: ' prefix is 13 characters, so the emoji's surrogate pair straddles a UTF-16 cut at 300.
    const text = `${'a'.repeat(286)}😀 tail`;
    const { bus, published } = await setup(vi.fn(() => Promise.reject(new TelnyxSendError(text, 40021))));

    await relay(bus);

    const failed = published.find((e) => e.type === 'outbound.failed');
    const reason = failed?.type === 'outbound.failed' ? failed.payload.reason : '';
    expect(reason).toContain('😀');
    expect(reason).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(Array.from(reason).length).toBeLessThanOrEqual(300);
  });

  it.each([
    ['Send failed: Nylas error on grant 11111111-2222-3333-4444-555555555555', 'the email provider refused the send'],
    ['Draft send failed: grant 11111111-2222-3333-4444-555555555555 invalid', 'the email provider refused the send'],
    ["Email client not configured for account: ops", "Email client not configured for account: ops"],
    ['Attachment error: Failed to read file:///tmp/att/secret-plan.pdf (secret-plan.pdf)', 'An attachment could not be read. Reattach the file and try again.'],
  ])('describes an email failure %j without the grant id, keeping local reasons', async (raw, expected) => {
    const { bus, published } = await setup(vi.fn());
    const gateway = new OutboundGateway({
      contactService: {} as unknown as ContactService,
      contentFilter: {} as unknown as OutboundContentFilter,
      bus,
      logger: createLogger('error'),
    });

    await (gateway as unknown as {
      publishFailed(p: { channel: 'email'; recipientId: string; reason: string }, o?: object): Promise<void>;
    }).publishFailed({ channel: 'email', recipientId: 'a@example.com', reason: raw });

    const failed = published.find((e) => e.type === 'outbound.failed');
    expect(failed?.type === 'outbound.failed' && failed.payload.reason).toBe(expected);
  });

  it('puts an unapproved relayed reply\'s failure in the principal\'s digest', async () => {
    const { bus, published } = await setup(vi.fn(mobileOnly));

    await bus.publish('dispatch', createOutboundMessage({
      conversationId: CONVERSATION,
      channelId: 'sms',
      content: 'Thursday at 3 works.',
      recipientId: DANA,
      taskEventId: 'task-reply',
      parentEventId: 'task-reply',
    }));

    expect(published.some((e) => e.type === 'outbound.failed')).toBe(true);
    const report = published.find((e) => e.type === 'principal.report');
    expect(report?.type === 'principal.report' && report.payload).toMatchObject({
      source: 'relay_failed',
      urgency: 'digest',
      conversationId: CONVERSATION,
    });
    expect(report?.type === 'principal.report' && report.payload.summary).toContain('did not go out');
  });
});
