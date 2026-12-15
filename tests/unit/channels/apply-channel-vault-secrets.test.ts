import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import type { Config } from '../../../src/config.js';
import { DEFAULT_VOICE_LIVEKIT_MANAGEMENT_URL } from '../../../src/config.js';
import { applyChannelVaultSecrets } from '../../../src/channels/apply-channel-vault-secrets.js';

const logger = pino({ level: 'silent' });

// Minimal config covering every field the overlay touches (mirrors apply-vault-secrets.test.ts).
function baseConfig(): Config {
  return {
    databaseUrl: 'postgres://x',
    anthropicApiKey: undefined,
    openaiApiKey: undefined,
    openrouterApiKey: undefined,
    awsAccessKeyId: undefined,
    awsSecretAccessKey: undefined,
    awsRegion: undefined,
    awsBedrockTimeoutMs: 120000,
    embeddingBaseUrl: undefined,
    embeddingModel: undefined,
    embeddingApiKey: undefined,
    embeddingModelDir: '/srv/curia/models/embedding/all-MiniLM-L6-v2',
    logLevel: 'info',
    httpPort: 3000,
    apiToken: undefined,
    webAppBootstrapSecret: undefined,
    appOrigin: undefined,
    timezone: 'UTC',
    browserCdpUrl: undefined,
    nylasApiKey: undefined,
    nylasRegion: 'us',
    nylasPollingIntervalMs: 30000,
    ceoSignalNumber: undefined,
    signalSocketPath: undefined,
    signalPhoneNumber: undefined,
    signalVoiceCallsEnabled: false,
    signalPulseSocketPath: undefined,
    signalVoiceMaxCallSeconds: 600,
    signalVoicePrincipalMaxCallSeconds: 7200,
    slackBotToken: undefined,
    slackAppToken: undefined,
    smsApiKey: undefined,
    smsFromNumber: undefined,
    smsWebhookPublicKey: undefined,
    voiceLivekitUrl: undefined,
    voiceLivekitApiKey: undefined,
    voiceLivekitApiSecret: undefined,
    voiceLivekitManagementUrl: DEFAULT_VOICE_LIVEKIT_MANAGEMENT_URL,
    voiceDeepgramApiKey: undefined,
    voiceCartesiaApiKey: undefined,
    voiceCartesiaVoiceId: undefined,
    voiceTtsVoice: undefined,
    voiceSttProvider: undefined,
    voiceTtsProvider: undefined,
    speechServiceUrl: undefined,
    voiceModel: undefined,
  };
}

// A vault fake whose get() is a spy, so tests can assert exactly which keys were read.
function fakeSecrets(values: Record<string, string>) {
  return { get: vi.fn(async (name: string) => values[name] ?? null) };
}

