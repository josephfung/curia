// stall-tracker.ts — decides when a heartbeat counter has stood still for too long (#2270).

export class StallTracker {
  private lastCount: number | null = null;
  private lastSeenAt = 0;
  private stalled = 0;

  constructor(
    private readonly thresholdMs: number,
    private readonly tickMs: number,
  ) {}

  /** How long the counter has stood still, in time this tracker was running. */
  get stalledMs(): number {
    return this.stalled;
  }

  /** Record one look at the counter. True once it hasn't moved for the threshold. */
  observe(count: number, now: number): boolean {
    if (count !== this.lastCount) {
      this.stalled = 0;
    } else {
      // A suspended host or a paused container stops this thread as well as the main one, and
      // then the clock jumps. One look adds at most two ticks, so the main thread gets its
      // chance to beat again before the gap can count as a hang.
      this.stalled += Math.min(now - this.lastSeenAt, this.tickMs * 2);
    }
    this.lastCount = count;
    this.lastSeenAt = now;
    return this.stalled >= this.thresholdMs;
  }
}
