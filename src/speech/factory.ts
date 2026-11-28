// factory.ts — build the STT and TTS providers an install selected (#2470).
//
// One construction site for voice notes and for the voice runtime, so the two
// cannot drift. Local engines are not built here yet: a `local` selection is
// reported in `missing` and that side stays unset, which leaves the channel off.

import type { Logger } from '../logger.js';
import { CartesiaTtsProvider } from './cartesia-tts.js';
import { DeepgramSttProvider } from './deepgram-stt.js';
import { resolveSpeechSelection, type SpeechSelection } from './selection.js';
import type {
  BatchSpeechToTextProvider,
  BatchTextToSpeechProvider,
  SpeechToTextProvider,
  TextToSpeechProvider,
} from './types.js';

export interface SpeechProviderConfig {
  sttProvider?: string;
  ttsProvider?: string;
  deepgramApiKey?: string;
  cartesiaApiKey?: string;
  cartesiaVoiceId?: string;
}

export interface SpeechProviders {
  selection: SpeechSelection;
  stt: (SpeechToTextProvider & BatchSpeechToTextProvider) | null;
  tts: (TextToSpeechProvider & BatchTextToSpeechProvider) | null;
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

  if (selection.stt === 'deepgram') {
    if (config.deepgramApiKey) {
      stt = new DeepgramSttProvider(config.deepgramApiKey, logger);
    } else {
      missing.push('Deepgram is selected but channel.voice.deepgram_api_key is not set');
    }
  } else if (selection.stt === 'local') {
    missing.push('local speech-to-text is selected but the local provider is not available yet');
  }

  if (selection.tts === 'cartesia') {
    if (config.cartesiaApiKey && config.cartesiaVoiceId) {
      tts = new CartesiaTtsProvider(config.cartesiaApiKey, logger, config.cartesiaVoiceId);
    } else if (!config.cartesiaApiKey) {
      missing.push('Cartesia is selected but channel.voice.cartesia_api_key is not set');
    } else {
      missing.push('Cartesia is selected but channel.voice.cartesia_voice_id is not set');
    }
  } else if (selection.tts === 'local') {
    missing.push('local text-to-speech is selected but the local provider is not available yet');
  }

  return { selection, stt, tts, missing };
}
