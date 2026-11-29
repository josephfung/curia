import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { LOCAL_BATCH_TIMEOUT_MS, LocalBatchSttProvider, SPEECH_LOAD_FAILED, SPEECH_NOT_READY } from '../../../src/speech/local-batch-stt.js';
import { SpeechHttpError } from '../../../src/speech/types.js';

const logger = createSilentLogger();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LocalBatchSttProvider', () => {
  it('posts the voice note and returns the transcript', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: 'hello' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new LocalBatchSttProvider('http://speech:8701', logger);
    const result = await provider.transcribeFile({ audio: new Uint8Array([1, 2, 3]), contentType: 'audio/mp4' });
    expect(result.text).toBe('hello');
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe('http://speech:8701/stt/batch');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('audio/mp4');
  });

  it('treats an empty transcript as success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: '' }), { status: 200 })));
    const provider = new LocalBatchSttProvider('http://speech:8701/', logger);
    await expect(provider.transcribeFile({ audio: new Uint8Array([1]) })).resolves.toEqual({ text: '' });
  });

  it('says voice is still being set up while the models download', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ ready: false }), { status: 503 }),
    )));
    const provider = new LocalBatchSttProvider('http://speech:8701', logger);
    const error = await provider.transcribeFile({ audio: new Uint8Array([1]) }).then(
      () => { throw new Error('expected a rejection'); },
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(SpeechHttpError);
    expect(error).toMatchObject({ status: 503, message: SPEECH_NOT_READY });
  });

  it('says the models failed to load, which is not still downloading', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ ready: false, failed: true, error: SPEECH_LOAD_FAILED }), { status: 503 }),
    )));
    const provider = new LocalBatchSttProvider('http://speech:8701', logger);
    const error = await provider.transcribeFile({ audio: new Uint8Array([1]) }).then(
      () => { throw new Error('expected a rejection'); },
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ status: 503, message: SPEECH_LOAD_FAILED });
  });

  it('waits long enough for a ten-minute note', () => {
    expect(LOCAL_BATCH_TIMEOUT_MS).toBeGreaterThanOrEqual(8 * 60 * 1000);
  });

  it('rejects empty audio before calling the service', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const provider = new LocalBatchSttProvider('http://speech:8701', logger);
    await expect(provider.transcribeFile({ audio: new Uint8Array() })).rejects.toThrow(/non-empty/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
