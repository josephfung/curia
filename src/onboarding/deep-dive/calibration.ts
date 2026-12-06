// calibration.ts — the writing-voice calibration with shadow replies (#2802), a deep-dive stage.
//
// After the three drafts are written and before the hand-off, the writing-voice draft's guide is
// tested against the principal's own replies and refined, so the principal reviews the tested
// guide once, in the deep-dive Review (run.ts calibrateStage). The run:
//   1. takes the draft's guide (the lines under GUIDE_HEADING); a draft without one is skipped;
//   2. gathers replied-to emails from the voice sample's era (calibration-gather.ts) and picks the
//      sample, spread across reply types (calibration-sample.ts). Too few replies skips the run;
//   3. runs the rounds (calibration-loop.ts): shadow replies on the standard tier with the tier's
//      reasoning setting, as triage drafts, with the voice the profile will hold once the guide is
//      imported; edits and judgements on the powerful tier;
//   4. when a round was kept, returns the draft with the calibrated guide and a section on how it
//      was tested (calibration-draft.ts). Nothing here writes the profile: the Review imports it.
//
// It never throws: a failure is returned as a `failed` record, and the deep dive hands off the
// draft as it was. Every model call publishes llm.call; the outcome, calls and spend are returned
// for the run state and logged in one summary line.
import type { EventBus } from '../../bus/bus.js';
import type { LLMProvider } from '../../agents/llm/provider.js';
import type { ModelRouter } from '../../agents/llm/model-router.js';
import type { ModelRegistry } from '../../agents/llm/model-registry.js';
import type { Logger } from '../../logger.js';
import type { PrincipalMailboxes } from '../../principal-mailboxes/service.js';
import { parseVoiceGuideEdits } from '../../writing-style/voice-guide-edits.js';
import { findDraftGuide, renderTestedSection, rewriteDraft, styleForShadow } from './calibration-draft.js';
import { gatherCalibrationCases, type GatherDeps } from './calibration-gather.js';
import {
  CalibrationAborted,
  runCalibrationRounds,
  type LoopDeps,
  type LoopResult,
} from './calibration-loop.js';
import {
  buildCalibrationEditsPrompt,
  buildJudgePrompt,
  buildShadowReplyPrompt,
  parseJudgeVerdict,
} from './calibration-prompts.js';
import { pickCalibrationSample, SHORT_REPLY_TYPES, splitHoldout } from './calibration-sample.js';
import { publishLlmCall, type DraftDeps } from './draft.js';
import type { HistorySummary } from './history-summary.js';
import {
  CALIBRATION_DRAFT_MAX_TOKENS,
  CALIBRATION_HOLDOUT_SIZE,
  CALIBRATION_MAX_FAILED_CALLS,
  CALIBRATION_MIN_LEARN,
  CALIBRATION_MIN_SUBSTANTIVE,
  CALIBRATION_REVIEW_MAX_TOKENS,
  CALIBRATION_SAMPLE_SIZE,
} from './limits.js';
import type { VoiceCalibrationRecord } from './state.js';

/** agentId on the llm.call events the calibration publishes. */
export const CALIBRATION_AGENT_ID = 'system:onboarding-voice-calibration';

export interface CalibrationDeps {
  mailboxes: Pick<PrincipalMailboxes, 'list' | 'ceoClient'>;
  providerRouter: LLMProvider;
  modelRouter: ModelRouter;
  bus: EventBus;
  estimateCost: DraftDeps['estimateCost'];
  modelRegistry: ModelRegistry;
  logger: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** The mail read. Overridable in tests. */
  gather?: typeof gatherCalibrationCases;
  /** The rounds. Overridable in tests. */
  rounds?: typeof runCalibrationRounds;
}

export interface CalibrationInput {
  /** The writing-voice draft as written. */
  draftBody: string;
  summary: HistorySummary;
  mailboxIds: string[];
}

export interface CalibrationResult {
  /** The outcome for the run state; never `running`. */
  record: VoiceCalibrationRecord;
  /** The draft with the calibrated guide and the tested section; null when the draft stays as it was. */
  body: string | null;
}

/** Model-call bookkeeping for one run. */
interface Ledger {
  calls: number;
  failedCalls: number;
  spendUsd: number;
}

/**
 * One model call: `tier` resolved as an agent turn resolves it (model and reasoning), llm.call
 * published, spend added. Returns the parsed text, or null on a failed, empty or (by `parse`)
 * unreadable reply, which counts toward CALIBRATION_MAX_FAILED_CALLS; past that it throws
 * CalibrationAborted, which the loop turns into a stop.
 */
