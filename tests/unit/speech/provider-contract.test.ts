// Shared provider contract (#2470). Each provider that implements the speech
// interfaces runs the same assertions: a transcript event keeps its shape, a
// synthesis yields mono PCM, cancel stops further frames, and a batch
// transcription may legitimately be empty. Local providers join this list
// when they land; Deepgram and Cartesia are driven through mocked transports
// so the suite never calls the network.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger } from '../../../src/logger.js';
import { CartesiaTtsProvider } from '../../../src/speech/cartesia-tts.js';
import { DeepgramSttProvider } from '../../../src/speech/deepgram-stt.js';
import { LocalSttProvider } from '../../../src/speech/local-stt.js';
import { LocalTtsProvider } from '../../../src/speech/local-tts.js';
import { FakeSttProvider } from '../../../src/speech/fake-stt.js';
import { FakeTtsProvider } from '../../../src/speech/fake-tts.js';
import type {
  BatchSpeechToTextProvider,
  BatchTextToSpeechProvider,
  PcmFrame,
  SttSession,
  TextToSpeechProvider,
} from '../../../src/speech/types.js';
import { AUDIO_FILE_CONTENT_TYPE } from '../../../src/speech/types.js';

const logger = createSilentLogger();

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  binaryType?: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: unknown[] = [];

  constructor(readonly url: string, readonly protocols?: string[]) {
    MockWebSocket.instances.push(this);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }
}

function pcmBytes(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

async function collectFrames(tts: TextToSpeechProvider, text = 'Hello.'): Promise<PcmFrame[]> {
  const frames: PcmFrame[] = [];
  for await (const frame of tts.synthesize({ text, streamId: 'contract', sampleRate: 24000 })) {
    frames.push(frame);
  }
  return frames;
}

function assertPcm(frames: PcmFrame[]): void {
  expect(frames.length).toBeGreaterThan(0);
  for (const frame of frames) {
    expect(frame.channels).toBe(1);
    expect(frame.sampleRate).toBeGreaterThan(0);
    expect(frame.pcm).toBeInstanceOf(Int16Array);
    expect(frame.pcm.length).toBeGreaterThan(0);
  }
}

async function assertStreamingStt(start: () => Promise<SttSession>, emit: () => void): Promise<void> {
  const session = await start();
  const seen: Array<{ text: string; isFinal: boolean; speechFinal?: boolean }> = [];
  session.onTranscript((event) => {
    seen.push({ text: event.text, isFinal: event.isFinal, speechFinal: event.speechFinal });
  });
  session.sendAudio({ pcm: new Int16Array(160), sampleRate: 16000, channels: 1 });
  emit();
  expect(seen).toEqual([{ text: 'hello there', isFinal: true, speechFinal: true }]);
  session.cancel();
  await session.end();
}

async function assertBatchStt(provider: BatchSpeechToTextProvider, empty: boolean): Promise<void> {
  const result = await provider.transcribeFile({ audio: new Uint8Array([1, 2, 3, 4]), contentType: 'audio/wav' });
  expect(typeof result.text).toBe('string');
  if (empty) expect(result.text).toBe('');
}

async function assertBatchTts(provider: BatchTextToSpeechProvider): Promise<void> {
  const file = await provider.synthesizeToFile({ text: 'Hello.', format: 'wav' });
  expect(file.bytes.length).toBeGreaterThan(0);
  expect(file.contentType).toBe(AUDIO_FILE_CONTENT_TYPE.wav);
  expect(file.format).toBe('wav');
}

describe('speech provider contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  it('fake STT and TTS', async () => {
    const stt = new FakeSttProvider({ fileTranscript: { text: '' } });
    await assertStreamingStt(
      () => stt.startSession({ sampleRate: 16000 }),
      () => stt.emit({ text: 'hello there', isFinal: true, speechFinal: true }),
    );
    await assertBatchStt(stt, true);

    const tts = new FakeTtsProvider({ frameCount: 2, frameSamples: 8 });
    assertPcm(await collectFrames(tts));
    await assertBatchTts(tts);

    const cancelled = new FakeTtsProvider({ frameCount: 5, frameSamples: 8 });
    const frames: PcmFrame[] = [];
    for await (const frame of cancelled.synthesize({ text: 'Hello.', streamId: 'stop' })) {
      frames.push(frame);
      cancelled.cancel('stop');
    }
    expect(frames.length).toBeLessThan(5);
  });

  it('Deepgram', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: { channels: [{ alternatives: [{ transcript: 'from file', confidence: 0.5 }] }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new DeepgramSttProvider('dg-key', logger);
    await assertStreamingStt(async () => {
      const pending = provider.startSession({ sampleRate: 16000 });
      const socket = MockWebSocket.instances[0]!;
      socket.open();
      const session = await pending;
      return session;
    }, () => {
      MockWebSocket.instances[0]!.message(JSON.stringify({
        type: 'Results',
        channel: { alternatives: [{ transcript: 'hello there', confidence: 0.9 }] },
        is_final: true,
        speech_final: true,
      }));
    });

    const batch = await provider.transcribeFile({ audio: new Uint8Array([1, 2]), contentType: 'audio/wav' });
    expect(batch.text).toBe('from file');
  });

  it('local STT', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: '' }), { status: 200 })));
    const provider = new LocalSttProvider('http://speech:8701', logger);
    await assertStreamingStt(async () => {
      const pending = provider.startSession({ sampleRate: 16000 });
      const socket = MockWebSocket.instances[0]!;
      socket.open();
      return pending;
    }, () => {
      MockWebSocket.instances[0]!.message(JSON.stringify({
        type: 'Results',
        text: 'hello there',
        is_final: true,
        speech_final: true,
        start: 0.1,
        end: 0.8,
      }));
    });
    await assertBatchStt(provider, true);
  });

  it('local TTS', async () => {
    const samples = pcmBytes([1, -2, 300, -400]);
    const body = (): ArrayBuffer => samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength) as ArrayBuffer;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(body(), { status: 200 }))));
    const provider = new LocalTtsProvider('http://speech:8701', logger);
    assertPcm(await collectFrames(provider));
    await assertBatchTts(provider);
  });

  it('Cartesia', async () => {
    const samples = pcmBytes([1, -2, 300, -400]);
    const body = (): ArrayBuffer => samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength) as ArrayBuffer;
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(body(), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new CartesiaTtsProvider('ca-key', logger, 'voice-1');
    assertPcm(await collectFrames(provider));
    const file = await provider.synthesizeToFile({ text: 'Hello.', format: 'mp3', voiceId: 'voice-1' });
    expect(file.contentType).toBe(AUDIO_FILE_CONTENT_TYPE.mp3);
    expect(file.bytes.length).toBeGreaterThan(0);
  });
});
