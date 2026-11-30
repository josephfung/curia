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
//   4. stores every shadow pair in the voice-learn diff format (CALIBRATION_PAIRS_PATH);
//   5. when a round was kept, returns the draft with the calibrated guide and a section on how it
//      was tested (calibration-draft.ts). Nothing here writes the profile: the Review imports it.
//
// It never throws: a failure is returned as a `failed` record, and the deep dive hands off the
// draft as it was. Every model call publishes llm.call; the outcome, calls and spend are returned
// for the run state and logged in one summary line.
import type { EventBus } from '../../bus/bus.js';
import type { LLMProvider } from '../../agents/llm/provider.js';
import type { ModelRouter } from '../../agents/llm/model-router.js';
import type { ModelRegistry } from '../../agents/llm/model-registry.js';
import type { WorkingDocsRepo } from '../../db/working-docs-repo.js';
import type { ExecutiveProfileService } from '../../executive/service.js';
import type { Logger } from '../../logger.js';
import { EDITABLE_BY_CONSOLE, EDITABLE_BY_KEY } from '../../memory/console-only-docs.js';
import type { PrincipalMailboxes } from '../../principal-mailboxes/service.js';
import { formatDiffBlock } from '../../executive/voice-diffs.js';
import { parseVoiceGuideEdits } from '../../executive/voice-guide-edits.js';
import { findDraftGuide, renderTestedSection, rewriteDraft } from './calibration-draft.js';
import { gatherCalibrationCases, type GatherDeps } from './calibration-gather.js';
import {
  CalibrationAborted,
  runCalibrationRounds,
  type LoopDeps,
  type LoopResult,
  type ShadowPair,
} from './calibration-loop.js';
import {
  buildCalibrationEditsPrompt,
  buildJudgePrompt,
  buildShadowReplyPrompt,
  parseJudgeVerdict,
  withGuide,
} from './calibration-prompts.js';
import { pickCalibrationSample, splitHoldout } from './calibration-sample.js';
import { publishLlmCall, type DraftDeps } from './draft.js';
import type { HistorySummary } from './history-summary.js';
import {
  CALIBRATION_DRAFT_MAX_TOKENS,
  CALIBRATION_HOLDOUT_SIZE,
  CALIBRATION_MAX_FAILED_CALLS,
  CALIBRATION_MIN_LEARN,
  CALIBRATION_REVIEW_MAX_TOKENS,
  CALIBRATION_SAMPLE_SIZE,
} from './limits.js';
import { CALIBRATION_PAIRS_PATH } from './paths.js';
import type { VoiceCalibrationRecord } from './state.js';

/** agentId on the llm.call events the calibration publishes. */
export const CALIBRATION_AGENT_ID = 'system:onboarding-voice-calibration';
const PAIRS_DOC_TYPE = 'voice-calibration-pairs';

