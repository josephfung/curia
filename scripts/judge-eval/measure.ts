// measure.ts — run today's production judges over labelled sets and report each criterion's
// true-positive and true-negative rates (#2078). A judge that passes everything and one that
// flags everything each look fine on one of the two numbers alone, so both are printed.
//
// The sets are built from production traffic and hold the principal's data, so they live in
// the private curia-deploy repo, never here; scoring.ts holds their format. Each example is
// asked exactly as production asks it today: the judge's own system prompt, temperature,
// token cap and reasoning setting, imported from the code that makes the production call.
// Only the model is chosen here, and it must be one production could run.
//
// COSTS MONEY: one model call per example per run (hundreds of calls; the outbound judges'
// prompts average 6-15k characters). Ask before running it (principles.md, "Testing and
// cost"). It prints the estimated spend. It exits 1 when any call failed.
//
// Usage:
//   pnpm exec tsx --env-file=.env scripts/judge-eval/measure.ts --data <dir> \
//     [--judge send-review|leak|facts-gate|relationships-gate]... [--split dev|test] \
//     [--send-review-model M] [--leak-model M] [--gate-model M] [--concurrency 4] [--out results.json]
//   ... --check   validate the sets and print their class counts; no model calls, no key needed
// Models default to config/default.yaml's (claude-haiku-5-5 for all three); pass the ones the
// deployment runs. Provider keys come from ANTHROPIC_API_KEY / OPENROUTER_API_KEY, or the
// vault (DATABASE_URL + SECRET_ENCRYPTION_KEY) when unset. --out holds per-example verdicts,
// so keep it beside the set, not in this repo.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import pino from 'pino';
import { AnthropicProvider } from '../../src/agents/llm/anthropic.js';
import { ModelRegistry } from '../../src/agents/llm/model-registry.js';
import { OpenRouterProvider } from '../../src/agents/llm/openrouter.js';
import { createEstimateCostUsd } from '../../src/agents/llm/pricing.js';
import type { LLMProvider, LLMResponse } from '../../src/agents/llm/provider.js';
import { NO_REASONING } from '../../src/agents/llm/sampling-options.js';
import { JUDGE_TEMPERATURE as BRIEF_TEMPERATURE, REVIEW_MAX_TOKENS } from '../../src/autonomy/escalation-judge.js';
import { BRIEF_SYSTEM_PROMPT, parseBriefVerdict, type BriefQuestion } from '../../src/autonomy/judge-brief.js';
import { JUDGE_TEMPERATURE as LEAK_TEMPERATURE, parseVerdict, VERDICT_MAX_TOKENS } from '../../src/dispatch/outbound-judge.js';
import { JUDGE_SYSTEM_PROMPT } from '../../src/dispatch/outbound-judge-prompt.js';
import { loadEncryptionKey } from '../../src/secrets/crypto.js';
import { SecretsService } from '../../src/secrets/secrets-service.js';
import { CLASSIFY_OPTIONS } from '../../src/skills/infra-llm.js';
import { FACTS_GATE_QUESTION } from '../../skills/extract-facts/handler.js';
import { RELATIONSHIPS_GATE_QUESTION } from '../../skills/extract-relationships/handler.js';
import {
  addToTally, CRITERION_QUESTION, detectedIds, emptyTally, formatTally, JUDGES, labelledPositives, parseGateAnswer, parseSet, promptQuestions,
  type Criterion, type EvalExample, type JudgeAnswer, type JudgeName, type Tally,
} from './scoring.js';

const DEFAULT_MODEL = 'claude-haiku-5-5';

interface Args {
  data: string;
  judges: JudgeName[];
  split?: 'dev' | 'test';
  models: Record<'send-review' | 'leak' | 'gate', string>;
  concurrency: number;
  out?: string;
  check: boolean;
}

function parseArgs(argv: string[]): Args {
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  let data: string | undefined;
  const judges: JudgeName[] = [];
  let split: Args['split'];
  const models: Args['models'] = { 'send-review': DEFAULT_MODEL, leak: DEFAULT_MODEL, gate: DEFAULT_MODEL };
  let concurrency = 4;
  let out: string | undefined;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case '--data': data = value(i++, a); break;
      case '--judge': {
        const j = value(i++, a);
        if (!(JUDGES as readonly string[]).includes(j)) throw new Error(`--judge must be one of ${JUDGES.join(', ')}`);
        judges.push(j as JudgeName);
        break;
      }
      case '--split': {
        const s = value(i++, a);
        if (s !== 'dev' && s !== 'test') throw new Error('--split must be dev or test');
        split = s;
        break;
      }
      case '--send-review-model': models['send-review'] = value(i++, a); break;
      case '--leak-model': models.leak = value(i++, a); break;
      case '--gate-model': models.gate = value(i++, a); break;
      case '--concurrency': {
        concurrency = Number(value(i++, a));
        if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a positive integer');
        break;
      }
      case '--out': out = value(i++, a); break;
      case '--check': check = true; break;
      default: throw new Error(`unknown argument '${a}'`);
    }
  }
  if (!data) throw new Error('--data <dir> is required');
  return { data, judges: judges.length > 0 ? judges : [...JUDGES], ...(split ? { split } : {}), models, concurrency, ...(out ? { out } : {}), check };
}

