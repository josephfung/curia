import { describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../../src/logger.js';
import { ModelRegistry } from '../../../../src/agents/llm/model-registry.js';
import { ModelRouter } from '../../../../src/agents/llm/model-router.js';
import { createEstimateCostUsd } from '../../../../src/agents/llm/pricing.js';
import type { EventBus } from '../../../../src/bus/bus.js';
import type { LLMProvider, LLMResponse } from '../../../../src/agents/llm/provider.js';
import type { ExecutiveProfile } from '../../../../src/executive/types.js';
import { LEARNING_STATE_NAMESPACE, VOICE_PROPOSAL_KEY } from '../../../../src/executive/voice-proposal.js';
import { parsePendingDiffs } from '../../../../skills/_shared/voice-learn-logic.js';
import {
  CALIBRATION_AGENT_ID,
  newCalibrationState,
  readCalibrationState,
  runVoiceCalibration,
  writeCalibrationState,
  type CalibrationDeps,
} from '../../../../src/onboarding/deep-dive/calibration.js';
import { CALL_CONCURRENCY } from '../../../../src/onboarding/deep-dive/calibration-loop.js';
import type { GatherResult } from '../../../../src/onboarding/deep-dive/calibration-gather.js';
import type { CalibrationCase } from '../../../../src/onboarding/deep-dive/calibration-sample.js';
import { CALIBRATION_MAX_FAILED_CALLS } from '../../../../src/onboarding/deep-dive/limits.js';
import { CALIBRATION_PAIRS_PATH } from '../../../../src/onboarding/deep-dive/paths.js';
import { SUMMARY_PATH } from '../../../../src/onboarding/deep-dive/run.js';

const STANDARD = 'claude-sonnet-4-6';
const POWERFUL = 'claude-opus-4-6';
const STARTED = '2026-11-30T10:00:00.000Z';
const START_GUIDE = '- Keep it short';
const NEW_RULE = '- Skip the greeting';
const USAGE = { inputTokens: 100_000, outputTokens: 1_000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };

function makeCase(i: number): CalibrationCase {
  return {
    messageId: `re${i}`,
    threadId: `t${i}`,
    mailboxId: 'mb1',
    sentAt: '2022-06-01T00:00:00.000Z',
    subject: `Re: Topic ${i}`,
    recipients: [`p${i}@ext.example.com`],
    received: { messageId: `in${i}`, from: `p${i}@ext.example.com`, subject: `Topic ${i}`, body: `Question ${i}?` },
    sentBody: `Done ${i}.`,
    type: i % 2 === 0 ? 'acknowledgement' : 'scheduling',
  };
}

function summaryDoc(): string {
  const summary = {
    version: 1,
    generatedAt: '2026-11-23T00:00:00.000Z',
    window: { from: '2026-08-25T00:00:00.000Z', to: '2026-11-23T00:00:00.000Z' },
    coverage: { messagesRead: 1, eventsRead: 0, requests: 1, rateLimited: 0, errors: 0, truncated: false },
    principalAddresses: ['ceo@acme.example.com'],
    correspondents: [],
    unopened: [],
    handedOff: [],
    recurringMeetings: [],
    meetingShape: { medianMinutes: 0, bufferMinutesMedian: 0, keptClearBlocks: [], declinedOrMoved: 0, evidence: {} },
    timeSpent: [],
    voiceSample: [{ messageId: 'v1', to: 'x@ext.example.com', subject: 'Re: a', body: 'Thanks.' }],
  };
  return '```json\n' + JSON.stringify(summary, null, 2) + '\n```\n';
}

type Chat = (prompt: string) => string | LLMResponse;

/**
 * A model that answers by prompt: shadow replies say SKIP when the voice profile holds NEW_RULE
 * (else HELLO), the edits call proposes `edits` in turn, and the judge picks per `judge`.
 */
function scripted(opts: { edits?: unknown[]; judge?: 'skip' | 'hello' | 'garbage'; draft?: (prompt: string) => string | LLMResponse }): Chat {
  const edits = [...(opts.edits ?? [{ edits: [{ current: null, proposed: NEW_RULE, evidence: 'most replies skip it' }] }, { edits: [] }])];
  return (prompt) => {
    if (prompt.includes('<voice_profile_json>')) {
      return opts.draft ? opts.draft(prompt) : prompt.includes('Skip the greeting') ? 'SKIP draft' : 'HELLO draft';
    }
    if (prompt.includes('<cases_json>')) return JSON.stringify(edits.shift() ?? { edits: [] });
    if (opts.judge === 'garbage') return 'I cannot decide';
    const a = /<draft_a_json>(.*)<\/draft_a_json>/.exec(prompt)![1]!;
    const want = opts.judge === 'hello' ? 'HELLO' : 'SKIP';
    return JSON.stringify({ closer: a.includes(want) ? 'A' : 'B' });
  };
}

function setup(over: {
  chat?: Chat;
  pool?: CalibrationCase[];
  gather?: CalibrationDeps['gather'];
  truncated?: boolean;
  startGuide?: string;
  guideAfter?: string;
  summary?: string | null;
} = {}) {
  const logger = createSilentLogger();
  const info = vi.spyOn(logger, 'info');
  const modelRegistry = new ModelRegistry(logger);
  const modelRouter = new ModelRouter(
    { tiers: { fast: { model: 'claude-haiku-4-5' }, standard: { model: STANDARD }, powerful: { model: POWERFUL } }, default_tier: 'standard' },
    modelRegistry,
    logger,
  );
  const chatFn = over.chat ?? scripted({});
  const chat = vi.fn(async (req: { model: string; messages: Array<{ content: unknown }> }): Promise<LLMResponse> => {
    const answer = chatFn(req.messages[0]!.content as string);
    if (typeof answer !== 'string') return answer;
    return { type: 'text', content: answer, usage: USAGE, provenance: { requestedModel: req.model, actualModel: req.model, providerRequestId: 'r' } };
  });
  const published: Array<Record<string, unknown>> = [];
  const bus = { publish: vi.fn(async (_layer: string, event: Record<string, unknown>) => void published.push(event)) } as unknown as EventBus;

  const data = new Map<string, string>();
  const configStore = {
    get: async (ns: string, k: string) => data.get(`${ns}/${k}`) ?? null,
    set: async (ns: string, k: string, v: string) => {
      data.set(`${ns}/${k}`, v);
      return { stored: true, action: 'created' as const };
    },
  };
  const docs = new Map<string, { body: string; version: number }>();
  if (over.summary !== null) docs.set(SUMMARY_PATH, { body: over.summary ?? summaryDoc(), version: 1 });
  const workingDocsRepo = {
    read: vi.fn(async (path: string) => docs.get(path) ?? null),
    create: vi.fn(async (d: { path: string; body: string }) => void docs.set(d.path, { body: d.body, version: 1 })),
    update: vi.fn(async (path: string, d: { body: string }) => {
      docs.set(path, { body: d.body, version: 2 });
      return { ok: true };
    }),
  };

  let reads = 0;
  const profile = (guide: string): ExecutiveProfile => ({
    writingVoice: { tone: ['direct'], formality: 40, patterns: [], vocabulary: { prefer: [], avoid: [] }, signOff: 'Best', guide },
  });
  const executiveProfile = {
    // The first read is the start guide; later reads see `guideAfter` when set (an edit mid-run).
    get: () => profile(reads++ === 0 || over.guideAfter === undefined ? (over.startGuide ?? START_GUIDE) : over.guideAfter),
  };
  const notifyPrincipal = vi.fn(async (_n: { subject: string; body: string }) => true);
  const pool = over.pool ?? Array.from({ length: 50 }, (_, i) => makeCase(i));
  const gatherResult: GatherResult = { pool, era: 'pre-cutoff', requests: 160, listed: 400, truncated: over.truncated ?? false, dropped: {} };
  const gather = vi.fn(over.gather ?? (async () => gatherResult));

  const deps: CalibrationDeps = {
    configStore,
    stateLock: (fn) => fn(),
    mailboxes: { list: async () => [{ id: 'mb1' }] as never, ceoClient: async () => ({}) as never },
    workingDocsRepo: workingDocsRepo as never,
    providerRouter: { id: 'fake', chat } as unknown as LLMProvider,
    modelRouter,
    bus,
    estimateCost: createEstimateCostUsd(modelRegistry),
    modelRegistry,
    executiveProfile,
    notifyPrincipal,
    logger,
    now: () => new Date('2026-11-30T11:00:00.000Z'),
    gather,
  };
  const run = async () => {
    await writeCalibrationState(configStore, newCalibrationState(STARTED));
    await runVoiceCalibration(deps, STARTED);
    return readCalibrationState(configStore);
  };
  const proposal = () => {
    const raw = data.get(`${LEARNING_STATE_NAMESPACE}/${VOICE_PROPOSAL_KEY}`);
    return raw === undefined ? null : JSON.parse(raw);
  };
  const summaryLine = () => info.mock.calls.find((c) => c[1] === 'voice calibration: finished')?.[0] as Record<string, unknown> | undefined;
  return { run, chat, published, notifyPrincipal, proposal, docs, gather, summaryLine };
}

describe('runVoiceCalibration', () => {
  it('proposes the kept edits, tells the principal with side-by-sides, and records the spend', async () => {
    const t = setup();
    const state = await t.run();

    expect(state).toMatchObject({ status: 'proposed', reason: 'stopped: no-edits', failedCalls: 0, requests: 160 });
    expect(state!.rounds).toEqual([{ round: 1, edits: 1, wins: 15, losses: 0, noVotes: 0, kept: true }]);
    expect(t.proposal()).toMatchObject({ status: 'pending', edits: [{ current: null, proposed: NEW_RULE, evidence: 'most replies skip it' }] });

    expect(t.notifyPrincipal).toHaveBeenCalledTimes(1);
    const { body } = t.notifyPrincipal.mock.calls[0]![0] as { body: string };
    expect(body).toContain('1. New rule: - Skip the greeting');
    expect(body).toContain('Example 3:');
    expect(body).toContain('My draft with the updated guide:\n> SKIP draft');

    // Drafts on the standard tier, edits and judgements on the powerful tier.
    const models = t.chat.mock.calls.map(([req]) => req.model);
    expect(models.filter((m) => m === STANDARD)).toHaveLength(35 + 15 + 15 + 35);
    expect(models.filter((m) => m === POWERFUL)).toHaveLength(2 + 15);

    // Every call published llm.call, and the recorded spend is their sum.
    expect(t.published).toHaveLength(t.chat.mock.calls.length);
    expect(t.published.every((e) => (e.payload as { agentId: string }).agentId === CALIBRATION_AGENT_ID)).toBe(true);
    const spend = t.published.reduce((sum, e) => sum + ((e.payload as { estimatedCostUsd: number }).estimatedCostUsd), 0);
    expect(spend).toBeGreaterThan(0);
    expect(state!.spendUsd).toBeCloseTo(spend, 10);
    expect(state!.calls).toBe(t.chat.mock.calls.length);
    expect(t.summaryLine()).toMatchObject({ outcome: 'proposed', spendUsd: state!.spendUsd, calls: state!.calls });
  });

  it('stores every shadow pair in the voice-learn diff format', async () => {
    const t = setup();
    await t.run();
    const doc = t.docs.get(CALIBRATION_PAIRS_PATH)!.body;
    expect(doc.match(/^## Diff — draft calibration-r\d-(learn|current|candidate) ↔ sent re\d+$/gm)).toHaveLength(100);
    // parsePendingDiffs reads the format; it drops these fixtures' pairs as total rewrites (no shared
    // words), so give the drafts words in common with the replies first.
    expect(doc).toContain('### Draft\n\nHELLO draft\n\n### Sent\n\nDone 0.');
    expect(parsePendingDiffs(doc.replace(/HELLO draft|SKIP draft/g, 'Done 0. thanks'))).not.toHaveLength(0);
  });

  it('proposes nothing when no round beats the guide', async () => {
    const t = setup({ chat: scripted({ judge: 'hello' }) });
    const state = await t.run();
    expect(state).toMatchObject({ status: 'no-change', reason: 'not-better' });
    expect(t.proposal()).toBeNull();
    expect(t.notifyPrincipal).not.toHaveBeenCalled();
  });

  it('skips without a model call when there are too few replies', async () => {
    const t = setup({ pool: Array.from({ length: 29 }, (_, i) => makeCase(i)) });
    const state = await t.run();
    expect(state).toMatchObject({ status: 'skipped', spendUsd: 0, calls: 0 });
    expect(state!.reason).toContain('too few replied-to emails');
    expect(t.chat).not.toHaveBeenCalled();
  });

  it('records a read cut short by Nylas as failed, not as too few replies', async () => {
    const t = setup({ pool: Array.from({ length: 10 }, (_, i) => makeCase(i)), truncated: true });
    const state = await t.run();
    expect(state!.status).toBe('failed');
    expect(state!.reason).toContain('cut short');
    expect(t.chat).not.toHaveBeenCalled();
  });

  it('skips without spending when the profile has no guide', async () => {
    const t = setup({ startGuide: '  ' });
    expect(await t.run()).toMatchObject({ status: 'skipped', reason: 'no writing-voice guide in the profile', calls: 0 });
    expect(t.chat).not.toHaveBeenCalled();
  });

  it('runs with the minimum: the 15 held back plus 15 to learn from', async () => {
    const t = setup({ pool: Array.from({ length: 30 }, (_, i) => makeCase(i)) });
    const state = await t.run();
    expect(state!.status).toBe('proposed');
  });

  it('skips when there is no stored summary', async () => {
    const t = setup({ summary: null });
    expect(await t.run()).toMatchObject({ status: 'skipped', reason: 'no stored history summary' });
    expect(t.gather).not.toHaveBeenCalled();
  });

  it('stops after too many failed calls, spending no more', async () => {
    const failing: LLMResponse = { type: 'error', error: { type: 'provider', message: 'down' } } as unknown as LLMResponse;
    const t = setup({ chat: scripted({ draft: () => failing }) });
    const state = await t.run();
    expect(state).toMatchObject({ status: 'failed', reason: 'too-many-failures' });
    // No call starts after the limit is crossed; only the ones already in flight (CALL_CONCURRENCY) finish.
    expect(state!.failedCalls).toBeGreaterThan(CALIBRATION_MAX_FAILED_CALLS);
    expect(t.chat.mock.calls.length).toBeLessThanOrEqual(CALIBRATION_MAX_FAILED_CALLS + CALL_CONCURRENCY);
    expect(state!.calls).toBe(t.chat.mock.calls.length);
    expect(t.proposal()).toBeNull();
  });

  it('counts unreadable judgements as no votes, and keeps no round on them', async () => {
    const t = setup({ chat: scripted({ judge: 'garbage' }) });
    const state = await t.run();
    expect(state).toMatchObject({ status: 'failed', reason: 'too-many-failures' });
    expect(state!.failedCalls).toBeGreaterThan(CALIBRATION_MAX_FAILED_CALLS);
  });

  it('proposes nothing when the guide changed during the run', async () => {
    const t = setup({ guideAfter: '- Something the principal wrote' });
    const state = await t.run();
    expect(state).toMatchObject({ status: 'no-change', reason: 'the guide changed during calibration' });
    expect(t.proposal()).toBeNull();
  });

  it('records a failure when the mail read fails', async () => {
    const t = setup({ gather: async () => { throw new Error('unauthorized'); } });
    expect(await t.run()).toMatchObject({ status: 'failed', reason: 'unauthorized', calls: 0 });
  });

  it('still succeeds when the notification is not delivered', async () => {
    const t = setup();
    t.notifyPrincipal.mockResolvedValueOnce(false);
    expect((await t.run())!.status).toBe('proposed');
    expect(t.proposal()).not.toBeNull();
  });
});
