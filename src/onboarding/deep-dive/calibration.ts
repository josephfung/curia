// calibration.ts — the one-time writing-voice calibration with shadow replies (#2802).
//
// Started once per install, when the deep-dive Review's writing-voice topic closes as done, which
// is after the reviewed guide was imported into the executive profile (DeepDiveService.startCalibration).
// The run:
//   1. reads the stored history summary (principal addresses, the voice sample's ids);
//   2. gathers replied-to emails from the voice sample's era (calibration-gather.ts) and picks the
//      sample, spread across reply types (calibration-sample.ts). Too few replies skips the run;
//   3. runs the rounds (calibration-loop.ts): shadow replies on the standard tier with the tier's
//      reasoning setting, as triage drafts; edits and judgements on the powerful tier;
//   4. stores every shadow pair in the voice-learn diff format (CALIBRATION_PAIRS_PATH);
//   5. when a round was kept, queues the kept edits as the voice proposal (the #2801 shape, the slot
//      voice-learn uses) and notifies the principal with side-by-side examples. `approve voice`
//      applies the edits through resolve-learning-digest; `dismiss voice` leaves the guide as it is.
//      Nothing here writes the profile.
//
// Every model call publishes llm.call; the run's spend, calls and outcome are kept in the
// calibration state and logged in one summary line. A run cut off by a restart is marked failed at
// the next boot and never re-run, so a crash cannot turn into repeated paid runs.
import type { EventBus } from '../../bus/bus.js';
import type { LLMProvider } from '../../agents/llm/provider.js';
import type { ModelRouter } from '../../agents/llm/model-router.js';
import type { ModelRegistry } from '../../agents/llm/model-registry.js';
import type { WorkingDocsRepo } from '../../db/working-docs-repo.js';
import type { ExecutiveProfileService } from '../../executive/service.js';
import type { Logger } from '../../logger.js';
import type { ConfigStore } from '../../memory/config-store.js';
import type { PrincipalMailboxes } from '../../principal-mailboxes/service.js';
import { formatDiffBlock } from '../../executive/voice-diffs.js';
import { parseVoiceGuideEdits } from '../../executive/voice-guide-edits.js';
import { writeVoiceProposal } from '../../executive/voice-proposal.js';
import { ONBOARDING_NAMESPACE, type OnboardingStateLock } from '../state.js';
import { gatherCalibrationCases, type GatherDeps, type GatherResult } from './calibration-gather.js';
import {
  CalibrationAborted,
  runCalibrationRounds,
  type LoopDeps,
  type LoopResult,
  type ShadowPair,
  type StopReason,
} from './calibration-loop.js';
import {
  buildCalibrationEditsPrompt,
  buildJudgePrompt,
  buildShadowReplyPrompt,
  parseJudgeVerdict,
  withGuide,
} from './calibration-prompts.js';
import { buildCalibrationProposalNotification } from './calibration-notify.js';
import { pickCalibrationSample, splitHoldout } from './calibration-sample.js';
import { publishLlmCall, type DraftDeps } from './draft.js';
import {
  CALIBRATION_DRAFT_MAX_TOKENS,
  CALIBRATION_HOLDOUT_SIZE,
  CALIBRATION_MAX_FAILED_CALLS,
  CALIBRATION_MIN_LEARN,
  CALIBRATION_REVIEW_MAX_TOKENS,
  CALIBRATION_SAMPLE_SIZE,
} from './limits.js';
import { CALIBRATION_PAIRS_PATH } from './paths.js';
import { parseStoredSummary, SUMMARY_PATH, writeConsoleOnlyDoc } from './run.js';
import { readDeepDiveState } from './state.js';

export const CALIBRATION_KEY = 'deep_dive_voice_calibration';
/** agentId on the llm.call events the calibration publishes. */
export const CALIBRATION_AGENT_ID = 'system:onboarding-voice-calibration';
const PAIRS_DOC_TYPE = 'voice-calibration-pairs';

