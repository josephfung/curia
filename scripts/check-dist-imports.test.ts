import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = path.join(import.meta.dirname, 'check-dist-imports.mjs');
const dirs: string[] = [];

// Fixture packages, so the test does not depend on how a real dependency is
// packaged (web-push was the CommonJS example until it moved to ESM in 4.0).
// cjs-fixture is shaped like web-push 3.x was: Node's static detection finds
// FixtureError as a named export, but makeKeys lives only on the default.
const PACKAGES: Record<string, Record<string, string>> = {
  'cjs-fixture': {
    'package.json': JSON.stringify({ name: 'cjs-fixture', main: 'index.js' }),
    'index.js': [
      'const lib = {};',
      'lib.makeKeys = function makeKeys() {};',
      'module.exports = lib;',
      'module.exports.FixtureError = class FixtureError extends Error {};',
      '',
    ].join('\n'),
  },
  'esm-fixture': {
    'package.json': JSON.stringify({ name: 'esm-fixture', type: 'module', exports: './index.js' }),
    'index.js': 'export function getDomain() {}\n',
  },
};

/**
 * Run the checker with plain node, as CI does, on a one-file bundle. The script
 * is copied beside a node_modules holding the fixtures, which is where Node
 * resolves its imports from.
 */
function check(bundle: string): { status: number | null; output: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'dist-imports-'));
  dirs.push(dir);
  for (const [name, files] of Object.entries(PACKAGES)) {
    const pkgDir = path.join(dir, 'node_modules', name);
    mkdirSync(pkgDir, { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(path.join(pkgDir, file), content);
  }
  const script = path.join(dir, 'check-dist-imports.mjs');
  copyFileSync(SCRIPT, script);
  const file = path.join(dir, 'index.js');
  writeFileSync(file, bundle);
  const result = spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('check-dist-imports', () => {
  it('fails on a named import that a CommonJS package only has on its default (#2410)', () => {
    const { status, output } = check('import { makeKeys, FixtureError } from "cjs-fixture";\n');
    expect(status).toBe(1);
    expect(output).toContain('cjs-fixture: no named export "makeKeys"');
    expect(output).toContain('import its default');
    // FixtureError is a real named export, so it is not reported.
    expect(output).not.toContain('"FixtureError"');
  });

  it('passes the default import, named ESM imports, and skips relative and node: imports', () => {
    const { status, output } = check([
      'import lib from "cjs-fixture";',
      'import { getDomain } from "esm-fixture";',
      'import { readFileSync } from "node:fs";',
      'import { helper } from "./chunk.js";',
      '',
    ].join('\n'));
    // Exact count: a checker that silently skipped the fixture imports would print 0.
    expect(output).toContain('2 bindings from 2 packages resolve under Node ESM');
    expect(status).toBe(0);
  });

  it('fails on a default import from an ESM package that has none', () => {
    const { status, output } = check('import esm from "esm-fixture";\n');
    expect(status).toBe(1);
    expect(output).toContain('esm-fixture: no default export');
  });

  it('checks a re-export from a package, and a default import beside a namespace', () => {
    const bad = check([
      'export { makeKeys } from "cjs-fixture";',
      'import missing, * as missingAll from "curia-no-such-package";',
      '',
    ].join('\n'));
    expect(bad.status).toBe(1);
    expect(bad.output).toContain('cjs-fixture: no named export "makeKeys"');
    // The default-plus-namespace form is parsed, so its package is loaded and checked.
    expect(bad.output).toContain('curia-no-such-package: could not be loaded');

    const good = check([
      'export { FixtureError } from "cjs-fixture";',
      'export * from "esm-fixture";',
      'import lib, * as libAll from "cjs-fixture";',
      '',
    ].join('\n'));
    expect(good.status).toBe(0);
  });

  it('fails when a package cannot be loaded at all', () => {
    const { status, output } = check('import { thing } from "curia-no-such-package";\n');
    expect(status).toBe(1);
    expect(output).toContain('curia-no-such-package: could not be loaded');
  });
});
