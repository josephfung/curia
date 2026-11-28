import { describe, expect, it } from 'vitest';
import { normalizeSpeech } from '../../../src/speech/normalize.js';

describe('normalizeSpeech', () => {
  it('says the times, dates, money and years a principal hears', () => {
    expect(normalizeSpeech('Your call is at 3:30 PM.')).toBe('Your call is at three thirty pee em.');
    expect(normalizeSpeech('It starts at 9:05.')).toBe("It starts at nine oh five.");
    expect(normalizeSpeech('Thursday, November 20 at 3 PM.')).toBe('Thursday, November twentieth at three pee em.');
    expect(normalizeSpeech('The 2nd of March, 1998.')).toBe('The second of March, nineteen ninety-eight.');
    expect(normalizeSpeech('The invoice is $1,250.')).toBe('The invoice is one thousand two hundred fifty dollars.');
    expect(normalizeSpeech('It costs $1.50.')).toBe('It costs one dollar and fifty cents.');
  });

  it('spells an email and a phone number, and spells A as ae', () => {
    expect(normalizeSpeech('priya@rowbridge.ca')).toBe('priya at rowbridge dot see ae');
    expect(normalizeSpeech('416-555-0142')).toBe('four one six, five five five, zero one four two');
    expect(normalizeSpeech('Q3')).toBe('cue three');
  });

  it('leaves ordinary words alone', () => {
    expect(normalizeSpeech('Good morning.')).toBe('Good morning.');
  });
});
