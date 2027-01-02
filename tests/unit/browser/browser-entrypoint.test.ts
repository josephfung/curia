// tests/unit/browser/browser-entrypoint.test.ts — the browser container launches Chrome
// with the flags Patchright uses when it launches Chromium itself (#2541).
//
// docker/browser-entrypoint.sh copies them because the container has no Node to ask
// Patchright. A Patchright bump that changes them fails this test, so the copy is
// updated alongside (Patchright bumps are held for human review anyway).

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const repoRoot = join(import.meta.dirname, '../../..');
const entrypoint = readFileSync(join(repoRoot, 'docker/browser-entrypoint.sh'), 'utf8');

// patchright-core is patchright's dependency, not ours: resolve it from patchright.
const patchrightDir = realpathSync(join(repoRoot, 'node_modules/patchright'));
const coreDir = dirname(createRequire(join(patchrightDir, 'package.json')).resolve('patchright-core/package.json'));
const bundle = readFileSync(join(coreDir, 'lib/coreBundle.js'), 'utf8');

/**
 * The switches Patchright launches Chromium with. Its bundle doesn't export them, so this
 * runs the block that builds them, which applies Patchright's own filters to the lists.
 */
function patchrightSwitches(): string[] {
  const from = bundle.indexOf('disabledFeatures = [');
  const list = bundle.indexOf('chromiumSwitches = (options) => [', from);
  const end = '].filter(Boolean);';
  const to = bundle.indexOf(end, list);
  expect(Math.min(from, list, to), 'flag lists not found in patchright-core: has the bundle layout changed?').toBeGreaterThan(-1);
  const source = bundle.slice(from, to + end.length);
  const build = new Function('process', `let disabledFeatures, enabledFeatures, chromiumSwitches;\n${source}\nreturn chromiumSwitches();`);
  return build({ env: {}, platform: 'linux' }) as string[];
}

/** Every flag the entrypoint launches Chrome with, unquoted. */
function entrypointFlags(): string[] {
  const command = /\/ms-playwright\/chrome \\\n([\s\S]*?)\n\s*about:blank &/.exec(entrypoint);
  expect(command, 'Chrome launch command not found in browser-entrypoint.sh').not.toBeNull();
  return command![1]!.split('\n').map(line => line.trim().replace(/ \\$/, '').replace(/^(["'])(.*)\1$/, '$2'));
}

// What the container adds on top of Patchright's switches.
const CONTAINER_FLAGS = [
  '--window-size',
  '--lang',
  '--accept-lang',
  '--proxy-server',
  '--proxy-bypass-list',
  '--host-resolver-rules',
  '--force-webrtc-ip-handling-policy',
  '--user-data-dir',
  '--remote-debugging-port',
];

const isFeatureList = (flag: string): boolean => /^--(?:enable|disable)-features=/.test(flag);

/** The names in a --enable-features / --disable-features flag, sorted. */
function features(flags: string[], name: string): string[] {
  const matches = flags.filter(f => f.startsWith(`${name}=`));
  // Chrome honours only the last of a repeated flag.
  expect(matches, name).toHaveLength(1);
  return matches[0]!.slice(name.length + 1).split(',').sort();
}

describe('browser-entrypoint.sh Chrome flags', () => {
  it('passes the switches Patchright passes, and no others but its own', () => {
    const expected = [...new Set(patchrightSwitches())].filter(f => !isFeatureList(f));
    expect(expected.length).toBeGreaterThan(10);
    const copied = entrypointFlags()
      .filter(f => !isFeatureList(f) && !CONTAINER_FLAGS.includes(f.split('=')[0]!));
    expect(copied.sort()).toEqual(expected.sort());
  });

  it.each(['--disable-features', '--enable-features'])('%s lists the features Patchright lists', (name) => {
    expect(features(entrypointFlags(), name)).toEqual(features(patchrightSwitches(), name));
  });

  it('never turns the sandbox off', () => {
    expect(entrypoint).not.toMatch(/--no-sandbox|--disable-setuid-sandbox|--no-zygote/);
  });
});

describe('browser-entrypoint.sh DevTools peer gate', () => {
  // A container on 172.20.0.0/16, the network's gateway (the Docker host's side) at .1.
  const routeFile = join(mkdtempSync(join(tmpdir(), 'curia-route-')), 'route');
  writeFileSync(routeFile, [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t00000000\t010014AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'eth0\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
  ].join('\n') + '\n');

  const allowed = (peer: string): boolean =>
    spawnSync('bash', [join(repoRoot, 'docker/browser-entrypoint.sh'), '--devtools-peer-allowed', peer], {
      env: { ...process.env, ROUTE_FILE: routeFile },
    }).status === 0;

  it('lets in a peer on the container’s own network (Curia)', () => {
    expect(allowed('172.20.0.3')).toBe(true);
    expect(allowed('172.20.8.9')).toBe(true);
  });

  it('lets in loopback: the container’s own healthcheck', () => {
    expect(allowed('127.0.0.1')).toBe(true);
  });

  it('refuses the gateway, which is how the Docker host itself arrives', () => {
    expect(allowed('172.20.0.1')).toBe(false);
  });

  it('refuses a peer outside the subnet, e.g. a routed LAN client', () => {
    expect(allowed('192.168.1.20')).toBe(false);
    expect(allowed('172.21.0.3')).toBe(false);
  });

  it('refuses anything that is not an IPv4 address', () => {
    expect(allowed('')).toBe(false);
    expect(allowed('::1')).toBe(false);
    expect(allowed('172.20.0.3; true')).toBe(false);
  });
});
