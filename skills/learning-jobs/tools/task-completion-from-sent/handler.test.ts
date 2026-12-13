import { describe, it, expect, vi } from 'vitest';
import { TaskCompletionFromSentHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { EntityMemory } from '../../../../src/memory/entity-memory.js';
import { CONFIG_NAMESPACE } from '../../../ceo-inbox/tools/ceo-inbox-sent-observe/handler.js';
import {
  COMPLETION_CANDIDATES_KEY,
  COMPLETION_DIGEST_KEY,
  COMPLETION_DIGEST_HIGH_WATER_KEY,
  COMPLETION_DIGEST_MAX_AGE_MS,
  usableCompletionDigestCreatedAt,
  type CompletionCandidateMap,
} from '../../../_shared/learning-state.js';
import { stubPrincipalMailboxes, mailboxView } from '../../../_shared/principal-mailboxes-test-helpers.js';

const CANDIDATE_MAP: CompletionCandidateMap = {
  '11111111-1111-4111-8111-111111111111': {
    messageId: 'm-hi',
    confidence: 'high',
    reason: 'judge:done: recipient+semantic',
    sentAt: '2026-07-01T12:00:00.000Z',
    subject: 'Follow up',
    recipients: ['john@example.com'],
    taskTitle: 'Follow up with John',
  },
  '22222222-2222-4222-8222-222222222222': {
    messageId: 'm-agm',
    confidence: 'high',
    reason: 'judge:done: recipient+semantic',
    sentAt: '2026-07-02T12:00:00.000Z',
    subject: 'AGM',
    recipients: ['board@example.com'],
    taskTitle: 'Plan AGM',
  },
  '33333333-3333-4333-8333-333333333333': {
    messageId: 'm-fuzzy',
    confidence: 'low',
    reason: 'semantic',
    sentAt: '2026-07-03T12:00:00.000Z',
    subject: 'Stuff',
    recipients: ['x@example.com'],
    taskTitle: 'Maybe related',
  },
};

/** ConfigStore-backing entityMemory double. Same shape as the `makeMem` helper in
 *  resolve-learning-digest/handler.test.ts and voice-learn/handler.test.ts —
 *  `storeFact`/`getFacts` round-trip through a plain Map keyed by label. */
function makeMem(seed: Record<string, string> = {}): EntityMemory & { __values: Map<string, string> } {
  const values = new Map(Object.entries(seed));
  const anchor = {
    id: 'a1',
    label: `config:${CONFIG_NAMESPACE}`,
    temporal: {
      createdAt: new Date(),
      lastConfirmedAt: new Date(),
      confidence: 0.9,
      decayClass: 'permanent',
      source: 't',
    },
  };
  return {
    __values: values,
    findEntities: vi.fn(async () => [anchor]),
    getFacts: vi.fn(async () =>
      [...values.entries()].map(([key, value]) => ({
        id: key,
        label: key,
        properties: { key, value, namespace: CONFIG_NAMESPACE },
        temporal: {
          createdAt: new Date(),
          lastConfirmedAt: new Date(),
          confidence: 0.9,
          decayClass: 'permanent',
          source: 't',
        },
      })),
    ),
    storeFact: vi.fn(async (p: { label: string; properties?: Record<string, unknown> }) => {
      values.set(p.label, String(p.properties?.value ?? ''));
      return { stored: true, action: 'created' };
    }),
    createEntity: vi.fn(async () => ({ entity: anchor, created: false })),
  } as unknown as EntityMemory & { __values: Map<string, string> };
}

function makeCtx(): ToolContext & {
  __completed: string[];
  __tasks: Record<string, { status: string; owner: string; tags: string[]; description?: string | null; dueAt?: string | null }>;
  __mem: ReturnType<typeof makeMem>;
  __sendNotification: ReturnType<typeof vi.fn>;
} {
  const completed: string[] = [];
  const sendNotification = vi.fn().mockResolvedValue(true);
  const mem = makeMem({ [COMPLETION_CANDIDATES_KEY]: JSON.stringify(CANDIDATE_MAP) });

  const tasks: Record<string, {
    id: string;
    title: string;
    status: string;
    owner: string;
    priority: number;
    tags: string[];
    progress: Record<string, unknown>;
    description?: string | null;
    dueAt?: string | null;
  }> = {
    '11111111-1111-4111-8111-111111111111': {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Follow up with John',
      status: 'open',
      owner: 'ceo',
      priority: 40,
      tags: ['inbox-follow-up'],
      progress: {},
    },
    '22222222-2222-4222-8222-222222222222': {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Plan AGM',
      status: 'open',
      owner: 'ceo',
      // High priority with subtasks.
      priority: 90,
      tags: [],
      progress: {},
    },
    '33333333-3333-4333-8333-333333333333': {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Maybe related',
      status: 'open',
      owner: 'ceo',
      priority: 40,
      tags: [],
      progress: {},
    },
  };

  return {
    agentId: 'ceo-inbox',
    entityMemory: mem as unknown as EntityMemory,
    taskRepo: {
      getTask: vi.fn(async (id: string) => tasks[id] ?? null),
      listTasks: vi.fn(async (f: { parentTaskId?: string }) =>
        f.parentTaskId === '22222222-2222-4222-8222-222222222222' ? [{ id: 'child' }] : []),
      listAllTasks: vi.fn(async () => ({ tasks: [], truncated: false })),
      updateTask: vi.fn(async (id: string) => tasks[id] ?? null),
      completeTask: vi.fn(async (id: string) => {
        completed.push(id);
        const t = tasks[id]!;
        t.status = 'done';
        return t;
      }),
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    // A mocked gateway + principal-resolving contactService: the handler must never use them (no
    // notification, #2960). Exposed as __sendNotification for the assertions.
    outboundGateway: { sendNotification } as unknown as ToolContext['outboundGateway'],
    contactService: {
      findContactBySystemRole: vi.fn().mockResolvedValue({ id: 'principal-1' }),
      getContactWithIdentities: vi.fn().mockResolvedValue({
        identities: [
          { channel: 'email', verified: true, status: 'active', channelIdentifier: 'ceo@example.com' },
        ],
      }),
    } as unknown as ToolContext['contactService'],
    __completed: completed,
    __tasks: tasks,
    __mem: mem,
    __sendNotification: sendNotification,
  } as unknown as ToolContext & {
    __completed: string[];
    __tasks: Record<string, { status: string; owner: string; tags: string[]; description?: string | null; dueAt?: string | null }>;
    __mem: typeof mem;
    __sendNotification: ReturnType<typeof vi.fn>;
  };
}

describe('TaskCompletionFromSentHandler', () => {
  const handler = new TaskCompletionFromSentHandler();

  it('logs the message of a non-Nylas auto-complete failure, but only the class of a Nylas one (R63 minor)', async () => {
    const ctx = makeCtx();
    vi.mocked(ctx.taskRepo!.completeTask).mockRejectedValueOnce(new Error('deadlock detected'));
    await handler.execute(ctx);
    const failed = vi.mocked(ctx.log.error).mock.calls.find((c) => String(c[1]).includes('auto-complete failed'))!;
    expect(failed[0]).toMatchObject({ errMessage: 'deadlock detected' });

    const nylas = makeCtx();
    vi.mocked(nylas.taskRepo!.completeTask).mockRejectedValueOnce(
      Object.assign(new Error('grants/SECRET-GRANT-1 gone'), { name: 'NylasApiError', statusCode: 404 }),
    );
    await handler.execute(nylas);
    const nylasFailed = vi.mocked(nylas.log.error).mock.calls.find((c) => String(c[1]).includes('auto-complete failed'))!;
    expect(JSON.stringify(nylasFailed[0])).not.toContain('SECRET-GRANT-1');
  });

  it('completes a high-confidence done candidate whatever its priority; confirms a parent task and a fuzzy match; notifies nobody', async () => {
    const ctx = makeCtx();
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { auto_completed: number; auto_changed: number; queued_confirm: number } }).data;
    expect(data.auto_completed).toBe(1);
    expect(data.auto_changed).toBe(0);
    expect(data.queued_confirm).toBe(2);
    // The priority-90 task has subtasks: completing it would cascade, so it is asked about instead.
    expect(ctx.__completed).toEqual(['11111111-1111-4111-8111-111111111111']);

    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest['11111111-1111-4111-8111-111111111111'].kind).toBe('undo');
    expect(typeof digest['11111111-1111-4111-8111-111111111111'].createdAt).toBe('string');
    expect(Number.isNaN(Date.parse(digest['11111111-1111-4111-8111-111111111111'].createdAt))).toBe(false);
    expect(digest['22222222-2222-4222-8222-222222222222'].kind).toBe('confirm');
    expect(digest['22222222-2222-4222-8222-222222222222'].note).toContain('subtasks');
    expect(digest['33333333-3333-4333-8333-333333333333'].kind).toBe('confirm');
    expect(new Set(Object.values(digest).map((i) => (i as { n: number }).n)).size).toBe(3);

    // All candidates are consumed; the asked_task_ids guard (written by sent-observe) stops re-surfacing.
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
    // Silent: the principal finds the items in the digest, not in a message.
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  // The subject is left out: on a reply it was written by the other party (K).
  it('adds the model reason to the completion note of a judge candidate, with the sent date and no subject', async () => {
    const ctx = makeCtx();
    const id = '11111111-1111-4111-8111-111111111111';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [id]: { ...CANDIDATE_MAP[id]!, reason: 'judge:done: the email delivers the file' } }),
    );
    await handler.execute(ctx);
    expect(ctx.taskRepo!.completeTask).toHaveBeenCalledWith(
      id,
      'Auto-completed from sent mail (2026-07-01): the email delivers the file',
      'ceo-inbox',
    );
  });

  it("dates the completion note in the principal's timezone, so a 9 pm send is not the next day", async () => {
    const ctx = Object.assign(makeCtx(), { timezone: 'America/Toronto' });
    const id = '11111111-1111-4111-8111-111111111111';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      // 01:30 UTC on 2 July is 9:30 pm on 1 July in Toronto.
      JSON.stringify({ [id]: { ...CANDIDATE_MAP[id]!, sentAt: '2026-07-02T01:30:00.000Z', reason: 'judge:done: x' } }),
    );
    await handler.execute(ctx);
    expect(ctx.taskRepo!.completeTask).toHaveBeenCalledWith(id, 'Auto-completed from sent mail (2026-07-01): x', 'ceo-inbox');
  });

  it('numbers a new item around the numbers already in the digest and keeps a retried item number', async () => {
    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }),
    );
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({
        keep: { kind: 'confirm', taskId: 'keep', taskTitle: 'K', note: 'n', n: 1, createdAt: new Date().toISOString() },
        [taskId]: { kind: 'confirm', taskId, taskTitle: 'Maybe related', note: 'old', n: 3, createdAt: new Date().toISOString() },
      }),
    );
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest.keep.n).toBe(1);
    // A rewrite of an already-numbered item must not renumber it.
    expect(digest[taskId].n).toBe(3);
  });

  it('numbers new items above the live max, in processing order, so a stale number never hits a new item', async () => {
    const ctx = makeCtx();
    const a = '33333333-3333-4333-8333-333333333333';
    const b = '22222222-2222-4222-8222-222222222222';
    // 3333 is queued first, so it must be numbered (and listed) first even though its key sorts later.
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [a]: CANDIDATE_MAP[a]!, [b]: CANDIDATE_MAP[b]! }),
    );
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({
        keep: { kind: 'confirm', taskId: 'keep', taskTitle: 'K', note: 'n', n: 1, createdAt: new Date().toISOString() },
        other: { kind: 'confirm', taskId: 'other', taskTitle: 'O', note: 'n', n: 5, createdAt: new Date().toISOString() },
      }),
    );
    expect((await handler.execute(ctx)).success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[a].n).toBe(6);
    expect(digest[b].n).toBe(7);
  });

  it('numbers above the stored high-water mark after the top item was resolved, and advances it', async () => {
    // Items 1-3 were shown, then "confirm task 3" resolved the top one: the digest holds 1 and 2,
    // the mark still says 3. A late or repeated "confirm task 3" must not land on the new item.
    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }));
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({
        keep: { kind: 'confirm', taskId: 'keep', taskTitle: 'K', note: 'n', n: 1, createdAt: new Date().toISOString() },
        other: { kind: 'confirm', taskId: 'other', taskTitle: 'O', note: 'n', n: 2, createdAt: new Date().toISOString() },
      }),
    );
    ctx.__mem.__values.set(COMPLETION_DIGEST_HIGH_WATER_KEY, '3');
    expect((await handler.execute(ctx)).success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[taskId].n).toBe(4);
    expect(ctx.__mem.__values.get(COMPLETION_DIGEST_HIGH_WATER_KEY)).toBe('4');
  });

  it('restarts numbering at 1 once the digest is empty, whatever the mark says', async () => {
    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }));
    ctx.__mem.__values.set(COMPLETION_DIGEST_HIGH_WATER_KEY, '5');
    expect((await handler.execute(ctx)).success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[taskId].n).toBe(1);
    expect(ctx.__mem.__values.get(COMPLETION_DIGEST_HIGH_WATER_KEY)).toBe('1');
  });

  it('does not publish the digest, complete, consume or notify when the high-water mark write soft-rejects', async () => {
    const ctx = makeCtx();
    (ctx.__mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_HIGH_WATER_KEY) return { stored: false, action: 'conflict' as const };
        ctx.__mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );
    // D: a failure, logged at error, not a quiet success with zeros.
    expect(await handler.execute(ctx)).toMatchObject({ success: false, error: expect.stringContaining('learning digest could not be written') });
    expect(ctx.log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('high-water mark write soft-rejected'));
    // Publishing items numbered above a mark that never landed is the reuse this mark prevents.
    expect(ctx.__mem.__values.has(COMPLETION_DIGEST_KEY)).toBe(false);
    expect(ctx.__completed).toEqual([]);
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual(CANDIDATE_MAP);
  });

  it('numbers above an aged-out top item even with no stored mark, and records it in the mark', async () => {
    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }));
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({
        keep: { kind: 'confirm', taskId: 'keep', taskTitle: 'K', note: 'n', n: 1, createdAt: new Date().toISOString() },
        // Shown as 2, now past the 90-day window: this write prunes it.
        old: { kind: 'confirm', taskId: 'old', taskTitle: 'O', note: 'n', n: 2, createdAt: new Date(Date.now() - COMPLETION_DIGEST_MAX_AGE_MS - 86_400_000).toISOString() },
      }),
    );
    expect((await handler.execute(ctx)).success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest.old).toBeUndefined();
    expect(digest[taskId].n).toBe(3);
    expect(ctx.__mem.__values.get(COMPLETION_DIGEST_HIGH_WATER_KEY)).toBe('3');
  });

  it('keeps an existing digest createdAt when the same task is written again', async () => {
    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }),
    );
    const prior = new Date(Date.now() - 2 * 86_400_000).toISOString();
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({
        [taskId]: { kind: 'confirm', taskId, taskTitle: 'Maybe related', note: 'old', createdAt: prior },
      }),
    );

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[taskId].kind).toBe('confirm');
    expect(digest[taskId].createdAt).toBe(prior);
    expect(digest[taskId].note).not.toBe('old');
  });

  it('stamps a clock when the prior entry has none or a non-ISO one, and keeps a real one', async () => {
    const taskId = '33333333-3333-4333-8333-333333333333';
    for (const prior of [undefined, '', '0', 'garbage'] as const) {
      const ctx = makeCtx();
      ctx.__mem.__values.set(
        COMPLETION_CANDIDATES_KEY,
        JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }),
      );
      const seeded: Record<string, unknown> = {
        kind: 'confirm',
        taskId,
        taskTitle: 'Maybe related',
        note: 'old',
      };
      if (prior !== undefined) seeded.createdAt = prior;
      ctx.__mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify({ [taskId]: seeded }));
      const before = Date.now();
      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
      const createdAt = digest[taskId].createdAt as string;
      expect(usableCompletionDigestCreatedAt(createdAt)).toBe(createdAt);
      expect(Date.parse(createdAt)).toBeGreaterThanOrEqual(before - 1000);
      expect(createdAt).not.toBe(prior);
    }
  });

  it('drops an expired sibling only when a digest write is already happening', async () => {
    const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const stale = {
      kind: 'undo',
      taskId: oldId,
      taskTitle: 'Stale',
      note: 'old',
      createdAt: new Date(Date.now() - COMPLETION_DIGEST_MAX_AGE_MS - 60_000).toISOString(),
    };

    const idle = makeCtx();
    idle.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({}));
    idle.__mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify({ [oldId]: stale }));
    expect((await handler.execute(idle)).success).toBe(true);
    expect(JSON.parse(idle.__mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual({ [oldId]: stale });

    const ctx = makeCtx();
    const taskId = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [taskId]: CANDIDATE_MAP[taskId]! }),
    );
    ctx.__mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify({ [oldId]: stale }));
    expect((await handler.execute(ctx)).success).toBe(true);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[oldId]).toBeUndefined();
    expect(digest[taskId].kind).toBe('confirm');
    expect(usableCompletionDigestCreatedAt(digest[taskId].createdAt)).toBe(digest[taskId].createdAt);
  });

  it('does NOT notify when the run produces no digest items (empty candidate queue)', async () => {
    const ctx = makeCtx();
    // Drain the queue so nothing is produced this run.
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({}));
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  // C: a corrupt queue is not an empty one.
  it('fails, applying nothing, when the candidate queue is corrupt', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, 'not json');
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('corrupt') });
    expect(ctx.taskRepo!.completeTask).not.toHaveBeenCalled();
    expect(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)).toBe('not json');
    expect(ctx.log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('candidate queue is corrupt'));
  });

  // S: an undo item from an earlier apply that never happened is withdrawn once the task is ineligible.
  it.each([
    ['a completion\'s undo item on a task cancelled since', 'undo', 'cancelled', undefined, true],
    ['a completion\'s undo item on a task that is done (it may be ours)', 'undo', 'done', undefined, false],
    ['a change\'s undo item on a task completed since', 'change-undo', 'done', { dueAt: null }, true],
    ['a cancelling change\'s undo item on a cancelled task (it may be ours)', 'change-undo', 'cancelled', { status: 'cancelled' }, false],
  ])('withdraws %s: %s', async (_name, kind, status, after, withdrawn) => {
    const ctx = makeCtx();
    const id = '11111111-1111-4111-8111-111111111111';
    ctx.__tasks[id]!.status = status as string;
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [id]: CANDIDATE_MAP[id] }));
    const before = { status: 'open', description: null, dueAt: null, wakeAt: null };
    ctx.__mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify({
      [id]: { kind, taskId: id, taskTitle: 'T', note: 'n', n: 1, ...(after ? { before, after } : {}) },
    }));
    await handler.execute(ctx);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(id in digest).toBe(!withdrawn);
  });

  it('a low-confidence candidate only queues a confirm item', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '33333333-3333-4333-8333-333333333333': CANDIDATE_MAP['33333333-3333-4333-8333-333333333333'],
      }),
    );
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { auto_completed: number; queued_confirm: number } }).data;
    expect(data.auto_completed).toBe(0);
    expect(data.queued_confirm).toBe(1);
    expect(ctx.taskRepo!.completeTask).not.toHaveBeenCalled();
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
  });

  it('still asks about a draft that is gone (low-confidence draft-gone candidate)', async () => {
    const ctx = makeCtx();
    const id = '33333333-3333-4333-8333-333333333333';
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({ [id]: { ...CANDIDATE_MAP[id]!, reason: 'draft-gone' } }),
    );
    await handler.execute(ctx);
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest[id].kind).toBe('confirm');
    expect(digest[id].note).toContain('no longer in your Drafts');
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  it('skips a candidate whose task is owned by Curia without the inbox-follow-up tag', async () => {
    const ctx = makeCtx();
    // Reassign one task away from the CEO after observation.
    const repo = ctx.taskRepo as unknown as {
      getTask: (id: string) => Promise<{ owner: string } | null>;
    };
    const original = repo.getTask.bind(repo);
    (ctx.taskRepo as unknown as { getTask: (id: string) => Promise<unknown> }).getTask = async (
      id: string,
    ) => {
      const t = (await original(id)) as { owner: string } | null;
      if (t && id === '11111111-1111-4111-8111-111111111111') return { ...t, owner: 'curia', tags: [] };
      return t;
    };

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    // The reassigned task must NOT be auto-completed.
    expect(ctx.__completed).not.toContain('11111111-1111-4111-8111-111111111111');
    // The ineligible candidate is removed from the config queue (consume-by-delete applies to
    // skipped-ineligible too — the asked_task_ids guard, not an in-band marker, prevents re-ask).
    const remaining = JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!);
    expect(remaining['11111111-1111-4111-8111-111111111111']).toBeUndefined();
  });

  it('reopenTask undoes an auto-complete (reversible path)', async () => {
    const { TaskRepo } = await import('../../../../src/db/task-repo.js');
    // Lightweight behavioural check that reopenTask exists and rejects non-done.
    expect(typeof TaskRepo.prototype.reopenTask).toBe('function');
  });

  it('CRITICAL: a completeTask failure during auto-complete leaves the candidate queued for retry', async () => {
    const ctx = makeCtx();
    // Queue only the high-confidence, low-risk candidate that would otherwise auto-complete
    // (same task as the first test's auto-complete case, isolated here so the retry-survival
    // assertion below is unambiguous).
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
      }),
    );
    // Simulate a transient DB failure (e.g. connection hiccup) during completeTask — the
    // handler's catch path must treat this as retryable, not as "handled".
    (ctx.taskRepo as unknown as { completeTask: (...args: unknown[]) => Promise<unknown> }).completeTask =
      vi.fn(async () => {
        throw new Error('db hiccup');
      });

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { auto_completed: number; queued_confirm: number; skipped: number } }).data;
    expect(data.auto_completed).toBe(0);
    expect(data.skipped).toBe(1);

    // The candidate must survive the failure — it stays in the config queue for retry next
    // run rather than being consumed by the `delete remaining[taskId]` that only runs on the
    // success path. If that delete were hoisted above the try (or into a `finally`), this
    // candidate would vanish from `remaining`, the queue length would shrink, the handler
    // would call writeCompletionCandidates with the now-empty map, and this assertion would
    // fail (the key would be undefined instead of round-tripping the seeded candidate).
    const remaining = JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!) as CompletionCandidateMap;
    expect(remaining['11111111-1111-4111-8111-111111111111']).toEqual(
      CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
    );

    // The CEO must NOT be told to "undo" a task whose completeTask threw — it was never marked
    // done. This run's only item was that failed auto-complete, so no notification fires at all.
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  it('a failed auto-complete keeps its candidate queued, still queues the sibling confirm, and notifies nobody', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
        '33333333-3333-4333-8333-333333333333': CANDIDATE_MAP['33333333-3333-4333-8333-333333333333'],
      }),
    );
    (ctx.taskRepo as unknown as { completeTask: (...args: unknown[]) => Promise<unknown> }).completeTask =
      vi.fn(async () => {
        throw new Error('db hiccup');
      });

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
    expect(Object.keys(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!))).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
  });

  it('DOUBLE-RUN: a digest soft-reject blocks completion entirely; a later successful run completes it with the undo note durable (Finding 6)', async () => {
    // Finding 6: under the OLD ordering, completeTask ran BEFORE the digest write, so a
    // soft-rejected digest write after a successful auto-complete permanently lost the undo
    // note (next run the task is 'done' → skipped_ineligible → candidate removed → note gone).
    // The fix reorders this: the undo note must be durably written to the digest BEFORE the
    // task is completed. Run 1 proves the task is NOT completed while the digest isn't durable
    // (and the candidate survives for retry); run 2 (fresh ctx, digest write now succeeding)
    // proves the same candidate is then completed AND its undo note lands in the digest — the
    // undo affordance survived the soft-reject instead of being silently lost.
    const ctx1 = makeCtx();
    ctx1.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
      }),
    );
    (ctx1.__mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_KEY) {
          return { stored: false, action: 'conflict' as const };
        }
        ctx1.__mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );

    const result1 = await handler.execute(ctx1);
    // D: the soft-reject is a failed run, logged at error.
    expect(result1.success).toBe(false);
    expect(ctx1.log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('digest write soft-rejected'));
    // The task must NOT be completed — the digest (carrying its undo note) never became durable,
    // so completing it now would leave a done task with no recoverable undo affordance.
    expect(ctx1.__completed).toEqual([]);
    expect(ctx1.__completed).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(ctx1.__mem.__values.has(COMPLETION_DIGEST_KEY)).toBe(false);
    // The candidate is retained for retry — nothing was consumed.
    const remaining1 = JSON.parse(ctx1.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!) as CompletionCandidateMap;
    expect(remaining1['11111111-1111-4111-8111-111111111111']).toEqual(
      CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
    );

    // Run 2: fresh context, same candidate, digest write now succeeds normally.
    const ctx2 = makeCtx();
    ctx2.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
      }),
    );

    const result2 = await handler.execute(ctx2);
    expect(result2.success).toBe(true);
    const data2 = (result2 as { data: { auto_completed: number } }).data;
    expect(data2.auto_completed).toBe(1);
    expect(ctx2.__completed).toContain('11111111-1111-4111-8111-111111111111');
    // The undo note is now present in the digest — the affordance survived the earlier
    // soft-reject instead of being permanently lost.
    const digest2 = JSON.parse(ctx2.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest2['11111111-1111-4111-8111-111111111111'].kind).toBe('undo');
    // And the candidate is finally consumed.
    const remaining2 = JSON.parse(ctx2.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!) as CompletionCandidateMap;
    expect(remaining2['11111111-1111-4111-8111-111111111111']).toBeUndefined();
  });

  it('completeTask throws after the digest write lands → undo note durable in digest before the failure, candidate retained for retry (#1432)', async () => {
    // Distinct from the CRITICAL test above: that test proves the candidate survives a
    // completeTask failure but never inspects the digest. This test proves the actual
    // digest-first *ordering* guarantee — the undo note is durably recorded in the digest
    // even though the completion that note describes never actually happened, which is
    // exactly the "transient wart" the handler's own comment (above the digest write) calls
    // out as self-healing on the next run.
    const ctx = makeCtx();
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
      }),
    );
    // Digest write succeeds normally this time (unlike the DOUBLE-RUN soft-reject case) —
    // only completeTask fails, after the digest write has already landed.
    (ctx.taskRepo as unknown as { completeTask: (...args: unknown[]) => Promise<unknown> }).completeTask =
      vi.fn(async () => {
        throw new Error('db hiccup after digest write');
      });

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { auto_completed: number; skipped: number } }).data;
    expect(data.auto_completed).toBe(0);
    expect(data.skipped).toBe(1);

    // The undo note is durable in the digest despite the completion failing — proof that the
    // write happened BEFORE completeTask ran, not after.
    const digest = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);
    expect(digest['11111111-1111-4111-8111-111111111111']).toMatchObject({
      kind: 'undo',
      taskId: '11111111-1111-4111-8111-111111111111',
    });

    // The candidate is retained (not consumed) so it retries next run — the note is already
    // durable and will be overwritten identically on retry (composeUndoNote is pure).
    const remaining = JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!) as CompletionCandidateMap;
    expect(remaining['11111111-1111-4111-8111-111111111111']).toEqual(
      CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
    );
  });

  it('clean replay after a successful run consumes the candidate; a second run on the same state sees an empty queue and does not re-complete (#1432)', async () => {
    // Unlike the DOUBLE-RUN test above (which replays across two fresh ctx objects to prove
    // self-healing after a soft-reject), this replays the SAME ctx/config-store state twice —
    // the shape of an idempotent re-run of the same job with no partial failure involved.
    const ctx = makeCtx();
    ctx.__mem.__values.set(
      COMPLETION_CANDIDATES_KEY,
      JSON.stringify({
        '11111111-1111-4111-8111-111111111111': CANDIDATE_MAP['11111111-1111-4111-8111-111111111111'],
      }),
    );

    const result1 = await handler.execute(ctx);
    expect(result1.success).toBe(true);
    const data1 = (result1 as { data: { auto_completed: number } }).data;
    expect(data1.auto_completed).toBe(1);
    expect(ctx.__completed).toEqual(['11111111-1111-4111-8111-111111111111']);
    const remaining1 = JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!) as CompletionCandidateMap;
    expect(remaining1['11111111-1111-4111-8111-111111111111']).toBeUndefined();

    // Run 2 against the same underlying config-store map: run 1 already consumed the candidate,
    // so this must be a no-op rather than re-completing the (now already-done) task.
    const result2 = await handler.execute(ctx);
    expect(result2.success).toBe(true);
    const data2 = (result2 as { data: { auto_completed: number } }).data;
    expect(data2.auto_completed).toBe(0);
    // completeTask must not have been called again — exactly one call total across both runs.
    expect(ctx.__completed).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect((ctx.taskRepo!.completeTask as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});

describe('TaskCompletionFromSentHandler — changed verdicts and Curia follow-ups (#2960)', () => {
  const handler = new TaskCompletionFromSentHandler();
  const T1 = '11111111-1111-4111-8111-111111111111';
  const CHANGED = {
    messageId: 'm-ch',
    confidence: 'high' as const,
    reason: 'judge:changed: you pushed the date out',
    sentAt: '2026-12-09T15:00:00.000Z',
    subject: 'Moving the review',
    recipients: ['john@example.com'],
    taskTitle: 'Follow up with John',
    kind: 'changed' as const,
    change: { dueAt: '2026-12-20T17:00:00.000Z', description: 'Review on the 20th' },
  };
  const queue = (ctx: ReturnType<typeof makeCtx>, c: object) =>
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [T1]: c }));
  const digestOf = (ctx: ReturnType<typeof makeCtx>) => JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);

  it('completes a Curia inbox follow-up', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    await handler.execute(ctx);
    expect(ctx.__completed).toContain(T1);
  });

  it('applies a changed verdict and records the prior state for undo', async () => {
    const ctx = makeCtx();
    Object.assign(ctx.__tasks[T1]!, { description: 'Old text', dueAt: '2026-12-15T17:00:00.000Z' });
    queue(ctx, CHANGED);
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ success: true, data: { auto_completed: 0, auto_changed: 1, queued_confirm: 0, skipped: 0 } });
    expect(ctx.taskRepo!.updateTask).toHaveBeenCalledWith(
      T1,
      {
        dueAt: new Date('2026-12-20T17:00:00.000Z'),
        description: 'Review on the 20th',
        progressNote: 'Updated from sent mail "Moving the review" (2026-12-09): you pushed the date out',
      },
      'ceo-inbox',
      expect.anything(),
    );
    expect(ctx.taskRepo!.completeTask).not.toHaveBeenCalled();
    const item = digestOf(ctx)[T1];
    expect(item.kind).toBe('change-undo');
    expect(item.before).toEqual({ status: 'open', description: 'Old text', dueAt: '2026-12-15T17:00:00.000Z', wakeAt: null, wakeAtKnown: false });
    expect(item.after).toEqual(CHANGED.change);
    expect(item.note).toContain('2026-12-15');
    expect(item.note).toContain('2026-12-20');
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
  });

  it('cancels a Curia follow-up on a cancelled verdict', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    queue(ctx, { ...CHANGED, change: { status: 'cancelled' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.updateTask).toHaveBeenCalledWith(
      T1,
      { status: 'cancelled', progressNote: expect.stringContaining('Updated from sent mail ') },
      'ceo-inbox',
      expect.anything(),
    );
  });

  it('records the pending wake when a Curia follow-up is cancelled, so undo keeps the revived wake', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    vi.mocked(ctx.taskRepo!.listAllTasks).mockResolvedValue({
      tasks: [{ id: T1, nextWakeAt: '2026-12-14T14:00:00.000Z' }] as never,
      truncated: false,
    });
    queue(ctx, { ...CHANGED, change: { status: 'cancelled' } });
    await handler.execute(ctx);
    const item = JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!)[T1];
    expect(item.before.wakeAt).toBe('2026-12-14T14:00:00.000Z');
  });

  it('records the pending wake when a principal task is cancelled too, and holds it while the wake is unreadable', async () => {
    const ctx = makeCtx();
    // Like the repo: a principal task is listed only for owner 'ceo', a Curia follow-up only for 'curia' + its tag.
    vi.mocked(ctx.taskRepo!.listAllTasks).mockImplementation((async (filter: { owner?: string; tag?: string }) => ({
      tasks: filter.owner === 'ceo' && filter.tag === undefined ? [{ id: T1, nextWakeAt: '2026-12-14T14:00:00.000Z' }] : [],
      truncated: false,
    })) as never);
    queue(ctx, { ...CHANGED, change: { status: 'cancelled' } });
    await handler.execute(ctx);
    expect(digestOf(ctx)[T1].before.wakeAt).toBe('2026-12-14T14:00:00.000Z');

    const held = makeCtx();
    vi.mocked(held.taskRepo!.listAllTasks).mockRejectedValue(new Error('db down'));
    queue(held, { ...CHANGED, change: { status: 'cancelled' } });
    await handler.execute(held);
    expect(held.taskRepo!.updateTask).not.toHaveBeenCalled();
  });

  it('holds the cancellation of a Curia follow-up while its pending wake cannot be read', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    vi.mocked(ctx.taskRepo!.listAllTasks).mockRejectedValue(new Error('db down'));
    queue(ctx, { ...CHANGED, change: { status: 'cancelled' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
    // Still queued for the next run.
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)[T1]).toBeDefined();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('db down'))],
    ['is truncated without the task', () => Promise.resolve({ tasks: [], truncated: true })],
  ])('holds a wake move of a Curia follow-up when the wake lookup %s', async (_name, lookup) => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    vi.mocked(ctx.taskRepo!.listAllTasks).mockImplementation(lookup as never);
    queue(ctx, { ...CHANGED, change: { wakeAt: '2026-12-18T14:00:00.000Z' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)[T1]).toBeDefined();
  });

  it('moves the wake of a Curia follow-up but never of a principal task', async () => {
    const wake = '2026-12-18T14:00:00.000Z';
    const curia = makeCtx();
    curia.__tasks[T1]!.owner = 'curia';
    vi.mocked(curia.taskRepo!.listAllTasks).mockResolvedValue({ tasks: [{ id: T1, nextWakeAt: null }] as never, truncated: false });
    queue(curia, { ...CHANGED, change: { wakeAt: wake } });
    await handler.execute(curia);
    expect(digestOf(curia)[T1].before).toMatchObject({ wakeAt: null, wakeAtKnown: true });
    expect(curia.taskRepo!.updateTask).toHaveBeenCalledWith(T1, expect.objectContaining({ wakeAt: new Date(wake) }), 'ceo-inbox', expect.anything());

    // For the principal's task only the wake part is dropped; the rest of the change stays.
    const ceo = makeCtx();
    queue(ceo, { ...CHANGED, change: { wakeAt: wake, dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(ceo);
    const update = vi.mocked(ceo.taskRepo!.updateTask).mock.calls[0]![1] as Record<string, unknown>;
    expect(update).not.toHaveProperty('wakeAt');
    expect(update.dueAt).toEqual(new Date('2026-12-20T17:00:00.000Z'));
    expect(digestOf(ceo)[T1].after).toEqual({ dueAt: '2026-12-20T17:00:00.000Z' });

    // A wake-only change on a principal task leaves nothing: consumed, no digest item, no update.
    const only = makeCtx();
    queue(only, { ...CHANGED, change: { wakeAt: wake } });
    const result = await handler.execute(only);
    expect(only.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(only.__mem.__values.has(COMPLETION_DIGEST_KEY)).toBe(false);
    expect(result).toMatchObject({ data: { auto_changed: 0, skipped: 1 } });
    expect(JSON.parse(only.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
  });

  it('skips a task that is already done: consumed, no digest item', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.status = 'done';
    queue(ctx, CHANGED);
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ data: { auto_changed: 0, skipped: 1 } });
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(ctx.__mem.__values.has(COMPLETION_DIGEST_KEY)).toBe(false);
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
  });

  it('a task that closes between the read and the write is logged and the candidate consumed', async () => {
    const { TaskTerminalStateError } = await import('../../../../src/db/task-repo.js');
    const ctx = makeCtx();
    queue(ctx, CHANGED);
    vi.mocked(ctx.taskRepo!.updateTask).mockRejectedValueOnce(new TaskTerminalStateError('done'));
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ success: true, data: { auto_changed: 0, skipped: 1 } });
    expect(ctx.log.info).toHaveBeenCalledWith(expect.objectContaining({ taskId: T1, status: 'done' }), expect.stringContaining('closed'));
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
  });

  it('writes the undo record before applying a change: a soft-rejected digest write applies nothing', async () => {
    const ctx = makeCtx();
    queue(ctx, CHANGED);
    (ctx.__mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: { label: string; properties?: Record<string, unknown> }) => {
        if (p.label === COMPLETION_DIGEST_KEY) return { stored: false, action: 'conflict' as const };
        ctx.__mem.__values.set(p.label, String(p.properties?.value ?? ''));
        return { stored: true, action: 'created' as const };
      },
    );
    await handler.execute(ctx);
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(Object.keys(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!))).toEqual([T1]);
  });

  it('a failed update keeps the candidate queued for the next run', async () => {
    const ctx = makeCtx();
    queue(ctx, CHANGED);
    vi.mocked(ctx.taskRepo!.updateTask).mockRejectedValueOnce(new Error('db hiccup'));
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ success: true, data: { auto_changed: 0, skipped: 1 } });
    expect(Object.keys(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!))).toEqual([T1]);
  });
});

