import { describe, it, expect, vi } from 'vitest';
import { EmailCreateFolderHandler } from '../../../skills/mailbox/tools/email-create-folder/handler.js';
import type { ToolContext } from '../../../src/skills/types.js';
import { UnknownEmailAccountError } from '../../../src/skills/outbound-gateway.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });

function makeCtx(input: Record<string, unknown>, overrides?: Partial<ToolContext>): ToolContext {
  return { toolName: 'email-create-folder', toolVersion: '1.0.0', input, secret: () => { throw new Error('no secrets'); }, log: logger, ...overrides };
}

describe('EmailCreateFolderHandler', () => {
  const handler = new EmailCreateFolderHandler();

  it('returns failure when name is missing', async () => {
    const result = await handler.execute(makeCtx({}));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('name');
  });

  it('returns failure when name is not a string', async () => {
    const result = await handler.execute(makeCtx({ name: 42 }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('name');
  });

  it('returns failure when name is empty after trimming', async () => {
    const result = await handler.execute(makeCtx({ name: '   ' }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('name');
  });

  it('returns failure when outboundGateway is not configured', async () => {
    const result = await handler.execute(makeCtx({ name: 'SECURITY' }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('outboundGateway');
  });

  it('creates a folder successfully', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockResolvedValue({ id: 'folder-new', name: 'SECURITY' }),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { id: string; name: string };
      expect(data.id).toBe('folder-new');
      expect(data.name).toBe('SECURITY');
    }
    expect(gateway.createEmailFolder).toHaveBeenCalledWith('SECURITY', undefined);
  });

  it('passes accountId when account is provided', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockResolvedValue({ id: 'f1', name: 'TEST' }),
    };
    await handler.execute(
      makeCtx({ name: 'TEST', account: 'curia' }, { outboundGateway: gateway as never }),
    );
    expect(gateway.createEmailFolder).toHaveBeenCalledWith('TEST', 'curia');
  });

  it('trims whitespace from name', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockResolvedValue({ id: 'f1', name: 'SECURITY' }),
    };
    await handler.execute(
      makeCtx({ name: '  SECURITY  ' }, { outboundGateway: gateway as never }),
    );
    expect(gateway.createEmailFolder).toHaveBeenCalledWith('SECURITY', undefined);
  });

  it('returns failure when gateway throws', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockRejectedValue(new Error('Nylas 409')),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('the outcome is unknown');
  });

  it('does not advise a blind retry after a 5xx on create', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockRejectedValue(Object.assign(new Error('bad gateway'), { statusCode: 502 })),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('list the folders');
      expect(result.error).not.toContain('retry in a moment');
    }
  });

  it('gives a fixed reason from the HTTP status, without a grant id', async () => {
    const grant = '0b8f6a52-1c3d-4e7a-9a41-2f5d8c7e6b10';
    const gateway = {
      createEmailFolder: vi.fn().mockRejectedValue(Object.assign(new Error(`grant ${grant} not found`), { statusCode: 404 })),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('could not find');
      expect(result.error).not.toContain(grant);
    }
  });

  it('names the configured accounts when account is unknown (#2823)', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockRejectedValue(new UnknownEmailAccountError('dana', ['curia', 'joseph'])),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY', account: 'dana' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe("unknown account 'dana'; available: [curia, joseph]");
  });

  it('reports a configuration error, not an unknown outcome, when no account is configured', async () => {
    const gateway = {
      createEmailFolder: vi.fn().mockRejectedValue(new UnknownEmailAccountError(undefined, [])),
    };
    const result = await handler.execute(
      makeCtx({ name: 'SECURITY' }, { outboundGateway: gateway as never }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe('no email account is configured');
      expect(result.error).not.toContain('outcome is unknown');
    }
  });
});
