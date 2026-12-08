import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import pino from 'pino';
import { OnboardingProgressHandler } from './handler.js';
import { OnboardingService, type OnboardingServiceDeps } from '../../../../src/onboarding/onboarding-service.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';
import type { CreateTaskParams, ListTasksFilters } from '../../../../src/db/task-repo.js';
import type { WorkingDocsRepo } from '../../../../src/db/working-docs-repo.js';
import { AgendaStore } from '../../../../src/meetings/agenda-store.js';
import { memoryWorkingDocsRepo } from '../../../../tests/unit/meetings/memory-working-docs-repo.js';

const logger = pino({ level: 'silent' });
const PRINCIPAL_CONTACT_ID = '00000000-0000-4000-8000-0000000000a1';

// Synthetic playbook: two first-conversation topics and a one-topic ongoing rhythm.
const PLAYBOOK = [
  '# First conversation <!-- session: first-conversation -->',
  '## Hello <!-- topic: hello -->',
  'I greet {principal}.',
  "## What you'll notice <!-- topic: inbox-expectations -->",
  'Needs: mailbox',
  'I tell {principal} what to expect.',
  '# Ongoing rhythm <!-- session: ongoing-rhythm -->',
  '## Propose a rhythm <!-- topic: propose-rhythm -->',
  'I propose a cadence to {principal}.',
  '# Review <!-- session: review -->',
  '## Working rules <!-- topic: review-rules -->',
  'confirm / correct / set aside',
  '## Writing voice <!-- topic: review-voice -->',
  'confirm / correct / set aside',
  '## Next step <!-- topic: next-step -->',
  'When do we talk next?',
].join('\n');

function task(p: Partial<TaskRow> & { id: string }): TaskRow {
  return { status: 'open', tags: [], parentTaskId: null, createdBy: 'onboarding', title: p.id, ...p } as TaskRow;
}

function makeWorld(opts: { withParent?: boolean; playbook?: string; parentId?: string } = {}) {
  const parentId = opts.parentId ?? 'parent';
  const tasks: TaskRow[] = [];
  if (opts.withParent ?? true) tasks.push(task({ id: parentId, tags: ['onboarding'], status: 'waiting', waitingOnContactId: PRINCIPAL_CONTACT_ID }));
  let nextId = 1;
  const notes = new Map<string, string | undefined>();
  const taskRepo = {
    createTask: vi.fn(async (p: CreateTaskParams) => {
      const row = task({
        id: `sub-${nextId++}`,
        title: p.title,
        status: p.status ?? 'open',
        waitingOnContactId: p.waitingOnContactId ?? null,
        tags: p.tags ?? [],
        parentTaskId: p.parentTaskId ?? null,
        createdBy: p.createdBy ?? p.agentId,
      });
      tasks.push(row);
      return row;
    }),
    listTasks: vi.fn(async (f: ListTasksFilters) =>
      tasks.filter((t) =>
        (!f.tag || t.tags.includes(f.tag)) &&
        (!f.statuses || f.statuses.includes(t.status)) &&
        (!f.parentTaskId || t.parentTaskId === f.parentTaskId) &&
        (!f.createdBy || t.createdBy === f.createdBy)).slice(0, f.limit ?? Infinity),
    ),
    completeTask: vi.fn(async (id: string, note?: string) => {
      const t = tasks.find((x) => x.id === id)!;
      if (t.status === 'done' || t.status === 'cancelled') throw new Error('already terminal');
      t.status = 'done';
      notes.set(id, note);
      return t;
    }),
    getTask: vi.fn(async (id: string) => tasks.find((x) => x.id === id) ?? null),
    updateTask: vi.fn(async (id: string, u: { tags?: string[]; status?: string; progressNote?: string }) => {
      const t = tasks.find((x) => x.id === id)!;
      if (u.tags) t.tags = u.tags;
      if (u.progressNote) {
        const notes = (t.progress?.['notes'] as unknown[] | undefined) ?? [];
        t.progress = { ...t.progress, notes: [...notes, { at: 'now', note: u.progressNote }] };
      }
      if (u.status) t.status = u.status as TaskRow['status'];
      return t;
    }),
    setActiveSkillsBlock: vi.fn(),
  };
  const store = new Map<string, string>();
  const configStore = {
    get: vi.fn(async (ns: string, key: string) => store.get(`${ns}/${key}`) ?? null),
    set: vi.fn(async (ns: string, key: string, value: string) => {
      store.set(`${ns}/${key}`, value);
      return { stored: true, action: 'set' };
    }),
  };
  // Setup's keys in the settings store (#2709): the operator means "someone else".
  const setupSettings = [
    { key: 'operator', value: { name: 'Jordan Operator', email: 'jordan@example.com' } },
    { key: 'messaging_route', value: 'signal' },
    { key: 'setup.completed_at', value: '2026-01-01T00:00:00.000Z' },
  ];
  const pool = {
    query: vi.fn(async (sql: string) => ({ rows: sql.includes('FROM settings') ? setupSettings : [] })),
    connect: vi.fn(async () => ({ query: vi.fn(async () => ({ rows: [] })), release: vi.fn() })),
  };
  // The onboarding run state (#2360): the operator-notice dedupe reads and writes it.
  store.set(
    'onboarding/state',
    JSON.stringify({
      taskId: parentId,
      startedAt: '2026-01-01T00:00:00.000Z',
      route: 'app',
      greetingSentAt: null,
      followUpsSent: 0,
      lastFollowUpAt: null,
      lastPrincipalTurnAt: null,
      idleNudgeSentAt: null,
      operatorNotified: [],
    }),
  );
  const service = new OnboardingService({
    pool: pool as unknown as Pool,
    taskRepo: taskRepo as unknown as OnboardingServiceDeps['taskRepo'],
    registry: { list: vi.fn(), installAndEnable: vi.fn() },
    scheduler: { enqueueTaskWake: vi.fn() },
    configStore,
    stateLock: (fn) => fn(),
    workingDocsRepo: { read: vi.fn(async () => ({ body: opts.playbook ?? PLAYBOOK, frontmatter: { editable_by: 'console' } })), create: vi.fn() } as unknown as WorkingDocsRepo,
    officeAddresses: async () => [],
    principalName: async () => 'Avery Example',
    principalContactId: async () => PRINCIPAL_CONTACT_ID,
    principalHasIdentity: async () => true,
    appOrigin: undefined,
    scheduleProcessExit: vi.fn(),
    loadedAtBoot: () => true,
    persistentStore: true,
    logger,
  });
  const run = (input: Record<string, unknown>, extra: Partial<ToolContext> = {}) =>
    new OnboardingProgressHandler().execute({
      input,
      log: logger,
      agentId: 'coordinator',
      onboardingService: service,
      taskRepo,
      ...extra,
    } as unknown as ToolContext);
  const sub = (topicId: string) => tasks.find((t) => t.tags.includes(`onboarding:topic:${topicId}`))!;
  return { run, tasks, taskRepo, notes, sub, store, service };
}

