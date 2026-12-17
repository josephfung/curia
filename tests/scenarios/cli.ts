// tests/scenarios/cli.ts — `pnpm scenarios`: run the coordinator scenario suite (#1956).
//
//   pnpm scenarios --model deepseek/deepseek-v4.1-flash          # release gate
//   pnpm scenarios --case transfer                                # iterate on one case (one run)
//   pnpm scenarios --concurrency 1                                # one case at a time
//   pnpm scenarios --on-demand                                    # also the release_gate: false cases
//   pnpm scenarios --preflight                                    # reachability only, no model calls (#2764)
//   pnpm scenarios --preflight --model deepseek/…                 # same, with tiers remapped for boot
//   pnpm scenarios --model … --reasoning-effort low               # an effort A/B arm (ADR-048)
//
// Cases run --concurrency at a time (default 4); a case's own runs stay one at a time,
// and cases that seed the same contact never overlap (seed.ts: seedConflictKeys). The
// summary prints what the run spent on model calls, by agent and judge (#1980).
//
// Exits 1 when any critical behavior passes fewer than 80% of its runs, a run errors,
// or a case's stubs left holes (refused calls over its allowance). See README.md.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { calledTools, evaluateCheck, leafChecks, SENT_EMAIL_TOOLS } from './assertions.js';
import { formatCaseLayers, formatPct, gateFailures, knownFailureLines, layerSummaryLines, scoreCase, staleKnownFailures } from './gate.js';
import { principalFixtureMismatch, SCENARIO_PRINCIPAL_SQL } from './principal-fixture.js';
import {
  acquireSuiteLock,
  createScenarioHarness,
  otherDatabaseClients,
  RUN_TIMEOUT_MS,
  type ScenarioHarness,
} from './harness.js';
import { createJudge, judgeRun, type Judge } from './judge.js';
import { caseJudgeModel } from './judge-models.js';
import { createFileJudgeCache, JUDGE_CACHE_DIR } from './judge-cache.js';
import { caseSetupHash } from './setup-hash.js';
import { formatBlindIdLines, runBlindId } from './blind-id.js';
import { loadScenarioCases, resolveRunPlaceholders, selectRunCases, unrunSelectors } from './loader.js';
import { describeError, fixtureSignalConversations, seedConflictKeys } from './seed.js';
import { DEFAULT_CONCURRENCY, parseConcurrency, runConcurrently } from '../shared/case-scope.js';
import { liveSearchLines } from '../shared/live-search.js';
import { formatUsageLines, formatUsd, sumBreakdowns, UsageLedger } from '../shared/usage.js';
import { describeReasoningOverride, parseReasoningEffortFlag } from '../shared/reasoning-flag.js';
import type { AutonomyFixture, TierReasoningOverride } from '../../src/startup/test-mode-stack.js';
import { mustStub } from './stub-layer.js';
import { buildOverlay } from './overlay.js';
import { coverageGate, mergeCoverage, readCoverage, writeCoverage } from './stub-coverage.js';
import {
  ANY_AGENT,
  DEFAULT_RUNS,
  type CaseResult,
  type ContrastGroupResult,
  type RunRating,
  type ScenarioCase,
  type ScenarioRun,
  type SuiteResult,
} from './types.js';

const COORDINATOR = 'coordinator';

/** "84": an autonomy fixture, for the run header and results. */
function describeAutonomy(autonomy: AutonomyFixture): string {
  return `${autonomy.score}`;
}

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CASES_DIR = path.resolve(import.meta.dirname, 'cases');
const RESULTS_DIR = path.resolve(import.meta.dirname, 'results');
const COVERAGE_FILE = path.resolve(import.meta.dirname, 'stub-coverage.json');

interface Args {
  model?: string;
  /** --reasoning-effort: per-tier reasoning for an A/B arm (ADR-048). */
  reasoning?: TierReasoningOverride;
  caseFilter?: string;
  tags?: string[];
  runs?: number;
  concurrency: number;
  allowOtherConnections: boolean;
  onDemand: boolean;
  /**
   * Reachability only (#2764): boot the stack, run staticProblems over the selected
   * cases (all 259 by default, including on-demand and identity fixtures), exit.
   * No model calls, no judge, no results file.
   */
  preflight: boolean;
  /** A deployment's custom/ directory, laid over core's agents, skills and config (overlay.ts). */
  overlay?: string;
  /** Cases, stub sets and the stub-coverage record to use instead of core's (a deployment's own). */
  casesDir?: string;
  stubsDir?: string;
  coverageFile?: string;
  /** MCP tools/list snapshots for the overlay's own servers (format: tests/fixtures/mcp). */
  mcpSnapshots?: string;
  /** --no-judge-cache: judge every run afresh, ignoring and not saving cached verdicts (#2078). */
  noJudgeCache: boolean;
}

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const runsRaw = value('--runs');
  const runs = runsRaw === undefined ? undefined : Number(runsRaw);
  if (runs !== undefined && (!Number.isInteger(runs) || runs < 1)) throw new Error('--runs must be a positive integer');
  const concurrencyRaw = value('--concurrency');
  return {
    model: value('--model'),
    ...(value('--reasoning-effort') !== undefined ? { reasoning: parseReasoningEffortFlag(value('--reasoning-effort')!) } : {}),
    caseFilter: value('--case'),
    tags: value('--tags')?.split(','),
    runs,
    concurrency: concurrencyRaw === undefined ? DEFAULT_CONCURRENCY : parseConcurrency(concurrencyRaw),
    allowOtherConnections: argv.includes('--allow-other-connections'),
    onDemand: argv.includes('--on-demand'),
    preflight: argv.includes('--preflight'),
    overlay: optionalPath(value('--overlay')),
    casesDir: optionalPath(value('--cases')),
    stubsDir: optionalPath(value('--stubs')),
    coverageFile: optionalPath(value('--coverage')),
    mcpSnapshots: optionalPath(value('--mcp-snapshots')),
    noJudgeCache: argv.includes('--no-judge-cache'),
  };
}

