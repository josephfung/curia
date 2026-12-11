// The inbox heartbeat's sent pass (#2960): observe the principal's Sent folder, then complete
// matched tasks, as two direct skill calls with no agent turn.
import type { Logger } from '../logger.js';
import type { ExecutionLayer } from '../skills/execution.js';
import type { ToolResult } from '../skills/types.js';
import { blankQuotedValues } from './inbox-heartbeat.js';

// System-layer caller, the shape the checkpoint processor uses: no human contact involved.
const SYSTEM_CALLER = { contactId: 'system', role: null, channel: 'system' } as const;

export function makeRunSentPass(
  executionLayer: Pick<ExecutionLayer, 'invoke'>,
  logger: Logger,
): (mailboxId: string) => Promise<{ ok: boolean; backfillActive: boolean }> {
  // A tool error string can quote a Nylas URL or grant id, so only its shape is logged (R20).
  const fail = (tool: string, mailboxId: string, result: Extract<ToolResult, { success: false }>) => {
    logger.error({ mailboxId, tool, errMessage: blankQuotedValues(String(result.error)) }, 'InboxHeartbeat: a sent-pass skill failed');
  };
  return async (mailboxId) => {
    const observed = await executionLayer.invoke('ceo-inbox-sent-observe', { mailbox: mailboxId }, SYSTEM_CALLER);
    if (!observed.success) {
      fail('ceo-inbox-sent-observe', mailboxId, observed);
      return { ok: false, backfillActive: false };
    }
    const data = observed.data as { backfill_active?: unknown } | undefined;
    const backfillActive = data?.backfill_active === true;
    const completed = await executionLayer.invoke('task-completion-from-sent', {}, SYSTEM_CALLER);
    if (!completed.success) {
      fail('task-completion-from-sent', mailboxId, completed);
      return { ok: false, backfillActive };
    }
    return { ok: true, backfillActive };
  };
}
