// speculative-turn.ts — the gate a speculative voice turn waits on (#2831).
//
// A user turn starts at end-of-speech, while the turn hold is still open, so
// the model's time to first token overlaps the hold. Until the hold closes the
// turn is speculative: the caller may still resume, or the local second pass
// may change the words. Its effects (speech, tool calls, transcript and
// working-memory writes) wait on this gate. The hold confirms it, or anything
// that changes the utterance abandons it, and then nothing of it is kept.

export type TurnGateState = 'pending' | 'confirmed' | 'abandoned';

/** Settles once: true when confirmed, false when abandoned. */
export class TurnGate {
  private current: TurnGateState = 'pending';
  private resolve!: (confirmed: boolean) => void;
  readonly settled: Promise<boolean>;

  /** An abort of `signal` while pending abandons the gate, so nothing waits on it forever. */
  constructor(signal: AbortSignal) {
    this.settled = new Promise(resolve => {
      this.resolve = resolve;
    });
    if (signal.aborted) {
      this.abandon();
    } else {
      signal.addEventListener('abort', () => this.abandon(), { once: true });
    }
  }

  get state(): TurnGateState {
    return this.current;
  }

  confirm(): void {
    if (this.current !== 'pending') return;
    this.current = 'confirmed';
    this.resolve(true);
  }

  abandon(): void {
    if (this.current !== 'pending') return;
    this.current = 'abandoned';
    this.resolve(false);
  }
}

/**
 * Same words, ignoring case and sentence punctuation (in-word apostrophes
 * count: "well" and "we'll" differ). The local streaming draft is
 * lower-case with no punctuation, and the second pass adds both: a turn that
 * ran on the draft is still answering what the caller said.
 */
export function sameWords(a: string, b: string): boolean {
  return wordsOf(a) === wordsOf(b);
}

function wordsOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    // An apostrophe inside a word stays ("we'll" is not "well"); a quote mark
    // around words is punctuation.
    .replace(/(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}
