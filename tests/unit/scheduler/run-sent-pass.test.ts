import { describe, it, expect, vi } from 'vitest';
import { makeRunSentPass, makeRunSentCompletion } from '../../../src/scheduler/run-sent-pass.js';
import type { Logger } from '../../../src/logger.js';

function setup(results: Record<string, unknown>) {
  const invoke = vi.fn(async (tool: string, _input?: unknown, _caller?: unknown, _opts?: unknown) => results[tool]);
  const error = vi.fn();
  const info = vi.fn();
  const logger = { error, info } as unknown as Logger;
  const run = makeRunSentPass({ invoke } as never, logger);
  const complete = makeRunSentCompletion({ invoke } as never, logger);
  return { invoke, error, info, run, complete };
}

// wakeContext: execution.ts fails closed on an unreadable autonomy score for a woken task (#1125).
const opts = { agentId: 'ceo-inbox', taskMetadata: { wakeContext: { derived: true } } };
const caller = { contactId: 'system', role: null, channel: 'system' };

describe('makeRunSentPass (#2960)', () => {
  it('observes as a system caller with force (the cadence, not the idle backoff, sets the rate) and reports backfill_active', async () => {
    const { invoke, run } = setup({ 'ceo-inbox-sent-observe': { success: true, data: { backfill_active: true } } });
    expect(await run('mb1')).toEqual({ ok: true, backfillActive: true });
    expect(invoke.mock.calls.map((c) => [c[0], c[1], c[2], c[3]])).toEqual([
      ['ceo-inbox-sent-observe', { mailbox: 'mb1', force: true }, caller, opts],
    ]);
  });

  it('treats a missing backfill_active as false', async () => {
    const { run } = setup({ 'ceo-inbox-sent-observe': { success: true, data: {} } });
    expect(await run('mb1')).toEqual({ ok: true, backfillActive: false });
  });

  it('logs only the tool, mailbox and classification when sent-observe fails, never the error text', async () => {
    const { error, run } = setup({
      'ceo-inbox-sent-observe': { success: false, error: 'Mailbox removed (Jane Doe <jane@x.com>) "grant-abc-123"', errorType: 'permanent' },
    });
    expect(await run('mb1')).toEqual({ ok: false, backfillActive: false });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toEqual({ mailboxId: 'mb1', tool: 'ceo-inbox-sent-observe', errorType: 'permanent', gate: undefined });
    expect(JSON.stringify(error.mock.calls)).not.toContain('Jane');
  });
});

describe('autonomy gate refusal (restricted mode)', () => {
  const refused = { success: false, error: 'Tool blocked — autonomy score is 40', gate: 'autonomy' };

  it('reports the observe as skipped, logging at info and never as an error', async () => {
    const { error, info, run } = setup({ 'ceo-inbox-sent-observe': refused });
    expect(await run('mb1')).toEqual({ ok: false, backfillActive: false, skipped: true });
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain('score is 40');
  });

  it('logs a refused completion at info, not as an error', async () => {
    const { error, info, complete } = setup({ 'task-completion-from-sent': refused });
    await expect(complete()).resolves.toBeUndefined();
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
  });
});

describe('makeRunSentCompletion (#2960)', () => {
  it('invokes task-completion-from-sent as a system caller', async () => {
    const { invoke, complete } = setup({ 'task-completion-from-sent': { success: true, data: {} } });
    await complete();
    expect(invoke.mock.calls.map((c) => [c[0], c[1], c[2], c[3]])).toEqual([['task-completion-from-sent', {}, caller, opts]]);
  });

  it('logs a failure (restricted mode) without throwing or leaking the error text', async () => {
    const { error, complete } = setup({ 'task-completion-from-sent': { success: false, error: 'boom "secret"', gate: 'allowed_callers' } });
    await expect(complete()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
  });
});
