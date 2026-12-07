// src/channels/credential-resolver.ts
// Vault-first credential resolution for channels. Precedence per field:
//   vault  (channel.<name>.<key>)  ▸  env (field.envFallback)  ▸  config (caller-supplied)  ▸  missing
// Config resolution lives in the caller (index.ts) because it depends on already-parsed
// config shapes (e.g. multi-account email); the caller passes the satisfied key names in.
import type { ChannelDescriptor } from './catalog.js';
import { voiceRequiredKeys } from '../speech/selection.js';
import { voiceForProvider } from '../speech/voices.js';

export type CredentialSource = 'vault' | 'env' | 'config' | 'missing';

/**
 * Normalize a raw secret value: trim surrounding whitespace and collapse a blank/
 * whitespace-only result to `undefined` (absent). A whitespace-only credential is unusable
 * at runtime, so it must read as absent.
 *
 * Shared by this gate resolver AND `applyChannelVaultSecrets` so both make the SAME
 * present/absent decision. If only one side trimmed, a whitespace-only vault row could read
 * as `resolvable` on the gate while the adapter sees an empty config value — reintroducing the
 * exact gate/runtime divergence #964 closes.
 */
export function normalizeSecretValue(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export interface CredentialFieldStatus {
  key: string;
  label: string;
  secret: boolean;
  configured: boolean;
  source: CredentialSource;
  /**
   * The stored value when this field is not a secret, so the console can show it on the
   * saved row (#2908). Absent for secrets — this object is what GET /api/registry/channels
   * returns — and absent when the value is only known as "configured" (a config key).
   */
  preview?: string;
}

export interface CredentialResolverDeps {
  /** Narrow view of the vault — only get() is needed. */
  secrets: { get(name: string): Promise<string | null> };
  /** Defaults to process.env. Injected in tests. */
  env?: Record<string, string | undefined>;
  /** Required keys the caller considers satisfied via config/default.yaml (e.g. email accounts). */
  configResolvedKeys?: Set<string>;
  /** Optional logger. A vault read failure is treated as 'missing' (so env/config
   *  fallback still applies) but is logged here rather than swallowed. Omitted in tests. */
  logger?: { warn(obj: unknown, msg: string): void };
}

export interface ChannelCredentialStatus {
  fields: CredentialFieldStatus[];
  /** True when every requiredSecretKeys entry resolves from some source. */
  requiredResolvable: boolean;
}

export async function channelCredentialStatus(
  deps: CredentialResolverDeps,
  descriptor: ChannelDescriptor,
): Promise<ChannelCredentialStatus> {
  const env = deps.env ?? process.env;
  const configKeys = deps.configResolvedKeys ?? new Set<string>();
  const fields: CredentialFieldStatus[] = [];
  /** Cleaned vault/env value per field. Config-sourced keys have no value here. */
  const valueByKey = new Map<string, string | undefined>();

  for (const field of descriptor.credentialFields) {
    // Vault read is isolated per field: a transient vault failure must not abort the
    // whole resolution and falsely report a channel as broken. On error we treat the
    // vault value as absent and fall through to env/config precedence.
    let vaultVal: string | null = null;
    try {
      vaultVal = await deps.secrets.get(`channel.${descriptor.name}.${field.key}`);
    } catch (err) {
      deps.logger?.warn(
        { err, channel: descriptor.name, key: field.key },
        'channel credential vault read failed; treating as missing and falling back to env/config',
      );
    }
    // Normalize before the present/absent check so a whitespace-only value reads as absent —
    // the SAME decision applyChannelVaultSecrets makes when populating config. Without this,
    // a `"   "` vault row would report 'vault'/resolvable here while the adapter saw nothing.
    const vaultClean = normalizeSecretValue(vaultVal);
    const envClean = field.envFallback ? normalizeSecretValue(env[field.envFallback]) : undefined;
    let source: CredentialSource;
    if (vaultClean) source = 'vault';
    else if (envClean) source = 'env';
    else if (configKeys.has(field.key)) source = 'config';
    else source = 'missing';

    const value = vaultClean ?? envClean;
    const status: CredentialFieldStatus = {
      key: field.key,
      label: field.label,
      secret: field.secret,
      configured: source !== 'missing',
      source,
    };
    // Non-secrets only. A secret's value is never copied onto the status the console receives.
    if (!field.secret && value) status.preview = value;
    fields.push(status);
    valueByKey.set(field.key, value);
  }

  const byKey = new Map(fields.map(f => [f.key, f]));
  const configured = (key: string): boolean => byKey.get(key)?.configured === true;
  // A Pocket name does not satisfy Cartesia. The runtime leaves TTS unbuilt
  // in that case, so presence of tts_voice is not enough for the gate.
  const cartesiaVoice = voiceForProvider('cartesia', {
    ttsVoice: valueByKey.get('tts_voice'),
    cartesiaVoiceId: valueByKey.get('cartesia_voice_id'),
  });
  // Voice's cloud keys are required only for the provider actually in use.
  // Every other channel keeps the static list on the descriptor.
  const required = descriptor.name === 'voice'
    ? voiceRequiredKeys({
        sttProvider: valueByKey.get('stt_provider'),
        ttsProvider: valueByKey.get('tts_provider'),
        deepgramConfigured: configured('deepgram_api_key'),
        cartesiaConfigured: configured('cartesia_api_key'),
        voiceConfigured: cartesiaVoice !== undefined,
      })
    : descriptor.requiredSecretKeys;
  const requiredResolvable = required.every((k) => k === 'tts_voice' ? cartesiaVoice !== undefined : configured(k));
  return { fields, requiredResolvable };
}
