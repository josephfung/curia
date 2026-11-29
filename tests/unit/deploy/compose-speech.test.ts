// The speech service is on an internal network and publishes nothing (#2470).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';

const root = resolve(import.meta.dirname, '../../..');

interface ComposeService {
  profiles?: string[];
  ports?: unknown;
  user?: string;
  read_only?: boolean;
  volumes?: string[];
  networks?: string[];
  cap_drop?: string[];
}
interface ComposeFile {
  services: Record<string, ComposeService>;
  networks?: Record<string, { internal?: boolean }>;
}

const compose = yaml.load(readFileSync(resolve(root, 'docker-compose.yml'), 'utf8')) as ComposeFile;

describe('compose speech service', () => {
  const speech = compose.services['speech']!;
  const downloader = compose.services['speech-models']!;

  it('is opt-in and publishes no port', () => {
    expect(speech.profiles).toEqual(['speech']);
    expect(speech.ports).toBeUndefined();
    expect(downloader.profiles).toEqual(['speech']);
    expect(downloader.ports).toBeUndefined();
  });

  it('reads models from a read-only volume and has no egress', () => {
    expect(speech.read_only).toBe(true);
    expect(speech.user).toBe('10001:10001');
    expect(speech.volumes).toContain('speech_models:/models:ro');
    expect(speech.networks).toEqual(['speech']);
    expect(compose.networks?.['speech']?.internal).toBe(true);
    expect(speech.cap_drop).toEqual(['ALL']);
  });

  it('lets the downloader reach the network, and curia reach the service', () => {
    expect(downloader.networks).toEqual(['default']);
    expect(compose.services['curia']!.networks).toContain('speech');
  });
});
