// hang-watchdog.ts — restarts Curia when its main thread stops running (#2270).
//
// Every other monitor (/api/health, the scheduler watchdog, the DB monitor) runs on the main
// event loop and freezes with it, and Docker's `restart:` policy ignores an `unhealthy`
// container. So the main thread bumps a shared counter about once a second, and a worker
// thread, which has its own event loop, kills the process once the counter stands still.
//
// It looks only at the counter, never at health status: `degraded` is normal for minutes after
// a boot, so acting on it would cause a restart loop.
//
// Recovery needs a supervisor that restarts the process. Linux ignores a SIGKILL that PID 1
// sends itself; the image's PID 1 is tsx, with Curia as its child, and tsx exits when its
// child is killed (tests/docker/test-hang-watchdog.sh).

import { Worker } from 'node:worker_threads';
import type { Logger } from '../logger.js';

export interface HangWatchdogConfig {
  logger: Logger;
  hangThresholdMs: number;
  /** Where to leave the record the next boot reports (see HANG_RECORD_PATH). */
  recordPath: string;
  /** How often the main thread beats and the worker looks. Default 1s. */
  tickMs?: number;
}

export interface HangWatchdogWorkerData {
  heartbeat: SharedArrayBuffer;
  hangThresholdMs: number;
  tickMs: number;
  recordPath: string;
}

export class HangWatchdog {
  private readonly log: Logger;

  constructor(private readonly config: HangWatchdogConfig) {
    this.log = config.logger.child({ component: 'hang-watchdog' });
  }

  /** Runs until the process exits, so a hang during shutdown is caught too. */
  start(): void {
    const { hangThresholdMs, recordPath, tickMs = 1_000 } = this.config;
    if (process.pid === 1) {
      this.log.warn('Hang watchdog cannot restart Curia: it is running as PID 1, which cannot kill itself. Run it under an init (docker run --init).');
    }

    const heartbeat = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const beats = new Int32Array(heartbeat);
    setInterval(() => { Atomics.add(beats, 0, 1); }, tickMs).unref();

    const workerData: HangWatchdogWorkerData = { heartbeat, hangThresholdMs, tickMs, recordPath };
    const worker = new Worker(new URL('./hang-watchdog-worker.ts', import.meta.url), { workerData });
    // Without this listener a worker that fails would take the whole process down.
    worker.on('error', (err) => {
      this.log.error({ err }, 'Hang watchdog stopped — a hung main thread will not be restarted until Curia restarts');
    });
    worker.unref();
    this.log.info({ hangThresholdMs }, 'Hang watchdog started');
  }
}
