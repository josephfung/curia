// handler.test.ts — unit tests for email-download-attachment skill.

import { describe, it, expect, vi } from 'vitest';
import { EmailDownloadAttachmentHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { createSilentLogger } from '../../../../src/logger.js';
import type { NylasMessage } from '../../../../src/channels/email/nylas-client.js';
import {
  DMARC_REAL_ATTACHMENT_ID,
  DMARC_CORRUPTED_ATTACHMENT_ID,
  DMARC_FILENAME,
} from '../../../_shared/__fixtures__/resolve-attachment.js';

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
    snippet: 'Hello',
    date: 1711900800,
    unread: false,
    folders: ['INBOX'],
    attachments: [
      { id: 'att-1', filename: 'report.pdf', contentType: 'application/pdf', size: 4096 },
    ],
    ...overrides,
  };
}

interface GatewayOverrides {
  getEmailMessage?: ReturnType<typeof vi.fn>;
  downloadEmailAttachment?: ReturnType<typeof vi.fn>;
}

function makeMockGateway(overrides?: GatewayOverrides) {
  return {
    getEmailMessage: overrides?.getEmailMessage
      ?? vi.fn().mockResolvedValue(makeMessage()),
    downloadEmailAttachment: overrides?.downloadEmailAttachment
      ?? vi.fn().mockResolvedValue(Buffer.from('PDF content here')),
  } as unknown as ToolContext['outboundGateway'];
}

function makeCtx(overrides?: Partial<ToolContext>): ToolContext {
  return {
    input: { attachment_id: 'att-1', message_id: 'msg-1' },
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

describe('EmailDownloadAttachmentHandler — validation', () => {
  it('returns error when outboundGateway is missing', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({ outboundGateway: undefined }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('outboundGateway');
  });

  it('returns error when both attachment_id and filename are missing', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({ input: { message_id: 'msg-1' } }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/attachment_id or filename/);
    expect((result as { error: string }).error).toContain("filename='invoice.pdf' on message 'msg-1'");
  });

  it('returns error when attachment_id and filename are empty strings', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: '  ', filename: '  ', message_id: 'msg-1' },
    }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/attachment_id or filename/);
  });

  it('returns error when message_id is missing', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({ input: { attachment_id: 'att-1' } }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('message_id');
  });

  it('returns error when message_id is empty string', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({ input: { attachment_id: 'att-1', message_id: '  ' } }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('message_id');
  });
});

describe('EmailDownloadAttachmentHandler — attachment verification', () => {
  it('returns error listing attachments when ID misses on a multi-attachment message', async () => {
    const multi = makeMessage({
      attachments: [
        { id: 'att-1', filename: 'report.pdf', contentType: 'application/pdf', size: 4096 },
        { id: 'att-2', filename: 'photo.jpg', contentType: 'image/jpeg', size: 2048 },
      ],
    });
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: 'att-9', message_id: 'msg-1' },
      outboundGateway: makeMockGateway({ getEmailMessage: vi.fn().mockResolvedValue(multi) }),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('att-9');
    expect(error).toContain('msg-1');
    expect(error).toContain('report.pdf');
    expect(error).toContain('photo.jpg');
  });

  it('returns error when attachment size exceeds 10 MB limit', async () => {
    const oversizedMsg = makeMessage({
      attachments: [{
        id: 'att-big',
        filename: 'huge.zip',
        contentType: 'application/zip',
        // 11 MB — above the 10 MB limit
        size: 11 * 1024 * 1024,
      }],
    });
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: 'att-big', message_id: 'msg-1' },
      outboundGateway: makeMockGateway({ getEmailMessage: vi.fn().mockResolvedValue(oversizedMsg) }),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('11.0 MB');
    expect(error).toContain('10 MB');
  });

  it('returns error when getEmailMessage throws', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      outboundGateway: makeMockGateway({
        getEmailMessage: vi.fn().mockRejectedValue(new Error('Message not found')),
      }),
    }));
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('Failed to fetch message');
  });
});

