import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OutboundGateway } from '../../../src/skills/outbound-gateway.js';
import {
  OutboundQueueFullError,
  OutboundQueueRepo,
} from '../../../src/skills/outbound-queue-repo.js';
import { createLogger } from '../../../src/logger.js';
import type { ContactService } from '../../../src/contacts/contact-service.js';
import type { OutboundContentFilter } from '../../../src/dispatch/outbound-filter.js';
import type { EventBus } from '../../../src/bus/bus.js';
import type { SignalRpcClient } from '../../../src/channels/signal/signal-rpc-client.js';
import { createChannelReconnect } from '../../../src/bus/events.js';

function createMocks() {
  const logger = createLogger('error');
  const contactService = {
    resolveByChannelIdentity: vi.fn().mockResolvedValue(null),
  } as unknown as ContactService;
  const contentFilter = {
    check: vi.fn().mockResolvedValue({ passed: true, findings: [] }),
  } as unknown as OutboundContentFilter;
  const bus = {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(),
  } as unknown as EventBus;
  return { logger, contactService, contentFilter, bus };
}

describe('OutboundQueueRepo (#1380)', () => {
  it('rejects enqueue when the per-channel cap is reached', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // advisory lock
        .mockResolvedValueOnce({ rowCount: 0 }) // deleteExpired
        .mockResolvedValueOnce({ rows: [{ count: '100' }] }) // count
        .mockResolvedValueOnce({}), // ROLLBACK
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(),
    };
    const repo = new OutboundQueueRepo(pool as never, { maxPerChannel: 100 });
    await expect(
      repo.enqueue({ channel: 'signal', recipient: '+15555550100', message: 'hi' }),
    ).rejects.toBeInstanceOf(OutboundQueueFullError);
    expect(client.release).toHaveBeenCalled();
  });

  it('inserts a row when under the cap', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // lock
        .mockResolvedValueOnce({ rowCount: 0 }) // delete
        .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // count
        .mockResolvedValueOnce({ rows: [{ id: 'queue-1' }] }) // insert
        .mockResolvedValueOnce({}), // COMMIT
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(),
    };
    const repo = new OutboundQueueRepo(pool as never, { maxPerChannel: 100, ttlHours: 24 });
    const result = await repo.enqueue({
      channel: 'signal',
      recipient: '+15555550100',
      message: 'queued',
    });
    expect(result).toEqual({ id: 'queue-1' });
    expect(client.release).toHaveBeenCalled();
  });

  it('stores the approval id with the row and hands it back, stripped from the payload', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // lock
        .mockResolvedValueOnce({ rowCount: 0 }) // delete
        .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // count
        .mockResolvedValueOnce({ rows: [{ id: 'queue-1' }] }) // insert
        .mockResolvedValueOnce({}), // COMMIT
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client), query: vi.fn() };
    const repo = new OutboundQueueRepo(pool as never, { maxPerChannel: 100 });
    await repo.enqueue(
      { channel: 'signal', recipient: '+15555550100', message: 'ask' },
      { systemNotification: true, approvalActionLogId: 7 },
    );
    const insert = client.query.mock.calls[4]!;
    const stored = JSON.parse((insert[1] as unknown[])[2] as string) as Record<string, unknown>;
    expect(stored['__approvalActionLogId']).toBe(7);

    // Read it back the way listPending does: the id is returned, the markers are not in the payload.
    pool.query
      .mockResolvedValueOnce({ rowCount: 0 }) // deleteExpired
      .mockResolvedValueOnce({
        rows: [{ id: 'queue-1', channel: 'signal', recipient: '+15555550100', payload: stored, enqueued_at: new Date(), expires_at: new Date() }],
      });
    const [row] = await repo.listPending('signal');
    expect(row!.approvalActionLogId).toBe(7);
    expect(row!.systemNotification).toBe(true);
    expect(row!.payload).toEqual({ channel: 'signal', recipient: '+15555550100', message: 'ask' });
  });
});

