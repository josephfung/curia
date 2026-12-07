import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import {
  DRAFT_PATHS,
  runDeepDive,
  SUMMARY_PATH,
  type RunDeps,
} from '../../../../src/onboarding/deep-dive/run.js';
import { DeepDiveService } from '../../../../src/onboarding/deep-dive/service.js';
import type { ScanResult } from '../../../../src/onboarding/deep-dive/scan.js';
import { DraftError, type DraftDeps, type DraftInputs, type DraftKind } from '../../../../src/onboarding/deep-dive/draft.js';
import type { Correspondent, HistorySummary } from '../../../../src/onboarding/deep-dive/history-summary.js';
import {
  readDeepDiveState,
  writeDeepDiveState,
  type DeepDiveState,
  type VoiceCalibrationRecord,
} from '../../../../src/onboarding/deep-dive/state.js';
import type { CalibrationDeps, CalibrationInput, CalibrationResult } from '../../../../src/onboarding/deep-dive/calibration.js';
import { ONBOARDING_CREATED_BY } from '../../../../src/onboarding/constants.js';
import {
  DRAFTS_EMAIL_NOTE,
  DRAFTS_NAMED_EMAIL_NOTE,
  draftsMessageNote,
} from '../../../../src/onboarding/deep-dive/handoff.js';
import { DEEP_DIVE_VOICE_MINUTES } from '../../../../src/onboarding/constants.js';
import { decideDraftsRoute } from '../../../../src/onboarding/drafts-announcement.js';
import {
  ONBOARDING_NAMESPACE,
  ONBOARDING_STATE_KEY,
  readOnboardingState,
  writeOnboardingState,
  type OnboardingState,
} from '../../../../src/onboarding/state.js';
import type { WorkingDocRow } from '../../../../src/db/working-docs-repo.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';

const logger = pino({ level: 'silent' });
const NOW = new Date('2026-11-23T12:00:00.000Z');
const DIR = '/meetings/onboarding/deep-dive/';
const ALL_DRAFTS = [
  '/meetings/onboarding/deep-dive/working-rules.md',
  '/meetings/onboarding/deep-dive/priorities.md',
  '/meetings/onboarding/deep-dive/writing-voice.md',
];

const running: DeepDiveState = {
  status: 'scanning',
  startedAt: '2026-11-23T11:00:00.000Z',
  updatedAt: '2026-11-23T11:00:00.000Z',
  mailboxIds: ['personal'],
  summaryPath: null,
  draftPaths: [],
  reviewTaskId: null,
  backfilled: null,
  spendUsd: 0,
  requests: 0,
  rateLimited: 0,
  error: null,
};
const drafting: DeepDiveState = { ...running, status: 'drafting', summaryPath: SUMMARY_PATH };

const emptyScan = (): ScanResult => ({
  messages: [],
  sentBodies: [],
  events: [],
  principalAddresses: ['ceo@acme.example.com'],
  coverage: { messagesRead: 3, eventsRead: 0, requests: 7, rateLimited: 1, errors: 0, truncated: false },
});

function person(email: string): Correspondent {
  return {
    email, name: null, domain: email.split('@')[1]!, kind: 'person', received: 3, sent: 2, twoWay: true,
    medianReplyMinutes: null, evidence: { messageIds: ['m1'] },
  };
}

function summary(over: Partial<HistorySummary> = {}): HistorySummary {
  return {
    version: 1,
    generatedAt: '2026-11-23T00:00:00.000Z',
    window: { from: '2026-08-25T00:00:00.000Z', to: '2026-11-23T00:00:00.000Z' },
    coverage: { messagesRead: 40, eventsRead: 10, requests: 5, rateLimited: 0, errors: 0, truncated: false },
    principalAddresses: ['boss@example.com'],
    correspondents: [person('dana@example.org'), person('lee@example.net')],
    unopened: [],
    handedOff: [],
    recurringMeetings: [],
    meetingShape: { medianMinutes: 30, bufferMinutesMedian: 10, keptClearBlocks: [], declinedOrMoved: 0, evidence: {} },
    timeSpent: [],
    voiceSample: [],
    ...over,
  };
}

const summaryDoc = (s: unknown = summary()): Partial<WorkingDocRow> => ({
  path: SUMMARY_PATH,
  body: '```json\n' + JSON.stringify(s, null, 2) + '\n```\n',
  version: 1,
});

const NOTE_TAIL = 'Publish each as a Google Doc and announce them (onboarding skill, "Deep-dive awareness").';
const FIRST_DRAFTS = ALL_DRAFTS.slice(0, 2);
const FOLLOWS = ` The writing voice follows once it is tested, usually about ${DEEP_DIVE_VOICE_MINUTES} minutes later.`;
// The window bounds are midnight UTC: in the principal's zone (Toronto) that is the day before.
const COVERAGE = 'Coverage: 2026-08-24–2026-11-22.';
/** The first hand-off's note (#2887: working rules and Priorities), and the writing voice's. */
const FIRST_NOTE = `Deep-dive drafts ready: ${FIRST_DRAFTS.join(', ')}.${FOLLOWS} Contacts added: 2. ${COVERAGE} ${NOTE_TAIL}`;
const VOICE_NOTE = `Deep-dive drafts ready: ${ALL_DRAFTS[2]}. Contacts added: 2. ${COVERAGE} ${NOTE_TAIL}`;

