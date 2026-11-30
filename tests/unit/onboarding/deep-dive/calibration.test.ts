import { describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../../src/logger.js';
import { ModelRegistry } from '../../../../src/agents/llm/model-registry.js';
import { ModelRouter } from '../../../../src/agents/llm/model-router.js';
import { createEstimateCostUsd } from '../../../../src/agents/llm/pricing.js';
import type { EventBus } from '../../../../src/bus/bus.js';
import type { LLMProvider, LLMResponse } from '../../../../src/agents/llm/provider.js';
import type { ExecutiveProfile } from '../../../../src/executive/types.js';
import { parsePendingDiffs } from '../../../../skills/_shared/voice-learn-logic.js';
import {
  CALIBRATION_AGENT_ID,
  calibrateVoiceDraft,
  type CalibrationDeps,
} from '../../../../src/onboarding/deep-dive/calibration.js';
import { findDraftGuide, TESTED_HEADING } from '../../../../src/onboarding/deep-dive/calibration-draft.js';
import type { GatherResult } from '../../../../src/onboarding/deep-dive/calibration-gather.js';
import { CALL_CONCURRENCY } from '../../../../src/onboarding/deep-dive/calibration-loop.js';
import type { CalibrationCase } from '../../../../src/onboarding/deep-dive/calibration-sample.js';
import type { HistorySummary } from '../../../../src/onboarding/deep-dive/history-summary.js';
import { CALIBRATION_MAX_FAILED_CALLS } from '../../../../src/onboarding/deep-dive/limits.js';
import { CALIBRATION_PAIRS_PATH } from '../../../../src/onboarding/deep-dive/paths.js';
import { CHECK_WITH_YOU_HEADING, DRAFT_PREAMBLE, GUIDE_HEADING } from '../../../../src/onboarding/deep-dive/prompts.js';

const STANDARD = 'claude-sonnet-4-6';
const POWERFUL = 'claude-opus-4-6';
const NEW_RULE = '- Skip the greeting';
const USAGE = { inputTokens: 100_000, outputTokens: 1_000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };

const draftWith = (guide: string): string =>
  [DRAFT_PREAMBLE, '', GUIDE_HEADING, '', guide, '', '## Sample replies', '', 'Thanks.', '', CHECK_WITH_YOU_HEADING, '', 'Nothing to check.', ''].join('\n');
const DRAFT = draftWith('- Keep it short');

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

const SUMMARY = {
  principalAddresses: ['ceo@acme.example.com'],
  voiceSample: [{ messageId: 'v1', to: 'x@ext.example.com', subject: 'Re: a', body: 'Thanks.' }],
} as unknown as HistorySummary;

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
  noProfile?: boolean;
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

  const docs = new Map<string, { body: string; version: number; frontmatter?: Record<string, unknown> }>();
  const workingDocsRepo = {
    read: vi.fn(async (path: string) => docs.get(path) ?? null),
    create: vi.fn(async (d: { path: string; body: string; frontmatter: Record<string, unknown> }) =>
      void docs.set(d.path, { body: d.body, version: 1, frontmatter: d.frontmatter })),
    update: vi.fn(async (path: string, d: { body: string }) => {
      docs.set(path, { body: d.body, version: 2 });
      return { ok: true };
    }),
  };
  // The profile's own guide is not what is tested: the draft's is.
  const executiveProfile = {
    get: (): ExecutiveProfile => ({
      writingVoice: { tone: ['direct'], formality: 40, patterns: [], vocabulary: { prefer: [], avoid: [] }, signOff: 'Best', guide: '- An older guide' },
    }),
  };
  const pool = over.pool ?? Array.from({ length: 50 }, (_, i) => makeCase(i));
  const gatherResult: GatherResult = { pool, era: 'pre-cutoff', requests: 160, listed: 400, truncated: over.truncated ?? false, dropped: {} };
  const gather = vi.fn(over.gather ?? (async () => gatherResult));

  const deps: CalibrationDeps = {
    mailboxes: { list: async () => [{ id: 'mb1' }] as never, ceoClient: async () => ({}) as never },
    workingDocsRepo: workingDocsRepo as never,
    providerRouter: { id: 'fake', chat } as unknown as LLMProvider,
    modelRouter,
    bus,
    estimateCost: createEstimateCostUsd(modelRegistry),
    modelRegistry,
    ...(over.noProfile ? {} : { executiveProfile }),
    logger,
    now: () => new Date('2026-11-30T11:00:00.000Z'),
    gather,
  };
  const run = (draftBody = DRAFT) => calibrateVoiceDraft(deps, { draftBody, summary: SUMMARY, mailboxIds: ['mb1'] });
  const summaryLine = () => info.mock.calls.find((c) => c[1] === 'voice calibration: finished')?.[0] as Record<string, unknown> | undefined;
  return { run, chat, published, docs, gather, summaryLine };
}

