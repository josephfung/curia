// handler.ts — email-create-folder skill implementation.
//
// Creates a new folder/label in an email account via OutboundGateway.
// For Gmail, this creates a user-defined label.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { providerFailureReason } from '../../../_shared/provider-failure.js';
import { UnknownEmailAccountError } from '../../../../src/skills/outbound-gateway.js';

export class EmailCreateFolderHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const { name: rawName, account } = ctx.input as {
      name?: string;
      account?: string;
    };

    const name = typeof rawName === 'string' ? rawName.trim() : undefined;

    if (!name) {
      return { success: false, error: 'Missing required input: name (string)' };
    }

    if (!ctx.outboundGateway) {
      return {
        success: false,
        error: 'email-create-folder requires outboundGateway (capabilities: ["outboundGateway"])',
      };
    }

    const trimmedAccount = typeof account === 'string' ? account.trim() : '';
    const accountId = trimmedAccount.length > 0 ? trimmedAccount : undefined;

    ctx.log.info({ name, accountId }, 'Creating email folder');

    try {
      const folder = await ctx.outboundGateway.createEmailFolder(name, accountId);

      ctx.log.info({ folderId: folder.id, name: folder.name, accountId }, 'Email folder created');
      return {
        success: true,
        data: { id: folder.id, name: folder.name },
      };
    } catch (err) {
      // A misspelled mailbox name is actionable: say which accounts exist.
      if (err instanceof UnknownEmailAccountError) {
        ctx.log.warn({ name, accountId }, 'email-create-folder: unknown account');
        return { success: false, error: err.message };
      }
      ctx.log.error({ ...grantSafeErrorFields(err), name, accountId }, 'email-create-folder: failed to create folder');
      return { success: false, error: `Failed to create folder: ${providerFailureReason(err, { write: true })}` };
    }
  }
}
