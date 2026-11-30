import { describe, it, expect, vi } from 'vitest';
import { EmailListFoldersHandler } from '../../../skills/mailbox/tools/email-list-folders/handler.js';
import type { ToolContext } from '../../../src/skills/types.js';
import { UnknownEmailAccountError } from '../../../src/skills/outbound-gateway.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });

function makeCtx(input: Record<string, unknown>, overrides?: Partial<ToolContext>): ToolContext {
  return { toolName: 'email-list-folders', toolVersion: '1.0.0', input, secret: () => { throw new Error('no secrets'); }, log: logger, ...overrides };
}

describe('EmailListFoldersHandler', () => {
  const handler = new EmailListFoldersHandler();

  it('returns failure when outboundGateway is not configured', async () => {
    const result = await handler.execute(makeCtx({}));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('outboundGateway');
  });

  it('lists folders successfully', async () => {
    const gateway = {
      listEmailFolders: vi.fn().mockResolvedValue([
        { id: 'f1', name: 'INBOX' },
        { id: 'f2', name: 'SECURITY' },
      ]),
    };
    const result = await handler.execute(
      makeCtx({}, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { folders: Array<{ id: string; name: string }>; count: number };
      expect(data.count).toBe(2);
      expect(data.folders).toEqual([
        { id: 'f1', name: 'INBOX' },
        { id: 'f2', name: 'SECURITY' },
      ]);
    }
    expect(gateway.listEmailFolders).toHaveBeenCalledWith(undefined);
  });

  it('passes accountId when account is provided', async () => {
    const gateway = { listEmailFolders: vi.fn().mockResolvedValue([]) };
    await handler.execute(
      makeCtx({ account: 'curia' }, { outboundGateway: gateway as never }),
    );
    expect(gateway.listEmailFolders).toHaveBeenCalledWith('curia');
  });

  it('passes undefined accountId when account is empty string', async () => {
    const gateway = { listEmailFolders: vi.fn().mockResolvedValue([]) };
    await handler.execute(
      makeCtx({ account: '' }, { outboundGateway: gateway as never }),
    );
    expect(gateway.listEmailFolders).toHaveBeenCalledWith(undefined);
  });

  it('returns failure when gateway throws', async () => {
    const gateway = { listEmailFolders: vi.fn().mockRejectedValue(new Error('Nylas 500')) };
    const result = await handler.execute(
      makeCtx({}, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('Failed to list folders: the call failed without a provider status');
  });

  it('gives a fixed reason from the HTTP status, without a grant id', async () => {
    const grant = '0b8f6a52-1c3d-4e7a-9a41-2f5d8c7e6b10';
    const gateway = {
      listEmailFolders: vi.fn().mockRejectedValue(Object.assign(new Error(`grant ${grant} unavailable`), { statusCode: 503 })),
    };
    const result = await handler.execute(
      makeCtx({}, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('unavailable; retry');
      expect(result.error).not.toContain(grant);
    }
  });

  it('names the configured accounts when account is unknown (#2823)', async () => {
    const gateway = {
      listEmailFolders: vi.fn().mockRejectedValue(new UnknownEmailAccountError('dana', ['curia', 'joseph'])),
    };
    const result = await handler.execute(
      makeCtx({ account: 'dana' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe("unknown account 'dana'; available: [curia, joseph]");
  });
});
