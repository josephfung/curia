import { describe, expect, it } from 'vitest';
import { isCartesiaVoiceId, rememberVoice, voiceForProvider } from '../../../src/speech/voices.js';

const CARTESIA = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';

describe('voiceForProvider', () => {
  it('does not send a Cartesia-only vault to local speech', () => {
    expect(voiceForProvider('local', { cartesiaVoiceId: CARTESIA })).toBeUndefined();
    expect(voiceForProvider('local', { ttsVoice: CARTESIA, cartesiaVoiceId: CARTESIA })).toBeUndefined();
    expect(voiceForProvider('cartesia', { cartesiaVoiceId: CARTESIA })).toBe(CARTESIA);
  });

  it('does not send a Pocket name to Cartesia', () => {
    expect(voiceForProvider('cartesia', { ttsVoice: 'alba', cartesiaVoiceId: CARTESIA })).toBe(CARTESIA);
    expect(voiceForProvider('cartesia', { ttsVoice: 'alba' })).toBeUndefined();
    expect(voiceForProvider('local', { ttsVoice: 'alba', cartesiaVoiceId: CARTESIA })).toBe('alba');
  });

  it('lets Cartesia read a UUID stored in the spoken-voice field', () => {
    expect(isCartesiaVoiceId(CARTESIA)).toBe(true);
    expect(voiceForProvider('cartesia', { ttsVoice: CARTESIA })).toBe(CARTESIA);
  });
});

describe('rememberVoice', () => {
  it('reuses a voice until the cache expires', async () => {
    let now = 1_000;
    let reads = 0;
    const read = rememberVoice(async () => {
      reads += 1;
      return 'alba';
    }, 30_000, () => now);
    await expect(read()).resolves.toBe('alba');
    await expect(read()).resolves.toBe('alba');
    expect(reads).toBe(1);
    now += 30_000;
    await expect(read()).resolves.toBe('alba');
    expect(reads).toBe(2);
  });

  it('forgets a saved voice so the next read is new', async () => {
    let voice = 'alba';
    let reads = 0;
    const read = rememberVoice(async () => {
      reads += 1;
      return voice;
    });
    await expect(read()).resolves.toBe('alba');
    voice = 'eve';
    read.forget();
    await expect(read()).resolves.toBe('eve');
    expect(reads).toBe(2);
  });
});
