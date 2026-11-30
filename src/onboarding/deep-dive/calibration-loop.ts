// calibration-loop.ts — the writing-voice calibration rounds (#2802). No I/O of its own: the model
// calls come in through LoopDeps, so the round logic is tested without a model.
//
// Every candidate guide is the start guide with an edit list applied (applyVoiceGuideEdits), the
// same list the principal is later asked to approve. A round's new edits are composed onto the
// edits already kept, so what the held-back set scores is exactly what approving would write.
//
// Each round, up to CALIBRATION_MAX_ROUNDS:
//   1. Shadow replies to the learning set with the current guide.
//   2. One edits call over (draft, sent) for those cases (the email answered is left out). Edits that change nothing in
//      the current guide, or quote text it does not hold, are dropped, as voice-learn drops them.
//   3. Shadow replies to the held-back set with the candidate guide. The current guide's held-back
//      drafts are reused from the round that kept it (round 1 writes them).
//   4. A blind judge per held-back case: A and B alternate between the guides by case and round.
//   5. Kept only when the candidate wins more judgements than it loses, with at least
//      MIN_JUDGED_FRACTION of the held-back set judged. Otherwise the loop stops.
// No edits, unusable edits, or too few learning drafts also stop it. Held-back cases never reach
// the edits call.
import type { Logger } from '../../logger.js';
import { applyVoiceGuideEdits, type VoiceGuideEdit } from '../../executive/voice-guide-edits.js';
import type { CalibrationCase } from './calibration-sample.js';
import type { EditsCase } from './calibration-prompts.js';
import { CALIBRATION_EXAMPLES, CALIBRATION_MAX_ROUNDS } from './limits.js';

/** A held-back round needs at least this share of its cases judged (both drafts written, a readable verdict). */
export const MIN_JUDGED_FRACTION = 2 / 3;
/** Model calls in flight at once. */
export const CALL_CONCURRENCY = 4;

/** Thrown by a LoopDeps call when the run has had too many failed calls: the loop stops and keeps what it has. */
export class CalibrationAborted extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalibrationAborted';
  }
}

export interface LoopDeps {
  /** A shadow reply to `c` written with `guide`; null when the call failed. */
  draft(c: CalibrationCase, guide: string): Promise<string | null>;
  /** Edits to `guide` from the learning cases; null when the call failed or its reply was not an edit list. */
  proposeEdits(guide: string, cases: EditsCase[]): Promise<VoiceGuideEdit[] | null>;
  /** Which draft is closer to what was sent; null when the call failed or its verdict was unreadable. */
  judge(c: CalibrationCase, a: string, b: string): Promise<'A' | 'B' | null>;
  logger: Logger;
}

export type StopReason =
  | 'max-rounds'
  | 'not-better'
  | 'no-edits'
  | 'edits-failed'
  | 'edits-unmatched'
  | 'too-few-drafts'
  | 'too-many-failures';

export interface RoundResult {
  round: number;
  /** This round's new edits, against the guide it started from. */
  edits: VoiceGuideEdit[];
  wins: number;
  losses: number;
  /** Held-back cases with no verdict: a draft or the judgement failed. */
  noVotes: number;
  kept: boolean;
}

/** One shadow reply written during the run, for pair storage. */
export interface ShadowPair {
  round: number;
  /** learn: a learning-set draft with the round's starting guide; current / candidate: a held-back draft. */
  role: 'learn' | 'current' | 'candidate';
  case: CalibrationCase;
  draft: string;
}

export interface CalibrationExample {
  case: CalibrationCase;
  /** The held-back draft with the kept guide. */
  draft: string;
  /** Whether the judge picked it over the draft with the guide before it. */
  preferred: boolean;
}

