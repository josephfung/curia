// apply-channel-vault-secrets.ts — overlays the channel-scoped vault credentials
// (channel.email.* / channel.signal.* / channel.slack.*, written by the Channels UI)
// onto Config, so adapters actually boot from creds configured entirely through the
// console (#964). Closes the seam where the registry gate read channel.* but the
// adapters read config (populated only from the unprefixed bootstrap keys / env).
//
// Runs right after applyVaultSecrets() and before any config consumer (resolveChannelAccounts,
// nylasClientMap, outbound gateway). Precedence per field mirrors the registry resolver
// (channelCredentialStatus): channel.<name>.<key> (vault) ▸ env (catalog envFallback) ▸
// the current config value (which already carries the bootstrap-vault result). Because the
// precedence matches the gate, "enabled + resolvable" and actual adapter boot agree.
//
// NAMESPACE SAFETY (do not relax): this reads a FIXED allowlist of channel.* keys.
// It must never call secrets.list() or scan by prefix — that keeps user.* (agent-captured)
// secrets and dot-free skill/system secrets structurally out of reach.
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
// Shared so the gate (channelCredentialStatus) and this overlay make the SAME present/absent
// decision — in particular both treat a whitespace-only value as absent (#964).
import { normalizeSecretValue } from './credential-resolver.js';
import { parseNylasRegion, type NylasRegion } from '../nylas/region.js';

/** Narrow view of the vault — only get() is needed (and only get() must ever be called). */
interface ChannelSecretsPort {
  get(name: string): Promise<string | null>;
}

/** Read one vault key, isolated: a transient failure logs and reads as absent, never aborts boot. */
async function readVaultKey(
  secrets: ChannelSecretsPort,
  key: string,
  logger: Logger,
): Promise<string | undefined> {
  try {
    return normalizeSecretValue(await secrets.get(key));
  } catch (err) {
    logger.warn({ err, key }, 'channel credential vault read failed; treating as missing and falling back to env/config');
    return undefined;
  }
}

