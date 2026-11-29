// seed-vault.ts — one-time / idempotent migration of plaintext env secrets into
// the encrypted vault (#911). The vault `set()` is an upsert, so re-running is safe.
//
// Run for a manual migration (reads the current .env):
//   pnpm run seed-vault
// Add a single secret later — scope the run with SEED_VAULT_ONLY, or every other secret
// in .env is re-upserted too:
//   SEED_VAULT_ONLY=channel.email.nylas_api_key NYLAS_API_KEY=nyk_... pnpm run seed-vault
//
// A second list, SEED_IF_ABSENT_NAMES, is seeded only when the vault has no value for it, so a
// re-run of the installer never clobbers a value the operator changed in the console (#2357).
//
// Invoked by scripts/setup.sh after migrations for fresh installs.
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import pino from 'pino';
import { loadEncryptionKey } from '../src/secrets/crypto.js';
import { SecretsService } from '../src/secrets/secrets-service.js';
import { FLAT_PRINCIPAL_MAILBOX_KEYS } from '../src/principal-mailboxes/secrets.js';

const logger = pino({ name: 'seed-vault' });

// Canonical list of secrets migrated into the vault (#911). Each vault key's env var is
// its UPPER_SNAKE_CASE form (the same name.toUpperCase() convention used by the
// execution layer's ctx.secret()), except the dotted channel keys in SEED_ENV_VARS.
// Order is irrelevant — set() is an upsert.
export const SEED_SECRET_NAMES = [
  // bootstrap/config-scoped (resolved at boot by applyVaultSecrets)
  'anthropic_api_key',
  'openai_api_key',
  'openrouter_api_key',
  'aws_access_key_id',
  'aws_secret_access_key',
  'embedding_api_key',
  'api_token',
  'web_app_bootstrap_secret',
  // Channel credentials use their canonical channel.<name>.<key> vault name, which is
  // what the console reads and writes; SEED_ENV_VARS maps each to its env var.
  'channel.email.nylas_api_key',
  // Signal phone number is NOT seeded — it is the canonical channel.signal.phone_number key
  // written via the console (or read from SIGNAL_PHONE_NUMBER env as back-compat), the same
  // as signal_socket_path which was never seeded (#1140).
  // skill-scoped (resolved at call time by ctx.secret)
  // Flat principal-mailbox keys: boot migrates them into the registry, then deletes them (#2475).
  // Seeded from .env only while the registry is empty (seedVault's flatKeysManaged).
  'ceo_nylas_grant_id',
  'ceo_self_email',
  'tavily_api_key',
  // Google Workspace OAuth (#913). Two consumers: the drive-download-file skill
  // (via ctx.secret) and the google-workspace MCP subprocess (resolved at spawn
  // time in mcp-loader). Seeded here so both read from the vault, not .env.
  'google_oauth_client_id',
  'google_oauth_client_secret',
  'curia_google_email',
] as const;

// Env vars for vault names whose UPPER_SNAKE_CASE form is not a usable env var name
// (the dotted channel keys). Matches the channel catalog's envFallback.
const SEED_ENV_VARS: Readonly<Record<string, string>> = {
  'channel.email.nylas_api_key': 'NYLAS_API_KEY',
  // Transient installer-provided LiveKit values (#2357); never read from a persistent .env.
  'channel.voice.livekit_url': 'SEED_LIVEKIT_URL',
  'channel.voice.livekit_api_key': 'SEED_LIVEKIT_API_KEY',
  'channel.voice.livekit_api_secret': 'SEED_LIVEKIT_API_SECRET',
  // Fresh installs select local speech. Absent on an upgrade, so an existing
  // cloud choice is never replaced.
  'channel.voice.stt_provider': 'SEED_STT_PROVIDER',
  'channel.voice.tts_provider': 'SEED_TTS_PROVIDER',
};

// Vault values the installer writes only when the vault has none. Unlike SEED_SECRET_NAMES
// these are never upserted: an existing value (e.g. edited in the console) always wins.
export const SEED_IF_ABSENT_NAMES = [
  'channel.voice.livekit_url',
  'channel.voice.livekit_api_key',
  'channel.voice.livekit_api_secret',
  'channel.voice.stt_provider',
  'channel.voice.tts_provider',
] as const;

/** The one SEED_IF_ABSENT_NAMES value that is not a secret, so it may appear in logs. */
const LIVEKIT_URL_NAME = 'channel.voice.livekit_url';

/** The env var a seeded vault name is read from. */
export function seedEnvVar(name: string): string {
  return SEED_ENV_VARS[name] ?? name.toUpperCase();
}