describe('applyChannelVaultSecrets', () => {
  it('populates config from allowlisted channel credentials including vault-only voice keys', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({
      'channel.email.nylas_api_key': 'nyk_vault',
      'channel.signal.phone_number': '+15550001111',
      'channel.signal.socket_path': '/run/signal/socket',
      'channel.slack.bot_token': 'xoxb-vault',
      'channel.slack.app_token': 'xapp-vault',
      'channel.sms.api_key': 'KEY_vault',
      'channel.sms.from_number': '+15550002222',
      'channel.sms.webhook_public_key': 'pubkey_vault',
      'channel.voice.livekit_url': 'wss://voice.example.test',
      'channel.voice.livekit_api_key': 'lk_key',
      'channel.voice.livekit_api_secret': 'lk_secret',
      'channel.voice.deepgram_api_key': 'dg_secret',
      'channel.voice.cartesia_api_key': 'cartesia_secret',
      'channel.voice.cartesia_voice_id': 'voice_abc123',
    });

    await applyChannelVaultSecrets(config, secrets, {}, logger);

    expect(config.nylasApiKey).toBe('nyk_vault');
    expect(config.signalPhoneNumber).toBe('+15550001111');
    expect(config.signalSocketPath).toBe('/run/signal/socket');
    expect(config.slackBotToken).toBe('xoxb-vault');
    expect(config.slackAppToken).toBe('xapp-vault');
    expect(config.smsApiKey).toBe('KEY_vault');
    expect(config.smsFromNumber).toBe('+15550002222');
    expect(config.smsWebhookPublicKey).toBe('pubkey_vault');
    expect(config.voiceLivekitUrl).toBe('wss://voice.example.test');
    expect(config.voiceLivekitApiKey).toBe('lk_key');
    expect(config.voiceLivekitApiSecret).toBe('lk_secret');
    expect(config.voiceDeepgramApiKey).toBe('dg_secret');
    expect(config.voiceCartesiaApiKey).toBe('cartesia_secret');
    expect(config.voiceCartesiaVoiceId).toBe('voice_abc123');
    expect(config.voiceTtsVoice).toBeUndefined();
  });

  it('activates Signal from a console-only entry — channel.signal.phone_number alone, no flat bootstrap, no env', async () => {
    // baseConfig().signalPhoneNumber is undefined: there is no flat-key bootstrap value to
    // fall back on, so this proves the console-written key alone populates config (#1140).
    const config = baseConfig();
    const secrets = fakeSecrets({
      'channel.signal.phone_number': '+15550009999',
      'channel.signal.socket_path': '/run/signal/socket',
    });

    await applyChannelVaultSecrets(config, secrets, {}, logger);

    expect(config.signalPhoneNumber).toBe('+15550009999');
    expect(config.signalSocketPath).toBe('/run/signal/socket');
  });

  it('falls back to env when the vault is empty', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({});
    const env = {
      NYLAS_API_KEY: 'nyk_env',
      SIGNAL_PHONE_NUMBER: '+15550002222',
      SIGNAL_SOCKET_PATH: '/env/signal/socket',
    };

    await applyChannelVaultSecrets(config, secrets, env, logger);

    expect(config.nylasApiKey).toBe('nyk_env');
    expect(config.signalSocketPath).toBe('/env/signal/socket');
  });

  it('channel vault wins over env when both are present', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({ 'channel.email.nylas_api_key': 'nyk_vault' });
    const env = { NYLAS_API_KEY: 'nyk_env' };

    await applyChannelVaultSecrets(config, secrets, env, logger);

    expect(config.nylasApiKey).toBe('nyk_vault');
  });

  it('keeps the current config value when neither vault nor env supplies one', async () => {
    const config = baseConfig();
    config.nylasApiKey = 'nyk_bootstrap';
    const secrets = fakeSecrets({});

    await applyChannelVaultSecrets(config, secrets, {}, logger);

    expect(config.nylasApiKey).toBe('nyk_bootstrap');
    expect(config.signalSocketPath).toBeUndefined();
  });

  it('treats a whitespace-only vault value as absent and falls through', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({ 'channel.email.nylas_api_key': '   ' });
    const env = { NYLAS_API_KEY: 'nyk_env' };

    await applyChannelVaultSecrets(config, secrets, env, logger);

    expect(config.nylasApiKey).toBe('nyk_env');
  });

  it('treats a vault read error as absent (no throw)', async () => {
    const config = baseConfig();
    const secrets = {
      get: vi.fn(async (name: string) => {
        if (name === 'channel.email.nylas_api_key') throw new Error('vault down');
        return null;
      }),
    };
    const env = { NYLAS_API_KEY: 'nyk_env' };

    await expect(applyChannelVaultSecrets(config, secrets, env, logger)).resolves.toBeUndefined();
    expect(config.nylasApiKey).toBe('nyk_env');
  });

  it('reads ONLY the named channel.* keys — never list(), never user.* / dot-free keys', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({});

    await applyChannelVaultSecrets(config, secrets, {}, logger);

    const readKeys = secrets.get.mock.calls.map(c => c[0]).sort();
    expect(readKeys).toEqual([
      'channel.email.nylas_api_key',
      'channel.email.nylas_region',
      'channel.signal.phone_number',
      'channel.signal.socket_path',
      'channel.slack.app_token',
      'channel.slack.bot_token',
      'channel.sms.api_key',
      'channel.sms.from_number',
      'channel.sms.webhook_public_key',
      'channel.voice.cartesia_api_key',
      'channel.voice.cartesia_voice_id',
      'channel.voice.deepgram_api_key',
      'channel.voice.livekit_api_key',
      'channel.voice.livekit_api_secret',
      'channel.voice.livekit_url',
      'channel.voice.stt_provider',
      'channel.voice.tts_provider',
      'channel.voice.tts_voice',
    ]);
    // No list() / listUserNames() method should even be invoked (the fake doesn't have them).
    expect('list' in secrets).toBe(false);
    expect('listUserNames' in secrets).toBe(false);
  });

  it('never calls list() even when the vault port exposes it', async () => {
    const config = baseConfig();
    const secrets = {
      get: vi.fn(async () => null),
      list: vi.fn(async () => ['user.should_not_be_seen', 'anthropic_api_key']),
      listUserNames: vi.fn(async () => ['user.should_not_be_seen']),
    };

    await applyChannelVaultSecrets(config, secrets, {}, logger);

    expect(secrets.list).not.toHaveBeenCalled();
    expect(secrets.listUserNames).not.toHaveBeenCalled();
  });
});

