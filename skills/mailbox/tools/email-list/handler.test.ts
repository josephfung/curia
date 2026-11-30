// handler.test.ts — unit tests for email-list skill.

import { describe, it, expect, vi } from 'vitest';
import { EmailListHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { createSilentLogger } from '../../../../src/logger.js';
import { UnsupportedDraftsFilterError, type NylasMessage } from '../../../../src/channels/email/nylas-client.js';
import { UnknownEmailAccountError } from '../../../../src/skills/outbound-gateway.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeMessage(overrides?: Partial<NylasMessage>): NylasMessage {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    subject: 'Test Subject',
    from: [{ email: 'sender@example.com', name: 'Sender' }],
    to: [{ email: 'curia@example.com', name: 'Curia' }],
    cc: [],
    bcc: [],
    body: '<p>Hello</p>',
    snippet: 'Hello preview',
    date: 1711900800,
    unread: true,
    folders: ['INBOX'],
    attachments: [],
    ...overrides,
  };
}

function makeMockGateway(messages: NylasMessage[] = [makeMessage()]) {
  return {
    listEmailMessages: vi.fn().mockResolvedValue(messages),
  } as unknown as ToolContext['outboundGateway'];
}

function makeCtx(overrides?: Partial<ToolContext>): ToolContext {
  return {
    input: {},
    secret: () => { throw new Error('no secret in test'); },
    log: createSilentLogger(),
    outboundGateway: makeMockGateway(),
    taskMetadata: {},
    taskEventId: undefined,
    ...overrides,
  } as ToolContext;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EmailListHandler — missing capabilities', () => {
  it('returns error when outboundGateway is missing', async () => {
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: undefined }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('outboundGateway');
  });
});

describe('EmailListHandler — attachment metadata', () => {
  it('returns attachmentCount: 0 and hasAttachments: false when no attachments', async () => {
    const msg = makeMessage({ attachments: [] });
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: makeMockGateway([msg]) }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    const messages = data.messages as Array<Record<string, unknown>>;
    expect(messages[0]!.attachmentCount).toBe(0);
    expect(messages[0]!.hasAttachments).toBe(false);
  });

  it('returns attachmentCount: 2 and hasAttachments: true when 2 attachments present', async () => {
    const msg = makeMessage({
      attachments: [
        { id: 'att-1', filename: 'report.pdf', contentType: 'application/pdf', size: 1024 },
        { id: 'att-2', filename: 'photo.jpg', contentType: 'image/jpeg', size: 2048 },
      ],
    });
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: makeMockGateway([msg]) }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    const messages = data.messages as Array<Record<string, unknown>>;
    expect(messages[0]!.attachmentCount).toBe(2);
    expect(messages[0]!.hasAttachments).toBe(true);
  });

  it('returns count matching the number of messages', async () => {
    const msgs = [makeMessage({ id: 'msg-1' }), makeMessage({ id: 'msg-2' })];
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: makeMockGateway(msgs) }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data.count).toBe(2);
  });
});

describe('EmailListHandler — standard message fields', () => {
  it('includes standard summary fields in each message', async () => {
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx());

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    const messages = data.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({
      id: 'msg-1',
      threadId: 'thread-1',
      subject: 'Test Subject',
      snippet: 'Hello preview',
      unread: true,
      folders: ['INBOX'],
    });
  });
});

describe('EmailListHandler — unread_only with search', () => {
  it('embeds is:unread into the search string when both search and unread_only are provided', async () => {
    const gateway = makeMockGateway();
    const handler = new EmailListHandler();
    await handler.execute(makeCtx({
      outboundGateway: gateway,
      input: { search: 'to:security@example.com', unread_only: true },
    }));
    const opts = (gateway!.listEmailMessages as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // unread_only should be embedded in the search string, not passed as a separate filter
    expect(opts.searchQueryNative).toBe('to:security@example.com is:unread');
    expect(opts.unread).toBeUndefined();
  });

  it('does not add is:unread when unread_only is false', async () => {
    const gateway = makeMockGateway();
    const handler = new EmailListHandler();
    await handler.execute(makeCtx({
      outboundGateway: gateway,
      input: { search: 'to:security@example.com', unread_only: false },
    }));
    const opts = (gateway!.listEmailMessages as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.searchQueryNative).toBe('to:security@example.com');
    expect(opts.unread).toBeUndefined();
  });

  it('uses native unread filter (not search string) when search is not set', async () => {
    const gateway = makeMockGateway();
    const handler = new EmailListHandler();
    await handler.execute(makeCtx({
      outboundGateway: gateway,
      input: { unread_only: true },
    }));
    const opts = (gateway!.listEmailMessages as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.unread).toBe(true);
    expect(opts.searchQueryNative).toBeUndefined();
  });
});

describe('EmailListHandler — error handling', () => {
  it('returns error when gateway throws', async () => {
    const gateway = {
      listEmailMessages: vi.fn().mockRejectedValue(new Error('API failure')),
    } as unknown as ToolContext['outboundGateway'];
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: gateway }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe('Failed to list messages: the call failed without a provider status');
  });

  it('maps the HTTP status to a fixed reason and drops a grant id from the message', async () => {
    const grant = '0b8f6a52-1c3d-4e7a-9a41-2f5d8c7e6b10';
    const rateLimited = Object.assign(new Error(`grant ${grant} rate limited`), { statusCode: 429 });
    const rejected = Object.assign(new Error(`invalid grant ${grant}`), { statusCode: 401 });
    for (const [err, reason] of [[rateLimited, 'rate limiting'], [rejected, 'rejected the mailbox credentials']] as const) {
      const gateway = {
        listEmailMessages: vi.fn().mockRejectedValue(err),
      } as unknown as ToolContext['outboundGateway'];
      const result = await new EmailListHandler().execute(makeCtx({ outboundGateway: gateway }));
      const error = (result as { error: string }).error;
      expect(error).toContain(reason);
      expect(error).not.toContain(grant);
    }
  });

  it('names the configured accounts when account is unknown (#2823)', async () => {
    const gateway = {
      listEmailMessages: vi.fn().mockRejectedValue(new UnknownEmailAccountError('dana', ['curia', 'joseph'])),
    } as unknown as ToolContext['outboundGateway'];
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: gateway, input: { account: 'dana' } }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe("unknown account 'dana'; available: [curia, joseph]");
  });

  it('tells the model which drafts filter to drop (#2262)', async () => {
    const gateway = {
      listEmailMessages: vi.fn().mockRejectedValue(new UnsupportedDraftsFilterError(['from'])),
    } as unknown as ToolContext['outboundGateway'];
    const handler = new EmailListHandler();
    const result = await handler.execute(makeCtx({
      outboundGateway: gateway,
      input: { folder: 'DRAFTS', from: 'alice@example.com' },
    }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/cannot filter by from/);
  });
});
