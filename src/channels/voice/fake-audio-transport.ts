// fake-audio-transport.ts — in-memory AudioTransport for unit tests.
//
// Records published (assistant) frames and lets a test drive inbound (remote)
// audio via emitRemoteAudio(). No LiveKit / native code is loaded.

import type { AudioTransport, AudioTransportCloseReason } from './audio-transport.js';
import type { PcmFrame } from '../../speech/index.js';

export class FakeAudioTransport implements AudioTransport {
  readonly publishedFrames: PcmFrame[] = [];
  connected = false;
  disconnectCount = 0;
  clearQueuedAudioCount = 0;

  private readonly remoteCallbacks: Array<(frame: PcmFrame) => void> = [];
  private readonly closeCallbacks: Array<(reason: AudioTransportCloseReason) => void> = [];
  private readonly callerMutedCallbacks: Array<(muted: boolean) => void> = [];
  /** How many times the runtime waited on the caller's subscription. */
  subscriptionWaits = 0;
  private subscribedResolve: () => void = () => {};
  private subscribed: Promise<void> = Promise.resolve();

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.disconnectCount += 1;
  }

  onRemoteAudio(cb: (frame: PcmFrame) => void): void {
    this.remoteCallbacks.push(cb);
  }

  onClose(cb: (reason: AudioTransportCloseReason) => void): void {
    this.closeCallbacks.push(cb);
  }

  onCallerMuted(cb: (muted: boolean) => void): void {
    this.callerMutedCallbacks.push(cb);
  }

  /**
   * Hold the greeting until markCallerSubscribed(). Default is already
   * subscribed, so tests that do not care about the race are unchanged.
   */
  holdCallerSubscription(): void {
    this.subscribed = new Promise(resolve => {
      this.subscribedResolve = resolve;
    });
  }

  markCallerSubscribed(): void {
    this.subscribedResolve();
  }

  whenCallerSubscribed(): Promise<void> {
    this.subscriptionWaits += 1;
    return this.subscribed;
  }

  async publishAudio(frame: PcmFrame): Promise<void> {
    this.publishedFrames.push(frame);
  }

  clearQueuedAudio(): void {
    this.clearQueuedAudioCount += 1;
  }

  /** Test knob for playoutLatencyMs. */
  playoutLatencyMs: number | undefined = undefined;

  /** Test knob for queuedAudioMs(). */
  queuedMs = 0;

  queuedAudioMs(): number {
    return this.queuedMs;
  }

  /** Test helper: simulate an inbound audio frame arriving from the principal. */
  emitRemoteAudio(frame: PcmFrame): void {
    for (const cb of this.remoteCallbacks) cb(frame);
  }

  /** Test helper: simulate principal/room disconnect (must not be used from disconnect()). */
  emitClose(reason: AudioTransportCloseReason = 'principal_disconnected'): void {
    for (const cb of this.closeCallbacks) cb(reason);
  }

  /** Test helper: the caller's mic was muted or unmuted without leaving the room. */
  emitCallerMuted(muted: boolean): void {
    for (const cb of this.callerMutedCallbacks) cb(muted);
  }
}
