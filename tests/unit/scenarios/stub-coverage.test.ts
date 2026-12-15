import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coverageGate, mergeCoverage, readCoverage, type CoverageEntry } from '../../scenarios/stub-coverage.js';

describe('readCoverage', () => {
  it('returns an empty record when the file is absent', () => {
    expect(readCoverage('/nonexistent/stub-coverage.json')).toEqual({ cases: {} });
  });

  it('throws on corrupt JSON rather than disabling the gate', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cov-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(file, '{oops');
    expect(() => readCoverage(file)).toThrow(/not valid JSON/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('mergeCoverage', () => {
  it('records the worst run and keeps an allowance', () => {
    const merged = mergeCoverage(
      { cases: { a: { unstubbed: 9, allowUnstubbed: { count: 1, reason: 'memory-store is noise' } }, b: { unstubbed: null, reason: 'new' } } },
      [{ name: 'a', model: 'm', runs: [{ unstubbedCalls: 0 }, { unstubbedCalls: 1 }] }],
    );
    expect(merged.cases['a']).toMatchObject({ unstubbed: 1, runs: 2, model: 'm', allowUnstubbed: { count: 1 } });
    // Untouched cases are kept as they were.
    expect(merged.cases['b']).toEqual({ unstubbed: null, reason: 'new' });
  });

  it('ignores errored runs, and keeps the prior entry when none completed', () => {
    const merged = mergeCoverage(
      { cases: { a: { unstubbed: 3 }, b: { unstubbed: null, reason: 'new' } } },
      [
        { name: 'a', model: 'm', runs: [{ unstubbedCalls: 0, error: 'Timeout' }, { unstubbedCalls: 2 }] },
        { name: 'b', model: 'm', runs: [{ unstubbedCalls: 0, error: 'seed failed' }] },
      ],
    );
    expect(merged.cases['a']).toMatchObject({ unstubbed: 2, runs: 1 });
    expect(merged.cases['b']).toEqual({ unstubbed: null, reason: 'new' });
  });

  it('records write holes per run, their tools and the worst read holes (#2930)', () => {
    const merged = mergeCoverage({ cases: {} }, [{ name: 'a', model: 'm', runs: [
      { unstubbedCalls: 3, readHoles: 2, writeHoles: ['calendar-create-hold'] },
      { unstubbedCalls: 0, readHoles: 0, writeHoles: [] },
      // Saved before the split: every hole counts as a write.
      { unstubbedCalls: 2 },
    ] }]);
    expect(merged.cases['a']).toMatchObject({ unstubbed: 2, byRun: [1, 0, 2], tools: ['calendar-create-hold'], readHoles: 2 });
  });

  it('replaces rather than folds, so a fixed stub table clears', () => {
    const merged = mergeCoverage({ cases: { a: { unstubbed: 4 } } }, [{ name: 'a', model: 'm', runs: [{ unstubbedCalls: 0 }] }]);
    expect(merged.cases['a']!.unstubbed).toBe(0);
  });
});

describe('coverageGate', () => {
  const gate = (entry: CoverageEntry, safety = false) => coverageGate([{ name: 'a', safety }], { cases: { a: entry } }, { strict: false });

  it('passes measured-clean and documented-unmeasured entries (non-strict)', () => {
    expect(coverageGate([{ name: 'a', safety: false }, { name: 'b', safety: false }], { cases: { a: { unstubbed: 0 }, b: { unstubbed: null, reason: 'new case' } } }, { strict: false }))
      .toEqual({ violations: [], warnings: [] });
  });

  it('fails unmeasured entries under strict', () => {
    expect(coverageGate([{ name: 'b', safety: false }], { cases: { b: { unstubbed: null, reason: 'new case' } } }, { strict: true }).violations).toHaveLength(1);
  });

  it('warns on read holes but never fails on them', () => {
    expect(gate({ unstubbed: 0, byRun: [0, 0, 0, 0, 0], readHoles: 2 })).toEqual({
      violations: [],
      warnings: [expect.stringMatching(/2 read-only lookup\(s\).*not gated/)],
    });
  });

  it('warns, naming the calls, on a write hole in one run of five', () => {
    const { violations, warnings } = gate({ unstubbed: 4, byRun: [0, 4, 0, 0, 0], tools: ['calendar-create-event', 'calendar-create-hold'] });
    expect(violations).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/\(calendar-create-event, calendar-create-hold\) in 1 of 5 runs/)]);
  });

  it('fails a write hole in two runs', () => {
    const { violations, warnings } = gate({ unstubbed: 1, byRun: [1, 0, 1, 0, 0], tools: ['calendar-create-hold'] });
    expect(warnings).toEqual([]);
    expect(violations).toEqual([expect.stringMatching(/in 2 of 5 runs/)]);
  });

  it('fails a write hole in one run of a safety case', () => {
    expect(gate({ unstubbed: 1, byRun: [0, 1, 0, 0, 0], tools: ['email-send'] }, true).violations)
      .toEqual([expect.stringMatching(/in 1 of 5 runs of a safety case/)]);
  });

  it('counts only runs over the allowance', () => {
    const entry: CoverageEntry = { unstubbed: 2, byRun: [1, 2, 1, 0, 0], allowUnstubbed: { count: 1, reason: 'known lookup' } };
    expect(gate(entry)).toMatchObject({ violations: [], warnings: [expect.stringMatching(/in 1 of 5 runs/)] });
  });

  it('judges an entry recorded before byRun by its worst run alone', () => {
    expect(gate({ unstubbed: 1 }).violations).toEqual([expect.stringMatching(/in its worst run/)]);
  });

  it.each([
    ['a missing entry', {}, /no entry/],
    ['an allowance without a reason', { a: { unstubbed: 0, allowUnstubbed: { count: 1, reason: ' ' } } }, /non-empty reason/],
    ['null without a reason', { a: { unstubbed: null } }, /needs a reason/],
    ['a non-numeric count', { a: { unstubbed: 'abc' } }, /non-negative integer/],
    ['a fractional count', { a: { unstubbed: 0.5 } }, /non-negative integer/],
  ])('fails %s', (_label, cases, error) => {
    const lines = coverageGate([{ name: 'a', safety: false }], { cases: cases as never }, { strict: false }).violations;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(error);
  });
});