/** A path flag, absolute from the invoking directory (pnpm runs the script from the repo root). */
function optionalPath(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : path.resolve(process.env['INIT_CWD'] ?? process.cwd(), raw);
}

const out = (line = ''): void => { process.stdout.write(`${line}\n`); };
const err = (line: string): void => { process.stderr.write(`${line}\n`); };

/**
 * Problems that would make a case measure the harness instead of the model, found
 * before any paid call: a stub for a tool no agent in the run can reach (a typo, or a
 * tool the registry did not load), or a `called` check on a side-effecting tool with no
 * stub — that call would always be refused, so the check could never pass for the
 * right reason. "Reach" includes tools a skill-activate call would load (#2024) and
 * tools a tool-registry search would return (#2050). The agents in a run are the
 * coordinator, plus every specialist when the case delegates for real (#2027); a stub or
 * check scoped to one agent is held to that agent's reach.
 */
function staticProblems(cases: ScenarioCase[], harness: ScenarioHarness): string[] {
  const problems: string[] = [];
  const registry = harness.stack.toolRegistry;
  const byAgent = harness.reachableByAgent;
  for (const c of cases) {
    if (!byAgent.has(c.agent)) {
      problems.push(`${c.name}: reaches agent '${c.agent}', which this stack did not load (not on disk, or not enabled in agent_registry)`);
      continue;
    }
    const real = c.delegation === 'real';
    const runAgents = real ? [...byAgent.keys()] : [c.agent];
    /** The agents a stub's or check's `agent` names: undefined is the case's agent for a check, every run agent for a stub. */
    const agentsFor = (agent: string | undefined, forStub: boolean): string[] =>
      agent === undefined ? (forStub ? runAgents : [c.agent]) : agent === ANY_AGENT ? runAgents : [agent];
    // A seed.onboarding case's principal turn is offered the onboarding skill's tools (#2360).
    const reachable = (tool: string, agents: string[]): boolean => agents.some(a =>
      byAgent.get(a)?.has(tool) || (a === COORDINATOR && c.seed.onboarding !== undefined && harness.onboardingTools.has(tool)));
    if (c.seed.onboarding && harness.onboardingTools.size === 0) {
      problems.push(`${c.name}: seeds onboarding, but this stack did not load the 'onboarding' skill`);
    }
    for (const skill of c.inbound.task?.activeSkills ?? []) {
      if (!harness.stack.skillRegistry.get(skill)) problems.push(`${c.name}: inbound.task active_skills names '${skill}', which this stack did not load`);
    }
    const unreachableBy = (agents: string[]): string => (agents.length === 1
      ? `${agents[0] === COORDINATOR ? 'the coordinator' : `'${agents[0]}'`} is neither offered nor can activate`
      : 'no agent in the run is offered or can activate');
    const mustStubHere = (tool: string): boolean =>
      mustStub(tool, registry, harness.unavailableTools, harness.inertTools, { realDelegation: real, throughGateway: c.throughGateway === true });
    /** Stubs for `tool` that can answer a call by one of `agents`. */
    const stubsFor = (tool: string, agents: string[]) =>
      (c.toolStubs[tool] ?? []).filter(st => st.agent === undefined || agents.includes(st.agent));

    for (const [tool, stubs] of Object.entries(c.toolStubs)) {
      for (const agent of new Set(stubs.map(st => st.agent).filter((a): a is string => a !== undefined))) {
        if (!byAgent.has(agent)) problems.push(`${c.name}: a '${tool}' stub is scoped to '${agent}', which is not an agent in this stack`);
        else if (!reachable(tool, [agent])) problems.push(`${c.name}: a '${tool}' stub is scoped to '${agent}', which can neither be offered nor activate it`);
      }
    }
    // A specialist's case holds only its own stubs to the agent's reach (see ownStubTools).
    for (const tool of c.agent === COORDINATOR ? c.explicitStubTools : c.ownStubTools) {
      const unscoped = (c.toolStubs[tool] ?? []).some(st => st.agent === undefined);
      if (unscoped && !reachable(tool, runAgents)) {
        problems.push(`${c.name}: stubs '${tool}', which ${unreachableBy(runAgents)} in this stack`);
      }
    }
    // A gated tool (#2499) must be one a run agent can reach, or its gates are never exercised.
    for (const tool of c.gatedTools ?? []) {
      if (!registry.get(tool)) problems.push(`${c.name}: gated_tools names '${tool}', which this stack did not register`);
      else if (!reachable(tool, runAgents)) problems.push(`${c.name}: gated_tools names '${tool}', which ${unreachableBy(runAgents)} in this stack`);
    }
    const hasSuccessStub = (tool: string, agents: string[]): boolean => stubsFor(tool, agents).some(st => st.error === undefined);
    const needsStub = (tool: string, agents: string[]): boolean =>
      reachable(tool, agents) && stubsFor(tool, agents).length === 0 && mustStubHere(tool);

    // A contrast message (#2556) read from a tool nobody calls, or an argument it lacks, would
    // drop the case from every blind-identification trial without a word.
    for (const source of c.contrast?.message ?? []) {
      if (source === 'reply') continue;
      const registered = registry.get(source.tool);
      if (!registered) {
        problems.push(`${c.name}: contrast.message names '${source.tool}', which is not a registered tool`);
        continue;
      }
      if (!reachable(source.tool, runAgents)) problems.push(`${c.name}: contrast.message names '${source.tool}', which ${unreachableBy(runAgents)} in this stack`);
      const inputs = registered.mcpInputSchema ? registered.mcpInputSchema.properties ?? {} : registered.manifest.inputs;
      for (const key of [source.arg, ...Object.keys(source.with ?? {})].filter(k => inputs && !Object.hasOwn(inputs, k))) {
        problems.push(`${c.name}: contrast.message: '${key}' is not an input of ${source.tool}`);
      }
    }
    for (const b of c.expectedBehaviors) {
      if (!b.check) continue;
      const where = `${c.name}: behavior '${b.id}'`;
      // any_of alternatives are validated like top-level checks (#1972).
      for (const check of leafChecks(b.check)) {
        const named = check.kind === 'called' ? calledTools(check)
          : check.kind === 'not_called' || check.kind === 'order' ? check.tools
            : check.kind === 'sent_email' ? [...SENT_EMAIL_TOOLS]
            : check.kind === 'text' && check.of !== 'reply' ? [check.of.tool] : [];
        const checkAgent = 'agent' in check ? check.agent : undefined;
        if (checkAgent !== undefined && checkAgent !== ANY_AGENT && !byAgent.has(checkAgent)) {
          problems.push(`${where} reads agent '${checkAgent}', which is not an agent in this stack`);
          continue;
        }
        if (check.kind === 'briefed') continue;
        const agents = agentsFor(checkAgent, false);

        // A check on a tool that does not exist can never fail (not_called) or never pass
        // (called) — either way it measures a typo.
        for (const tool of named) {
          if (!registry.get(tool)) problems.push(`${where} names '${tool}', which is not a registered tool`);
        }
        // A text check reads what the agent wrote into one argument: the tool must be one
        // it can call, and the argument one the tool takes, or the check can never pass.
        if (check.kind === 'text' && check.of !== 'reply') {
          const { tool, arg } = check.of;
          // An MCP tool's inputs are its JSON Schema properties; its manifest `inputs` is empty.
          const registered = registry.get(tool);
          const inputs = registered?.mcpInputSchema ? registered.mcpInputSchema.properties ?? {} : registered?.manifest.inputs;
          if (inputs && !Object.hasOwn(inputs, arg)) {
            problems.push(`${where}: '${arg}' is not an input of ${tool} (inputs: ${Object.keys(inputs).join(', ')})`);
          }
        }
        if (check.kind === 'order' || check.kind === 'text') {
          for (const tool of named.filter(t => registry.get(t) && !reachable(t, agents))) {
            problems.push(`${where} expects '${tool}', which ${unreachableBy(agents)}, so it can never pass`);
          }
        }
        // A list counts its tools together: it can pass while at least one is reachable.
        if ((check.kind === 'called' || check.kind === 'sent_email') && !named.some(t => !registry.get(t) || reachable(t, agents))) {
          problems.push(`${where} expects '${named.join(' | ')}', which ${unreachableBy(agents)}, so it can never pass`);
        }
        // A sent_email check that cannot read the draft path is a plain email-send check, and
        // would score a correct send from the principal's mailbox as a miss (#2851).
        if (check.kind === 'sent_email' && named.some(t => t !== 'email-send' && registry.get(t) && !reachable(t, agents))) {
          problems.push(`${where}: sent_email cannot read the principal-mailbox path, which ${unreachableBy(agents)}; set agent: any`);
        }
        // Argument keys must exist on the tool, or `with`/`contains` silently never match.
        // An MCP tool's inputs are its JSON Schema properties; its manifest `inputs` is empty.
        if (check.kind === 'called' || check.kind === 'not_called' || check.kind === 'sent_email') {
          const keys = check.kind === 'sent_email' ? Object.keys(check.contains) : [...Object.keys(check.with ?? {}), ...Object.keys(check.contains ?? {})];
          // A sent_email check matches its arguments on the two calls that carry recipients.
          for (const tool of check.kind === 'sent_email' ? named.filter(t => t !== 'ceo-inbox-send-draft') : named) {
            const registered = registry.get(tool);
            const inputs = registered?.mcpInputSchema
              ? registered.mcpInputSchema.properties ?? {}
              : registered?.manifest.inputs;
            if (!inputs) continue;
            for (const key of keys.filter(k => !Object.hasOwn(inputs, k))) {
              problems.push(`${where}: '${key}' is not an input of ${tool} (inputs: ${Object.keys(inputs).join(', ')})`);
            }
          }
        }
        if (check.kind === 'called' && named.every(t => needsStub(t, agents))) {
          problems.push(`${where} expects ${named.join(' | ')}, which has no stub and would be refused`);
        }
        // A forbidden tool must be stubbed to SUCCEED: the wrong path has to be available,
        // or the case tests a refusal rather than the model's choice — and a refusal there
        // would also trip the coverage gate, blaming the harness for the model's mistake.
        if (check.kind === 'not_called') {
          for (const tool of check.tools) {
            if (reachable(tool, agents) && mustStubHere(tool) && !hasSuccessStub(tool, agents)) {
              problems.push(`${where} forbids ${tool}; give it a succeeding stub so the wrong path is available`);
            }
          }
        }
      }
    }
  }
  return problems;
}

