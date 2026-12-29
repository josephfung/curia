// handler.ts — ceo-inbox-draft-delete: delete a draft Curia made that is no longer needed (#3010).
//
// Only Curia's own drafts, and only while they are still as Curia left them. A draft Curia did not
// create is the principal's, and one the principal changed since Curia last wrote it has become
// theirs: both are refused. Without this tool an obsolete draft was renamed and left in Drafts,
// still addressed and one click from being sent.
//
// Who wrote the draft comes from the audit log (DraftProvenance), as for the send review. Every
// doubt (no audit log, a failed read, no write on record, a missing date) refuses the delete.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { locateInMailbox, mailboxFields } from '../../../_shared/principal-mailbox-client.js';
import { draftProvenanceFor } from '../../../_shared/draft-listing.js';
import { grantSafeErrorFields } from '../../../../src/principal-mailboxes/error-fields.js';
import { draftNotFoundError, nylasStatus } from '../../../../src/channels/email/nylas-message-id.js';
import { CURIA_WRITE_SKEW_SEC } from '../../../../src/skills/principal-send/autonomous-limits.js';
import type { NylasDraftFull } from '../../../_shared/ceo-nylas-client.js';

const TOOL = 'ceo-inbox-draft-delete';
const NOT_DELETED = 'The draft was not deleted.';

export const NOT_CURIA_DRAFT =
  `There is no record that Curia created this draft, so it is the principal's to keep or delete. ${NOT_DELETED} ` +
  'Tell the principal if it looks obsolete.';
export const CHANGED_SINCE_CURIA =
  `The draft changed after Curia last wrote it, so the principal may have edited it. ${NOT_DELETED} ` +
  'Tell the principal it is no longer needed instead.';
const PROVENANCE_UNREADABLE = `Could not confirm that Curia created this draft. ${NOT_DELETED}`;

export class CeoInboxDraftDeleteHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const rawDraftId = ctx.input?.['draft_id'];
    const draftId = typeof rawDraftId === 'string' ? rawDraftId.trim() : '';
    if (!draftId) return { success: false, error: 'Missing required input: draft_id (string)' };

    if (!ctx.auditLogRepo) {
      ctx.log.error({ draftId }, `${TOOL}: no auditLogRepo — cannot tell who wrote the draft`);
      return { success: false, error: PROVENANCE_UNREADABLE };
    }

    const picked = await locateInMailbox(ctx, ctx.input, TOOL, 'draft', draftId);
    if (!picked.ok) return { success: false, error: picked.error, ...(picked.errorType ? { errorType: picked.errorType } : {}) };
    const { client, mailbox } = picked.at;

    const ref = { mailbox: mailbox.id, draftId };
    const provenance = draftProvenanceFor(ctx, ctx.auditLogRepo, { strict: true });
    let lastWrite: Date | null;
    try {
      if (!(await provenance.createdByCuria([ref])).size) {
        ctx.log.info({ draftId, mailboxId: mailbox.id }, `${TOOL}: not a Curia draft — refused`);
        return { success: false, error: NOT_CURIA_DRAFT, errorType: 'POLICY_HOLD' };
      }
      lastWrite = await provenance.lastCuriaWrite(ref);
    } catch (err) {
      ctx.log.warn({ err, draftId }, `${TOOL}: draft provenance unreadable — refused`);
      return { success: false, error: PROVENANCE_UNREADABLE };
    }

    // Read the draft only now, after the audit lookups, so an edit the principal saves while they
    // ran is seen by the date check below and not deleted. What is left is the gap between this
    // read and the DELETE.
    let draft: NylasDraftFull;
    try {
      draft = await client.getDraft(draftId);
    } catch (err) {
      ctx.log.error({ ...grantSafeErrorFields(err), draftId }, `${TOOL}: reading the draft failed`);
      if (nylasStatus(err) === 404) return { success: false, error: draftNotFoundError(draftId), errorType: 'NOT_FOUND' };
      return { success: false, error: `Failed to read the draft. ${NOT_DELETED}` };
    }

    // draft.date is the draft's last change, in Unix seconds. A missing date (the client reads it
    // as 0) or write time leaves nothing to compare: refuse. A later Curia edit counts as Curia's
    // write even when the principal changed another field before it: draft-edit can already
    // overwrite any field, so this gate adds no new way to lose the principal's text.
    const lastWriteSec = lastWrite === null ? Number.NaN : lastWrite.getTime() / 1000;
    if (!Number.isFinite(draft.date) || draft.date <= 0 || !Number.isFinite(lastWriteSec)
      || draft.date > lastWriteSec + CURIA_WRITE_SKEW_SEC) {
      ctx.log.info({ draftId, draftDate: draft.date, lastWriteSec }, `${TOOL}: draft changed since Curia wrote it — refused`);
      return { success: false, error: CHANGED_SINCE_CURIA, errorType: 'POLICY_HOLD' };
    }

    try {
      await client.deleteDraft(draftId);
    } catch (err) {
      // Gone already (the principal deleted or sent it meanwhile): the goal holds.
      if (nylasStatus(err) !== 404) {
        ctx.log.error({ ...grantSafeErrorFields(err), draftId }, `${TOOL}: delete failed`);
        const status = nylasStatus(err);
        const refused = status !== undefined && status >= 400 && status < 500;
        return {
          success: false,
          error: refused
            ? `Failed to delete the draft. ${NOT_DELETED}`
            : 'Failed to delete the draft; it may or may not be gone. ceo-inbox-list with folder DRAFTS shows whether it is still there.',
        };
      }
      ctx.log.info({ draftId }, `${TOOL}: draft was already gone`);
    }

    ctx.log.info({ draftId, mailboxId: mailbox.id }, `${TOOL}: deleted Curia draft`);
    return { success: true, data: { draft_id: draftId, deleted: true, subject: draft.subject, ...mailboxFields(mailbox) } };
  }
}
