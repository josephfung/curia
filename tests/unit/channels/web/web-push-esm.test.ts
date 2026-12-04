import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The built app runs under Node's own ESM loader, which is stricter than
// Vitest's interop: a named import Vitest accepts can still fail to link in the
// deployed app (#2410, when web-push was CommonJS). web-push is ESM since 4.0;
// this runs the real loader in a child process to confirm the named exports
// vapid.ts imports are there.
describe('web-push under Node ESM', () => {
  it('provides every named export vapid.ts imports', () => {
    const script = [
      "import * as webpush from 'web-push';",
      "const names = ['generateVAPIDKeys', 'sendNotification', 'setVapidDetails', 'WebPushError'];",
      "const missing = names.filter((name) => typeof webpush[name] !== 'function');",
      'process.stdout.write(JSON.stringify(missing));',
    ].join('\n');
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      // Eval code resolves packages from cwd, so run it from the repo root.
      cwd: path.resolve(import.meta.dirname, '../../../..'),
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual([]);
  });
});
