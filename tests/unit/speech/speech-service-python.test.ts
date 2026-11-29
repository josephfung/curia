// The speech service's own tests (playlist rejection, voice names, checksums)
// are Python. This runs them so `pnpm test` covers the decode path a voice
// note takes before it ever reaches a model.

import { execFileSync } from 'node:child_process';
import { describe, it } from 'vitest';
import { join } from 'node:path';

const SERVICE = join(import.meta.dirname, '../../../docker/speech');

describe('speech service python tests', () => {
  it('rejects a playlist, a path voice, and a bad checksum', () => {
    execFileSync('python3', ['-m', 'unittest', 'discover', '-s', SERVICE, '-p', 'test_*.py'], {
      stdio: 'pipe',
      // Keep __pycache__ out of docker/speech/ (bytecode was committed once, dcf904e06).
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  });
});