describe('calibrateVoiceDraft', () => {
  it('returns the draft with the calibrated guide and how it was tested, and records the spend', async () => {
    const t = setup();
    const { record, body } = await t.run();

    expect(record).toMatchObject({ status: 'calibrated', reason: 'stopped: no-edits', failedCalls: 0, requests: 160 });
    expect(record.rounds).toEqual([{ round: 1, edits: 1, wins: 15, losses: 0, noVotes: 0, kept: true }]);
    expect(findDraftGuide(body!)!.guide).toBe(`- Keep it short\n${NEW_RULE}`);
    expect(body).toContain(TESTED_HEADING);
    expect(body).toContain('15 times out of 15');
    expect(body).toContain('### Example 3:');
    expect(body).toContain('Curia\'s draft with this guide:\n\n> SKIP draft');
    expect(body!.indexOf(TESTED_HEADING)).toBeLessThan(body!.indexOf(CHECK_WITH_YOU_HEADING));

    // Drafts on the standard tier, edits and judgements on the powerful tier.
    const models = t.chat.mock.calls.map(([req]) => req.model);
    expect(models.filter((m) => m === STANDARD)).toHaveLength(35 + 15 + 15 + 35);
    expect(models.filter((m) => m === POWERFUL)).toHaveLength(2 + 15);

    // Every call published llm.call, and the recorded spend is their sum.
    expect(t.published).toHaveLength(t.chat.mock.calls.length);
    expect(t.published.every((e) => (e.payload as { agentId: string }).agentId === CALIBRATION_AGENT_ID)).toBe(true);
    const spend = t.published.reduce((sum, e) => sum + ((e.payload as { estimatedCostUsd: number }).estimatedCostUsd), 0);
    expect(spend).toBeGreaterThan(0);
    expect(record.spendUsd).toBeCloseTo(spend, 10);
    expect(record.calls).toBe(t.chat.mock.calls.length);
    expect(t.summaryLine()).toMatchObject({ outcome: 'calibrated', spendUsd: record.spendUsd, calls: record.calls });
  });

  it('writes the shadow replies with the draft\'s guide, not the profile\'s', async () => {
    const t = setup();
    await t.run();
    const firstDraft = t.chat.mock.calls[0]![0].messages[0]!.content as string;
    expect(firstDraft).toContain('Keep it short');
    expect(firstDraft).not.toContain('An older guide');
  });

  it('stores every shadow pair, console-only, in the voice-learn diff format', async () => {
    const t = setup();
    await t.run();
    const doc = t.docs.get(CALIBRATION_PAIRS_PATH)!;
    expect(doc.frontmatter).toMatchObject({ editable_by: 'console' });
    expect(doc.body.match(/^## Diff — draft calibration-r\d-(learn|current|candidate) ↔ sent re\d+$/gm)).toHaveLength(100);
    expect(doc.body).toContain('### Draft\n\nHELLO draft\n\n### Sent\n\nDone 0.');
    // parsePendingDiffs reads the format; it drops these fixtures' pairs as total rewrites (no shared
    // words), so give the drafts words in common with the replies first.
    expect(parsePendingDiffs(doc.body.replace(/HELLO draft|SKIP draft/g, 'Done 0. thanks'))).not.toHaveLength(0);
  });

  it('leaves the draft as it was when no round beats its guide', async () => {
    const t = setup({ chat: scripted({ judge: 'hello' }) });
    const { record, body } = await t.run();
    expect(record).toMatchObject({ status: 'unchanged', reason: 'not-better' });
    expect(body).toBeNull();
  });

  it('skips without a model call when there are too few replies', async () => {
    const t = setup({ pool: Array.from({ length: 29 }, (_, i) => makeCase(i)) });
    const { record, body } = await t.run();
    expect(record).toMatchObject({ status: 'skipped', spendUsd: 0, calls: 0 });
    expect(record.reason).toContain('too few replied-to emails');
    expect(body).toBeNull();
    expect(t.chat).not.toHaveBeenCalled();
  });

  it('records a read cut short by Nylas as failed, not as too few replies', async () => {
    const t = setup({ pool: Array.from({ length: 10 }, (_, i) => makeCase(i)), truncated: true });
    const { record } = await t.run();
    expect(record.status).toBe('failed');
    expect(record.reason).toContain('cut short');
    expect(t.chat).not.toHaveBeenCalled();
  });

  it('runs with the minimum: the 15 held back plus 15 to learn from', async () => {
    const t = setup({ pool: Array.from({ length: 30 }, (_, i) => makeCase(i)) });
    expect((await t.run()).record.status).toBe('calibrated');
  });

  it('skips a draft with no guide section, or an empty one, before reading mail', async () => {
    const t = setup();
    expect((await t.run('# Writing voice\n\n- Keep it short\n')).record).toMatchObject({ status: 'skipped', reason: 'the writing-voice draft has no guide section' });
    expect((await t.run(draftWith(''))).record).toMatchObject({ status: 'skipped', reason: 'the writing-voice draft\'s guide is empty' });
    expect(t.gather).not.toHaveBeenCalled();
  });

  it('fails without the executive profile service, before reading mail', async () => {
    const t = setup({ noProfile: true });
    expect((await t.run()).record).toMatchObject({ status: 'failed', reason: 'the executive profile service is unavailable' });
    expect(t.gather).not.toHaveBeenCalled();
  });

  it('stops after too many failed calls, spending no more, and records it as failed', async () => {
    const failing = { type: 'error', error: { type: 'provider', message: 'down' } } as unknown as LLMResponse;
    const t = setup({ chat: scripted({ draft: () => failing }) });
    const { record, body } = await t.run();
    expect(record).toMatchObject({ status: 'failed', reason: 'too-many-failures' });
    // No call starts after the limit is crossed; only the ones already in flight (CALL_CONCURRENCY) finish.
    expect(record.failedCalls).toBeGreaterThan(CALIBRATION_MAX_FAILED_CALLS);
    expect(t.chat.mock.calls.length).toBeLessThanOrEqual(CALIBRATION_MAX_FAILED_CALLS + CALL_CONCURRENCY);
    expect(record.calls).toBe(t.chat.mock.calls.length);
    expect(body).toBeNull();
  });

  it('counts unreadable judgements as failed calls', async () => {
    const t = setup({ chat: scripted({ judge: 'garbage' }) });
    const { record } = await t.run();
    expect(record).toMatchObject({ status: 'failed', reason: 'too-many-failures' });
  });

  it('returns a failure, never throws, when the mail read fails', async () => {
    const t = setup({ gather: async () => { throw new Error('unauthorized'); } });
    expect(await t.run()).toEqual({
      record: expect.objectContaining({ status: 'failed', reason: 'unauthorized', calls: 0 }),
      body: null,
    });
  });
});
