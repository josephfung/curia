// selection.ts — which STT and TTS an install uses (#2470).
//
// The two are chosen separately, so a mixed install (local STT, Cartesia TTS)
// is a real configuration. With nothing stored and a cloud key present, that
// side is cloud: an existing install keeps Deepgram and Cartesia. An explicit
// `local` does not require the cloud key. With nothing stored and no key, the
// cloud key stays required, so LiveKit alone does not enable the voice channel.

export const STT_PROVIDERS = ['deepgram', 'local'] as const;
export const TTS_PROVIDERS = ['cartesia', 'local'] as const;

export type SttProviderId = (typeof STT_PROVIDERS)[number];
export type TtsProviderId = (typeof TTS_PROVIDERS)[number];

export interface SpeechSelectionInput {
  /** Raw `channel.voice.stt_provider`, when one is stored. */
  sttProvider?: string;
  /** Raw `channel.voice.tts_provider`, when one is stored. */
  ttsProvider?: string;
  deepgramConfigured: boolean;
  cartesiaConfigured: boolean;
  /** `tts_voice` or the older `cartesia_voice_id` is saved. */
  voiceConfigured?: boolean;
}

export interface IgnoredSpeechProvider {
  field: 'stt_provider' | 'tts_provider';
  value: string;
}

export interface SpeechSelection {
  stt: SttProviderId | null;
  tts: TtsProviderId | null;
  /** Stored values that are not a known provider. They are ignored, not guessed. */
  ignored: IgnoredSpeechProvider[];
}

function pickProvider<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  field: IgnoredSpeechProvider['field'],
  ignored: IgnoredSpeechProvider[],
): T | undefined {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if ((allowed as readonly string[]).includes(trimmed)) return trimmed as T;
  ignored.push({ field, value: trimmed });
  return undefined;
}

/** Resolve the stored choice, or cloud when that side's key is already present. */
export function resolveSpeechSelection(input: SpeechSelectionInput): SpeechSelection {
  const ignored: IgnoredSpeechProvider[] = [];
  const storedStt = pickProvider(input.sttProvider, STT_PROVIDERS, 'stt_provider', ignored);
  const storedTts = pickProvider(input.ttsProvider, TTS_PROVIDERS, 'tts_provider', ignored);
  return {
    stt: storedStt ?? (input.deepgramConfigured ? 'deepgram' : null),
    tts: storedTts ?? (input.cartesiaConfigured ? 'cartesia' : null),
    ignored,
  };
}

const LIVEKIT_KEYS = ['livekit_url', 'livekit_api_key', 'livekit_api_secret'] as const;

/**
 * Vault keys the voice channel needs before it can be enabled.
 * Cloud keys are in the list only when that side is cloud, or when nothing
 * has been chosen (so a fresh install without a choice still cannot enable
 * voice on LiveKit alone). An explicit `local` drops that side's cloud keys.
 */
export function voiceRequiredKeys(input: SpeechSelectionInput): string[] {
  const { stt, tts } = resolveSpeechSelection(input);
  const keys: string[] = [...LIVEKIT_KEYS];
  if (stt !== 'local') keys.push('deepgram_api_key');
  if (tts !== 'local') {
    keys.push('cartesia_api_key');
    if (!input.voiceConfigured) keys.push('tts_voice');
  }
  return keys;
}
