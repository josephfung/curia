// voices.ts — the six voices the picker offers (#2470).
//
// alba is the default. An operator can name another Pocket catalog voice, or a
// wav in the models volume; the speech service resolves that name and rejects
// a path. cosette and jean are non-commercial and are not in this list.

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
