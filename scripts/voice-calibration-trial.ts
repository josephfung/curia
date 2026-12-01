// voice-calibration-trial.ts — run the deep dive's writing-voice calibration (#2802) once against a
// real mailbox and real models, writing nothing back: the calibrated draft, the outcome and the
// shadow pairs go to a local directory for review.
//
// It calls the production calibrateVoiceDraft(), so the sample, prompts, tiers' reasoning, bounds
// and parsers are exactly what the deep dive runs. Only the models are chosen here: pass the ones
// the standard and powerful tiers resolve to in the instance being calibrated, with their reasoning
// effort when the tier sets one (principles.md: a run mirrors the production call site's options).
//
// READ-ONLY against the instance: it reads the stored history summary and the writing-voice draft
// (or --draft), the principal mailboxes and the vault, and lists and reads mail through Nylas.
// Working-doc writes are kept in memory; nothing is written to the database or the mailbox.
//
// COSTS MONEY: at most 213 model calls (about 150 standard-tier shadow replies, 3 powerful-tier
// edits calls and 45 powerful-tier judgements). Ask before running it (principles.md, "Testing and
// cost"). The spend is printed from the calls' llm.call telemetry.
//
// Usage:
//   pnpm voice-calibration-trial --standard <model> --powerful <model> --out <dir>
//     [--standard-effort <none|low|medium|high|max>] [--powerful-effort <...>] [--draft <file.md>]
// Needs DATABASE_URL and SECRET_ENCRYPTION_KEY (the vault, as the other vault-reading scripts). The
// Nylas key and region, and the provider keys, come from the vault, as the app reads them
// (NYLAS_API_KEY / NYLAS_REGION in the environment are the fallback).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import pino from 'pino';
import { AnthropicProvider } from '../src/agents/llm/anthropic.js';
import { ModelRegistry } from '../src/agents/llm/model-registry.js';
import { ModelRouter } from '../src/agents/llm/model-router.js';
import { OpenRouterProvider } from '../src/agents/llm/openrouter.js';
import { createEstimateCostUsd } from '../src/agents/llm/pricing.js';
import { LLMProviderRouter } from '../src/agents/llm/provider-router.js';
import type { LLMProvider } from '../src/agents/llm/provider.js';
import type { ReasoningEffort } from '../src/agents/llm/sampling-options.js';
import type { EventBus } from '../src/bus/bus.js';
import { WorkingDocsRepo } from '../src/db/working-docs-repo.js';
import type { ExecutiveProfile } from '../src/executive/types.js';
import { parseNylasRegion, nylasApiUri } from '../src/nylas/region.js';
import { calibrateVoiceDraft } from '../src/onboarding/deep-dive/calibration.js';
import { DRAFT_PATHS } from '../src/onboarding/deep-dive/paths.js';
import { parseStoredSummary, SUMMARY_PATH } from '../src/onboarding/deep-dive/run.js';
import { PrincipalMailboxes } from '../src/principal-mailboxes/service.js';
import { PrincipalMailboxStore } from '../src/principal-mailboxes/store.js';
import { loadEncryptionKey } from '../src/secrets/crypto.js';
import { SecretsService } from '../src/secrets/secrets-service.js';

const EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'max'];

export interface Args {
  standard: string;
  powerful: string;
  standardEffort?: ReasoningEffort;
  powerfulEffort?: ReasoningEffort;
  out: string;
  draft?: string;
}

const FLAGS = new Set(['--standard', '--powerful', '--standard-effort', '--powerful-effort', '--out', '--draft']);

/** Strict: every argument is a known flag followed by a value. */
export function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    if (!FLAGS.has(flag)) throw new Error(`unknown argument '${flag}' (use ${[...FLAGS].join(', ')}, each followed by a value)`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    if (values.has(flag)) throw new Error(`${flag} given twice`);
    values.set(flag, value);
  }
  const need = (flag: string): string => {
    const v = values.get(flag);
    if (!v) throw new Error(`${flag} is required`);
    return v;
  };
  const effort = (flag: string): ReasoningEffort | undefined => {
    const v = values.get(flag);
    if (v === undefined) return undefined;
    if (!(EFFORTS as readonly string[]).includes(v)) throw new Error(`${flag} must be one of ${EFFORTS.join(', ')}`);
    return v as ReasoningEffort;
  };
  const standardEffort = effort('--standard-effort');
  const powerfulEffort = effort('--powerful-effort');
  const draft = values.get('--draft');
  return {
    standard: need('--standard'),
    powerful: need('--powerful'),
    out: need('--out'),
    ...(standardEffort ? { standardEffort } : {}),
    ...(powerfulEffort ? { powerfulEffort } : {}),
    ...(draft ? { draft } : {}),
  };
}

