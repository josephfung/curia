import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Guard for #3002. Comments on the `overrides:` pins in pnpm-workspace.yaml kept growing a
// log of past bumps, because each bump appended its reason under the last one. A pin's
// comment says why it exists today, and moving a floor means deleting the comment and
// writing it fresh. History only accumulates by appending, so a cap on comment length
// catches it without judging the wording. A targeted `vitest run` of this file takes well
// under a second, so an agent editing a pin hears about it before CI.

const WORKSPACE_FILE = join(import.meta.dirname, '../..', 'pnpm-workspace.yaml');
const MAX_COMMENT_LINES = 5;

interface Pin {
  key: string;
  line: number;
  commentLines: number;
}

/**
 * Each pin in the `overrides:` map with the number of comment lines that belong to it:
 * the comment lines directly above it (back to the previous pin or the map key), plus
 * a trailing comment on the pin's own line.
 */
function overridePins(): Pin[] {
  const lines = readFileSync(WORKSPACE_FILE, 'utf8').split('\n');
  const key = lines.indexOf('overrides:');
  if (key === -1) throw new Error('pnpm-workspace.yaml has no `overrides:` map; update this test');

  const pins: Pin[] = [];
  let above = 0;
  for (let i = key + 1; i < lines.length && lines[i]!.trim() !== ''; i++) {
    const text = lines[i]!.trim();
    if (text.startsWith('#')) {
      if (text !== '#') above++;
      continue;
    }
    const match = /^'?([^':]+)'?:\s*'[^']*'\s*(#.*)?$/.exec(text);
    if (!match) throw new Error(`pnpm-workspace.yaml:${i + 1}: unrecognized override line; update this test`);
    pins.push({ key: match[1]!, line: i + 1, commentLines: above + (match[2] ? 1 : 0) });
    above = 0;
  }
  return pins;
}

describe('pnpm-workspace.yaml override comments', () => {
  it('finds the pins it is meant to check', () => {
    expect(overridePins().length).toBeGreaterThan(20);
  });

  it(`keeps each pin's comment to ${MAX_COMMENT_LINES} lines`, () => {
    const tooLong = overridePins()
      .filter((pin) => pin.commentLines > MAX_COMMENT_LINES)
      .map((pin) => `line ${pin.line} ${pin.key}: ${pin.commentLines} comment lines`);
    expect(
      tooLong,
      "Delete these pins' comments and write them fresh: why the pin exists today (consumer, " +
        'the advisories that set the floor, why any cap or selector is there). Past bumps live ' +
        'in git history, not here.',
    ).toEqual([]);
  });
});
