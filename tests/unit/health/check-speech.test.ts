import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { checkSpeech } from '../../../src/health/health-checks.js';

const logger = createSilentLogger();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('checkSpeech', () => {
  it('skips when speech is not selected', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(checkSpeech(undefined, logger)).resolves.toEqual({ result: 'skipped' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails the check, without throwing, for a malformed service URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const probe = await checkSpeech('speech:8701', logger);
    expect(probe.result).toBe('fail');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(checkSpeech('http://', logger)).resolves.toMatchObject({ result: 'fail' });
  });

  it('is ok when the service reports ready', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ready: true, phase: 'ready', rss_mb: 2400,
    }), { status: 200 })));
    const probe = await checkSpeech('http://speech:8701', logger);
    expect(probe.result).toBe('ok');
    expect(probe.detail).toMatchObject({ ready: true, phase: 'ready' });
  });

  it('fails with the download progress while models are still coming down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ready: false, phase: 'downloading', file: 'parakeet', progress: 0.4,
    }), { status: 200 })));
    const probe = await checkSpeech('http://speech:8701/', logger);
    expect(probe.result).toBe('fail');
    expect(probe.detail).toEqual({ ready: false, phase: 'downloading', file: 'parakeet', progress: 0.4 });
  });

  it('fails when the service cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));
    const probe = await checkSpeech('http://speech:8701', logger);
    expect(probe.result).toBe('fail');
    expect(probe.detail?.message).toBe('speech service unreachable');
  });

  it('does not fail a cloud install when the container is not running', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));
    await expect(checkSpeech('http://speech:8701', logger, 'optional')).resolves.toEqual({ result: 'skipped' });
  });

  it('reports a running container without failing the install while models download', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ready: false, phase: 'downloading', progress: 0.2,
    }), { status: 200 })));
    const probe = await checkSpeech('http://speech:8701', logger, 'optional');
    expect(probe.result).toBe('ok');
    expect(probe.detail).toMatchObject({ ready: false, phase: 'downloading', progress: 0.2 });
  });
});