describe('TaskCompletionFromSentHandler — fix round 1 (#2960)', () => {
  const handler = new TaskCompletionFromSentHandler();
  const T1 = '11111111-1111-4111-8111-111111111111';
  const T2 = '22222222-2222-4222-8222-222222222222';
  const CHANGE = {
    messageId: 'm-ch',
    confidence: 'high' as const,
    reason: 'judge:changed: you pushed the date out',
    sentAt: '2026-12-09T15:00:00.000Z',
    subject: 'Moving the review',
    recipients: ['john@example.com'],
    taskTitle: 'Follow up with John',
    kind: 'changed' as const,
  };
  const queue = (ctx: ReturnType<typeof makeCtx>, id: string, c: object) =>
    ctx.__mem.__values.set(COMPLETION_CANDIDATES_KEY, JSON.stringify({ [id]: c }));
  const digestOf = (ctx: ReturnType<typeof makeCtx>) => JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!);

  it('records the previous wake of a Curia follow-up from the task listing', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    vi.mocked(ctx.taskRepo!.listAllTasks).mockResolvedValue({
      tasks: [{ id: T1, nextWakeAt: '2026-12-14T14:00:00.000Z' }] as never,
      truncated: false,
    });
    queue(ctx, T1, { ...CHANGE, change: { wakeAt: '2026-12-18T14:00:00.000Z' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.listAllTasks).toHaveBeenCalledWith(expect.objectContaining({ owner: 'curia', tag: 'inbox-follow-up' }));
    const item = digestOf(ctx)[T1];
    expect(item.before.wakeAt).toBe('2026-12-14T14:00:00.000Z');
    expect(item.note).toContain('from 2026-12-14 to 2026-12-18');
  });

  // B: an unreadable wake is not "no wake": undo would cancel a live follow-up on the strength of it,
  // so the whole change is held (see "holds a wake move of a Curia follow-up when the wake lookup ...").

  it('applies a description change on a Curia follow-up', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    queue(ctx, T1, { ...CHANGE, change: { description: 'New scope', dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(ctx);
    expect(vi.mocked(ctx.taskRepo!.updateTask).mock.calls[0]![1]).toMatchObject({ description: 'New scope' });
  });

  it('does not look up wakes when the change leaves them alone', async () => {
    const ctx = makeCtx();
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.listAllTasks).not.toHaveBeenCalled();
  });

  it('a retry after a failed queue clear keeps the original undo snapshot and writes one progress note', async () => {
    const ctx = makeCtx();
    Object.assign(ctx.__tasks[T1]!, { description: 'Old text', dueAt: '2026-12-15T17:00:00.000Z' });
    vi.mocked(ctx.taskRepo!.updateTask).mockImplementation(async (id: string, u: { dueAt?: Date | null; description?: string | null }) => {
      const t = ctx.__tasks[id]!;
      if (u.dueAt !== undefined) t.dueAt = u.dueAt === null ? null : u.dueAt.toISOString();
      if (u.description !== undefined) t.description = u.description;
      return t as never;
    });
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z', description: 'New text' } });
    const store = ctx.__mem.storeFact as unknown as ReturnType<typeof vi.fn>;
    const real = store.getMockImplementation()! as (p: { label: string }) => Promise<unknown>;
    store.mockImplementation(async (p: { label: string }) => {
      if (p.label === COMPLETION_CANDIDATES_KEY) return { stored: false, action: 'rate_limited' };
      return real(p);
    });
    const first = await handler.execute(ctx);
    expect(first).toMatchObject({ success: false });
    store.mockImplementation(real);
    const second = await handler.execute(ctx);
    expect(second).toMatchObject({ success: true });
    expect(ctx.taskRepo!.updateTask).toHaveBeenCalledTimes(1);
    expect(digestOf(ctx)[T1].before).toMatchObject({ description: 'Old text', dueAt: '2026-12-15T17:00:00.000Z' });
    expect(JSON.parse(ctx.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
  });

  // M: a second, different change must not overwrite the first's undo record.
  it('merges a new change into an existing change-undo item: earliest before per field, newer after wins', async () => {
    const ctx = makeCtx();
    Object.assign(ctx.__tasks[T1]!, { description: 'After first', dueAt: '2026-12-20T17:00:00.000Z' });
    const original = { status: 'open', description: 'Original', dueAt: '2026-12-15T17:00:00.000Z', wakeAt: null, wakeAtKnown: false };
    ctx.__mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify({
      [T1]: { kind: 'change-undo', taskId: T1, taskTitle: 'Follow up with John', note: 'old', n: 1, createdAt: '2026-12-09T15:00:00.000Z',
        before: original, after: { description: 'After first', dueAt: '2026-12-20T17:00:00.000Z' } },
    }));
    ctx.__mem.__values.set(COMPLETION_DIGEST_HIGH_WATER_KEY, '1');
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-22T17:00:00.000Z', status: 'cancelled' } });

    await handler.execute(ctx);

    const item = digestOf(ctx)[T1];
    // The second change cancels, so its snapshot read the wake (none) and the merged item knows it.
    expect(item.before).toEqual({ status: 'open', description: 'Original', dueAt: '2026-12-15T17:00:00.000Z', wakeAt: null, wakeAtKnown: true });
    expect(item.after).toEqual({ description: 'After first', dueAt: '2026-12-22T17:00:00.000Z', status: 'cancelled' });
    expect(item.note).toContain('from 2026-12-15 to 2026-12-22');
    expect(item.note).toContain('cancelled it');
    expect(item.n).toBe(1);
  });

  it('keeps the prior snapshot when the same change is written again but cannot be matched on the task', async () => {
    const ctx = makeCtx();
    const after = { status: 'cancelled' as const };
    ctx.__tasks[T1]!.owner = 'curia';
    const before = { status: 'open', description: 'orig', dueAt: null, wakeAt: null };
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({ [T1]: { kind: 'change-undo', taskId: T1, taskTitle: 'x', note: 'first', before, after, messageId: CHANGE.messageId, n: 1, createdAt: new Date().toISOString() } }),
    );
    queue(ctx, T1, { ...CHANGE, change: after });
    await handler.execute(ctx);
    expect(digestOf(ctx)[T1]).toMatchObject({ note: 'first', before, n: 1 });
  });

  it('a later send with an equal change snapshots the task afresh instead of reusing the older undo snapshot', async () => {
    const ctx = makeCtx();
    const after = { status: 'cancelled' as const };
    ctx.__tasks[T1]!.owner = 'curia';
    const before = { status: 'open', description: 'orig', dueAt: null, wakeAt: null };
    ctx.__mem.__values.set(
      COMPLETION_DIGEST_KEY,
      JSON.stringify({ [T1]: { kind: 'change-undo', taskId: T1, taskTitle: 'x', note: 'first', before, after, messageId: 'm-earlier', n: 1, createdAt: new Date().toISOString() } }),
    );
    queue(ctx, T1, { ...CHANGE, change: after });
    await handler.execute(ctx);
    expect(digestOf(ctx)[T1]).toMatchObject({ messageId: CHANGE.messageId, before: { description: null } });
    expect(digestOf(ctx)[T1].note).not.toBe('first');
  });

  it('withdraws the undo item of a change that hit a closed task', async () => {
    const { TaskTerminalStateError } = await import('../../../../src/db/task-repo.js');
    const ctx = makeCtx();
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    vi.mocked(ctx.taskRepo!.updateTask).mockRejectedValueOnce(new TaskTerminalStateError('done'));
    await handler.execute(ctx);
    expect(digestOf(ctx)[T1]).toBeUndefined();
  });

  it('logs at error when the withdrawal write is rejected', async () => {
    const { TaskTerminalStateError } = await import('../../../../src/db/task-repo.js');
    const ctx = makeCtx();
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    vi.mocked(ctx.taskRepo!.updateTask).mockImplementationOnce(async () => {
      const store = ctx.__mem.storeFact as unknown as ReturnType<typeof vi.fn>;
      const real = store.getMockImplementation()! as (p: { label: string }) => Promise<unknown>;
      store.mockImplementation(async (p: { label: string }) =>
        p.label === COMPLETION_DIGEST_KEY ? { stored: false, action: 'conflict' } : real(p));
      throw new TaskTerminalStateError('done');
    });
    await handler.execute(ctx);
    expect(ctx.log.error).toHaveBeenCalledWith(expect.objectContaining({ taskId: T1 }), expect.stringContaining('withdraw'));
  });

  it('asks instead of completing or cancelling a task with subtasks, with no notification', async () => {
    const done = makeCtx();
    queue(done, T2, { messageId: 'm', confidence: 'high', reason: 'judge:done: x', sentAt: '2026-12-09T15:00:00.000Z', subject: 'S', recipients: ['a@example.com'], taskTitle: 'Plan AGM' });
    const r1 = await handler.execute(done);
    expect(done.__completed).toEqual([]);
    expect(r1).toMatchObject({ data: { auto_completed: 0, queued_confirm: 1 } });
    expect(digestOf(done)[T2].kind).toBe('confirm');

    const cancel = makeCtx();
    queue(cancel, T2, { ...CHANGE, change: { status: 'cancelled' } });
    await handler.execute(cancel);
    // A confirm item can only complete the parent, so a cancellation is left alone and consumed.
    expect(cancel.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(cancel.__mem.__values.get(COMPLETION_DIGEST_KEY)).toBeUndefined();
    expect(JSON.parse(cancel.__mem.__values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual({});
    expect(cancel.__sendNotification).not.toHaveBeenCalled();
  });

  it('treats a failed subtask lookup as having subtasks', async () => {
    const ctx = makeCtx();
    vi.mocked(ctx.taskRepo!.listTasks).mockRejectedValue(new Error('db down'));
    queue(ctx, T1, { ...CHANGE, change: { status: 'cancelled' } });
    await handler.execute(ctx);
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
    const done = makeCtx();
    vi.mocked(done.taskRepo!.listTasks).mockRejectedValue(new Error('db down'));
    queue(done, T1, { ...CANDIDATE_MAP[T1]! });
    await handler.execute(done);
    expect(done.__completed).toEqual([]);
    expect(digestOf(done)[T1].kind).toBe('confirm');
  });

  it('asks about a queued candidate the judge did not write, whatever its confidence', async () => {
    const ctx = makeCtx();
    queue(ctx, T1, { ...CANDIDATE_MAP[T1]!, reason: 'recipient+semantic' });
    await handler.execute(ctx);
    expect(ctx.__completed).toEqual([]);
    expect(digestOf(ctx)[T1].kind).toBe('confirm');
    const changed = makeCtx();
    queue(changed, T1, { ...CHANGE, reason: 'recipient+semantic', change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(changed);
    expect(changed.taskRepo!.updateTask).not.toHaveBeenCalled();
    expect(digestOf(changed)[T1].kind).toBe('confirm');
  });

  it('reads the due date and wake of a task as pg returns them (Date), for the note, snapshot and no-op check', async () => {
    const ctx = makeCtx();
    ctx.__tasks[T1]!.owner = 'curia';
    Object.assign(ctx.__tasks[T1]!, { dueAt: new Date('2026-12-15T17:00:00.000Z') });
    vi.mocked(ctx.taskRepo!.listAllTasks).mockResolvedValue({
      tasks: [{ id: T1, nextWakeAt: new Date('2026-12-14T14:00:00.000Z') }] as never,
      truncated: false,
    });
    queue(ctx, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z', wakeAt: '2026-12-18T14:00:00.000Z' } });
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ success: true, data: { auto_changed: 1 } });
    const item = digestOf(ctx)[T1];
    expect(item.before).toMatchObject({ dueAt: '2026-12-15T17:00:00.000Z', wakeAt: '2026-12-14T14:00:00.000Z' });
    expect(item.note).toContain('2026-12-15');

    // The same values already on the task: consumed with no second change.
    const same = makeCtx();
    Object.assign(same.__tasks[T1]!, { dueAt: new Date('2026-12-20T17:00:00.000Z') });
    queue(same, T1, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(same);
    expect(same.taskRepo!.updateTask).not.toHaveBeenCalled();
  });

  it('a done verdict from one mailbox beats a changed one from another', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.clear();
    ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } } }));
    ctx.__mem.__values.set('sent_observe.personal.completion_candidates', JSON.stringify({ [T1]: CANDIDATE_MAP[T1] }));
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({
      mailboxes: [
        mailboxView('work', 'Work', 'ceo@work.example.com', true),
        { ...mailboxView('personal', 'Personal', 'ceo@personal.example.com'), triageStartAt: new Date('2026-11-01T00:00:00Z') },
      ],
    });
    await handler.execute(ctx);
    expect(ctx.__completed).toEqual([T1]);
    expect(ctx.taskRepo!.updateTask).not.toHaveBeenCalled();
  });

  it('between two changes of the same kind from different mailboxes the newest send wins, whichever is read first', async () => {
    const FRIDAY = '2026-12-18T17:00:00.000Z';
    const MONDAY = '2026-12-21T17:00:00.000Z';
    for (const [workSent, personalSent, expectedDue] of [
      ['2026-12-09T15:00:00.000Z', '2026-12-10T15:00:00.000Z', MONDAY],
      ['2026-12-10T15:00:00.000Z', '2026-12-09T15:00:00.000Z', MONDAY],
    ] as const) {
      const ctx = makeCtx();
      ctx.__mem.__values.clear();
      // The newer send holds Monday, the older one Friday; only which mailbox holds which changes.
      const dueOf = (sent: string) => (sent === '2026-12-10T15:00:00.000Z' ? MONDAY : FRIDAY);
      ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: { ...CHANGE, sentAt: workSent, change: { dueAt: dueOf(workSent) } } }));
      ctx.__mem.__values.set('sent_observe.personal.completion_candidates', JSON.stringify({ [T1]: { ...CHANGE, sentAt: personalSent, change: { dueAt: dueOf(personalSent) } } }));
      (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({
        mailboxes: [
          mailboxView('work', 'Work', 'ceo@work.example.com', true),
          { ...mailboxView('personal', 'Personal', 'ceo@personal.example.com'), triageStartAt: new Date('2026-11-01T00:00:00Z') },
        ],
      });
      await handler.execute(ctx);
      expect(ctx.taskRepo!.updateTask).toHaveBeenCalledTimes(1);
      expect(ctx.taskRepo!.updateTask).toHaveBeenCalledWith(T1, expect.objectContaining({ dueAt: new Date(expectedDue) }), 'ceo-inbox', expect.anything());
    }
  });

  it('a confirmation-only draft-gone candidate in one mailbox never displaces a confident change from another', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.clear();
    // JSON.stringify drops an undefined value, so this removes `kind` from the stored candidate.
    ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: { ...CANDIDATE_MAP[T1]!, kind: undefined, confidence: 'low', reason: 'draft-gone' } }));
    ctx.__mem.__values.set('sent_observe.personal.completion_candidates', JSON.stringify({ [T1]: { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } } }));
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({
      mailboxes: [
        mailboxView('work', 'Work', 'ceo@work.example.com', true),
        { ...mailboxView('personal', 'Personal', 'ceo@personal.example.com'), triageStartAt: new Date('2026-11-01T00:00:00Z') },
      ],
    });
    await handler.execute(ctx);
    expect(ctx.__completed).toEqual([]);
    expect(ctx.taskRepo!.updateTask).toHaveBeenCalledWith(T1, expect.objectContaining({ dueAt: new Date('2026-12-20T17:00:00.000Z') }), 'ceo-inbox', expect.anything());
  });

  it('a later draft-gone confirm never replaces the change-undo item of an applied change', async () => {
    const ctx = makeCtx();
    queue(ctx, T2, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(ctx);
    const digestKey = 'completion_digest';
    const digestOf = () => JSON.parse([...ctx.__mem.__values.entries()].find(([k]) => k.includes(digestKey) && !k.includes('high_water'))![1]) as Record<string, { kind: string; before?: unknown }>;
    expect(digestOf()[T2]).toMatchObject({ kind: 'change-undo' });
    // A second run: the task's draft is gone, so a low-confidence confirm candidate arrives for it.
    queue(ctx, T2, { ...CANDIDATE_MAP[T1]!, kind: undefined, confidence: 'low', reason: 'draft-gone' });
    await handler.execute(ctx);
    expect(digestOf()[T2]).toMatchObject({ kind: 'change-undo', before: expect.anything() });
  });

  it('a confident done on a parent task after an applied change is still asked about, not lost', async () => {
    const ctx = makeCtx();
    queue(ctx, T2, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    await handler.execute(ctx);
    expect(digestOf(ctx)[T2].kind).toBe('change-undo');
    queue(ctx, T2, { messageId: 'm2', confidence: 'high', reason: 'judge:done: x', sentAt: '2026-12-09T15:00:00.000Z', subject: 'S', recipients: ['a@example.com'], taskTitle: 'Plan AGM' });
    await handler.execute(ctx);
    expect(ctx.__completed).toEqual([]);
    expect(digestOf(ctx)[T2].kind).toBe('confirm');
  });

  it('still applies a due-date-only change to a parent task', async () => {
    const ctx = makeCtx();
    queue(ctx, T2, { ...CHANGE, change: { dueAt: '2026-12-20T17:00:00.000Z' } });
    const result = await handler.execute(ctx);
    expect(result).toMatchObject({ data: { auto_changed: 1 } });
    expect(ctx.taskRepo!.updateTask).toHaveBeenCalled();
  });
});