export type CalibrationStatus = 'running' | 'proposed' | 'no-change' | 'skipped' | 'failed';
const STATUSES: readonly CalibrationStatus[] = ['running', 'proposed', 'no-change', 'skipped', 'failed'];

export type CalibrationState = {
  status: CalibrationStatus;
  startedAt: string;
  updatedAt: string;
  /** Why it was skipped or failed, or the loop's stop reason. */
  reason: string | null;
  spendUsd: number;
  calls: number;
  failedCalls: number;
  requests: number;
  rounds: Array<{ round: number; edits: number; wins: number; losses: number; noVotes: number; kept: boolean }>;
};

export interface CalibrationDeps {
  configStore: Pick<ConfigStore, 'get' | 'set'>;
  stateLock: OnboardingStateLock;
  mailboxes: Pick<PrincipalMailboxes, 'list' | 'ceoClient'>;
  workingDocsRepo: Pick<WorkingDocsRepo, 'read' | 'create' | 'update'>;
  providerRouter: LLMProvider;
  modelRouter: ModelRouter;
  bus: EventBus;
  estimateCost: DraftDeps['estimateCost'];
  modelRegistry: ModelRegistry;
  /** The guide under calibration. Absent when the service failed to start: the run is skipped. */
  executiveProfile?: Pick<ExecutiveProfileService, 'get'>;
  /** Sends the principal the proposal (a learning_proposal notification); false when not delivered. */
  notifyPrincipal?: (notification: { subject: string; body: string }) => Promise<boolean>;
  logger: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** The mail read. Overridable in tests. */
  gather?: typeof gatherCalibrationCases;
  /** The rounds. Overridable in tests. */
  rounds?: typeof runCalibrationRounds;
}

const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);

/** Read the calibration state. Missing → null; malformed → warn and null. */
export async function readCalibrationState(store: Pick<ConfigStore, 'get'>, logger?: Logger): Promise<CalibrationState | null> {
  const raw = await store.get(ONBOARDING_NAMESPACE, CALIBRATION_KEY);
  if (raw === null) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null;
    const ok =
      typeof o === 'object' && o !== null &&
      typeof o.status === 'string' && (STATUSES as readonly string[]).includes(o.status) &&
      typeof o.startedAt === 'string' && typeof o.updatedAt === 'string' &&
      (o.reason === null || typeof o.reason === 'string') &&
      isCount(o.spendUsd) && isCount(o.calls) && isCount(o.failedCalls) && isCount(o.requests) &&
      Array.isArray(o.rounds);
    if (!ok) throw new Error('voice calibration state has an unexpected shape');
    // Shape checked above.
    return o as unknown as CalibrationState;
  } catch (err) {
    // A malformed record reads as absent with a warning, like the deep-dive state. A missing
    // record lets a calibration start, so a garbled one could allow a second paid run; that needs
    // someone to garble the console-only config by hand, and is logged here when it happens.
    logger?.warn({ err }, 'voice calibration: state is malformed, treating as absent');
    return null;
  }
}

export async function writeCalibrationState(store: Pick<ConfigStore, 'set'>, s: CalibrationState): Promise<void> {
  const { stored } = await store.set(ONBOARDING_NAMESPACE, CALIBRATION_KEY, JSON.stringify(s));
  if (!stored) throw new Error('voice calibration: the config store rejected the state write');
}

/** A fresh running state. */
export function newCalibrationState(at: string): CalibrationState {
  return { status: 'running', startedAt: at, updatedAt: at, reason: null, spendUsd: 0, calls: 0, failedCalls: 0, requests: 0, rounds: [] };
}

/** Finish the run that started at `startedAt`, only while it is still running. Returns false when it was not. */
export async function finishCalibration(
  deps: Pick<CalibrationDeps, 'configStore' | 'stateLock' | 'logger'>,
  startedAt: string,
  change: (s: CalibrationState) => CalibrationState,
): Promise<boolean> {
  return deps.stateLock(async () => {
    const current = await readCalibrationState(deps.configStore, deps.logger);
    if (current === null || current.startedAt !== startedAt || current.status !== 'running') return false;
    await writeCalibrationState(deps.configStore, change(current));
    return true;
  });
}

