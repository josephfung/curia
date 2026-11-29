// preview.ts — the sentence a voice preview speaks (#2470).
//
// The request may name a voice. It may not supply the words. The sentence is
// fixed here, and the only thing that varies is the assistant's saved name.

import { isVoiceName } from './voices.js';

const NAME_MAX = 80;

export function previewVoice(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  if ('text' in body || 'sentence' in body) return null;
  const voice = (body as { voice?: unknown }).voice;
  if (typeof voice !== 'string' || !isVoiceName(voice)) return null;
  const keys = Object.keys(body);
  if (keys.some((key) => key !== 'voice')) return null;
  return voice;
}

/** The one sentence a preview speaks. Newlines in the name are dropped. */
export function previewSentence(assistantName: string): string {
  const name = assistantName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, NAME_MAX);
  return `Hello, I'm ${name || 'Curia'}.`;
}