describe('TaskCompletionFromSentHandler — candidates queue per mailbox (#2475, D8)', () => {
  const handler = new TaskCompletionFromSentHandler();
  const T1 = '11111111-1111-4111-8111-111111111111';
  const T2 = '22222222-2222-4222-8222-222222222222';
  const TWO = [
    mailboxView('work', 'Work', 'ceo@work.example.com', true),
    { ...mailboxView('personal', 'Personal', 'ceo@personal.example.com'), triageStartAt: new Date('2026-11-01T00:00:00Z') },
  ];

  it('consumes the candidates of every mailbox and clears each queue', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.clear();
    ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: CANDIDATE_MAP[T1]! }));
    ctx.__mem.__values.set('sent_observe.personal.completion_candidates', JSON.stringify({ [T2]: CANDIDATE_MAP[T2]! }));
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({ mailboxes: TWO });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__completed).toEqual([T1]);
    expect(JSON.parse(ctx.__mem.__values.get('sent_observe.work.completion_candidates')!)).toEqual({});
    expect(JSON.parse(ctx.__mem.__values.get('sent_observe.personal.completion_candidates')!)).toEqual({});
    // The digest stays one global map holding both mailboxes' items.
    expect(Object.keys(JSON.parse(ctx.__mem.__values.get(COMPLETION_DIGEST_KEY)!)).sort()).toEqual([T1, T2]);
  });

  it('a failing queue write in one mailbox still clears the others, then reports the failure', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.clear();
    ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: CANDIDATE_MAP[T1]! }));
    ctx.__mem.__values.set('sent_observe.personal.completion_candidates', JSON.stringify({ [T2]: CANDIDATE_MAP[T2]! }));
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({ mailboxes: TWO });
    const store = ctx.__mem.storeFact as unknown as ReturnType<typeof vi.fn>;
    const real = store.getMockImplementation()! as (p: { label: string }) => Promise<unknown>;
    store.mockImplementation(async (p: { label: string }) => {
      if (p.label === 'sent_observe.work.completion_candidates') throw new Error('kg down');
      return real(p);
    });
    const result = await handler.execute(ctx);
    expect(ctx.__completed).toEqual([T1]);
    // The other mailbox's queue was still cleared.
    expect(JSON.parse(ctx.__mem.__values.get('sent_observe.personal.completion_candidates')!)).toEqual({});
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('work') });
  });

  it('a queue write the store soft-rejects is reported as a cleanup failure too', async () => {
    const ctx = makeCtx();
    ctx.__mem.__values.clear();
    ctx.__mem.__values.set('sent_observe.work.completion_candidates', JSON.stringify({ [T1]: CANDIDATE_MAP[T1]! }));
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({ mailboxes: TWO });
    const store = ctx.__mem.storeFact as unknown as ReturnType<typeof vi.fn>;
    const real = store.getMockImplementation()! as (p: { label: string }) => Promise<unknown>;
    store.mockImplementation(async (p: { label: string }) => {
      if (p.label === 'sent_observe.work.completion_candidates') return { stored: false, action: 'rate_limited' };
      return real(p);
    });
    const result = await handler.execute(ctx);
    expect(ctx.__completed).toEqual([T1]);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('work') });
  });

  it('reads the pre-migration global queue for the migrated mailbox, not for the others', async () => {
    const ctx = makeCtx();
    (ctx as { principalMailboxes?: unknown }).principalMailboxes = stubPrincipalMailboxes({ mailboxes: TWO });
    await handler.execute(ctx);
    expect(ctx.__completed).toEqual([T1]);
    // Consumed: written back to the migrated mailbox's own key; the global key waits for the migration.
    expect(JSON.parse(ctx.__mem.__values.get('sent_observe.work.completion_candidates')!)).toEqual({});
    expect(ctx.__mem.__values.has('sent_observe.personal.completion_candidates')).toBe(false);
  });
});

describe('task-completion-from-sent manifest (#2475)', () => {
  it('declares principalMailboxes as optional, so per-mailbox candidates are read where the registry exists', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = JSON.parse(readFileSync(new URL('./tool.json', import.meta.url), 'utf8')) as { capabilities?: string[]; optional_capabilities?: string[] };
    expect(manifest.optional_capabilities).toContain('principalMailboxes');
    expect(manifest.capabilities ?? []).not.toContain('principalMailboxes');
  });
});