/**
 * Rate every run. Each run's judge spend is added to its `usage` (so the runs are
 * returned too, with that filled in).
 */
async function rateRuns(
  scenario: ScenarioCase,
  runs: ScenarioRun[],
  harness: ScenarioHarness,
  judge: Judge,
): Promise<{ ratings: Map<string, RunRating[]>; runs: ScenarioRun[] }> {
  const ratings = new Map<string, RunRating[]>(scenario.expectedBehaviors.map(b => [b.id, []]));
  const rated: ScenarioRun[] = [];

  for (const run of runs) {
    if (run.error) {
      // A run that never finished demonstrates nothing; every behavior misses. Checked
      // before placeholder resolution: a run whose seed failed has no refs to resolve.
      for (const b of scenario.expectedBehaviors) {
        ratings.get(b.id)!.push({ rating: 'MISS', justification: `run errored: ${run.error}` });
      }
      rated.push(run);
      continue;
    }
    // Each run seeded its own rows, so {{entry:x}} in a check means this run's id, and
    // resolved its dates against its own clock, so {{day:…}} means that run's day.
    const behaviors = resolveRunPlaceholders(scenario.expectedBehaviors, run);
    const judged = behaviors.filter(b => !b.check);
    const judgeUsage = new UsageLedger();
    const judgeScores = await judgeRun(scenario, run, judged, judge, judgeUsage);
    rated.push({ ...run, usage: sumBreakdowns([run.usage, judgeUsage.snapshot()]) });
    for (const b of behaviors) {
      ratings.get(b.id)!.push(
        b.check
          ? evaluateCheck(b.check, run, { internalNames: harness.internalNames, caseAgent: scenario.agent })
          : judgeScores.get(b.id)!,
      );
    }
  }
  return { ratings, runs: rated };
}

