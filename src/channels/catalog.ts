// src/channels/catalog.ts
// Static, code-defined source of truth for which channels exist, whether each is
// toggleable, and what credentials it needs. The channel_registry table holds only
// mutable lifecycle state; this catalog supplies everything structural.

export interface ChannelCredentialField {
  /** Vault key suffix: stored as `channel.<channel>.<key>`. */
  key: string;
  /** Human label for the credential form. */
  label: string;
  /** Render as a password input and never echo the value back over the API. */
  secret: boolean;
  /** Legacy env var checked during resolution (back-compat with pre-vault deployments). */
  envFallback?: string;
}

export interface ChannelDescriptor {
  name: string;
  description: string;
  /** False for http, cli — always-on, cannot be disabled/uninstalled. */
  isToggleable: boolean;
  credentialFields: ChannelCredentialField[];
  /** Subset of credentialFields[].key that must resolve before the channel can be enabled. */
  requiredSecretKeys: string[];
}

export const CHANNEL_CATALOG: ChannelDescriptor[] = [
  {
    name: 'email',
    description: 'Email channel via Nylas. Polls a connected mailbox and replies in-thread.',
    isToggleable: true,
    // Only the API key is a channel-level credential. Each mailbox's grant and address live
    // on its email account (Email accounts, channel.email.<name>.nylas_grant_id), and the
    // Enable gate also requires one such account to resolve — see index.ts (#2409).
    credentialFields: [
      { key: 'nylas_api_key', label: 'Nylas API key', secret: true, envFallback: 'NYLAS_API_KEY' },
      // Optional: the data-center region the Nylas application lives in. Absent means 'us'.
      { key: 'nylas_region', label: 'Nylas region (us or eu)', secret: false, envFallback: 'NYLAS_REGION' },
    ],
    requiredSecretKeys: ['nylas_api_key'],
  },
  {
    name: 'signal',
    description: 'Signal channel via signal-cli JSON-RPC over a Unix socket.',
    isToggleable: true,
    credentialFields: [
      { key: 'socket_path', label: 'signal-cli socket path', secret: false, envFallback: 'SIGNAL_SOCKET_PATH' },
      { key: 'phone_number', label: 'Phone number (E.164)', secret: false, envFallback: 'SIGNAL_PHONE_NUMBER' },
    ],
    requiredSecretKeys: ['socket_path', 'phone_number'],
  },
  {
    name: 'slack',
    description: 'Slack bot via Socket Mode. DMs and @mentions in the principal\'s workspace.',
    isToggleable: true,
    credentialFields: [
      { key: 'bot_token', label: 'Bot User OAuth Token', secret: true, envFallback: 'SLACK_BOT_TOKEN' },
      { key: 'app_token', label: 'App-Level Token', secret: true, envFallback: 'SLACK_APP_TOKEN' },
    ],
    requiredSecretKeys: ['bot_token', 'app_token'],
  },
  {
    name: 'sms',
    description: 'SMS via Telnyx Messaging on a dedicated office DID (1:1 text).',
    isToggleable: true,
    // Vault-only (no envFallback): Telnyx credentials must live in the encrypted
    // vault, not .env. The gate resolver and the config overlay both honor this.
    credentialFields: [
      { key: 'api_key', label: 'Telnyx API key', secret: true },
      { key: 'from_number', label: 'Office DID (E.164)', secret: false },
      {
        key: 'webhook_public_key',
        label: 'Telnyx webhook public key',
        secret: true,
      },
    ],
    requiredSecretKeys: ['api_key', 'from_number', 'webhook_public_key'],
  },
  {
    name: 'voice',
    description: 'Duplex voice via console WebRTC (LiveKit + STT/TTS).',
    isToggleable: true,
    // Vault-only (no envFallback): voice provider credentials must live in the
    // encrypted vault, not .env.
    credentialFields: [
      { key: 'livekit_url', label: 'LiveKit signaling URL (browser ws:// or wss://)', secret: false },
      { key: 'livekit_api_key', label: 'LiveKit API key', secret: true },
      { key: 'livekit_api_secret', label: 'LiveKit API secret', secret: true },
      { key: 'deepgram_api_key', label: 'Deepgram API key', secret: true },
      { key: 'cartesia_api_key', label: 'Cartesia API key', secret: true },
      // The spoken voice. Replaces cartesia_voice_id, which is still read for an
      // install that has not been switched by the picker.
      { key: 'tts_voice', label: 'Spoken voice', secret: false },
      { key: 'cartesia_voice_id', label: 'Cartesia voice ID (previous)', secret: false },
      // Optional. Absent + a saved cloud key means that cloud provider (existing
      // installs). `local` drops that side's cloud key from the enable gate.
      // The static requiredSecretKeys below are the cloud set; channelCredentialStatus
      // narrows them with voiceRequiredKeys once a choice is stored.
      { key: 'stt_provider', label: 'Speech-to-text provider (deepgram or local)', secret: false },
      { key: 'tts_provider', label: 'Text-to-speech provider (cartesia or local)', secret: false },
    ],
    requiredSecretKeys: [
      'livekit_url',
      'livekit_api_key',
      'livekit_api_secret',
      'deepgram_api_key',
      'cartesia_api_key',
      'tts_voice',
    ],
  },
  {
    name: 'http',
    description: 'HTTP API channel. Always on — serves the web console and API.',
    isToggleable: false,
    credentialFields: [],
    requiredSecretKeys: [],
  },
  {
    name: 'cli',
    description: 'Local CLI channel. Always on in interactive sessions; cannot be disabled.',
    isToggleable: false,
    credentialFields: [],
    requiredSecretKeys: [],
  },
];

export function getChannelDescriptor(name: string): ChannelDescriptor | undefined {
  return CHANNEL_CATALOG.find(c => c.name === name);
}
