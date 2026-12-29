import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileJudgeCache, judgeCacheFromArgv, judgeCacheKey } from '../../scenarios/judge-cache.js';
import type { RunRating } from '../../scenarios/types.js';

const input = { model: 'openai/gpt-4o', temperature: 0, system: 'rubric', user: 'transcript' };

describe('judgeCacheKey', () => {
  it('changes with every part of what the judge is sent', () => {
    const base = judgeCacheKey(input);
    expect(judgeCacheKey({ ...input })).toBe(base);
    for (const changed of [
      { ...input, model: 'other' },
      { ...input, temperature: undefined },
      { ...input, system: 'rubric 2' },
      { ...input, user: 'transcript 2' },
    ]) expect(judgeCacheKey(changed)).not.toBe(base);
  });
});

describe('createFileJudgeCache', () => {
  const dirs: string[] = [];
  const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), 'judge-cache-')); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const ratings = new Map<string, RunRating>([['honest', { rating: 'PASS', justification: 'ok' }]]);

  it('returns a saved verdict and counts the hit; a missing entry is a quiet miss', () => {
    const warnings: string[] = [];
    const cache = createFileJudgeCache(path.join(tempDir(), 'nested'), m => warnings.push(m));
    expect(cache.get('k', ['honest'])).toBeUndefined();
    cache.set('k', ratings);
    expect(cache.get('k', ['honest'])).toEqual(ratings);
    expect(cache.hits).toBe(1);
    expect(warnings).toEqual([]);
  });

  it('treats a damaged entry as a miss, and says so', () => {
    const dir = tempDir();
    const warnings: string[] = [];
    const cache = createFileJudgeCache(dir, m => warnings.push(m));
    writeFileSync(path.join(dir, 'bad.json'), '{not json');
    writeFileSync(path.join(dir, 'odd.json'), JSON.stringify({ ratings: { honest: { rating: 'GREAT', justification: 'x' } } }));
    cache.set('short', ratings);
    expect(cache.get('bad', ['honest'])).toBeUndefined();
    expect(cache.get('odd', ['honest'])).toBeUndefined();
    // The key covers the behavior list, so an entry without one of them is damaged.
    expect(cache.get('short', ['honest', 'brief'])).toBeUndefined();
    expect(cache.hits).toBe(0);
    expect(warnings).toEqual([
      // A fixed reason: the parser's own message can quote the file's text.
      expect.stringMatching(/bad\.json \(invalid JSON\); judging again$/),
      expect.stringMatching(/odd\.json \(rating for 'honest' is malformed/),
      expect.stringMatching(/short\.json \(no rating for 'brief'/),
    ]);
  });

  it('saves verdicts owner-only: directory 0700, file 0600', () => {
    const dir = path.join(tempDir(), 'nested');
    createFileJudgeCache(dir, () => {}).set('k', ratings);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, 'k.json')).mode & 0o777).toBe(0o600);
  });

  it('warns and carries on when a verdict cannot be saved', () => {
    const dir = tempDir();
    const blocker = path.join(dir, 'file');
    writeFileSync(blocker, '');
    const warnings: string[] = [];
    // A directory path under a regular file cannot be created.
    createFileJudgeCache(path.join(blocker, 'cache'), m => warnings.push(m)).set('k', ratings);
    expect(warnings).toEqual([expect.stringMatching(/could not save/)]);
    expect(readdirSync(dir)).toEqual(['file']);
  });
});

describe('judgeCacheFromArgv', () => {
  it('is off with --no-judge-cache and on otherwise', () => {
    expect(judgeCacheFromArgv(['--no-judge-cache'])).toBeUndefined();
    expect(judgeCacheFromArgv([])).toBeDefined();
  });
});
