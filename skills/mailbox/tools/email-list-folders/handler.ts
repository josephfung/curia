// handler.ts — email-list-folders skill implementation.
//
// Lists all folders/labels in an email account via OutboundGateway.
// Read-only operation — no side effects.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { providerFailureReason } from '../../../_shared/provider-failure.js';
import { UnknownEmailAccountError } from '../../../../src/skills/outbound-gateway.js';

export class EmailListFoldersHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.outboundGateway) {
      return {
        success: false,
        error: 'email-list-folders requires outboundGateway (capabilities: ["outboundGateway"])',
      };
    }

    const { account } = ctx.input as { account?: string };
    const trimmedAccount = typeof account === 'string' ? account.trim() : '';
    const accountId = trimmedAccount.length > 0 ? trimmedAccount : undefined;

    ctx.log.info({ accountId }, 'Listing email folders');

    try {
      const folders = await ctx.outboundGateway.listEmailFolders(accountId);
      return {
        success: true,
        data: {
          folders: folders.map((f) => ({ id: f.id, name: f.name })),
          count: folders.length,
        },
      };
    } catch (err) {
      // A misspelled mailbox name is actionable: say which accounts exist.
      if (err instanceof UnknownEmailAccountError) {
        ctx.log.warn({ accountId }, 'email-list-folders: unknown account');
        return { success: false, error: err.message };
      }
      ctx.log.error({ ...grantSafeErrorFields(err), accountId }, 'email-list-folders: failed to list folders');
      return { success: false, error: `Failed to list folders: ${providerFailureReason(err)}` };
    }
  }
}
