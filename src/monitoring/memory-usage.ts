// memory-usage.ts — how much memory Curia is using, for /api/health and the hang record (#2270).
//
// Inside a container cgroup v2 has the figures the kernel enforces. Elsewhere (running from
// source, macOS, no cgroup) it falls back to this process's RSS, with no limit to report.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MemoryUsage {
  /** Where the figures come from: the container's cgroup, or this process alone. */
  source: 'cgroup' | 'process';
  /** `memory.current` (which includes page cache the kernel can reclaim), or process RSS. */
  used_bytes: number;
  /** null when no limit is set, or none can be read. */
  limit_bytes: number | null;
  /** Processes the kernel has killed for memory in this cgroup. null without a cgroup. */
  oom_kills: number | null;
}

const CGROUP_ROOT = '/sys/fs/cgroup';

export function readMemoryUsage(cgroupRoot: string = CGROUP_ROOT): MemoryUsage {
  const used = readCount(join(cgroupRoot, 'memory.current'));
  if (used === null) {
    return { source: 'process', used_bytes: process.memoryUsage.rss(), limit_bytes: null, oom_kills: null };
  }
  return {
    source: 'cgroup',
    used_bytes: used,
    // The file holds "max" when no limit is set, which is not a count.
    limit_bytes: readCount(join(cgroupRoot, 'memory.max')),
    oom_kills: readCount(join(cgroupRoot, 'memory.events'), /^oom_kill (\d+)$/m),
  };
}

/** The number in a cgroup file, or null when the file or the number isn't there. */
function readCount(path: string, pattern = /^(\d+)$/m): number | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // Best-effort by design: no cgroup v2 here is a normal way to run Curia, and these are
    // figures only. The caller falls back, and `source` says that it did.
    return null;
  }
  const match = pattern.exec(text);
  return match ? Number(match[1]) : null;
}