export async function applyChannelVaultSecrets(
  config: Config,
  secrets: ChannelSecretsPort,
  env: Record<string, string | undefined>,
  logger: Logger,
): Promise<void> {
  // Resolve channel-vault ▸ env ▸ current-config for one field. Reads are concurrent.
  const resolve = async (
    vaultKey: string,
    envVar: string,
    current: string | undefined,
  ): Promise<string | undefined> =>
    (await readVaultKey(secrets, vaultKey, logger)) ?? normalizeSecretValue(env[envVar]) ?? normalizeSecretValue(current);

  const [
    nylasApiKey,
    nylasRegionVault,
    signalPhoneNumber,
    signalSocketPath,
    slackBotToken,
    slackAppToken,
    smsApiKey,
    smsFromNumber,
    smsWebhookPublicKey,
    voiceLivekitUrl,
    voiceLivekitApiKey,
    voiceLivekitApiSecret,
    voiceDeepgramApiKey,
    voiceCartesiaApiKey,
    voiceCartesiaVoiceId,
    voiceTtsVoice,
    voiceSttProvider,
    voiceTtsProvider,
  ] = await Promise.all([
    resolve('channel.email.nylas_api_key', 'NYLAS_API_KEY', config.nylasApiKey),
    // Region precedence is applied below, per candidate: an invalid vault value must not
    // shadow a valid env or config one.
    readVaultKey(secrets, 'channel.email.nylas_region', logger),
    resolve('channel.signal.phone_number', 'SIGNAL_PHONE_NUMBER', config.signalPhoneNumber),
    resolve('channel.signal.socket_path', 'SIGNAL_SOCKET_PATH', config.signalSocketPath),
    resolve('channel.slack.bot_token', 'SLACK_BOT_TOKEN', config.slackBotToken),
    resolve('channel.slack.app_token', 'SLACK_APP_TOKEN', config.slackAppToken),
    // SMS is vault-only — no env fallback (unlike the legacy channels above). Telnyx
    // credentials must come from the encrypted vault. Keeps the gate resolver
    // (which reads catalog envFallback, absent for sms) in agreement with this overlay.
    readVaultKey(secrets, 'channel.sms.api_key', logger),
    readVaultKey(secrets, 'channel.sms.from_number', logger),
    readVaultKey(secrets, 'channel.sms.webhook_public_key', logger),
    // Voice is vault-only, matching the catalog's lack of envFallback entries.
    readVaultKey(secrets, 'channel.voice.livekit_url', logger),
    readVaultKey(secrets, 'channel.voice.livekit_api_key', logger),
    readVaultKey(secrets, 'channel.voice.livekit_api_secret', logger),
    readVaultKey(secrets, 'channel.voice.deepgram_api_key', logger),
    readVaultKey(secrets, 'channel.voice.cartesia_api_key', logger),
    // Not a secret (a Cartesia voice id), but sits with the voice creds so the
    // console can set it; TTS cannot synthesize without it.
    readVaultKey(secrets, 'channel.voice.cartesia_voice_id', logger),
    readVaultKey(secrets, 'channel.voice.tts_voice', logger),
    readVaultKey(secrets, 'channel.voice.stt_provider', logger),
    readVaultKey(secrets, 'channel.voice.tts_provider', logger),
  ]);

  config.nylasApiKey = nylasApiKey;
  // The first VALID region among vault ▸ env ▸ current config wins; 'us' only when none is valid.
  // A rejected value is never logged: an operator may have pasted the API key into the field.
  const regionCandidates: Array<{ source: 'vault' | 'env' | 'config'; raw: string | undefined }> = [
    { source: 'vault', raw: nylasRegionVault },
    { source: 'env', raw: normalizeSecretValue(env['NYLAS_REGION']) },
    { source: 'config', raw: normalizeSecretValue(config.nylasRegion) },
  ];
  let nylasRegion: NylasRegion = 'us';
  const rejectedSources: string[] = [];
  for (const { source, raw } of regionCandidates) {
    if (raw === undefined) continue;
    const parsed = parseNylasRegion(raw);
    if (parsed === null) {
      rejectedSources.push(source);
      continue;
    }
    nylasRegion = parsed;
    break;
  }
  if (rejectedSources.length > 0) {
    logger.warn(
      { setting: 'channel.email.nylas_region', rejectedSources, using: nylasRegion },
      "Ignored an unknown Nylas region setting (expected 'us' or 'eu')",
    );
  }
  config.nylasRegion = nylasRegion;
  const nylasRegionPresent = regionCandidates.some((c) => c.raw !== undefined);
  config.signalPhoneNumber = signalPhoneNumber;
  config.signalSocketPath = signalSocketPath;
  config.slackBotToken = slackBotToken;
  config.slackAppToken = slackAppToken;
  config.smsApiKey = smsApiKey;
  config.smsFromNumber = smsFromNumber;
  config.smsWebhookPublicKey = smsWebhookPublicKey;
  config.voiceLivekitUrl = voiceLivekitUrl;
  config.voiceLivekitApiKey = voiceLivekitApiKey;
  config.voiceLivekitApiSecret = voiceLivekitApiSecret;
  config.voiceDeepgramApiKey = voiceDeepgramApiKey;
  config.voiceCartesiaApiKey = voiceCartesiaApiKey;
  config.voiceCartesiaVoiceId = voiceCartesiaVoiceId;
  // The picker writes tts_voice. An install that only has the previous Cartesia
  // voice id keeps that voice until the picker saves a new one.
  config.voiceTtsVoice = voiceTtsVoice ?? voiceCartesiaVoiceId;
  config.voiceSttProvider = voiceSttProvider;
  config.voiceTtsProvider = voiceTtsProvider;

  // Names only — never values. Lets an operator confirm which channel creds the vault/env
  // supplied vs. which are absent (feature-off), the same debuggability win as applyVaultSecrets.
  const present = {
    'channel.email.nylas_api_key': nylasApiKey !== undefined,
    'channel.email.nylas_region': nylasRegionPresent,
    'channel.signal.phone_number': signalPhoneNumber !== undefined,
    'channel.signal.socket_path': signalSocketPath !== undefined,
    'channel.slack.bot_token': slackBotToken !== undefined,
    'channel.slack.app_token': slackAppToken !== undefined,
    'channel.sms.api_key': smsApiKey !== undefined,
    'channel.sms.from_number': smsFromNumber !== undefined,
    'channel.sms.webhook_public_key': smsWebhookPublicKey !== undefined,
    'channel.voice.livekit_url': voiceLivekitUrl !== undefined,
    'channel.voice.livekit_api_key': voiceLivekitApiKey !== undefined,
    'channel.voice.livekit_api_secret': voiceLivekitApiSecret !== undefined,
    'channel.voice.deepgram_api_key': voiceDeepgramApiKey !== undefined,
    'channel.voice.cartesia_api_key': voiceCartesiaApiKey !== undefined,
    'channel.voice.cartesia_voice_id': voiceCartesiaVoiceId !== undefined,
    'channel.voice.tts_voice': voiceTtsVoice !== undefined,
    'channel.voice.stt_provider': voiceSttProvider !== undefined,
    'channel.voice.tts_provider': voiceTtsProvider !== undefined,
  };
  logger.info({ present }, 'Applied channel credentials onto config (vault ▸ env ▸ config)');
}
