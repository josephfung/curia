import { describe, expect, it } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { createSpeechProviders } from '../../../src/speech/factory.js';

const logger = createSilentLogger();

describe('createSpeechProviders', () => {
  it('builds Deepgram and Cartesia when those keys are saved and nothing is chosen', () => {
    const speech = createSpeechProviders({
      deepgramApiKey: 'dg',
      cartesiaApiKey: 'ca',
      cartesiaVoiceId: 'voice',
    }, logger);
    expect(speech.selection).toMatchObject({ stt: 'deepgram', tts: 'cartesia' });
    expect(speech.stt?.id).toBe('deepgram');
    expect(speech.tts?.id).toBe('cartesia');
    expect(speech.batchStt).toBe(speech.stt);
    expect(speech.batchTts).toBe(speech.tts);
    expect(speech.missing).toEqual([]);
  });

  it('builds one cloud side when the other is explicitly local', () => {
    const speech = createSpeechProviders({
      sttProvider: 'local',
      ttsProvider: 'cartesia',
      cartesiaApiKey: 'ca',
      cartesiaVoiceId: 'voice',
    }, logger);
    expect(speech.stt?.id).toBe('local');
    expect(speech.batchStt).toBe(speech.stt);
    expect(speech.tts?.id).toBe('cartesia');
    expect(speech.batchTts).toBe(speech.tts);
    expect(speech.missing).toEqual([]);
  });

  it('builds local TTS, so a both-local install can place a call', () => {
    const speech = createSpeechProviders({
      sttProvider: 'local',
      ttsProvider: 'local',
    }, logger);
    expect(speech.tts?.id).toBe('local');
    expect(speech.batchTts).toBe(speech.tts);
    expect(speech.missing).toEqual([]);
  });

  it('does not treat a voice resolver as a saved Cartesia voice', () => {
    const speech = createSpeechProviders({
      cartesiaApiKey: 'ca',
      resolveVoice: async () => 'alba',
    }, logger);
    expect(speech.tts).toBeNull();
    expect(speech.missing.some((line) => line.includes('spoken voice'))).toBe(true);
  });

  it('does not build Cartesia without a voice id', () => {
    const speech = createSpeechProviders({
      deepgramApiKey: 'dg',
      cartesiaApiKey: 'ca',
    }, logger);
    expect(speech.stt?.id).toBe('deepgram');
    expect(speech.tts).toBeNull();
    expect(speech.missing.some((line) => line.includes('spoken voice'))).toBe(true);
  });
});
