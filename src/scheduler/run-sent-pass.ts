// The inbox heartbeat's sent pass (#2960): observe the principal's Sent folder per mailbox, then
// complete matched tasks once for the whole slot, as direct skill calls with no agent turn.
import type { Logger } from '../logger.js';
import { makeWakeContext } from '../autonomy/effective-standing.js';
import type { ExecutionLayer } from '../skills/execution.js';
import type { ToolResult } from '../skills/types.js';

// System-layer caller, the shape the checkpoint processor uses: no human contact involved.
const SYSTEM_CALLER = { contactId: 'system', role: null, channel: 'system' } as const;
// Keeps task history attributed to ceo-inbox rather than null. The wakeContext marks the call as
// autonomous (no human in the loop), so execution.ts fails closed when the autonomy score cannot
// be read (#1125) instead of skipping the gate: the retired daily cron got this from the scheduler.
// The task carries no originator, so the ladder itself has no standing to downgrade.
const INVOKE_OPTIONS = { agentId: 'ceo-inbox', taskMetadata: { wakeContext: makeWakeContext(true) } } as const;

// A tool error string can quote a Nylas URL, a grant id or a user-supplied mailbox label, so
// the text is never logged: only the tool, the mailbox and the structured classification (R20).
function logFailure(logger: Logger, tool: string, result: Extract<ToolResult, { success: false }>, mailboxId?: string): void {
  logger.error({ mailboxId, tool, errorType: result.errorType, gate: result.gate }, 'InboxHeartbeat: a sent-pass skill failed');
}

// Restricted mode (autonomy < 60) or a score under the skill's threshold: Gate A/B refuses the
// call on every attempt. That is a policy state, not a failure, so it is logged without an error.
function isAutonomyRefusal(result: Extract<ToolResult, { success: false }>): boolean {
  return result.gate === 'autonomy';
}

export function makeRunSentPass(
  executionLayer: Pick<ExecutionLayer, 'invoke'>,
  logger: Logger,
): (mailboxId: string) => Promise<{ ok: boolean; backfillActive: boolean; skipped?: boolean }> {
  return async (mailboxId) => {
    // force: the heartbeat's cadence sets the polling rate, so the observer's own 2-hour idle
    // backoff must not skip a slot after an empty poll. A poll with no new mail makes no model call.
    const observed = await executionLayer.invoke('ceo-inbox-sent-observe', { mailbox: mailboxId, force: true }, SYSTEM_CALLER, INVOKE_OPTIONS);
    if (!observed.success) {
      if (isAutonomyRefusal(observed)) {
        logger.info({ mailboxId, tool: 'ceo-inbox-sent-observe' }, 'InboxHeartbeat: the sent pass was refused by the autonomy gate; skipped until the next sent-pass slot');
        return { ok: false, backfillActive: false, skipped: true };
      }
      logFailure(logger, 'ceo-inbox-sent-observe', observed, mailboxId);
      return { ok: false, backfillActive: false };
    }
    const data = observed.data as { backfill_active?: unknown } | undefined;
    return { ok: true, backfillActive: data?.backfill_active === true };
  };
}

/**
 * Completes the tasks the observers queued, once after every due mailbox has been observed: the
 * completion handler picks the newest send only among the candidates queued together, so running
 * it between mailboxes could apply an older change after a newer one.
 */
export function makeRunSentCompletion(
  executionLayer: Pick<ExecutionLayer, 'invoke'>,
  logger: Logger,
): () => Promise<void> {
  return async () => {
    const completed = await executionLayer.invoke('task-completion-from-sent', {}, SYSTEM_CALLER, INVOKE_OPTIONS);
    // Not a failed pass: in restricted mode (autonomy < 60) Gate A refuses this skill on every
    // call. The queued candidates persist and are retried on the next pass.
    if (completed.success) return;
    if (isAutonomyRefusal(completed)) {
      logger.info({ tool: 'task-completion-from-sent' }, 'InboxHeartbeat: sent-mail task completion was refused by the autonomy gate; candidates stay queued');
      return;
    }
    logFailure(logger, 'task-completion-from-sent', completed);
  };
}