describe('OutboundGateway queue (#1380)', () => {
  let mocks: ReturnType<typeof createMocks>;

  beforeEach(() => {
    mocks = createMocks();
  });

  it('queues a Signal send when the RPC client is disconnected', async () => {
    const signalClient = {
      send: vi.fn(),
      isConnected: vi.fn().mockReturnValue(false),
    };
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-1' }),
      listPending: vi.fn(),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      signalClient: signalClient as unknown as SignalRpcClient,
      signalPhoneNumber: '+15555550000',
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['signal', () => signalClient.isConnected()]]),
    });

    const result = await gateway.send({
      channel: 'signal',
      recipient: '+15555550100',
      message: 'hello while down',
    });

    expect(result.success).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.messageId).toBe('q-1');
    expect(signalClient.send).not.toHaveBeenCalled();
    expect(outboundQueue.enqueue).toHaveBeenCalledOnce();
  });

  it('queues a Slack send when Socket Mode is disconnected', async () => {
    const slackClient = {
      postMessage: vi.fn(),
      isConnected: vi.fn().mockReturnValue(false),
    };
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-slack' }),
      listPending: vi.fn(),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      slackClient: slackClient as never,
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['slack', () => slackClient.isConnected()]]),
    });

    const result = await gateway.send({
      channel: 'slack',
      slackChannelId: 'D123',
      message: 'hello while slack down',
    });

    expect(result.success).toBe(true);
    expect(result.queued).toBe(true);
    expect(slackClient.postMessage).not.toHaveBeenCalled();
    expect(outboundQueue.enqueue).toHaveBeenCalledOnce();
  });

  it('queues an SMS send on a transient Telnyx failure and schedules retry', async () => {
    vi.useFakeTimers();
    const smsClient = {
      sendSms: vi.fn().mockRejectedValue(new Error('fetch failed')),
    };
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-sms' }),
      listPending: vi.fn().mockResolvedValue([]),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      smsClient: smsClient as never,
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['sms', () => true]]),
    });

    const result = await gateway.send({
      channel: 'sms',
      recipient: '+15555550100',
      message: 'hello while telnyx flaky',
    });

    expect(result.success).toBe(true);
    expect(result.queued).toBe(true);
    expect(outboundQueue.enqueue).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(outboundQueue.listPending).toHaveBeenCalledWith('sms');
    vi.useRealTimers();
  });

  it('does not queue SMS when the recipient opted out', async () => {
    const { TelnyxSendError } = await import('../../../src/channels/sms/sms-client.js');
    const { TELNYX_ERROR_OPTED_OUT } = await import('../../../src/channels/sms/types.js');
    const smsClient = {
      sendSms: vi.fn().mockRejectedValue(
        new TelnyxSendError('recipient opted out at carrier (STOP)', TELNYX_ERROR_OPTED_OUT),
      ),
    };
    const outboundQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn(),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      smsClient: smsClient as never,
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['sms', () => true]]),
    });

    const result = await gateway.send({
      channel: 'sms',
      recipient: '+15555550100',
      message: 'should not queue',
    });

    expect(result.success).toBe(false);
    expect(result.queued).toBeUndefined();
    expect(outboundQueue.enqueue).not.toHaveBeenCalled();
  });

  it('queues an email send on a transient Nylas failure', async () => {
    vi.useFakeTimers();
    const nylasClient = {
      sendMessage: vi.fn().mockRejectedValue(new Error('fetch failed')),
    };
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-email' }),
      listPending: vi.fn().mockResolvedValue([]),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      nylasClients: new Map([['curia', nylasClient as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    const result = await gateway.send({
      channel: 'email',
      to: 'ceo@example.com',
      subject: 'hi',
      body: 'hello while nylas flaky',
    });

    expect(result.success).toBe(true);
    expect(result.queued).toBe(true);
    expect(outboundQueue.enqueue).toHaveBeenCalledOnce();
    // No recipientSource: a queued send that did not opt in stays the default (#2071).
    expect(outboundQueue.enqueue.mock.calls[0]![0]).not.toHaveProperty('recipientSource');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outboundQueue.listPending).toHaveBeenCalledWith('email');
    vi.useRealTimers();
  });

  it('does not queue email on auth/grant failures', async () => {
    const nylasClient = {
      sendMessage: vi.fn().mockRejectedValue(new Error('HTTP 401 unauthorized: invalid grant')),
    };
    const outboundQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn(),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      nylasClients: new Map([['curia', nylasClient as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    const result = await gateway.send({
      channel: 'email',
      to: 'ceo@example.com',
      subject: 'hi',
      body: 'should not queue',
    });

    expect(result.success).toBe(false);
    expect(result.queued).toBeUndefined();
    expect(outboundQueue.enqueue).not.toHaveBeenCalled();
  });

  it('keeps email-reply provenance on a queued payload and applies it on flush (#2071)', async () => {
    vi.useFakeTimers();
    const nylasClient = {
      sendMessage: vi.fn().mockRejectedValue(new Error('fetch failed')),
    };
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-reply' }),
      listPending: vi.fn().mockResolvedValue([]),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };
    const gateway = new OutboundGateway({
      nylasClients: new Map([['curia', nylasClient as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    try {
      const queued = await gateway.send(
        {
          channel: 'email',
          to: 'alice@example.com',
          subject: 'Re: Venue',
          body: 'The 14th works.',
          replyToMessageId: 'msg-1',
        },
        { recipientSource: 'email_participant' },
      );
      expect(queued.queued).toBe(true);
      expect(outboundQueue.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'alice@example.com',
          recipientSource: 'email_participant',
        }),
        // A correspondence send, not a system notice (#2710): the recipient is recorded.
        { systemNotification: false },
      );
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }

    const contactService = {
      resolveByChannelIdentity: vi.fn().mockResolvedValue(null),
      createContact: vi.fn().mockResolvedValue({ id: 'reply-contact' }),
      linkIdentity: vi.fn().mockResolvedValue(undefined),
      findLikelyDuplicates: vi.fn().mockResolvedValue({ taken: [], candidates: [] }),
    };
    const flushNylas = { sendMessage: vi.fn().mockResolvedValue({ id: 'sent-reply' }) };
    const flushQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue([{
        id: 'q-reply',
        channel: 'email',
        recipient: 'alice@example.com',
        payload: {
          channel: 'email' as const,
          to: 'alice@example.com',
          subject: 'Re: Venue',
          body: 'The 14th works.',
          replyToMessageId: 'msg-1',
          recipientSource: 'email_participant',
        },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      }]),
      deleteByIds: vi.fn().mockResolvedValue(1),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };
    const flushGateway = new OutboundGateway({
      nylasClients: new Map([['curia', flushNylas as never]]),
      contactService: contactService as unknown as ContactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: flushQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    const flushed = await flushGateway.flushChannel('email');
    expect(flushed).toEqual({ flushed: 1, skipped: false });
    expect(contactService.createContact).toHaveBeenCalledWith(expect.objectContaining({
      source: 'email_participant',
      tier: 'known',
    }));
    expect(contactService.linkIdentity).toHaveBeenCalledWith(expect.objectContaining({
      source: 'email_participant',
      channelIdentifier: 'alice@example.com',
    }));
    // The stored field is provenance, not a Nylas option.
    const sent = flushNylas.sendMessage.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('recipientSource');
    expect(sent).not.toHaveProperty('recipientDisplayName');
  });

  // Prompt trim PR 6: the signature is decided at send() and rides on the request, so a
  // flush days later signs with what was decided then, not with whatever persona is live.
  it('keeps the email signature on a queued payload and renders it on flush', async () => {
    vi.useFakeTimers();
    const outboundQueue = {
      enqueue: vi.fn().mockResolvedValue({ id: 'q-sig' }),
      listPending: vi.fn().mockResolvedValue([]),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };
    const gateway = new OutboundGateway({
      nylasClients: new Map([['curia', { sendMessage: vi.fn().mockRejectedValue(new Error('fetch failed')) } as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
      agentPersona: { displayName: 'Alex Curia', title: 'Digital EA', emailSignature: 'Alex Curia\nDigital EA' },
    });
    try {
      const queued = await gateway.send({ channel: 'email', to: 'alice@example.com', subject: 'Venue', body: 'The 14th works.' });
      expect(queued.queued).toBe(true);
      expect(outboundQueue.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ signature: 'Alex Curia\nDigital EA' }),
        { systemNotification: false },
      );
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }

    const flushNylas = { sendMessage: vi.fn().mockResolvedValue({ id: 'sent-sig' }) };
    const flushGateway = new OutboundGateway({
      nylasClients: new Map([['curia', flushNylas as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: {
        enqueue: vi.fn(),
        listPending: vi.fn().mockResolvedValue([{
          id: 'q-sig',
          channel: 'email',
          recipient: 'alice@example.com',
          payload: { channel: 'email' as const, to: 'alice@example.com', subject: 'Venue', body: 'The 14th works.', signature: 'Alex Curia\nDigital EA' },
          enqueuedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        }]),
        deleteByIds: vi.fn().mockResolvedValue(1),
        deleteExpired: vi.fn(),
        countPending: vi.fn(),
      } as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });
    expect(await flushGateway.flushChannel('email')).toEqual({ flushed: 1, skipped: false });
    const sent = flushNylas.sendMessage.mock.calls[0]![0] as { body: string };
    expect(sent.body).toContain('Alex Curia<br>\nDigital EA');
    expect(sent).not.toHaveProperty('signature');
  });

  it('fails closed when a queued payload names a source other than email_participant (#2071)', async () => {
    const contactService = {
      resolveByChannelIdentity: vi.fn().mockResolvedValue(null),
      createContact: vi.fn().mockResolvedValue({ id: 'reply-contact' }),
      linkIdentity: vi.fn().mockResolvedValue(undefined),
      findLikelyDuplicates: vi.fn(),
    };
    const flushNylas = { sendMessage: vi.fn().mockResolvedValue({ id: 'sent-reply' }) };
    const flushQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue([{
        id: 'q-reply',
        channel: 'email',
        recipient: 'alice@example.com',
        payload: {
          channel: 'email' as const,
          to: 'alice@example.com',
          subject: 'Re: Venue',
          body: 'The 14th works.',
          recipientSource: 'ceo_stated',
          recipientDisplayName: 'Alice',
        },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      }]),
      deleteByIds: vi.fn().mockResolvedValue(1),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };
    const flushGateway = new OutboundGateway({
      nylasClients: new Map([['curia', flushNylas as never]]),
      contactService: contactService as unknown as ContactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: flushQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    await flushGateway.flushChannel('email');
    expect(contactService.createContact).toHaveBeenCalledWith(expect.objectContaining({
      source: 'outbound_recipient',
    }));
    expect(contactService.findLikelyDuplicates).not.toHaveBeenCalled();
  });

  it('flushes queued Signal messages incrementally (delete after each success)', async () => {
    const signalClient = {
      send: vi.fn().mockResolvedValue('ts-1'),
      isConnected: vi.fn().mockReturnValue(true),
    };
    const rows = [
      {
        id: 'a',
        channel: 'signal',
        recipient: '+15555550100',
        payload: { channel: 'signal' as const, recipient: '+15555550100', message: 'one' },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        id: 'b',
        channel: 'signal',
        recipient: '+15555550100',
        payload: { channel: 'signal' as const, recipient: '+15555550100', message: 'two' },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    ];
    const outboundQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue(rows),
      deleteByIds: vi.fn().mockResolvedValue(1),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      signalClient: signalClient as unknown as SignalRpcClient,
      signalPhoneNumber: '+15555550000',
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['signal', () => signalClient.isConnected()]]),
    });

    const flushed = await gateway.flushChannel('signal');
    expect(flushed).toEqual({ flushed: 2, skipped: false });
    expect(signalClient.send).toHaveBeenCalledTimes(2);
    expect(outboundQueue.deleteByIds).toHaveBeenNthCalledWith(1, ['a']);
    expect(outboundQueue.deleteByIds).toHaveBeenNthCalledWith(2, ['b']);
  });

  it('binds a queued approval to the provider message before the delivered event (#2744)', async () => {
    const signalClient = {
      send: vi.fn().mockResolvedValue('ts-card'),
      isConnected: vi.fn().mockReturnValue(true),
    };
    const bindDeliveryMessage = vi.fn().mockResolvedValue(true);
    const bus = { publish: vi.fn().mockResolvedValue(undefined), subscribe: vi.fn() };
    const gateway = new OutboundGateway({
      signalClient: signalClient as unknown as SignalRpcClient,
      signalPhoneNumber: '+15555550000',
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: bus as unknown as EventBus,
      logger: mocks.logger,
      actionLogRepo: { bindDeliveryMessage } as never,
      outboundQueue: {
        enqueue: vi.fn(),
        listPending: vi.fn().mockResolvedValue([{
          id: 'q-card',
          channel: 'signal',
          recipient: '+15555550100',
          payload: { channel: 'signal' as const, recipient: '+15555550100', message: 'The checkout is ready to go.' },
          approvalActionLogId: 7,
          systemNotification: true,
          enqueuedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        }]),
        deleteByIds: vi.fn().mockResolvedValue(1),
        deleteExpired: vi.fn(),
        countPending: vi.fn(),
      } as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['signal', () => true]]),
    });

    // Hold the binding open: the delivered event must not be published until it settles.
    let finishBinding!: (v: boolean) => void;
    bindDeliveryMessage.mockReturnValueOnce(new Promise<boolean>((resolve) => { finishBinding = resolve; }));

    const flushing = gateway.flushChannel('signal');
    await vi.waitFor(() => expect(bindDeliveryMessage).toHaveBeenCalledWith(7, 'signal', 'ts-card'));
    expect(bus.publish).not.toHaveBeenCalled();
    finishBinding(true);

    await expect(flushing).resolves.toEqual({ flushed: 1, skipped: false });
    expect(signalClient.send).toHaveBeenCalledWith(expect.not.objectContaining({ __approvalActionLogId: 7 }));
    expect(bus.publish).toHaveBeenCalled();
  });

  it('binds a queued approval email to its thread after the flush (#2744)', async () => {
    const bindDeliveryMessage = vi.fn().mockResolvedValue(true);
    const gateway = new OutboundGateway({
      nylasClients: new Map([['curia', { sendMessage: vi.fn().mockResolvedValue({ id: 'm-1', threadId: 'thread-9' }) } as never]]),
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      actionLogRepo: { bindDeliveryMessage } as never,
      outboundQueue: {
        enqueue: vi.fn(),
        listPending: vi.fn().mockResolvedValue([{
          id: 'q-mail',
          channel: 'email',
          recipient: 'principal@example.com',
          payload: { channel: 'email' as const, to: 'principal@example.com', subject: 'Approval', body: 'The checkout is ready.' },
          approvalActionLogId: 8,
          systemNotification: true,
          enqueuedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        }]),
        deleteByIds: vi.fn().mockResolvedValue(1),
        deleteExpired: vi.fn(),
        countPending: vi.fn(),
      } as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['email', () => true]]),
    });

    await expect(gateway.flushChannel('email')).resolves.toEqual({ flushed: 1, skipped: false });
    expect(bindDeliveryMessage).toHaveBeenCalledWith(8, 'email-thread', 'thread-9');
  });

  it('deletes successful rows then stops so they are not re-sent', async () => {
    const signalClient = {
      send: vi.fn()
        .mockResolvedValueOnce('ts-1')
        .mockRejectedValueOnce(new Error('still flaky')),
      isConnected: vi.fn().mockReturnValue(true),
    };
    const rows = [
      {
        id: 'a',
        channel: 'signal',
        recipient: '+15555550100',
        payload: { channel: 'signal' as const, recipient: '+15555550100', message: 'one' },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        id: 'b',
        channel: 'signal',
        recipient: '+15555550100',
        payload: { channel: 'signal' as const, recipient: '+15555550100', message: 'two' },
        enqueuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    ];
    const outboundQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue(rows),
      deleteByIds: vi.fn().mockResolvedValue(1),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };

    const gateway = new OutboundGateway({
      signalClient: signalClient as unknown as SignalRpcClient,
      signalPhoneNumber: '+15555550000',
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus: mocks.bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['signal', () => signalClient.isConnected()]]),
    });

    const flushed = await gateway.flushChannel('signal');
    expect(flushed.flushed).toBe(1);
    expect(outboundQueue.deleteByIds).toHaveBeenCalledTimes(1);
    expect(outboundQueue.deleteByIds).toHaveBeenCalledWith(['a']);
  });

  it('start() flushes on channel.reconnect', async () => {
    const signalClient = {
      send: vi.fn().mockResolvedValue('ts-1'),
      isConnected: vi.fn().mockReturnValue(true),
    };
    const outboundQueue = {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue([]),
      deleteByIds: vi.fn(),
      deleteExpired: vi.fn(),
      countPending: vi.fn(),
    };
    const subscribers = new Map<string, (e: unknown) => void>();
    const bus = {
      publish: vi.fn(),
      subscribe: vi.fn((type: string, _layer: string, handler: (e: unknown) => void) => {
        subscribers.set(type, handler);
      }),
    } as unknown as EventBus;

    const gateway = new OutboundGateway({
      signalClient: signalClient as unknown as SignalRpcClient,
      signalPhoneNumber: '+15555550000',
      contactService: mocks.contactService,
      contentFilter: mocks.contentFilter,
      bus,
      logger: mocks.logger,
      outboundQueue: outboundQueue as unknown as OutboundQueueRepo,
      outboundQueueReadiness: new Map([['signal', () => signalClient.isConnected()]]),
    });
    gateway.start();

    const handler = subscribers.get('channel.reconnect');
    expect(handler).toBeTypeOf('function');
    handler!(createChannelReconnect({ channel: 'signal' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(outboundQueue.listPending).toHaveBeenCalledWith('signal');
  });
});
