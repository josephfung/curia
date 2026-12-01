// voice-summary.ts — the writing voice as `executive-profile-get` summarises it for the agents
// that draft mail. Shared with the onboarding voice calibration (#2802), whose shadow replies
// must see the voice the way live triage drafting sees it.
import type { WritingVoice } from './types.js';

/** Tone, formality, patterns, vocabulary and sign-off as readable lines (the guide is not included). */
export function writingVoiceSummary(voice: WritingVoice): string {
  const lines: string[] = [];

  if (voice.tone.length > 0) {
    lines.push(`Tone: ${voice.tone.join(', ')}`);
  }
  lines.push(`Formality: ${voice.formality}/100`);

  if (voice.patterns.length > 0) {
    lines.push('', 'Writing patterns:');
    for (const p of voice.patterns) {
      lines.push(`  - ${p}`);
    }
  }

  if (voice.vocabulary.prefer.length > 0) {
    lines.push(``, `Preferred words: ${voice.vocabulary.prefer.join(', ')}`);
  }
  if (voice.vocabulary.avoid.length > 0) {
    lines.push(`Words to avoid: ${voice.vocabulary.avoid.join(', ')}`);
  }

  if (voice.signOff) {
    lines.push(``, `Sign-off: ${voice.signOff}`);
  }

  return lines.join('\n');
}
