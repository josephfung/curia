/**
 * Detects sustained TTS starvation in a call (#2831).
 *
 * A chunk is starved when its audio arrives slower than it plays, so the caller
 * hears a gap inside a sentence. A few milliseconds now and then are normal; a
 * TTS engine running past real time starves every chunk. The window adds up
 * chunks until it holds `windowAudioMs` of audio, then reports the window if at
 * least `ratio` of that time was starved, and starts again; `flush` judges the
 * partial window at the end of a call. A call that stays
 * choppy reports once per window, so the warning repeats without flooding.
 */

export const STARVATION_WINDOW_AUDIO_MS = 15_000;
export const STARVATION_WARN_RATIO = 0.05;

export interface StarvedWindow {
  audioMs: number;
  starvedMs: number;
}

export class StarvationWindow {
  private audioMs = 0;
  private starvedMs = 0;

  constructor(
    private readonly windowAudioMs: number = STARVATION_WINDOW_AUDIO_MS,
    private readonly ratio: number = STARVATION_WARN_RATIO,
  ) {}

  /** Add one delivered chunk. Returns the window when it closes starved, else null. */
  record(chunkAudioMs: number, chunkStarvedMs: number): StarvedWindow | null {
    this.audioMs += chunkAudioMs;
    this.starvedMs += chunkStarvedMs;
    if (this.audioMs < this.windowAudioMs) return null;
    return this.close();
  }

  /**
   * Close the partial window at the end of a call. A short call, or the last
   * stretch of a long one, holds less than a full window and would otherwise
   * never be judged.
   */
  flush(): StarvedWindow | null {
    return this.audioMs > 0 ? this.close() : null;
  }

  private close(): StarvedWindow | null {
    const closed = { audioMs: this.audioMs, starvedMs: this.starvedMs };
    this.audioMs = 0;
    this.starvedMs = 0;
    return closed.starvedMs >= closed.audioMs * this.ratio ? closed : null;
  }
}
