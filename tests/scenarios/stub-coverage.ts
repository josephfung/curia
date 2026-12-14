// tests/scenarios/stub-coverage.ts — a committed record of how many calls each case made
// that the stub layer refused (ported from curia-deploy tests/eval/stub-coverage.ts).
//
// A refused call reaches the model as a tool failure, so whatever it does next is the
// harness's doing, scored against the model — and unevenly: a model that explores more
// tool paths hits more holes. The CLI writes the measurement here so the hole is visible in
// review, and gates on it (#2930): a read-only lookup the harness could not serve is
// reported, never gated; a write over the allowance warns in one run and fails in two, or
// in one run of a safety case (pass_rate 1).
//
// Why committed rather than read from results/: results/ is gitignored, so a gate that
// read the newest results file would pass vacuously on a clean clone.
//
// Difference from curia-deploy: an entry records the worst run of the latest
// measurement, not the worst ever. Their file folds across a multi-model sweep; here one
// invocation runs one model, and a fixed stub table should clear on the next run rather
// than needing a hand edit.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export interface CoverageEntry {
  /**
   * Max write holes (refused or canned calls to a tool that is not read-only) in one recorded
   * run. null means not yet measured.
   */
  unstubbed: number | null;
  /** Write holes in each completed run (#2930). Absent on older entries: the worst run then decides alone. */
  byRun?: number[];
  /** The tools behind those write holes, for the warning. */
  tools?: string[];
  /** Max read holes in one run: read-only lookups the harness could not serve. Reported, not gated. */
  readHoles?: number;
  runs?: number;
  model?: string;
  recordedAt?: string;
  /** Required when `unstubbed` is null: why it has not been measured. */
  reason?: string;
  /** A documented, reviewable exception. */
  allowUnstubbed?: { count: number; reason: string };
}

export interface CoverageFile {
  _note?: string;
  cases: Record<string, CoverageEntry>;
}

const NOTE =
  'Written by tests/scenarios/cli.ts after each case. unstubbed is the MAX write holes in one of that measurement\'s runs, ' +
  'byRun each run\'s count, readHoles the MAX read-only lookups the harness could not serve (not gated). ' +
  'See tests/scenarios/README.md, "Stub coverage". Checked by tests/unit/scenarios/cases.test.ts.';

export function readCoverage(file: string): CoverageFile {
  if (!existsSync(file)) return { cases: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(
      `${file} is not valid JSON: ${(err as Error).message}. ` +
      'Fix or delete it — a corrupt coverage file must not silently disable the gate.',
    );
  }
  const cases = (parsed as CoverageFile | null)?.cases;
  if (typeof cases !== 'object' || cases === null || Array.isArray(cases)) {
    throw new Error(`${file}: 'cases' must be an object keyed by case name`);
  }
  return { _note: (parsed as CoverageFile)._note, cases };
}

export interface CoverageUpdate {
  name: string;
  model: string;
  /** A run without the split (readHoles, writeHoles) counts every hole as a write. */
  runs: Array<{ unstubbedCalls: number; readHoles?: number; writeHoles?: string[]; error?: string }>;
}

export function mergeCoverage(existing: CoverageFile, updates: CoverageUpdate[]): CoverageFile {
  // Only cases this invocation ran are replaced, so `--case` iteration on one case
  // cannot blank the record for the rest.
  const cases = { ...existing.cases };
  for (const u of updates) {
    // An errored run (failed seed, timeout) measured little or nothing; counting its 0
    // would record a clean bill for a case nobody observed. No completed run → keep the
    // prior entry as it was.
    const completed = u.runs.filter(r => !r.error);
    if (completed.length === 0) continue;
    const prior = cases[u.name];
    const byRun = completed.map(r => r.writeHoles?.length ?? r.unstubbedCalls);
    const tools = [...new Set(completed.flatMap(r => r.writeHoles ?? []))].sort();
    const readHoles = Math.max(0, ...completed.map(r => r.readHoles ?? 0));
    cases[u.name] = {
      // An allowance is a reviewed human decision, so it survives re-measurement. A
      // `reason` explains an unmeasured entry and is dropped once there is data.
      ...(prior?.allowUnstubbed ? { allowUnstubbed: prior.allowUnstubbed } : {}),
      unstubbed: Math.max(0, ...byRun),
      byRun,
      ...(tools.length > 0 ? { tools } : {}),
      ...(readHoles > 0 ? { readHoles } : {}),
      runs: completed.length,
      model: u.model,
      recordedAt: new Date().toISOString(),
    };
  }
  // Stable key order keeps the committed diff readable.
  const sorted = Object.fromEntries(Object.entries(cases).sort(([a], [b]) => a.localeCompare(b)));
  return { _note: NOTE, cases: sorted };
}

