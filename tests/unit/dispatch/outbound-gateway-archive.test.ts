import { describe, it, expect, vi } from 'vitest';
import { OutboundGateway, UnknownEmailAccountError } from '../../../src/skills/outbound-gateway.js';
import type { NylasClient } from '../../../src/channels/email/nylas-client.js';
import type { ContactService } from '../../../src/contacts/contact-service.js';
import { EventBus } from '../../../src/bus/bus.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });

function makeGateway(nylasClients: Map<string, NylasClient>): OutboundGateway {
  const bus = new EventBus(logger);
  return new OutboundGateway({
    nylasClients,
    contactService: {} as ContactService,
    contentFilter: { check: vi.fn().mockResolvedValue({ passed: true, findings: [] }) } as never,
    bus,
    logger,
  });
}

function makeMockNylasClient(): NylasClient {
  return {
    archiveMessage: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn(),
    listMessages: vi.fn(),
    sendMessage: vi.fn(),
    createDraft: vi.fn(),
  } as unknown as NylasClient;
}

describe('OutboundGateway.archiveEmailMessage', () => {
  it('calls archiveMessage on the correct account client', async () => {
    const mockClient = makeMockNylasClient();
    const gateway = makeGateway(new Map([['joseph', mockClient]]));

    const result = await gateway.archiveEmailMessage('msg-1', 'joseph');

    expect(result.success).toBe(true);
    expect(mockClient.archiveMessage).toHaveBeenCalledWith('msg-1', undefined);
  });

  it('uses the primary client when accountId is omitted', async () => {
    const mockClient = makeMockNylasClient();
    const gateway = makeGateway(new Map([['curia', mockClient]]));

    const result = await gateway.archiveEmailMessage('msg-1');

    expect(result.success).toBe(true);
    expect(mockClient.archiveMessage).toHaveBeenCalledWith('msg-1', undefined);
  });

  it('returns failure when the accountId is not found in the map', async () => {
    const gateway = makeGateway(new Map([['curia', makeMockNylasClient()]]));

    const result = await gateway.archiveEmailMessage('msg-1', 'unknown-account');

    expect(result.success).toBe(false);
    expect(result.error).toBe("unknown account 'unknown-account'; available: [curia]");
  });

  it('returns failure when no clients are configured at all', async () => {
    const gateway = makeGateway(new Map());

    const result = await gateway.archiveEmailMessage('msg-1');

    expect(result.success).toBe(false);
  });

  it('returns failure when archiveMessage throws', async () => {
    const mockClient = makeMockNylasClient();
    (mockClient.archiveMessage as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Nylas 503'));
    const gateway = makeGateway(new Map([['joseph', mockClient]]));

    const result = await gateway.archiveEmailMessage('msg-1', 'joseph');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Archive failed');
  });
});

// #2823: the folder methods throw the same typed error as listEmailMessages, so
// the handlers can name the configured accounts instead of a bare failure.
describe('OutboundGateway folder methods — unknown account', () => {
  it('listEmailFolders throws UnknownEmailAccountError naming the configured accounts', async () => {
    const gateway = makeGateway(new Map([['curia', makeMockNylasClient()]]));

    await expect(gateway.listEmailFolders('dana')).rejects.toThrow(UnknownEmailAccountError);
    await expect(gateway.listEmailFolders('dana')).rejects.toThrow("unknown account 'dana'; available: [curia]");
  });

  it('createEmailFolder throws UnknownEmailAccountError naming the configured accounts', async () => {
    const gateway = makeGateway(new Map([['curia', makeMockNylasClient()]]));

    await expect(gateway.createEmailFolder('SECURITY', 'dana')).rejects.toThrow(UnknownEmailAccountError);
  });

  it('listEmailFolders with no clients configured throws a plain error', async () => {
    const gateway = makeGateway(new Map());

    const err = await gateway.listEmailFolders().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnknownEmailAccountError);
  });
});