export interface LoopResult {
  /** The kept edits against the start guide; empty when no round was kept. */
  edits: VoiceGuideEdit[];
  /** The start guide with `edits` applied. */
  guide: string;
  rounds: RoundResult[];
  stopReason: StopReason;
  /** Up to CALIBRATION_EXAMPLES held-back side-by-sides from the last kept round, preferred ones first. */
  examples: CalibrationExample[];
  pairs: ShadowPair[];
}

/** Run `fn` over `items`, CALL_CONCURRENCY at a time, results in item order. The first rejection stops new calls and is rethrown. */
async function mapLimit<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CALL_CONCURRENCY, items.length) }, worker));
  const rejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (rejected) throw rejected.reason;
  return results;
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * `added` composed onto `kept`, all against the start guide. An added edit whose `current` is a line
 * a kept edit wrote rewrites that kept edit (A→B then B→C is A→C; a rule added then removed drops
 * out; A→B then B→A drops out). Any other added edit joins the list.
 */
export function composeEdits(kept: readonly VoiceGuideEdit[], added: readonly VoiceGuideEdit[]): VoiceGuideEdit[] {
  const out = kept.map((e) => ({ ...e }));
  for (const e of added) {
    const i = e.current === null ? -1 : out.findIndex((k) => k.proposed !== null && collapse(k.proposed) === collapse(e.current!));
    if (i === -1) {
      out.push({ ...e });
      continue;
    }
    const prior = out[i]!;
    const merged: VoiceGuideEdit = { current: prior.current, proposed: e.proposed, evidence: `${prior.evidence}; ${e.evidence}` };
    const noop =
      (merged.current === null && merged.proposed === null) ||
      (merged.current !== null && merged.proposed !== null && collapse(merged.current) === collapse(merged.proposed));
    if (noop) out.splice(i, 1);
    else out[i] = merged;
  }
  return out;
}

