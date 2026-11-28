// voices.ts — the six voices the picker offers (#2470).
//
// alba is the default. An operator can name another Pocket catalog voice, or a
// wav in the models volume; the speech service resolves that name and rejects
// a path. cosette and jean are non-commercial and are not in this list.

import { isUuid } from '../util/uuid.js';

export interface CuratedVoice {
  id: string;
  name: string;
  credit: string;
}

export const CURATED_VOICES: readonly CuratedVoice[] = [
  { id: 'alba', name: 'Alba', credit: 'Alba MacKenna, CC BY 4.0' },
  { id: 'eve', name: 'Eve', credit: 'VCTK, CC BY 4.0' },
  { id: 'michael', name: 'Michael', credit: 'VCTK, CC BY 4.0' },
  { id: 'george', name: 'George', credit: 'VCTK, CC BY 4.0' },
  { id: 'jane', name: 'Jane', credit: 'VCTK, CC BY 4.0' },
  { id: 'caro_davy', name: 'Caro Davy', credit: 'CC0' },
];

export const DEFAULT_TTS_VOICE = 'alba';

/** A voice name, never a path or a URL. */
const VOICE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function isVoiceName(value: string): boolean {
  return VOICE_NAME.test(value);
}

/** One of the six picker names. A Cartesia id is not one of these. */
export function isCuratedVoice(value: string): boolean {
  return CURATED_VOICES.some((voice) => voice.id === value);
}

/** Cartesia voice ids are UUIDs. A Pocket name is not. */
export function isCartesiaVoiceId(value: string): boolean {
  return isUuid(value.trim());
}

/**
 * The voice one provider can speak. Local reads `tts_voice` when it is a
 * Pocket name and never a Cartesia id. Cartesia reads a UUID from `tts_voice`,
 * otherwise the older `cartesia_voice_id`.
 */
export function voiceForProvider(
  provider: 'local' | 'cartesia',
  fields: { ttsVoice?: string | null; cartesiaVoiceId?: string | null },
): string | undefined {
  const spoken = fields.ttsVoice?.trim() ?? '';
  const legacy = fields.cartesiaVoiceId?.trim() ?? '';
  if (provider === 'local') {
    if (spoken.length > 0 && !isCartesiaVoiceId(spoken)) return spoken;
    return undefined;
  }
  if (isCartesiaVoiceId(spoken)) return spoken;
  return legacy.length > 0 ? legacy : undefined;
}

/** A cached voice read. `forget` drops it after the vault voice is saved. */
export interface RememberedVoice {
  (): Promise<string | undefined>;
  forget(): void;
}

/** Reuse a vault voice for a short while, so a sentence does not read it again. */
export function rememberVoice(
  read: () => Promise<string | undefined>,
  ttlMs = 30_000,
  now: () => number = Date.now,
): RememberedVoice {
  let cached: { at: number; value: string | undefined } | undefined;
  let inflight: Promise<string | undefined> | undefined;
  let generation = 0;
  const remembered = ((): Promise<string | undefined> => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    if (inflight) return inflight;
    const started = generation;
    inflight = read().then((value) => {
      if (started === generation) cached = { at: now(), value };
      inflight = undefined;
      return value;
    }, (err: unknown) => {
      inflight = undefined;
      throw err;
    });
    return inflight;
  }) as RememberedVoice;
  remembered.forget = () => {
    generation += 1;
    cached = undefined;
    inflight = undefined;
  };
  return remembered;
}