function setup(opts: {
  scan?: RunDeps['scan'];
  openTask?: boolean;
  docs?: Record<string, Partial<WorkingDocRow>>;
  tasks?: Partial<TaskRow>[];
  now?: () => Date;
  heartbeatMs?: number;
  draft?: RunDeps['draft'];
  calibrate?: RunDeps['calibrate'];
} = {}) {
  const data = new Map<string, string>();
  const written: DeepDiveState[] = [];
  const configStore = {
    get: async (ns: string, k: string) => data.get(`${ns}/${k}`) ?? null,
    set: async (ns: string, k: string, v: string) => {
      data.set(`${ns}/${k}`, v);
      written.push(JSON.parse(v) as DeepDiveState);
      return { stored: true, action: 'created' as const };
    },
  };
  const docs = new Map<string, Partial<WorkingDocRow>>(Object.entries(opts.docs ?? {}));
  const workingDocsRepo = {
    read: vi.fn(async (path: string) => (docs.get(path) ?? null) as WorkingDocRow | null),
    create: vi.fn(async (p: { path: string; body?: string }) => {
      const row = { path: p.path, body: p.body ?? '', version: 1 };
      docs.set(p.path, row);
      return row as WorkingDocRow;
    }),
    update: vi.fn(async (path: string, p: { body?: string; expectedVersion: number }) => {
      const cur = docs.get(path)!;
      if (cur.version !== undefined && cur.version !== p.expectedVersion) return { ok: false as const, conflict: true as const, document: cur as WorkingDocRow };
      const row = { ...cur, body: p.body ?? cur.body, version: (cur.version ?? 1) + 1 };
      docs.set(path, row);
      return { ok: true as const, document: row as WorkingDocRow };
    }),
  };
  const tasks = new Map<string, Partial<TaskRow>>();
  if (opts.openTask) tasks.set('onb-1', { id: 'onb-1', parentTaskId: null, createdBy: ONBOARDING_CREATED_BY, status: 'waiting', tags: ['onboarding'] });
  for (const t of opts.tasks ?? []) tasks.set(t.id!, t);
  let nextTask = 1;
  const taskRepo = {
    // Honours the filters the pipeline passes (tag, statuses, createdBy, parentTaskId).
    listTasks: vi.fn(async (f: { tag?: string; statuses?: string[]; createdBy?: string; parentTaskId?: string } = {}) =>
      [...tasks.values()].filter((t) =>
        (f.tag === undefined || (t.tags ?? []).includes(f.tag)) &&
        (f.statuses === undefined || f.statuses.includes(t.status!)) &&
        (f.createdBy === undefined || t.createdBy === f.createdBy) &&
        (f.parentTaskId === undefined || t.parentTaskId === f.parentTaskId))),
    updateTask: vi.fn(async () => ({})),
    getTask: vi.fn(async (id: string) => (tasks.get(id) ?? null) as TaskRow | null),
    createTask: vi.fn(async (p: { title: string; tags?: string[]; status?: string; createdBy?: string }) => {
      const row = {
        id: `review-${nextTask++}`, parentTaskId: null, title: p.title, tags: p.tags ?? [], status: p.status ?? 'open',
        createdBy: p.createdBy,
      };
      tasks.set(row.id, row as Partial<TaskRow>);
      return row as TaskRow;
    }),
    setActiveSkillsBlock: vi.fn(async () => ({ task: {}, block: { skills: [] } })),
  };
  let nextContact = 1;
  const contactService = {
    resolveByChannelIdentity: vi.fn(async () => null),
    createContactWithKgOutcome: vi.fn(async () => ({ contact: { id: `c-${nextContact++}` }, kgNodeCreated: true })),
    linkIdentity: vi.fn(async () => ({ verified: true })),
    deleteContact: vi.fn(async () => undefined),
    updateScoringFields: vi.fn(async () => undefined),
  };
  const onboardingService = {
    openSession: vi.fn(async () => ({ ok: true as const, session: { id: 'review' }, createdSubtasks: 3 })),
  };
  const scheduler = {
    enqueueTaskWake: vi.fn(async () => ({})),
    runTaskWakeEarly: vi.fn(async () => 'none' as const),
  };
  const officeIdentity = { get: vi.fn(() => ({ behavioralPreferences: ['No meetings before 10'] })), update: vi.fn() };
  const readWorkingHours = vi.fn(async () => 'Weekdays 9-5');
  const notifyOperator = vi.fn(async () => ({ recorded: true }));
  const scan = vi.fn(opts.scan ?? (async () => emptyScan()));
  const draft = vi.fn(opts.draft ?? (async (_d: DraftDeps, _i: DraftInputs, kinds?: readonly DraftKind[]) => ({
    drafts: Object.fromEntries((kinds ?? []).map((k) => [k, `# ${k}`])) as Partial<Record<DraftKind, string>>,
    spendUsd: 0.5 * (kinds?.length ?? 0),
  })));
  const deps: RunDeps = {
    configStore,
    stateLock: (fn) => fn(),
    mailboxes: { list: async () => [] } as never,
    workingDocsRepo,
    taskRepo: taskRepo as never,
    contactService: contactService as never,
    officeAddresses: async () => ['curia@example.com'],
    onboardingService: onboardingService as never,
    scheduler: scheduler as never,
    providerRouter: { id: 'fake-router' } as never,
    modelRouter: { id: 'fake-model-router' } as never,
    bus: { id: 'fake-bus' } as never,
    estimateCost: (() => 0) as never,
    modelRegistry: { id: 'fake-registry' } as never,
    officeIdentity: officeIdentity as never,
    readWorkingHours,
    timezone: () => 'America/Toronto',
    logger,
    notifyOperator,
    now: opts.now ?? (() => NOW),
    scan,
    draft,
    ...(opts.calibrate ? { calibrate: opts.calibrate } : {}),
    ...(opts.heartbeatMs !== undefined ? { heartbeatMs: opts.heartbeatMs } : {}),
  };
  const seed = (s: Partial<DeepDiveState> = {}) => writeDeepDiveState(configStore, { ...running, ...s });
  const read = () => readDeepDiveState(configStore);
  return {
    deps, seed, read, scan, draft, workingDocsRepo, taskRepo, contactService, onboardingService, scheduler,
    officeIdentity, notifyOperator, docs, written, configStore,
  };
}

