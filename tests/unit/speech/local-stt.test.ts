// A recorded local-STT sequence: onset, an interim, the streaming final, then
// Parakeet's replacement. Times are seconds of stream audio, as the service sends.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSilentLogger, type Logger } from '../../../src/logger.js';
import { LocalSttProvider } from '../../../src/speech/local-stt.js';
import type { SttSpeechStartedEvent, SttTranscriptEvent } from '../../../src/speech/types.js';

const logger = createSilentLogger();

const RECORDED = [
  { type: 'SpeechStarted', timestamp: 0.2 },
  { type: 'Results', text: 'call priya', is_final: false, speech_final: false, start: 0.3, end: 0.9 },
  { type: 'Results', text: 'call priya', is_final: true, speech_final: true, start: 0.3, end: 1.1 },
  { type: 'Results', text: 'call Priya Raghunathan', is_final: true, speech_final: true, replaces: true, start: 0.3, end: 1.1 },
] as const;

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
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
}

describe('LocalSttProvider streaming', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  it('maps a recorded two-pass sequence and does not invent a confidence', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const provider = new LocalSttProvider('http://speech:8701', logger);
    const pending = provider.startSession({ sampleRate: 16000 });
    const socket = MockWebSocket.instances[0]!;
    expect(String(socket.url)).toBe('ws://speech:8701/stt?sample_rate=16000');
    socket.open();
    const session = await pending;

    const transcripts: SttTranscriptEvent[] = [];
    const started: SttSpeechStartedEvent[] = [];
    session.onTranscript((event) => transcripts.push(event));
    session.onSpeechStarted?.((event) => started.push(event));

    // 1.6 seconds of audio have been sent, so a word ending at 1.1s was 500ms ago.
    session.sendAudio({ pcm: new Int16Array(16000), sampleRate: 16000, channels: 1 });
    session.sendAudio({ pcm: new Int16Array(9600), sampleRate: 16000, channels: 1 });
    for (const frame of RECORDED) socket.onmessage?.({ data: JSON.stringify(frame) });

    expect(started).toEqual([{ startedAgoMs: 1400 }]);
    expect(transcripts.map((event) => event.confidence)).toEqual([undefined, undefined, undefined]);
    expect(transcripts[1]).toMatchObject({
      text: 'call priya', isFinal: true, speechFinal: true, speechEndedAgoMs: 500,
    });
    expect(transcripts[2]).toMatchObject({
      text: 'call Priya Raghunathan', isFinal: true, speechFinal: true, replaces: true,
    });
    session.cancel();
  });

  it('keeps the socket alive when a transcript callback throws', async () => {
    const warn = vi.fn();
    const loud = {
      debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
      child: () => loud,
    } as unknown as Logger;
    vi.stubGlobal('WebSocket', MockWebSocket);
    const provider = new LocalSttProvider('http://speech:8701', loud);
    const pending = provider.startSession({ sampleRate: 16000 });
    const socket = MockWebSocket.instances[0]!;
    socket.open();
    const session = await pending;
    const heard: string[] = [];
    session.onTranscript(() => { throw new Error('boom'); });
    session.onTranscript((event) => heard.push(event.text));
    socket.onmessage?.({ data: JSON.stringify(RECORDED[2]) });
    expect(heard).toEqual(['call priya']);
    expect(warn).toHaveBeenCalled();
    session.cancel();
  });

  it('reports a failed connect once, not again from the close that follows', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const provider = new LocalSttProvider('http://speech:8701', logger);
    const onError = vi.fn();
    const pending = provider.startSession({ sampleRate: 16000, onError });
    const socket = MockWebSocket.instances[0]!;
    socket.onerror?.({});
    socket.onclose?.({ code: 1006, reason: '' });
    await expect(pending).rejects.toThrow(/connect failed/);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a drop after open from the close, not from the error that precedes it', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const provider = new LocalSttProvider('http://speech:8701', logger);
    const onError = vi.fn();
    const pending = provider.startSession({ sampleRate: 16000, onError });
    const socket = MockWebSocket.instances[0]!;
    socket.open();
    await pending;
    socket.onerror?.({});
    socket.onclose?.({ code: 1006, reason: '' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(String(onError.mock.calls[0]?.[0])).toMatch(/closed unexpectedly \(1006\)/);
  });
});
