import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMemoryUsage } from '../../../src/monitoring/memory-usage.js';

const dirs: string[] = [];

function cgroup(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'curia-cgroup-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('readMemoryUsage', () => {
  it('reads use, limit and OOM kills from cgroup v2', () => {
    const root = cgroup({
      'memory.current': '796917760\n',
      'memory.max': '2147483648\n',
      'memory.events': 'low 0\nhigh 0\nmax 41\noom 3\noom_kill 2\noom_group_kill 0\n',
    });
    expect(readMemoryUsage(root)).toEqual({
      source: 'cgroup', used_bytes: 796917760, limit_bytes: 2147483648, oom_kills: 2,
    });
  });

  it('reports no limit when the cgroup has none', () => {
    const root = cgroup({ 'memory.current': '1000\n', 'memory.max': 'max\n', 'memory.events': 'oom_kill 0\n' });
    expect(readMemoryUsage(root)).toEqual({ source: 'cgroup', used_bytes: 1000, limit_bytes: null, oom_kills: 0 });
  });

  it('falls back to process RSS without a cgroup', () => {
    const usage = readMemoryUsage('/nonexistent-cgroup');
    expect(usage).toMatchObject({ source: 'process', limit_bytes: null, oom_kills: null });
    // A running Node process holds more than 10 MB.
    expect(usage.used_bytes).toBeGreaterThan(10_000_000);
  });
});
