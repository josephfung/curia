import { describe, it, expect, vi } from 'vitest';
import { CeoInboxSendDraftHandler, SEND_DEADLINE_RESERVE_MS, SEND_OUTCOME_UNKNOWN } from './handler.js';
import { stubPrincipalMailboxes } from '../../../_shared/principal-mailboxes-test-helpers.js';
import { linkDraftToTask, readDraftTaskId } from '../../../_shared/draft-task-link.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import {
  PRINCIPAL_SEND_REFUSALS,
  type OutboundGateway,
  type PrincipalDraftSendResult,
} from '../../../../src/skills/outbound-gateway.js';

const principalMetadata = {
  originator: { contactId: 'ceo-1', systemRole: 'principal', channel: 'signal', initiatedAt: '2026-11-07T12:00:00.000Z' },
};

function gatewayReturning(result: PrincipalDraftSendResult) {
  const sendPrincipalDraft = vi.fn(async (_draftId: string, _options: Record<string, unknown>) => result);
  return { gateway: { sendPrincipalDraft } as unknown as OutboundGateway, sendPrincipalDraft };
}

function buildCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    toolName: 'ceo-inbox-send-draft',
    toolVersion: '0.1.0',
    input: { draft_id: 'draft-1' },
    timezone: 'America/Toronto',
    secret: () => { throw new Error('no secrets'); },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    liveTurn: true,
    taskMetadata: principalMetadata,
    taskEventId: 'task-1',
    conversationId: 'conv-1',
    ...overrides,
  } as unknown as ToolContext;
}

describe('CeoInboxSendDraftHandler', () => {
  it('fails without the outbound gateway', async () => {
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx());
    expect(result).toEqual({ success: false, error: 'ceo-inbox-send-draft requires outboundGateway' });
  });

  it('rejects a missing or blank draft_id', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({ success: true });
    for (const input of [{}, { draft_id: '   ' }, { draft_id: 42 }]) {
      const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, input }));
      expect(result).toEqual({ success: false, error: 'Missing required input: draft_id (string)' });
    }
    expect(sendPrincipalDraft).not.toHaveBeenCalled();
  });

  it('rejects an approval replay without calling the gateway', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({ success: true });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, humanApproved: true }));
    // A deliberate rule, so a policy hold (#2587).
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS.approval_replay, errorType: 'POLICY_HOLD' });
    expect(sendPrincipalDraft).not.toHaveBeenCalled();
  });

  it('passes liveTurn and taskMetadata through as authority', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({ success: true, messageId: 'm-1', to: ['a@example.com'], subject: 'Hi' });
    await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, input: { draft_id: '  draft-1  ' } }));
    expect(sendPrincipalDraft).toHaveBeenCalledWith('draft-1', {
      authority: { liveTurn: true, taskMetadata: principalMetadata, humanApproved: undefined },
      taskEventId: 'task-1',
      conversationId: 'conv-1',
    });
  });

  it('returns message_id, to and subject on success', async () => {
    const { gateway } = gatewayReturning({ success: true, messageId: 'm-1', to: ['a@example.com', 'b@example.com'], subject: 'Re: Plans' });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({
      success: true,
      data: { message_id: 'm-1', to: ['a@example.com', 'b@example.com'], subject: 'Re: Plans' },
    });
  });

  it("returns the gateway's refusal text as the error", async () => {
    const { gateway } = gatewayReturning({
      success: false, leftAsDraft: true, refusal: 'not_requested', blockedReason: PRINCIPAL_SEND_REFUSALS.not_requested,
    });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS.not_requested });
  });

  it('returns a check failure that carries no refusal code', async () => {
    // A blocked contact, content filter or bounce leaves the draft with a reason and no code.
    const { gateway } = gatewayReturning({ success: false, leftAsDraft: true, blockedReason: 'Recipient is blocked.' });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({ success: false, error: 'Recipient is blocked.' });
  });

  // #2587: the console tells a guard's call from a failure by errorType alone.
  it('carries a policy hold through as errorType POLICY_HOLD', async () => {
    const { gateway } = gatewayReturning({
      success: false, leftAsDraft: true, refusal: 'recipient_not_on_thread', blockedReason: PRINCIPAL_SEND_REFUSALS.recipient_not_on_thread, policyHold: true,
    });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS.recipient_not_on_thread, errorType: 'POLICY_HOLD' });
  });

  it('leaves a failure without a policy hold untyped, so it still counts as a hiccup', async () => {
    const { gateway } = gatewayReturning({
      success: false, leftAsDraft: true, refusal: 'lookup_failed', blockedReason: PRINCIPAL_SEND_REFUSALS.lookup_failed,
    });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS.lookup_failed });
  });

  it('reports not_found without retry', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({
      success: false, leftAsDraft: true, refusal: 'not_found', blockedReason: PRINCIPAL_SEND_REFUSALS.not_found,
    });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS.not_found });
    expect(sendPrincipalDraft).toHaveBeenCalledOnce();
  });

  it('reports an unknown outcome, not a refusal, when the send is still running at the deadline', async () => {
    vi.useFakeTimers();
    try {
      let finish: (r: PrincipalDraftSendResult) => void = () => {};
      const sendPrincipalDraft = vi.fn(() => new Promise<PrincipalDraftSendResult>((resolve) => { finish = resolve; }));
      const gateway = { sendPrincipalDraft } as unknown as OutboundGateway;
      const ctx = buildCtx({ outboundGateway: gateway, deadline: Date.now() + 30_000 });
      const pending = new CeoInboxSendDraftHandler().execute(ctx);
      // Answers before the execution layer's own timeout would.
      await vi.advanceTimersByTimeAsync(30_000 - SEND_DEADLINE_RESERVE_MS);
      expect(await pending).toEqual({ success: false, error: SEND_OUTCOME_UNKNOWN });
      // The late outcome is logged, not lost.
      finish({ success: true, messageId: 'm-1' });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.log.warn).toHaveBeenCalledWith(expect.objectContaining({ sent: true }), expect.stringMatching(/after the deadline/));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an unknown outcome when the deadline has already passed', async () => {
    vi.useFakeTimers();
    try {
      const sendPrincipalDraft = vi.fn(() => new Promise<PrincipalDraftSendResult>(() => {}));
      const gateway = { sendPrincipalDraft } as unknown as OutboundGateway;
      const pending = new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, deadline: Date.now() - 5 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toEqual({ success: false, error: SEND_OUTCOME_UNKNOWN });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an unknown outcome, not the raw error, when the send throws', async () => {
    const sendPrincipalDraft = vi.fn(async () => { throw new Error('socket hang up'); });
    const gateway = { sendPrincipalDraft } as unknown as OutboundGateway;
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, deadline: Date.now() + 30_000 }));
    expect(result).toEqual({ success: false, error: SEND_OUTCOME_UNKNOWN });
  });

  it('returns the result as usual when the send finishes before the deadline', async () => {
    const { gateway } = gatewayReturning({ success: true, messageId: 'm-1', to: ['a@example.com'], subject: 'Hi' });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, deadline: Date.now() + 30_000 }));
    expect(result).toEqual({ success: true, data: { message_id: 'm-1', to: ['a@example.com'], subject: 'Hi' } });
  });

  it('never reports success for a failure with no reason', async () => {
    const { gateway } = gatewayReturning({ success: false });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/not sent/i);
  });
});

