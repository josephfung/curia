// intent-check-eval.ts — run the intent check's synthetic evaluation set against a real model
// (#2765) and report recall and precision on the `scheduling` label.
//
// It calls the production IntentChecker.check() through the production InfraLlmService, so the
// prompt, token cap, reasoning setting, timeout and parser are exactly what runs after a live
// turn. Only the model is chosen here: pass the model the fast tier resolves to in prod. The
// model that actually answered is read from each call's llm.call telemetry; an answer from
// another model counts as a failure, not a result.
//
// COSTS MONEY, though little: one fast-tier call per example per run (about 500 input tokens
// each). Ask before running it (principles.md, "Testing and cost"). The script prints the
// estimated spend from the same telemetry.
//
// Usage:
//   pnpm intent-check-eval --model <fast-tier model> [--runs 1] [--fixture <file>] [--json <out.json>]
// The provider key comes from the vault (anthropic_api_key or openrouter_api_key), so it needs
// DATABASE_URL and SECRET_ENCRYPTION_KEY, as the other vault-reading scripts do. Output is the
// rates and the examples that missed, from the committed synthetic set only.
//
// Exit code: 1 when any call failed or a target is missed (recall >= 0.95, precision >= 0.90).

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import pino from 'pino';
import { AnthropicProvider } from '../src/agents/llm/anthropic.js';
import { ModelRegistry } from '../src/agents/llm/model-registry.js';
import { ModelRouter } from '../src/agents/llm/model-router.js';
import { OpenRouterProvider } from '../src/agents/llm/openrouter.js';
import { LLMProviderRouter } from '../src/agents/llm/provider-router.js';
import type { LLMProvider } from '../src/agents/llm/provider.js';
import type { EventBus } from '../src/bus/bus.js';
import { INTENT_LABELS, type IntentLabel } from '../src/bus/events.js';
import { IntentChecker } from '../src/intent/intent-check.js';
import { loadEncryptionKey } from '../src/secrets/crypto.js';
import { SecretsService } from '../src/secrets/secrets-service.js';
import { InfraLlmService } from '../src/skills/infra-llm.js';

export const DEFAULT_FIXTURE = path.resolve(import.meta.dirname, '../tests/fixtures/intent-check/eval-set.json');
/** Initial targets from #2765, to confirm against the first real run. */
export const TARGETS = { recall: 0.95, precision: 0.9 } as const;

export interface EvalExample { text: string; label: IntentLabel; category: string }

export function loadEvalSet(file: string): EvalExample[] {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { examples?: unknown };
  if (!Array.isArray(raw.examples) || raw.examples.length === 0) throw new Error(`${file}: examples must be a non-empty list`);
  const labels: ReadonlySet<string> = new Set(INTENT_LABELS);
  return raw.examples.map((e: unknown, i) => {
    const ex = e as Partial<EvalExample>;
    if (typeof ex.text !== 'string' || ex.text.trim() === '') throw new Error(`${file}: examples[${i}].text must be a non-empty string`);
    if (typeof ex.label !== 'string' || !labels.has(ex.label)) throw new Error(`${file}: examples[${i}].label must be one of ${INTENT_LABELS.join(', ')}`);
    if (typeof ex.category !== 'string' || ex.category === '') throw new Error(`${file}: examples[${i}].category must be a non-empty string`);
    return { text: ex.text, label: ex.label, category: ex.category };
  });
}

/** One run of one example: the labels the check wrote, or why it wrote none. */
export type Answer = { ok: true; labels: IntentLabel[] } | { ok: false; failure: string };

export interface EvalSummary {
  model: string;
  runs: number;
  /** Of `scheduling` example runs, the share labelled `scheduling`. */
  recall: number | null;
  /** Of runs labelled `scheduling`, the share whose example is `scheduling`. */
  precision: number | null;
  failures: number;
  estimatedCostUsd: number;
  /** Example runs whose label was wrong. */
  wrong: Array<{ text: string; category: string; expected: IntentLabel; got: IntentLabel[] }>;
}

/** Rates over every run. A failed call decides nothing, so it counts in neither rate. */
export function summarize(model: string, runs: number, results: Array<{ example: EvalExample; answers: Answer[] }>, estimatedCostUsd = 0): EvalSummary {
  let tp = 0; let fn = 0; let fp = 0; let failures = 0;
  const wrong: EvalSummary['wrong'] = [];
  for (const { example, answers } of results) {
    for (const answer of answers) {
      if (!answer.ok) { failures += 1; continue; }
      const said = answer.labels.includes('scheduling');
      const truth = example.label === 'scheduling';
      if (said && truth) tp += 1;
      else if (!said && truth) fn += 1;
      else if (said && !truth) fp += 1;
      if (said !== truth) wrong.push({ text: example.text, category: example.category, expected: example.label, got: answer.labels });
    }
  }
  return {
    model,
    runs,
    recall: tp + fn === 0 ? null : tp / (tp + fn),
    precision: tp + fp === 0 ? null : tp / (tp + fp),
    failures,
    estimatedCostUsd,
    wrong,
  };
}

export function meetsTargets(s: EvalSummary): boolean {
  return s.failures === 0 && s.recall !== null && s.recall >= TARGETS.recall && s.precision !== null && s.precision >= TARGETS.precision;
}

export interface Args { model: string; runs: number; fixture: string; jsonOut?: string }

const FLAGS = new Set(['--model', '--runs', '--fixture', '--json']);