/** Sums llm.call spend; drops every other event. */
function spendBus(sink: { cost: number; calls: number }): EventBus {
  return {
    publish: async (_layer: string, event: { type?: string; payload?: Record<string, unknown> }) => {
      if (event.type !== 'llm.call') return;
      const cost = event.payload?.['estimatedCostUsd'];
      sink.cost += typeof cost === 'number' ? cost : 0;
      sink.calls += 1;
    },
  } as unknown as EventBus;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const logger = pino({ level: 'info' });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');

  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const secrets = new SecretsService(pool, loadEncryptionKey(), logger);
    const nylasKey = (await secrets.get('channel.email.nylas_api_key'))?.trim() || process.env.NYLAS_API_KEY?.trim();
    if (!nylasKey) throw new Error('no Nylas API key: channel.email.nylas_api_key is not in the vault and NYLAS_API_KEY is not set');
    const region =
      parseNylasRegion((await secrets.get('channel.email.nylas_region'))?.trim()) ?? parseNylasRegion(process.env.NYLAS_REGION) ?? 'us';
    const registry = new ModelRegistry(logger);
    const providers = new Map<string, LLMProvider>();
    for (const model of [args.standard, args.powerful]) {
      if (!Object.hasOwn(registry.getAllModels(), model)) throw new Error(`model '${model}' has no exact entry in the model registry`);
      const name = registry.getProvider(model);
      if (name !== 'anthropic' && name !== 'openrouter') throw new Error(`model '${model}': provider '${name}' is not supported here (anthropic or openrouter)`);
      if (providers.has(name)) continue;
      const vaultKey = name === 'anthropic' ? 'anthropic_api_key' : 'openrouter_api_key';
      const key = (await secrets.get(vaultKey))?.trim();
      if (!key) throw new Error(`${vaultKey} is not in the vault`);
      providers.set(name, name === 'anthropic' ? new AnthropicProvider(key, logger, registry) : new OpenRouterProvider(key, logger, registry));
    }
    const tier = (model: string, effort?: ReasoningEffort) => ({ model, ...(effort ? { reasoning: { effort } } : {}) });
    const modelRouter = new ModelRouter(
      { tiers: { fast: tier(args.standard), standard: tier(args.standard, args.standardEffort), powerful: tier(args.powerful, args.powerfulEffort) }, default_tier: 'standard' },
      registry,
      logger,
    );

    // Reads go to the database; writes stay in memory and are saved to --out.
    const docs = new WorkingDocsRepo(pool, logger);
    const written = new Map<string, string>();
    const workingDocsRepo = {
      read: async (p: string) => (written.has(p) ? { body: written.get(p)!, version: 1 } : docs.read(p)),
      create: async (d: { path: string; body: string }) => void written.set(d.path, d.body),
      update: async (p: string, d: { body: string }) => {
        written.set(p, d.body);
        return { ok: true as const };
      },
    };
    const summaryDoc = await docs.read(SUMMARY_PATH);
    if (!summaryDoc) throw new Error(`no stored history summary at ${SUMMARY_PATH}: run the deep dive first`);
    const summary = parseStoredSummary(summaryDoc.body);
    const draftBody = args.draft ? readFileSync(args.draft, 'utf8') : (await docs.read(DRAFT_PATHS['writing-voice']))?.body;
    if (!draftBody) throw new Error(`no writing-voice draft at ${DRAFT_PATHS['writing-voice']}: pass --draft <file>`);

    // The rest of the voice, as ExecutiveProfileService loads it; the guide under test is the draft's.
    const profileRow = await pool.query<{ config: ExecutiveProfile }>(
      `SELECT v.config FROM executive_profile_current c JOIN executive_profile_versions v ON v.id = c.version_id`,
    );
    const stored = profileRow.rows[0]?.config;
    if (!stored?.writingVoice) throw new Error('no executive profile in the database');
    const profile: ExecutiveProfile = stored;

    const mailboxes = new PrincipalMailboxes({
      store: new PrincipalMailboxStore(pool, logger),
      secrets,
      apiKey: () => nylasKey,
      apiUri: () => nylasApiUri(region),
      logger,
    });
    const mailboxIds = (await mailboxes.list()).map((m) => m.id);
    const sink = { cost: 0, calls: 0 };
    const result = await calibrateVoiceDraft(
      {
        mailboxes,
        workingDocsRepo: workingDocsRepo as never,
        providerRouter: new LLMProviderRouter(registry, providers),
        modelRouter,
        bus: spendBus(sink),
        estimateCost: createEstimateCostUsd(registry),
        modelRegistry: registry,
        executiveProfile: { get: () => profile },
        logger,
      },
      { draftBody, summary, mailboxIds },
    );

    mkdirSync(args.out, { recursive: true });
    writeFileSync(path.join(args.out, 'record.json'), JSON.stringify({ args, record: result.record }, null, 2) + '\n');
    writeFileSync(path.join(args.out, 'draft-before.md'), draftBody);
    if (result.body !== null) writeFileSync(path.join(args.out, 'draft-after.md'), result.body);
    for (const [p, body] of written) writeFileSync(path.join(args.out, path.basename(p)), body);
    const r = result.record;
    process.stdout.write(
      `outcome: ${r.status} (${r.reason ?? 'no reason'})\n` +
        r.rounds.map((x) => `round ${x.round}: ${x.edits} edits, held-back ${x.wins}–${x.losses} (${x.noVotes} no vote) → ${x.kept ? 'kept' : 'discarded'}\n`).join('') +
        `calls: ${r.calls} (${r.failedCalls} failed), Nylas requests: ${r.requests}, spend: $${r.spendUsd.toFixed(2)}\n` +
        `output: ${args.out}\n`,
    );
    return r.status === 'failed' ? 1 : 0;
  } finally {
    await pool.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`voice-calibration-trial: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
