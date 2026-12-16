import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Guard for #3002. Comments on the `overrides:` pins in pnpm-workspace.yaml kept growing a
// log of past bumps ("Raised off >=X (#N): that floor admitted..."), and every new bump
// copied the pattern from the pins around it. A pin's comment says why it exists today;
// past bumps live in git history. This test fails on the wording such a log uses, so an
// agent editing a pin hears about it from a targeted `vitest run` before CI.

const WORKSPACE_FILE = join(import.meta.dirname, '../..', 'pnpm-workspace.yaml');

const HISTORY_PATTERNS: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /\braised (to|off|from)\b/i, why: 'records a past bump' },
  { pattern: /\b(prior|previous|old|earlier)\b.{0,40}\bfloor\b/i, why: 'describes a floor that no longer exists' },
  { pattern: /\bused to\b/i, why: 'describes a past state' },
  { pattern: /\bwas satisfied by\b/i, why: 'describes a floor that no longer exists' },
  { pattern: /\bnot a backstop\b/i, why: 'records what resolution was before the bump' },
  { pattern: /\b20\d\d-\d\d-\d\d\b/, why: 'a date records when something happened' },
];

/**
 * Comment lines from the overrides region: the explanatory block above `overrides:` through
 * the end of the map (the first blank line after the key).
 */
function overrideRegionComments(): Array<{ line: number; text: string }> {
  const lines = readFileSync(WORKSPACE_FILE, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('# Dependency version overrides'));
  const key = lines.findIndex((l) => l === 'overrides:');
  if (start === -1 || key === -1 || start > key) {
    throw new Error('pnpm-workspace.yaml: could not find the overrides region; update this test');
  }
  const blank = lines.findIndex((l, i) => i > key && l.trim() === '');
  const end = blank === -1 ? lines.length : blank;
  return lines
    .slice(start, end)
    .map((text, i) => ({ line: start + i + 1, text }))
    .filter(({ text }) => text.includes('#'))
    .map(({ line, text }) => ({ line, text: text.slice(text.indexOf('#')) }));
}

describe('pnpm-workspace.yaml override comments', () => {
  it('finds the comments it is meant to check', () => {
    expect(overrideRegionComments().length).toBeGreaterThan(20);
  });

  it('state why each pin exists today, with no log of past bumps', () => {
    const offenders = overrideRegionComments().flatMap(({ line, text }) =>
      HISTORY_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(
        ({ why }) => `line ${line} (${why}): ${text.trim()}`,
      ),
    );
    expect(
      offenders,
      'Rewrite these comments to say what the floor clears now and why any cap or selector ' +
        'exists. Delete the old reasons instead of adding to them; git history keeps them.',
    ).toEqual([]);
  });
});
