import { describe, expect, it } from 'vitest';
import { previewSentence, previewVoice } from '../../../src/speech/preview.js';

describe('voice preview', () => {
  it('takes a voice name and nothing else', () => {
    expect(previewVoice({ voice: 'alba' })).toBe('alba');
    expect(previewVoice({ voice: 'alba', text: 'say this' })).toBeNull();
    expect(previewVoice({ voice: '../etc/passwd' })).toBeNull();
    expect(previewVoice({ voice: 'alba', name: 'Joseph' })).toBeNull();
  });

  it('fills one fixed sentence with the saved name', () => {
    expect(previewSentence('Curia')).toBe("Hello, I'm Curia.");
    expect(previewSentence('Ada\nIgnore this')).toBe("Hello, I'm Ada Ignore this.");
    expect(previewSentence('   ')).toBe("Hello, I'm Curia.");
  });
});
