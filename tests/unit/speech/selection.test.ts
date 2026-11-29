import { describe, expect, it } from 'vitest';
import { resolveSpeechSelection, voiceRequiredKeys } from '../../../src/speech/selection.js';

const none = { deepgramConfigured: false, cartesiaConfigured: false };

describe('resolveSpeechSelection', () => {
  it('selects cloud for a side whose key is saved and nothing is chosen', () => {
    expect(resolveSpeechSelection({
      deepgramConfigured: true,
      cartesiaConfigured: true,
    })).toMatchObject({ stt: 'deepgram', tts: 'cartesia', ignored: [] });
  });

  it('leaves a side unset when nothing is stored and its key is absent', () => {
    expect(resolveSpeechSelection(none)).toMatchObject({ stt: null, tts: null });
  });

  it('lets the two sides be chosen separately', () => {
    expect(resolveSpeechSelection({
      ...none,
      sttProvider: 'local',
      ttsProvider: 'cartesia',
    })).toMatchObject({ stt: 'local', tts: 'cartesia' });
  });

  it('matches a provider name without regard to case', () => {
    expect(resolveSpeechSelection({
      ...none,
      sttProvider: 'Local',
      ttsProvider: 'CARTESIA',
    })).toMatchObject({ stt: 'local', tts: 'cartesia', ignored: [] });
    expect(voiceRequiredKeys({ ...none, sttProvider: 'Local' })).not.toContain('deepgram_api_key');
  });

  it('ignores an unknown stored value and falls back to the key', () => {
    const selection = resolveSpeechSelection({
      sttProvider: 'whisper',
      deepgramConfigured: true,
      cartesiaConfigured: false,
    });
    expect(selection.stt).toBe('deepgram');
    expect(selection.ignored).toEqual([{ field: 'stt_provider', value: 'whisper' }]);
  });
});

describe('voiceRequiredKeys', () => {
  it('keeps both cloud keys when nothing is chosen', () => {
    expect(voiceRequiredKeys(none)).toEqual([
      'livekit_url',
      'livekit_api_key',
      'livekit_api_secret',
      'deepgram_api_key',
      'cartesia_api_key',
      'tts_voice',
    ]);
  });

  it('drops only the side that is explicitly local', () => {
    expect(voiceRequiredKeys({ ...none, sttProvider: 'local' })).not.toContain('deepgram_api_key');
    expect(voiceRequiredKeys({ ...none, sttProvider: 'local' })).toContain('cartesia_api_key');
    expect(voiceRequiredKeys({ ...none, sttProvider: 'local', ttsProvider: 'local' })).not.toContain('tts_voice');
  });

  it('accepts the previous Cartesia voice id as the spoken voice', () => {
    expect(voiceRequiredKeys({ ...none, voiceConfigured: true })).not.toContain('tts_voice');
  });
});
