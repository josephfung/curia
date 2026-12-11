// sentence-chunker.ts — accumulate streamed text deltas and emit complete
// sentences for TTS as soon as they are terminated.
//
// The voice cascade needs to start speaking before the LLM has finished its
// whole reply, otherwise time-to-first-audio tracks the full generation
// latency. We buffer incoming deltas and normally flush a chunk whenever a sentence
// terminator (`.`, `!`, `?`) is followed by whitespace or the end of input.
// The remainder is flushed by flush() when the stream ends.
//
// The first chunk may end earlier, at a clause boundary, once it holds enough
// words: TTS then starts before a long opening sentence is finished (#2831).
// Later chunks keep sentence boundaries, so the rest of the reply keeps its
// sentence-level prosody.

/**
 * A sentence terminator followed by trailing whitespace marks a boundary. The
 * lookbehind starts a match only at the first of a run of terminators: without
 * it a long "......" run rescanned itself from every position (quadratic).
 */
const SENTENCE_BOUNDARY = /(?<![.!?])[.!?]+["')\]]*\s/g;

/**
 * A clause boundary: a comma, semicolon or colon followed by whitespace, an em
 * dash, or a spaced en dash or hyphen. Requiring whitespace after the
 * punctuation keeps "3,500" and "10:30" whole even when a delta ends mid-number.
 * The space before a spaced dash is asserted, not consumed, so "Well, - I" still
 * matches the dash after the comma's own match has taken the shared space.
 */
const CLAUSE_BOUNDARY = /[,;:]["')\]]*\s|—\s*|(?<=\s)[–-]\s/g;

/**
 * Titles that end in a period but never end a sentence before a name. Splitting
 * after them gave TTS a lone "Dr." chunk. "Jr.", "St." and "etc." are left out:
 * they often do end a sentence. Case-sensitive, so "300 ms." still ends one.
 */
const TITLE_ABBREVIATION = /(?:^|[\s("'—])(?:Mr|Mrs|Ms|Dr|Prof|Mt|vs)\.$/;
/** Characters before a period that TITLE_ABBREVIATION needs: " Prof" is the longest. */
const TITLE_WINDOW = 5;

/** Default minimum words before the first chunk may end at a clause boundary. */
export const DEFAULT_FIRST_CLAUSE_MIN_WORDS = 4;

export interface SentenceChunkerOptions {
  /**
   * Words the first chunk needs before it may end at a clause boundary instead
   * of a sentence boundary (#2831). 0 turns the early flush off.
   */
  firstClauseMinWords?: number;
}

/** Why push() ended a chunk. */
export type ChunkBoundary = 'sentence' | 'clause';

export interface Chunk {
  text: string;
  boundary: ChunkBoundary;
}

export class SentenceChunker {
  private buffer = '';
  /** Whether any chunk has left the chunker this turn; only the first may end at a clause. */
  private emitted = false;
  private readonly firstClauseMinWords: number;
  // Scan positions carried between pushes. The buffer only grows at its end,
  // so a match already rejected stays rejected: rescanning the whole buffer on
  // every delta made a long run of dashes or titles quadratic over a reply.
  /** Where the sentence scan resumes: just past the last title it skipped. */
  private sentenceFrom = 0;
  /** Where the clause scan resumes, and the words counted before that point. */
  private clauseFrom = 0;
  private clauseWords = 0;
  private clauseInWord = false;

  constructor(options: SentenceChunkerOptions = {}) {
    this.firstClauseMinWords = options.firstClauseMinWords ?? DEFAULT_FIRST_CLAUSE_MIN_WORDS;
  }

  /**
   * Feed a text delta. Returns any chunks that became available. A single
   * delta may complete zero, one, or several.
   */
  push(delta: string): Chunk[] {
    if (!delta) return [];
    this.buffer += delta;

    const chunks: Chunk[] = [];
    for (;;) {
      const next = this.nextBoundary();
      if (!next) break;
      const text = this.buffer.slice(0, next.end).trim();
      this.buffer = this.buffer.slice(next.end);
      this.sentenceFrom = Math.max(0, this.sentenceFrom - next.end);
      this.resetClauseScan();
      if (text) {
        chunks.push({ text, boundary: next.boundary });
        this.emitted = true;
      }
    }
    return chunks;
  }

  /**
   * Flush the remaining buffered text (called once the stream ends, or before a
   * tool call). Returns the trailing partial sentence, or null if nothing is
   * buffered.
   */
  flush(): string | null {
    const remainder = this.buffer.trim();
    this.reset();
    if (remainder.length === 0) return null;
    this.emitted = true;
    return remainder;
  }

  /** Discard buffered text without emitting it (used on barge-in / abort). */
  reset(): void {
    this.buffer = '';
    this.sentenceFrom = 0;
    this.resetClauseScan();
  }

  private resetClauseScan(): void {
    this.clauseFrom = 0;
    this.clauseWords = 0;
    this.clauseInWord = false;
  }

  /** End offset of the earliest usable boundary in the buffer, if any. */
  private nextBoundary(): { end: number; boundary: ChunkBoundary } | null {
    const sentenceEnd = this.firstSentenceEnd();
    const clauseEnd = this.emitted || this.firstClauseMinWords <= 0 ? null : this.firstClauseEnd(sentenceEnd);
    if (clauseEnd !== null) return { end: clauseEnd, boundary: 'clause' };
    if (sentenceEnd !== null) return { end: sentenceEnd, boundary: 'sentence' };
    return null;
  }

  private firstSentenceEnd(): number | null {
    SENTENCE_BOUNDARY.lastIndex = this.sentenceFrom;
    for (let m = SENTENCE_BOUNDARY.exec(this.buffer); m; m = SENTENCE_BOUNDARY.exec(this.buffer)) {
      // "Dr. Smith": the period belongs to the title, not the end of a sentence.
      // A lone period only: "Dr... " is an ellipsis and still ends the chunk.
      if (/^\.["')\]]*\s$/.test(m[0]) && TITLE_ABBREVIATION.test(this.buffer.slice(Math.max(0, m.index - TITLE_WINDOW), m.index + 1))) {
        this.sentenceFrom = m.index + m[0].length;
        continue;
      }
      return m.index + m[0].length;
    }
    return null;
  }

  /** The first clause boundary before `before` whose clause has enough words. */
  private firstClauseEnd(before: number | null): number | null {
    // Words before each boundary are counted once per character as the scan
    // moves forward, not recounted from the start at every match.
    CLAUSE_BOUNDARY.lastIndex = this.clauseFrom;
    for (let m = CLAUSE_BOUNDARY.exec(this.buffer); m; m = CLAUSE_BOUNDARY.exec(this.buffer)) {
      const end = m.index + m[0].length;
      // Compare the match's end: a match can run past the sentence end
      // ("four. — and"), and must not glue the dash onto that sentence.
      if (before !== null && end > before) return null;
      for (let i = this.clauseFrom; i < end; i++) {
        const space = /\s/.test(this.buffer[i]!);
        // Punctuation the boundary matched joins the word before it, so it
        // never counts as a word of its own.
        if (!space && !this.clauseInWord && i < m.index) this.clauseWords++;
        this.clauseInWord = !space;
      }
      // An em dash needs no space after it: "Wait—I can" is two words, so the
      // dash separates them even though it is not whitespace.
      if (m[0].startsWith('—')) this.clauseInWord = false;
      // Counted up to the punctuation: "Sure, " is one word, too short to speak alone.
      if (this.clauseWords >= this.firstClauseMinWords) return end;
      this.clauseFrom = end;
    }
    return null;
  }
}