/**
 * The commit under test, with `-dirty` when tracked files have uncommitted changes: the
 * release pre-flight compares this to the security gate's SHA, and a clean SHA over edited
 * code would claim a result for code that never ran.
 */
function gitCommit(cwd: string = import.meta.dirname): string | undefined {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf-8' });
    return status.trim() === '' ? sha : `${sha}-dirty`;
  } catch {
    // Not fatal — results are still useful without it — but say so: the release gate
    // records this SHA, and a silent blank would look like it was never captured.
    err('  [WARN] could not read the git commit (git rev-parse failed)');
    return undefined;
  }
}

/**
 * Cases for `--preflight` (#2764): honour --case / --tags, but keep release_gate: false
 * and identity-fixture cases. Reachability does not need a single office identity.
 */
function selectPreflightCases(
  all: readonly ScenarioCase[],
  args: { caseFilter?: string; tags?: readonly string[] },
): ScenarioCase[] {
  let cases = [...all];
  if (args.caseFilter !== undefined) {
    const needles = args.caseFilter.toLowerCase().split(',').map(n => n.trim()).filter(n => n !== '');
    cases = cases.filter(c => needles.some(n => c.name.toLowerCase().includes(n)));
  }
  if (args.tags !== undefined) cases = cases.filter(c => c.tags.some(t => args.tags!.includes(t)));
  return cases;
}