describe('runDeepDive', () => {
  it('stores the summary, then runs to delivered', async () => {
    const t = setup();
    await t.seed();
    await runDeepDive(t.deps, running);

    expect(t.scan).toHaveBeenCalledTimes(1);
    expect(t.scan.mock.calls[0]![1]).toEqual(['personal']);
    const created = t.workingDocsRepo.create.mock.calls.find((c) => c[0].path === SUMMARY_PATH)![0] as unknown as {
      path: string; type: string; frontmatter: Record<string, unknown>; body: string; taskId: string | null;
    };
    expect(SUMMARY_PATH).toBe('/meetings/onboarding/deep-dive/history-summary.md');
    expect(created.type).toBe('deep-dive-summary');
    expect(created.frontmatter).toEqual({ title: 'History summary', editable_by: 'console' });
    expect(created.taskId).toBeNull();
    const fenced = /^```json\n([\s\S]*)\n```\n?$/.exec(created.body);
    expect(fenced).not.toBeNull();
    const stored = JSON.parse(fenced![1]!) as { version: number; coverage: { messagesRead: number } };
    expect(stored.version).toBe(2);
    expect(stored.coverage.messagesRead).toBe(3);

    // The scan's numbers are recorded on the way through drafting.
    expect(t.written.some((s) => s.status === 'drafting' && s.requests === 7 && s.rateLimited === 1)).toBe(true);
    expect(await t.read()).toMatchObject({
      status: 'delivered', summaryPath: SUMMARY_PATH, requests: 7, rateLimited: 1, updatedAt: NOW.toISOString(),
    });
  });

  it('overwrites an earlier summary on a forced re-run', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: { path: SUMMARY_PATH, body: 'old', version: 4 } } });
    await t.seed();
    await runDeepDive(t.deps, running);
    expect(t.workingDocsRepo.create).not.toHaveBeenCalledWith(expect.objectContaining({ path: SUMMARY_PATH }));
    expect(t.workingDocsRepo.update).toHaveBeenCalledWith(SUMMARY_PATH, expect.objectContaining({
      expectedVersion: 4,
      frontmatter: { title: 'History summary', editable_by: 'console' },
    }));
    expect((await t.read())?.status).toBe('delivered');
  });

  it('resumes drafting without rescanning', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(t.scan).not.toHaveBeenCalled();
    expect(t.workingDocsRepo.create).not.toHaveBeenCalledWith(expect.objectContaining({ path: SUMMARY_PATH }));
    expect(t.workingDocsRepo.update).not.toHaveBeenCalledWith(SUMMARY_PATH, expect.anything());
    expect(await t.read()).toMatchObject({ status: 'delivered', summaryPath: SUMMARY_PATH, backfilled: 2 });
  });

  it('passes the knowledge graph to the backfill, which links the principal to the contacts (#2885)', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() } });
    let n = 0;
    t.contactService.createContactWithKgOutcome.mockImplementation(async () => ({ contact: { id: `c-${n}`, kgNodeId: `node-${n++}` }, kgNodeCreated: true }) as never);
    const upsertEdge = vi.fn(async () => ({ edge: {}, created: true }));
    const deps: RunDeps = {
      ...t.deps,
      graph: {
        principalNodeId: async () => 'principal-node',
        entityMemory: { upsertEdge, findEntities: vi.fn(async () => []), createEntity: vi.fn(async () => ({ entity: { id: 'org-node' }, created: true })) } as never,
      },
    };
    await t.seed(drafting);
    await runDeepDive(deps, drafting);
    expect(upsertEdge).toHaveBeenCalledWith('principal-node', 'node-0', 'relates_to', expect.objectContaining({ relationship: 'correspondent' }), 'system:onboarding-deep-dive', expect.any(Number));
  });

  it('rescans when the stored summary has gone', async () => {
    const t = setup();
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(t.scan).toHaveBeenCalledTimes(1);
    expect(t.workingDocsRepo.create).toHaveBeenCalledWith(expect.objectContaining({ path: SUMMARY_PATH }));
  });

  it('fails the run on a malformed stored summary, without backfilling or drafting', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc({ version: 3, correspondents: 'x' }) } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'failed', error: expect.stringMatching(/history summary is malformed/) });
    expect(t.contactService.resolveByChannelIdentity).not.toHaveBeenCalled();
    expect(t.draft).not.toHaveBeenCalled();
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_failed');
  });

  it('reads a version 1 summary stored before workstreams existed, and fails a version 2 one without them', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'delivered' });

    const v2 = setup({ docs: { [SUMMARY_PATH]: summaryDoc(summary({ version: 2 })) } });
    await v2.seed(drafting);
    await runDeepDive(v2.deps, drafting);
    expect(await v2.read()).toMatchObject({ status: 'failed', error: expect.stringMatching(/malformed \(workstreams\)/) });
  });

  it('reads a stored summary saved with CRLF line endings', async () => {
    const crlf = summaryDoc().body!.replace(/\n/g, '\r\n');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: { path: SUMMARY_PATH, body: crlf, version: 1 } } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'delivered', backfilled: 2 });
  });

  it('fails the run when the stored summary body is not fenced JSON', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: { path: SUMMARY_PATH, body: 'not json', version: 1 } } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'failed', error: expect.stringMatching(/history summary is malformed/) });
    expect(t.draft).not.toHaveBeenCalled();
  });

  it('hands off to the open onboarding task', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(t.taskRepo.createTask).not.toHaveBeenCalled();
    expect(t.onboardingService.openSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'onb-1' }), 'review');
    // No onboarding run state names the task, so nothing can hold the news: each hand-off (#2887:
    // working rules and Priorities first, the writing voice after it) is emailed now, by name.
    expect(t.taskRepo.updateTask.mock.calls).toEqual([
      ['onb-1', { progressNote: `${FIRST_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}` }],
      ['onb-1', { progressNote: `${VOICE_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}` }],
    ]);
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledTimes(2);
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'onb-1', agentId: 'coordinator' }));
    expect(await t.read()).toMatchObject({
      status: 'delivered', reviewTaskId: 'onb-1', backfilled: 2, draftPaths: ALL_DRAFTS, spendUsd: 1.5, error: null,
    });

    for (const [i, path] of ALL_DRAFTS.entries()) {
      expect(t.workingDocsRepo.create).toHaveBeenCalledWith({
        path,
        type: 'deep-dive-draft',
        frontmatter: { title: ['Working rules (draft)', 'Priorities (draft)', 'Writing voice (draft)'][i], editable_by: 'console' },
        body: expect.any(String),
        taskId: null,
      });
    }
    expect(DRAFT_PATHS).toEqual({
      'working-rules': ALL_DRAFTS[0],
      priorities: ALL_DRAFTS[1],
      'writing-voice': ALL_DRAFTS[2],
    });
  });

  it('records each hand-off (calibrating, then delivered) before it notes the drafts or wakes the coordinator', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    const atNote: Array<string | undefined> = [];
    t.taskRepo.updateTask.mockImplementation(async () => {
      atNote.push((await t.read())?.status);
      return {};
    });
    const atWake: Array<string | undefined> = [];
    t.scheduler.enqueueTaskWake.mockImplementation(async () => {
      atWake.push((await t.read())?.status);
      return {};
    });
    await runDeepDive(t.deps, drafting);
    expect(atNote).toEqual(['calibrating', 'delivered']);
    expect(atWake).toEqual(['calibrating', 'delivered']);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
  });

  it('hands off working rules and Priorities before the writing voice is drafted or calibrated (#2887)', async () => {
    const VOICE = ALL_DRAFTS[2]!;
    const order: string[] = [];
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      calibrate: vi.fn(async (): Promise<CalibrationResult> => {
        order.push('calibrate');
        // The writing voice is not stored while it is tested: nobody can see or edit it.
        expect(t.docs.has(VOICE)).toBe(false);
        return { record: { status: 'unchanged', reason: 'not-better', spendUsd: 0, calls: 0, failedCalls: 0, requests: 0, rounds: [] }, body: null };
      }),
    });
    t.draft.mockImplementation(async (_d, _i, kinds) => {
      order.push(`draft ${(kinds ?? []).join()}`);
      return { drafts: Object.fromEntries((kinds ?? []).map((k) => [k, `# ${k}`])), spendUsd: 0.5 };
    });
    t.scheduler.enqueueTaskWake.mockImplementation(async () => {
      order.push(`wake ${(await t.read())?.status}`);
      return {};
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(order).toEqual([
      'draft working-rules', 'draft priorities', 'wake calibrating',
      'draft writing-voice', 'calibrate', 'wake delivered',
    ]);
    expect(t.docs.get(VOICE)?.body).toBe('# writing-voice');
  });

  it('a run resumed while calibrating does not hand off its first documents again', async () => {
    const draftDocs = Object.fromEntries(FIRST_DRAFTS.map((p) => [p, { path: p, body: '# d', version: 1 }]));
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs } });
    const calibrating = { ...drafting, status: 'calibrating' as const, backfilled: 2, draftPaths: FIRST_DRAFTS, reviewTaskId: 'onb-1', spendUsd: 1 };
    await t.seed(calibrating);
    await runDeepDive(t.deps, calibrating);
    expect(t.draft.mock.calls.map((c) => c[2])).toEqual([['writing-voice']]);
    expect(t.taskRepo.updateTask.mock.calls).toEqual([['onb-1', { progressNote: `${VOICE_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}` }]]);
    expect(await t.read()).toMatchObject({ status: 'delivered', draftPaths: ALL_DRAFTS, spendUsd: 1.5 });
  });

  it('a hand-off note that fails leaves the run delivered and tells the operator deep_dive_delivery_failed', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    t.taskRepo.updateTask.mockRejectedValueOnce(new Error('db blip'));
    await runDeepDive(t.deps, drafting);
    // The drafts are written: a lost note is a delivery problem, not a failed run, and the run goes on.
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1', draftPaths: ALL_DRAFTS, error: null });
    expect(t.notifyOperator).toHaveBeenCalledTimes(1);
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_delivery_failed', {});
  });

  it('a wake that fails after the note also leaves the run delivered, with the delivery notice', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    t.scheduler.enqueueTaskWake.mockRejectedValueOnce(new Error('scheduler down'));
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });
    expect(t.notifyOperator).toHaveBeenCalledWith('review-1', 'deep_dive_delivery_failed', {});
    expect(t.notifyOperator).not.toHaveBeenCalledWith(expect.anything(), 'deep_dive_failed');
  });

  it('sends no second delivery notice when the review task already records one', async () => {
    const draftDocs = Object.fromEntries(ALL_DRAFTS.map((p) => [p, { path: p, body: '# d', version: 1 }]));
    const t = setup({
      docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs },
      tasks: [{
        id: 'review-7', parentTaskId: null, status: 'open', tags: ['deep-dive'], createdBy: ONBOARDING_CREATED_BY,
        // The model already raised it for this task (its Google Doc copies failed).
        progress: { notes: [{ at: '2026-11-23T11:00:00.000Z', note: 'Operator notice: deep_dive_delivery_failed' }] },
      }],
    });
    const midHandoff = { ...drafting, backfilled: 2, draftPaths: ALL_DRAFTS, reviewTaskId: 'review-7', spendUsd: 1.5 };
    await t.seed(midHandoff);
    t.scheduler.enqueueTaskWake.mockRejectedValueOnce(new Error('scheduler down'));
    await runDeepDive(t.deps, midHandoff);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-7' });
    expect(t.notifyOperator).not.toHaveBeenCalled();
  });

  it('creates one standalone deep-dive task when onboarding is closed', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc(summary({ coverage: { ...summary().coverage, truncated: true } })) } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(t.taskRepo.createTask).toHaveBeenCalledTimes(1);
    expect(t.taskRepo.createTask).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'coordinator',
      title: 'Review your deep-dive drafts',
      tags: ['deep-dive'],
      createdBy: ONBOARDING_CREATED_BY,
      source: 'scheduler',
      owner: 'curia',
      status: 'open',
    }));
    expect(t.taskRepo.setActiveSkillsBlock).toHaveBeenCalledWith('review-1', {
      skills: [{ name: 'onboarding', activatedAt: expect.any(String) }],
    });
    expect(t.onboardingService.openSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'review-1' }), 'review');
    expect(t.taskRepo.updateTask).toHaveBeenCalledWith('review-1', {
      progressNote: expect.stringContaining('Coverage: 2026-08-24–2026-11-22, truncated. Publish each'),
    });
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'review-1' }));
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });
  });

  it('does not create a second review task on resume', async () => {
    const draftDocs = Object.fromEntries(ALL_DRAFTS.map((p) => [p, { path: p, body: '# d', version: 1 }]));
    const t = setup({
      docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs },
      tasks: [{ id: 'review-7', parentTaskId: null, status: 'open', tags: ['deep-dive'], createdBy: ONBOARDING_CREATED_BY }],
    });
    const midHandoff = { ...drafting, backfilled: 2, draftPaths: ALL_DRAFTS, reviewTaskId: 'review-7', spendUsd: 1.5 };
    await t.seed(midHandoff);
    await runDeepDive(t.deps, midHandoff);

    expect(t.taskRepo.createTask).not.toHaveBeenCalled();
    expect(t.contactService.resolveByChannelIdentity).not.toHaveBeenCalled();
    expect(t.draft).not.toHaveBeenCalled();
    expect(t.onboardingService.openSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'review-7' }), 'review');
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-7', spendUsd: 1.5 });
  });

  const reviewTopic = (topic: string, status: string): Partial<TaskRow> => ({
    id: `topic-${topic}`, parentTaskId: 'onb-1', createdBy: ONBOARDING_CREATED_BY, status,
    tags: [`onboarding:topic:${topic}`, 'onboarding:session:review'],
  });

  it('does not put the drafts on an onboarding task whose Review topics are all closed', async () => {
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      tasks: [reviewTopic('review-rules', 'done'), reviewTopic('review-priorities', 'cancelled'), reviewTopic('review-voice', 'done')],
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(t.taskRepo.createTask).toHaveBeenCalledTimes(1);
    expect(t.onboardingService.openSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'review-1' }), 'review');
    expect(t.onboardingService.openSession).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'onb-1' }), expect.anything());
    expect(t.taskRepo.updateTask).not.toHaveBeenCalledWith('onb-1', expect.anything());
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });
  });

  it('judges an older playbook\'s Review topics (walk-drafts) the same way, ignoring next-step', async () => {
    const closed = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      tasks: [reviewTopic('walk-drafts', 'done'), reviewTopic('next-step', 'done')],
    });
    await closed.seed(drafting);
    await runDeepDive(closed.deps, drafting);
    expect(await closed.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });

    const open = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      tasks: [reviewTopic('walk-drafts', 'open'), reviewTopic('next-step', 'done')],
    });
    await open.seed(drafting);
    await runDeepDive(open.deps, drafting);
    expect(open.taskRepo.createTask).not.toHaveBeenCalled();
    expect(await open.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
  });

  it('still uses the onboarding task while one of its Review topics is open', async () => {
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      tasks: [reviewTopic('review-rules', 'done'), reviewTopic('review-priorities', 'open'), reviewTopic('review-voice', 'done')],
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(t.taskRepo.createTask).not.toHaveBeenCalled();
    expect(t.onboardingService.openSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'onb-1' }), 'review');
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
  });

  it('cancels an earlier run\'s open review task before creating this run\'s', async () => {
    const t = setup({
      docs: { [SUMMARY_PATH]: summaryDoc() },
      tasks: [
        { id: 'review-old', parentTaskId: null, createdBy: ONBOARDING_CREATED_BY, status: 'waiting', tags: ['deep-dive'] },
        // A task the model tagged deep-dive is not the program's: left alone.
        { id: 'model-task', parentTaskId: null, createdBy: 'coordinator', status: 'open', tags: ['deep-dive'] },
      ],
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(t.taskRepo.updateTask).toHaveBeenCalledWith('review-old', {
      status: 'cancelled',
      progressNote: 'Superseded by a new deep dive.',
    });
    expect(t.taskRepo.updateTask).not.toHaveBeenCalledWith('model-task', expect.anything());
    expect(t.taskRepo.createTask).toHaveBeenCalledTimes(1);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });
  });

  it('a resumed run reuses its own review task and cancels nothing', async () => {
    const draftDocs = Object.fromEntries(ALL_DRAFTS.map((p) => [p, { path: p, body: '# d', version: 1 }]));
    const t = setup({
      docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs },
      tasks: [{ id: 'review-7', parentTaskId: null, createdBy: ONBOARDING_CREATED_BY, status: 'open', tags: ['deep-dive'] }],
    });
    const midHandoff = { ...drafting, backfilled: 2, draftPaths: ALL_DRAFTS, reviewTaskId: 'review-7', spendUsd: 1.5 };
    await t.seed(midHandoff);
    await runDeepDive(t.deps, midHandoff);

    expect(t.taskRepo.createTask).not.toHaveBeenCalled();
    expect(t.taskRepo.updateTask).not.toHaveBeenCalledWith('review-7', expect.objectContaining({ status: 'cancelled' }));
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-7' });
  });

  it('records the review task before opening its session, so a crash there does not make a second', async () => {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    t.onboardingService.openSession.mockRejectedValueOnce(new Error('db blip'));
    await runDeepDive(t.deps, drafting);
    // The failure is recorded on a state that already names the task it created.
    expect(await t.read()).toMatchObject({ status: 'failed', reviewTaskId: 'review-1' });
    // With no onboarding open, the failure is noted on that review task, and the coordinator woken there.
    expect(t.taskRepo.updateTask).toHaveBeenCalledWith('review-1', { progressNote: expect.stringContaining(ALL_DRAFTS[1]!) });
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'review-1' }));
    expect(t.notifyOperator).toHaveBeenCalledWith('review-1', 'deep_dive_failed');
  });

  it('drafts only the drafts a resumed run has not written yet', async () => {
    const first = ALL_DRAFTS[0]!;
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), [first]: { path: first, body: '# d', version: 1 } } });
    const resumed = { ...drafting, backfilled: 2, draftPaths: [first], spendUsd: 0.5 };
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(t.draft).toHaveBeenCalledTimes(2);
    expect(t.draft.mock.calls.map((c) => c[2])).toEqual([['priorities'], ['writing-voice']]);
    expect(await t.read()).toMatchObject({ status: 'delivered', draftPaths: ALL_DRAFTS, spendUsd: 1.5 });
  });

  it('redrafts over an earlier run\'s drafts on a forced re-run', async () => {
    const draftDocs = Object.fromEntries(ALL_DRAFTS.map((p) => [p, { path: p, body: 'old', version: 3 }]));
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(t.draft).toHaveBeenCalledTimes(3);
    for (const path of ALL_DRAFTS) {
      expect(t.workingDocsRepo.update).toHaveBeenCalledWith(path, expect.objectContaining({
        expectedVersion: 3, type: 'deep-dive-draft', taskId: null,
      }));
    }
  });

  it('keeps a published draft\'s google_doc binding when it redrafts, so a republish updates the same Doc', async () => {
    const [bound, ...rest] = ALL_DRAFTS;
    const binding = { id: 'doc-123', url: 'https://docs.google.com/document/d/doc-123/edit' };
    const draftDocs = Object.fromEntries(ALL_DRAFTS.map((p) => [p, {
      path: p, body: 'old', version: 3, frontmatter: p === bound ? { title: 'old', editable_by: 'console', google_doc: binding } : { title: 'old', editable_by: 'console' },
    }]));
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...draftDocs } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(t.workingDocsRepo.update).toHaveBeenCalledWith(bound, expect.objectContaining({
      frontmatter: { title: expect.any(String), editable_by: 'console', google_doc: binding },
    }));
    for (const path of rest) {
      expect(t.workingDocsRepo.update).toHaveBeenCalledWith(path, expect.objectContaining({
        frontmatter: { title: expect.any(String), editable_by: 'console' },
      }));
    }
  });

  it('drafts nothing is written to rules, priorities or voice', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect((await t.read())?.status).toBe('delivered');

    const writes = [
      ...t.workingDocsRepo.create.mock.calls.map((c) => c[0].path),
      ...t.workingDocsRepo.update.mock.calls.map((c) => c[0]),
    ];
    expect(writes).toHaveLength(3);
    for (const path of writes) expect(path.startsWith(DIR)).toBe(true);
    expect(t.officeIdentity.update).not.toHaveBeenCalled();

    // Drafting gets the router deps by name, and never a mailbox client.
    const draftDeps = t.draft.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(Object.keys(draftDeps).sort()).toEqual(['bus', 'estimateCost', 'logger', 'modelRegistry', 'modelRouter', 'providerRouter']);
    // It reads what is already established: preferences and the working-hours fact.
    const inputs = t.draft.mock.calls[0]![1];
    expect(inputs).toMatchObject({ workingHours: 'Weekdays 9-5', behavioralPreferences: '- No meetings before 10' });
  });

  it('records the spend of a failed draft before the run fails', async () => {
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      draft: async () => { throw new DraftError('deep-dive draft "working-rules" failed: empty response', 0.7); },
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'failed', spendUsd: 0.7, error: expect.stringContaining('empty response') });
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_failed');
    expect(t.onboardingService.openSession).not.toHaveBeenCalled();
  });

  it('marks failed, notifies deep_dive_failed and notes the open onboarding task on error', async () => {
    const t = setup({ openTask: true, scan: async () => { throw new Error('grant revoked'); } });
    await t.seed();
    await runDeepDive(t.deps, running);
    expect(await t.read()).toMatchObject({ status: 'failed', error: 'grant revoked' });
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_failed');
    expect(t.taskRepo.updateTask).toHaveBeenCalledWith('onb-1', {
      progressNote: 'Deep dive failed: no drafts are coming from it; its Review topics can be declined',
    });
    // The wake is what re-checks onboarding completion, which the running deep dive held.
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'onb-1', agentId: 'coordinator' }));
  });

  it('a failure after some drafts were written names them instead of saying none are coming', async () => {
    const first = ALL_DRAFTS[0]!;
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc(), [first]: { path: first, body: '# d', version: 1 } },
      draft: async () => { throw new DraftError('deep-dive draft "priorities" failed: empty response', 0); },
    });
    const resumed = { ...drafting, backfilled: 2, draftPaths: [first] };
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect((await t.read())?.status).toBe('failed');
    const note = (t.taskRepo.updateTask.mock.calls as unknown as [string, { progressNote: string }][])
      .find(([id]) => id === 'onb-1')![1].progressNote;
    expect(note).toContain(first);
    expect(note).not.toContain('no drafts are coming');
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'onb-1' }));
  });

  it('a Nylas outage (the real scan reads nothing) fails the run with deep_dive_failed', async () => {
    const t = setup({ openTask: true });
    const down = Object.assign(new Error('unavailable'), { statusCode: 503 });
    const deps: RunDeps = {
      ...t.deps,
      scan: undefined,
      sleep: async () => {},
      mailboxes: {
        list: async () => [{ id: 'personal', label: 'personal', address: 'ceo@acme.example.com', isDefault: true, triageStartAt: null }],
        ceoClient: async () => ({ listAllMessages: async () => { throw down; } }),
        calendarClient: async () => ({ listCalendars: async () => { throw down; } }),
      } as never,
    };
    await t.seed();
    await runDeepDive(deps, running);
    expect(await t.read()).toMatchObject({ status: 'failed', error: expect.stringMatching(/read nothing/) });
    expect(t.workingDocsRepo.create).not.toHaveBeenCalled();
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_failed');
  });

  it('marks failed and still tells the operator when no task is open to note it on', async () => {
    const t = setup({ openTask: false, scan: async () => { throw new Error('grant revoked'); } });
    await t.seed();
    await runDeepDive(t.deps, running);
    expect((await t.read())?.status).toBe('failed');
    expect(t.notifyOperator).toHaveBeenCalledWith(null, 'deep_dive_failed');
    expect(t.taskRepo.updateTask).not.toHaveBeenCalled();
    expect(t.scheduler.enqueueTaskWake).not.toHaveBeenCalled();
  });

  it('tells the operator when the task to note the failure on cannot be looked up', async () => {
    const t = setup({ openTask: true, scan: async () => { throw new Error('grant revoked'); } });
    t.taskRepo.listTasks.mockRejectedValue(new Error('db down'));
    await t.seed();
    await runDeepDive(t.deps, running);
    expect((await t.read())?.status).toBe('failed');
    expect(t.notifyOperator).toHaveBeenCalledWith(null, 'deep_dive_failed');
  });

  it('fails with the draft error even when recording its spend fails', async () => {
    const t = setup({
      openTask: true,
      docs: { [SUMMARY_PATH]: summaryDoc() },
      draft: async () => { throw new DraftError('deep-dive draft "working-rules" failed: empty response', 0.7); },
    });
    await t.seed({ ...drafting, backfilled: 2 });
    const set = t.configStore.set;
    let failNext = false;
    t.draft.mockImplementationOnce(async () => {
      failNext = true;
      throw new DraftError('deep-dive draft "working-rules" failed: empty response', 0.7);
    });
    t.configStore.set = async (ns: string, k: string, v: string) => {
      if (failNext) {
        failNext = false;
        throw new Error('config store down');
      }
      return set(ns, k, v);
    };
    await runDeepDive(t.deps, { ...drafting, backfilled: 2 });
    expect(await t.read()).toMatchObject({ status: 'failed', spendUsd: 0, error: expect.stringContaining('empty response') });
  });

  it('a failure of a superseded run leaves the newer run alone', async () => {
    const t = setup({ openTask: true });
    await t.seed();
    const newer: DeepDiveState = { ...running, startedAt: '2026-11-23T11:30:00.000Z', updatedAt: '2026-11-23T11:30:00.000Z' };
    // A newer forced run takes over mid-scan, then this run's scan fails late.
    t.scan.mockImplementation(async () => {
      await writeDeepDiveState(t.configStore, newer);
      throw new Error('late');
    });
    await runDeepDive(t.deps, running);
    expect(t.scan).toHaveBeenCalledTimes(1);
    expect(await t.read()).toEqual(newer);
    expect(t.notifyOperator).not.toHaveBeenCalled();
    expect(t.taskRepo.updateTask).not.toHaveBeenCalled();
  });

  it('stops without writing when the run was superseded during the scan', async () => {
    const t = setup();
    await t.seed();
    t.scan.mockImplementation(async () => {
      await writeDeepDiveState(t.configStore, { ...running, status: 'delivered', startedAt: '2026-11-23T11:30:00.000Z' });
      return emptyScan();
    });
    await runDeepDive(t.deps, running);
    expect(t.workingDocsRepo.create).not.toHaveBeenCalled();
    expect((await t.read())?.status).toBe('delivered');
  });

  it('stops without handing off when the run was superseded during drafting', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    t.draft.mockImplementationOnce(async () => {
      await writeDeepDiveState(t.configStore, { ...running, status: 'scanning', startedAt: '2026-11-23T11:30:00.000Z' });
      return { drafts: { 'working-rules': '# d' }, spendUsd: 0.5 };
    });
    await runDeepDive(t.deps, drafting);
    expect(t.workingDocsRepo.create).not.toHaveBeenCalled();
    expect(t.onboardingService.openSession).not.toHaveBeenCalled();
    expect((await t.read())?.startedAt).toBe('2026-11-23T11:30:00.000Z');
  });

  it('touches updatedAt while the scan runs, so a live run never looks stalled', async () => {
    let clock = NOW;
    const t = setup({ now: () => clock, heartbeatMs: 5 });
    await t.seed();
    t.scan.mockImplementation(async () => {
      clock = new Date(NOW.getTime() + 10 * 60_000);
      await vi.waitFor(() => {
        expect(t.written.some((s) => s.status === 'scanning' && s.updatedAt === clock.toISOString())).toBe(true);
      });
      return emptyScan();
    });
    await runDeepDive(t.deps, running);
    expect((await t.read())?.status).toBe('delivered');
  });

  it('touches updatedAt while a draft is being written', async () => {
    let clock = NOW;
    const t = setup({ openTask: true, now: () => clock, heartbeatMs: 5, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    t.draft.mockImplementationOnce(async () => {
      clock = new Date(NOW.getTime() + 10 * 60_000);
      await vi.waitFor(() => {
        expect(t.written.some((s) => s.status === 'drafting' && s.updatedAt === clock.toISOString())).toBe(true);
      });
      return { drafts: { 'working-rules': '# d' }, spendUsd: 0.5 };
    });
    await runDeepDive(t.deps, drafting);
    expect((await t.read())?.status).toBe('delivered');
  });
});