describe('CeoInboxSendDraftHandler — mailbox input (#2475)', () => {
  it('refuses an unknown mailbox id without calling the gateway', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({ success: true });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({
      outboundGateway: gateway,
      input: { draft_id: 'draft-1', mailbox: 'nope' },
      principalMailboxes: stubPrincipalMailboxes({}),
    }));
    expect(result.success).toBe(false);
    expect(sendPrincipalDraft).not.toHaveBeenCalled();
  });

  it('passes a valid mailbox to the gateway, and none when omitted', async () => {
    const { gateway, sendPrincipalDraft } = gatewayReturning({ success: true, messageId: 'm-1', to: [], subject: 's' });
    await new CeoInboxSendDraftHandler().execute(buildCtx({
      outboundGateway: gateway,
      input: { draft_id: 'draft-1', mailbox: 'work' },
      principalMailboxes: stubPrincipalMailboxes({}),
    }));
    expect(sendPrincipalDraft.mock.calls[0]![1]).toMatchObject({ mailbox: 'work' });
  });
});

describe('CeoInboxSendDraftHandler — limit cue (#2475 R47)', () => {
  it.each([
    ['daily_cap', true], ['thread_cooldown', true], ['mailing_list', false], ['lookup_failed', false],
  ] as const)('the model sees "Waiting (limit)" only for a limit: %s', async (refusal, isLimit) => {
    const { gateway } = gatewayReturning({ success: false, leftAsDraft: true, refusal, blockedReason: PRINCIPAL_SEND_REFUSALS[refusal] });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway }));
    // Only the error text reaches the model: no structured failure data (the ToolResult change was reverted).
    expect(result).toEqual({ success: false, error: PRINCIPAL_SEND_REFUSALS[refusal] });
    expect(PRINCIPAL_SEND_REFUSALS[refusal].startsWith('Waiting (limit): ')).toBe(isLimit);
  });

  it('a thread cooldown never reads as held', () => {
    expect(PRINCIPAL_SEND_REFUSALS.thread_cooldown).not.toMatch(/held/i);
  });
});