async function callModel<T>(
  deps: CalibrationDeps,
  ledger: Ledger,
  tier: 'standard' | 'powerful',
  prompt: string,
  maxTokens: number,
  parse: (text: string) => T | null,
  what: string,
): Promise<T | null> {
  const failed = (fields: Record<string, unknown>, msg: string): null => {
    ledger.failedCalls++;
    deps.logger.warn({ what, tier, failedCalls: ledger.failedCalls, ...fields }, msg);
    if (ledger.failedCalls > CALIBRATION_MAX_FAILED_CALLS) {
      throw new CalibrationAborted(`voice calibration: ${ledger.failedCalls} model calls failed`);
    }
    return null;
  };
  const resolved = deps.modelRouter.resolve(tier);
  const start = Date.now();
  ledger.calls++;
  let response: Awaited<ReturnType<LLMProvider['chat']>>;
  try {
    response = await deps.providerRouter.chat({
      model: resolved.model,
      messages: [{ role: 'user', content: prompt }],
      options: { max_tokens: maxTokens, ...(resolved.reasoning ? { reasoning: resolved.reasoning } : {}) },
    });
  } catch (err) {
    return failed({ err, model: resolved.model }, 'voice calibration: model call threw');
  }
  if (response.type !== 'text') {
    const reason = response.type === 'error' ? response.error.message : `non-text response (${response.type})`;
    return failed({ model: resolved.model, reason }, 'voice calibration: model call failed');
  }
  const costUsd = deps.estimateCost(response.provenance.actualModel, response.usage, deps.logger);
  ledger.spendUsd += costUsd;
  await publishLlmCall(deps, response, prompt, Date.now() - start, costUsd, CALIBRATION_AGENT_ID);
  if (response.content.trim() === '') return failed({ model: resolved.model, costUsd }, 'voice calibration: model returned nothing');
  const parsed = parse(response.content);
  if (parsed === null) return failed({ model: resolved.model, chars: response.content.length }, 'voice calibration: model reply was unreadable');
  return parsed;
}

/** Stop reasons caused by failures rather than by the evidence: the run failed, it did not test the guide. */
const FAILURE_STOPS: ReadonlySet<string> = new Set(['too-many-failures', 'edits-failed', 'too-few-drafts', 'too-few-judgements']);