/** Strict: every argument is a known flag followed by a value. */
export function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    if (!FLAGS.has(flag)) throw new Error(`unknown argument '${flag}' (use --model, --runs, --fixture, --json, each followed by a value)`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    if (values.has(flag)) throw new Error(`${flag} given twice`);
    values.set(flag, value);
  }
  const model = values.get('--model');
  if (!model) throw new Error('--model is required (the model the fast tier resolves to in prod)');
  const runs = Number(values.get('--runs') ?? '1');
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('--runs must be an integer from 1 to 10');
  return { model, runs, fixture: values.get('--fixture') ?? DEFAULT_FIXTURE, jsonOut: values.get('--json') };
}

interface Captured { labels?: IntentLabel[]; actualModel?: string; cost: number }

/** Keeps each intent.checked's labels and each llm.call's model and cost; nothing else. */
function capturingBus(sink: Captured): EventBus {
  return {
    publish: async (_layer: string, event: { type?: string; payload?: Record<string, unknown> }) => {
      if (event.type === 'intent.checked') sink.labels = event.payload?.['labels'] as IntentLabel[];
      if (event.type === 'llm.call') {
        const actual = event.payload?.['actualModel'];
        const cost = event.payload?.['estimatedCostUsd'];
        sink.actualModel = typeof actual === 'string' ? actual : '';
        sink.cost += typeof cost === 'number' ? cost : 0;
      }
    },
  } as unknown as EventBus;
}

async function readProviderKey(provider: string, logger: pino.Logger): Promise<string> {
  const vaultKey = provider === 'anthropic' ? 'anthropic_api_key' : provider === 'openrouter' ? 'openrouter_api_key' : undefined;
  if (!vaultKey) throw new Error(`provider '${provider}' is not supported by this script (anthropic or openrouter)`);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error(`DATABASE_URL is not set, so ${vaultKey} cannot be read from the vault`);
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const key = (await new SecretsService(pool, loadEncryptionKey(), logger).get(vaultKey))?.trim();
    if (!key) throw new Error(`${vaultKey} is not in the vault`);
    return key;
  } finally {
    await pool.end();
  }
}

/** Whether the model that answered is the one asked for (a dated variant of it counts). */
function sameModel(requested: string, actual: string): boolean {
  return actual === requested || actual.startsWith(`${requested}-`);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const examples = loadEvalSet(args.fixture);
  const logger = pino({ level: 'warn' });
  const registry = new ModelRegistry(logger);
  if (!Object.hasOwn(registry.getAllModels(), args.model)) throw new Error(`model '${args.model}' has no exact entry in the model registry`);
  const providerName = registry.getProvider(args.model);
  if (!providerName) throw new Error(`model '${args.model}' has no provider in the registry`);
  const key = await readProviderKey(providerName, logger);
  const provider: LLMProvider = providerName === 'anthropic'
    ? new AnthropicProvider(key, logger, registry)
    : new OpenRouterProvider(key, logger, registry);
  const router = new LLMProviderRouter(registry, new Map([[providerName, provider]]));
  const tiers = { fast: { model: args.model }, standard: { model: args.model }, powerful: { model: args.model } };
  const modelRouter = new ModelRouter({ tiers, default_tier: 'fast' }, registry, logger);
  const sink: Captured = { cost: 0 };
  const bus = capturingBus(sink);
  const infra = new InfraLlmService(router, modelRouter, bus, logger, registry);
  const checker = new IntentChecker({ bus, logger, infraLlm: (scope) => infra.scoped(scope), fastModel: () => args.model });

  const results: Array<{ example: EvalExample; answers: Answer[] }> = [];
  for (const [i, example] of examples.entries()) {
    const answers: Answer[] = [];
    for (let run = 0; run < args.runs; run++) {
      sink.labels = undefined;
      sink.actualModel = undefined;
      await checker.check({ taskEventId: `eval-${i}-${run}`, conversationId: 'eval', channelId: 'eval', text: example.text });
      if (sink.actualModel !== undefined && !sameModel(args.model, sink.actualModel)) answers.push({ ok: false, failure: `answered by ${sink.actualModel}` });
      else if (sink.labels === undefined) answers.push({ ok: false, failure: 'no event written (see the warn log)' });
      else answers.push({ ok: true, labels: sink.labels });
    }
    results.push({ example, answers });
  }

  const summary = summarize(args.model, args.runs, results, sink.cost);
  const pct = (r: number | null): string => r === null ? 'n/a' : `${(r * 100).toFixed(1)}%`;
  process.stdout.write(
    `${args.model}: recall ${pct(summary.recall)} (target ${TARGETS.recall * 100}%), precision ${pct(summary.precision)} ` +
    `(target ${TARGETS.precision * 100}%), failures ${summary.failures}, ${examples.length} examples × ${args.runs} runs, ` +
    `estimated spend $${summary.estimatedCostUsd.toFixed(4)}\n`,
  );
  for (const w of summary.wrong) {
    process.stdout.write(`  ${w.expected === 'scheduling' ? 'MISSED  ' : 'OVER    '} [${w.category}] ${JSON.stringify(w.text)} → ${w.got.join(',')}\n`);
  }
  if (args.jsonOut) writeFileSync(args.jsonOut, `${JSON.stringify(summary, null, 2)}\n`);
  return meetsTargets(summary) ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => process.exit(code), (err: unknown) => {
    process.stderr.write(`FAIL — ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
