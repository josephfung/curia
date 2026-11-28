// local-stt.ts — streaming speech-to-text against the local speech service.
//
// The service owns endpointing (Silero) and the second pass (Parakeet). This
// client maps those frames onto the same events Deepgram produces, plus
// `replaces` for the second pass, and turns the service's stream-audio
// timestamps into "how long ago" the way VoiceRuntime already reads them.
// No confidence is set: neither engine reports one.

import type { Logger } from '../logger.js';
import { LocalBatchSttProvider } from './local-batch-stt.js';
import type {
  PcmFrame,
  SpeechToTextProvider,
  SttSession,
  SttSessionOptions,
  SttSpeechStartedEvent,
  SttTranscriptEvent,
} from './types.js';

const CONNECT_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 10_000;

interface ServiceResults {
  type: 'Results';
  text: string;
  is_final: boolean;
  speech_final: boolean;
  start: number | null;
  end: number | null;
  replaces?: boolean;
}

type ServiceMessage =
  | { type: 'SpeechStarted'; timestamp: number }
  | ServiceResults
  | { type: 'Error'; message: string }
  | { type: 'Closed' };

class LocalSttSession implements SttSession {
  private readonly transcriptCbs: Array<(event: SttTranscriptEvent) => void> = [];
  private readonly speechStartedCbs: Array<(event: SttSpeechStartedEvent) => void> = [];
  private audioSentSeconds = 0;
  private closed = false;
  private ended = false;
  /** A connect failure rejects startSession; the close that follows must not report again. */
  private connectionErrorReported = false;
  private readonly closeWaiters: Array<() => void> = [];

  constructor(
    private readonly socket: WebSocket,
    private readonly logger: Logger,
    private readonly onError?: (err: Error) => void,
  ) {
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onclose = (event) => this.handleClose(event.code, event.reason);
  }

  /** startSession is about to reject. The close event must not call onError as well. */
  markConnectFailed(): void {
    this.connectionErrorReported = true;
  }

  sendAudio(frame: PcmFrame): void {
    if (this.ended || this.socket.readyState !== WebSocket.OPEN) return;
    const bytes = new Uint8Array(frame.pcm.buffer, frame.pcm.byteOffset, frame.pcm.byteLength);
    this.socket.send(bytes.slice());
    this.audioSentSeconds += frame.pcm.length / frame.sampleRate;
  }

  async end(): Promise<void> {
    if (this.closed) return;
    this.ended = true;
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'CloseStream' }));
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.onError?.(new Error(`local STT did not close within ${CLOSE_TIMEOUT_MS} ms`));
        resolve();
      }, CLOSE_TIMEOUT_MS);
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close();
    }
  }

  onTranscript(cb: (event: SttTranscriptEvent) => void): void {
    this.transcriptCbs.push(cb);
  }

  onSpeechStarted(cb: (event: SttSpeechStartedEvent) => void): void {
    this.speechStartedCbs.push(cb);
  }

  cancel(): void {
    this.ended = true;
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close();
    }
  }

  private agoMs(streamSeconds: number): number {
    return Math.max(0, Math.round((this.audioSentSeconds - streamSeconds) * 1000));
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string') return;
    let message: ServiceMessage;
    try {
      message = JSON.parse(data) as ServiceMessage;
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error('local STT sent a non-JSON frame'));
      return;
    }
    if (message.type === 'SpeechStarted') {
      const event = { startedAgoMs: this.agoMs(message.timestamp) };
      for (const cb of this.speechStartedCbs) {
        try {
          cb(event);
        } catch (err) {
          this.logger.warn({ err }, 'local STT speech-started callback failed');
        }
      }
      return;
    }
    if (message.type === 'Results') {
      const event: SttTranscriptEvent = {
        text: message.text,
        isFinal: message.is_final,
        ...(message.speech_final ? { speechFinal: true } : {}),
        ...(message.replaces ? { replaces: true } : {}),
        ...(message.start !== null && message.end !== null && message.text
          ? { speechStartedAgoMs: this.agoMs(message.start), speechEndedAgoMs: this.agoMs(message.end) }
          : {}),
      };
      for (const cb of this.transcriptCbs) {
        try {
          cb(event);
        } catch (err) {
          this.logger.warn({ err }, 'local STT transcript callback failed');
        }
      }
      return;
    }
    if (message.type === 'Error') {
      this.onError?.(new Error(message.message));
      return;
    }
    if (message.type === 'Closed') {
      this.finish();
    }
  }

  private handleClose(code: number, reason: string): void {
    const unexpected = !this.ended && !this.closed && !this.connectionErrorReported;
    this.finish();
    if (unexpected) {
      this.connectionErrorReported = true;
      this.onError?.(new Error(`local STT socket closed unexpectedly (${code}${reason ? `: ${reason}` : ''})`));
    }
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.closeWaiters.splice(0)) waiter();
  }
}

export class LocalSttProvider extends LocalBatchSttProvider implements SpeechToTextProvider {
  constructor(baseUrl: string, logger: Logger) {
    super(baseUrl, logger);
  }

  async startSession(opts: SttSessionOptions): Promise<SttSession> {
    const httpBase = this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`;
    const url = new URL('stt', httpBase);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('sample_rate', String(opts.sampleRate));

    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    const session = new LocalSttSession(socket, this.logger, opts.onError);
    await new Promise<void>((resolve, reject) => {
      // onerror stays attached after open. A drop mid-call fires error and then
      // close; only the close should tell VoiceRuntime, or the call never ends.
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        session.markConnectFailed();
        socket.close();
        reject(new Error('local STT connect timed out'));
      }, CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.markConnectFailed();
        reject(new Error('local STT connect failed'));
      };
    });
    return session;
  }
}
