import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import type { Config } from '../../../src/config.js';
import { DEFAULT_VOICE_LIVEKIT_MANAGEMENT_URL } from '../../../src/config.js';
import type { SecretsService } from '../../../src/secrets/secrets-service.js';
import { applyVaultSecrets } from '../../../src/secrets/apply-vault-secrets.js';

const logger = pino({ level: 'silent' });

// Minimal config with only the fields applyVaultSecrets touches (plus required others).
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

function fakeSecrets(values: Record<string, string>): SecretsService {
  return { get: vi.fn(async (name: string) => values[name] ?? null) } as unknown as SecretsService;
}

describe('applyVaultSecrets', () => {
  it('overwrites config secret fields from the vault', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({
      anthropic_api_key: 'sk-ant-vault',
      api_token: 'tok-vault',
      embedding_api_key: 'embed-vault',
    });

    await applyVaultSecrets(config, secrets, logger);

    expect(config.anthropicApiKey).toBe('sk-ant-vault');
    expect(config.embeddingApiKey).toBe('embed-vault');
    expect(config.apiToken).toBe('tok-vault');
  });

  it('sets undefined for absent secrets (no env fallback)', async () => {
    const config = baseConfig();
    // Even if process.env had a value, applyVaultSecrets must NOT read it.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-should-be-ignored';
    const secrets = fakeSecrets({}); // vault empty

    await applyVaultSecrets(config, secrets, logger);

    expect(config.anthropicApiKey).toBeUndefined();
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('resolves AWS Bedrock credentials from the vault and trims them', async () => {
    const config = baseConfig();
    const secrets = fakeSecrets({
      aws_access_key_id: '  AKIAEXAMPLE\n',
      aws_secret_access_key: 'secret-vault',
    });

    await applyVaultSecrets(config, secrets, logger);

    expect(config.awsAccessKeyId).toBe('AKIAEXAMPLE');
    expect(config.awsSecretAccessKey).toBe('secret-vault');
  });

  it('treats blank AWS secrets as absent', async () => {
    const config = baseConfig();
    await applyVaultSecrets(config, fakeSecrets({ aws_access_key_id: '   ', aws_secret_access_key: '' }), logger);
    expect(config.awsAccessKeyId).toBeUndefined();
    expect(config.awsSecretAccessKey).toBeUndefined();
  });
});
