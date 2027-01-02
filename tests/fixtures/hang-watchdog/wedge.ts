// Child process for tests/unit/monitoring/hang-watchdog.test.ts and
// tests/docker/test-hang-watchdog.sh: starts the watchdog, then does what argv says.
//   wedge  - block the main thread with a microtask loop, as patchright did in #2255
//   healthy - keep the event loop turning, then exit 0
// WATCHDOG_SRC is the src/ directory to load it from (the image's own copy, in the docker test).
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { HangWatchdog as HangWatchdogType } from '../../../src/monitoring/hang-watchdog.js';

const [mode, recordPath, thresholdMs, runMs] = process.argv.slice(2) as [string, string, string, string];
const src = process.env['WATCHDOG_SRC'] ?? new URL('../../../src', import.meta.url).pathname;
const { HangWatchdog } = await import(pathToFileURL(`${src}/monitoring/hang-watchdog.ts`).href) as {
  HangWatchdog: typeof HangWatchdogType;
};
const say = (text: string): void => { process.stdout.write(`${text}\n`); };
const logger = { info: () => {}, warn: say, error: say, child: () => logger };

say(`boot record=${existsSync(recordPath)}`);
new HangWatchdog({
  logger: logger as never, hangThresholdMs: Number(thresholdMs), recordPath, tickMs: 100,
}).start();

if (mode === 'wedge') {
  setTimeout(() => {
    // Returning the promise would chain them all, and the heap would run out before the watchdog acts.
    const spin = (): void => { void Promise.resolve().then(spin); };
    spin();
  }, 300);
} else {
  setTimeout(() => process.exit(0), Number(runMs));
}