export async function runCalibrationRounds(
  deps: LoopDeps,
  startGuide: string,
  learn: readonly CalibrationCase[],
  heldBack: readonly CalibrationCase[],
): Promise<LoopResult> {
  const { logger } = deps;
  let kept: VoiceGuideEdit[] = [];
  let guide = startGuide;
  /** Held-back drafts with the current guide, by case index; null where the draft failed. */
  let currentHeldBack: Array<string | null> | null = null;
  const rounds: RoundResult[] = [];
  const pairs: ShadowPair[] = [];
  let examples: CalibrationExample[] = [];
  let stopReason: StopReason = 'max-rounds';

  const record = (round: number, role: ShadowPair['role'], cases: readonly CalibrationCase[], drafts: Array<string | null>): void => {
    drafts.forEach((draft, i) => {
      if (draft !== null) pairs.push({ round, role, case: cases[i]!, draft });
    });
  };

  try {
    for (let round = 1; round <= CALIBRATION_MAX_ROUNDS; round++) {
      // 1. Learning drafts with the current guide.
      const learnDrafts = await mapLimit(learn, (c) => deps.draft(c, guide));
      record(round, 'learn', learn, learnDrafts);
      const cases: EditsCase[] = [];
      learnDrafts.forEach((draft, i) => {
        const c = learn[i]!;
        if (draft !== null) cases.push({ draft, sent: c.sentBody });
      });
      // Two thirds of the learning set, as for judgements: one failed draft must not end a small run.
      if (cases.length < Math.ceil(learn.length * MIN_JUDGED_FRACTION)) {
        stopReason = 'too-few-drafts';
        logger.warn({ round, drafted: cases.length }, 'voice calibration: too few learning drafts; stopping');
        break;
      }

      // 2. Edits to the current guide, composed onto the kept ones.
      const proposed = await deps.proposeEdits(guide, cases);
      if (proposed === null) {
        stopReason = 'edits-failed';
        break;
      }
      const { applied, unmatched } = applyVoiceGuideEdits(guide, proposed);
      if (applied.length === 0) {
        stopReason = unmatched.length > 0 ? 'edits-unmatched' : 'no-edits';
        logger.info({ round, proposed: proposed.length, unmatched: unmatched.length }, 'voice calibration: no usable edits; stopping');
        break;
      }
      if (unmatched.length > 0) {
        logger.warn({ round, unmatched: unmatched.map((u) => u.reason) }, 'voice calibration: dropped edits whose current text does not match the guide');
      }
      const composed = composeEdits(kept, applied);
      if (composed.length === 0) {
        // The round only undid kept edits: scoring the start guide again proves nothing.
        stopReason = 'no-edits';
        logger.info({ round }, 'voice calibration: the round only reverts earlier edits; stopping');
        break;
      }
      const candidate = applyVoiceGuideEdits(startGuide, composed);
      if (candidate.unmatched.length > 0 || candidate.guide === guide) {
        // Composition is checked, not assumed: an edit list that does not apply cleanly to the
        // start guide is not what the principal would approve, so the round is not scored.
        stopReason = 'edits-unmatched';
        logger.warn({ round, unmatched: candidate.unmatched.length }, 'voice calibration: the composed edits do not apply to the start guide; stopping');
        break;
      }

      // 3. Held-back drafts: the current guide's (round 1 only; later rounds reuse the kept round's) and the candidate's.
      if (currentHeldBack === null) {
        currentHeldBack = await mapLimit(heldBack, (c) => deps.draft(c, guide));
        record(round, 'current', heldBack, currentHeldBack);
      }
      const candidateHeldBack = await mapLimit(heldBack, (c) => deps.draft(c, candidate.guide));
      record(round, 'candidate', heldBack, candidateHeldBack);

      // 4. Blind judgements. Candidate is A on even (case + round), B on odd.
      const baseline = currentHeldBack;
      const verdicts = await mapLimit(heldBack, async (c, i): Promise<'candidate' | 'current' | null> => {
        const cur = baseline[i] ?? null;
        const cand = candidateHeldBack[i] ?? null;
        if (cur === null || cand === null) return null;
        const candidateIsA = (i + round) % 2 === 0;
        const pick = await deps.judge(c, candidateIsA ? cand : cur, candidateIsA ? cur : cand);
        if (pick === null) return null;
        return (pick === 'A') === candidateIsA ? 'candidate' : 'current';
      });
      const wins = verdicts.filter((v) => v === 'candidate').length;
      const losses = verdicts.filter((v) => v === 'current').length;
      const noVotes = verdicts.length - wins - losses;

      // 5. Keep or stop.
      const judgedEnough = wins + losses >= Math.ceil(heldBack.length * MIN_JUDGED_FRACTION);
      const keep = judgedEnough && wins > losses;
      rounds.push({ round, edits: applied, wins, losses, noVotes, kept: keep });
      logger.info({ round, edits: applied.length, wins, losses, noVotes, kept: keep }, 'voice calibration: round scored');
      if (!keep) {
        stopReason = 'not-better';
        break;
      }
      kept = candidate.applied;
      guide = candidate.guide;
      currentHeldBack = candidateHeldBack;
      examples = heldBack
        .map((c, i) => ({ c, draft: candidateHeldBack[i] ?? null, preferred: verdicts[i] === 'candidate' }))
        .filter((x): x is { c: CalibrationCase; draft: string; preferred: boolean } => x.draft !== null)
        .sort((a, b) => Number(b.preferred) - Number(a.preferred))
        .slice(0, CALIBRATION_EXAMPLES)
        .map((x) => ({ case: x.c, draft: x.draft, preferred: x.preferred }));
    }
  } catch (err) {
    if (!(err instanceof CalibrationAborted)) throw err;
    stopReason = 'too-many-failures';
    logger.warn({ err, keptRounds: rounds.filter((r) => r.kept).length }, 'voice calibration: too many failed model calls; keeping the rounds already kept');
  }

  return { edits: kept, guide, rounds, stopReason, examples, pairs };
}
