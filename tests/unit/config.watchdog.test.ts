import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadYamlConfig, resolveWatchdogConfig } from '../../src/config.js';

function load(content: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curia-config-'));
  fs.writeFileSync(path.join(dir, 'default.yaml'), content);
  return loadYamlConfig(dir);
}

describe('watchdog config', () => {
  it('is on at 60 seconds unless configured', () => {
    expect(resolveWatchdogConfig(undefined)).toEqual({ enabled: true, hangThresholdMs: 60_000 });
  });

  it('can be disabled', () => {
    expect(resolveWatchdogConfig(load('watchdog:\n  enabled: false\n').watchdog).enabled).toBe(false);
  });

  it.each([
    ['a string "false", which would read as enabled', 'enabled: "false"', 'watchdog.enabled'],
    ['a threshold short enough to kill a busy process', 'hangThresholdMs: 500', 'watchdog.hangThresholdMs'],
    ['a fractional threshold', 'hangThresholdMs: 60000.5', 'watchdog.hangThresholdMs'],
  ])('rejects %s', (_name, line, message) => {
    expect(() => load(`watchdog:\n  ${line}\n`)).toThrow(message);
  });

  it('rejects a watchdog block that is not a mapping', () => {
    expect(() => load('watchdog: false\n')).toThrow('watchdog must be a YAML mapping');
  });
});