describe('CeoInboxSendDraftHandler open tasks (#2920)', () => {
  // #2969: a draft made in a consult that carries the coordinator's task links to it, so
  // sending that draft reports the task. The draft tools call these two helpers.
  it('reports the task a delegation or consult carried into the draft', async () => {
    const taskId = '00000000-0000-4000-8000-0000000000cc';
    const coordinatorTask = { id: taskId, title: 'Book the call', owner: 'coordinator', status: 'waiting', progress: { notes: [] }, refs: [] as Array<{ kind: string; id: string }> };
    const taskRepo = {
      addRefs: vi.fn(async (id: string, refs: Array<{ kind: string; id: string }>) => {
        if (id !== taskId) return false;
        coordinatorTask.refs.push(...refs);
        return true;
      }),
      listTasks: vi.fn(async ({ ref }: { ref: { kind: string; id: string } }) =>
        (coordinatorTask.refs.some((r) => r.kind === ref.kind && r.id === ref.id) ? [coordinatorTask] : [])),
    } as unknown as ToolContext['taskRepo'];

    const consultCtx = buildCtx({ input: {}, taskMetadata: { servesTaskId: taskId }, taskRepo });
    const link = readDraftTaskId(consultCtx.input, consultCtx.taskMetadata);
    if ('error' in link) throw new Error(link.error);
    const drafted = await linkDraftToTask(consultCtx, { success: true, data: { draft_id: 'draft-1' } }, link.taskId, { threadId: 't-1' });
    expect(drafted).toMatchObject({ data: { task_linked: true } });

    const { gateway } = gatewayReturning({ success: true, messageId: 'm-1', threadId: 't-1', to: ['a@example.com'], subject: 'Re: Call' });
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gateway, taskRepo }));
    expect(result).toMatchObject({ success: true, data: { open_tasks: [{ task_id: taskId, title: 'Book the call' }] } });
  });

  it('reports another agent\'s open task that references the sent draft\'s thread', async () => {
    const { gateway } = gatewayReturning({ success: true, messageId: 'm-1', threadId: 't-9', to: ['a@example.com'], subject: 'Re: Call' });
    const coordinatorTask = { id: 'task-c', title: 'Book the call', owner: 'ceo', status: 'waiting', progress: { notes: [] }, refs: [{ kind: 'thread', id: 't-9' }] };
    const listTasks = vi.fn(async ({ ref }: { ref: { kind: string; id: string } }) =>
      (ref.kind === 'thread' && ref.id === 't-9' ? [coordinatorTask] : []));
    const result = await new CeoInboxSendDraftHandler().execute(buildCtx({
      outboundGateway: gateway,
      taskRepo: { listTasks } as unknown as ToolContext['taskRepo'],
    }));

    expect(listTasks).toHaveBeenCalledWith(expect.objectContaining({ ref: { kind: 'draft', id: 'draft-1' } }));
    expect(result).toMatchObject({
      success: true,
      data: { message_id: 'm-1', open_tasks: [{ task_id: 'task-c', title: 'Book the call', owner: 'ceo' }] },
    });
  });

  it('uses the mailbox the gateway sent from when none was named, and still reports a named one', async () => {
    const task = { id: 'task-h', title: 'Book', owner: 'ceo', status: 'waiting', progress: { notes: [] }, refs: [{ kind: 'draft', id: 'draft-1', mailbox: 'work' }] };
    const listTasks = vi.fn(async () => [task]);
    const taskRepo = { listTasks } as unknown as ToolContext['taskRepo'];
    const sentFromHome = { success: true as const, messageId: 'm-1', to: [], subject: 's', mailboxId: 'work' };

    const unnamed = await new CeoInboxSendDraftHandler().execute(buildCtx({ outboundGateway: gatewayReturning(sentFromHome).gateway, taskRepo }));
    expect(unnamed).toMatchObject({ data: { open_tasks: [{ task_id: 'task-h' }] } });

    const named = await new CeoInboxSendDraftHandler().execute(buildCtx({
      outboundGateway: gatewayReturning(sentFromHome).gateway,
      taskRepo,
      input: { draft_id: 'draft-1', mailbox: 'work' },
      principalMailboxes: stubPrincipalMailboxes({}),
    }));
    expect(named).toMatchObject({ data: { open_tasks: [{ task_id: 'task-h' }] } });
  });
});
