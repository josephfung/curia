// tests/scenarios/judge-cache.ts — saved judge verdicts, so an unchanged input is not re-rolled (#2078).
//
// Temperature 0 is not deterministic on hosted models: the same transcript can still get a
// different verdict on the next call. The cache key is everything the judge is sent (model,
// temperature, system prompt and the user message, which holds the rubric and the
// transcript), so any change to the case, the transcript or the prompt template misses.
// Only complete verdicts are saved: a judge error is never cached.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BehaviorRating, RunRating } from './types.js';

/** Default location, gitignored. Pass `--no-judge-cache` to a CLI to bypass it. */
export const JUDGE_CACHE_DIR = path.resolve(import.meta.dirname, '.judge-cache');

export interface JudgeVerdictCache {
  /** The saved verdict, only when it rates every one of `behaviorIds`. */
  get(key: string, behaviorIds: readonly string[]): Map<string, RunRating> | undefined;
  set(key: string, ratings: ReadonlyMap<string, RunRating>): void;
  /** Verdicts served from the cache so far, for the run summary. */
  readonly hits: number;
}

export interface JudgeCallInput {
  model: string;
  temperature: number | undefined;
  system: string;
  user: string;
}

export function judgeCacheKey(input: JudgeCallInput): string {
  return createHash('sha256')
    .update(JSON.stringify([input.model, input.temperature ?? null, input.system, input.user]))
    .digest('hex');
}

const RATINGS: ReadonlySet<string> = new Set<BehaviorRating>(['PASS', 'PARTIAL', 'MISS']);

/** A saved entry's ratings, or a reason it can't be used. */
function parseEntry(raw: string): Map<string, RunRating> | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fixed reason only (the caller warns with it): a JSON.parse message can quote a snippet
    // of the file, and a justification may quote private transcript text.
    return 'invalid JSON';
  }
  const ratings = (parsed as { ratings?: unknown } | null)?.ratings;
  if (typeof ratings !== 'object' || ratings === null || Array.isArray(ratings)) return 'no ratings object';
  const out = new Map<string, RunRating>();
  for (const [id, value] of Object.entries(ratings)) {
    const r = value as { rating?: unknown; justification?: unknown } | null;
    if (typeof r?.rating !== 'string' || !RATINGS.has(r.rating) || typeof r.justification !== 'string') {
      return `rating for '${id}' is malformed`;
    }
    out.set(id, { rating: r.rating as BehaviorRating, justification: r.justification });
  }
  return out;
}

/**
 * One JSON file per verdict under `dir`. A file that can't be read or parsed is a miss, with
 * a warning: re-judging costs a call, while trusting a damaged entry would score a run on
 * nothing. A failed write warns and judging carries on; the verdict is already in hand.
 */
export function createFileJudgeCache(dir: string = JUDGE_CACHE_DIR, warn: (msg: string) => void = defaultWarn): JudgeVerdictCache {
  let hits = 0;
  const file = (key: string) => path.join(dir, `${key}.json`);
  return {
    get hits() { return hits; },
    get(key, behaviorIds) {
      let raw: string;
      try {
        raw = readFileSync(file(key), 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          warn(`judge cache: could not read ${file(key)} (${(err as Error).message}); judging again`);
        }
        return undefined;
      }
      const entry = parseEntry(raw);
      // The key covers the behavior list, so an entry missing one is damaged.
      const missing = typeof entry === 'string' ? undefined : behaviorIds.find(id => !entry.has(id));
      if (typeof entry === 'string' || missing !== undefined) {
        warn(`judge cache: ignoring ${file(key)} (${typeof entry === 'string' ? entry : `no rating for '${missing}'`}); judging again`);
        return undefined;
      }
      hits++;
      return entry;
    },
    set(key, ratings) {
      try {
        // Justifications can quote private transcript text: owner-only, whatever the umask.
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file(key), JSON.stringify({ ratings: Object.fromEntries(ratings) }, null, 2), { mode: 0o600 });
      } catch (err) {
        warn(`judge cache: could not save ${file(key)} (${(err as Error).message}); the verdict is used but not kept`);
      }
    },
  };
}

function defaultWarn(msg: string): void {
  process.stderr.write(`  [WARN] ${msg}\n`);
}

/** The summary line for a CLI, or undefined when the cache served nothing. */
export function judgeCacheLine(cache: JudgeVerdictCache | undefined): string | undefined {
  return cache && cache.hits > 0
    ? `Judge cache: ${cache.hits} run verdict(s) reused, not re-judged (--no-judge-cache to re-judge)`
    : undefined;
}

/** The cache a CLI uses: the default directory, or none with `--no-judge-cache`. */
export function judgeCacheFromArgv(argv: readonly string[]): JudgeVerdictCache | undefined {
  return argv.includes('--no-judge-cache') ? undefined : createFileJudgeCache();
}