describe('onboarding-progress', () => {
  it('open_session creates the session subtasks once', async () => {
    const w = makeWorld();
    const first = await w.run({ op: 'open_session', session_id: 'first-conversation' });
    expect(first.success).toBe(true);
    const second = await w.run({ op: 'open_session', session_id: 'first-conversation' });
    expect(second.success).toBe(true);
    expect(w.taskRepo.createTask).toHaveBeenCalledTimes(2);
    expect(w.sub('hello').tags).toEqual(['onboarding', 'onboarding:topic:hello', 'onboarding:session:first-conversation']);
    // Topics wait on the principal: not backlog-heartbeat candidates.
    expect(w.sub('hello')).toMatchObject({ status: 'waiting', waitingOnContactId: PRINCIPAL_CONTACT_ID });
  });

  it('topic_done completes the subtask, and the last open ongoing-rhythm subtask completes the parent', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });

    const hello = await w.run({ op: 'topic_done', topic_id: 'hello', outcome: 'done', note: 'Prefers chat.' });
    expect(hello.success).toBe(true);
    expect(w.sub('hello').status).toBe('done');
    expect(w.notes.get(w.sub('hello').id)).toContain('Prefers chat.');

    // The rhythm topic is done, but an inbox topic is still open: the parent stays open.
    await w.run({ op: 'topic_done', topic_id: 'propose-rhythm', outcome: 'declined', note: 'No weekly session.' });
    expect(w.notes.get(w.sub('propose-rhythm').id)).toMatch(/declined/i);
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');

    const last = await w.run({ op: 'topic_done', topic_id: 'inbox-expectations', outcome: 'done', note: 'Labels on.' });
    expect(last.success).toBe(true);
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('done');
  });

  it('completes on the topics alone: an open homework task is cancelled, a model-parented task is left', async () => {
    const w = makeWorld();
    w.tasks.push(task({ id: 'homework', parentTaskId: 'parent', tags: ['onboarding', 'onboarding:homework'] }));
    w.tasks.push(task({ id: 'side', parentTaskId: 'parent', createdBy: 'coordinator', tags: [] }));
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });
    for (const topic of ['hello', 'inbox-expectations', 'propose-rhythm']) {
      await w.run({ op: 'topic_done', topic_id: topic, outcome: 'done', note: 'ok' });
    }
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('done');
    expect(w.tasks.find((t) => t.id === 'homework')!.status).toBe('cancelled');
    expect(w.tasks.find((t) => t.id === 'side')!.status).toBe('open');
  });

  it('a completion that fails on the last topic_done is retried by status', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });
    await w.run({ op: 'topic_done', topic_id: 'hello', outcome: 'done', note: 'ok' });
    await w.run({ op: 'topic_done', topic_id: 'inbox-expectations', outcome: 'done', note: 'ok' });
    const real = w.taskRepo.completeTask.getMockImplementation()!;
    w.taskRepo.completeTask.mockImplementation(async (id: string, note?: string) => {
      if (id === 'parent') throw new Error('db blip');
      return real(id, note);
    });
    const last = await w.run({ op: 'topic_done', topic_id: 'propose-rhythm', outcome: 'done', note: 'ok' });
    expect(last).toMatchObject({ success: true, data: { onboardingComplete: false } });
    expect(w.sub('propose-rhythm').status).toBe('done');
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');

    w.taskRepo.completeTask.mockImplementation(real);
    const status = await w.run({ op: 'status' });
    expect(status).toMatchObject({ success: true, data: { onboardingComplete: true } });
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('done');
  });

  it('status still returns the topics when completing the onboarding task fails', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });
    await w.run({ op: 'topic_done', topic_id: 'hello', outcome: 'done', note: 'ok' });
    await w.run({ op: 'topic_done', topic_id: 'inbox-expectations', outcome: 'done', note: 'ok' });
    w.taskRepo.completeTask.mockImplementation(async (id: string) => {
      if (id === 'parent') throw new Error('db blip');
      return w.tasks.find((t) => t.id === id)!;
    });
    await w.run({ op: 'topic_done', topic_id: 'propose-rhythm', outcome: 'done', note: 'ok' });
    const status = await w.run({ op: 'status' });
    expect(status).toMatchObject({ success: true, data: { onboardingComplete: false } });
  });

  describe('while the deep dive runs (#2362)', () => {
    const deepDive = (status: string) => JSON.stringify({
      status,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      mailboxIds: ['personal'],
      summaryPath: null,
      draftPaths: [],
      reviewTaskId: null,
      backfilled: null,
      spendUsd: 0,
      requests: 0,
      rateLimited: 0,
      error: status === 'failed' ? 'grant revoked' : null,
    });
    const closeEveryTopic = async (w: ReturnType<typeof makeWorld>) => {
      await w.run({ op: 'open_session', session_id: 'first-conversation' });
      await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });
      for (const topic of ['hello', 'inbox-expectations']) {
        await w.run({ op: 'topic_done', topic_id: topic, outcome: 'done', note: 'ok' });
      }
      return w.run({ op: 'topic_done', topic_id: 'propose-rhythm', outcome: 'done', note: 'ok' });
    };

    it.each(['scanning', 'drafting'])('onboarding does not complete while the deep dive is running (%s)', async (status) => {
      const w = makeWorld();
      w.store.set('onboarding/deep_dive', deepDive(status));
      const last = await closeEveryTopic(w);
      expect(last).toMatchObject({ success: true, data: { onboardingComplete: false } });
      expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');
      const status2 = await w.run({ op: 'status' });
      expect(status2).toMatchObject({ success: true, data: { onboardingComplete: false } });
    });

    it('completes once it has failed', async () => {
      const w = makeWorld();
      w.store.set('onboarding/deep_dive', deepDive('drafting'));
      await closeEveryTopic(w);
      expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');
      w.store.set('onboarding/deep_dive', deepDive('failed'));
      const status = await w.run({ op: 'status' });
      expect(status).toMatchObject({ success: true, data: { onboardingComplete: true } });
      expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('done');
    });

    it('completes once its drafts are delivered', async () => {
      const w = makeWorld();
      w.store.set('onboarding/deep_dive', deepDive('delivered'));
      const last = await closeEveryTopic(w);
      expect(last).toMatchObject({ success: true, data: { onboardingComplete: true } });
    });

    it('does not complete when the hand-off finishes during the check: its Review topics hold it open', async () => {
      const w = makeWorld();
      w.store.set('onboarding/deep_dive', deepDive('drafting'));
      // The hand-off lands at the first read of the run state: Review topic opened, then delivered.
      const realGet = w.store.get.bind(w.store);
      let handedOff = false;
      w.store.get = (key: string) => {
        if (key === 'onboarding/deep_dive' && !handedOff && w.sub('propose-rhythm')?.status === 'done') {
          handedOff = true;
          w.tasks.push(task({ id: 'review-1', parentTaskId: 'parent', tags: ['onboarding', 'onboarding:topic:review-drafts', 'onboarding:session:review'] }));
          w.store.set(key, deepDive('delivered'));
        }
        return realGet(key);
      };
      const last = await closeEveryTopic(w);
      expect(handedOff).toBe(true);
      expect(last).toMatchObject({ success: true, data: { onboardingComplete: false } });
      expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');
    });
  });

  it('does not complete the parent while the ongoing-rhythm session has not been opened', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'topic_done', topic_id: 'hello', outcome: 'done', note: 'ok' });
    await w.run({ op: 'topic_done', topic_id: 'inbox-expectations', outcome: 'done', note: 'ok' });
    expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');
  });

  it('an unknown topic_id fails naming the open topic ids; a topic tag not created by onboarding does not count', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    w.tasks.push(task({ id: 'spoof', parentTaskId: 'parent', createdBy: 'coordinator', tags: ['onboarding', 'onboarding:topic:spoof'] }));

    const result = await w.run({ op: 'topic_done', topic_id: 'spoof', outcome: 'done', note: 'x' });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain('hello');
    expect(result.error).toContain('inbox-expectations');
    expect(w.tasks.find((t) => t.id === 'spoof')!.status).toBe('open');
  });

  it('topic_done refuses when there is no open onboarding task', async () => {
    const w = makeWorld({ withParent: false });
    const result = await w.run({ op: 'topic_done', topic_id: 'hello', outcome: 'done', note: 'x' });
    expect(result.success).toBe(false);
    expect(w.taskRepo.completeTask).not.toHaveBeenCalled();
  });

  it('status fills in the principal name and gives who Setup was for', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    const result = await w.run({ op: 'status' });
    if (!result.success) throw new Error(result.error);
    const text = JSON.stringify(result.data);
    expect(text).toContain('Avery Example');
    expect(text).not.toContain('{principal}');
    expect(result.data).toMatchObject({ setupFor: 'other', operatorName: 'Jordan Operator' });
  });

  it('status gives the assistant’s first name to introduce itself by (#2863)', async () => {
    const w = makeWorld();
    const identity = (name: string) => ({ get: () => ({ assistant: { name } }) }) as unknown as ToolContext['officeIdentityService'];
    const named = await w.run({ op: 'status' }, { officeIdentityService: identity('Sam Curia') });
    if (!named.success) throw new Error(named.error);
    expect(named.data).toMatchObject({ assistantFirstName: 'Sam' });
    // No identity service, or a blank name: null, never a guess.
    const none = await w.run({ op: 'status' });
    if (!none.success) throw new Error(none.error);
    expect(none.data).toMatchObject({ assistantFirstName: null });
    const blank = await w.run({ op: 'status' }, { officeIdentityService: identity('  ') });
    if (!blank.success) throw new Error(blank.error);
    expect(blank.data).toMatchObject({ assistantFirstName: null });
  });

  it('status reads an unreadable mailbox directory as not connected', async () => {
    const w = makeWorld();
    const mailboxDirectory = { list: vi.fn(async () => { throw new Error('directory down'); }) };
    const result = await w.run({ op: 'status' }, { mailboxDirectory } as Partial<ToolContext>);
    if (!result.success) throw new Error(result.error);
    expect(result.data).toMatchObject({ mailboxConnected: false });
  });

  it('a declined topic is tagged declined', async () => {
    const w = makeWorld();
    await w.run({ op: 'open_session', session_id: 'first-conversation' });
    await w.run({ op: 'topic_done', topic_id: 'inbox-expectations', outcome: 'declined', note: 'Not now.' });
    expect(w.sub('inbox-expectations').tags).toContain('onboarding:declined');
  });

  it('operator_notice records the notice on the onboarding task', async () => {
    const w = makeWorld();
    const result = await w.run({ op: 'operator_notice', event: 'web_search_failed' });
    expect(result).toEqual({ success: true, data: { recorded: true } });
    expect(w.taskRepo.updateTask).toHaveBeenCalledWith('parent', { progressNote: 'Operator notice: web_search_failed' });
  });

  it('operator_notice is raised once per run: a second call reports alreadyRaised, not a failure', async () => {
    const w = makeWorld();
    const first = await w.run({ op: 'operator_notice', event: 'web_search_failed' });
    expect(first).toEqual({ success: true, data: { recorded: true } });
    // Success, so the model does not retry a notice the dedupe is deliberately holding back.
    const second = await w.run({ op: 'operator_notice', event: 'web_search_failed' });
    expect(second).toEqual({ success: true, data: { alreadyRaised: true } });
    // One note on the task, whatever the model does with the tool.
    expect(w.taskRepo.updateTask).toHaveBeenCalledTimes(1);
  });

  it('operator_notice refuses the events the code raises itself', async () => {
    const w = makeWorld();
    for (const event of ['greeting_unanswered', 'invitation_expired', 'mailbox_signin_blocked']) {
      const result = await w.run({ op: 'operator_notice', event });
      expect(result.success, event).toBe(false);
    }
    expect(w.taskRepo.updateTask).not.toHaveBeenCalled();
  });

  describe('greeting_sent checks the voice agenda is parked (#2918)', () => {
    const ONBOARDING_ID = '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99';
    const OTHER_TASK = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    const now = new Date();
    const park = (store: AgendaStore, ownerTaskId: string) => store.park({
      title: 'Onboarding', topics: ['Hello'], context: 'Context.', source: 'coordinator',
      sensitivity: 'internal', ownerTaskId, expiresAt: new Date(now.getTime() + 7 * 86_400_000),
    }, now);

    it('records the greeting either way, warning to park when no agenda the onboarding task owns is pending', async () => {
      const docs = memoryWorkingDocsRepo(now);
      const store = new AgendaStore(docs, logger);
      await park(store, OTHER_TASK);

      // The greeting already went out, so it is recorded even with no agenda: a refusal could get it sent twice.
      const unparked = makeWorld({ parentId: ONBOARDING_ID });
      const warned = await unparked.run({ op: 'greeting_sent' }, { workingDocs: docs });
      expect(warned.success).toBe(true);
      expect(warned.success ? warned.data : null).toMatchObject({ recorded: true, warning: expect.stringContaining(`owner_task_id ${ONBOARDING_ID}`) });
      expect((await unparked.service.readState())?.greetingSentAt).not.toBeNull();

      await park(store, ONBOARDING_ID);
      const parked = makeWorld({ parentId: ONBOARDING_ID });
      expect(await parked.run({ op: 'greeting_sent' }, { workingDocs: docs })).toEqual({ success: true, data: { recorded: true } });
    });

    it('does not re-check once the greeting is recorded', async () => {
      const w = makeWorld({ parentId: ONBOARDING_ID });
      await w.service.markGreetingSent();
      const again = await w.run({ op: 'greeting_sent' }, { workingDocs: memoryWorkingDocsRepo(now) });
      expect(again).toEqual({ success: true, data: { recorded: true } });
    });
  });

  it('operator_notice accepts deep_dive_delivery_failed', async () => {
    const w = makeWorld();
    const result = await w.run({ op: 'operator_notice', event: 'deep_dive_delivery_failed' });
    expect(result).toEqual({ success: true, data: { recorded: true } });
    expect(w.taskRepo.updateTask).toHaveBeenCalledWith('parent', { progressNote: 'Operator notice: deep_dive_delivery_failed' });
  });

  describe('a standalone deep-dive review task (#2362)', () => {
    // The task the hand-off makes when no onboarding is open: tagged deep-dive, made by onboarding.
    const reviewWorld = (opts: { withParent?: boolean; playbook?: string } = {}) => {
      const w = makeWorld({ withParent: opts.withParent ?? false, ...(opts.playbook ? { playbook: opts.playbook } : {}) });
      w.tasks.push(task({ id: 'dd', tags: ['deep-dive'] }));
      const bound = (taskId: string) => ({ taskMetadata: { boundTask: { taskId } } } as Partial<ToolContext>);
      return { ...w, bound };
    };

    it('topic_done on a deep-dive task resolves that parent', async () => {
      // An onboarding task is open too: the turn's own task wins.
      const w = reviewWorld({ withParent: true });
      await w.run({ op: 'open_session', session_id: 'review' }, w.bound('dd'));
      const rules = w.tasks.find((t) => t.tags.includes('onboarding:topic:review-rules'))!;
      expect(rules.parentTaskId).toBe('dd');

      // Bound to a topic subtask, the root is still the deep-dive task.
      const result = await w.run({ op: 'topic_done', topic_id: 'review-rules', outcome: 'done', note: 'Confirmed: all five.' }, w.bound(rules.id));
      expect(result).toMatchObject({ success: true, data: { topicId: 'review-rules', onboardingComplete: false } });
      expect(rules.status).toBe('done');
      expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('waiting');
    });

    it('a deep-dive task completes when its review topics close', async () => {
      const w = reviewWorld();
      await w.run({ op: 'open_session', session_id: 'review' }, w.bound('dd'));
      await w.run({ op: 'topic_done', topic_id: 'review-rules', outcome: 'done', note: 'Confirmed.' }, w.bound('dd'));
      expect(w.tasks.find((t) => t.id === 'dd')!.status).toBe('open');
      // No ongoing-rhythm session, and Next step does not count: the document topics decide.
      const last = await w.run({ op: 'topic_done', topic_id: 'review-voice', outcome: 'declined', note: 'Set aside.' }, w.bound('dd'));
      expect(last).toMatchObject({ success: true, data: { onboardingComplete: true } });
      expect(w.tasks.find((t) => t.id === 'dd')!.status).toBe('done');
      // The rhythm question left open is closed with the task, not left waiting on the principal.
      expect(w.sub('next-step').status).toBe('cancelled');
    });

    it("a standalone deep-dive review task's Review has no drives-imports topic", async () => {
      // Drives and imports opens onboarding's Review (#2862); a later re-run's review skips it.
      const playbook = PLAYBOOK.replace(
        '# Review <!-- session: review -->',
        '# Review <!-- session: review -->\n## Drives and imports <!-- topic: drives-imports -->\nWhere do your files live?',
      );
      const w = reviewWorld({ withParent: true, playbook });
      const opened = await w.run({ op: 'open_session', session_id: 'review' }, w.bound('dd'));
      if (!opened.success) throw new Error(opened.error);
      expect((opened.data as { topics: { topicId: string }[] }).topics.map((t) => t.topicId)).toEqual(['review-rules', 'review-voice', 'next-step']);

      // Onboarding's own Review still opens with it.
      await w.run({ op: 'open_session', session_id: 'review' }, w.bound('parent'));
      const imports = w.tasks.filter((t) => t.tags.includes('onboarding:topic:drives-imports'));
      expect(imports.map((t) => t.parentTaskId)).toEqual(['parent']);
    });

    it('offers only the review session: status lists it alone and open_session refuses the others', async () => {
      const w = reviewWorld();
      const status = await w.run({ op: 'status' }, w.bound('dd'));
      if (!status.success) throw new Error(status.error);
      expect((status.data as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toEqual(['review']);
      const refused = await w.run({ op: 'open_session', session_id: 'first-conversation' }, w.bound('dd'));
      expect(refused.success).toBe(false);
      expect(w.taskRepo.createTask).not.toHaveBeenCalled();
    });

    it('warns when a deep-dive task has no review topics to complete on', async () => {
      const w = reviewWorld();
      const warn = vi.spyOn(logger, 'warn');
      try {
        const status = await w.run({ op: 'status' }, w.bound('dd'));
        expect(status).toMatchObject({ success: true, data: { onboardingComplete: false } });
        expect(warn).toHaveBeenCalledWith({ taskId: 'dd' }, expect.stringContaining('no document topics'));
      } finally {
        warn.mockRestore();
      }
    });

    it('on an older playbook, completes once its other Review topics close', async () => {
      // Installs seeded before the document topics keep the old Review section: walk-drafts, next-step.
      const oldPlaybook = [
        '# Ongoing rhythm <!-- session: ongoing-rhythm -->',
        '## Propose a rhythm <!-- topic: propose-rhythm -->',
        'x',
        '# Review <!-- session: review -->',
        '## Walk through the drafts <!-- topic: walk-drafts -->',
        'I go through the drafts.',
        '## Next step <!-- topic: next-step -->',
        'When do we talk next?',
      ].join('\n');
      const w = reviewWorld({ playbook: oldPlaybook });
      const warn = vi.spyOn(logger, 'warn');
      try {
        await w.run({ op: 'open_session', session_id: 'review' }, w.bound('dd'));
        const last = await w.run({ op: 'topic_done', topic_id: 'walk-drafts', outcome: 'done', note: 'Confirmed.' }, w.bound('dd'));
        expect(last).toMatchObject({ success: true, data: { onboardingComplete: true } });
        expect(w.tasks.find((t) => t.id === 'dd')!.status).toBe('done');
        expect(w.sub('next-step').status).toBe('cancelled');
        expect(warn).toHaveBeenCalledWith({ taskId: 'dd' }, expect.stringContaining('other Review topics'));
      } finally {
        warn.mockRestore();
      }
    });

    it('warns and falls through when the turn\'s task is missing', async () => {
      const w = reviewWorld();
      const warn = vi.spyOn(logger, 'warn');
      try {
        const opened = await w.run({ op: 'open_session', session_id: 'review' }, w.bound('gone'));
        expect(opened.success).toBe(true);
        expect(warn).toHaveBeenCalledWith({ taskId: 'gone' }, expect.stringContaining('missing'));
      } finally {
        warn.mockRestore();
      }
    });

    it('finds the open deep-dive task past a page of closed ones', async () => {
      const w = makeWorld({ withParent: false });
      for (let i = 0; i < 12; i++) w.tasks.push(task({ id: `old-${i}`, tags: ['deep-dive'], status: 'done' }));
      w.tasks.push(task({ id: 'dd', tags: ['deep-dive'] }));
      const opened = await w.run({ op: 'open_session', session_id: 'review' });
      expect(opened.success).toBe(true);
      expect(w.tasks.find((t) => t.tags.includes('onboarding:topic:review-rules'))!.parentTaskId).toBe('dd');
    });

    it('a turn bound to no task finds the open deep-dive task when no onboarding is open', async () => {
      const w = reviewWorld();
      await w.run({ op: 'open_session', session_id: 'review' });
      expect(w.tasks.find((t) => t.tags.includes('onboarding:topic:review-rules'))!.parentTaskId).toBe('dd');
    });

    it('a turn bound to no task picks onboarding while its Review topics are ahead, then the deep-dive task', async () => {
      const w = reviewWorld({ withParent: true });
      await w.run({ op: 'open_session', session_id: 'review' });
      const onParent = (topic: string) =>
        w.tasks.find((t) => t.tags.includes(`onboarding:topic:${topic}`) && t.parentTaskId === 'parent');
      expect(onParent('review-rules')).toBeDefined();
      for (const topic of ['review-rules', 'review-priorities', 'review-voice']) {
        await w.run({ op: 'topic_done', topic_id: topic, outcome: 'done', note: 'Confirmed.' });
      }
      expect(w.tasks.find((t) => t.id === 'parent')!.status).not.toBe('done');

      // Onboarding's Review topics are closed, so the hand-off put the new drafts on 'dd'.
      await w.run({ op: 'open_session', session_id: 'review' });
      const rules = w.tasks.find((t) => t.tags.includes('onboarding:topic:review-rules') && t.parentTaskId === 'dd');
      expect(rules).toBeDefined();
      const done = await w.run({ op: 'topic_done', topic_id: 'review-rules', outcome: 'done', note: 'Confirmed.' });
      expect(done).toMatchObject({ success: true, data: { topicId: 'review-rules' } });
      expect(rules!.status).toBe('done');

      // A turn bound to onboarding itself still works on onboarding, not on 'dd'.
      const opened = await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' }, w.bound('parent'));
      expect(opened.success).toBe(true);
      const rhythm = w.tasks.find((t) => t.tags.includes('onboarding:topic:propose-rhythm'))!;
      expect(rhythm.parentTaskId).toBe('parent');
      const rhythmDone = await w.run({ op: 'topic_done', topic_id: 'propose-rhythm', outcome: 'done', note: 'Weekly.' }, w.bound(rhythm.id));
      expect(rhythmDone).toMatchObject({ success: true, data: { topicId: 'propose-rhythm' } });
    });

    it('a deep-dive tag on a task onboarding did not make does not count', async () => {
      const w = makeWorld({ withParent: false });
      w.tasks.push(task({ id: 'fake', tags: ['deep-dive'], createdBy: 'coordinator' }));
      const result = await w.run({ op: 'open_session', session_id: 'review' }, { taskMetadata: { boundTask: { taskId: 'fake' } } } as Partial<ToolContext>);
      expect(result.success).toBe(false);
      expect(w.taskRepo.createTask).not.toHaveBeenCalled();
    });

    it('operator_notice on a deep-dive task is recorded there, once per event', async () => {
      const w = reviewWorld();
      const result = await w.run({ op: 'operator_notice', event: 'deep_dive_delivery_failed' }, w.bound('dd'));
      expect(result).toEqual({ success: true, data: { recorded: true } });
      expect(w.taskRepo.updateTask).toHaveBeenCalledWith('dd', { progressNote: 'Operator notice: deep_dive_delivery_failed' });
      // The task's own note is the record: a repeat (or the hand-off's earlier notice) sends nothing.
      const again = await w.run({ op: 'operator_notice', event: 'deep_dive_delivery_failed' }, w.bound('dd'));
      expect(again).toEqual({ success: true, data: { alreadyRaised: true } });
      expect(w.taskRepo.updateTask).toHaveBeenCalledTimes(1);
    });
  });

  it('operator_notice fails when the notice could not be written', async () => {
    const w = makeWorld();
    w.taskRepo.updateTask.mockImplementation(async () => { throw new Error('db down'); });
    const result = await w.run({ op: 'operator_notice', event: 'web_search_failed' });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toMatch(/could not be recorded/);
  });

  describe('the deep dive and suggested people (#2862)', () => {
    it('status reports the deep dive and no suggested people before the summary exists', async () => {
      const w = makeWorld();
      const result = await w.run({ op: 'status' });
      expect(result).toMatchObject({
        success: true,
        data: {
          deepDive: { status: 'not_started', minutesSinceStart: null, summaryReady: false, announced: false, pending: [] },
          suggestedPeople: [],
        },
      });
    });

    it('status carries the brand-new-address warning the service judges (#2887)', async () => {
      const w = makeWorld();
      const spy = vi.spyOn(w.service, 'newAddressNudge').mockResolvedValue(true);
      const result = await w.run({ op: 'status' });
      expect(result).toMatchObject({ success: true, data: { newAddressNudge: true } });
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('status carries what the service suggests', async () => {
      const w = makeWorld();
      vi.spyOn(w.service, 'suggestedPeople').mockResolvedValue([{ email: 'john@x.com', name: 'John', source: 'email' }]);
      const result = await w.run({ op: 'status' });
      expect(result).toMatchObject({ success: true, data: { suggestedPeople: [{ email: 'john@x.com', name: 'John', source: 'email' }] } });
    });

    it('people_answered refuses an empty list, a non-list, more than 20, and an entry that is not an address', async () => {
      const w = makeWorld();
      const spy = vi.spyOn(w.service, 'recordPeopleAnswered');
      for (const emails of [[], 'john@x.com', undefined, Array.from({ length: 21 }, (_, i) => `p${i}@x.com`), ['john@x.com', 'nobody'], [42]]) {
        const result = await w.run({ op: 'people_answered', emails });
        expect(result.success).toBe(false);
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it('people_answered records the addresses', async () => {
      const w = makeWorld();
      const spy = vi.spyOn(w.service, 'recordPeopleAnswered').mockResolvedValue(true);
      const result = await w.run({ op: 'people_answered', emails: ['john@x.com', 'Jane@Y.com'] });
      expect(result).toEqual({ success: true, data: { recorded: true } });
      expect(spy).toHaveBeenCalledWith(['john@x.com', 'Jane@Y.com']);
    });

    it('reports recorded false, with a reason and no failure, when onboarding has no state', async () => {
      const w = makeWorld();
      w.store.delete('onboarding/state');
      const answered = await w.run({ op: 'people_answered', emails: ['john@x.com'] });
      const announced = await w.run({ op: 'drafts_announced', documents: ['working-rules'] });
      for (const result of [answered, announced]) {
        expect(result).toEqual({ success: true, data: { recorded: false, reason: 'no onboarding state' } });
      }
    });

    it('drafts_announced records the documents told and reports what is still pending (#2887)', async () => {
      const w = makeWorld();
      const spy = vi.spyOn(w.service, 'recordDraftsAnnounced')
        .mockResolvedValue({ result: 'recorded', recorded: ['working-rules', 'priorities'], pending: ['writing-voice'] });
      const result = await w.run({ op: 'drafts_announced', documents: ['working-rules', 'priorities'] });
      expect(result).toEqual({ success: true, data: { recorded: true, documents: ['working-rules', 'priorities'], pending: ['writing-voice'] } });
      expect(spy).toHaveBeenCalledWith(expect.any(Date), ['working-rules', 'priorities']);
    });

    it('drafts_announced refuses a call that names no known document', async () => {
      const w = makeWorld();
      const spy = vi.spyOn(w.service, 'recordDraftsAnnounced');
      for (const documents of [undefined, [], ['time-and-priorities'], 'priorities', [7]]) {
        expect((await w.run({ op: 'drafts_announced', documents })).success).toBe(false);
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it('drafts_announced records nothing before any drafts were delivered', async () => {
      const w = makeWorld();
      const result = await w.run({ op: 'drafts_announced', documents: ['working-rules'] });
      expect(result).toEqual({ success: true, data: { recorded: false, reason: 'no drafts delivered yet' } });
      expect(JSON.parse(w.store.get('onboarding/state')!)).not.toHaveProperty('draftsAnnouncedAt');
    });

    it('status still answers, with a not-started deep dive and a warning, when the deep-dive snapshot throws', async () => {
      const w = makeWorld();
      vi.spyOn(w.service, 'deepDiveSnapshot').mockRejectedValue(new Error('store down'));
      const warn = vi.spyOn(logger, 'warn');
      try {
        const result = await w.run({ op: 'status' });
        expect(result).toMatchObject({
          success: true,
          data: { deepDive: { status: 'not_started', minutesSinceStart: null, summaryReady: false, announced: false, pending: [] } },
        });
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('deep-dive'));
      } finally {
        warn.mockRestore();
      }
    });

    it('completing with drafts ready but never announced logs a warning naming them', async () => {
      const w = makeWorld();
      const state = JSON.parse(w.store.get('onboarding/state')!) as Record<string, unknown>;
      w.store.set('onboarding/state', JSON.stringify({ ...state, draftsReadyAt: '2026-01-02T00:00:00.000Z' }));
      const warn = vi.spyOn(logger, 'warn');
      try {
        await w.run({ op: 'open_session', session_id: 'first-conversation' });
        await w.run({ op: 'open_session', session_id: 'ongoing-rhythm' });
        for (const topic of ['hello', 'inbox-expectations', 'propose-rhythm']) {
          await w.run({ op: 'topic_done', topic_id: topic, outcome: 'done', note: 'ok' });
        }
        expect(w.tasks.find((t) => t.id === 'parent')!.status).toBe('done');
        expect(warn).toHaveBeenCalledWith(
          { taskId: 'parent', draftsReadyAt: '2026-01-02T00:00:00.000Z' },
          expect.stringContaining('never announced'),
        );
      } finally {
        warn.mockRestore();
      }
    });
  });
});
