// local-batch-stt.ts — voice notes transcribed by the resident Parakeet model.
//
// The speech service decodes the upload itself (ffmpeg, stdin only). This
// client sends the original bytes and reads back text. A 503 means the models
// are still downloading; the error text is the sentence a caller hears.

import type { Logger } from '../logger.js';
import {
  resolveBatchSignal,
  SpeechHttpError,
  type BatchSpeechToTextProvider,
  type TranscribeFileOptions,
  type TranscribeFileResult,
} from './types.js';

/** What the service says, and what we throw, while its models are downloading. */
export const SPEECH_NOT_READY = 'voice is still being set up';

export class LocalBatchSttProvider implements BatchSpeechToTextProvider {
  readonly id = 'local';

  constructor(
    private readonly baseUrl: string,
    private readonly logger: Logger,
  ) {}

  async transcribeFile(opts: TranscribeFileOptions): Promise<TranscribeFileResult> {
    if (opts.audio.byteLength === 0) {
      throw new Error('Local STT transcribeFile requires non-empty audio');
    }
    const url = new URL('stt/batch', this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': opts.contentType ?? 'application/octet-stream' },
      body: new Uint8Array(opts.audio),
      signal: resolveBatchSignal(opts.signal),
    });

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Best-effort drain so undici does not pin the socket on error paths.
      }
      if (response.status === 503) {
        throw new SpeechHttpError(503, SPEECH_NOT_READY);
      }
      throw new SpeechHttpError(response.status, 'Local STT transcription failed');
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (err) {
      this.logger.warn({ err }, 'local STT response was not JSON');
      throw new Error('local STT response was not JSON');
    }
    const text = parsed !== null && typeof parsed === 'object' && 'text' in parsed
      ? (parsed as { text: unknown }).text
      : undefined;
    if (typeof text !== 'string') {
      throw new Error('local STT response had no text');
    }
    return { text };
  }
}
