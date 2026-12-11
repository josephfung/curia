import { describe, it, expect, vi } from 'vitest';
import { makeRunSentPass } from '../../../src/scheduler/run-sent-pass.js';
import type { Logger } from '../../../src/logger.js';

function setup(results: Record<string, unknown>) {
  const invoke = vi.fn(async (tool: string, _input?: unknown, _caller?: unknown, _opts?: unknown) => results[tool]);
  const error = vi.fn();
  const logger = { error } as unknown as Logger;
  const run = makeRunSentPass({ invoke } as never, logger);
  return { invoke, error, run };
}

describe('makeRunSentPass (#2960)', () => {
  it('observes then completes as a system caller and reports backfill_active', async () => {
    const { invoke, run } = setup({
      'ceo-inbox-sent-observe': { success: true, data: { backfill_active: true } },
      'task-completion-from-sent': { success: true, data: {} },
    });
    expect(await run('mb1')).toEqual({ ok: true, backfillActive: true });
    const opts = { agentId: 'ceo-inbox' };
    const caller = { contactId: 'system', role: null, channel: 'system' };
    expect(invoke.mock.calls.map((c) => [c[0], c[1], c[2], c[3]])).toEqual([
      ['ceo-inbox-sent-observe', { mailbox: 'mb1' }, caller, opts],
      ['task-completion-from-sent', {}, caller, opts],
    ]);
  });

  it('treats a missing backfill_active as false', async () => {
    const { run } = setup({
      'ceo-inbox-sent-observe': { success: true, data: {} },
      'task-completion-from-sent': { success: true, data: {} },
    });
    expect(await run('mb1')).toEqual({ ok: true, backfillActive: false });
  });

  it('skips task-completion and logs a grant-safe error when sent-observe fails', async () => {
    const { invoke, error, run } = setup({
      'ceo-inbox-sent-observe': { success: false, error: 'Nylas said "grant-abc-123" is gone' },
    });
    expect(await run('mb1')).toEqual({ ok: false, backfillActive: false });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    const fields = error.mock.calls[0]![0] as { errMessage: string };
    expect(fields.errMessage).toBe('Nylas said "…" is gone');
  });

  it('still reports ok when only task-completion fails (restricted mode), logging the error', async () => {
    const { error, run } = setup({
      'ceo-inbox-sent-observe': { success: true, data: { backfill_active: true } },
      'task-completion-from-sent': { success: false, error: 'boom' },
    });
    expect(await run('mb1')).toEqual({ ok: true, backfillActive: true });
    expect(error).toHaveBeenCalledTimes(1);
  });
});
