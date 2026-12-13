import { describe, it, expect, vi } from 'vitest';
import { ResolveLearningDigestHandler, resolveDigestTaskId } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { CONFIG_NAMESPACE, DISMISSED_KEY } from '../../../learning-jobs/tools/voice-learn/handler.js';
import {
  VOICE_PROPOSAL_KEY,
  COMPLETION_DIGEST_KEY,
  COMPLETION_DIGEST_HIGH_WATER_KEY,
  COMPLETION_CANDIDATES_KEY,
  type CompletionDigestMap,
} from '../../../_shared/learning-state.js';
import { scopedKey } from '../../../_shared/mailbox-state.js';
import type { EntityMemory } from '../../../../src/memory/entity-memory.js';

function makeMem(): EntityMemory & { __values: Map<string, string> } {
  const values = new Map<string, string>();
  const anchor = {
    id: 'a1',
    label: `config:${CONFIG_NAMESPACE}`,
    temporal: { createdAt: new Date(), lastConfirmedAt: new Date(), confidence: 0.9, decayClass: 'permanent', source: 't' },
  };
  return {
    __values: values,
    findEntities: vi.fn(async () => [anchor]),
    getFacts: vi.fn(async () =>
      [...values.entries()].map(([key, value]) => ({
        id: key,
        label: key,
        properties: { key, value, namespace: CONFIG_NAMESPACE },
        temporal: { createdAt: new Date(), lastConfirmedAt: new Date(), confidence: 0.9, decayClass: 'permanent', source: 't' },
      })),
    ),
    storeFact: vi.fn(async (p: { label: string; properties?: Record<string, unknown> }) => {
      values.set(p.label, String(p.properties?.value ?? ''));
      return { stored: true, action: 'created' };
    }),
    createEntity: vi.fn(async () => ({ entity: anchor, created: false })),
  } as unknown as EntityMemory & { __values: Map<string, string> };
}

const CURRENT_GUIDE = '# Voice\n- Writes short.\n- Signs off "Best regards".\n- Never uses emoji.';
const GUIDE_PROPOSAL = JSON.stringify({
  status: 'pending',
  generatedAt: '2026-07-16T00:00:00.000Z',
  edits: [
    { current: '- Signs off "Best regards".', proposed: '- Signs off "Thanks".', evidence: 'Cases 1-3' },
    { current: '- Never uses emoji.', proposed: null, evidence: 'Case 4' },
    { current: null, proposed: '- Dry humour.', evidence: 'Case 5' },
  ],
});

/**
 * A voice ctx whose working-docs repo is an in-memory fake of the writing style document
 * (null = no document yet), so a replay sees what the first approval wrote.
 */
