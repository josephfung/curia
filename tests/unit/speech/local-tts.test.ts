import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { LocalTtsProvider } from '../../../src/speech/local-tts.js';

const logger = createSilentLogger();

function pcmResponse(): Response {
  const bytes = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
  return new Response(bytes, { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LocalTtsProvider', () => {
  it('normalises the sentence and uses the voice read for that request', async () => {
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
    expect(bodies[0]).toMatchObject({ text: 'Call at three thirty pee em.', voice: 'alba', sample_rate: 24000 });
    expect(bodies[1]).toMatchObject({ voice: 'eve' });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).not.toHaveProperty('sentence_pause');
  });

  it('cancel stops the stream', async () => {
    const chunk = new Uint8Array([1, 0, 2, 0]);
    let reads = 0;
    const body = {
      getReader: () => ({
        read: async () => {
          reads += 1;
          if (reads > 1) return { done: true, value: undefined };
          return { done: false, value: chunk };
        },
        releaseLock: () => {},
      }),
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body }));
    const provider = new LocalTtsProvider('http://speech:8701', logger);
    const frames = [];
    for await (const frame of provider.synthesize({ text: 'Hello.', streamId: 'stop' })) {
      frames.push(frame);
      provider.cancel('stop');
    }
    expect(frames).toHaveLength(1);
  });
});