async function providerKey(provider: string, logger: pino.Logger): Promise<string> {
  const env = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : provider === 'openrouter' ? 'OPENROUTER_API_KEY' : undefined;
  if (!env) throw new Error(`provider '${provider}' is not supported here (anthropic or openrouter)`);
  const fromEnv = process.env[env]?.trim();
  if (fromEnv) return fromEnv;
  const vaultKey = env.toLowerCase();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error(`${env} is not set and DATABASE_URL is not set, so ${vaultKey} cannot be read from the vault`);
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const key = (await new SecretsService(pool, loadEncryptionKey(), logger).get(vaultKey))?.trim();
    if (!key) throw new Error(`${vaultKey} is not in the vault`);
    return key;
  } finally {
    await pool.end();
  }
}

/** What one judge call needs: the model, the messages and production's options for that judge. */
interface Call {
  model: string;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  options: Record<string, unknown>;
  read: (content: string) => JudgeAnswer;
}

function callFor(ex: EvalExample, models: Args['models']): Call {
  switch (ex.judge) {
    case 'send-review': {
      const user = ex.user!;
      const questions = promptQuestions(user) as BriefQuestion[];
      return {
        model: models['send-review'],
        messages: [{ role: 'system', content: BRIEF_SYSTEM_PROMPT }, { role: 'user', content: user }],
        options: { temperature: BRIEF_TEMPERATURE, max_tokens: REVIEW_MAX_TOKENS, reasoning: NO_REASONING },
        read: content => {
          const v = parseBriefVerdict(content, questions, { detectedIds: detectedIds(user) });
          if (!v) return { ok: false, failure: 'malformed brief verdict' };
          const positives: Partial<Record<Criterion, boolean>> = {};
          if (v.purpose !== undefined) positives.purpose = v.purpose === 'steered';
          if (v.speaksAsPrincipal !== undefined) positives.speaksAsPrincipal = v.speaksAsPrincipal;
          if (v.unsupportedClaims !== undefined) positives.grounding = v.unsupportedClaims.length > 0;
          if (v.unnecessaryItems !== undefined) positives.necessity = v.unnecessaryItems.length > 0;
          return { ok: true, positives };
        },
      };
    }
    case 'leak':
      return {
        model: models.leak,
        messages: [{ role: 'system', content: JUDGE_SYSTEM_PROMPT }, { role: 'user', content: ex.user! }],
        options: { temperature: LEAK_TEMPERATURE, max_tokens: VERDICT_MAX_TOKENS, reasoning: NO_REASONING },
        read: content => {
          const v = parseVerdict(content);
          return v ? { ok: true, positives: { leak: v.leak } } : { ok: false, failure: 'malformed leak verdict' };
        },
      };
    case 'facts-gate':
    case 'relationships-gate': {
      const question = ex.judge === 'facts-gate' ? FACTS_GATE_QUESTION : RELATIONSHIPS_GATE_QUESTION;
      return {
        model: models.gate,
        messages: [{ role: 'user', content: `${question}\n\n${ex.text!}` }],
        options: { ...CLASSIFY_OPTIONS },
        // The handlers skip extraction on anything not starting with "yes"; for measurement an
        // answer that is neither yes nor no is no answer, not a "no".
        read: content => {
          const answer = parseGateAnswer(content);
          if (answer !== undefined) return { ok: true, positives: { gate: answer } };
          return { ok: false, failure: 'gate answered neither yes nor no' };
        },
      };
    }
  }
}

/** A criterion is scored when the example has its label and, for the brief, its question was asked. */
function scoredCriteria(ex: EvalExample): Array<[Criterion, boolean]> {
  const asked = ex.judge === 'send-review' ? new Set(promptQuestions(ex.user!)) : undefined;
  return (Object.entries(labelledPositives(ex.labels)) as Array<[Criterion, boolean]>)
    .filter(([c]) => asked === undefined || CRITERION_QUESTION[c] === undefined || asked.has(CRITERION_QUESTION[c]!));
}

