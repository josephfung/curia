// signal-call-bridge.ts — the central state machine bridging Signal RingRTC
// voice calls (via SignalRpcClient's callEvent stream) to VoiceRuntime sessions
// (#1672).
//
// Policy: unknown-caller admission follows `channels.signal.unknown_sender` in
// channel-trust.yaml (currently `allow` — known contacts and unresolved
// strangers are answered; a stranger is unknown-tier / liveTurn=false). Rejects
// blocked contacts, uuid-only callers (no E.164), and — if the YAML is flipped
// to `ignore` — unresolved numbers and resolved `tier: 'unknown'` contacts
// (except automated), matching the dispatcher gate. Exactly one call is ever
// active at a time; a second incoming call while one is active (or mid-accept)
// is rejected as busy.
//
// Two pieces of local state track this:
//   - `pending`: callId -> resolved caller, from RINGING_INCOMING (accepted) to
//     CONNECTED (promoted to `active`) or ENDED-before-connecting (discarded).
//   - `active`: the single in-progress call, from CONNECTED through ENDED /
//     duration cap / rpc disconnect / stop().
//
// callEvent arrives on an EventEmitter (SignalRpcClient) — an unhandled throw
// there would crash the process, so every handler is wrapped to catch and
// error-log rather than propagate.

import { randomUUID } from 'node:crypto';
import type { EventBus } from '../../../bus/bus.js';
import { createVoiceSessionStarted } from '../../../bus/events.js';
import type { ContactResolver } from '../../../contacts/contact-resolver.js';
import type { ChannelPolicyConfig } from '../../../contacts/types.js';
import type { Logger } from '../../../logger.js';
import type { SignalCallEvent } from '../../signal/call-types.js';
import type { SignalRpcClient } from '../../signal/signal-rpc-client.js';
import type { AudioTransport } from '../audio-transport.js';
import { persistableCallerContactId } from '../caller-contact-id.js';
import type { VoiceCallerContext } from '../caller-context.js';
import { resolveSignalVoiceCaller } from '../caller-context.js';
import type { ResolveSignalVoiceCallerResult } from '../caller-context.js';
import type { VoiceSessionStore } from '../session-store.js';
import type { VoiceRuntime } from '../voice-runtime.js';
import type { AgendaStore } from '../../../meetings/agenda-store.js';
import {
  prepareCallAgendas,
  releaseUnstartedPreload,
  withAgendaMetadata,
  type PreparedSessionAgendas,
} from '../../../meetings/session-agendas.js';
import { SignalAudioTransport } from './signal-audio-transport.js';
import type { SignalAudioTransportOpts } from './signal-audio-transport.js';

/** Per-call duration cap for anyone but the principal (seconds, #2922). */
const DEFAULT_MAX_CALL_SECONDS = 1800;

/**
 * The principal's cap (seconds, #2922). Long, not unlimited: the bridge takes
 * one call at a time, so a line left open (a pocket dial, a hang-up signal-cli
 * never reports) would refuse every later call. 0 turns it off.
 */
const DEFAULT_PRINCIPAL_MAX_CALL_SECONDS = 7200;

/** How long before the cap the caller hears that the call is about to end. */
const CAP_WARNING_SECONDS = 120;
/** Longest a new call waits for the previous call's teardown before it starts anyway. */
const END_WAIT_MS = 10_000;

/** The warning, spoken before the cap hangs up (#2922). */
export function capWarningText(secondsLeft: number): string {
  const minutes = Math.max(1, Math.round(secondsLeft / 60));
  return minutes === 1
    ? "Heads-up: I'll need to end this call in about a minute."
    : `Heads-up: I'll need to end this call in about ${minutes} minutes.`;
}

/** Clear a call's cap and warning timers. */
function clearCallTimers(call: { timers: NodeJS.Timeout[] }): void {
  for (const timer of call.timers) clearTimeout(timer);
  call.timers = [];
}

/**
 * Backstop lifetime for an accepted-but-not-yet-CONNECTED call. Normally the
 * terminal event (CONNECTED or ENDED) clears the pending entry well within
 * signal-cli's own ~60s ring timeout. If that event is never delivered while
 * the socket stays up (a lost notification, an upstream bug), the entry would
 * otherwise linger forever and the busy check would reject every future call
 * until a process restart. This timer is the last unbounded-wait backstop —
 * on expiry it drops the entry, logs, and hangs the call up. Set beyond the
 * ring timeout so it only fires when signal-cli genuinely failed to report.
 */