/** Model-call bookkeeping for one run. */
interface Ledger {
  calls: number;
  failedCalls: number;
  spendUsd: number;
}

/**
 * One model call: `tier` resolved as an agent turn resolves it (model and reasoning), llm.call
 * published, spend added. Returns the text, or null on a failed, empty or (by `parse`) unreadable
 * reply, which counts toward CALIBRATION_MAX_FAILED_CALLS; past that it throws CalibrationAborted.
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

/** The outcome a finished run records. */
type Outcome = { status: Exclude<CalibrationStatus, 'running'>; reason: string | null };

/**
 * The run. Never throws: every failure is recorded in the state (failed) and logged. `startedAt`
 * names the running state DeepDiveService.startCalibration wrote.
 */
export async function runVoiceCalibration(deps: CalibrationDeps, startedAt: string): Promise<void> {
  const { logger } = deps;
  const now = deps.now ?? (() => new Date());
  const ledger: Ledger = { calls: 0, failedCalls: 0, spendUsd: 0 };
  let requests = 0;
  // Assigned inside calibrate(); typed wide so the summary below reads it after the call.
  let loop = null as LoopResult | null;
  let outcome: Outcome;
  try {
    outcome = await calibrate();
  } catch (err) {
    logger.error({ err, startedAt }, 'voice calibration: run failed');
    outcome = { status: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }

  logger.info(
    {
      startedAt,
      outcome: outcome.status,
      reason: outcome.reason,
      rounds: loop?.rounds.length ?? 0,
      keptRounds: loop?.rounds.filter((r) => r.kept).length ?? 0,
      edits: loop?.edits.length ?? 0,
      calls: ledger.calls,
      failedCalls: ledger.failedCalls,
      spendUsd: ledger.spendUsd,
      requests,
    },
    'voice calibration: finished',
  );
  try {
    const written = await finishCalibration(deps, startedAt, (s) => ({
      ...s,
      status: outcome.status,
      reason: outcome.reason,
      updatedAt: now().toISOString(),
      spendUsd: ledger.spendUsd,
      calls: ledger.calls,
      failedCalls: ledger.failedCalls,
      requests,
      rounds: (loop?.rounds ?? []).map((r) => ({ round: r.round, edits: r.edits.length, wins: r.wins, losses: r.losses, noVotes: r.noVotes, kept: r.kept })),
    }));
    if (!written) logger.warn({ startedAt }, 'voice calibration: the run was no longer running; outcome not recorded');
  } catch (err) {
    logger.error({ err, startedAt, outcome: outcome.status }, 'voice calibration: could not record the outcome');
  }

  async function calibrate(): Promise<Outcome> {
    const profileService = deps.executiveProfile;
    // A wiring failure, not a property of the mailbox: recorded as failed, before any spend.
    if (!profileService) return { status: 'failed', reason: 'the executive profile service is unavailable' };
    const stored = await deps.workingDocsRepo.read(SUMMARY_PATH);
    if (stored === null) return skipped('no stored history summary');
    const summary = parseStoredSummary(stored.body);
    const deepDive = await readDeepDiveState(deps.configStore, logger);
    const mailboxIds = deepDive?.mailboxIds ?? (await deps.mailboxes.list()).map((m) => m.id);

    const gatherDeps: GatherDeps = {
      mailboxes: deps.mailboxes,
      logger,
      now: now(),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    };
    const gathered: GatherResult = await (deps.gather ?? gatherCalibrationCases)(gatherDeps, {
      mailboxIds,
      principalAddresses: summary.principalAddresses,
      voiceSampleIds: summary.voiceSample.map((v) => v.messageId),
    });
    requests = gathered.requests;
    const sample = pickCalibrationSample(gathered.pool, CALIBRATION_SAMPLE_SIZE);
    const needed = CALIBRATION_HOLDOUT_SIZE + CALIBRATION_MIN_LEARN;
    if (sample.length < needed) {
      // A read cut short by Nylas errors or caps does not show the mailbox lacks replies: failed, not skipped.
      if (gathered.truncated) {
        logger.warn({ sample: sample.length, needed, era: gathered.era, dropped: gathered.dropped }, 'voice calibration: the mail read was cut short; too few replies');
        return { status: 'failed', reason: `the mail read was cut short (Nylas errors or caps): ${sample.length} replies, need ${needed}` };
      }
      return skipped(`too few replied-to emails from the voice sample's era: ${sample.length}, need ${needed}`, {
        era: gathered.era,
        truncated: gathered.truncated,
      });
    }
    const { learn, heldBack } = splitHoldout(sample, CALIBRATION_HOLDOUT_SIZE);
    const profile = profileService.get();
    const startGuide = profile.writingVoice.guide ?? '';
    // Fail closed on spend: with no guide in the profile (the import did not happen), there is
    // nothing to calibrate.
    if (startGuide.trim() === '') return skipped('no writing-voice guide in the profile');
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
    loop = await (deps.rounds ?? runCalibrationRounds)(loopDeps, startGuide, learn, heldBack);

    try {
      await writeConsoleOnlyDoc(deps, CALIBRATION_PAIRS_PATH, PAIRS_DOC_TYPE, 'Voice calibration pairs', pairsDocBody(loop.pairs));
    } catch (err) {
      // The pairs are a record of the run, not its result: the proposal still goes out.
      logger.error({ err, path: CALIBRATION_PAIRS_PATH }, 'voice calibration: could not store the shadow pairs');
    }

    if (loop.edits.length === 0) {
      // Failures that kept every round from being scored are a failed run, not a guide that tested fine.
      const failedRun = loop.stopReason === 'too-many-failures' || loop.stopReason === 'edits-failed' || loop.stopReason === 'too-few-drafts';
      return { status: failedRun ? 'failed' : 'no-change', reason: loop.stopReason };
    }
    // The principal may have edited the guide while the run went on: edits quoting the old text
    // would be reported stale at approval, so none are proposed.
    if ((profileService.get().writingVoice.guide ?? '') !== startGuide) {
      return { status: 'no-change', reason: 'the guide changed during calibration' };
    }
    const proposed = await writeVoiceProposal(deps.configStore, { status: 'pending', generatedAt: now().toISOString(), edits: loop.edits });
    if (!proposed) return { status: 'failed', reason: 'the config store rejected the voice proposal' };
    await notify(loop);
    return { status: 'proposed', reason: stopNote(loop.stopReason) };
  }

  function skipped(reason: string, fields: Record<string, unknown> = {}): Outcome {
    logger.info({ reason, ...fields }, 'voice calibration: skipped');
    return { status: 'skipped', reason };
  }

  /** Best-effort: the proposal is stored, so a failed notification is logged and the run still succeeds. */
  async function notify(result: LoopResult): Promise<void> {
    if (!deps.notifyPrincipal) {
      logger.warn('voice calibration: no notifier; the proposal is stored but the principal was not told');
      return;
    }
    const notification = buildCalibrationProposalNotification(
      result.edits,
      result.examples.map((e) => ({ subject: e.case.subject, sent: e.case.sentBody, draft: e.draft })),
    );
    try {
      const sent = await deps.notifyPrincipal(notification);
      if (!sent) logger.warn('voice calibration: the proposal notification was not delivered; the proposal is stored');
    } catch (err) {
      logger.error({ err }, 'voice calibration: the proposal notification failed; the proposal is stored');
    }
  }
}

function stopNote(reason: StopReason): string {
  return `stopped: ${reason}`;
}

function countTypes(sample: ReadonlyArray<{ type: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of sample) out[c.type] = (out[c.type] ?? 0) + 1;
  return out;
}
