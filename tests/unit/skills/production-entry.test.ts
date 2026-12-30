/**
 * Production must run one module instance of src/ (#3042). Skill handlers are imported
 * from their .ts files and pull in src/ as they go. When the app itself ran from a bundle, it held
 * a second copy of every class, so a handler's `err instanceof SomeError` never matched in prod
 * while every test (all from src/) passed.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');

describe('production entry point', () => {
  it('runs the app from src/ in the image and under `pnpm start`, never from a bundle', () => {
    const cmds = readFileSync(join(ROOT, 'Dockerfile'), 'utf8').match(/^CMD .*$/gm) ?? [];
    expect(cmds).toEqual(['CMD ["./node_modules/.bin/tsx", "src/index.ts"]']);

    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.start).toBe('tsx src/index.ts');
  });

  it("matches a service's error class in a handler loaded the way the image loads it", () => {
    // A real tsx process, not vitest: vitest's module runner is what hid #3042.
    const out = execFileSync(
      join(ROOT, 'node_modules/.bin/tsx'),
      ['tests/fixtures/production-entry/email-list-unknown-account.ts', 'src/skills/outbound-gateway.ts'],
      { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    expect(JSON.parse(out)).toEqual({
      success: false,
      error: "unknown account 'principal'; available: [curia, work]",
    });
  }, 70_000);
});