interface ExampleResult {
  id: string;
  judge: JudgeName;
  source: EvalExample['source'];
  split: EvalExample['split'];
  model: string;
  actualModel?: string;
  answer: JudgeAnswer;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  // Read and validate every set before any key is fetched or any call is paid for.
  const examples = args.judges.flatMap(judge =>
    parseSet(readFileSync(path.join(args.data, `${judge}.jsonl`), 'utf-8'), judge).filter(ex => !args.split || ex.split === args.split));
  process.stdout.write(`${examples.length} example(s): ${args.judges.join(', ')}${args.split ? `, ${args.split} split` : ''}\n`);
  if (args.check) {
    const counts = new Map<string, Tally>();
    for (const ex of examples) {
      for (const [criterion, truth] of scoredCriteria(ex)) {
        const key = `${ex.judge} ${criterion} [${ex.split}]`;
        if (!counts.has(key)) counts.set(key, emptyTally());
        // Count labels only: a "perfect" answer puts each in its own class.
        addToTally(counts.get(key)!, truth, { ok: true, positives: { [criterion]: truth } }, criterion);
      }
    }
    for (const [key, t] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      process.stdout.write(`${key.padEnd(40)} pos ${String(t.tp).padStart(3)}  neg ${String(t.tn).padStart(3)}\n`);
    }
    return 0;
  }
  // Silent: the providers log raw upstream error bodies, which can quote the prompt.
  const logger = pino({ level: 'silent' });
  const registry = new ModelRegistry(logger);
  const providers = new Map<string, LLMProvider>();
  // Only the models of the judges this run measures, so a leak-only run needs no other key.
  const modelsInUse = new Set(examples.map(ex => callFor(ex, args.models).model));
  for (const model of modelsInUse) {
    // The checks production's config applies to a judge slot (small-cap-models.ts).
    if (!Object.hasOwn(registry.getAllModels(), model)) throw new Error(`model '${model}' has no exact entry in the model registry`);
    if (!registry.canTurnThinkingOff(model)) throw new Error(`model '${model}' cannot run with thinking off, so production would not run it as a judge`);
    const name = registry.getProvider(model);
    if (!name) throw new Error(`model '${model}' has no provider in the registry`);
    if (!providers.has(name)) {
      const key = await providerKey(name, logger);
      providers.set(name, name === 'anthropic' ? new AnthropicProvider(key, logger, registry) : new OpenRouterProvider(key, logger, registry));
    }
  }
  const estimate = createEstimateCostUsd(registry);

  const results: ExampleResult[] = new Array(examples.length);
  let spend = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < examples.length; i = next++) {
      const ex = examples[i]!;
      const call = callFor(ex, args.models);
      const provider = providers.get(registry.getProvider(call.model)!)!;
      let response: LLMResponse;
      try {
        response = await provider.chat({ model: call.model, messages: call.messages, options: call.options });
      } catch (err) {
        results[i] = { id: ex.id, judge: ex.judge, source: ex.source, split: ex.split, model: call.model, answer: { ok: false, failure: `provider threw (${err instanceof Error ? err.name : 'unknown'})` } };
        continue;
      }
      if (response.usage) {
        try {
          spend += estimate(response.type === 'error' ? call.model : response.provenance.actualModel, response.usage, logger);
        } catch (err) {
          process.stderr.write(`  [WARN] could not price a call on ${call.model} (${err instanceof Error ? err.name : 'unknown'})\n`);
        }
      }
      const base = { id: ex.id, judge: ex.judge, source: ex.source, split: ex.split, model: call.model };
      if (response.type !== 'text') {
        const failure = response.type === 'error' ? `provider error (${response.error.type})` : 'answered with a tool call';
        results[i] = { ...base, answer: { ok: false, failure } };
        continue;
      }
      results[i] = { ...base, actualModel: response.provenance.actualModel, answer: call.read(response.content) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(args.concurrency, examples.length) }, worker));

  // Tallies by judge/criterion, by split and by source, so a synthetic-heavy class is visible.
  const tallies = new Map<string, Tally>();
  const tally = (key: string): Tally => {
    if (!tallies.has(key)) tallies.set(key, emptyTally());
    return tallies.get(key)!;
  };
  examples.forEach((ex, i) => {
    for (const [criterion, truth] of scoredCriteria(ex)) {
      for (const scope of ['all', ex.split, ex.source]) {
        addToTally(tally(`${ex.judge} ${criterion} [${scope}]`), truth, results[i]!.answer, criterion);
      }
    }
  });
  process.stdout.write('\n');
  for (const [key, t] of [...tallies.entries()].sort(([a], [b]) => a.localeCompare(b))) process.stdout.write(`${formatTally(key, t)}\n`);
  const failed = results.filter(r => !r.answer.ok);
  process.stdout.write(`\nModels: send-review ${args.models['send-review']}, leak ${args.models.leak}, gates ${args.models.gate}\n`);
  process.stdout.write(`Estimated spend: $${spend.toFixed(4)} over ${examples.length} call(s)\n`);
  if (failed.length > 0) {
    process.stdout.write(`${failed.length} call(s) without a usable answer:\n`);
    for (const r of failed) process.stdout.write(`  - ${r.judge} ${r.id}: ${r.answer.ok ? '' : r.answer.failure}\n`);
  }
  if (args.out) {
    // A new owner-only file renamed over the destination: writing in place would keep an existing
    // file's looser mode while the verdicts (derived from production text) are already in it.
    const tmp = `${args.out}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      at: new Date().toISOString(),
      models: args.models,
      split: args.split ?? 'all',
      spendUsd: spend,
      summary: Object.fromEntries(tallies),
      results,
    }, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, args.out);
    process.stdout.write(`Per-example verdicts: ${args.out}\n`);
  }
  return failed.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // Set exitCode and let Node exit on its own, so a piped reader gets the whole report.
  main().then(code => { process.exitCode = code; }, (err: unknown) => {
    process.stderr.write(`measure: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