// The subset of secrets that MUST exist in the vault for a working install. Their
// absence is not "feature off" — it's a broken deploy: api_token gates HTTP auth (a
// missing token disables auth entirely, see src/channels/http/auth.ts and the boot guard
// in src/index.ts), and web_app_bootstrap_secret gates web login. setup.sh runs
// verifyRequiredSecrets() after seeding so a partial/failed seed fails loudly instead of
// producing a half-configured (and possibly auth-disabled) install (#911).
//
// LLM provider keys (anthropic_api_key, openrouter_api_key, aws_access_key_id /
// aws_secret_access_key) are deliberately NOT here: no single provider is mandatory. Which
// ones an install needs depends on how model_routing.tiers is configured, which this
// script cannot see. src/index.ts enforces it at boot — every tier-mapped model's provider
// must be registered — and names the tier, model and provider when one is not (#1766).
// The installers know which provider they set up, and pass its keys in SEED_VAULT_REQUIRE
// to have them checked too (#2749).
export const REQUIRED_SECRET_NAMES = [
  'api_token',
  'web_app_bootstrap_secret',
] as const;

/**
 * Confirm each required secret has a row in the vault. Returns the names of any that are
 * missing so the caller can fail loudly. Reads via SecretsService.get, so a present-but-
 * undecryptable row surfaces as a thrown error rather than a false "present".
 */
export async function verifyRequiredSecrets(
  secrets: SecretsService,
  log: pino.Logger,
  extra: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const required = [...new Set<string>([...REQUIRED_SECRET_NAMES, ...extra])];
  const missing: string[] = [];
  for (const name of required) {
    // Treat an empty or whitespace-only value as missing, not present. An empty (or
    // blank) api_token would pass a bare null-check but disables HTTP auth —
    // validateBearerToken() treats "" as "no token configured" — so an unusable vault
    // state must fail loudly here, matching the falsy-check boot guard in src/index.ts.
    const value = await secrets.get(name);
    if (value === null || value.trim() === '') missing.push(name);
  }
  if (missing.length > 0) {
    log.error({ missing }, 'Required secrets missing from vault');
  } else {
    log.info({ required }, 'Required secrets present in vault');
  }
  return missing;
}

/**
 * Read each migrated secret from `env` (by its seedEnvVar() name) and upsert any
 * present, non-empty value into the vault. SEED_IF_ABSENT_NAMES are written only when the
 * vault has no value for them (reported in `kept` otherwise, and in `keptDiffers` with a warning
 * when the kept value is not the one offered). Absent/empty values are skipped, never
 * cleared — this is additive so a partial env (e.g. no Signal configured) is fine.
 * Never logs secret values, only their names (the LiveKit URL, not a secret, is the exception).
 */
export async function seedVault(
  secrets: SecretsService,
  env: NodeJS.ProcessEnv,
  log: pino.Logger,
  options: {
    only?: ReadonlySet<string>;
    /** True once the principal mailbox registry has rows (#2475): the flat keys are retired
     *  then (boot deletes them), so a .env value would only be written to be deleted. */
    flatKeysManaged?: () => Promise<boolean>;
  } = {},
): Promise<{ seeded: string[]; skipped: string[]; kept: string[]; keptDiffers: string[] }> {
  const seeded: string[] = [];
  const skipped: string[] = [];
  const kept: string[] = [];
  const keptDiffers: string[] = [];
  let flatManaged: boolean | undefined;
  for (const name of SEED_SECRET_NAMES) {
    // `only` scopes a run to the named secrets. The CLI loads the whole .env, so without
    // it "add one key" would also re-upsert every other secret .env happens to hold,
    // overwriting newer vault values with whatever plaintext is lying there.
    if (options.only && !options.only.has(name)) {
      skipped.push(name);
      continue;
    }
    // Trim before checking and storing: a copy-pasted value often carries a trailing
    // newline, and a whitespace-only value (e.g. ` `) is unusable at runtime — the
    // Anthropic client, HTTP auth, and Signal account id all reject it. Treating a
    // blank-after-trim value as absent keeps an invalid placeholder out of the vault so
    // verifyRequiredSecrets() and the boot guards see the true "missing" state.
    const value = env[seedEnvVar(name)]?.trim();
    if (value === undefined || value === '') {
      skipped.push(name);
      continue;
    }
    if (FLAT_PRINCIPAL_MAILBOX_KEYS.has(name) && options.flatKeysManaged) {
      flatManaged ??= await options.flatKeysManaged();
      if (flatManaged) {
        log.warn({ name }, 'Not seeding a flat principal-mailbox key: the console manages it once a mailbox is registered');
        skipped.push(name);
        continue;
      }
    }
    await secrets.set(name, value);
    seeded.push(name);
  }
  for (const name of SEED_IF_ABSENT_NAMES) {
    if (options.only && !options.only.has(name)) {
      skipped.push(name);
      continue;
    }
    const value = env[seedEnvVar(name)]?.trim();
    if (value === undefined || value === '') {
      skipped.push(name);
      continue;
    }
    const existing = await secrets.get(name);
    if (existing !== null) {
      kept.push(name);
      if (existing === value) {
        log.info({ name }, 'Keeping existing vault value');
      } else {
        // A rerun offered something else (e.g. a corrected domain). The vault value wins,
        // so say so. Only the URL is shown: the key and secret are never logged.
        keptDiffers.push(name);
        log.warn(
          name === LIVEKIT_URL_NAME ? { name, kept: existing, offered: value } : { name },
          'Keeping the existing vault value, which differs from the one offered; change it under Settings → Channels → Voice',
        );
      }
      continue;
    }
    await secrets.set(name, value);
    seeded.push(name);
  }
  log.info({ seeded, skipped, kept, keptDiffers }, 'Vault seeding complete');
  return { seeded, skipped, kept, keptDiffers };
}

