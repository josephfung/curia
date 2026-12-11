import { describe, it, expect } from 'vitest';
import { SentenceChunker, type Chunk } from '../../../../src/channels/voice/sentence-chunker.js';

const texts = (chunks: Chunk[]): string[] => chunks.map(c => c.text);

describe('SentenceChunker', () => {
  it('emits a complete sentence once terminated with trailing whitespace', () => {
    const chunker = new SentenceChunker();
    expect(chunker.push('Hello there')).toEqual([]);
    expect(chunker.push('. ')).toEqual([{ text: 'Hello there.', boundary: 'sentence' }]);
  });

  it('accumulates deltas across multiple push calls', () => {
    const chunker = new SentenceChunker();
    expect(chunker.push('The ')).toEqual([]);
    expect(chunker.push('quick brown ')).toEqual([]);
    expect(texts(chunker.push('fox. '))).toEqual(['The quick brown fox.']);
  });

  it('emits multiple sentences from a single delta', () => {
    const chunker = new SentenceChunker();
    expect(texts(chunker.push('One. Two! Three? '))).toEqual(['One.', 'Two!', 'Three?']);
  });

  it('keeps a trailing partial sentence buffered until flush', () => {
    const chunker = new SentenceChunker();
    expect(texts(chunker.push('Done. And more'))).toEqual(['Done.']);
    expect(chunker.flush()).toBe('And more');
  });

  it('flush returns null when nothing is buffered', () => {
    const chunker = new SentenceChunker();
    chunker.push('All done. ');
    expect(chunker.flush()).toBeNull();
  });

  it('handles a sentence terminated only at end-of-stream (no trailing space)', () => {
    const chunker = new SentenceChunker();
    expect(chunker.push('No trailing space.')).toEqual([]);
    expect(chunker.flush()).toBe('No trailing space.');
  });

  it('handles quotes and brackets after terminators', () => {
    const chunker = new SentenceChunker();
    expect(texts(chunker.push('She said "hi." Then left. '))).toEqual(['She said "hi."', 'Then left.']);
  });

  it('reset discards buffered text', () => {
    const chunker = new SentenceChunker();
    chunker.push('partial text');
    chunker.reset();
    expect(chunker.flush()).toBeNull();
  });

  it('ignores empty deltas', () => {
    const chunker = new SentenceChunker();
    expect(chunker.push('')).toEqual([]);
    expect(chunker.flush()).toBeNull();
  });

  // Numbers and titles: a period or comma inside them is not a boundary, even
  // when the stream splits the delta right after it.
  describe('numbers and abbreviations', () => {
    it('keeps decimals and thousands whole across a delta split', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('The rate went to 3.')).toEqual([]);
      expect(chunker.push('5 percent and the total to 3,')).toEqual([]);
      expect(texts(chunker.push('500 dollars. '))).toEqual(['The rate went to 3.5 percent and the total to 3,500 dollars.']);
    });

    it('keeps times whole', () => {
      const chunker = new SentenceChunker();
      expect(texts(chunker.push('Your meeting with the board is at 10:30 today. '))).toEqual([
        'Your meeting with the board is at 10:30 today.',
      ]);
    });

    it('does not end a sentence after a title such as "Dr."', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('You meet Dr. ')).toEqual([]);
      expect(texts(chunker.push('Smith at noon. Then Mr. Lee. '))).toEqual(['You meet Dr. Smith at noon.', 'Then Mr. Lee.']);
    });

    it('keeps a title with its name after an unspaced em dash', () => {
      // "Actually—" is below the clause minimum, so only the title rule can keep "Dr." from being cut.
      const chunker = new SentenceChunker();
      expect(chunker.push('Actually—Dr. ')).toEqual([]);
      expect(texts(chunker.push('Smith can see you at nine. Or—Mr. Lee can. '))).toEqual([
        'Actually—Dr. Smith can see you at nine.',
        'Or—Mr. Lee can.',
      ]);
    });

    it('still ends a chunk on an ellipsis after a title', () => {
      const chunker = new SentenceChunker();
      expect(texts(chunker.push('The invitation just says Dr... '))).toEqual(['The invitation just says Dr...']);
      expect(texts(chunker.push('It also says Prof... '))).toEqual(['It also says Prof...']);
    });

    it('still ends a sentence on a word that only looks like a title', () => {
      const chunker = new SentenceChunker();
      expect(texts(chunker.push('Call Andr. Then stop. '))).toEqual(['Call Andr.', 'Then stop.']);
      expect(texts(chunker.push('It took 300 ms. Then it stopped. '))).toEqual(['It took 300 ms.', 'Then it stopped.']);
    });
  });

  // The first chunk may end at a clause once it has enough words (#2831).
  describe('early first-clause flush', () => {
    it('ends the first chunk at a comma once the clause has the minimum words', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('Your first meeting tomorrow is at nine,')).toEqual([]);
      expect(chunker.push(' then lunch with the board')).toEqual([
        { text: 'Your first meeting tomorrow is at nine,', boundary: 'clause' },
      ]);
      expect(chunker.flush()).toBe('then lunch with the board');
    });

    it.each([
      ['semicolon', 'The flight is confirmed for Friday; ', 'The flight is confirmed for Friday;'],
      ['colon', 'Here is what changed today: ', 'Here is what changed today:'],
      ['em dash', 'I moved the call to Thursday—', 'I moved the call to Thursday—'],
      ['spaced dash', 'I moved the call to Thursday - ', 'I moved the call to Thursday -'],
    ])('treats a %s as a clause boundary', (_name, input, expected) => {
      const chunker = new SentenceChunker();
      expect(chunker.push(`${input}and told Sam.`)).toEqual([{ text: expected, boundary: 'clause' }]);
    });

    it.each(['Well, - I can, if needed. ', 'Well; – I can, if needed. '])(
      'does not count a spaced dash after a clause mark as a word (%s)',
      (input) => {
        const chunker = new SentenceChunker();
        expect(chunker.push(input)).toEqual([{ text: input.trim(), boundary: 'sentence' }]);
      },
    );

    it('does not count a spaced dash that arrives in a later delta', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('Well, ')).toEqual([]);
      expect(chunker.push('- I can, if needed. ')).toEqual([
        { text: 'Well, - I can, if needed.', boundary: 'sentence' },
      ]);
    });

    it('counts the word after an unspaced em dash toward the minimum', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('Wait—')).toEqual([]);
      expect(chunker.push('I can help, if you want.')).toEqual([
        { text: 'Wait—I can help,', boundary: 'clause' },
      ]);
    });

    it('does not glue a dash after a sentence end onto the first chunk', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('One two three four. — and then more. ')).toEqual([
        { text: 'One two three four.', boundary: 'sentence' },
        { text: '— and then more.', boundary: 'sentence' },
      ]);
    });

    it('does not split a hyphenated word', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('We booked the follow-up meeting with the team')).toEqual([]);
    });

    it('waits past a clause that is too short to speak alone', () => {
      const chunker = new SentenceChunker();
      expect(chunker.push('Sure, ')).toEqual([]);
      expect(chunker.push('I can move it, ')).toEqual([{ text: 'Sure, I can move it,', boundary: 'clause' }]);
    });

    it('takes a sentence end that comes before any long-enough clause', () => {
      const chunker = new SentenceChunker();
      // "Yes." is the first chunk, so the clause after it waits for its sentence.
      expect(chunker.push('Yes. Your first meeting tomorrow is at nine, ')).toEqual([
        { text: 'Yes.', boundary: 'sentence' },
      ]);
    });

    it('splits only the first chunk at a clause; later chunks wait for the sentence', () => {
      const chunker = new SentenceChunker();
      expect(texts(chunker.push('Your first meeting tomorrow is at nine, then lunch with the board, and a call at four. ')))
        .toEqual(['Your first meeting tomorrow is at nine,', 'then lunch with the board, and a call at four.']);
      expect(texts(chunker.push('After that you are free, which is rare. '))).toEqual(['After that you are free, which is rare.']);
    });

    it('splits only at sentences once a flush has spoken the first chunk', () => {
      const chunker = new SentenceChunker();
      chunker.push('Let me check');
      expect(chunker.flush()).toBe('Let me check');
      expect(texts(chunker.push('Your first meeting tomorrow is at nine, then lunch. ')))
        .toEqual(['Your first meeting tomorrow is at nine, then lunch.']);
    });

    it('turns off with a minimum of 0', () => {
      const chunker = new SentenceChunker({ firstClauseMinWords: 0 });
      expect(chunker.push('Your first meeting tomorrow is at nine, then lunch')).toEqual([]);
    });

    it('honours a configured minimum', () => {
      const chunker = new SentenceChunker({ firstClauseMinWords: 2 });
      expect(chunker.push('Good morning, ')).toEqual([{ text: 'Good morning,', boundary: 'clause' }]);
    });
  });
});