const PENDING_CALL_TIMEOUT_MS = 90_000;

export interface SignalCallBridgeConfig {
  bus: EventBus;
  logger: Logger;
  rpcClient: SignalRpcClient;
  contactResolver: ContactResolver;
  voiceRuntime: VoiceRuntime;
  sessionStore: VoiceSessionStore;
  /**
   * When set, a principal call loads parked agendas before the session row
   * is created (#2322). Absent on builds that have not wired meetings yet.
   */
  agendaStore?: AgendaStore;
  pulseServer: string;
  /** Same channelPolicies map the dispatcher uses (`loadAuthConfig`). Required
   *  so a forgotten construction site cannot silently default to allow. */
  channelPolicies: Record<string, ChannelPolicyConfig>;
  /** Cap per call for anyone but the principal; default 1800. */
  maxCallSeconds?: number;
  /** Cap per call for the principal (liveTurn); default 7200, 0 for none. */
  principalMaxCallSeconds?: number;
  /** Injected for tests; defaults to (opts) => new SignalAudioTransport(opts). */
  createTransport?: (opts: SignalAudioTransportOpts) => AudioTransport & { notifyRemoteHangup(): void };
}

interface ActiveCall {
  callId: bigint;
  sessionId: string;
  transport: AudioTransport & { notifyRemoteHangup(): void };
  /** The duration cap and its spoken warning (#2922); cleared together. */
  timers: NodeJS.Timeout[];
  caller: VoiceCallerContext;
}

export class SignalCallBridge {
  private readonly log: Logger;
  private readonly maxCallSeconds: number;
  private readonly principalMaxCallSeconds: number;
  private readonly buildTransport: (opts: SignalAudioTransportOpts) => AudioTransport & { notifyRemoteHangup(): void };

  /** The single in-progress call (post-CONNECTED), or null between calls. */
  private active: ActiveCall | null = null;
  /** Accepted-but-not-yet-CONNECTED calls, keyed by callId. Mutate ONLY via
   * setPending()/clearPending() so the parallel expiry timers stay in sync. */
  private readonly pending = new Map<bigint, VoiceCallerContext>();
  /** Per-pending expiry timers (PENDING_CALL_TIMEOUT_MS backstop), keyed by
   * callId. Kept parallel to `pending`; both helpers below maintain the pair. */
  private readonly pendingTimers = new Map<bigint, NodeJS.Timeout>();
  /**
   * callIds whose RINGING_INCOMING handler is between the busy check and
   * `pending.set(...)` — i.e. still awaiting resolveSignalVoiceCaller. The
   * pending reservation only happens AFTER that await, so without this set
   * two RINGING_INCOMING events for different callIds landing in the same
   * synchronous burst (both before either await resolves) would both pass
   * the busy check and both get accepted. Reserved synchronously before the
   * first await; cleared in a finally once the handler exits (however it
   * exits — busy-check never applies to entries already here, since they're
   * added only after passing it once).
   */
  private readonly ringing = new Set<bigint>();
  /**
   * callIds whose ENDED arrived while their RINGING_INCOMING handler was still
   * resolving the caller (i.e. still in `ringing`), mapped to the ENDED reason.
   * The handler checks this after its await and gives up instead of accepting
   * a call signal-cli has already dropped (#2372: a Signal Desktop call ended
   * with InternalFailure ~340ms after ringing, before resolution finished).
   * Cleared in the handler's finally.
   */
  private readonly endedWhileRinging = new Map<bigint, string | null>();
  /**
   * Reentrance guard for handleConnected's setup sequence. The active-callId
   * short-circuit only protects once `active` is assigned, and pending.delete
   * is deferred until then — so two CONNECTED events for the same callId
   * arriving before the first handler's first await resolves (fast
   * CONNECTED→RECONNECTING→CONNECTED flap, or duplicate delivery) would both
   * run the full setup: two session rows and an orphaned transport for one
   * call. Entries live only for the duration of one setup (cleared in its
   * finally). Deliberately NOT part of the busy check — `pending` already
   * covers the whole setup window there.
   */
  private readonly connecting = new Set<bigint>();
  /** Background endSession calls still running: a ring-back waits for them (#2922). */
  private readonly ending = new Set<Promise<unknown>>();
  /**
   * callIds whose ENDED arrived while their setup was still in flight (in
   * `connecting`). handleConnected re-checks this after its awaits and aborts
   * instead of starting a session for a call that already hung up.
   */
  private readonly endedDuringSetup = new Set<bigint>();
  /** Releases for the `ending` entries holdEndingForSetup added, by callId. */
  private readonly setupReleases = new Map<bigint, () => void>();