// The AC1 gate/adapter agreement coverage (formerly here, using the deleted resolveChannelAccounts
// YAML/env resolver) was rebuilt for the per-account table+vault model in
// ./email/resolve-email-accounts.agreement.test.ts (#1101 Task 7).

describe('applyChannelVaultSecrets nylasRegion', () => {
  it('reads the vault value, then env, defaulting to us', async () => {
    const fromVault = baseConfig();
    await applyChannelVaultSecrets(fromVault, fakeSecrets({ 'channel.email.nylas_region': 'EU' }), {}, logger);
    expect(fromVault.nylasRegion).toBe('eu');

    const fromEnv = baseConfig();
    await applyChannelVaultSecrets(fromEnv, fakeSecrets({}), { NYLAS_REGION: 'eu' }, logger);
    expect(fromEnv.nylasRegion).toBe('eu');

    const unset = baseConfig();
    await applyChannelVaultSecrets(unset, fakeSecrets({}), {}, logger);
    expect(unset.nylasRegion).toBe('us');
  });

  it('warns and falls back to us when no source holds a valid value', async () => {
    const config = baseConfig();
    config.nylasRegion = 'us';
    const warn = vi.fn();
    const spyLogger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as typeof logger;
    await applyChannelVaultSecrets(config, fakeSecrets({ 'channel.email.nylas_region': 'apac' }), { NYLAS_REGION: 'mars' }, spyLogger);
    expect(config.nylasRegion).toBe('us');
    expect(warn).toHaveBeenCalled();
  });

  it('skips an invalid vault value for a valid env value', async () => {
    const config = baseConfig();
    await applyChannelVaultSecrets(config, fakeSecrets({ 'channel.email.nylas_region': 'apac' }), { NYLAS_REGION: 'eu' }, logger);
    expect(config.nylasRegion).toBe('eu');
  });

  it('skips invalid vault and env values for a valid config value', async () => {
    const config = baseConfig();
    config.nylasRegion = 'eu';
    await applyChannelVaultSecrets(config, fakeSecrets({ 'channel.email.nylas_region': 'apac' }), { NYLAS_REGION: 'mars' }, logger);
    expect(config.nylasRegion).toBe('eu');
  });

  it('keeps a valid vault value over env', async () => {
    const config = baseConfig();
    await applyChannelVaultSecrets(config, fakeSecrets({ 'channel.email.nylas_region': 'eu' }), { NYLAS_REGION: 'us' }, logger);
    expect(config.nylasRegion).toBe('eu');
  });

  it('never logs the rejected value', async () => {
    const config = baseConfig();
    const warn = vi.fn();
    const spyLogger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as typeof logger;
    await applyChannelVaultSecrets(config, fakeSecrets({ 'channel.email.nylas_region': 'nyk_pasted_key' }), {}, spyLogger);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ setting: 'channel.email.nylas_region', rejectedSources: ['vault'], using: 'us' }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('nyk_pasted_key');
  });
});