export interface CalibrationDeps {
  mailboxes: Pick<PrincipalMailboxes, 'list' | 'ceoClient'>;
  workingDocsRepo: Pick<WorkingDocsRepo, 'read' | 'create' | 'update'>;
  providerRouter: LLMProvider;
  modelRouter: ModelRouter;
  bus: EventBus;
  estimateCost: DraftDeps['estimateCost'];
  modelRegistry: ModelRegistry;
  /** The rest of the voice the shadow replies are written in. Absent when the service failed to start: the run fails. */
  executiveProfile?: Pick<ExecutiveProfileService, 'get'>;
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

/** The pairs doc: every shadow reply against what was sent, in the voice-learn diff format. */
export function pairsDocBody(pairs: readonly ShadowPair[]): string {
  return (
    'Shadow replies from the onboarding writing-voice calibration (#2802), each against the reply the principal sent. ' +
    'Draft ids name the round and the guide: learn (the round\'s starting guide), current and candidate (held-back drafts).\n' +
    pairs
      .map((p) =>
        formatDiffBlock(
          {
            messageId: p.case.messageId,
            draftId: `calibration-r${p.round}-${p.role}`,
            threadId: p.case.threadId,
            draftBody: p.draft,
            sentSubject: p.case.subject,
            sentRecipients: p.case.recipients,
            sentAt: p.case.sentAt,
          },
          p.case.sentBody,
          p.case.mailboxId,
        ),
      )
      .join('')
  );
}

/** Stop reasons caused by failures rather than by the evidence: the run failed, it did not test the guide. */
const FAILURE_STOPS: ReadonlySet<string> = new Set(['too-many-failures', 'edits-failed', 'too-few-drafts']);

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
    rounds: (loop?.rounds ?? []).map((r) => ({ round: r.round, edits: r.edits.length, wins: r.wins, losses: r.losses, noVotes: r.noVotes, kept: r.kept })),
  };
  logger.info(
    {
      outcome: record.status,
      reason: record.reason,
      rounds: record.rounds.length,
      keptRounds: record.rounds.filter((r) => r.kept).length,
      edits: loop?.edits.length ?? 0,
      calls: record.calls,
      failedCalls: record.failedCalls,
      spendUsd: record.spendUsd,
      requests,
    },
    'voice calibration: finished',
  );
  return { record, body: outcome.body };

  async function calibrate(): Promise<Outcome> {
    const profileService = deps.executiveProfile;
    // A wiring failure, not a property of the mailbox: failed, before any spend.
    if (!profileService) return { status: 'failed', reason: 'the executive profile service is unavailable', body: null };
    const parts = findDraftGuide(input.draftBody);
    if (parts === null) {
      logger.warn('voice calibration: the writing-voice draft has no guide section');
      return skipped('the writing-voice draft has no guide section');
    }
    if (parts.guide === '') return skipped('the writing-voice draft\'s guide is empty');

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
    // The shadow replies see the voice the profile will hold once the Review imports this guide.
    const profile = profileService.get();
    logger.info(
      { era: gathered.era, sample: sample.length, learn: learn.length, heldBack: heldBack.length, types: countTypes(sample) },
      'voice calibration: sample picked',
    );

    const loopDeps: LoopDeps = {
      logger,
      draft: (c, guide) =>
        callModel(deps, ledger, 'standard', buildShadowReplyPrompt(withGuide(profile, guide), c.received), CALIBRATION_DRAFT_MAX_TOKENS, (t) => t.trim(), 'shadow reply'),
      proposeEdits: (guide, cases) =>
        callModel(deps, ledger, 'powerful', buildCalibrationEditsPrompt(guide, cases), CALIBRATION_REVIEW_MAX_TOKENS, parseVoiceGuideEdits, 'guide edits'),
      judge: (c, a, b) =>
        callModel(deps, ledger, 'powerful', buildJudgePrompt(c.received, c.sentBody, a, b), CALIBRATION_REVIEW_MAX_TOKENS, parseJudgeVerdict, 'judgement'),
    };
    loop = await (deps.rounds ?? runCalibrationRounds)(loopDeps, parts.guide, learn, heldBack);
    await storePairs(loop.pairs);

    if (loop.edits.length === 0) {
      // Failures that kept every round from being scored are a failed run, not a guide that tested fine.
      return { status: FAILURE_STOPS.has(loop.stopReason) ? 'failed' : 'unchanged', reason: loop.stopReason, body: null };
    }
    const kept = loop.rounds.filter((r) => r.kept);
    const lastKept = kept[kept.length - 1]!;
    const tested = renderTestedSection(
      { sample: sample.length, heldBack: heldBack.length, keptRounds: kept.length, wins: lastKept.wins, judged: lastKept.wins + lastKept.losses },
      loop.examples.map((e) => ({ subject: e.case.subject, sent: e.case.sentBody, draft: e.draft })),
    );
    return { status: 'calibrated', reason: `stopped: ${loop.stopReason}`, body: rewriteDraft(parts, loop.guide, tested) };
  }

  /** Best-effort: the pairs are a record of the run, not its result; a failed write is logged and the run goes on. */
  async function storePairs(pairs: readonly ShadowPair[]): Promise<void> {
    try {
      // Console-only, like the summary and the drafts: no agent's doc-write may rewrite it.
      const frontmatter = { title: 'Voice calibration pairs', [EDITABLE_BY_KEY]: EDITABLE_BY_CONSOLE };
      const body = pairsDocBody(pairs);
      const existing = await deps.workingDocsRepo.read(CALIBRATION_PAIRS_PATH);
      if (existing === null) {
        await deps.workingDocsRepo.create({ path: CALIBRATION_PAIRS_PATH, type: PAIRS_DOC_TYPE, frontmatter, body, taskId: null });
        return;
      }
      const written = await deps.workingDocsRepo.update(CALIBRATION_PAIRS_PATH, {
        type: PAIRS_DOC_TYPE,
        frontmatter,
        body,
        taskId: null,
        expectedVersion: existing.version,
      });
      if (!written.ok) logger.error({ path: CALIBRATION_PAIRS_PATH }, 'voice calibration: the shadow pairs doc changed while it was being replaced; not stored');
    } catch (err) {
      logger.error({ err, path: CALIBRATION_PAIRS_PATH }, 'voice calibration: could not store the shadow pairs');
    }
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