  private started = false;

  // Bound once so start()/stop() can add/remove the exact same listener
  // reference from the EventEmitter.
  private readonly onCallEvent = (ev: SignalCallEvent): void => {
    // callEvent handlers are async internally; wrap so a rejected promise
    // (or a synchronous throw before the first await) never becomes an
    // unhandled rejection / uncaught exception on the RPC client's emitter.
    this.handleCallEvent(ev).catch((err: unknown) => {
      this.log.error({ err, callId: ev.callId.toString() }, 'Unhandled error handling Signal call event');
    });
  };

  private readonly onDisconnected = (): void => {
    try {
      this.handleDisconnected();
    } catch (err) {
      this.log.error({ err }, 'Unhandled error handling Signal RPC disconnect');
    }
  };

  constructor(private readonly config: SignalCallBridgeConfig) {
    this.log = config.logger.child({ component: 'signal-call-bridge' });
    this.maxCallSeconds = config.maxCallSeconds ?? DEFAULT_MAX_CALL_SECONDS;
    this.principalMaxCallSeconds = config.principalMaxCallSeconds ?? DEFAULT_PRINCIPAL_MAX_CALL_SECONDS;
    this.buildTransport = config.createTransport ?? (opts => new SignalAudioTransport(opts));
  }

  /**
   * Attach a rejection handler to a fire-and-forget promise. Every detached
   * `rejectCall`/`hangupCall`/`endSession` in this class is best-effort, but a
   * bare `void promise` would turn a rejection into an unhandled rejection and
   * terminate the process — the outer handler wrappers don't cover promises
   * that were deliberately not awaited. Route all of them through this.
   */
  /**
   * A background endSession. `active` is cleared at once so the bridge accepts the
   * next call, but the row is marked ended only when teardown finishes: a ring-back
   * that connects meanwhile waits for it, or it would miss the call it continues.
   */
  private fireEnd(promise: Promise<unknown>, what: string, callId: bigint): void {
    const settled = promise.then(() => undefined, () => undefined);
    this.ending.add(settled);
    void settled.then(() => this.ending.delete(settled));
    this.fireAndLog(promise, what, callId);
  }

  /**
   * A hangup landed while handleConnected's setup was still running. The setup
   * ends the row itself, after its awaits, so make a ring-back's awaitEnding()
   * wait until the setup's finally releases this (the row is marked ended by then).
   */
  private holdEndingForSetup(callId: bigint): void {
    if (this.setupReleases.has(callId)) return;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.setupReleases.set(callId, release);
    this.ending.add(held);
    void held.then(() => this.ending.delete(held));
  }