describe('runDeepDive hand-off: where the drafts news goes (#2862, #2887)', () => {
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
  const onboarding = (over: Partial<OnboardingState> = {}): OnboardingState => ({
    taskId: 'onb-1',
    startedAt: '2026-11-23T10:00:00.000Z',
    route: 'app',
    greetingSentAt: '2026-11-23T10:00:00.000Z',
    followUpsSent: 0,
    lastFollowUpAt: null,
    lastPrincipalTurnAt: null,
    idleNudgeSentAt: null,
    operatorNotified: [],
    ...over,
  });
  const notes = (t: ReturnType<typeof setup>) =>
    (t.taskRepo.updateTask.mock.calls as unknown as Array<[string, { progressNote?: string }]>).map(([id, p]) => [id, p.progressNote]);

  async function handOff(state: OnboardingState, opts: Parameters<typeof setup>[0] = { openTask: true }) {
    const t = setup({ docs: { [SUMMARY_PATH]: summaryDoc() }, ...opts });
    await t.seed(drafting);
    await writeOnboardingState(t.configStore, state);
    await runDeepDive(t.deps, drafting);
    return t;
  }

  it('on the onboarding task, records each batch as ready under the state lock, after its hand-off', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await writeOnboardingState(t.configStore, onboarding({ lastPrincipalTurnAt: minutesAgo(5), lastPrincipalTurnChannel: 'app' }));
    let locked = false;
    t.deps.stateLock = async (fn) => {
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    };
    const set = t.configStore.set;
    const atStamp: Array<{ locked: boolean; deepDive: string | undefined }> = [];
    t.configStore.set = async (ns: string, k: string, v: string) => {
      if (ns === ONBOARDING_NAMESPACE && k === ONBOARDING_STATE_KEY) atStamp.push({ locked, deepDive: (await t.read())?.status });
      return set(ns, k, v);
    };
    await runDeepDive(t.deps, drafting);

    expect(atStamp).toEqual([{ locked: true, deepDive: 'calibrating' }, { locked: true, deepDive: 'delivered' }]);
    expect(await readOnboardingState(t.configStore)).toMatchObject({
      draftsReadyAt: NOW.toISOString(),
      draftsReady: ['working-rules', 'priorities', 'writing-voice'],
      draftsAnnounced: [],
    });
  });

  it.each([
    // #2887: a principal who went quiet is still told where they talk, without waiting for their next turn.
    ['a conversation gone quiet', { lastPrincipalTurnAt: minutesAgo(60), lastPrincipalTurnChannel: 'signal' }, 'signal'],
    // After a call, on the messaging route.
    ['a call that ended', { lastPrincipalTurnAt: minutesAgo(30), lastPrincipalTurnChannel: 'voice' }, 'app'],
  ])('after %s, wakes the coordinator for each batch to tell the principal on their channel', async (_label, over, channel) => {
    const t = await handOff(onboarding(over));
    const tail = draftsMessageNote(channel);
    expect(notes(t)).toEqual([['onb-1', `${FIRST_NOTE} ${tail}`], ['onb-1', `${VOICE_NOTE} ${tail}`]]);
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledTimes(2);
    expect(await readOnboardingState(t.configStore)).toMatchObject({ draftsReadyAt: NOW.toISOString(), draftsWokenAt: NOW.toISOString() });
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
  });

  it.each([
    ['a live voice call', { lastPrincipalTurnAt: minutesAgo(5), lastPrincipalTurnChannel: 'voice' }],
    ['a conversation not started yet', {}],
  ])('during %s, notes the drafts on the onboarding task without waking it', async (_label, over) => {
    const t = await handOff(onboarding(over));
    expect(notes(t)).toEqual([['onb-1', FIRST_NOTE], ['onb-1', VOICE_NOTE]]);
    expect(t.scheduler.enqueueTaskWake).not.toHaveBeenCalled();
    expect(t.scheduler.runTaskWakeEarly).not.toHaveBeenCalled();
    const s = await readOnboardingState(t.configStore);
    expect(s?.draftsReadyAt).toBe(NOW.toISOString());
    expect(s?.draftsWokenAt).toBeNull();
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
  });

  it('the first batch starts the told list afresh; the voice batch adds to what is ready', async () => {
    const earlier = '2026-11-22T12:00:00.000Z';
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await writeOnboardingState(t.configStore, onboarding({
      lastPrincipalTurnAt: minutesAgo(5), lastPrincipalTurnChannel: 'voice',
      draftsReadyAt: earlier, draftsReady: ['working-rules', 'priorities', 'writing-voice'], draftsAnnounced: ['working-rules', 'priorities', 'writing-voice'],
      draftsAnnouncedAt: earlier, draftsWokenAt: earlier,
    }));
    const seen: Array<Partial<OnboardingState> | null> = [];
    t.scheduler.enqueueTaskWake.mockImplementation(async () => ({}));
    t.taskRepo.updateTask.mockImplementation(async () => {
      seen.push(await readOnboardingState(t.configStore));
      return {};
    });
    await runDeepDive(t.deps, drafting);
    expect(seen[0]).toMatchObject({ draftsReady: ['working-rules', 'priorities'], draftsAnnounced: [], draftsAnnouncedAt: null, draftsWokenAt: null });
    expect(seen[1]).toMatchObject({ draftsReady: ['working-rules', 'priorities', 'writing-voice'], draftsAnnounced: [] });
  });

  it('a conversation never started gets the email once the hold runs out (the watcher), not from the hand-off', async () => {
    const t = await handOff(onboarding());
    const s = (await readOnboardingState(t.configStore))!;
    expect(decideDraftsRoute(s, NOW)).toBe('hold');
    expect(decideDraftsRoute(s, new Date(NOW.getTime() + 24 * 3_600_000))).toBe('email');
    expect(DRAFTS_EMAIL_NOTE).toContain('deepDive.pending');
  });

  it('a standalone review task is woken now with the named email note, and onboarding state is left alone', async () => {
    const reviewTopic = (topic: string): Partial<TaskRow> => ({
      id: `topic-${topic}`, parentTaskId: 'onb-1', createdBy: ONBOARDING_CREATED_BY, status: 'done',
      tags: [`onboarding:topic:${topic}`, 'onboarding:session:review'],
    });
    // Onboarding is still open, mid-conversation, but its Review is over: the drafts go on a new task.
    const before = onboarding({ lastPrincipalTurnAt: minutesAgo(5), lastPrincipalTurnChannel: 'app' });
    const t = await handOff(before, {
      openTask: true,
      tasks: [reviewTopic('review-rules'), reviewTopic('review-priorities'), reviewTopic('review-voice')],
    });
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'review-1' });
    // One standalone task for both hand-offs.
    expect(t.taskRepo.createTask).toHaveBeenCalledTimes(1);
    expect(notes(t)).toEqual([
      ['review-1', `${FIRST_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}`],
      ['review-1', `${VOICE_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}`],
    ]);
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'review-1' }));
    expect(await readOnboardingState(t.configStore)).toEqual(before);
  });

  it('a wake that fails after its stamp releases it and tells the operator deep_dive_delivery_failed once', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await writeOnboardingState(t.configStore, onboarding({ lastPrincipalTurnAt: minutesAgo(60), lastPrincipalTurnChannel: 'app' }));
    t.scheduler.enqueueTaskWake.mockRejectedValue(new Error('scheduler down'));
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
    const s = await readOnboardingState(t.configStore);
    // Released, so the watcher's next tick sends the news (and the turn block can offer it).
    expect(s).toMatchObject({ draftsReadyAt: NOW.toISOString(), draftsWokenAt: null, operatorNotified: ['deep_dive_delivery_failed'] });
    expect(decideDraftsRoute(s!, NOW)).toBe('message');
    expect(t.notifyOperator).toHaveBeenCalledTimes(1);
    expect(t.notifyOperator).toHaveBeenCalledWith('onb-1', 'deep_dive_delivery_failed', {});
  });

  it('recording the drafts as ready that fails still notes them and wakes the coordinator to email them by name', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    await t.seed(drafting);
    await writeOnboardingState(t.configStore, onboarding({ lastPrincipalTurnAt: minutesAgo(5), lastPrincipalTurnChannel: 'app' }));
    const set = t.configStore.set;
    t.configStore.set = async (ns: string, k: string, v: string) => {
      if (ns === ONBOARDING_NAMESPACE && k === ONBOARDING_STATE_KEY) throw new Error('store down');
      return set(ns, k, v);
    };
    await runDeepDive(t.deps, drafting);
    expect(await t.read()).toMatchObject({ status: 'delivered', reviewTaskId: 'onb-1' });
    expect(t.taskRepo.updateTask).toHaveBeenCalledWith('onb-1', { progressNote: `${FIRST_NOTE} ${DRAFTS_NAMED_EMAIL_NOTE}` });
    expect(t.scheduler.enqueueTaskWake).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'onb-1' }));
    // The news went out: no delivery notice.
    expect(t.notifyOperator).not.toHaveBeenCalled();
  });
});