function makeVoiceCtx(
  mem: EntityMemory,
  action: string,
  guide: string | null = CURRENT_GUIDE,
  frontmatter: Record<string, unknown> = { title: 'Writing style' },
) {
  const doc: { body: string; version: number; frontmatter: Record<string, unknown> } | null =
    guide === null ? null : { body: guide, version: 1, frontmatter };
  const state = { doc };
  // The directory log (log.md beside the document) is a separate row; entries land here.
  const logEntries: string[] = [];
  const update = vi.fn(async (_path: string, patch: { body: string; expectedVersion: number }) => {
    if (!state.doc || state.doc.version !== patch.expectedVersion) return { ok: false as const };
    state.doc = { ...state.doc, body: patch.body, version: state.doc.version + 1 };
    return { ok: true as const, document: { version: state.doc.version } };
  });
  const create = vi.fn(async (input: { path: string; body: string }) => {
    if (input.path.endsWith('/log.md')) {
      logEntries.push(input.body);
      return { version: 1 };
    }
    state.doc = { body: input.body, version: 1, frontmatter };
    return { version: 1 };
  });
  const workingDocs = {
    read: vi.fn(async (path: string) =>
      path === '/shared/principal/writing-style.md' && state.doc ? { ...state.doc } : null),
    existsAtPath: vi.fn(async () => state.doc !== null),
    update,
    create,
    append: vi.fn(async (_path: string, patch: { content: string }) => {
      logEntries.push(patch.content);
      return { ok: true as const };
    }),
  };
  const ctx = {
    input: { action },
    entityMemory: mem,
    workingDocs,
    taskRepo: { reopenTask: vi.fn(), completeTask: vi.fn(), getTask: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as ToolContext;
  return { ctx, update, create, state, workingDocs, logEntries };
}

describe('ResolveLearningDigestHandler', () => {
  it('approve_voice applies exactly the proposal\'s edits and leaves the rest of the guide unchanged', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update, state } = makeVoiceCtx(mem, 'approve_voice');

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect((result as { data: { detail: string } }).data.detail).toBe('Applied 3 edits to the writing style document');
    expect(update).toHaveBeenCalledWith('/shared/principal/writing-style.md', expect.objectContaining({ expectedVersion: 1 }));
    // Replaced, removed (the whole line goes) and appended; untouched lines stay byte-for-byte.
    expect(state.doc!.body).toBe('# Voice\n- Writes short.\n- Signs off "Thanks".\n- Dry humour.');
    // The resolved proposal is cleared from config (the approved guide now lives in the
    // writing style document), so it doesn't stay "pending" and get re-surfaced in the digest.
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe('null');
  });

  it('approve_voice tolerates spacing differences when locating an edit', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, state } = makeVoiceCtx(
      mem,
      'approve_voice',
      '# Voice\n- Writes short.\n- Signs  off "Best regards".\n- Never uses emoji.',
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(state.doc!.body).toContain('- Signs off "Thanks".');
  });

  it('approve_voice reports stale edits when the guide changed since the proposal, and changes nothing', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    // The principal rewrote the sign-off rule after the proposal was made.
    const edited = '# Voice\n- Writes short.\n- Signs off "Cheers".\n- Never uses emoji.';
    const { ctx, update, state } = makeVoiceCtx(mem, 'approve_voice', edited);

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('edit 1 ("- Signs off "Best regards"." is no longer in the writing style document)');
    expect(error).not.toContain('edit 2');
    // Nothing applied, not even the edits that still fit, and the proposal stays for dismissal.
    expect(update).not.toHaveBeenCalled();
    expect(state.doc!.body).toBe(edited);
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(GUIDE_PROPOSAL);
  });

  it('approve_voice reports a hand-made change matching one edit as stale when the others still apply', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    // The principal removed the emoji rule themselves; the other edits still fit.
    const { ctx, update } = makeVoiceCtx(mem, 'approve_voice', '# Voice\n- Writes short.\n- Signs off "Best regards".');
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('edit 2 ("- Never uses emoji." was already changed by hand)');
    expect(update).not.toHaveBeenCalled();
  });

  it('approve_voice reports an edit whose text now appears twice as ambiguous', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update } = makeVoiceCtx(
      mem,
      'approve_voice',
      CURRENT_GUIDE + '\n- Signs off "Best regards".',
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('appears more than once');
    expect(update).not.toHaveBeenCalled();
  });

  it('reports failure (not success) when the proposal clear soft-rejects after a successful approve', async () => {
    // The document write (the primary side effect) succeeds, but the clear of the pending
    // proposal soft-rejects (stored:false, no throw — a dedup 'conflict'/'auto_rejected' outcome).
    // Before the fix, the boolean return of writeVoiceProposal was ignored entirely, so this
    // reported success even though the proposal item would still be there next digest list.
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update } = makeVoiceCtx(mem, 'approve_voice');

    // Soft-reject only the proposal-clear write; the document update above goes through
    // the working-docs repo, independent of storeFact.
    (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === VOICE_PROPOSAL_KEY) return { stored: false, action: 'conflict' as const };
        mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/may reappear/);
    // The primary side effect (the document write) still happened.
    expect(update).toHaveBeenCalled();
  });

  it('approve_voice: replay after a soft-rejected clear converges without re-applying edits (#1432)', async () => {
    // Run 1's document write lands; the clear soft-rejects so the proposal survives for a retry.
    // Run 2 (the replay) sees a guide that already reflects every edit, so it writes the same
    // guide again (no duplicated new rule, no stale error) and the clear now lands.
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update, state } = makeVoiceCtx(mem, 'approve_voice');

    // The proposal clear soft-rejects on the first write, then lands on the second (replay).
    let clearCallCount = 0;
    (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === VOICE_PROPOSAL_KEY) {
          clearCallCount += 1;
          if (clearCallCount === 1) return { stored: false, action: 'conflict' as const };
        }
        mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const handler = new ResolveLearningDigestHandler();

    const r1 = await handler.execute(ctx);
    expect(r1.success).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(GUIDE_PROPOSAL);
    const firstGuide = state.doc!.body;

    const r2 = await handler.execute(ctx);
    expect(r2.success).toBe(true);
    expect((r2 as { data: { resolved: boolean; detail: string } }).data).toMatchObject({
      resolved: true,
      detail: 'The writing style document needs none of these edits (already there, or the lines are gone); cleared the proposal',
    });
    // The replay writes nothing new.
    expect(update).toHaveBeenCalledTimes(1);
    expect(state.doc!.body).toBe(firstGuide);
    expect(state.doc!.body.match(/Dry humour/g)).toHaveLength(1);
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe('null');
  });

  it('approve with no document creates it with the edited lines', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update, create, state } = makeVoiceCtx(mem, 'approve_voice', null);

    // Only the add-line edit fits an empty guide; the replace/remove edits have nothing to match.
    mem.__values.set(VOICE_PROPOSAL_KEY, JSON.stringify({
      status: 'pending',
      generatedAt: '2026-07-16T00:00:00.000Z',
      edits: [{ current: null, proposed: '- Dry humour.', evidence: 'Case 5' }],
    }));
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      path: '/shared/principal/writing-style.md',
      agentId: 'coordinator',
    }));
    expect(state.doc!.body).toContain('- Dry humour.');
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe('null');
  });

  it('a failed write reports it and keeps the proposal', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update } = makeVoiceCtx(mem, 'approve_voice');
    // Version conflict: someone edited the document between our read and write.
    update.mockResolvedValueOnce({ ok: false as never });

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBe(
      "Couldn't save the writing style document (conflict); nothing was changed. Retry, or check it on the Documents page.",
    );
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(GUIDE_PROPOSAL);
  });

  it('an archived document is reported as archived, not retried, and keeps the proposal', async () => {
    const mem = makeMem();
    const proposal = JSON.stringify({
      status: 'pending',
      generatedAt: '2026-07-16T00:00:00.000Z',
      edits: [{ current: null, proposed: '- Dry humour.', evidence: 'Case 5' }],
    });
    mem.__values.set(VOICE_PROPOSAL_KEY, proposal);
    const { ctx, create } = makeVoiceCtx(mem, 'approve_voice', null);
    // No live row, but the path is occupied: the principal archived the document.
    (ctx.workingDocs as unknown as { existsAtPath: ReturnType<typeof vi.fn> }).existsAtPath.mockResolvedValue(true);

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toMatch(/archived/);
    expect(error).toMatch(/restore it on the Documents page or dismiss the proposal/);
    expect(error).not.toMatch(/Retry/);
    expect(create).not.toHaveBeenCalled();
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(proposal);
  });

  it('an archived document keeps a removal-only proposal instead of clearing it unwritten', async () => {
    const mem = makeMem();
    const proposal = JSON.stringify({
      status: 'pending',
      generatedAt: '2026-07-16T00:00:00.000Z',
      edits: [{ current: '- Opens with a greeting.', proposed: null, evidence: 'Case 5' }],
    });
    mem.__values.set(VOICE_PROPOSAL_KEY, proposal);
    const { ctx, create } = makeVoiceCtx(mem, 'approve_voice', null);
    (ctx.workingDocs as unknown as { existsAtPath: ReturnType<typeof vi.fn> }).existsAtPath.mockResolvedValue(true);

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/archived/);
    expect(create).not.toHaveBeenCalled();
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(proposal);
  });

  it('approve_voice appends an update entry to the directory log on success', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, logEntries } = makeVoiceCtx(mem, 'approve_voice');
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(logEntries).toHaveLength(1);
    expect(logEntries[0]).toContain('update | Applied 3 approved voice edits (learning digest)');
  });

  it('approve_voice logs a create entry when it created the document', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, JSON.stringify({
      status: 'pending',
      generatedAt: '2026-07-16T00:00:00.000Z',
      edits: [{ current: null, proposed: '- Dry humour.', evidence: 'Case 5' }],
    }));
    const { ctx, logEntries } = makeVoiceCtx(mem, 'approve_voice', null);
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(logEntries).toHaveLength(1);
    expect(logEntries[0]).toContain('create | Applied 1 approved voice edit (learning digest)');
  });

  it('approve_voice writes no directory log entry when the write fails', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update, logEntries } = makeVoiceCtx(mem, 'approve_voice');
    update.mockResolvedValueOnce({ ok: false as const });
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect(logEntries).toHaveLength(0);
  });

  it('approve_voice refuses a console-only document, keeps the proposal and changes nothing', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update, logEntries } = makeVoiceCtx(mem, 'approve_voice', CURRENT_GUIDE, {
      title: 'Writing style',
      editable_by: 'console',
    });
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/only in the console/);
    expect(update).not.toHaveBeenCalled();
    expect(logEntries).toHaveLength(0);
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(GUIDE_PROPOSAL);
  });

  it('approve_voice treats a blank editable_by marker as a console-only lock', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update } = makeVoiceCtx(mem, 'approve_voice', CURRENT_GUIDE, {
      title: 'Writing style',
      editable_by: null,
    });
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/only in the console/);
    expect(update).not.toHaveBeenCalled();
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe(GUIDE_PROPOSAL);
  });

  it('requires workingDocs', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx } = makeVoiceCtx(mem, 'approve_voice');
    delete (ctx as { workingDocs?: unknown }).workingDocs;
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('workingDocs');
  });

  it('dismisses a voice guide proposal and writes dismissal guard', async () => {
    const mem = makeMem();
    mem.__values.set(VOICE_PROPOSAL_KEY, GUIDE_PROPOSAL);
    const { ctx, update } = makeVoiceCtx(mem, 'dismiss_voice');

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(update).not.toHaveBeenCalled();
    // The dismissed proposal is cleared from config; the dismiss cooldown is what suppresses
    // re-proposal, and it lives in config too (asserted below).
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toBe('null');
    expect(mem.__values.get(DISMISSED_KEY)).toContain('guide');
  });

  it('undoes an auto-complete via reopenTask', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const reopenTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    // getTask must return the task in 'done' status — the handler's idempotency guard
    // (#1432) only calls reopenTask when the task is currently 'done'.
    const getTask = vi.fn(async () => ({ id: 't1', status: 'done' }));
    const ctx = {
      input: { action: 'undo_completion', task_id: 't1' },
      // Not read/written for completion actions any more (config-store only, #1438) — a
      // minimal stub satisfies the handler's top-level capability guard.
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask: vi.fn(), getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(reopenTask).toHaveBeenCalledWith('t1', expect.any(String), 'coordinator');
    // The actioned item is removed from the config map so resolved items don't accumulate.
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toBeUndefined();
  });

  it('reports failure when the digest clear soft-rejects, but the task is still reopened', async () => {
    // reopenTask (the primary side effect) succeeds, but the digest-clear write soft-rejects
    // (stored:false, no throw). The task must still be reopened — we don't add compensation —
    // but the result must be honest that the digest item may reappear, not a blanket success.
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const reopenTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    // getTask must return 'done' so the idempotency guard (#1432) lets reopenTask fire.
    const getTask = vi.fn(async () => ({ id: 't1', status: 'done' }));
    const ctx = {
      input: { action: 'undo_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask: vi.fn(), getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_KEY) return { stored: false, action: 'conflict' as const };
        mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/may reappear/);
    // The task was still reopened — the fix is honest reporting, not compensation.
    expect(reopenTask).toHaveBeenCalledWith('t1', expect.any(String), 'coordinator');
  });

  it('undo_completion: replay after a soft-rejected clear reopens idempotently and clears the digest item (#1432)', async () => {
    // Proves AC #2 for undo_completion: run 1's reopenTask (the primary side effect) succeeds,
    // but the digest clear soft-rejects, so the item survives for a retry. Run 2 (the replay)
    // sees the task is now 'open' — the handler's status guard (mirrors confirm_completion)
    // skips a second reopenTask call, since calling it again would THROW (task-repo.ts only
    // allows reopening a 'done' task) and wedge the digest item forever — and the clear lands.
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const reopenTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    // getTask returns 'done' on run 1 (so reopenTask fires), then 'open' on the replay —
    // reflecting that run 1's reopenTask call already landed even though the overall result
    // reported failure.
    const getTask = vi
      .fn()
      .mockResolvedValueOnce({ id: 't1', status: 'done' })
      .mockResolvedValueOnce({ id: 't1', status: 'open' });
    const ctx = {
      input: { action: 'undo_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask: vi.fn(), getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    // The digest clear soft-rejects on the first write, then lands on the second (replay).
    let clearCallCount = 0;
    (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_KEY) {
          clearCallCount += 1;
          if (clearCallCount === 1) return { stored: false, action: 'conflict' as const };
        }
        mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const handler = new ResolveLearningDigestHandler();

    const r1 = await handler.execute(ctx);
    expect(r1.success).toBe(false);
    expect(reopenTask).toHaveBeenCalledTimes(1);
    const afterR1 = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(afterR1.t1).toEqual(digestMap.t1);

    const r2 = await handler.execute(ctx);
    expect(r2.success).toBe(true);
    expect((r2 as { data: { resolved: boolean } }).data.resolved).toBe(true);
    // Task was already 'open' on replay → the status guard skips reopenTask; no second (throwing) call.
    expect(reopenTask).toHaveBeenCalledTimes(1);
    const afterR2 = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(afterR2.t1).toBeUndefined();
  });

  it('fails and keeps the undo item when the task no longer exists (getTask returns null)', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    // getTask returns null when the task is gone — the guard (#1432) fails loud before ever
    // calling reopenTask, and the digest item must survive so the user still sees the undo
    // affordance.
    const getTask = vi.fn(async () => null);
    const reopenTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    const ctx = {
      input: { action: 'undo_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask: vi.fn(), getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect(reopenTask).not.toHaveBeenCalled();
    // writeCompletionDigest was never called — the item is preserved for a retry.
    expect(mem.storeFact).not.toHaveBeenCalled();
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toEqual(digestMap.t1);
  });

  it('fails without clearing (or falsely reporting a reopen) when the task is in a non-open terminal state (#1432)', async () => {
    // A task that moved to 'cancelled' (or 'failed', etc.) between auto-complete and undo is neither
    // 'done' (reopenable) nor 'open' (already reopened). The guard must NOT call reopenTask (it would
    // throw), must NOT clear the digest item, and must NOT report a phantom "Reopened". The user can
    // still drop the stale item via dismiss_completion — the next test.
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const getTask = vi.fn(async () => ({ id: 't1', status: 'cancelled' }));
    const reopenTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    const ctx = {
      input: { action: 'undo_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask: vi.fn(), getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect(reopenTask).not.toHaveBeenCalled(); // never call the throwing reopen on a non-done task
    expect(mem.storeFact).not.toHaveBeenCalled(); // digest item NOT cleared
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toEqual(digestMap.t1);
  });

  it('dismiss_completion drops a kind:undo item the reopen guard kept, without touching the task', async () => {
    // Backs the comment on the cancelled-task test: dismiss mutates the digest map only,
    // so a stale undo item that undo_completion refused to clear can still be dropped (#1936).
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const getTask = vi.fn();
    const completeTask = vi.fn();
    const reopenTask = vi.fn();
    const ctx = {
      input: { action: 'dismiss_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { detail: string; kind: string } }).data;
    expect(data.kind).toBe('undo');
    expect(data.detail).toBe('Left "Follow up" marked done; dropped the undo prompt');
    expect(getTask).not.toHaveBeenCalled();
    expect(completeTask).not.toHaveBeenCalled();
    expect(reopenTask).not.toHaveBeenCalled();
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toBeUndefined();
  });

  it('undo_completion refuses a confirm item, and confirm_completion refuses an undo item', async () => {
    // The kind guard stays load-bearing for the two actions that mutate a task (#1936).
    const mem = makeMem();
    const confirmMap: CompletionDigestMap = {
      t1: { kind: 'confirm', taskId: 't1', taskTitle: 'Follow up', note: 'Did it?' },
    };
    const undoMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
    };
    const reopenTask = vi.fn();
    const completeTask = vi.fn();
    const getTask = vi.fn();

    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(confirmMap));
    const undoResult = await new ResolveLearningDigestHandler().execute({
      input: { action: 'undo_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext);
    expect(undoResult.success).toBe(false);
    expect((undoResult as { error: string }).error).toBe(
      "No actionable undo item for task t1 (digest has 'confirm')",
    );
    expect(reopenTask).not.toHaveBeenCalled();
    expect(getTask).not.toHaveBeenCalled();
    expect(JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual(confirmMap);

    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(undoMap));
    const confirmResult = await new ResolveLearningDigestHandler().execute({
      input: { action: 'confirm_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext);
    expect(confirmResult.success).toBe(false);
    expect((confirmResult as { error: string }).error).toBe(
      "No actionable confirm item for task t1 (digest has 'undo')",
    );
    expect(completeTask).not.toHaveBeenCalled();
    expect(getTask).not.toHaveBeenCalled();
    expect(JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual(undoMap);
  });

  it('confirms completion via completeTask and removes the digest item', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'confirm', taskId: 't1', taskTitle: 'Follow up', note: 'Did emailing them complete it?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const getTask = vi.fn(async () => ({ id: 't1', status: 'open' }));
    const completeTask = vi.fn(async () => undefined);
    const ctx = {
      input: { action: 'confirm_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(completeTask).toHaveBeenCalledWith('t1', expect.any(String), 'coordinator');
    // The actioned item is removed from the config map so resolved items don't accumulate.
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toBeUndefined();
  });

  it('fails and keeps the confirm item when the task no longer exists (getTask returns null)', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'confirm', taskId: 't1', taskTitle: 'Follow up', note: 'Did emailing them complete it?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const getTask = vi.fn(async () => null);
    const completeTask = vi.fn();
    const ctx = {
      input: { action: 'confirm_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect(completeTask).not.toHaveBeenCalled();
    // writeCompletionDigest was never called — the item is preserved for a retry.
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toEqual(digestMap.t1);
  });

  it('confirm_completion: replay after a soft-rejected clear does not re-complete an already-done task (#1432)', async () => {
    // Proves AC #2 for confirm_completion: run 1's completeTask (the primary side effect)
    // fires because the task is 'open', but the digest clear soft-rejects, so the item
    // survives for a retry. Run 2 (the replay) sees the task is now 'done' — the
    // `task.status !== 'done'` guard in handler.ts skips a second completeTask call — and the
    // clear now lands.
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'confirm', taskId: 't1', taskTitle: 'Follow up', note: 'Did emailing them complete it?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    // getTask returns 'open' on run 1 (so completeTask fires), then 'done' on the replay —
    // reflecting that run 1's completeTask call already landed even though the overall result
    // reported failure.
    const getTask = vi
      .fn()
      .mockResolvedValueOnce({ id: 't1', status: 'open' })
      .mockResolvedValueOnce({ id: 't1', status: 'done' });
    const completeTask = vi.fn(async () => undefined);
    const ctx = {
      input: { action: 'confirm_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    // The digest clear soft-rejects on the first write, then lands on the second (replay).
    let clearCallCount = 0;
    (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_KEY) {
          clearCallCount += 1;
          if (clearCallCount === 1) return { stored: false, action: 'conflict' as const };
        }
        mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const handler = new ResolveLearningDigestHandler();

    const r1 = await handler.execute(ctx);
    expect(r1.success).toBe(false);
    expect(completeTask).toHaveBeenCalledTimes(1);
    const afterR1 = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(afterR1.t1).toEqual(digestMap.t1);

    const r2 = await handler.execute(ctx);
    expect(r2.success).toBe(true);
    expect((r2 as { data: { resolved: boolean } }).data.resolved).toBe(true);
    // Task was already 'done' on replay → the status guard skips completeTask; no double-complete.
    expect(completeTask).toHaveBeenCalledTimes(1);
    const afterR2 = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(afterR2.t1).toBeUndefined();
  });

  it('dismisses a queued confirm item without touching the task', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'confirm', taskId: 't1', taskTitle: 'Follow up', note: 'Did emailing them complete it?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const getTask = vi.fn();
    const completeTask = vi.fn();
    const reopenTask = vi.fn();
    const ctx = {
      input: { action: 'dismiss_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask, completeTask, getTask },
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { detail: string; kind: string } }).data;
    expect(data.kind).toBe('confirm');
    expect(data.detail).toBe('Dismissed the confirm prompt for "Follow up"; the task was not completed');
    expect(getTask).not.toHaveBeenCalled();
    expect(completeTask).not.toHaveBeenCalled();
    expect(reopenTask).not.toHaveBeenCalled();
    // The actioned item is removed from the config map so resolved items don't accumulate.
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toBeUndefined();
  });

  it('a dismiss write drops an expired sibling and keeps a younger one', async () => {
    const mem = makeMem();
    const young = {
      kind: 'confirm' as const,
      taskId: 'young',
      taskTitle: 'Still open',
      note: 'n',
      createdAt: new Date().toISOString(),
    };
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Undo?' },
      old: {
        kind: 'undo',
        taskId: 'old',
        taskTitle: 'Stale',
        note: 'n',
        createdAt: new Date(Date.now() - 91 * 86_400_000).toISOString(),
      },
      young,
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const info = vi.fn();
    const ctx = {
      input: { action: 'dismiss_completion', task_id: 't1' },
      entityMemory: mem,
      workingDocs: {},
      taskRepo: { reopenTask: vi.fn(), completeTask: vi.fn(), getTask: vi.fn() },
      agentId: 'coordinator',
      log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    expect(updated.t1).toBeUndefined();
    expect(updated.old).toBeUndefined();
    // Persisted with a number (assigned on this write); everything else is unchanged.
    expect(updated.young).toEqual({ ...young, n: expect.any(Number) });
    expect(info).toHaveBeenCalledWith(
      { key: COMPLETION_DIGEST_KEY, pruned: 1, undo: 1, confirm: 0, factConflict: 0 },
      expect.stringMatching(/90-day/),
    );
  });

  describe('resolution by item number (#2159 Phase 3)', () => {
    function numberedCtx(mem: ReturnType<typeof makeMem>, input: Record<string, unknown>) {
      const completeTask = vi.fn(async () => undefined);
      const getTask = vi.fn(async (id: string) => ({ id, status: 'open' }));
      const ctx = {
        input,
        entityMemory: mem,
        workingDocs: {},
        taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
        agentId: 'coordinator',
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      } as unknown as ToolContext;
      return { ctx, completeTask, getTask };
    }
    // Recent clocks: anything past the 90-day backstop is pruned on write.
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const seed = (mem: ReturnType<typeof makeMem>) => {
      const map: CompletionDigestMap = {
        'task-a': { kind: 'confirm', taskId: 'task-a', taskTitle: 'A', note: 'Did A?', n: 1 },
        'task-b': { kind: 'confirm', taskId: 'task-b', taskTitle: 'B', note: 'Did B?', n: 2 },
        'task-c': { kind: 'confirm', taskId: 'task-c', taskTitle: 'C', note: 'Did C?', n: 4 },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(map));
    };

    it('confirm_completion by number resolves the entry with that n and leaves the others numbered', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx, completeTask } = numberedCtx(mem, { action: 'confirm_completion', number: 2 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(true);
      expect(completeTask).toHaveBeenCalledWith('task-b', expect.any(String), 'coordinator');
      const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(updated['task-b']).toBeUndefined();
      expect(updated['task-a']!.n).toBe(1);
      expect(updated['task-c']!.n).toBe(4);
    });

    it('accepts the number as a digit string', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx, completeTask } = numberedCtx(mem, { action: 'confirm_completion', number: '1' });
      expect((await new ResolveLearningDigestHandler().execute(ctx)).success).toBe(true);
      expect(completeTask).toHaveBeenCalledWith('task-a', expect.any(String), 'coordinator');
    });

    it('dismiss_completion works by number', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx } = numberedCtx(mem, { action: 'dismiss_completion', number: 4 });
      expect((await new ResolveLearningDigestHandler().execute(ctx)).success).toBe(true);
      const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(Object.keys(updated).sort()).toEqual(['task-a', 'task-b']);
    });

    it('an unknown number fails listing the valid numbers, with no mutation', async () => {
      const mem = makeMem();
      seed(mem);
      const before = mem.__values.get(COMPLETION_DIGEST_KEY);
      const { ctx, completeTask } = numberedCtx(mem, { action: 'confirm_completion', number: 3 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(false);
      const error = (result as { error: string }).error;
      expect(error).toContain('3');
      expect(error).toContain('1, 2, 4');
      expect(completeTask).not.toHaveBeenCalled();
      expect(mem.__values.get(COMPLETION_DIGEST_KEY)).toBe(before);
    });

    it('a non-positive-integer number is rejected', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx } = numberedCtx(mem, { action: 'confirm_completion', number: 1.5 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(false);
    });

    it('numbers legacy entries the same way list-learning-digest shows them', async () => {
      const mem = makeMem();
      const map: CompletionDigestMap = {
        'task-x': { kind: 'confirm', taskId: 'task-x', taskTitle: 'X', note: 'n', createdAt: daysAgo(3) },
        'task-y': { kind: 'confirm', taskId: 'task-y', taskTitle: 'Y', note: 'n', createdAt: daysAgo(2) },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(map));
      const { ctx, completeTask } = numberedCtx(mem, { action: 'confirm_completion', number: 2 });
      expect((await new ResolveLearningDigestHandler().execute(ctx)).success).toBe(true);
      expect(completeTask).toHaveBeenCalledWith('task-y', expect.any(String), 'coordinator');
      // The write persists the derived numbering for the survivor.
      const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(updated['task-x']!.n).toBe(1);
    });

    // Review fix F3 (#2159 Phase 3): the detail names the item acted on, so the coordinator reads
    // back WHICH task a "confirm task 2" confirmed rather than reporting success with only an id.
    it('confirm_completion detail names the confirmed task', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx } = numberedCtx(mem, { action: 'confirm_completion', number: 2 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect((result as { data: { detail: string } }).data.detail).toBe('Confirmed completion of "B"');
    });

    it('dismiss_completion detail names the dismissed task', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx } = numberedCtx(mem, { action: 'dismiss_completion', number: 4 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect((result as { data: { detail: string } }).data.detail).toBe('Dismissed the confirm prompt for "C"; the task was not completed');
    });

    it('undo_completion detail names the reopened task', async () => {
      const mem = makeMem();
      const map: CompletionDigestMap = {
        'task-u': { kind: 'undo', taskId: 'task-u', taskTitle: 'Send Priya the deck', note: 'Undo?', n: 1 },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(map));
      const { ctx } = numberedCtx(mem, { action: 'undo_completion', number: 1 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(true);
      expect((result as { data: { detail: string } }).data.detail).toBe('Reopened "Send Priya the deck"');
    });

    it('falls back to the note when an item has no title', async () => {
      const mem = makeMem();
      const map: CompletionDigestMap = {
        'task-n': { kind: 'confirm', taskId: 'task-n', taskTitle: '  ', note: 'Did emailing Sam finish the budget?', n: 1 },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(map));
      const { ctx } = numberedCtx(mem, { action: 'confirm_completion', number: 1 });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect((result as { data: { detail: string } }).data.detail).toBe('Confirmed completion of "Did emailing Sam finish the budget?"');
    });

    it('fails with neither number nor task_id', async () => {
      const mem = makeMem();
      seed(mem);
      const { ctx } = numberedCtx(mem, { action: 'confirm_completion' });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('number');
    });
  });

  describe('task_id prefix resolution (#1545)', () => {
    const FULL_A = '3502c6bb-8a37-4783-8140-ec6f1730a70e';
    const FULL_B = '3502c6bb-aaaa-bbbb-cccc-dddddddddddd';
    const FULL_C = 'aaaaaaaa-1111-2222-3333-444444444444';

    it('resolveDigestTaskId: exact, unique prefix, ambiguous, and miss', () => {
      const map: CompletionDigestMap = {
        [FULL_A]: { kind: 'confirm', taskId: FULL_A, taskTitle: 'Follow up', note: 'n' },
        [FULL_B]: { kind: 'confirm', taskId: FULL_B, taskTitle: 'Other', note: 'n' },
        [FULL_C]: { kind: 'undo', taskId: FULL_C, taskTitle: 'Undo me', note: 'n' },
      };
      expect(resolveDigestTaskId(map, FULL_A)).toEqual({ ok: true, taskId: FULL_A });
      expect(resolveDigestTaskId(map, 'aaaaaaaa')).toEqual({ ok: true, taskId: FULL_C });
      const amb = resolveDigestTaskId(map, '3502c6bb');
      expect(amb.ok).toBe(false);
      if (!amb.ok) {
        expect(amb.error).toContain('Ambiguous');
        expect(amb.error).toContain(FULL_A);
        expect(amb.error).toContain('Follow up');
        expect(amb.error).toContain(FULL_B);
      }
      // Miss keeps the caller id so the existing "No actionable …" path fires.
      expect(resolveDigestTaskId(map, 'deadbeef')).toEqual({ ok: true, taskId: 'deadbeef' });
    });

    it('dismiss_completion succeeds with a unique task-id prefix', async () => {
      const mem = makeMem();
      const digestMap: CompletionDigestMap = {
        [FULL_A]: {
          kind: 'confirm',
          taskId: FULL_A,
          taskTitle: 'Follow up',
          note: 'Did emailing them complete it?',
        },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
      const ctx = {
        input: { action: 'dismiss_completion', task_id: '3502c6bb' },
        entityMemory: mem,
        workingDocs: {},
        taskRepo: { reopenTask: vi.fn(), completeTask: vi.fn(), getTask: vi.fn() },
        agentId: 'coordinator',
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      } as unknown as ToolContext;

      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(true);
      const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(updated[FULL_A]).toBeUndefined();
    });

    it('confirm_completion succeeds with a unique prefix and uses the full id for taskRepo', async () => {
      const mem = makeMem();
      const digestMap: CompletionDigestMap = {
        [FULL_A]: {
          kind: 'confirm',
          taskId: FULL_A,
          taskTitle: 'Follow up',
          note: 'Did emailing them complete it?',
        },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
      const getTask = vi.fn(async () => ({ id: FULL_A, status: 'open' }));
      const completeTask = vi.fn(async () => undefined);
      const ctx = {
        input: { action: 'confirm_completion', task_id: '3502c6bb' },
        entityMemory: mem,
        workingDocs: {},
        taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
        agentId: 'coordinator',
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      } as unknown as ToolContext;

      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(true);
      expect(getTask).toHaveBeenCalledWith(FULL_A);
      expect(completeTask).toHaveBeenCalledWith(FULL_A, expect.any(String), 'coordinator');
      const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(updated[FULL_A]).toBeUndefined();
    });

    it('dismiss_completion and confirm_completion reject an ambiguous prefix without mutating', async () => {
      const mem = makeMem();
      const digestMap: CompletionDigestMap = {
        [FULL_A]: { kind: 'confirm', taskId: FULL_A, taskTitle: 'Follow up', note: 'n' },
        [FULL_B]: { kind: 'confirm', taskId: FULL_B, taskTitle: 'Other', note: 'n' },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
      const completeTask = vi.fn();
      const getTask = vi.fn();

      for (const action of ['dismiss_completion', 'confirm_completion'] as const) {
        mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
        const ctx = {
          input: { action, task_id: '3502c6bb' },
          entityMemory: mem,
          workingDocs: {},
          taskRepo: { reopenTask: vi.fn(), completeTask, getTask },
          agentId: 'coordinator',
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        } as unknown as ToolContext;

        const result = await new ResolveLearningDigestHandler().execute(ctx);
        expect(result.success).toBe(false);
        expect((result as { error: string }).error).toMatch(/Ambiguous task_id prefix/);
        expect((result as { error: string }).error).toContain('Follow up');
        expect(completeTask).not.toHaveBeenCalled();
        expect(getTask).not.toHaveBeenCalled();
        const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
        expect(updated[FULL_A]).toEqual(digestMap[FULL_A]);
        expect(updated[FULL_B]).toEqual(digestMap[FULL_B]);
      }
    });

    it('dismiss_completion and confirm_completion miss on unknown id as before', async () => {
      const mem = makeMem();
      const digestMap: CompletionDigestMap = {
        [FULL_A]: { kind: 'confirm', taskId: FULL_A, taskTitle: 'Follow up', note: 'n' },
      };
      mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));

      for (const action of ['dismiss_completion', 'confirm_completion'] as const) {
        const ctx = {
          input: { action, task_id: 'deadbeef' },
          entityMemory: mem,
          workingDocs: {},
          taskRepo: { reopenTask: vi.fn(), completeTask: vi.fn(), getTask: vi.fn() },
          agentId: 'coordinator',
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        } as unknown as ToolContext;

        const result = await new ResolveLearningDigestHandler().execute(ctx);
        expect(result.success).toBe(false);
        expect((result as { error: string }).error).toBe(
          action === 'dismiss_completion'
            ? 'No completion-digest item for task deadbeef'
            : 'No actionable confirm item for task deadbeef',
        );
        const updated = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
        expect(updated[FULL_A]).toEqual(digestMap[FULL_A]);
      }
    });
  });

  describe('digest number high-water mark (#2159 Phase 3)', () => {
    // Three legacy items with no stored n and no mark: every reader derives 1, 2, 3 by createdAt.
    const legacyDigest = (): string =>
      JSON.stringify({
        t1: { kind: 'confirm', taskId: 't1', taskTitle: 'One', note: 'n', createdAt: new Date(Date.now() - 3000).toISOString() },
        t2: { kind: 'confirm', taskId: 't2', taskTitle: 'Two', note: 'n', createdAt: new Date(Date.now() - 2000).toISOString() },
        t3: { kind: 'confirm', taskId: 't3', taskTitle: 'Three', note: 'n', createdAt: new Date(Date.now() - 1000).toISOString() },
      });
    const dismissCtx = (mem: ReturnType<typeof makeMem>, number: number) =>
      ({
        input: { action: 'dismiss_completion', number },
        entityMemory: mem,
        workingDocs: {},
        taskRepo: { reopenTask: vi.fn(), completeTask: vi.fn(), getTask: vi.fn() },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      }) as unknown as ToolContext;

    it('advances the mark to the derived top number before resolving it, so the writer cannot reissue it', async () => {
      const mem = makeMem();
      mem.__values.set(COMPLETION_DIGEST_KEY, legacyDigest());
      const result = await new ResolveLearningDigestHandler().execute(dismissCtx(mem, 3));
      expect(result.success).toBe(true);
      const digest = JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
      expect(Object.keys(digest).sort()).toEqual(['t1', 't2']);
      expect(mem.__values.get(COMPLETION_DIGEST_HIGH_WATER_KEY)).toBe('3');
    });

    it('fails and leaves the digest untouched when the mark write soft-rejects', async () => {
      const mem = makeMem();
      const original = legacyDigest();
      mem.__values.set(COMPLETION_DIGEST_KEY, original);
      (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: { label: string; properties?: Record<string, unknown> }) => {
          if (p.label === COMPLETION_DIGEST_HIGH_WATER_KEY) return { stored: false, action: 'conflict' as const };
          mem.__values.set(p.label, String(p.properties?.value ?? ''));
          return { stored: true, action: 'created' as const };
        },
      );
      const result = await new ResolveLearningDigestHandler().execute(dismissCtx(mem, 3));
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('could not be cleared') });
      expect(mem.__values.get(COMPLETION_DIGEST_KEY)).toBe(original);
    });
  });
});

describe('undo_completion on a change-undo item (#2960)', () => {
  const DUE_BEFORE = '2026-12-20T17:00:00.000Z';
  const WAKE_BEFORE = '2026-12-18T15:00:00.000Z';

  function changeCtx(
    item: Partial<CompletionDigestMap[string]>,
    task: { status: string } | null,
    input: Record<string, unknown> = { action: 'undo_completion', number: 3 },
  ) {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'change-undo', taskId: 't1', taskTitle: 'Send quote', note: 'Updated.', n: 3, ...item },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const taskRepo = {
      getTask: vi.fn(async () => (task ? { id: 't1', ...task } : null)),
      reopenTask: vi.fn(async () => ({ id: 't1', status: 'open' })),
      updateTask: vi.fn(async () => ({ id: 't1' })),
      cancelWakeUpJobs: vi.fn(async () => undefined),
      completeTask: vi.fn(),
    };
    const ctx = {
      input,
      entityMemory: mem,
      workingDocs: {},
      taskRepo,
      agentId: 'coordinator',
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const remaining = () => JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!) as CompletionDigestMap;
    return { ctx, taskRepo, remaining };
  }

  it('restores the due date and description a reschedule touched, and clears the item', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(
      {
        before: { status: 'open', description: 'Old scope', dueAt: DUE_BEFORE, wakeAt: null },
        after: { description: 'New scope', dueAt: '2027-01-05T17:00:00.000Z' },
      },
      { status: 'open' },
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(taskRepo.updateTask).toHaveBeenCalledWith(
      't1',
      { description: 'Old scope', dueAt: new Date(DUE_BEFORE), progressNote: 'Undid the change made from sent mail' },
      'coordinator',
    );
    expect(taskRepo.reopenTask).not.toHaveBeenCalled();
    expect(taskRepo.cancelWakeUpJobs).not.toHaveBeenCalled();
    expect(remaining().t1).toBeUndefined();
  });

  it('retires the queued candidate of the undone send, so a later completion run cannot re-apply it', async () => {
    const queuedFor = (messageId: string) => ({
      messageId, confidence: 'high', reason: 'judge:changed: moved', sentAt: '2026-12-09T15:00:00.000Z',
      subject: 's', recipients: [], taskTitle: 'Send quote', kind: 'changed', change: { dueAt: '2027-01-05T17:00:00.000Z' },
    });
    const run = async (queuedMessageId: string) => {
      const { ctx, remaining } = changeCtx(
        { messageId: 'm-sent', before: { status: 'open', description: 'D', dueAt: DUE_BEFORE, wakeAt: null }, after: { dueAt: '2027-01-05T17:00:00.000Z' } },
        { status: 'open' },
      );
      const mem = (ctx as unknown as { entityMemory: ReturnType<typeof makeMem> }).entityMemory;
      mem.__values.set('sent_observe.completion_candidates', JSON.stringify({ t1: queuedFor(queuedMessageId), t2: queuedFor('m-other') }));
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      return { result, remaining, queue: JSON.parse(mem.__values.get('sent_observe.completion_candidates')!) as Record<string, unknown> };
    };
    const same = await run('m-sent');
    expect(same.result.success).toBe(true);
    expect(Object.keys(same.queue)).toEqual(['t2']);
    expect(same.remaining().t1).toBeUndefined();
    // A newer send's verdict for the same task is a different change: it stays queued.
    const other = await run('m-newer');
    expect(Object.keys(other.queue).sort()).toEqual(['t1', 't2']);
  });

  it('undoing a completion retires its queued done verdict in a mailbox-scoped queue, and only that send', async () => {
    const queuedFor = (messageId: string) => ({
      messageId, confidence: 'high', reason: 'judge:done: sent', sentAt: '2026-12-09T15:00:00.000Z',
      subject: 's', recipients: [], taskTitle: 'Send quote', kind: 'done',
    });
    const run = async (queuedMessageId: string) => {
      const { ctx, remaining } = changeCtx({ kind: 'undo', messageId: 'm-sent' }, { status: 'done' });
      const mem = (ctx as unknown as { entityMemory: ReturnType<typeof makeMem> }).entityMemory;
      (ctx as unknown as { principalMailboxes: unknown }).principalMailboxes = {
        list: async () => [{ id: 'mb1', triageStartAt: null }],
        isFallbackActive: async () => false,
      };
      const key = scopedKey({ id: 'mb1', legacy: true }, COMPLETION_CANDIDATES_KEY);
      mem.__values.set(key, JSON.stringify({ t1: queuedFor(queuedMessageId), t2: queuedFor('m-other') }));
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      return { result, remaining, queue: JSON.parse(mem.__values.get(key)!) as Record<string, unknown> };
    };
    const same = await run('m-sent');
    expect(same.result.success).toBe(true);
    expect(Object.keys(same.queue)).toEqual(['t2']);
    expect(same.remaining().t1).toBeUndefined();
    const other = await run('m-newer');
    expect(Object.keys(other.queue).sort()).toEqual(['t1', 't2']);
  });

  it('restores only the fields the change touched, and clears a due date that was unset before', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'Keep', dueAt: null, wakeAt: null },
        after: { dueAt: '2027-01-05T17:00:00.000Z' },
      },
      { status: 'open' },
    );
    await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.updateTask).toHaveBeenCalledWith(
      't1',
      { dueAt: null, progressNote: expect.any(String) },
      'coordinator',
    );
  });

  it('reopens a cancelled task from cancelled, then restores its status and wake', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(
      {
        before: { status: 'waiting', description: 'D', dueAt: null, wakeAt: WAKE_BEFORE },
        after: { status: 'cancelled', wakeAt: '2027-01-02T15:00:00.000Z' },
      },
      { status: 'cancelled' },
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(taskRepo.reopenTask).toHaveBeenCalledWith('t1', expect.any(String), 'coordinator', { from: ['cancelled'] });
    expect(taskRepo.updateTask).toHaveBeenCalledWith(
      't1',
      { status: 'waiting', wakeAt: new Date(WAKE_BEFORE), progressNote: expect.any(String) },
      'coordinator',
    );
    expect(remaining().t1).toBeUndefined();
  });

  it('cancels the wake when the task is known to have had none before the change', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null, wakeAtKnown: true },
        after: { wakeAt: '2027-01-02T15:00:00.000Z' },
      },
      { status: 'open' },
    );
    await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.cancelWakeUpJobs).toHaveBeenCalledWith('t1');
  });

  // B: an item written before the flag (or with an unread wake) may hide a live follow-up.
  it('leaves the wake alone, and says so, when the earlier wake is not known', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null },
        after: { wakeAt: '2027-01-02T15:00:00.000Z' },
      },
      { status: 'open' },
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.cancelWakeUpJobs).not.toHaveBeenCalled();
    expect((result as { data: { detail: string } }).data.detail).toContain('the next check (its earlier time is not known)');
  });

  it('reports a restored task whose wake could not be cancelled apart from a failed restore', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null, wakeAtKnown: true },
        after: { wakeAt: '2027-01-02T15:00:00.000Z' },
      },
      { status: 'open' },
    );
    taskRepo.cancelWakeUpJobs.mockRejectedValueOnce(new Error('db down'));
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.updateTask).toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('previous values were restored, but its scheduled check could not be cancelled') });
    expect(remaining().t1).toBeDefined();
    expect(ctx.log.error).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1' }), expect.stringContaining('wake could not be cancelled'));
  });

  it('cancels a revived wake when undoing a cancellation of a task that had none', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null, wakeAtKnown: true },
        after: { status: 'cancelled' },
      },
      { status: 'cancelled' },
    );
    await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.reopenTask).toHaveBeenCalled();
    expect(taskRepo.cancelWakeUpJobs).toHaveBeenCalledWith('t1');
  });

  it('a retry on the already-reopened task still cancels the revived wake', async () => {
    // The first call reopened the task, then the wake cancel failed; the retry finds it open.
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null, wakeAtKnown: true },
        after: { status: 'cancelled' },
      },
      { status: 'open' },
    );
    await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.reopenTask).not.toHaveBeenCalled();
    expect(taskRepo.cancelWakeUpJobs).toHaveBeenCalledWith('t1');
  });

  it('keeps the revived wake when undoing a cancellation of a follow-up that had one', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: '2026-12-14T14:00:00.000Z' },
        after: { status: 'cancelled' },
      },
      { status: 'cancelled' },
    );
    await new ResolveLearningDigestHandler().execute(ctx);
    expect(taskRepo.reopenTask).toHaveBeenCalled();
    expect(taskRepo.cancelWakeUpJobs).not.toHaveBeenCalled();
  });

  it('still restores when the due date was edited by hand since the change', async () => {
    // The task's current due date is not read: the principal asked for the previous version.
    const { ctx, taskRepo, remaining } = changeCtx(
      {
        before: { status: 'open', description: 'D', dueAt: DUE_BEFORE, wakeAt: null },
        after: { dueAt: '2027-01-05T17:00:00.000Z' },
      },
      { status: 'open' },
    );
    (taskRepo.getTask as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 't1', status: 'open', dueAt: new Date('2027-02-01T00:00:00Z') });
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(taskRepo.updateTask).toHaveBeenCalledWith('t1', expect.objectContaining({ dueAt: new Date(DUE_BEFORE) }), 'coordinator');
    expect(remaining().t1).toBeUndefined();
  });

  // M: undo clears a description the task did not have before, rather than leaving the change's text.
  it('restores an empty description as null', async () => {
    const { ctx, taskRepo } = changeCtx(
      {
        before: { status: 'open', description: null, dueAt: DUE_BEFORE, wakeAt: null },
        after: { description: 'New', dueAt: '2027-01-05T17:00:00.000Z' },
      },
      { status: 'open' },
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect((result as { data: { detail: string } }).data.detail).not.toContain('except');
    expect(taskRepo.updateTask).toHaveBeenCalledWith('t1', { description: null, dueAt: new Date(DUE_BEFORE), progressNote: expect.any(String) }, 'coordinator');
  });

  it('keeps the item and changes nothing when the task is gone', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(
      { before: { status: 'open', description: 'D', dueAt: null, wakeAt: null }, after: { dueAt: '2027-01-05T17:00:00.000Z' } },
      null,
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('not found');
    expect(taskRepo.updateTask).not.toHaveBeenCalled();
    expect(remaining().t1).toBeDefined();
  });

  it.each([
    ['done', { dueAt: '2027-01-05T17:00:00.000Z' }],
    ['cancelled', { dueAt: '2027-01-05T17:00:00.000Z' }],
  ])('refuses and keeps the item when the task is %s and the change did not cancel it', async (status, after) => {
    const { ctx, taskRepo, remaining } = changeCtx(
      { before: { status: 'open', description: 'D', dueAt: null, wakeAt: null }, after },
      { status },
    );
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('since the change');
    expect(taskRepo.updateTask).not.toHaveBeenCalled();
    expect(taskRepo.reopenTask).not.toHaveBeenCalled();
    expect(remaining().t1).toBeDefined();
  });

  it('dismiss_completion drops a change-undo item and a fact-conflict item without touching the task', async () => {
    for (const kind of ['change-undo', 'fact-conflict'] as const) {
      const { ctx, taskRepo, remaining } = changeCtx(
        kind === 'change-undo'
          ? { before: { status: 'open', description: 'D', dueAt: null, wakeAt: null }, after: { dueAt: '2027-01-05T17:00:00.000Z' } }
          : { kind, taskId: 'fact-conflict:n1:email', note: 'Conflict' },
        { status: 'open' },
        { action: 'dismiss_completion', number: 3 },
      );
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(true);
      expect(taskRepo.updateTask).not.toHaveBeenCalled();
      expect(remaining().t1).toBeUndefined();
    }
  });

  const CANCEL_ITEM = {
    before: { status: 'waiting', description: 'D', dueAt: null, wakeAt: WAKE_BEFORE },
    after: { status: 'cancelled' as const },
  };

  it('keeps the item and errors when reopenTask returns null', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(CANCEL_ITEM, { status: 'cancelled' });
    (taskRepo.reopenTask as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('could not be reopened');
    expect(taskRepo.updateTask).not.toHaveBeenCalled();
    expect(remaining().t1).toBeDefined();
  });

  it('keeps the item when updateTask throws after the reopen; a retry on the open task skips the reopen and clears', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(CANCEL_ITEM, { status: 'cancelled' });
    (taskRepo.updateTask as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error('value "secret task text" too long'), { code: '22001' }));
    const first = await new ResolveLearningDigestHandler().execute(ctx);
    expect(first.success).toBe(false);
    expect((first as { error: string }).error).toContain('already reopened');
    // R: class and code only, in the log and the result; never the error's text.
    expect(ctx.log.error).toHaveBeenCalledWith({ errName: 'Error', errCode: '22001', taskId: 't1' }, expect.stringContaining('restoring the previous values failed'));
    expect((first as { error: string }).error).not.toContain('secret task text');
    expect(remaining().t1).toBeDefined();

    (taskRepo.getTask as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 't1', status: 'open' });
    (taskRepo.reopenTask as ReturnType<typeof vi.fn>).mockClear();
    const retry = await new ResolveLearningDigestHandler().execute(ctx);
    expect(retry.success).toBe(true);
    expect(taskRepo.reopenTask).not.toHaveBeenCalled();
    expect(taskRepo.updateTask).toHaveBeenLastCalledWith('t1', expect.objectContaining({ status: 'waiting' }), 'coordinator');
    expect(remaining().t1).toBeUndefined();
  });

  it('reports a failed clear after a restore, and a replay converges and clears', async () => {
    const { ctx, taskRepo, remaining } = changeCtx(
      { before: { status: 'open', description: 'D', dueAt: DUE_BEFORE, wakeAt: null }, after: { dueAt: '2027-01-05T17:00:00.000Z' } },
      { status: 'open' },
    );
    const mem = (ctx as unknown as { entityMemory: EntityMemory }).entityMemory;
    const store = mem.storeFact as ReturnType<typeof vi.fn>;
    const original = store.getMockImplementation()! as (p: unknown) => Promise<unknown>;
    store.mockImplementation(async (p: { label: string; properties?: Record<string, unknown> }) =>
      p.label === COMPLETION_DIGEST_KEY ? { stored: false, action: 'conflict' as const } : original(p));
    const first = await new ResolveLearningDigestHandler().execute(ctx);
    expect(first.success).toBe(false);
    expect((first as { error: string }).error).toMatch(/was restored, but the digest item could not be cleared.*retry/);
    expect(taskRepo.updateTask).toHaveBeenCalledTimes(1);
    expect(remaining().t1).toBeDefined();

    store.mockImplementation(original);
    const replay = await new ResolveLearningDigestHandler().execute(ctx);
    expect(replay.success).toBe(true);
    expect(remaining().t1).toBeUndefined();
  });

  it('errors and keeps the item when the change-undo item has no before or after', async () => {
    for (const item of [{ after: { dueAt: null } }, { before: { status: 'open', description: 'D', dueAt: null, wakeAt: null } }]) {
      const { ctx, taskRepo, remaining } = changeCtx(item, { status: 'open' });
      const result = await new ResolveLearningDigestHandler().execute(ctx);
      expect(result.success).toBe(false);
      expect(taskRepo.updateTask).not.toHaveBeenCalled();
      expect(taskRepo.reopenTask).not.toHaveBeenCalled();
      expect(JSON.stringify(remaining())).toContain('t1');
    }
  });

  it('undo_completion refuses a fact-conflict item', async () => {
    const { ctx } = changeCtx({ kind: 'fact-conflict', note: 'Conflict' }, { status: 'open' });
    const result = await new ResolveLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain("digest has 'fact-conflict'");
  });
});
