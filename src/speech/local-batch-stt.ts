// local-batch-stt.ts — voice notes transcribed by the resident Parakeet model.
//
// The speech service decodes the upload itself (ffmpeg, stdin only). This
// client sends the original bytes and reads back text. A 503 means the models
// are still downloading, or failed to load; the error text is recorded with
// the voice note for the operator.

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

/** What the service says when a model failed to load, rather than still downloading. */
export const SPEECH_LOAD_FAILED = 'the speech models failed to load';

/**
 * A 10-minute note is about 45 s of Parakeet on the measured host, and several
 * times that on a 2 vCPU host with another note already in the semaphore.
 * The shared 60 s bound aborts the note while the service keeps decoding it.
 */
export const LOCAL_BATCH_TIMEOUT_MS = 8 * 60 * 1000;

export class LocalBatchSttProvider implements BatchSpeechToTextProvider {
  readonly id = 'local';

  constructor(
    protected readonly baseUrl: string,
    protected readonly logger: Logger,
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
      signal: resolveBatchSignal(opts.signal, LOCAL_BATCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const failed = response.status === 503 && await responseFailed(response);
      if (!failed) {
        try {
          await response.body?.cancel();
        } catch {
          // Best-effort drain so undici does not pin the socket on error paths.
        }
      }
      if (response.status === 503) {
        throw new SpeechHttpError(503, failed ? SPEECH_LOAD_FAILED : SPEECH_NOT_READY);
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

async function responseFailed(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.json();
    if (body === null || typeof body !== 'object') return false;
    const record = body as { failed?: unknown; error?: unknown };
    return record.failed === true || record.error === SPEECH_LOAD_FAILED;
  } catch {
    return false;
  }
}