describe('DeepDiveService with the real pipeline', () => {
  it('resumeAtBoot resumes a fresh scanning run to delivered', async () => {
    const t = setup();
    await t.seed({ updatedAt: new Date(NOW.getTime() - 60_000).toISOString() });
    const svc = new DeepDiveService({ ...t.deps });
    expect(await svc.resumeAtBoot()).toBe(true);
    await vi.waitFor(async () => {
      expect((await t.read())?.status).toBe('delivered');
    });
    expect(t.scan).toHaveBeenCalledTimes(1);
    // A delivered run is finished: neither boot nor the watcher fires it again.
    expect(await svc.resumeAtBoot()).toBe(false);
    expect(await svc.resumeIfStalled(new Date(NOW.getTime() + 24 * 3_600_000))).toBe(false);
  });
});

describe('runDeepDive voice calibration stage (#2802)', () => {
  const VOICE = `${DIR}writing-voice.md`;
  const FIRST_DOCS = Object.fromEntries(FIRST_DRAFTS.map((p) => [p, { path: p, body: '# d', version: 1 }]));
  const calibratingRun = (over: Partial<DeepDiveState> = {}): DeepDiveState =>
    ({ ...drafting, status: 'calibrating', backfilled: 2, draftPaths: FIRST_DRAFTS, reviewTaskId: 'onb-1', spendUsd: 1, ...over });
  const record = (over: Partial<VoiceCalibrationRecord> = {}): VoiceCalibrationRecord => ({
    status: 'calibrated', reason: 'stopped: no-edits', spendUsd: 2.25, calls: 100, failedCalls: 0, requests: 160, rounds: [], ...over,
  });
  const calibrated = (body: string | null, over: Partial<VoiceCalibrationRecord> = {}) =>
    vi.fn(async (_d: CalibrationDeps, _i: CalibrationInput): Promise<CalibrationResult> => ({ record: record(over), body }));

  it('calibrates the voice draft before storing it, and records the outcome and spend', async () => {
    const calibrate = calibrated('# calibrated voice');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() }, calibrate });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);

    expect(calibrate).toHaveBeenCalledTimes(1);
    expect(calibrate.mock.calls[0]![1]).toMatchObject({ draftBody: '# writing-voice', mailboxIds: running.mailboxIds });
    // Stored once, calibrated: the uncalibrated draft was never written.
    expect(t.workingDocsRepo.create.mock.calls.filter((c) => c[0].path === VOICE).map((c) => c[0].body)).toEqual(['# calibrated voice']);
    expect(t.workingDocsRepo.update).not.toHaveBeenCalledWith(VOICE, expect.anything());
    // 1.5 for the three drafts, 2.25 for the calibration.
    expect(await t.read()).toMatchObject({ status: 'delivered', spendUsd: 3.75, calibration: record(), draftPaths: ALL_DRAFTS });
    // The record is `running` before the calibration spends anything.
    const firstWithCalibration = t.written.find((w) => w.calibration);
    expect(firstWithCalibration?.calibration?.status).toBe('running');
  });

  it('stores the draft as written when calibration fails or changes nothing', async () => {
    for (const calibrate of [calibrated(null, { status: 'failed', reason: 'too-many-failures', spendUsd: 0.4 }), calibrated(null, { status: 'unchanged' })]) {
      const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() }, calibrate });
      await t.seed(drafting);
      await runDeepDive(t.deps, drafting);
      expect(t.docs.get(VOICE)?.body).toBe('# writing-voice');
      expect((await t.read())?.status).toBe('delivered');
    }
  });

  it('a resumed run never re-runs an interrupted calibration: it redrafts the voice and stores it as written', async () => {
    const calibrate = calibrated('# calibrated voice');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS }, calibrate });
    const resumed = calibratingRun({ calibration: record({ status: 'running', spendUsd: 0, calls: 0 }) });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);

    expect(calibrate).not.toHaveBeenCalled();
    expect(t.draft.mock.calls.map((c) => c[2])).toEqual([['writing-voice']]);
    expect(t.docs.get(VOICE)?.body).toBe('# writing-voice');
    expect(await t.read()).toMatchObject({
      status: 'delivered',
      calibration: { status: 'failed', reason: 'interrupted by a restart; not re-run' },
    });
  });

  it('a resumed run whose calibration finished but whose draft was never stored stores a new draft without calibrating', async () => {
    const calibrate = calibrated('# again');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS }, calibrate });
    const resumed = calibratingRun({ calibration: record() });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(calibrate).not.toHaveBeenCalled();
    expect(t.docs.get(VOICE)?.body).toBe('# writing-voice');
    expect(await t.read()).toMatchObject({ status: 'delivered', calibration: record() });
  });

  it('a resumed run skips a voice draft it already stored', async () => {
    const calibrate = calibrated('# again');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS, [VOICE]: { path: VOICE, body: '# calibrated voice', version: 2 } }, calibrate });
    const resumed = calibratingRun({ draftPaths: ALL_DRAFTS, calibration: record() });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(calibrate).not.toHaveBeenCalled();
    expect(t.draft).not.toHaveBeenCalled();
    expect(t.docs.get(VOICE)?.body).toBe('# calibrated voice');
    expect((await t.read())?.status).toBe('delivered');
  });

  it('a voice draft stored before the calibration step existed is calibrated before the hand-off, without redrafting', async () => {
    const calibrate = calibrated('# calibrated voice');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS, [VOICE]: { path: VOICE, body: '# old draft', version: 1 } }, calibrate });
    const resumed = calibratingRun({ draftPaths: ALL_DRAFTS });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(t.draft).not.toHaveBeenCalled();
    expect(calibrate).toHaveBeenCalledTimes(1);
    expect(calibrate.mock.calls[0]![1]).toMatchObject({ draftBody: '# old draft' });
    expect(t.docs.get(VOICE)?.body).toBe('# calibrated voice');
    expect(await t.read()).toMatchObject({ status: 'delivered', calibration: record() });
  });

  it('a stored voice draft the principal edits during calibration keeps their edit, and is still handed off', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS, [VOICE]: { path: VOICE, body: '# old draft', version: 1 } } });
    const calibrate = vi.fn(async (): Promise<CalibrationResult> => {
      t.docs.set(VOICE, { path: VOICE, body: '# their edit', version: 2 });
      return { record: record(), body: '# calibrated voice' };
    });
    t.deps.calibrate = calibrate;
    const resumed = calibratingRun({ draftPaths: ALL_DRAFTS });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(calibrate).toHaveBeenCalledTimes(1);
    expect(t.docs.get(VOICE)?.body).toBe('# their edit');
    expect((await t.read())?.status).toBe('delivered');
  });

  it('a stored voice draft whose calibrated write fails is kept as written, and still handed off', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS, [VOICE]: { path: VOICE, body: '# old draft', version: 1 } } });
    t.deps.calibrate = vi.fn(async (): Promise<CalibrationResult> => ({ record: record(), body: '# calibrated voice' }));
    vi.spyOn(t.deps.workingDocsRepo, 'update').mockRejectedValueOnce(new Error('db down'));
    const resumed = calibratingRun({ draftPaths: ALL_DRAFTS });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(t.docs.get(VOICE)?.body).toBe('# old draft');
    expect((await t.read())?.status).toBe('delivered');
  });

  it('a stored voice draft whose calibration was interrupted is marked failed, kept as written, and handed off', async () => {
    const calibrate = calibrated('# again');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS, [VOICE]: { path: VOICE, body: '# old draft', version: 1 } }, calibrate });
    const resumed = calibratingRun({ draftPaths: ALL_DRAFTS, calibration: record({ status: 'running', spendUsd: 0, calls: 0 }) });
    await t.seed(resumed);
    await runDeepDive(t.deps, resumed);
    expect(calibrate).not.toHaveBeenCalled();
    expect(t.docs.get(VOICE)?.body).toBe('# old draft');
    expect(await t.read()).toMatchObject({ status: 'delivered', calibration: { status: 'failed' } });
  });

  it('an overlapping attempt that finds the calibration already claimed does not calibrate again', async () => {
    const calibrate = calibrated('# again');
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc(), ...FIRST_DOCS }, calibrate });
    const resumed = calibratingRun();
    await t.seed(resumed);
    // The other attempt claims the calibration just after this one recorded its voice draft's spend, before its own claim.
    let drafted = false;
    t.draft.mockImplementationOnce(async () => {
      drafted = true;
      return { drafts: { 'writing-voice': '# writing-voice' }, spendUsd: 0.5 };
    });
    const set = t.configStore.set;
    t.configStore.set = async (ns: string, k: string, v: string) => {
      const out = await set(ns, k, v);
      if (drafted && k === 'deep_dive') {
        drafted = false;
        await set(ns, k, JSON.stringify({ ...JSON.parse(v), calibration: record({ status: 'running', spendUsd: 0, calls: 0 }) }));
      }
      return out;
    };
    await runDeepDive(t.deps, resumed);

    expect(calibrate).not.toHaveBeenCalled();
    // The losing attempt stops: the claiming attempt owns the voice and its hand-off.
    expect(t.docs.has(VOICE)).toBe(false);
    expect(t.onboardingService.openSession).not.toHaveBeenCalled();
    expect(await t.read()).toMatchObject({ status: 'calibrating', calibration: { status: 'running', spendUsd: 0 } });
  });

  it('a superseded run does not write its calibrated draft', async () => {
    const t = setup({ openTask: true, docs: { [SUMMARY_PATH]: summaryDoc() } });
    t.deps.calibrate = vi.fn(async () => {
      // A forced re-run starts while this one calibrates.
      await writeDeepDiveState(t.configStore, { ...running, startedAt: '2026-11-23T11:59:00.000Z' });
      return { record: record(), body: '# calibrated voice' };
    });
    await t.seed(drafting);
    await runDeepDive(t.deps, drafting);
    // Nothing of the voice is stored, and only the first hand-off (before the calibration) happened.
    expect(t.docs.has(VOICE)).toBe(false);
    expect(t.onboardingService.openSession).toHaveBeenCalledTimes(1);
    expect(t.taskRepo.updateTask).toHaveBeenCalledTimes(1);
  });
});
