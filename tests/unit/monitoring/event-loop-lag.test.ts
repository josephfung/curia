import { describe, it, expect } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { EventLoopLag } from '../../../src/monitoring/event-loop-lag.js';

describe('EventLoopLag', () => {
  it('reports how long the loop was blocked, without the sampling interval', async () => {
    const lag = new EventLoopLag();
    expect(lag.read()).toEqual({ p99_ms: 0, max_ms: 0 });
    lag.start();
    try {
      await sleep(50);
      const until = Date.now() + 200;
      while (Date.now() < until) { /* block the event loop */ }
      await sleep(50);
      const { max_ms } = lag.read();
      expect(max_ms).toBeGreaterThanOrEqual(150);
    } finally {
      lag.stop();
    }
  });
});
