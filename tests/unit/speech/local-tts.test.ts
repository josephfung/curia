import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { LocalTtsProvider } from '../../../src/speech/local-tts.js';
import type { PcmFrame } from '../../../src/speech/types.js';

const logger = createSilentLogger();

function pcmResponse(): Response {
  const bytes = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
  return new Response(bytes, { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LocalTtsProvider', () => {
  it('sends the sentence for the service to normalise and uses the voice read for that request', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(pcmResponse());
    }));
    let voice = 'alba';
    const provider = new LocalTtsProvider('http://speech:8701', logger, {
      resolveVoice: async () => voice,
    });
    const frames = [];
    for await (const frame of provider.synthesize({ text: 'Call at 3:30 PM.', streamId: 'a' })) frames.push(frame);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]?.channels).toBe(1);
    voice = 'eve';
    const second = [];
    for await (const frame of provider.synthesize({ text: 'Call at 3:30 PM.', streamId: 'b' })) second.push(frame);
    expect(second.length).toBeGreaterThan(0);
    expect(bodies[0]).toMatchObject({ text: 'Call at 3:30 PM.', voice: 'alba', sample_rate: 24000 });
    expect(bodies[1]).toMatchObject({ voice: 'eve' });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).not.toHaveProperty('sentence_pause');
  });

  function openBody(signal: AbortSignal | undefined): { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; releaseLock: () => void } } {
    return {
      getReader: () => ({
        read: () => new Promise((resolve) => {
          const finish = (): void => resolve({ done: true, value: undefined });
          if (!signal || signal.aborted) { finish(); return; }
          signal.addEventListener('abort', finish, { once: true });
        }),
        releaseLock: () => {},
      }),
    };
  }

  it('cancel aborts the fetch and ends the stream', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: unknown, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return Promise.resolve({ ok: true, body: openBody(signal) });
    }));
    const provider = new LocalTtsProvider('http://speech:8701', logger);
    const frames: PcmFrame[] = [];
    const consuming = (async () => {
      for await (const frame of provider.synthesize({ text: 'Hello.', streamId: 'stop' })) frames.push(frame);
    })();
    await vi.waitFor(() => expect(signal).toBeDefined());
    provider.cancel('stop');
    await consuming;
    expect(signal?.aborted).toBe(true);
    expect(frames).toHaveLength(0);
  });

  it('a caller abort stops the stream the same way', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: unknown, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return Promise.resolve({ ok: true, body: openBody(signal) });
    }));
    const provider = new LocalTtsProvider('http://speech:8701', logger);
    const caller = new AbortController();
    const frames: PcmFrame[] = [];
    const consuming = (async () => {
      for await (const frame of provider.synthesize({ text: 'Hello.', streamId: 'caller', signal: caller.signal })) {
        frames.push(frame);
      }
    })();
    await vi.waitFor(() => expect(signal).toBeDefined());
    caller.abort();
    await consuming;
    expect(signal?.aborted).toBe(true);
    expect(frames).toHaveLength(0);
  });

  it('stops the fetch when the caller stops reading', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: unknown, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return Promise.resolve(pcmResponse());
    }));
    const provider = new LocalTtsProvider('http://speech:8701', logger);
    for await (const frame of provider.synthesize({ text: 'Hello.', streamId: 'break' })) {
      expect(frame.channels).toBe(1);
      break;
    }
    expect(signal?.aborted).toBe(true);
  });
});
