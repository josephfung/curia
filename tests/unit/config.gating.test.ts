// config.gating.test.ts — retired gating keys and the escalation judge switch (#2159, #2194).
//
// Band gating is the only policy since #2194. `autonomy.gating` and
// `escalation.judge.timeout_ms` are accepted and ignored so an older config still boots;
// switching the judge off is refused, because every send review would then fail.

import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadYamlConfig } from '../../src/config.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeConfig(defaultYaml: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curia-gating-cfg-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'default.yaml'), defaultYaml);
  return dir;
}

describe('loadYamlConfig — retired autonomy.gating (#2194)', () => {
  // Any value, including the old `tier` and a value the old validator rejected.
  it.each(['band', 'tier', 'score'])('boots with autonomy.gating: %s and ignores it', (value) => {
    const config = loadYamlConfig(writeConfig(`autonomy:\n  gating: ${value}\n`));
    expect(config).toBeDefined();
  });
});

describe('loadYamlConfig — escalation judge (#2194)', () => {
  it('refuses escalation.judge.enabled: false', () => {
    // Every band review would be a judge failure: autonomous sends hold, principal-directed ones go unreviewed at 80+.
    expect(() => loadYamlConfig(writeConfig('escalation:\n  judge:\n    enabled: false\n')))
      .toThrow(/escalation.judge.enabled: false is not supported/);
  });

  it.each(['0', '"false"', 'null', '[]'])('refuses a non-boolean escalation.judge.enabled: %s', (value) => {
    // A falsy non-boolean would otherwise disable the judge without tripping the `=== false` guard.
    expect(() => loadYamlConfig(writeConfig(`escalation:\n  judge:\n    enabled: ${value}\n`)))
      .toThrow(/escalation.judge.enabled must be a boolean/);
  });

  it('refuses it even with the retired autonomy.gating: tier alongside', () => {
    expect(() => loadYamlConfig(writeConfig('autonomy:\n  gating: tier\nescalation:\n  judge:\n    enabled: false\n')))
      .toThrow(/escalation.judge.enabled: false is not supported/);
  });

  it('accepts and ignores the retired escalation.judge.timeout_ms', () => {
    expect(() => loadYamlConfig(writeConfig('escalation:\n  judge:\n    enabled: true\n    timeout_ms: 3000\n'))).not.toThrow();
  });
});
