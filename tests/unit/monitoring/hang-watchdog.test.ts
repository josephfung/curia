// The watchdog kills its own process, so the end-to-end cases run it in a child.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StallTracker } from '../../../src/monitoring/stall-tracker.js';

describe('StallTracker', () => {
  it('reports a hang only once the counter has stood still for the threshold', () => {
    const tracker = new StallTracker(3_000, 1_000);
    expect(tracker.observe(1, 0)).toBe(false);
    expect(tracker.observe(1, 1_000)).toBe(false);
    expect(tracker.observe(1, 2_000)).toBe(false);
    expect(tracker.observe(1, 3_000)).toBe(true);
    expect(tracker.stalledMs).toBe(3_000);
  });

  it('starts over when the counter moves', () => {
    const tracker = new StallTracker(3_000, 1_000);
    tracker.observe(1, 0);
    tracker.observe(1, 2_000);
    expect(tracker.observe(2, 3_000)).toBe(false);
    expect(tracker.stalledMs).toBe(0);
    expect(tracker.observe(2, 5_000)).toBe(false);
  });

  // A suspended laptop or `docker pause` stops both threads. The clock jumps, but nothing hung.
  it('does not count time the watchdog itself was not running', () => {
    const tracker = new StallTracker(60_000, 1_000);
    tracker.observe(1, 0);
    expect(tracker.observe(1, 3_600_000)).toBe(false);
    expect(tracker.observe(2, 3_601_000)).toBe(false);
  });
});

describe('HangWatchdog (child process)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'curia-hang-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function run(...args: string[]): Promise<{ code: number | null; signal: string | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/hang-watchdog/wedge.ts', ...args]);
      let out = '';
      child.stdout.on('data', (chunk) => { out += String(chunk); });
      child.stderr.on('data', (chunk) => { out += String(chunk); });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, out }));
    });
  }

  it('records the hang and kills a process whose main thread is wedged', async () => {
    const recordPath = join(dir, 'hang.json');
    const { signal, out } = await run('wedge', recordPath, '1000', '0');
    expect(signal, out).toBe('SIGKILL');
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    expect(record['stalledMs']).toBeGreaterThanOrEqual(1_000);
    expect(Date.now() - Date.parse(record['at'] as string)).toBeLessThan(60_000);
    expect(record['memory']).toMatchObject({ used_bytes: expect.any(Number) });
    // The main thread cannot flush a worker's console output while wedged, so this line
    // reaching us shows the worker wrote it to stdout itself.
    expect(out).toContain('Main thread hung');
  }, 20_000);

  it('still kills when the record cannot be written', async () => {
    const { signal, out } = await run('wedge', join(dir, 'missing', 'hang.json'), '1000', '0');
    expect(signal, out).toBe('SIGKILL');
  }, 20_000);

  it('leaves a healthy process alone for longer than the threshold', async () => {
    const recordPath = join(dir, 'hang.json');
    const { code, out } = await run('healthy', recordPath, '1000', '2500');
    expect(code, out).toBe(0);
    expect(existsSync(recordPath)).toBe(false);
  }, 20_000);
});
