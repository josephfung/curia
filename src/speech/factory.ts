// factory.ts — build the STT and TTS providers an install selected (#2470).
//
// One construction site for voice notes and for the voice runtime, so the two
// cannot drift. Local STT streams and transcribes. Local TTS is not built yet:
// an outbound voice note that needs it fails with a clear error until it exists.

import type { Logger } from '../logger.js';
import { CartesiaTtsProvider } from './cartesia-tts.js';
import { DeepgramSttProvider } from './deepgram-stt.js';
import { LocalSttProvider } from './local-stt.js';
import { resolveSpeechSelection, type SpeechSelection } from './selection.js';
import type {
  BatchSpeechToTextProvider,
  BatchTextToSpeechProvider,
  SpeechToTextProvider,
  SynthesizeToFileOptions,
  SynthesizeToFileResult,
  TextToSpeechProvider,
} from './types.js';

/** Compose service name and the port the container listens on. Not published. */
export const DEFAULT_SPEECH_SERVICE_URL = 'http://speech:8701';

/** Outbound voice notes, until local streaming TTS exists. */
class UnavailableLocalTts implements BatchTextToSpeechProvider {
  readonly id = 'local';

  async synthesizeToFile(_opts: SynthesizeToFileOptions): Promise<SynthesizeToFileResult> {
    throw new Error('Local text-to-speech is not available yet.');
  }
}

export interface SpeechProviderConfig {
  sttProvider?: string;
  ttsProvider?: string;
  deepgramApiKey?: string;
  cartesiaApiKey?: string;
  cartesiaVoiceId?: string;
  /** Where the local speech service is. Defaults to the compose service. */
  speechServiceUrl?: string;
}

export interface SpeechProviders {
  selection: SpeechSelection;
  /** Streaming STT for calls. */
  stt: (SpeechToTextProvider & BatchSpeechToTextProvider) | null;
  /** Streaming TTS for calls. Null while local TTS is not built yet. */
  tts: (TextToSpeechProvider & BatchTextToSpeechProvider) | null;
  /** Voice notes. Set for Deepgram and for local, including before streaming exists. */
  batchStt: BatchSpeechToTextProvider | null;
  /** Voice notes. Local TTS is a placeholder that fails clearly until it exists. */
  batchTts: BatchTextToSpeechProvider | null;
  /** Why a side was not built. Empty when both providers are ready. */
  missing: string[];
}

export function createSpeechProviders(config: SpeechProviderConfig, logger: Logger): SpeechProviders {
  const selection = resolveSpeechSelection({
    sttProvider: config.sttProvider,
    ttsProvider: config.ttsProvider,
    deepgramConfigured: Boolean(config.deepgramApiKey),
    cartesiaConfigured: Boolean(config.cartesiaApiKey),
  });
  for (const ignored of selection.ignored) {
    logger.warn(
      { field: ignored.field },
      'ignored an unknown speech provider setting; that side falls back to the cloud key when one is saved',
    );
  }

  const missing: string[] = [];
  let stt: SpeechProviders['stt'] = null;
  let tts: SpeechProviders['tts'] = null;
  let batchStt: BatchSpeechToTextProvider | null = null;
  let batchTts: BatchTextToSpeechProvider | null = null;

  if (selection.stt === 'deepgram') {
    if (config.deepgramApiKey) {
      stt = new DeepgramSttProvider(config.deepgramApiKey, logger);
      batchStt = stt;
    } else {
      missing.push('Deepgram is selected but channel.voice.deepgram_api_key is not set');
    }
  } else if (selection.stt === 'local') {
    const local = new LocalSttProvider(config.speechServiceUrl ?? DEFAULT_SPEECH_SERVICE_URL, logger);
    stt = local;
    batchStt = local;
  }

  if (selection.tts === 'cartesia') {
    if (config.cartesiaApiKey && config.cartesiaVoiceId) {
      tts = new CartesiaTtsProvider(config.cartesiaApiKey, logger, config.cartesiaVoiceId);
      batchTts = tts;
    } else if (!config.cartesiaApiKey) {
      missing.push('Cartesia is selected but channel.voice.cartesia_api_key is not set');
    } else {
      missing.push('Cartesia is selected but channel.voice.cartesia_voice_id is not set');
    }
  } else if (selection.tts === 'local') {
    batchTts = new UnavailableLocalTts();
    missing.push('local text-to-speech is not available yet');
  }

  return { selection, stt, tts, batchStt, batchTts, missing };
}