describe('EmailDownloadAttachmentHandler — successful download', () => {
  it('returns base64 content, filename, content_type, and size on success', async () => {
    const content = Buffer.from('Hello PDF');
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      outboundGateway: makeMockGateway({
        downloadEmailAttachment: vi.fn().mockResolvedValue(content),
      }),
    }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data.content_base64).toBe(content.toString('base64'));
    expect(data.filename).toBe('report.pdf');
    expect(data.content_type).toBe('application/pdf');
    expect(data.size).toBe(content.length);
    expect(data.resolved_by).toBe('id');
  });

  it('downloads via sole_attachment for the 2026-10-24 corrupted ID fixture', async () => {
    const content = Buffer.from('PK\x03\x04dmarc');
    const msg = makeMessage({
      attachments: [{
        id: DMARC_REAL_ATTACHMENT_ID,
        filename: DMARC_FILENAME,
        contentType: 'application/zip',
        size: content.length,
      }],
    });
    const download = vi.fn().mockResolvedValue(content);
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: DMARC_CORRUPTED_ATTACHMENT_ID, message_id: 'msg-1' },
      outboundGateway: makeMockGateway({
        getEmailMessage: vi.fn().mockResolvedValue(msg),
        downloadEmailAttachment: download,
      }),
    }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data.resolved_by).toBe('sole_attachment');
    expect(data.filename).toBe(DMARC_FILENAME);
    expect(download).toHaveBeenCalledWith(DMARC_REAL_ATTACHMENT_ID, 'msg-1', undefined);
  });

  it('downloads via filename when ID is wrong on a multi-attachment message', async () => {
    const content = Buffer.from('wanted');
    const multi = makeMessage({
      attachments: [
        { id: 'att-a', filename: 'report.pdf', contentType: 'application/pdf', size: 100 },
        { id: 'att-b', filename: 'photo.jpg', contentType: 'image/jpeg', size: 200 },
      ],
    });
    const download = vi.fn().mockResolvedValue(content);
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: 'wrong', filename: 'report.pdf', message_id: 'msg-1' },
      outboundGateway: makeMockGateway({
        getEmailMessage: vi.fn().mockResolvedValue(multi),
        downloadEmailAttachment: download,
      }),
    }));

    expect(result.success).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data.resolved_by).toBe('filename');
    expect(data.filename).toBe('report.pdf');
    expect(download).toHaveBeenCalledWith('att-a', 'msg-1', undefined);
  });

  it('fails with listing when filename is ambiguous on a multi-attachment message', async () => {
    const multi = makeMessage({
      attachments: [
        { id: 'att-a', filename: 'dup.pdf', contentType: 'application/pdf', size: 100 },
        { id: 'att-b', filename: 'dup.pdf', contentType: 'application/pdf', size: 200 },
      ],
    });
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      input: { attachment_id: 'wrong', filename: 'dup.pdf', message_id: 'msg-1' },
      outboundGateway: makeMockGateway({ getEmailMessage: vi.fn().mockResolvedValue(multi) }),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toMatch(/matches 2 attachments/i);
    expect(error).toContain('att-a');
    expect(error).toContain('att-b');
  });

  it('returns error when downloadEmailAttachment throws', async () => {
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      outboundGateway: makeMockGateway({
        downloadEmailAttachment: vi.fn().mockRejectedValue(new Error('Network timeout')),
      }),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    // Error message must include the filename and the underlying error detail
    expect(error).toContain('report.pdf');
    expect(error).toContain('Network timeout');
  });

  it('returns error when actual download size exceeds 10 MB even though declared size was 0', async () => {
    // Simulates a provider that returns size: 0 in the attachment metadata (missing declared size),
    // allowing the pre-check to pass, but the actual downloaded bytes exceed the limit.
    const msgWithZeroSize = makeMessage({
      attachments: [{ id: 'att-1', filename: 'sneaky.bin', contentType: 'application/octet-stream', size: 0 }],
    });
    // Allocate a buffer just over 10 MB
    const oversizedBuffer = Buffer.alloc(10 * 1024 * 1024 + 1);
    const handler = new EmailDownloadAttachmentHandler();
    const result = await handler.execute(makeCtx({
      outboundGateway: makeMockGateway({
        getEmailMessage: vi.fn().mockResolvedValue(msgWithZeroSize),
        downloadEmailAttachment: vi.fn().mockResolvedValue(oversizedBuffer),
      }),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('sneaky.bin');
    expect(error).toContain('10 MB');
  });

  it('passes accountId to gateway methods when account is provided', async () => {
    const gateway = makeMockGateway();
    const handler = new EmailDownloadAttachmentHandler();
    await handler.execute(makeCtx({
      input: { attachment_id: 'att-1', message_id: 'msg-1', account: 'personal' },
      outboundGateway: gateway,
    }));
    expect(gateway!.getEmailMessage).toHaveBeenCalledWith('msg-1', 'personal');
    expect(gateway!.downloadEmailAttachment).toHaveBeenCalledWith('att-1', 'msg-1', 'personal');
  });

  it('passes undefined accountId when account is not provided', async () => {
    const gateway = makeMockGateway();
    const handler = new EmailDownloadAttachmentHandler();
    await handler.execute(makeCtx({ outboundGateway: gateway }));
    expect(gateway!.getEmailMessage).toHaveBeenCalledWith('msg-1', undefined);
    expect(gateway!.downloadEmailAttachment).toHaveBeenCalledWith('att-1', 'msg-1', undefined);
  });
});
