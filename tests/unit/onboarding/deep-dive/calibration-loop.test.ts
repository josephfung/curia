import { describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../../src/logger.js';
import type { VoiceGuideEdit } from '../../../../src/writing-style/voice-guide-edits.js';
import {
  CalibrationAborted,
  runCalibrationRounds,
  type LoopDeps,
} from '../../../../src/onboarding/deep-dive/calibration-loop.js';
import { CALIBRATION_KEEP_MARGIN, CALIBRATION_MAX_GUIDE_CHARS } from '../../../../src/onboarding/deep-dive/limits.js';
import type { EditsCase } from '../../../../src/onboarding/deep-dive/calibration-prompts.js';
import type { CalibrationCase } from '../../../../src/onboarding/deep-dive/calibration-sample.js';

function makeCase(id: string): CalibrationCase {
  return {
    messageId: id,
    threadId: `t-${id}`,
    mailboxId: 'mb1',
    sentAt: '2022-01-01T00:00:00.000Z',
    subject: `Re: ${id}`,
    recipients: [`${id}@example.org`],
    received: { messageId: `r-${id}`, from: `${id}@example.org`, subject: id, body: `body of ${id}` },
    sentBody: `sent ${id}`,
    type: 'other',
  };
}

const LEARN = Array.from({ length: 35 }, (_, i) => makeCase(`l${i}`));
const HELD = Array.from({ length: 15 }, (_, i) => makeCase(`h${i}`));
const START = '- Keep it short\n- Sign off with "Best"';

const rule = (proposed: string, evidence = 'replies show it'): VoiceGuideEdit => ({ current: null, proposed, evidence });

/** Drafts carry the guide they were written with, so a judge can tell them apart. */
const draftOf = (c: CalibrationCase, guide: string): string => `${guide}\n::${c.messageId}`;
/** Every candidate in these tests adds text, so the longer draft is the candidate's. */
const size = (draft: string): number => draft.length;

type Judge = LoopDeps['judge'];
/** Picks the draft written with the longer guide: every candidate wins. */
const prefersLonger: Judge = async (_c, a, b) => (size(a) >= size(b) ? 'A' : 'B');
/** Picks the shorter one: the current guide always wins. */
const prefersShorter: Judge = async (_c, a, b) => (size(a) <= size(b) ? 'A' : 'B');

function deps(over: Partial<LoopDeps> & { edits?: Array<VoiceGuideEdit[] | null> } = {}) {
  const editsQueue = [...(over.edits ?? [])];
  const draft = vi.fn(over.draft ?? (async (c: CalibrationCase, guide: string) => draftOf(c, guide)));
  const proposeEdits = vi.fn(over.proposeEdits ?? (async (_g: string, _cases: EditsCase[]) => editsQueue.shift() ?? []));
  const judge = vi.fn(over.judge ?? prefersLonger);
  const d: LoopDeps = { draft, proposeEdits, judge, logger: createSilentLogger() };
  return { d, draft, proposeEdits, judge };
}

describe('runCalibrationRounds', () => {
  it('keeps a round whose edits win on the held-back set, and stops when the next proposes nothing', async () => {
    const { d, draft, proposeEdits } = deps({ edits: [[rule('- Skip the greeting')], []] });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);

    expect(result.stopReason).toBe('no-edits');
    expect(result.rounds).toEqual([{ round: 1, edits: [rule('- Skip the greeting')], wins: 15, losses: 0, ties: 0, noVotes: 0, kept: true }]);
    expect(result.guide).toBe(`${START}\n- Skip the greeting`);
    // Round 1: 35 learn + 15 current + 15 candidate; round 2: 35 learn, then no edits.
    expect(draft).toHaveBeenCalledTimes(100);
    expect(proposeEdits).toHaveBeenCalledTimes(2);
    expect(proposeEdits.mock.calls[1]![0]).toBe(result.guide);
    expect(result.examples).toHaveLength(3);
    expect(result.examples.every((e) => e.preferred && e.draft.startsWith(result.guide))).toBe(true);
  });

  it('stops before scoring a candidate guide the importer would refuse', async () => {
    const { d, draft } = deps({ edits: [[rule(`- ${'x'.repeat(CALIBRATION_MAX_GUIDE_CHARS)}`)]] });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('no-edits');
    expect(result.guide).toBe(START);
    // Only the round's 35 learning drafts: no held-back drafts or judgements were spent on it.
    expect(draft).toHaveBeenCalledTimes(35);
  });

  it('counts identical drafts as ties, apart from wins and losses', async () => {
    // The candidate's drafts equal the current guide's for the first 3 cases, and win for the rest.
    const { d } = deps({
      edits: [[rule('- Skip the greeting')], []],
      draft: async (c, guide) => (c.messageId < 'h3' && c.messageId.startsWith('h') && c.messageId.length === 2 ? 'same' : draftOf(c, guide)),
    });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.rounds[0]).toMatchObject({ wins: 12, losses: 0, ties: 3, kept: true });
  });

  it('discards a round that does not beat the current guide, and stops', async () => {
    const { d, proposeEdits } = deps({ edits: [[rule('- Skip the greeting')]], judge: prefersShorter });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);

    expect(result.stopReason).toBe('not-better');
    expect(result.rounds).toHaveLength(1);
    expect(result.rounds[0]).toMatchObject({ kept: false, wins: 0, losses: 15 });
    expect(result.guide).toBe(START);
    expect(result.examples).toEqual([]);
    expect(proposeEdits).toHaveBeenCalledTimes(1);
  });

  it(`keeps a round only with a clear margin: at least ${CALIBRATION_KEEP_MARGIN} more wins than losses (#2887)`, async () => {
    // The candidate wins the first `wins` judgements and loses the rest.
    const winsFirst = (wins: number): Judge => {
      let n = 0;
      return async (_c, a, b) => ((n++ < wins) === (size(a) >= size(b)) ? 'A' : 'B');
    };
    // 9–6, the margin of a real run that was kept on noise, is no longer enough …
    const narrow = await runCalibrationRounds(deps({ edits: [[rule('- A')]], judge: winsFirst(9) }).d, START, LEARN, HELD);
    expect(narrow.rounds[0]).toMatchObject({ wins: 9, losses: 6, kept: false });
    expect(narrow.stopReason).toBe('not-better');
    expect(narrow.guide).toBe(START);
    // … and 10–5 is.
    const clear = await runCalibrationRounds(deps({ edits: [[rule('- A')], []], judge: winsFirst(10) }).d, START, LEARN, HELD);
    expect(clear.rounds[0]).toMatchObject({ wins: 10, losses: 5, kept: true });
  });

  it('discards a tie', async () => {
    // A 7–7 split with one no-vote is not a win.
    let n = 0;
    let calls = 0;
    const tied: Judge = async (c, a, b) => (calls++ === 0 ? null : (n++ % 2 === 0) === (size(a) >= size(b)) ? 'A' : 'B');
    const result = await runCalibrationRounds(deps({ edits: [[rule('- A')]], judge: tied }).d, START, LEARN, HELD);
    expect(result.rounds[0]).toMatchObject({ wins: 7, losses: 7, noVotes: 1, kept: false });
    expect(result.stopReason).toBe('not-better');
  });

  it('treats identical drafts as ties without asking the judge, and rejects the round', async () => {
    const same = async (c: CalibrationCase) => `same ${c.messageId}`;
    const { d, judge } = deps({ edits: [[rule('- A')]], draft: same, judge: prefersLonger });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(judge).not.toHaveBeenCalled();
    expect(result.rounds[0]).toMatchObject({ wins: 0, losses: 0, noVotes: 0, kept: false });
    expect(result.stopReason).toBe('not-better');
  });

  it('never scores a candidate guide the Review could not import', async () => {
    const { d, judge } = deps({ edits: [[rule('## A heading')]] });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('no-edits');
    expect(result.rounds).toEqual([]);
    expect(result.guide).toBe(START);
    expect(judge).not.toHaveBeenCalled();
  });

  it('does not keep a round when too few held-back cases were judged', async () => {
    let calls = 0;
    // 9 of 15 judged (below two thirds), all for the candidate.
    const sparse: Judge = async (c, a, b) => (calls++ < 6 ? null : prefersLonger(c, a, b));
    const result = await runCalibrationRounds(deps({ edits: [[rule('- A')]], judge: sparse }).d, START, LEARN, HELD);
    expect(result.rounds[0]).toMatchObject({ wins: 9, losses: 0, noVotes: 6, kept: false });
  });

  it('stops after at most three rounds, each building on the guide the last one kept', async () => {
    const { d, proposeEdits } = deps({
      edits: [
        [rule('- Skip the greeting')],
        [{ current: '- Skip the greeting', proposed: '- Skip the greeting unless it is a first contact', evidence: 'first contacts get one' }],
        [{ current: '- Keep it short', proposed: '- Keep it under five lines', evidence: 'replies are short' }],
        [rule('- never asked for')],
      ],
    });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);

    expect(result.stopReason).toBe('max-rounds');
    expect(result.rounds.map((r) => r.kept)).toEqual([true, true, true]);
    expect(proposeEdits).toHaveBeenCalledTimes(3);
    expect(result.guide).toBe('- Keep it under five lines\n- Sign off with "Best"\n- Skip the greeting unless it is a first contact');
  });

  it('never shows the held-back cases to the edits call', async () => {
    const { d, proposeEdits } = deps({ edits: [[rule('- A')], [rule('- B')], [rule('- C')]] });
    await runCalibrationRounds(d, START, LEARN, HELD);
    const held = new Set(HELD.map((c) => c.sentBody));
    for (const [, cases] of proposeEdits.mock.calls) {
      expect(cases).toHaveLength(35);
      expect(cases.some((c: EditsCase) => held.has(c.sent))).toBe(false);
    }
  });

  it('reuses the kept round\'s held-back drafts as the next baseline', async () => {
    const { d, draft } = deps({ edits: [[rule('- A')], [rule('- B')]] });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    // Round 1: 35 + 15 + 15; round 2: 35 + 15 (no current redraft); round 3: 35 learn, then no edits.
    expect(draft).toHaveBeenCalledTimes(65 + 50 + 35);
    expect(result.rounds.map((r) => r.kept)).toEqual([true, true]);
  });

  it('shows the judge the candidate as A on some cases and as B on others', async () => {
    const { d, judge } = deps({ edits: [[rule('- A')]] });
    await runCalibrationRounds(d, START, LEARN, HELD);
    const candidateFirst = judge.mock.calls.map(([, a, b]) => size(a) > size(b));
    expect(candidateFirst.filter(Boolean).length).toBeGreaterThan(0);
    expect(candidateFirst.filter((x) => !x).length).toBeGreaterThan(0);
  });

  it('stops when a round only reverts the kept edits, without scoring it', async () => {
    const { d, judge } = deps({
      edits: [[rule('- Skip the greeting')], [{ current: '- Skip the greeting', proposed: null, evidence: 'back again' }]],
    });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('no-edits');
    expect(result.guide).toBe(`${START}\n- Skip the greeting`);
    expect(judge).toHaveBeenCalledTimes(15);
  });

  it('carries on when a few learning drafts fail', async () => {
    let n = 0;
    const { d, proposeEdits } = deps({ edits: [[rule('- A')]], draft: async (c, guide) => (n++ < 5 ? null : draftOf(c, guide)) });
    await runCalibrationRounds(d, START, LEARN, HELD);
    expect(proposeEdits.mock.calls[0]![1]).toHaveLength(30);
  });

  it('stops when the edits call fails', async () => {
    const result = await runCalibrationRounds(deps({ proposeEdits: async () => null }).d, START, LEARN, HELD);
    expect(result.stopReason).toBe('edits-failed');
    expect(result.rounds).toEqual([]);
  });

  it('stops when every edit quotes text the guide does not hold', async () => {
    const { d, judge } = deps({ edits: [[{ current: '- Not in the guide', proposed: '- New', evidence: 'x' }]] });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('edits-unmatched');
    expect(judge).not.toHaveBeenCalled();
  });

  it('stops when too few learning drafts were written', async () => {
    const { d, proposeEdits } = deps({ draft: async () => null });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('too-few-drafts');
    expect(proposeEdits).not.toHaveBeenCalled();
  });

  it('keeps the rounds already kept when the run is aborted for failed calls', async () => {
    let drafts = 0;
    const { d } = deps({
      edits: [[rule('- A')], [rule('- B')]],
      // Round 1 uses 65 drafts; the first round-2 draft aborts.
      draft: async (c, guide) => {
        if (++drafts > 65) throw new CalibrationAborted('too many failed calls');
        return draftOf(c, guide);
      },
    });
    const result = await runCalibrationRounds(d, START, LEARN, HELD);
    expect(result.stopReason).toBe('too-many-failures');
    expect(result.guide).toBe(`${START}\n- A`);
  });

  it('propagates any other error', async () => {
    const { d } = deps({ draft: async () => { throw new Error('bug'); } });
    await expect(runCalibrationRounds(d, START, LEARN, HELD)).rejects.toThrow('bug');
  });
});