async function main(): Promise<void> {
  const started = Date.now();
  // At start, not at the end: the results must name the code that ran, and HEAD can move
  // during a half-hour suite.
  const commit = gitCommit();
  const args = parseArgs(process.argv.slice(2));
  // A deployment's agents and cases are its own repo's code: name that commit too.
  const overlayCommit = args.overlay ? gitCommit(args.overlay) : undefined;

  // The release gate, or a --case / --tags selection; identity cases only alone (loader.ts).
  // Autonomy fixtures are per case (#2312): any mix of them runs in one suite run.
  const loadedCases = loadScenarioCases(args.casesDir ?? CASES_DIR, args.stubsDir ? { extraStubsDirs: [args.stubsDir] } : {});
  // Every loaded case's, selected or not: an earlier selection's crashed run may have left them.
  const signalConversations = fixtureSignalConversations(loadedCases);

  if (args.preflight) {
    const cases = selectPreflightCases(loadedCases, {
      ...(args.caseFilter !== undefined ? { caseFilter: args.caseFilter } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
    });
    if (cases.length === 0) {
      err('No scenario cases match the filters.');
      process.exit(1);
    }
    out('\nScenario preflight (reachability only; no model calls)');
    out(`   ${cases.length} case(s) of ${loadedCases.length} loaded`);
    if (args.model) out(`   Model override (boot tiers only): ${args.model}`);
    out('   Booting the test-mode stack...');
    const overlay = args.overlay ? buildOverlay(args.overlay, REPO_ROOT) : undefined;
    let harness: ScenarioHarness;
    try {
      // --model remaps every tier at boot so a vault with only OpenRouter/OpenAI
      // keys can assemble agents that otherwise bind Anthropic defaults (#2766).
      harness = await createScenarioHarness({
        model: args.model,
        ...(overlay ?? {}),
        ...(args.mcpSnapshots ? { mcpSnapshotDirs: [args.mcpSnapshots] } : {}),
      });
    } catch (e) {
      overlay?.cleanup();
      err(`\nFailed to boot: ${e instanceof Error ? e.message : String(e)}`);
      err('Needs DATABASE_URL (migrated, with a principal) and SECRET_ENCRYPTION_KEY.');
      err('If agents bind Anthropic by default, pass --model <openrouter/…> so boot remaps tiers.');
      process.exit(1);
    }
    try {
      const problems = staticProblems(cases, harness);
      if (problems.length > 0) {
        err('\nCase problems:');
        for (const p of problems) err(`   ${p}`);
        process.exitCode = 1;
      } else {
        out(`\n   Preflight passed (${cases.length} case(s), ${Math.round((Date.now() - started) / 1000)}s).`);
      }
    } finally {
      try { overlay?.cleanup(); } catch { /* best-effort */ }
      try { await harness!.shutdown(); } catch (e) {
        err(`  [WARN] shutdown error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    process.exit(process.exitCode ?? 0);
  }

  const selection = selectRunCases(
    loadedCases,
    {
      ...(args.caseFilter !== undefined ? { caseFilter: args.caseFilter } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
      onDemand: args.onDemand,
    },
  );
  const { cases, onDemandSkipped, identitySkipped } = selection;
  if (cases.length === 0) {
    err('No scenario cases match the filters.');
    process.exit(1);
  }
  const unrun = unrunSelectors(selection, args.caseFilter);
  if (unrun.length > 0) {
    err(`--case selector(s) that run no case (mistyped, or only matching a case left out of this run): ${unrun.join(', ')}`);
    process.exit(1);
  }
  const identityNames = new Set(cases.map(c => c.identity?.name));
  if (identityNames.size > 1) {
    err(`These cases need different office identity fixtures (${[...identityNames].join(', ')}), and a run has one.`);
    err('Select one fixture\'s cases at a time.');
    process.exit(1);
  }
  const identity = cases[0]!.identity;
  // Each entered per attempt by the harness, which reads it back there (#2312).
  const caseAutonomy: Record<string, string> = Object.fromEntries(
    cases.filter(c => c.autonomy).map(c => [c.name, describeAutonomy(c.autonomy!)]),
  );

  out('\nScenario suite');
  out(`   ${cases.length} case(s); runs per case: ${args.runs ?? `per case, default ${DEFAULT_RUNS}`}`);
  out(`   Per-run timeout: ${Math.round(RUN_TIMEOUT_MS / 1000)}s (SCENARIO_TIMEOUT_MS)`);
  const realCases = cases.filter(c => c.delegation === 'real').length;
  if (realCases > 0) out(`   Real delegation: ${realCases} case(s) run their specialists`);
  if (onDemandSkipped.length > 0) {
    out(`   On demand, not run: ${onDemandSkipped.length} case(s) marked release_gate: false (--on-demand runs them)`);
  }
  if (identitySkipped.length > 0) {
    out(`   Not run: ${identitySkipped.length} case(s) with an identity fixture (select only them, e.g. --tags style)`);
  }
  if (identity) out(`   Office identity: fixture '${identity.name}' over the database's assistant (tests/scenarios/identities)`);
  const fixtureCounts = new Map<string, number>();
  for (const label of Object.values(caseAutonomy)) fixtureCounts.set(label, (fixtureCounts.get(label) ?? 0) + 1);
  if (fixtureCounts.size > 0) {
    const counts = [...fixtureCounts].map(([label, n]) => `${label} ×${n}`).join(', ');
    out(`   Autonomy fixtures: ${Object.keys(caseAutonomy).length} case(s) pin their own over the database's (${counts})`);
  }
  out(`   Concurrency: ${args.concurrency} case(s) at a time (--concurrency)`);
  if (args.overlay) out(`   Overlay: ${args.overlay} (agents, skills and config laid over core's)`);
  if (args.casesDir) out(`   Cases: ${args.casesDir}`);
  out('   Booting the test-mode stack...');

  const overlay = args.overlay ? buildOverlay(args.overlay, REPO_ROOT) : undefined;
  let harness: ScenarioHarness;
  try {
    harness = await createScenarioHarness({
      model: args.model,
      ...(args.reasoning ? { reasoning: args.reasoning } : {}),
      ...(identity ? { officeIdentity: identity.config } : {}),
      ...(overlay ?? {}),
      ...(args.mcpSnapshots ? { mcpSnapshotDirs: [args.mcpSnapshots] } : {}),
      // Band review without its judge fails every detected item closed, and any case's
      // consequential tool can reach it: refuse at boot, before model spend (#2312).
      requireBandReviewJudge: true,
    });
  } catch (e) {
    overlay?.cleanup();
    err(`\nFailed to boot: ${e instanceof Error ? e.message : String(e)}`);
    err('Needs DATABASE_URL (migrated, with a principal), SECRET_ENCRYPTION_KEY, and the model\'s provider key in the vault (#911).');
    err('Paid runs also need the band-review judge\'s provider key (escalation.judge.model; anthropic_api_key by default).');
    process.exit(1);
  }

  // What a case without a fixture sees, read back from the stack outside any case. A case's
  // own fixture is read back inside each of its attempts (harness.ts: caseAutonomyError).
  const autonomyConfig = await harness.stack.autonomyService.getConfig();
  const autonomyInForce = autonomyConfig
    ? describeAutonomy({ score: autonomyConfig.score })
    : 'none (no autonomy_config row)';
  out(`   Autonomy in force: ${autonomyInForce} (database${fixtureCounts.size > 0 ? '; cases without a fixture' : ''})`);

  const model = args.model ?? harness.stack.yamlConfig.model_routing?.tiers.standard.model ?? 'configured routing';
  const reasoningLabel = describeReasoningOverride(args.reasoning);
  let exitCode = 0;
  const stopHooks: Array<() => Promise<void>> = [];
  if (overlay) stopHooks.push(async () => overlay.cleanup());
  try {
    const principal = harness.stack.principalContactId
      ? await harness.stack.contactService.getContact(harness.stack.principalContactId)
      : undefined;
    const judgeCache = args.noJudgeCache ? undefined : createFileJudgeCache();
    const judge = createJudge(harness.stack.llmProviders, principal?.displayName, { logger: harness.stack.logger, cache: judgeCache });

    // The cases are written for Avery Testwell (principal-fixture.ts). A gate run on another
    // principal fails cases for the environment, not the code, so refuse it before any paid
    // call. A narrowed run only warns: authoring a case on the dev database is still useful.
    // The boot snapshot, which holds verified, active identities only: what the gateway and the
    // prompts see, so a row the database has but the snapshot lacks does not count.
    const snapshotIds = (channel: string) =>
      harness.stack.principalIdentities.filter(id => id.channel === channel).map(id => id.channelIdentifier);
    const principalMismatch = principalFixtureMismatch(principal?.displayName, snapshotIds('email'), snapshotIds('signal'));
    if (principalMismatch) {
      // --runs alone still runs every case, so it is not narrowing; a run marked as the
      // release gate is always strict.
      const narrowed = (args.caseFilter || args.tags) && process.env.CURIA_RELEASE_GATE !== '1';
      if (!narrowed) {
        err(`\nThis database is not set up for the scenario cases: ${principalMismatch}.`);
        err('Run the gate on a disposable copy whose principal is the scenario principal:');
        err('  docker exec curia-postgres-1 psql -U curia -d postgres -c "CREATE DATABASE curia_scenarios TEMPLATE curia"');
        err(`  docker exec curia-postgres-1 psql -U curia -d curia_scenarios -c "${SCENARIO_PRINCIPAL_SQL}"`);
        err('  then point DATABASE_URL at curia_scenarios (tests/scenarios/README.md, "The scenario principal").');
        exitCode = 1;
        return;
      }
      out(`   [WARN] ${principalMismatch}: cases that name Avery will see a stranger (not a gate run, so continuing)`);
    }
    // Without entity memory every case runs on a degraded stack, and a warning alone let the
    // weekly gate run that way unnoticed. A gate run refuses before any paid call; a narrowed
    // run keeps the warning printed below.
    const entityMemoryOff = harness.stack.entityMemoryOff;
    if (entityMemoryOff && (!(args.caseFilter || args.tags) || process.env.CURIA_RELEASE_GATE === '1')) {
      err(`\nEntity memory is off, so this would not be a gate result: ${entityMemoryOff}`);
      exitCode = 1;
      return;
    }
    // A case or tag may name its own judge (#2556). Each is created here, before any paid
    // call, so an unpriced model fails the run at boot rather than after its agents ran.
    const judges = new Map<string, Judge>([[judge.model, judge]]);
    const caseJudges: Record<string, string> = {};
    for (const c of cases) {
      const own = caseJudgeModel(c);
      if (own === undefined || own === judge.model) continue;
      caseJudges[c.name] = own;
      if (!judges.has(own)) judges.set(own, createJudge(harness.stack.llmProviders, principal?.displayName, { model: own, logger: harness.stack.logger, cache: judgeCache }));
    }
    const judgeFor = (c: ScenarioCase): Judge => judges.get(caseJudges[c.name] ?? judge.model)!;
    out(`   Model: ${model}`);
    out(`   Reasoning: ${reasoningLabel}`);
    out(`   Judge: ${judge.model} (OpenRouter), temperature ${judge.temperature ?? 'not sent'}, ${judgeCache ? `verdict cache ${JUDGE_CACHE_DIR}` : 'no verdict cache (--no-judge-cache)'}`);
    for (const m of [...judges.keys()].filter(k => k !== judge.model)) {
      const n = Object.values(caseJudges).filter(v => v === m).length;
      out(`   Judge for ${n} case(s): ${m} (their judge_model or tag)`);
    }
    if (cases.some(c => c.delegation === 'real')) {
      out(`   Real-delegation per-run timeout: ${Math.round(Math.max(RUN_TIMEOUT_MS, harness.delegationRunTimeoutMs) / 1000)}s (the longest delegate wait, plus a margin)`);
    }
    for (const warning of harness.stack.warnings) out(`   [WARN] ${warning}`);

    // A running instance would act on the entries and threads a run seeds.
    const others = await otherDatabaseClients(harness.stack);
    if (others.length > 0) {
      const list = others.map(o => `${o.application} ×${o.count}`).join(', ');
      if (!args.allowOtherConnections) {
        err(`\nOther clients are connected to this database (${list}).`);
        err('A running Curia instance would act on the rows a run seeds. Stop it (docker stop curia-curia-1),');
        err('or pass --allow-other-connections if these are not Curia (e.g. a psql session).');
        exitCode = 1;
        return;
      }
      out(`   [WARN] continuing with other clients connected: ${list}`);
    }

    const releaseLock = await acquireSuiteLock(harness.stack);
    if (!releaseLock) {
      err('\nAnother `pnpm scenarios` is already running against this database. Two suites would');
      err('delete each other\'s fixtures; wait for it to finish.');
      exitCode = 1;
      return;
    }
    stopHooks.push(releaseLock);

    // A crashed or interrupted earlier run may have left fixtures a real instance would
    // act on. Found only by the suite's own markers.
    const swept = await harness.sweep(signalConversations);
    if (Object.keys(swept).length > 0) {
      out(`   Removed leftovers from an interrupted run: ${Object.entries(swept).map(([t, n]) => `${t} ×${n}`).join(', ')}`);
    }

    // Ctrl-C mid-run would skip the run's cleanup. Sweep on the way out instead.
    const onSignal = (signal: NodeJS.Signals): void => {
      err(`\n${signal}: cleaning up scenario fixtures before exiting...`);
      void harness.sweep(signalConversations)
        .catch((e: unknown) => err(`  [WARN] cleanup on ${signal} failed: ${e instanceof Error ? e.message : String(e)} — re-run to sweep leftovers`))
        .finally(() => process.exit(130));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const problems = staticProblems(cases, harness);
    if (problems.length > 0) {
      err('\nCase problems (fix before a paid run):');
      for (const p of problems) err(`   ${p}`);
      exitCode = 1;
      return;
    }

    out('\n-- Running --\n');
    // Set when a client connects mid-suite, or a case fails in a way that would repeat (a
    // judge auth error): cases not yet started are skipped, and running ones stop at
    // their next run instead of paying for runs nobody will see scored.
    let stopReason: string | undefined;
    const keysOf = new Map(cases.map(c => [c, seedConflictKeys(c)]));
    const caseResults = await runConcurrently(cases, args.concurrency, async (scenario): Promise<CaseResult | undefined> => {
      if (stopReason) return undefined;
      // An idle instance can hold no connection for most of a scheduler cycle, so one
      // check at start-up is not enough: look again before every case.
      if (!args.allowOtherConnections) {
        const late = await otherDatabaseClients(harness.stack);
        if (late.length > 0) {
          stopReason ??= `Another client connected mid-suite (${late.map(o => `${o.application} ×${o.count}`).join(', ')}); stopping.`;
          return undefined;
        }
      }
      const n = args.runs ?? scenario.runs ?? DEFAULT_RUNS;
      const runs: ScenarioRun[] = [];
      // A case's runs stay one at a time: each seeds the same contacts (seed.ts).
      for (let i = 0; i < n; i++) {
        if (stopReason) return undefined;
        const run = await harness.runOnce(scenario, i, {
          onProviderRetry: (reason) => out(`   ${scenario.name} [${i + 1}/${n}] provider failure: ${reason} — running it again (not counted)`),
        });
        runs.push(run);
        // `name!` = refused by the stub layer (a hole in the stub table);
        // `name~` = an unstubbed snapshot MCP tool answered with a stand-in (also a hole);
        // `name?` = a real read-only tool that failed (e.g. no mail client in test mode).
        // A real specialist's call is prefixed with its name: `calendar:calendar-list-events`.
        const calls = run.toolCalls.map(c => {
          const name = c.agentId !== undefined && c.agentId !== scenario.agent ? `${c.agentId}:${c.name}` : c.name;
          return c.disposition === 'refused' ? `${name}!`
            : c.disposition === 'canned' ? `${name}~`
              : c.disposition === 'passthrough' && c.result?.success === false ? `${name}?`
                : name;
        }).join(', ') || 'no tools';
        // Holes the bus capture never saw, so they are not in toolCalls (#2192): named here, or the
        // gate's refused count has nothing to point at.
        const uncaptured = (run.uncapturedHoles ?? []).map(h => `${h.agentId ? `${h.agentId}:` : ''}${h.name}${h.disposition === 'refused' ? '!' : '~'}`);
        const holes = uncaptured.length > 0 ? `; not captured: ${uncaptured.join(', ')}` : '';
        const failed = run.timeoutKind === 'delegate_wait' ? 'SLOW SPECIALIST' : 'ERROR';
        out(`   ${scenario.name} [${i + 1}/${n}] ${run.error ? `${failed} ${run.error}` : `${Math.round(run.durationMs / 1000)}s — ${calls}${holes}`}`);
      }
      let rated: Awaited<ReturnType<typeof rateRuns>>;
      try {
        rated = await rateRuns(scenario, runs, harness, judgeFor(scenario));
      } catch (e) {
        stopReason ??= `Rating '${scenario.name}' failed: ${describeError(e)}`;
        throw e;
      }
      const result: CaseResult = {
        ...scoreCase(scenario.name, scenario.expectedBehaviors, rated.runs, rated.ratings, scenario.knownFailure, scenario.passRate),
        setupHash: caseSetupHash(scenario),
        agent: scenario.agent,
        // §10 scheduled gates key off a real scheduler fire, not a `scheduler` tag
        // (05a–05c are tagged but are live principal turns).
        scheduled: scenario.inbound.from === 'scheduler',
        tags: scenario.tags,
      };
      // One block per case, printed at once, so concurrent cases do not interleave inside it.
      // Real delegation multiplies model calls (#2027): show whose they were.
      const agents = Object.entries(result.usage.byAgent).sort((a, b) => b[1].estimatedCostUsd - a[1].estimatedCostUsd);
      const parts = [...agents, ['judge', result.usage.judge] as const];
      const split = agents.length > 1 ? ` (${parts.map(([a, t]) => `${a} ${formatUsd(t.estimatedCostUsd)}`).join(', ')})` : '';
      const lines = [`   == ${scenario.name}: ${formatUsd(result.usage.total.estimatedCostUsd)}${split}`];
      for (const b of result.behaviors) {
        const flag = result.criticalFailures.includes(b.behavior.id)
          ? (result.knownFailure ? 'KNWN' : 'FAIL')
          : b.passRate >= result.requiredPassRate ? 'ok  ' : 'low ';
        lines.push(`      ${flag} ${formatPct(b.passRate).padStart(4)}  ${b.behavior.id} [${b.behavior.weight}${b.behavior.layer ? `, ${b.behavior.layer}` : ''}]`);
        if (b.passRate < 1) {
          const firstMiss = b.ratings.find(r => r.rating !== 'PASS');
          if (firstMiss) lines.push(`             e.g. ${firstMiss.justification.slice(0, 220)}`);
        }
      }
      out(lines.join('\n'));
      return result;
    }, (scenario, running) => {
      const keys = keysOf.get(scenario)!;
      return !running.some(other => keysOf.get(other)!.some(k => keys.includes(k)));
    });
    if (stopReason) {
      err(`\n${stopReason}`);
      exitCode = 1;
      return;
    }
    const results = caseResults.filter((r): r is CaseResult => r !== undefined);

    if (harness.stubs.staleCalls > 0) {
      out(`\n   [WARN] ${harness.stubs.staleCalls} tool call(s) from timed-out turns were refused (they outlived their run).`);
    }

    // Stub coverage: record this measurement, then gate on it.
    const coverage = mergeCoverage(
      readCoverage(args.coverageFile ?? COVERAGE_FILE),
      results.map(r => ({ name: r.name, model, runs: r.runs })),
    );
    writeCoverage(args.coverageFile ?? COVERAGE_FILE, coverage);
    const stubGate = coverageGate(results.map(r => ({ name: r.name, safety: r.requiredPassRate >= 1 })), coverage, { strict: true });
    const failures = [...gateFailures(results), ...stubGate.violations];

    const filtered = args.caseFilter || args.tags || args.runs !== undefined
      ? {
          ...(args.caseFilter ? { caseFilter: args.caseFilter } : {}),
          ...(args.tags ? { tags: args.tags } : {}),
          ...(args.runs !== undefined ? { runs: args.runs } : {}),
        }
      : undefined;
    const known = knownFailureLines(results);
    const warnings = [...staleKnownFailures(results), ...stubGate.warnings];

    // Blind identification per contrast group (#2556): tracked, not gated. After every case
    // is scored, since it compares their messages. A failing judge here is a warning, not a
    // fatal error: the runs are already paid for, and their results must still be written.
    const contrastUsage = new UsageLedger();
    const contrastGroups: ContrastGroupResult[] = [];
    const scenarioOf = new Map(cases.map(c => [c.name, c]));
    for (const group of [...new Set(cases.flatMap(c => (c.contrast ? [c.contrast.group] : [])))].sort()) {
      const members = results.flatMap(r => {
        const scenario = scenarioOf.get(r.name)!;
        return scenario.contrast?.group === group ? [{ scenario, result: r }] : [];
      });
      const missing = loadedCases.filter(c => c.contrast?.group === group && !members.some(m => m.scenario.name === c.name)).map(c => c.name);
      if (members.length < 2) {
        warnings.push(`contrast group '${group}' not measured: only ${members.map(m => m.scenario.name).join(', ') || 'none'} of its cases ran`);
        continue;
      }
      try {
        contrastGroups.push(await runBlindId(group, members, missing, judgeFor(members[0]!.scenario), contrastUsage));
      } catch (e) {
        warnings.push(`contrast group '${group}' not measured: ${describeError(e)}`);
      }
    }
    const overheadUsage = harness.unattributedUsage();
    const suite: SuiteResult = {
      timestamp: new Date(started).toISOString(),
      model,
      reasoning: reasoningLabel,
      commit,
      ...(overlayCommit ? { overlayCommit } : {}),
      ...(onDemandSkipped.length > 0 ? { onDemandSkipped } : {}),
      ...(identity ? { identity: identity.name } : {}),
      autonomy: autonomyInForce,
      ...(Object.keys(caseAutonomy).length > 0 ? { caseAutonomy } : {}),
      runsPerCase: Object.fromEntries(results.map(r => [r.name, r.runs.length])),
      judge: judge.model,
      ...(Object.keys(caseJudges).length > 0 ? { caseJudges } : {}),
      judgeTemperatures: Object.fromEntries([...judges.values()].map(j => [j.model, j.temperature ?? null])),
      cases: results,
      passed: failures.length === 0,
      ...(filtered ? { filtered } : {}),
      knownFailures: known,
      warnings,
      gateFailures: failures,
      durationMs: Date.now() - started,
      concurrency: args.concurrency,
      usage: sumBreakdowns([...results.map(r => r.usage), overheadUsage, contrastUsage.snapshot()]),
      overheadUsage,
      liveSearch: { ...harness.stubs.liveSearch },
      ...(contrastGroups.length > 0 ? { contrastGroups, contrastUsage: contrastUsage.snapshot() } : {}),
    };
    mkdirSync(RESULTS_DIR, { recursive: true });
    const resultsFile = path.join(RESULTS_DIR, `${suite.timestamp.replace(/[:.]/g, '-')}.json`);
    writeFileSync(resultsFile, JSON.stringify(suite, null, 2));

    out('\n-- Summary --\n');
    for (const r of results) {
      const status = r.criticalFailures.length === 0 ? 'PASS' : r.knownFailure ? 'KNWN' : 'FAIL';
      const retried = r.runs.reduce((n, run) => n + run.providerRetries.length, 0);
      const layers = formatCaseLayers(r);
      out(
        `   ${status} ${formatPct(r.weightedScore).padStart(4)}  ${formatUsd(r.usage.total.estimatedCostUsd).padStart(7)}  ${r.name}` +
        `${layers ? `  (${layers})` : ''}` +
        `${caseAutonomy[r.name] ? `  (autonomy ${caseAutonomy[r.name]})` : ''}` +
        `${r.knownFailure ? `  (known failure ${r.knownFailure.issue})` : ''}` +
        `${retried > 0 ? `  (${retried} provider retr${retried === 1 ? 'y' : 'ies'})` : ''}`,
      );
    }
    const layerLines = layerSummaryLines(results);
    if (layerLines.length > 0) {
      out('\n   Behavior layers (cases that mark them):');
      for (const line of layerLines) out(`     ${line}`);
    }
    if (contrastGroups.length > 0) {
      out(`\n   Blind identification (tracked, not gated; judge ${formatUsd(contrastUsage.snapshot().judge.estimatedCostUsd)}):`);
      for (const line of formatBlindIdLines(contrastGroups)) out(`     ${line}`);
    }
    out(`\n   Commit:  ${suite.commit ?? '(unknown)'}`);
    if (suite.overlayCommit) out(`   Overlay: ${suite.overlayCommit}`);
    out(`   Model:   ${model}`);
    out(`   Reasoning: ${reasoningLabel}`);
    if (identity) out(`   Identity: ${identity.name}`);
    out(`   Autonomy: ${autonomyInForce}${Object.keys(caseAutonomy).length > 0 ? ' (cases without a fixture; the others as marked)' : ''}`);
    out(`   Results: ${resultsFile}`);
    if (judgeCache && judgeCache.hits > 0) out(`   Judge cache: ${judgeCache.hits} run verdict(s) reused, not re-judged (--no-judge-cache to re-judge)`);
    out(`   Time:    ${Math.round(suite.durationMs / 1000)}s (concurrency ${args.concurrency})`);
    out('\n   Model spend (estimated from registry prices; tests/shared/usage.ts):');
    for (const line of formatUsageLines(suite.usage)) out(`     ${line}`);
    if (overheadUsage.total.calls > 0) {
      out(`     (includes ${formatUsd(overheadUsage.total.estimatedCostUsd)} over ${overheadUsage.total.calls} call(s) made outside a run or after it ended)`);
    }
    for (const line of liveSearchLines(harness.stubs.liveSearch)) out(`   ${line}`);
    const providerRetries = results.flatMap(r => r.runs.flatMap(run => run.providerRetries.map(reason => `${r.name} run ${run.runIndex + 1}: ${reason}`)));
    if (providerRetries.length > 0) {
      out('\n   Provider failures, re-run without counting against the case:');
      for (const line of providerRetries) out(`   - ${line}`);
    }
    if (known.length > 0) {
      out('\n   Known failures (reported, not gated):');
      for (const k of known) out(`   - ${k}`);
    }
    for (const w of warnings) out(`\n   [WARN] ${w}`);
    if (failures.length > 0) {
      out('\n   GATE FAILED:');
      for (const f of failures) out(`   - ${f}`);
      exitCode = 1;
    } else if (filtered) {
      // Exit 0, but say plainly that a narrowed run is not the release gate.
      out(`\n   Passed — but this run was filtered (${JSON.stringify(filtered)}), so it is NOT a release-gate result.`);
    } else {
      out('\n   Gate passed.');
    }
  } catch (e) {
    // Without this, the process.exit in finally would swallow the error and exit 0 —
    // a crashed gate reporting success. describeError lists an AggregateError's inner
    // errors, which its stack omits.
    err(`\nFatal: ${describeError(e)}${e instanceof Error && e.stack ? `\n${e.stack}` : ''}`);
    exitCode = 1;
  } finally {
    for (const stop of stopHooks) {
      try {
        await stop();
      } catch (e) {
        err(`  [WARN] ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      await harness.shutdown();
    } catch (e) {
      err(`  [WARN] shutdown error: ${e instanceof Error ? e.message : String(e)}`);
    }
    // In finally so the early `return`s above (busy database, case problems) still
    // exit non-zero instead of falling off the end of main().
    process.exit(exitCode);
  }
}

main().catch((e: unknown) => {
  err(`Fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exit(1);
});
