// event-loop-lag.ts — how late the main event loop runs its timers, for /api/health (#2270).

import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface EventLoopLagReading {
  p99_ms: number;
  max_ms: number;
}

const RESOLUTION_MS = 20;
const WINDOW_MS = 60_000;

/**
 * Covers the current window of up to a minute and the one before it. Windows turn over on a
 * timer rather than on read, so several readers (Docker's health check, the console, an
 * uptime monitor) never reset each other's figures.
 */
export class EventLoopLag {
  private readonly histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  private previous: EventLoopLagReading = { p99_ms: 0, max_ms: 0 };
  private timer: NodeJS.Timeout | null = null;

  start(): void {
    if (this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => {
      this.previous = this.current();
      this.histogram.reset();
    }, WINDOW_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.histogram.disable();
  }

  read(): EventLoopLagReading {
    const now = this.current();
    return {
      p99_ms: Math.max(now.p99_ms, this.previous.p99_ms),
      max_ms: Math.max(now.max_ms, this.previous.max_ms),
    };
  }

  private current(): EventLoopLagReading {
    // Each sample is the gap between two timer runs, so an idle loop reads as the resolution.
    const lag = (ns: number): number => Math.max(0, Math.round(ns / 1e6 - RESOLUTION_MS));
    return { p99_ms: lag(this.histogram.percentile(99)), max_ms: lag(this.histogram.max) };
  }
}
