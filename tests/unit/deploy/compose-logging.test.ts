// Every shipped service rotates its container log, and pgAudit keeps written values
// out of the postgres one (#2692).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';

const root = resolve(import.meta.dirname, '../../..');

interface ComposeFile {
  services: Record<string, { image?: string; command?: string; logging?: unknown }>;
}

const load = (file: string): ComposeFile['services'] =>
  (yaml.load(readFileSync(resolve(root, file), 'utf8')) as ComposeFile).services;

const base = load('docker-compose.yml');
const tls = load('docker-compose.tls.yml');

describe('compose container logs', () => {
  // The overlay only adjusts services the base file defines (livekit); those inherit its limit.
  const services = [
    ...Object.entries(base),
    ...Object.entries(tls).filter(([name, service]) => !(name in base) || service.logging),
  ];

  it.each(services)('%s rotates its log', (_name, service) => {
    expect(service.logging).toEqual({
      driver: 'json-file',
      options: { 'max-size': '10m', 'max-file': '5' },
    });
  });

  it('keeps pgAudit from logging parameter values', () => {
    expect(base['postgres']!.command).toContain('-c pgaudit.log_parameter=off');
  });
});
