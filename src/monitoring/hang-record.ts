// hang-record.ts — the note a hung process leaves for the next one (#2270).

import { join } from 'node:path';
import type { MemoryUsage } from './memory-usage.js';

/**
 * In the application directory: a restart policy restarts the same container, whose own
 * filesystem survives, while /tmp is a tmpfs in some deployments and is wiped on every start.
 * Recreating the container drops the record, and with it the notice.
 */
export const HANG_RECORD_PATH = join(import.meta.dirname, '../../.curia-hang.json');

export interface HangRecord {
  /** When the watchdog gave up on the main thread (ISO). */
  at: string;
  stalledMs: number;
  memory: MemoryUsage;
}
