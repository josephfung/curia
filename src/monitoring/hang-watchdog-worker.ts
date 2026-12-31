// hang-watchdog-worker.ts — the watching half of HangWatchdog, in its own thread (#2270).
//
// Nothing here may wait on the main thread. In particular console and process.stdout go
// through it in a worker, so the log line is written to the file descriptor directly.

import { write } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { workerData } from 'node:worker_threads';
import type { HangRecord } from './hang-record.js';
import type { HangWatchdogWorkerData } from './hang-watchdog.js';
import { readMemoryUsage } from './memory-usage.js';
import { StallTracker } from './stall-tracker.js';

/** The longest the record and the log line may hold up the kill (a full pipe, a stuck disk). */
const REPORT_TIMEOUT_MS = 2_000;

const { heartbeat, hangThresholdMs, tickMs, recordPath } = workerData as HangWatchdogWorkerData;
const beats = new Int32Array(heartbeat);
const tracker = new StallTracker(hangThresholdMs, tickMs);

const timer = setInterval(() => {
  if (!tracker.observe(Atomics.load(beats, 0), performance.now())) return;
  clearInterval(timer);
  void reportThenKill(tracker.stalledMs);
}, tickMs);

async function reportThenKill(stalledMs: number): Promise<void> {
  try {
    const record: HangRecord = {
      at: new Date().toISOString(),
      stalledMs: Math.round(stalledMs),
      memory: readMemoryUsage(),
    };
    await Promise.race([
      report(record),
      new Promise((resolve) => setTimeout(resolve, REPORT_TIMEOUT_MS)),
    ]);
  } finally {
    // SIGKILL, because a wedged main thread never runs a signal handler. The supervisor
    // (Docker's restart policy, systemd, pm2) starts Curia again.
    process.kill(process.pid, 'SIGKILL');
  }
}

async function report(record: HangRecord): Promise<void> {
  // The record's failure goes into the log line; it must not stop the kill.
  const recordError = await writeFile(recordPath, JSON.stringify(record)).then(() => undefined, String);
  // Shaped like the main log's JSON lines (60 is pino's fatal).
  const line = JSON.stringify({
    level: 60,
    time: Date.now(),
    component: 'hang-watchdog',
    ...record,
    recordError,
    msg: 'Main thread hung — killing the process so its supervisor restarts it',
  });
  await promisify(write)(1, `${line}\n`);
}
