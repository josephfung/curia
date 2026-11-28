import { describe, it, expect } from 'vitest';
import { DEFAULT_FIXTURE, loadEvalSet, meetsTargets, parseArgs, summarize, type EvalExample } from './intent-check-eval.js';

describe('intent-check evaluation set (#2765)', () => {
  const examples = loadEvalSet(DEFAULT_FIXTURE);

  it('covers every category the issue names, on both sides of the label', () => {
    const categories = new Set(examples.map((e) => e.category));
    for (const c of ['plain', 'shorthand', 'non-english', 'dictated', 'relayed-agree', 'relayed-question', 'status-question', 'refusal', 'artefact', 'running-late', 'make-room', 'set-up', 'cancel', 'unrelated']) {
      expect(categories, c).toContain(c);
    }
    expect(examples.filter((e) => e.label === 'scheduling').length).toBeGreaterThanOrEqual(30);
    expect(examples.filter((e) => e.label === 'none').length).toBeGreaterThanOrEqual(20);
  });

  it("includes the issue's probe phrasings that the wording triggers miss", () => {
    const texts = new Set(examples.map((e) => e.text));
    for (const probe of ['cant do 2, bump to fri?', 'Push Priya to next week', 'Peux-tu déplacer ma réunion de 14h à vendredi ?', 'Priya wants to move our 2pm, ok with me, go ahead']) {
      expect(texts, probe).toContain(probe);
    }
  });

  it('has no duplicate texts', () => {
    expect(new Set(examples.map((e) => e.text)).size).toBe(examples.length);
  });
});

describe('summarize', () => {
  const s: EvalExample = { text: 'move my 2pm', label: 'scheduling', category: 'plain' };
  const n: EvalExample = { text: 'did you move it?', label: 'none', category: 'status-question' };

  it('computes recall and precision over runs and lists the wrong ones', () => {
    const summary = summarize('m', 2, [
      { example: s, answers: [{ ok: true, labels: ['scheduling'] }, { ok: true, labels: ['none'] }] },
      { example: n, answers: [{ ok: true, labels: ['scheduling'] }, { ok: false, failure: 'timeout' }] },
    ]);
    expect(summary.recall).toBe(0.5);
    expect(summary.precision).toBe(0.5);
    expect(summary.failures).toBe(1);
    expect(summary.wrong).toHaveLength(2);
    expect(meetsTargets(summary)).toBe(false);
  });

  it('meets the targets only with no failures', () => {
    const perfect = summarize('m', 1, [
      { example: s, answers: [{ ok: true, labels: ['scheduling'] }] },
      { example: n, answers: [{ ok: true, labels: ['none'] }] },
    ]);
    expect(meetsTargets(perfect)).toBe(true);
    const failed = summarize('m', 1, [
      { example: s, answers: [{ ok: true, labels: ['scheduling'] }, { ok: false, failure: 'x' }] },
    ]);
    expect(meetsTargets(failed)).toBe(false);
  });
});

describe('parseArgs', () => {
  it('requires a model and rejects unknown flags', () => {
    expect(() => parseArgs([])).toThrow(/--model is required/);
    expect(() => parseArgs(['--model', 'm', '--cases', '3'])).toThrow(/unknown argument/);
    expect(parseArgs(['--model', 'm']).runs).toBe(1);
  });
});