/** Calibrate the writing-voice draft. Never throws. */
export async function calibrateVoiceDraft(deps: CalibrationDeps, input: CalibrationInput): Promise<CalibrationResult> {
  const { logger } = deps;
  const now = deps.now ?? (() => new Date());
  const ledger: Ledger = { calls: 0, failedCalls: 0, spendUsd: 0 };
  let requests = 0;
  // Assigned inside calibrate(); typed wide so the summary below reads it after the call.
  let loop = null as LoopResult | null;

  type Outcome = { status: Exclude<VoiceCalibrationRecord['status'], 'running'>; reason: string | null; body: string | null };
  let outcome: Outcome;
  try {
    outcome = await calibrate();
  } catch (err) {
    logger.error({ err }, 'voice calibration: run failed; the writing-voice draft is handed off as written');
    outcome = { status: 'failed', reason: err instanceof Error ? err.message : String(err), body: null };
  }

  const record: VoiceCalibrationRecord = {
    status: outcome.status,
    reason: outcome.reason,
    spendUsd: ledger.spendUsd,
    calls: ledger.calls,
    failedCalls: ledger.failedCalls,
    requests,
    rounds: (loop?.rounds ?? []).map((r) => ({ round: r.round, edits: r.edits.length, wins: r.wins, losses: r.losses, ties: r.ties, noVotes: r.noVotes, kept: r.kept })),
  };
  logger.info(
    {
      outcome: record.status,
      reason: record.reason,
      rounds: record.rounds.length,
      keptRounds: record.rounds.filter((r) => r.kept).length,
      edits: record.rounds.filter((r) => r.kept).reduce((n, r) => n + r.edits, 0),
      calls: record.calls,
      failedCalls: record.failedCalls,
      spendUsd: record.spendUsd,
      requests,
    },
    'voice calibration: finished',
  );
  return { record, body: outcome.body };

  async function calibrate(): Promise<Outcome> {
    const parts = findDraftGuide(input.draftBody);
    if (parts === null) {
      logger.warn('voice calibration: the writing-voice draft has no guide section');
      return skipped('the writing-voice draft has no guide section');
    }
    if (parts.guide === '') return skipped('the writing-voice draft\'s guide is empty');
    // The Review imports the guide only up to the next heading, and the rounds refuse a candidate
    // holding one, so a guide with a sub-heading could never be kept: skip before any spend.
    if (parts.guide.split('\n').some((l) => /^#{1,6}\s/.test(l.trim()))) {
      return skipped('the writing-voice draft\'s guide holds a heading, which the Review import cannot keep');
    }

    const gatherDeps: GatherDeps = {
      mailboxes: deps.mailboxes,
      logger,
      now: now(),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    };
    const gathered = await (deps.gather ?? gatherCalibrationCases)(gatherDeps, {
      mailboxIds: input.mailboxIds,
      principalAddresses: input.summary.principalAddresses,
      voiceSampleIds: input.summary.voiceSample.map((v) => v.messageId),
    });
    requests = gathered.requests;
    // #2887: a sample of mostly acknowledgements and scheduling replies cannot show how the
    // principal writes, and testing a guide on it costs most of the deep dive's time and spend.
    // Checked on the whole pool, before the sample caps the short types. Declines are short too.
    const substantive = gathered.pool.filter((c) => c.type !== 'decline' && !SHORT_REPLY_TYPES.includes(c.type)).length;
    if (substantive < CALIBRATION_MIN_SUBSTANTIVE) {
      const why = `${substantive} substantive or other replies, need ${CALIBRATION_MIN_SUBSTANTIVE}`;
      // A read cut short by Nylas errors or caps does not show the mailbox lacks them: failed, not skipped.
      if (gathered.truncated) {
        logger.warn({ types: countTypes(gathered.pool), era: gathered.era }, 'voice calibration: the mail read was cut short; too few substantive replies');
        return { status: 'failed', reason: `the mail read was cut short (Nylas errors or caps): ${why}`, body: null };
      }
      return skipped(`mostly short or formulaic replies: ${why}`, { types: countTypes(gathered.pool) });
    }
    const sample = pickCalibrationSample(gathered.pool, CALIBRATION_SAMPLE_SIZE);
    const needed = CALIBRATION_HOLDOUT_SIZE + CALIBRATION_MIN_LEARN;
    if (sample.length < needed) {
      // A read cut short by Nylas errors or caps does not show the mailbox lacks replies: failed, not skipped.
      if (gathered.truncated) {
        logger.warn({ sample: sample.length, needed, era: gathered.era, dropped: gathered.dropped }, 'voice calibration: the mail read was cut short; too few replies');
        return { status: 'failed', reason: `the mail read was cut short (Nylas errors or caps): ${sample.length} replies, need ${needed}`, body: null };
      }
      return skipped(`too few replied-to emails from the voice sample's era: ${sample.length}, need ${needed}`, { era: gathered.era });
    }
    const { learn, heldBack } = splitHoldout(sample, CALIBRATION_HOLDOUT_SIZE);
    // The shadow replies see the writing style document the Review import will write, with the guide under test.
    logger.info(
      { era: gathered.era, sample: sample.length, learn: learn.length, heldBack: heldBack.length, types: countTypes(sample) },
      'voice calibration: sample picked',
    );

    const loopDeps: LoopDeps = {
      logger,
      draft: (c, guide) =>
        callModel(deps, ledger, 'standard', buildShadowReplyPrompt(styleForShadow(input.draftBody, guide), c.received), CALIBRATION_DRAFT_MAX_TOKENS, (t) => t.trim(), 'shadow reply'),
      proposeEdits: (guide, cases) =>
        callModel(deps, ledger, 'powerful', buildCalibrationEditsPrompt(guide, cases), CALIBRATION_REVIEW_MAX_TOKENS, parseVoiceGuideEdits, 'guide edits'),
      judge: (c, a, b) =>
        callModel(deps, ledger, 'powerful', buildJudgePrompt(c.received, c.sentBody, a, b), CALIBRATION_REVIEW_MAX_TOKENS, parseJudgeVerdict, 'judgement'),
    };
    loop = await (deps.rounds ?? runCalibrationRounds)(loopDeps, parts.guide, learn, heldBack);

    if (!loop.rounds.some((r) => r.kept)) {
      // Failures that kept every round from being scored are a failed run, not a guide that tested fine.
      return { status: FAILURE_STOPS.has(loop.stopReason) ? 'failed' : 'unchanged', reason: loop.stopReason, body: null };
    }
    const kept = loop.rounds.filter((r) => r.kept);
    const lastKept = kept[kept.length - 1]!;
    const tested = renderTestedSection(
      { sample: sample.length, heldBack: heldBack.length, keptRounds: kept.length, wins: lastKept.wins, losses: lastKept.losses, ties: lastKept.ties, oldest: gathered.era === 'oldest' },
      loop.examples.map((e) => ({ subject: e.case.subject, sent: e.case.sentBody, draft: e.draft })),
    );
    return { status: 'calibrated', reason: `stopped: ${loop.stopReason}`, body: rewriteDraft(parts, loop.guide, tested) };
  }

  function skipped(reason: string, fields: Record<string, unknown> = {}): Outcome {
    logger.info({ reason, ...fields }, 'voice calibration: skipped');
    return { status: 'skipped', reason, body: null };
  }
}

function countTypes(sample: ReadonlyArray<{ type: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of sample) out[c.type] = (out[c.type] ?? 0) + 1;
  return out;
}