/**
 * True when the principal mailbox registry has any row (#2475). A database migrated to before
 * the registry existed (no table yet) has none.
 */
export async function principalRegistryHasRows(pool: pg.Pool): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ any: boolean }>('SELECT EXISTS (SELECT 1 FROM principal_mailboxes) AS any');
    return rows[0]?.any === true;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return false; // undefined_table
    throw err;
  }
}

/**
 * Parse a comma-separated list of vault names from env var `varName`. Unknown names are an
 * error rather than ignored: a typo would otherwise seed or check nothing and report success.
 */
function parseVaultNames(varName: string, raw: string | undefined): ReadonlySet<string> | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const names = raw.split(',').map(n => n.trim()).filter(n => n.length > 0);
  const known = new Set<string>([...SEED_SECRET_NAMES, ...SEED_IF_ABSENT_NAMES]);
  const unknown = names.filter(n => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(`${varName} names unknown secret(s): ${unknown.join(', ')}. Known: ${[...known].join(', ')}`);
  }
  return new Set(names);
}

/** Parse SEED_VAULT_ONLY: the vault names a run is scoped to. */
export function parseSeedOnly(raw: string | undefined): ReadonlySet<string> | undefined {
  return parseVaultNames('SEED_VAULT_ONLY', raw);
}

/**
 * Parse SEED_VAULT_REQUIRE: vault names SEED_VAULT_VERIFY checks besides REQUIRED_SECRET_NAMES.
 * The installers pass the model provider's keys here (#2749).
 */
export function parseSeedRequire(raw: string | undefined): ReadonlySet<string> {
  return parseVaultNames('SEED_VAULT_REQUIRE', raw) ?? new Set();
}

// CLI entry — only when executed directly (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    logger.error('seed-vault: DATABASE_URL is not set');
    process.exit(1);
    throw new Error('unreachable'); // guards against process.exit mocks (mirrors the key branch below)
  }
  let key: Buffer;
  try {
    key = loadEncryptionKey();
  } catch (err) {
    logger.error({ err }, 'seed-vault: SECRET_ENCRYPTION_KEY is missing or invalid');
    process.exit(1);
    throw new Error('unreachable'); // guards against process.exit mocks
  }
  let only: ReadonlySet<string> | undefined;
  let alsoRequired: ReadonlySet<string>;
  try {
    only = parseSeedOnly(process.env.SEED_VAULT_ONLY);
    alsoRequired = parseSeedRequire(process.env.SEED_VAULT_REQUIRE);
  } catch (err) {
    logger.error({ err }, 'seed-vault: invalid SEED_VAULT_ONLY or SEED_VAULT_REQUIRE');
    process.exit(1);
    throw new Error('unreachable'); // guards against process.exit mocks
  }
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const secrets = new SecretsService(pool, key, logger);
  seedVault(secrets, process.env, logger, { only, flatKeysManaged: () => principalRegistryHasRows(pool) })
    .then(async () => {
      // setup.sh sets SEED_VAULT_VERIFY=1 so a partial/failed seed (e.g. the resume path
      // where api_token was never persisted) fails the install loudly instead of booting
      // with auth disabled. Ad-hoc single-secret runs (no flag) skip the required check.
      if (process.env.SEED_VAULT_VERIFY === '1') {
        const missing = await verifyRequiredSecrets(secrets, logger, alsoRequired);
        if (missing.length > 0) {
          logger.error(
            { missing },
            'seed-vault: required secrets are not in the vault after seeding — install is incomplete',
          );
          await pool.end();
          process.exit(1);
        }
      }
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error({ err }, 'seed-vault: fatal error');
      await pool.end();
      process.exit(1);
    });
}