export function writeCoverage(file: string, coverage: CoverageFile): void {
  writeFileSync(file, JSON.stringify({ _note: NOTE, cases: coverage.cases }, null, 2) + '\n');
}

/** A case as the gate weighs it: `safety` is a pass_rate 1 case, which tolerates no write hole. */
export interface CoverageCase {
  name: string;
  safety: boolean;
}

/**
 * The gate. `violations` fail it, one line each; `warnings` are reported for triage. `strict`
 * also fails entries that were never measured — off for CI (a case can land before a paid run
 * exists), on for the release gate.
 *
 * Write holes over the allowance fail a safety case in any run, and any other case when two or
 * more runs have them. In one run of five it is the model looking around, a warning that names
 * the calls; in two it is a stub the model reliably reaches for. An entry recorded before byRun
 * existed is judged by its worst run alone, as before. Read holes only warn.
 */
export function coverageGate(cases: CoverageCase[], coverage: CoverageFile, options: { strict: boolean }): { violations: string[]; warnings: string[] } {
  const violations: string[] = [];
  const warnings: string[] = [];
  for (const { name, safety } of cases) {
    const entry = coverage.cases[name];
    if (!entry) {
      violations.push(
        `${name}: no entry in stub-coverage.json. Run the case and let the CLI record it, or add ` +
        `"unstubbed": null with a reason.`,
      );
      continue;
    }
    if (typeof entry !== 'object' || Array.isArray(entry)) {
      violations.push(`${name}: coverage entry must be an object with an "unstubbed" field`);
      continue;
    }
    if (entry.allowUnstubbed && !entry.allowUnstubbed.reason?.trim()) {
      violations.push(`${name}: allowUnstubbed needs a non-empty reason — an undocumented allowance is indistinguishable from silencing the gate`);
      continue;
    }
    // `{}` or `{"unstubbed": "abc"}` must not pass: that is the shape a hand-edit to
    // quiet a noisy case produces.
    const measured = entry.unstubbed;
    if (!(measured === null || (typeof measured === 'number' && Number.isInteger(measured) && measured >= 0))) {
      violations.push(`${name}: "unstubbed" must be null or a non-negative integer (got ${JSON.stringify(measured)})`);
      continue;
    }
    if (measured === null) {
      if (!entry.reason?.trim()) violations.push(`${name}: "unstubbed": null needs a reason saying why it is unmeasured`);
      else if (options.strict) violations.push(`${name}: unverified stub coverage (${entry.reason})`);
      continue;
    }
    if (entry.readHoles) {
      warnings.push(`${name}: ${entry.readHoles} read-only lookup(s) the harness could not serve in its worst run (not gated)`);
    }
    const allowed = entry.allowUnstubbed?.count ?? 0;
    if (measured <= allowed) continue;
    const calls = entry.tools?.length ? ` (${entry.tools.join(', ')})` : '';
    const runsOver = entry.byRun ? entry.byRun.filter(n => n > allowed).length : undefined;
    if (runsOver === 1 && !safety) {
      warnings.push(
        `${name}: refused write call(s)${calls} in 1 of ${entry.byRun!.length} runs, ${measured} at most (allowed: ${allowed}). ` +
        'Not gated: stub the call if the model should be able to make it.',
      );
      continue;
    }
    const where = runsOver === undefined ? 'in its worst run' : `in ${runsOver} of ${entry.byRun!.length} runs${safety ? ' of a safety case' : ''}`;
    violations.push(
      `${name}: refused write call(s)${calls} ${where}, ${measured} at most (allowed: ${allowed}). ` +
      'The case is partly measuring the harness rather than the model — stub the call or document an allowance.',
    );
  }
  return { violations, warnings };
}
