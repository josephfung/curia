// local-tts.ts — Pocket (or Kokoro) through the local speech service (#2470).
//
// One request per sentence, matching the chunker. The speech service
// normalises the text. Cancel, or the caller stopping early, aborts the fetch
// so Pocket stops generating. The voice is read at the start of each request.

import type { Logger } from '../logger.js';
import { DEFAULT_TTS_VOICE, isVoiceName } from './voices.js';
import {
  AUDIO_FILE_CONTENT_TYPE,
  TtsHttpError,
  resolveBatchSignal,
  type AudioFileFormat,
  type BatchTextToSpeechProvider,
  type PcmFrame,
  type SynthesizeToFileOptions,
  type SynthesizeToFileResult,
  type TextToSpeechProvider,
  type TtsSynthesizeOptions,
} from './types.js';

const DEFAULT_SAMPLE_RATE = 24000;

export interface LocalTtsOptions {
  /** Read on every request. Alba when this returns nothing. */
  resolveVoice?: () => Promise<string | undefined>;
  /** Off unless set. A pause is not inserted after sentence punctuation. */
  sentencePause?: boolean;
  /** Off unless set. Pocket's sampling temperature. */
  temperature?: number;
}

function pcmFrame(bytes: Uint8Array, sampleRate: number): PcmFrame {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return { pcm: new Int16Array(copy.buffer), sampleRate, channels: 1 };
}

function wavBytes(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return out;
}

export class LocalTtsProvider implements TextToSpeechProvider, BatchTextToSpeechProvider {
  readonly id = 'local';
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly baseUrl: string,
    private readonly logger: Logger,
    private readonly options: LocalTtsOptions = {},
  ) {}

  cancel(streamId: string): void {
    this.controllers.get(streamId)?.abort();
  }

  async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
    const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const controller = new AbortController();
    this.controllers.set(opts.streamId, controller);
    const onAbort = (): void => controller.abort();
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await this.request(opts.text, opts.voiceId, sampleRate, controller.signal);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('local TTS response did not include audio');
      let carry: Uint8Array | undefined;
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const bytes = carry ? concat(carry, value) : value;
          const aligned = bytes.byteLength - (bytes.byteLength % 2);
          carry = aligned < bytes.byteLength ? bytes.slice(aligned) : undefined;
          if (aligned === 0) continue;
          yield pcmFrame(bytes.slice(0, aligned), sampleRate);
        }
      } finally {
        reader.releaseLock();
      }
    } catch (err) {
      if (controller.signal.aborted) {
        this.logger.debug({ streamId: opts.streamId }, 'local TTS synthesis cancelled');
        return;
      }
      throw err;
    } finally {
      // A caller that stops reading (mute, hangup, a failed publish) must
      // abort too. Abort after a finished sentence is a no-op.
      controller.abort();
      this.controllers.delete(opts.streamId);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  async synthesizeToFile(opts: SynthesizeToFileOptions): Promise<SynthesizeToFileResult> {
    if (opts.format !== 'wav') {
      throw new Error('local text-to-speech writes wav');
    }
    const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const response = await this.request(opts.text, opts.voiceId, sampleRate, resolveBatchSignal(opts.signal));
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error('local TTS returned empty audio');
    return {
      bytes: wavBytes(bytes, sampleRate),
      format: 'wav' satisfies AudioFileFormat,
      contentType: AUDIO_FILE_CONTENT_TYPE.wav,
      sampleRate,
    };
  }

  private async request(text: string, voiceId: string | undefined, sampleRate: number, signal: AbortSignal): Promise<Response> {
    const voice = await this.voice(voiceId);
    const url = new URL('tts', this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`);
    const body: Record<string, unknown> = { text, voice, sample_rate: sampleRate };
    // Both knobs stay off unless an operator set them.
    if (this.options.sentencePause === true) body.sentence_pause = true;
    if (this.options.temperature !== undefined) body.temperature = this.options.temperature;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Best-effort drain so undici does not pin the socket on error paths.
      }
      throw new TtsHttpError(response.status, response.status === 503
        ? 'voice is still being set up'
        : 'local TTS request failed');
    }
    return response;
  }

  private async voice(requested: string | undefined): Promise<string> {
    const resolved = requested ?? await this.options.resolveVoice?.() ?? DEFAULT_TTS_VOICE;
    if (!isVoiceName(resolved)) throw new Error('unknown voice');
    return resolved;
  }
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}