  /** Wait for in-flight teardowns, for at most END_WAIT_MS (a stuck one must not block the call). */
  private async awaitEnding(): Promise<void> {
    if (this.ending.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, END_WAIT_MS);
    });
    try {
      await Promise.race([Promise.all([...this.ending]), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private fireAndLog(promise: Promise<unknown>, what: string, callId?: bigint): void {
    promise.catch((err: unknown) => {
      this.log.warn(
        { err, what, ...(callId !== undefined ? { callId: callId.toString() } : {}) },
        'Best-effort Signal call operation failed',
      );
    });
  }

  /**
   * Record an accepted call as pending and arm its expiry backstop. All
   * pending insertions go through here so no entry can exist without a timer.
   */
  private setPending(callId: bigint, caller: VoiceCallerContext): void {
    this.pending.set(callId, caller);
    const timer = setTimeout(() => {
      // Only reachable if the terminal event never arrived — every normal
      // removal path calls clearPending(), which cancels this timer first.
      this.pendingTimers.delete(callId);
      if (this.pending.delete(callId)) {
        this.log.warn(
          { callId: callId.toString() },
          'Accepted Signal call never reached CONNECTED/ENDED within the backstop; dropping it and hanging up',
        );
        this.fireAndLog(this.config.rpcClient.hangupCall(callId), 'hangupCall(pending_timeout)', callId);
      }
    }, PENDING_CALL_TIMEOUT_MS);
    this.pendingTimers.set(callId, timer);
  }

  /**
   * Remove a pending entry and cancel its expiry timer. Returns whether an
   * entry existed (mirrors Map.delete's boolean, which handleEnded relies on).
   */
  private clearPending(callId: bigint): boolean {
    const timer = this.pendingTimers.get(callId);
    if (timer) {
      clearTimeout(timer);
      this.pendingTimers.delete(callId);
    }
    return this.pending.delete(callId);
  }

  /** Subscribe to call events. Idempotent — a second call is a no-op. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.config.rpcClient.setCallEventsSubscription(true);
    this.config.rpcClient.on('callEvent', this.onCallEvent);
    this.config.rpcClient.on('disconnected', this.onDisconnected);
  }

  /** Unsubscribe and tear down any active session (best-effort). */
  async stop(): Promise<void> {
    this.config.rpcClient.off('callEvent', this.onCallEvent);
    this.config.rpcClient.off('disconnected', this.onDisconnected);
    this.config.rpcClient.setCallEventsSubscription(false);
    this.started = false;

    // Drop any accepted-but-not-connected calls and cancel their backstop
    // timers so none fire after shutdown. (Best-effort hangup mirrors the
    // active-call teardown below.)
    for (const callId of [...this.pending.keys()]) {
      this.clearPending(callId);
      this.fireAndLog(this.config.rpcClient.hangupCall(callId), 'hangupCall(stop)', callId);
    }

    if (!this.active) return;
    const { callId, sessionId } = this.active;
    clearCallTimers(this.active);
    this.active = null;

    try {
      await this.config.rpcClient.hangupCall(callId);
    } catch (err) {
      this.log.error({ err, callId: callId.toString() }, 'stop(): hangupCall failed for the active Signal call');
    }
    try {
      await this.config.voiceRuntime.endSession(sessionId, 'adapter_stop');
    } catch (err) {
      this.log.error({ err, sessionId }, 'stop(): endSession failed for the active Signal call');
    }
  }

  private async handleCallEvent(ev: SignalCallEvent): Promise<void> {
    // One line per signal-cli call event (a call produces a handful), so a call
    // that fails can be reconstructed from the logs alone. signal-cli itself
    // logs call/tunnel detail only at debug, which prod does not run.
    this.log.info(
      {
        callId: ev.callId.toString(),
        state: ev.state,
        reason: ev.reason,
        hasNumber: ev.number !== null,
        hasUuid: ev.uuid !== null,
      },
      'Signal call event',
    );
    switch (ev.state) {
      case 'RINGING_INCOMING':
        await this.handleRingingIncoming(ev);
        return;
      case 'CONNECTED':
        await this.handleConnected(ev);
        return;
      case 'ENDED':
        await this.handleEnded(ev);
        return;
      default:
        // RINGING_OUTGOING / CONNECTING / RECONNECTING: no policy action for
        // v1 — the bridge only answers inbound calls, it never originates one.
        return;
    }
  }

  private async handleRingingIncoming(ev: SignalCallEvent): Promise<void> {
    // A repeat RINGING_INCOMING for a call we are ALREADY handling is a
    // duplicate event, not a competing call. signal-cli re-emits RINGING while
    // the call rings (observed live 2026-08-20: the second event for the very
    // first call tripped the busy check below and rejected the very call we
    // were answering, so no call could ever connect). Ignore it — the original
    // handler is still driving this callId through accept → CONNECTED. Checked
    // against all three in-flight slots plus `connecting` (the CONNECTED-setup
    // window, during which the id may briefly sit in none of the other three).
    if (
      this.active?.callId === ev.callId ||
      this.pending.has(ev.callId) ||
      this.ringing.has(ev.callId) ||
      this.connecting.has(ev.callId)
    ) {
      this.log.debug(
        { callId: ev.callId.toString() },
        'Duplicate RINGING_INCOMING for a call already in flight; ignoring',
      );
      return;
    }

    // Only one call may be in flight at a time — a ring for a DIFFERENT callId
    // while one is active (or mid-accept, i.e. still pending, or still
    // resolving caller identity) is rejected as busy.
    if (this.active !== null || this.pending.size > 0 || this.ringing.size > 0) {
      this.fireAndLog(this.config.rpcClient.rejectCall(ev.callId), 'rejectCall', ev.callId);
      this.log.info({ callId: ev.callId.toString(), reason: 'busy' }, 'Rejecting incoming Signal call');
      return;
    }

    // Reserve the ringing slot synchronously, before the first await, so a
    // second RINGING_INCOMING for a different callId in the same
    // synchronous burst sees a non-empty `ringing` set above and is
    // busy-rejected too (see the field comment).
    this.ringing.add(ev.callId);
    try {
      let result: ResolveSignalVoiceCallerResult;
      try {
        result = await resolveSignalVoiceCaller({
          contactResolver: this.config.contactResolver,
          callerNumber: ev.number,
          channelPolicies: this.config.channelPolicies,
          logger: this.log,
        });
      } catch (err) {
        // A DB blip (or any other throw) mid-resolution must not leave the
        // call in limbo — reject it explicitly. Left unguarded, this would
        // bubble to onCallEvent's outer catch-all, which only error-logs;
        // no rejectCall would ever be sent and the caller would just hang.
        this.log.error(
          { err, callId: ev.callId.toString() },
          'Caller resolution threw for an incoming Signal call — rejecting',
        );
        if (this.endedBeforeAnswer(ev.callId)) return;
        this.fireAndLog(this.config.rpcClient.rejectCall(ev.callId), 'rejectCall', ev.callId);
        return;
      }
      if (this.endedBeforeAnswer(ev.callId)) return;
      if (!result.ok) {
        this.fireAndLog(this.config.rpcClient.rejectCall(ev.callId), 'rejectCall', ev.callId);
        this.log.info({ callId: ev.callId.toString(), reason: result.reason }, 'Rejecting incoming Signal call');
        return;
      }

      this.setPending(ev.callId, result.caller);
      try {
        await this.config.rpcClient.acceptCall(ev.callId);
      } catch (err) {
        this.log.error({ err, callId: ev.callId.toString() }, 'acceptCall failed for incoming Signal call');
        this.clearPending(ev.callId);
        // Mirror the other rejection paths above: acceptCall failing leaves
        // signal-cli's own call state indeterminate from our side, so send
        // an explicit reject rather than silently dropping it.
        this.fireAndLog(this.config.rpcClient.rejectCall(ev.callId), 'rejectCall', ev.callId);
      }
    } finally {
      this.ringing.delete(ev.callId);
      this.endedWhileRinging.delete(ev.callId);
    }
  }

  /**
   * True (and warns with the ENDED reason) when signal-cli ended the call while
   * its RINGING_INCOMING handler was resolving the caller. Accepting or
   * rejecting it then only fails with "No active call", and the real failure
   * is the ENDED reason, so callers skip both and surface that instead.
   */
  private endedBeforeAnswer(callId: bigint): boolean {
    if (!this.endedWhileRinging.has(callId)) return false;
    this.log.warn(
      { callId: callId.toString(), reason: this.endedWhileRinging.get(callId) },
      'Signal call ended before it could be answered; not accepting',
    );
    return true;
  }

  private async handleConnected(ev: SignalCallEvent): Promise<void> {
    // Redundant CONNECTED for the already-active call: after a mid-call
    // network blip RingRTC recovers via RECONNECTING → CONNECTED for the SAME
    // live callId. That is not a protocol surprise — treating it as one (and
    // hanging up) would kill a healthy call. No-op.
    if (this.active?.callId === ev.callId) {
      this.log.debug({ callId: ev.callId.toString() }, 'Redundant CONNECTED for the active Signal call; ignoring');
      return;
    }
    // Same-tick duplicate: a second CONNECTED can land before the first
    // handler's first await resolves — `active` is still null then, so the
    // short-circuit above misses it, and `pending` still holds the entry
    // (deletion is deferred), so without this guard both would run the full
    // setup (double row, orphaned transport).
    if (this.connecting.has(ev.callId)) {
      this.log.debug({ callId: ev.callId.toString() }, 'Duplicate CONNECTED while session setup is in flight; ignoring');
      return;
    }

    const caller = this.pending.get(ev.callId);
    if (!caller) {
      // CONNECTED without a prior accept from us is a protocol surprise —
      // never start a session (and thus never answer) without having run it
      // through the answer policy above.
      this.log.warn({ callId: ev.callId.toString() }, 'CONNECTED for a Signal call with no pending accept — hanging up');
      this.fireAndLog(this.config.rpcClient.hangupCall(ev.callId), 'hangupCall', ev.callId);
      return;
    }
    // NOTE: pending.delete is deferred until `active` is set (or an error path
    // cleans up below). While the store/bus awaits are in flight neither
    // `active` nor `pending` would otherwise show this call, and a concurrent
    // RINGING_INCOMING would slip past the busy check and be accepted —
    // keeping the entry in `pending` preserves the one-call-at-a-time
    // invariant through the whole setup sequence.

    if (!ev.inputDeviceName || !ev.outputDeviceName) {
      this.log.error({ callId: ev.callId.toString() }, 'CONNECTED missing PulseAudio device names — hanging up');
      this.clearPending(ev.callId);
      this.fireAndLog(this.config.rpcClient.hangupCall(ev.callId), 'hangupCall', ev.callId);
      return;
    }

    const sessionId = randomUUID();
    const conversationId = `voice:${sessionId}`;
    const roomName = `signal-call:${ev.callId.toString()}`;

    // Everything from the row insert onward runs inside one guarded region:
    // any throw after this point (store insert, bus publish, transport build,
    // runtime start) must leave clean state — RTC hung up, the row (if it was
    // created) ended, and active/pending cleared. Otherwise the RTC call
    // stays connected with no audio while the bridge believes it is idle.
    // Added to `connecting` BEFORE the first await (same-tick duplicate
    // CONNECTED guard); removed in the finally.
    this.connecting.add(ev.callId);
    let rowCreated = false;
    // Hoisted so a create failure can release a lock taken before the row exists.
    let prepared: PreparedSessionAgendas | null = null;
    try {
      // Prepare before the row exists so the lock records this session id.
      // A failure returns empty agendas and the call still starts free-form.
      // Non-principal callers and a bridge with no store skip this entirely,
      // so their metadata stays exactly as it was before agendas existed.
      // Shared with the console/PWA route (#2359).
      await this.awaitEnding();
      prepared = await prepareCallAgendas(this.config.agendaStore, {
        callerSystemRole: caller.systemRole,
        sessionId,
        now: new Date(),
        logger: this.log,
        // A call within minutes of the principal's last one continues it (#2922).
        callerContactId: persistableCallerContactId(caller.contactId),
        sessions: this.config.sessionStore,
      });

      const session = await this.config.sessionStore.create({
        id: sessionId,
        conversationId,
        livekitRoom: roomName,
        callerContactId: persistableCallerContactId(caller.contactId),
        metadata: {
          ...withAgendaMetadata({
            channel: 'signal',
            callerNumber: ev.number,
            callId: ev.callId.toString(),
            tier: caller.tier,
          }, prepared),
          // From the resolved caller, with the row: a principal call gets its follow-up (#2922).
          ...(caller.liveTurn && { principalCall: true }),
        },
      });
      rowCreated = true;

      await this.config.bus.publish('channel', createVoiceSessionStarted({
        sessionId: session.id,
        conversationId: session.conversationId,
        livekitRoom: session.livekitRoom,
      }));

      // The caller may have hung up while the row/publish awaits were in
      // flight (handleEnded flags it here — the call was neither `active`
      // nor still meaningfully pending from its point of view). Don't start
      // a session for a dead call: end the row we just created and stop.
      // No hangupCall needed — the remote side already ended the call.
      if (this.endedDuringSetup.has(ev.callId)) {
        this.log.info({ callId: ev.callId.toString(), sessionId }, 'Signal call ended during session setup; aborting start');
        this.clearPending(ev.callId);
        try {
          await this.config.voiceRuntime.endSession(sessionId, 'remote_hangup');
        } catch (endErr) {
          this.log.error({ err: endErr, sessionId }, 'endSession failed after mid-setup hangup');
        }
        return;
      }

      const transport = this.buildTransport({
        pulseServer: this.config.pulseServer,
        inputDeviceName: ev.inputDeviceName,
        outputDeviceName: ev.outputDeviceName,
        logger: this.log,
      });

      this.active = {
        callId: ev.callId,
        sessionId,
        transport,
        timers: this.startCallTimers(ev.callId, sessionId, caller.liveTurn),
        caller,
      };
      // The call is now visible as `active`, so it may leave `pending`
      // without opening the busy-check race window described above. clearPending
      // also cancels the pending backstop timer (the cap timer now governs).
      this.clearPending(ev.callId);

      await this.config.voiceRuntime.startSession({
        sessionId,
        conversationId,
        roomName,
        caller,
        transport,
        openingGreeting: true,
        ...(prepared ? { agendas: prepared.agendas } : {}),
      });

      // startSession has resolved and the session is now registered in the
      // runtime's session map. If ENDED arrived while we were awaiting it,
      // handleEnded (above) recorded it in endedDuringSetup instead of
      // tearing down immediately, since nothing was registered yet to tear
      // down. Do the real teardown now — endSession will find a registered
      // session (live STT + subprocesses) instead of a no-op. The
      // `this.active?.callId !== ev.callId` half of the check is
      // belt-and-suspenders for any other path (stop(), handleDisconnected)
      // that may have cleared `active` for this call during the same await
      // window without going through endedDuringSetup.
      if (this.endedDuringSetup.has(ev.callId) || this.active?.callId !== ev.callId) {
        this.log.info(
          { callId: ev.callId.toString(), sessionId },
          'Signal call ended while startSession was still connecting; tearing down the now-registered session',
        );
        // Only clear `active` and its timers if it's still this call's — another
        // call could have become active in the meantime and must not be
        // clobbered.
        if (this.active?.callId === ev.callId) {
          clearCallTimers(this.active);
          this.active = null;
        }
        try {
          await this.config.voiceRuntime.endSession(sessionId, 'remote_hangup');
        } catch (endErr) {
          this.log.error({ err: endErr, sessionId }, 'endSession failed after mid-start hangup');
        }
      }
    } catch (err) {
      this.log.error(
        { err, sessionId, callId: ev.callId.toString() },
        'Failed to start a Signal call session — ending it',
      );
      // Mirrors voice-adapter.ts:158-168, extended to cover pre-startSession
      // throws too: whatever partial state exists must be torn down.
      this.clearPending(ev.callId);
      if (this.active?.callId === ev.callId) {
        clearCallTimers(this.active);
        this.active = null;
      }
      try {
        await this.config.rpcClient.hangupCall(ev.callId);
      } catch (hangupErr) {
        this.log.error({ err: hangupErr, callId: ev.callId.toString() }, 'hangupCall failed after session start failure');
      }
      // Only end a session that actually got a row — endSession before the
      // insert would be a no-op anyway, but skipping it keeps logs honest.
      if (rowCreated) {
        try {
          await this.config.voiceRuntime.endSession(sessionId, 'runtime_start_failed');
        } catch (endErr) {
          this.log.error({ err: endErr, sessionId }, 'endSession failed after session start failure');
        }
      } else {
        // The lock happened before the row existed, so no session-ended event
        // will settle it. Release it now or the next call cannot see it.
        await releaseUnstartedPreload(this.config.agendaStore, prepared, sessionId, this.log);
      }
    } finally {
      // The setup window is over — whichever way it exited (active set, error
      // cleanup, or mid-setup hangup abort), the reentrance guard and any
      // ENDED-during-setup flag for this callId must not outlive it.
      this.connecting.delete(ev.callId);
      this.endedDuringSetup.delete(ev.callId);
      this.setupReleases.get(ev.callId)?.();
      this.setupReleases.delete(ev.callId);
    }
  }

  private async handleEnded(ev: SignalCallEvent): Promise<void> {
    if (this.active && this.active.callId === ev.callId) {
      const { transport, sessionId } = this.active;
      clearCallTimers(this.active);
      // `active` (and its timers) is assigned in handleConnected BEFORE
      // its `await voiceRuntime.startSession(...)` resolves — the cap timer
      // needs to start ticking from CONNECTED, not from whenever the STT
      // connection finishes. If ENDED lands in that window (`connecting`
      // still holds this callId), startSession hasn't registered the
      // session with the runtime yet and the transport's onClose hasn't
      // been wired up: notifyRemoteHangup() here would be a silent no-op
      // (empty closeCallbacks, and closeFired=true would swallow the real
      // listener startSession registers moments later) and endSession would
      // look up a session id the runtime doesn't know about yet. Flag it
      // (reusing endedDuringSetup) so handleConnected's post-await recheck
      // tears the session down once it actually exists, instead of doing a
      // no-op teardown against state that isn't there yet.
      if (this.connecting.has(ev.callId)) {
        this.endedDuringSetup.add(ev.callId);
        this.holdEndingForSetup(ev.callId);
        this.active = null;
        return;
      }
      // Drives the runtime's own teardown via AudioTransport.onClose.
      transport.notifyRemoteHangup();
      // Safety net: endSession is idempotent via the store's dedupe
      // (voice-runtime.ts:1197-1198 — endSession returns null once the row
      // is already 'ended'), so calling it here even though notifyRemoteHangup
      // should already trigger teardown costs nothing and covers a transport
      // that (for whatever reason) doesn't fire onClose.
      this.fireEnd(this.config.voiceRuntime.endSession(sessionId, 'remote_hangup'), 'endSession(remote_hangup)', ev.callId);
      this.active = null;
      return;
    }

    // Flag a hangup that lands while handleConnected's setup awaits are in
    // flight — the setup re-checks this after its awaits and aborts instead
    // of starting a session for a call that is already over.
    if (this.connecting.has(ev.callId)) {
      this.endedDuringSetup.add(ev.callId);
      this.holdEndingForSetup(ev.callId);
    }

    // Still resolving the caller: flag it so handleRingingIncoming does not
    // accept a call signal-cli has already dropped.
    if (this.ringing.has(ev.callId)) {
      this.endedWhileRinging.set(ev.callId, ev.reason);
    }

    if (this.clearPending(ev.callId)) {
      this.log.info({ callId: ev.callId.toString(), reason: ev.reason }, 'Signal call ended before it connected');
    }
  }

  /**
   * The cap and, before it, the spoken warning (#2922). The principal gets the
   * long cap; anyone else the short one. A cap of 0 sets no timers. A cap too
   * short for the full warning lead warns at its halfway point.
   */
  private startCallTimers(callId: bigint, sessionId: string, principal: boolean): NodeJS.Timeout[] {
    const capSeconds = principal ? this.principalMaxCallSeconds : this.maxCallSeconds;
    if (capSeconds <= 0) return [];
    const leadSeconds = Math.min(CAP_WARNING_SECONDS, capSeconds / 2);
    const warn = setTimeout(() => {
      if (this.active?.callId !== callId) return;
      this.fireAndLog(
        this.config.voiceRuntime.announce(sessionId, capWarningText(leadSeconds)),
        'announce(cap warning)',
        callId,
      );
    }, (capSeconds - leadSeconds) * 1000);
    const cap = setTimeout(() => {
      this.fireAndLog(this.enforceCap(), 'enforceCap', callId);
    }, capSeconds * 1000);
    return [warn, cap];
  }

  /**
   * Hang up at the cap. The caller heard the warning first (startCallTimers);
   * the runtime's teardown cancels any speech still playing.
   */
  private async enforceCap(): Promise<void> {
    if (!this.active) return;
    const { callId, sessionId } = this.active;
    this.log.info({ callId: callId.toString(), sessionId }, 'Signal call hit the max-duration cap; hanging up');
    this.fireAndLog(this.config.rpcClient.hangupCall(callId), 'hangupCall(max_duration)', callId);
    this.fireEnd(this.config.voiceRuntime.endSession(sessionId, 'max_duration'),'endSession(max_duration)', callId);
    this.active = null;
  }

  private handleDisconnected(): void {
    // Drop any accepted-but-never-connected calls: their CONNECTED will never
    // arrive on a dead socket, and a callId stuck in `pending` would make the
    // busy check reject every future call until restart — wedging the channel.
    // (Reconnect + resubscribe is automatic — Task 2; nothing to hang up over
    // a socket that no longer exists.)
    if (this.pending.size > 0) {
      const droppedCallIds = [...this.pending.keys()].map(id => id.toString());
      // clearPending per key so each entry's expiry timer is cancelled too
      // (a bare pending.clear() would leak every pending backstop timer).
      for (const callId of [...this.pending.keys()]) this.clearPending(callId);
      this.log.info({ droppedCallIds }, 'Signal RPC socket disconnected; dropping pending calls');
    }

    if (!this.active) return;
    const { callId, sessionId } = this.active;
    clearCallTimers(this.active);
    this.log.error({ sessionId }, 'Signal RPC socket disconnected mid-call; ending voice session');
    this.fireEnd(this.config.voiceRuntime.endSession(sessionId, 'rpc_disconnected'),'endSession(rpc_disconnected)', callId);
    this.active = null;
  }
}
