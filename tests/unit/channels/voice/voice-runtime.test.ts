import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventBus } from '../../../../src/bus/bus.js';
import type { BusEvent } from '../../../../src/bus/events.js';
import type { OutboundContextRow } from '../../../../src/dispatch/outbound-context.js';
import { OutboundContextService } from '../../../../src/dispatch/outbound-context.js';
import { createSilentLogger, type Logger } from '../../../../src/logger.js';
import { DEFAULT_PINNED_CONTEXT_WARN_CHARS } from '../../../../src/agents/pinned-context.js';
import type { LLMProvider, LLMResponse, LLMStreamEvent, Message, ToolDefinition } from '../../../../src/agents/llm/provider.js';
import { ABORTED_TOOL_RESULT } from '../../../../src/agents/llm/streaming-turn.js';
import { DATE_RESOLVE_GUARDRAIL } from '../../../../src/agents/prompts/date-resolve-guardrail.js';
import {
  VOICE_ASYNC_OFFRAMP_GUIDANCE,
  VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE,
} from '../../../../src/agents/prompts/voice-async-offramp.js';
import {
  historyForLlm,
  LLM_FAILURE_TURN_CONTENT,
  LLM_FAILURE_USER_MESSAGE,
} from '../../../../src/memory/llm-failure-turn.js';
import { WorkingMemory } from '../../../../src/memory/working-memory.js';
import type { DbPool } from '../../../../src/db/connection.js';
import { CONTACT_RECENT_HISTORY_HEADER } from '../../../../src/memory/contact-recent-history.js';
import {
  VoiceRuntime,
  buildVoiceSystemPrompt,
  buildVoiceAudienceLine,
  VOICE_SYSTEM_ADDENDUM,
  VOICE_SPOKEN_STYLE_ADDENDUM,
  VOICE_TOOL_RESULT_POLICY,
  VOICE_DELEGATION_GUIDANCE,
  VOICE_GREETING_INSTRUCTION,
  VOICE_GREETING_USER_MESSAGE,
  formatPrioritiesPromptBlock,
} from '../../../../src/channels/voice/voice-runtime.js';
import type { VoiceToolBridge } from '../../../../src/channels/voice/voice-runtime.js';
import { partnerCaller, principalCaller } from '../../../../src/channels/voice/test-fixtures.js';
import { FakeAudioTransport } from '../../../../src/channels/voice/fake-audio-transport.js';
import { isLiveTurnGrantActive, issueLiveTurnGrant } from '../../../../src/autonomy/live-turn-grants.js';
import { FakeSttProvider, TtsHttpError } from '../../../../src/speech/index.js';
import type { PcmFrame, TextToSpeechProvider, TtsSynthesizeOptions } from '../../../../src/speech/index.js';
import type { VoiceSessionRecord, VoiceSessionStore } from '../../../../src/channels/voice/session-store.js';

/** Slim spoken prompt with no identity/roster/outbound/time — includes shared modules. */
const SLIM_VOICE_PROMPT = [
  VOICE_SYSTEM_ADDENDUM,
  VOICE_TOOL_RESULT_POLICY,
  DATE_RESOLVE_GUARDRAIL,
  VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE,
].join('\n\n');

const logger = createSilentLogger();
const usage = { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const provenance = { requestedModel: 'fake', actualModel: 'fake', providerRequestId: 'req_1' };
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

// No test in this file may pass or fail on how fast the runner is (#2539, #2652).
// A test that needs the runtime at a given step waits for that step to be
// observable (a published frame, a parked call), or holds the runtime there
// (HoldingTtsProvider, Gate); a test about a time window steps fake timers.

/** Captured before any test fakes the timers, so polling never moves a fake clock. */
const realSetTimeout = globalThis.setTimeout;

/**
 * Poll until `check` stops throwing. The deadline only turns a hang into a
 * readable failure before the test times out; it never decides a result.
 */
async function until(check: () => void, timeoutMs = 4_000): Promise<void> {
  // performance.now, not Date: callers may have frozen Date before the turn starts.
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (performance.now() > deadline) throw err;
    }
    await new Promise(r => realSetTimeout(r, 5));
  }
}

/** Wait until TTS has published a frame. */
async function waitForPublishedFrame(transport: { publishedFrames: unknown[] }): Promise<void> {
  await until(() => expect(transport.publishedFrames.length).toBeGreaterThan(0));
}

/**
 * Calls park here until the test lets them through, so a turn can be held at a
 * known step (a tool call, a history or outbound-context read) for as long as
 * the test needs.
 */
class Gate {
  /** Calls that reached the gate, parked or not. */
  calls = 0;
  private parked: Array<() => void> = [];
  private opened = false;

  async pass(): Promise<void> {
    this.calls += 1;
    if (this.opened) return;
    await new Promise<void>(resolve => this.parked.push(resolve));
  }

  /** Let the calls parked now through; later calls park again. */
  release(): void {
    for (const resolve of this.parked.splice(0)) resolve();
  }

  /** Let every call through, now and later. */
  open(): void {
    this.opened = true;
    this.release();
  }
}

/** turnStats from the session's voice.session.ended event (#2240). */
function endedTurnStats(events: BusEvent[]): unknown {
  const ended = events.filter(e => e.type === 'voice.session.ended');
  expect(ended).toHaveLength(1);
  return (ended[0] as { payload: { turnStats?: unknown } }).payload.turnStats;
}

/** Every system message of one request joined, as the model reads it (#2831 splits it). */
function systemTextOf(messages: Message[]): string {
  return messages
    .filter(m => m.role === 'system' && typeof m.content === 'string')
    .map(m => m.content as string)
    .join('\n\n');
}

/** Contents of the inbound.message events — one per user turn run. */
function inboundContents(events: BusEvent[]): string[] {
  return events
    .filter(e => e.type === 'inbound.message')
    .map(e => (e as { payload: { content: string } }).payload.content);
}

const replyScript = (text: string): LLMStreamEvent[] => [
  { type: 'text_delta', text: `${text} ` },
  { type: 'message_end', content: text, usage, provenance },
];

/**
 * Fake streaming LLM provider driven by scripted event sequences. `delayMs`
 * paces the events; like SlowTtsProvider's, the pacing never decides a result.
 */
class FakeStreamProvider implements LLMProvider {
  readonly id = 'fake-stream';
  /** Messages passed to each stream() call, for context-assembly assertions. */
  readonly seenMessages: Message[][] = [];
  /** Tools and request options passed to each stream() call. */
  readonly seenTools: Array<ToolDefinition[] | undefined> = [];
  readonly seenOptions: Array<Record<string, unknown> | undefined> = [];
  /** Date.now() at the start of each stream() call. */
  readonly streamStartedAt: number[] = [];
  constructor(
    private readonly scripts: LLMStreamEvent[][],
    private readonly delayMs = 0,
  ) {}
  private call = 0;
  async chat(): Promise<LLMResponse> {
    return { type: 'text', content: '', usage, provenance };
  }
  async *stream(params: { messages?: Message[]; tools?: ToolDefinition[]; options?: Record<string, unknown> }): AsyncIterable<LLMStreamEvent> {
    this.streamStartedAt.push(Date.now());
    this.seenMessages.push(params.messages ?? []);
    this.seenTools.push(params.tools);
    this.seenOptions.push(params.options);
    const script = this.scripts[this.call] ?? [];
    this.call += 1;
    const signal = params.options?.signal as AbortSignal | undefined;
    for (const event of script) {
      if (this.delayMs > 0) await delay(this.delayMs);
      if (signal?.aborted) return;
      yield event;
    }
  }
}

/**
 * TTS that yields frames on a timer. The pacing never decides a result: a test
 * that needs Curia mid-reply holds the reply with HoldingTtsProvider instead.
 * `perFrameMs` 0 sets no timer at all, for tests that fake setTimeout.
 */
class SlowTtsProvider implements TextToSpeechProvider {
  readonly id = 'slow-tts';
  readonly requests: TtsSynthesizeOptions[] = [];
  readonly cancelled = new Set<string>();
  constructor(private readonly frameCount = 20, private readonly perFrameMs = 5) {}
  async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
    this.requests.push(opts);
    for (let i = 0; i < this.frameCount; i += 1) {
      if (this.perFrameMs > 0) await delay(this.perFrameMs);
      if (this.cancelled.has(opts.streamId) || opts.signal?.aborted) return;
      yield { pcm: new Int16Array(160), sampleRate: opts.sampleRate ?? 24000, channels: 1 };
    }
  }
  cancel(streamId: string): void {
    this.cancelled.add(streamId);
  }
}

/**
 * TTS that yields `frames` frames, then keeps the reply playing until it is
 * cancelled, aborted or released. A test can then act while Curia is mid-reply
 * however slowly the runner goes. Only the first `holds` requests hold; later
 * ones (the next turn's reply) finish after their frames.
 *
 * `framesAfterHold` makes a held reply yield that many more frames once its hold
 * ends, ignoring the cancel and the abort, like a provider slow to honour them.
 * Only the runtime's own checks can then keep those frames off the line.
 */
class HoldingTtsProvider implements TextToSpeechProvider {
  readonly id = 'holding-tts';
  readonly requests: TtsSynthesizeOptions[] = [];
  readonly cancelled = new Set<string>();
  /** synthesize() calls that have not returned: each could still publish. */
  open = 0;
  private readonly frames: number;
  private readonly holds: number;
  private readonly framesAfterHold: number;
  private readonly holding = new Map<string, () => void>();
  private released = false;
  constructor(opts: { frames?: number; holds?: number; framesAfterHold?: number } = {}) {
    this.frames = opts.frames ?? 1;
    this.holds = opts.holds ?? 1;
    this.framesAfterHold = opts.framesAfterHold ?? 0;
  }
  async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
    this.open += 1;
    try {
      const hold = !this.released && this.requests.length < this.holds;
      this.requests.push(opts);
      const stopped = () => this.cancelled.has(opts.streamId) || opts.signal?.aborted === true;
      for (let i = 0; i < this.frames; i += 1) {
        if (stopped()) return;
        yield { pcm: new Int16Array(160), sampleRate: opts.sampleRate ?? 24000, channels: 1 };
      }
      if (!hold) return;
      if (!this.released && !stopped()) {
        await new Promise<void>(resolve => {
          const done = () => {
            this.holding.delete(opts.streamId);
            resolve();
          };
          this.holding.set(opts.streamId, done);
          opts.signal?.addEventListener('abort', done, { once: true });
        });
      }
      for (let i = 0; i < this.framesAfterHold; i += 1) {
        yield { pcm: new Int16Array(160), sampleRate: opts.sampleRate ?? 24000, channels: 1 };
      }
    } finally {
      this.open -= 1;
    }
  }
  cancel(streamId: string): void {
    this.cancelled.add(streamId);
    this.holding.get(streamId)?.();
  }
  /** Let every reply finish, including one about to hold. */
  release(): void {
    this.released = true;
    for (const done of [...this.holding.values()]) done();
  }
}

/** In-memory VoiceSessionStore stand-in. */
function fakeStore(): {
  store: VoiceSessionStore;
  statuses: string[];
  ended: string[];
  endReasons: string[];
  callActions: string[];
} {
  const statuses: string[] = [];
  const ended: string[] = [];
  const endReasons: string[] = [];
  const callActions: string[] = [];
  const rec = (id: string, status: string, endReason: string | null = null): VoiceSessionRecord => ({
    id,
    conversationId: `voice:${id}`,
    livekitRoom: `voice-${id}`,
    callerContactId: null,
    status: status as VoiceSessionRecord['status'],
    startedAt: new Date(Date.now() - 1000),
    endedAt: status === 'ended' ? new Date() : null,
    endReason: status === 'ended' ? (endReason ?? 'test') : null,
    metadata: {},
  });
  const store = {
    async updateStatus(id: string, status: string) {
      statuses.push(status);
      return rec(id, status);
    },
    async endSession(id: string, reason: string) {
      if (ended.includes(id)) return null;
      ended.push(id);
      endReasons.push(reason);
      return rec(id, 'ended', reason);
    },
    async appendCallAction(_id: string, line: string) {
      callActions.push(line);
    },
  } as unknown as VoiceSessionStore;
  return { store, statuses, ended, endReasons, callActions };
}

/** TTS that throws on every synthesize() call (persistent provider failure). */
class FailingTtsProvider implements TextToSpeechProvider {
  readonly id = 'failing-tts';
  readonly failures: string[] = [];
  constructor(private readonly err: Error = new TtsHttpError(500, 'Cartesia TTS request failed with HTTP 500')) {}
  async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
    this.failures.push(opts.text);
    throw this.err;
  }
  cancel(): void {}
}

/** TTS that fails a fixed number of times, then synthesizes normally. */
class FlakyThenOkTtsProvider implements TextToSpeechProvider {
  readonly id = 'flaky-tts';
  failures = 0;
  successes = 0;
  constructor(private readonly failCount: number) {}
  async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
    if (this.failures < this.failCount) {
      this.failures += 1;
      throw new TtsHttpError(503, 'Cartesia TTS request failed with HTTP 503');
    }
    this.successes += 1;
    yield { pcm: new Int16Array(160), sampleRate: opts.sampleRate ?? 24000, channels: 1 };
  }
  cancel(): void {}
}

function makeRuntime(overrides: {
  llm: LLMProvider;
  tts?: TextToSpeechProvider;
  transport?: FakeAudioTransport;
  store?: VoiceSessionStore;
  invokeTool?: (call: never, ctx?: { conversationId: string; sessionId: string }) => Promise<{ content: string; is_error?: boolean }>;
  deleteRoom?: (roomName: string) => Promise<void>;
  workingMemory?: WorkingMemory;
  timezone?: string;
  historyReadTimeoutMs?: number;
  outboundContextService?: OutboundContextService;
  /** Late-bound coordinator bridge (tools + context providers), applied via configureTools(). */
  bridge?: VoiceToolBridge;
  /**
   * Spy/override for the LiveKit transport factory (#1672 transport-override
   * tests need to assert it is never called when a session supplies its own
   * transport). Defaults to the existing `() => transport` fixture behavior.
   */
  createTransport?: (opts: { roomName: string; token: string; livekitUrl: string; callerIdentity: string }) => FakeAudioTransport;
  /** End-of-speech hold (#2240). Defaults to 0 here so a final starts its turn at once. */
  turnHoldMs?: number;
  /**
   * Start turns inside the hold (#2831). Off here, so the hold tests see the hold
   * alone; the speculative-turn tests turn it on.
   */
  speculativeTurnStart?: boolean;
  /** First-chunk clause flush minimum (#2831). Absent → the runner's default. */
  firstClauseMinWords?: number;
  /** Background-mute grace. Tests pass a few dozen milliseconds. */
  pauseGraceMs?: number;
  maxUtteranceBytes?: number;
  logger?: Logger;
  bargeInOnSpeechStart?: boolean;
  bargeInSpeechStartMinDbfs?: number;
  readPriorities?: () => Promise<string | null>;
  readSentToday?: (now: Date) => Promise<string | null>;
  onPrincipalTurn?: (now: Date) => Promise<void>;
  trackSpokenCodes?: (utterance: string, conversationId: string) => Promise<void>;
}) {
  const bus = new EventBus(logger);
  const events: BusEvent[] = [];
  bus.subscribe('inbound.message', 'system', async e => {
    events.push(e);
  });
  bus.subscribe('voice.session.ended', 'system', async e => {
    events.push(e);
  });
  const stt = new FakeSttProvider();
  const transport = overrides.transport ?? new FakeAudioTransport();
  const tts = overrides.tts ?? new SlowTtsProvider();
  const store = overrides.store ?? fakeStore().store;
  const runtime = new VoiceRuntime({
    bus,
    logger: overrides.logger ?? logger,
    sessionStore: store,
    stt,
    tts,
    llm: overrides.llm,
    model: 'fake',
    livekitUrl: 'ws://localhost',
    createTransport: overrides.createTransport ?? (() => transport),
    invokeTool: overrides.invokeTool as never,
    deleteRoom: overrides.deleteRoom,
    workingMemory: overrides.workingMemory,
    timezone: overrides.timezone,
    historyReadTimeoutMs: overrides.historyReadTimeoutMs,
    outboundContextService: overrides.outboundContextService,
    turnHoldMs: overrides.turnHoldMs ?? 0,
    speculativeTurnStart: overrides.speculativeTurnStart ?? false,
    firstClauseMinWords: overrides.firstClauseMinWords,
    pauseGraceMs: overrides.pauseGraceMs,
    maxUtteranceBytes: overrides.maxUtteranceBytes,
    bargeInOnSpeechStart: overrides.bargeInOnSpeechStart,
    bargeInSpeechStartMinDbfs: overrides.bargeInSpeechStartMinDbfs,
    readPriorities: overrides.readPriorities,
    readSentToday: overrides.readSentToday,
    onPrincipalTurn: overrides.onPrincipalTurn,
    trackSpokenCodes: overrides.trackSpokenCodes,
  });
  if (overrides.bridge) runtime.configureTools(overrides.bridge);
  return { runtime, bus, events, stt, transport, tts, store };
}

/**
 * Outbound context whose reads park at a gate: a turn reading it sits in its
 * prelude, before any audio, until the test releases it. Pair it with a long
 * historyReadTimeoutMs so the gate, not the voice deadline, decides when it moves.
 */
function gatedOutboundContext(): { outbound: OutboundContextService; reads: Gate } {
  const outbound = new OutboundContextService(
    { query: async () => ({ rows: [] }) } as never,
    logger,
  );
  const reads = new Gate();
  outbound.getActive = async () => {
    await reads.pass();
    return [];
  };
  return { outbound, reads };
}

/**
 * Working memory whose history reads park at a gate, holding a user turn in its
 * preamble. Every getHistory call parks, including the pairing read a cancelled
 * turn makes, so open() the gate before awaiting the turn or ending the session.
 */
function gatedHistoryMemory(): { wm: WorkingMemory; reads: Gate } {
  const wm = WorkingMemory.createInMemory();
  const read = wm.getHistory.bind(wm);
  const reads = new Gate();
  vi.spyOn(wm, 'getHistory').mockImplementation(async (...args: Parameters<typeof read>) => {
    await reads.pass();
    return read(...args);
  });
  return { wm, reads };
}

/** Long enough that the voice deadline never fires before a test opens a gate. */
const GATED_READ_TIMEOUT_MS = 60_000;

describe('VoiceRuntime', () => {
  it('refuses a non-streaming LLM provider', () => {
    const nonStreaming: LLMProvider = {
      id: 'no-stream',
      async chat() {
        return { type: 'text', content: '', usage, provenance };
      },
    };
    expect(() => makeRuntime({ llm: nonStreaming })).toThrow(/stream/);
  });

  it('holds the greeting until the caller has subscribed', async () => {
    const llm = new FakeStreamProvider([replyScript('Good evening.')]);
    const transport = new FakeAudioTransport();
    transport.holdCallerSubscription();
    const tts = new SlowTtsProvider(1, 0);
    const { runtime } = makeRuntime({ llm, tts, transport });

    await runtime.startSession({
      sessionId: 'greet-wait',
      conversationId: 'voice:greet-wait',
      roomName: 'voice-greet-wait',
      agentToken: 'tok',
      caller: principalCaller(),
    });

    await until(() => expect(tts.requests.length).toBeGreaterThan(0));
    await delay(20);
    expect(transport.publishedFrames).toHaveLength(0);
    transport.markCallerSubscribed();
    await waitForPublishedFrame(transport);
    await runtime.endSession('greet-wait', 'test');
  });

  it('keeps the subscription wait out of voice.tts_first_byte_ms', async () => {
    const lines: Array<{ obj: unknown; msg?: string }> = [];
    const cap = {
      info(obj: unknown, msg?: string) { lines.push({ obj, msg }); },
      warn() {},
      error() {},
      debug() {},
      fatal() {},
      trace() {},
      child() { return cap; },
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript('Good evening.')]);
    const transport = new FakeAudioTransport();
    transport.holdCallerSubscription();
    const tts = new SlowTtsProvider(1, 0);
    const { runtime } = makeRuntime({ llm, tts, transport, logger: cap });

    await runtime.startSession({
      sessionId: 'greet-ttfb',
      conversationId: 'voice:greet-ttfb',
      roomName: 'voice-greet-ttfb',
      agentToken: 'tok',
      caller: principalCaller(),
    });

    await until(() => expect(tts.requests.length).toBeGreaterThan(0));
    await delay(150);
    transport.markCallerSubscribed();
    await until(() => expect(lines.some((line) => line.msg === 'voice TTS chunk delivered')).toBe(true));
    const chunk = lines.find((line) => line.msg === 'voice TTS chunk delivered')!.obj as Record<string, number>;
    expect(chunk['voice.tts_first_byte_ms']).toBeLessThan(100);
    expect(chunk['voice.tts_total_ms']).toBeGreaterThanOrEqual(150);
    await runtime.endSession('greet-ttfb', 'test');
  });

  it('logs voice.stt_final_ms from the final word timing', async () => {
    const lines: Array<{ obj: unknown; msg?: string }> = [];
    const cap = {
      info(obj: unknown, msg?: string) { lines.push({ obj, msg }); },
      warn() {},
      error() {},
      debug() {},
      fatal() {},
      trace() {},
      child() { return cap; },
    } as unknown as Logger;
    const { runtime, stt } = makeRuntime({
      llm: new FakeStreamProvider([]),
      logger: cap,
    });
    await runtime.startSession({
      sessionId: 'stt-final',
      conversationId: 'voice:stt-final',
      roomName: 'voice-stt-final',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello', isFinal: true, speechFinal: true, speechEndedAgoMs: 180 });
    await until(() => {
      expect(lines.some((line) => line.msg === 'voice STT final')).toBe(true);
    });
    // Measured from the stored last-word time, so a millisecond tick can add to it.
    const ms = (lines.find((line) => line.msg === 'voice STT final')?.obj as Record<string, number>)['voice.stt_final_ms'];
    expect(ms).toBeGreaterThanOrEqual(180);
    expect(ms).toBeLessThan(230);
    await runtime.endSession('stt-final', 'test');
  });

  it('logs voice.stt_final_ms once when an UtteranceEnd closes the words', async () => {
    const lines: Array<{ obj: unknown; msg?: string }> = [];
    const cap = {
      info(obj: unknown, msg?: string) { lines.push({ obj, msg }); },
      warn() {},
      error() {},
      debug() {},
      fatal() {},
      trace() {},
      child() { return cap; },
    } as unknown as Logger;
    const { runtime, stt } = makeRuntime({
      llm: new FakeStreamProvider([]),
      logger: cap,
    });
    await runtime.startSession({
      sessionId: 'stt-utt-end',
      conversationId: 'voice:stt-utt-end',
      roomName: 'voice-stt-utt-end',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    // A word-bearing final without speech_final, then Deepgram's UtteranceEnd (no words, no timing), twice.
    stt.emit({ text: 'hello', isFinal: true, speechEndedAgoMs: 120 });
    stt.emit({ text: '', isFinal: true, speechFinal: true });
    stt.emit({ text: '', isFinal: true, speechFinal: true });
    await until(() => {
      expect(lines.some((line) => line.msg === 'voice STT final')).toBe(true);
    });
    const finals = lines.filter((line) => line.msg === 'voice STT final');
    expect(finals).toHaveLength(1);
    const ms = (finals[0]!.obj as Record<string, number>)['voice.stt_final_ms'];
    expect(ms).toBeGreaterThanOrEqual(120);
    expect(ms).toBeLessThan(170);
    await runtime.endSession('stt-utt-end', 'test');
  });

  it('runs a full turn: publishes inbound.message and speaks TTS frames', async () => {
    const llm = new FakeStreamProvider([
      [
        { type: 'text_delta', text: 'Hi there. ' },
        { type: 'message_end', content: 'Hi there.', usage, provenance },
      ],
    ]);
    const { runtime, events, stt, transport } = makeRuntime({ llm, tts: new SlowTtsProvider(3, 1) });

    await runtime.startSession({
      sessionId: 's1',
      conversationId: 'voice:s1',
      roomName: 'voice-s1',
      agentToken: 'tok',
      caller: principalCaller(),
    });

    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s1');

    const inbound = events.find(e => e.type === 'inbound.message');
    expect(inbound).toBeDefined();
    expect((inbound as { payload: { channelId: string; content: string } }).payload.channelId).toBe('voice');
    expect((inbound as { payload: { content: string } }).payload.content).toBe('hello curia');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });

  it('barge-in cancels in-flight TTS and aborts the turn', async () => {
    // Two-sentence reply; the holding TTS below keeps the first playing for the barge-in.
    const llm = new FakeStreamProvider(
      [
        [
          { type: 'text_delta', text: 'This is a fairly long spoken answer. ' },
          { type: 'text_delta', text: 'It keeps going for a while longer. ' },
          { type: 'message_end', content: 'This is a fairly long spoken answer. It keeps going for a while longer.', usage, provenance },
        ],
      ],
      3,
    );
    // Holds the reply after its first frame, so it is still playing at the barge-in.
    // After the barge-in it ignores the cancel and yields five more frames, so only
    // the runtime's abort check keeps them off the line.
    const tts = new HoldingTtsProvider({ framesAfterHold: 5 });
    const { runtime, stt, transport } = makeRuntime({ llm, tts });

    await runtime.startSession({
      sessionId: 's2',
      conversationId: 'voice:s2',
      roomName: 'voice-s2',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'tell me a long story', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(transport);
    const framesBeforeBargeIn = transport.publishedFrames.length;

    // Principal interrupts (interim transcript while assistant is talking).
    // Must clear the confidence/length gate (min 3 chars).
    stt.emit({ text: 'actually wait', isFinal: false, confidence: 0.9 });

    await runtime.awaitIdle('s2');
    // TTS was cancelled for the in-flight stream...
    expect(tts.cancelled.size).toBeGreaterThan(0);
    // ...the frames it yielded after the barge-in never reached the caller...
    expect(transport.publishedFrames).toHaveLength(framesBeforeBargeIn);
    // ...and every synthesis has returned, so nothing is left that could publish.
    expect(tts.open).toBe(0);
    expect(tts.requests).toHaveLength(1);
  });

  it('barges in on a local interim that reports no confidence', async () => {
    const llm = new FakeStreamProvider(
      [[
        { type: 'text_delta', text: 'This is a fairly long spoken answer. ' },
        { type: 'message_end', content: 'This is a fairly long spoken answer.', usage, provenance },
      ]],
      3,
    );
    const tts = new HoldingTtsProvider();
    const { runtime, stt, transport } = makeRuntime({ llm, tts });
    await runtime.startSession({
      sessionId: 'local-barge',
      conversationId: 'voice:local-barge',
      roomName: 'voice-local-barge',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'tell me a long story', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(transport);
    // The recorded local sequence: an interim with no confidence score.
    stt.emit({ text: 'call priya', isFinal: false });
    await runtime.awaitIdle('local-barge');
    expect(tts.cancelled.size).toBeGreaterThan(0);
    await runtime.endSession('local-barge', 'test');
  });

  it('ignores low-confidence / tiny interim transcripts for barge-in (echo guard)', async () => {
    const llm = new FakeStreamProvider(
      [
        [
          { type: 'text_delta', text: 'Speaking for a while. ' },
          { type: 'message_end', content: 'Speaking for a while.', usage, provenance },
        ],
      ],
      2,
    );
    // Holds the reply, so the interims below land while Curia is still talking.
    const tts = new HoldingTtsProvider();
    const { runtime, stt, transport } = makeRuntime({ llm, tts });

    await runtime.startSession({
      sessionId: 's-echo',
      conversationId: 'voice:s-echo',
      roomName: 'voice-s-echo',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'say something', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(transport);

    // Tiny + low-confidence interims must NOT cancel the assistant. Barge-in runs
    // synchronously inside the transcript handler, so there is nothing to wait for.
    stt.emit({ text: 'hi', isFinal: false, confidence: 0.9 }); // too short
    stt.emit({ text: 'hello there', isFinal: false, confidence: 0.1 }); // too low confidence
    expect(tts.cancelled.size).toBe(0);

    tts.release();
    await runtime.awaitIdle('s-echo');
    expect(tts.cancelled.size).toBe(0);
  });

  it('ends the session when the audio transport closes (ungraceful hangup)', async () => {
    const llm = new FakeStreamProvider([[{ type: 'message_end', content: 'ok', usage, provenance }]]);
    const deleteRoom = vi.fn(async () => {});
    const { runtime, events, transport } = makeRuntime({ llm, deleteRoom });

    await runtime.startSession({
      sessionId: 's-close',
      conversationId: 'voice:s-close',
      roomName: 'voice-s-close',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    expect(runtime.activeSessionCount).toBe(1);

    transport.emitClose('principal_disconnected');
    // The close fires a void endSession; its last step publishes the ended event.
    await until(() => expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1));

    expect(runtime.activeSessionCount).toBe(0);
    expect(transport.disconnectCount).toBe(1);
    expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1);
    expect(deleteRoom).toHaveBeenCalledWith('voice-s-close');
  });

  it('endSession disconnects transport and publishes voice.session.ended once', async () => {
    const llm = new FakeStreamProvider([[{ type: 'message_end', content: 'ok', usage, provenance }]]);
    const { runtime, events, transport } = makeRuntime({ llm });

    await runtime.startSession({
      sessionId: 's3',
      conversationId: 'voice:s3',
      roomName: 'voice-s3',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    expect(runtime.activeSessionCount).toBe(1);

    const ended = await runtime.endSession('s3', 'console_hangup');
    expect(ended).not.toBeNull();
    expect(transport.disconnectCount).toBe(1);
    expect(runtime.activeSessionCount).toBe(0);
    expect(events.filter(e => e.type === 'voice.session.ended').length).toBe(1);

    // Second end is a no-op for the ended event (store returns null).
    const again = await runtime.endSession('s3', 'console_hangup');
    expect(again).toBeNull();
    expect(events.filter(e => e.type === 'voice.session.ended').length).toBe(1);
  });

  it('ends the live-turn grants of work handed off on the call when it ends (#2495)', async () => {
    const llm = new FakeStreamProvider([[{ type: 'message_end', content: 'ok', usage, provenance }]]);
    const { runtime } = makeRuntime({ llm });
    await runtime.startSession({
      sessionId: 's-grant',
      conversationId: 'voice:s-grant',
      roomName: 'voice-s-grant',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    const onCall = issueLiveTurnGrant({ voiceSessionId: 's-grant', ttlMs: 60_000 });
    const otherCall = issueLiveTurnGrant({ voiceSessionId: 's-other', ttlMs: 60_000 });
    await runtime.endSession('s-grant', 'console_hangup');
    expect(isLiveTurnGrantActive(onCall.id)).toBe(false);
    expect(isLiveTurnGrantActive(otherCall.id)).toBe(true);
    otherCall.revoke();
  });

  it('keeps turnStats and the bridge\'s remote_hangup reason when the hangup paths race (#2379)', async () => {
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    // Holds disconnect open, as the Signal transport does while pacat exits.
    let releaseDisconnect!: () => void;
    const disconnectGate = new Promise<void>(resolve => {
      releaseDisconnect = resolve;
    });
    class SlowDisconnectTransport extends FakeAudioTransport {
      parked = false;
      override async disconnect(): Promise<void> {
        this.parked = true;
        await disconnectGate;
        await super.disconnect();
      }
    }
    const transport = new SlowDisconnectTransport();
    const { store, endReasons } = fakeStore();
    const { runtime, events, stt } = makeRuntime({ llm, transport, store, tts: new SlowTtsProvider(2, 1) });

    await runtime.startSession({
      sessionId: 's-race',
      conversationId: 'voice:s-race',
      roomName: 'voice-s-race',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-race');

    // SignalCallBridge.handleEnded: notifyRemoteHangup() fires onClose, which starts
    // ending the session and parks in disconnect; then it calls endSession itself.
    // The close's end runs synchronously into the parked disconnect, so the order
    // is fixed without waiting: the transport close starts the end, endSession joins it.
    transport.emitClose('principal_disconnected');
    expect(transport.parked).toBe(true);
    const remote = runtime.endSession('s-race', 'remote_hangup');
    releaseDisconnect();
    // Resolves after the store write and the (awaited) ended-event delivery.
    const record = await remote;

    // The explicit hangup reason wins over the transport close, as it did before.
    expect(endReasons).toEqual(['remote_hangup']);
    expect(record?.endReason).toBe('remote_hangup');
    expect(endedTurnStats(events)).toEqual({ utterances: 1, turns: 1, bargeInCancels: 0, joinedUtterances: 0, unbackedCompletionClaims: 0 });
  });

  // #2428: "Done, boss" two seconds after "please send it", with no tool call.
  it('counts a "done" reply only in a turn that called no tool', async () => {
    const llm = new FakeStreamProvider([
      replyScript('Done, boss. I will let you know if she replies.'),
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'async-offramp', input: { brief: 'x', mode: 'now' } }], usage, provenance }],
      replyScript("Done. I've sent it."),
    ]);
    const { runtime, events, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      invokeTool: async () => ({ content: '{"completed":true,"sent":["signal-send"]}' }),
    });
    await runtime.startSession({
      sessionId: 's-claim',
      conversationId: 'voice:s-claim',
      roomName: 'voice-s-claim',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'please send it', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-claim');
    stt.emit({ text: 'send her a message', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-claim');
    await runtime.endSession('s-claim', 'remote_hangup');
    expect(endedTurnStats(events)).toMatchObject({ turns: 2, unbackedCompletionClaims: 1 });
  });

  it('joins an endSession fired from inside teardown instead of racing it (#2379)', async () => {
    const llm = new FakeStreamProvider([replyScript('This is a long answer that keeps going.')], 3);
    let reenter: (() => void) | null = null;
    // tts.cancel runs in teardown's synchronous prefix; a provider error path
    // that ends the session from there must not publish an event without stats.
    // The reply holds, so a TTS stream is still live for teardown to cancel.
    class ReentrantTts extends HoldingTtsProvider {
      override cancel(streamId: string): void {
        super.cancel(streamId);
        reenter?.();
      }
    }
    const { store, endReasons } = fakeStore();
    const { runtime, events, stt, transport } = makeRuntime({ llm, store, tts: new ReentrantTts() });
    await runtime.startSession({
      sessionId: 's-reenter',
      conversationId: 'voice:s-reenter',
      roomName: 'voice-s-reenter',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'tell me a story', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(transport);

    let inner: Promise<unknown> | null = null;
    reenter = () => {
      reenter = null;
      inner = runtime.endSession('s-reenter', 'tts_error');
    };
    await runtime.endSession('s-reenter', 'console_hangup');
    expect(inner).not.toBeNull();
    await inner;

    expect(endReasons).toEqual(['console_hangup']);
    expect(endedTurnStats(events)).toMatchObject({ utterances: 1 });
  });

  it('persists the end even when teardown throws (#2379)', async () => {
    const llm = new FakeStreamProvider([]);
    const { store, endReasons } = fakeStore();
    const { runtime, events } = makeRuntime({ llm, store });
    await runtime.startSession({
      sessionId: 's-teardown-fail',
      conversationId: 'voice:s-teardown-fail',
      roomName: 'voice-s-teardown-fail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    vi.spyOn(runtime as unknown as { teardownSession: () => Promise<void> }, 'teardownSession')
      .mockRejectedValue(new Error('boom'));

    const record = await runtime.endSession('s-teardown-fail', 'console_hangup');

    expect(record).not.toBeNull();
    expect(endReasons).toEqual(['console_hangup']);
    expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1);
    // The entry is gone: a later call goes straight to the (deduping) store.
    expect(await runtime.endSession('s-teardown-fail', 'console_hangup')).toBeNull();
  });

  it('endSession resolves (not rejects) when the store write fails', async () => {
    const llm = new FakeStreamProvider([[{ type: 'message_end', content: 'ok', usage, provenance }]]);
    // endSession() is fired-and-forgotten (`void this.endSession(...)`) from
    // stt.onError / transport.onClose, so a throwing store write would surface as
    // an unhandled rejection and crash the process. It must be swallowed + logged.
    const store = {
      async endSession() {
        throw new Error('db down');
      },
    } as unknown as VoiceSessionStore;
    const { runtime, transport } = makeRuntime({ llm, store });

    await runtime.startSession({
      sessionId: 's5',
      conversationId: 'voice:s5',
      roomName: 'voice-s5',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    await expect(runtime.endSession('s5', 'stt_error')).resolves.toBeNull();
    // Transport teardown still ran before the failing store write.
    expect(transport.disconnectCount).toBe(1);
    expect(runtime.activeSessionCount).toBe(0);
  });

  it('ends the session with tts_error after repeated TTS synthesis failures (#1556)', async () => {
    const llm = new FakeStreamProvider([
      replyScript('First reply.'),
      replyScript('Second reply.'),
      replyScript('Third reply.'),
    ]);
    const tts = new FailingTtsProvider();
    const { store, endReasons } = fakeStore();
    const deleteRoom = vi.fn(async () => {});
    const { runtime, events, stt, transport } = makeRuntime({ llm, tts, store, deleteRoom });

    await runtime.startSession({
      sessionId: 's-tts-fail',
      conversationId: 'voice:s-tts-fail',
      roomName: 'voice-s-tts-fail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'one', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-fail');
    expect(runtime.activeSessionCount).toBe(1);

    stt.emit({ text: 'two', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-fail');
    expect(runtime.activeSessionCount).toBe(1);

    stt.emit({ text: 'three', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-fail');
    // void endSession from the third failure; its last step publishes the ended event.
    await until(() => expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1));

    expect(tts.failures.length).toBeGreaterThanOrEqual(3);
    expect(runtime.activeSessionCount).toBe(0);
    expect(transport.disconnectCount).toBe(1);
    expect(endReasons).toEqual(['tts_error']);
    const ended = events.filter(e => e.type === 'voice.session.ended');
    expect(ended).toHaveLength(1);
    expect((ended[0] as { payload: { reason: string } }).payload.reason).toBe('tts_error');
    expect(deleteRoom).toHaveBeenCalledWith('voice-s-tts-fail');
  });

  it('does not tear down on a single transient TTS failure (#1556)', async () => {
    const llm = new FakeStreamProvider([
      replyScript('First reply.'),
      replyScript('Second reply.'),
    ]);
    const tts = new FlakyThenOkTtsProvider(1);
    const { runtime, events, stt, transport } = makeRuntime({ llm, tts });

    await runtime.startSession({
      sessionId: 's-tts-blip',
      conversationId: 'voice:s-tts-blip',
      roomName: 'voice-s-tts-blip',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'one', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-blip');
    stt.emit({ text: 'two', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-blip');
    // No wait needed: a TTS teardown calls endSession inside the turn, and that
    // drops the session from the active map synchronously.

    expect(tts.failures).toBe(1);
    expect(tts.successes).toBe(1);
    expect(runtime.activeSessionCount).toBe(1);
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
    expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(0);
  });

  it('ends immediately on a hard TTS auth/voice-id failure (#1556)', async () => {
    const llm = new FakeStreamProvider([replyScript('Hello.')]);
    const tts = new FailingTtsProvider(new TtsHttpError(401, 'Cartesia TTS request failed with HTTP 401'));
    const { store, endReasons } = fakeStore();
    const { runtime, events, stt } = makeRuntime({ llm, tts, store });

    await runtime.startSession({
      sessionId: 's-tts-hard',
      conversationId: 'voice:s-tts-hard',
      roomName: 'voice-s-tts-hard',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'hello', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-tts-hard');
    // void endSession from the failure; its last step publishes the ended event.
    await until(() => expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1));

    expect(tts.failures).toHaveLength(1);
    expect(runtime.activeSessionCount).toBe(0);
    expect(endReasons).toEqual(['tts_error']);
    expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(1);
  });

  it('does not count transport publish failures as TTS synthesis failures (#1556)', async () => {
    const llm = new FakeStreamProvider([
      replyScript('First reply.'),
      replyScript('Second reply.'),
      replyScript('Third reply.'),
    ]);
    // Healthy TTS — every synthesize succeeds. Transport publish throws every time.
    class ThrowingPublishTransport extends FakeAudioTransport {
      override async publishAudio(): Promise<void> {
        throw new Error('livekit publish failed');
      }
    }
    const transport = new ThrowingPublishTransport();
    const { store, endReasons } = fakeStore();
    const { runtime, events, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      transport,
      store,
    });

    await runtime.startSession({
      sessionId: 's-pub-fail',
      conversationId: 'voice:s-pub-fail',
      roomName: 'voice-s-pub-fail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    for (const utter of ['one', 'two', 'three'] as const) {
      stt.emit({ text: utter, isFinal: true, speechFinal: true });
      await runtime.awaitIdle('s-pub-fail');
    }
    // No wait needed: a tts_error teardown would have dropped the session from
    // the active map synchronously, inside the turn.

    // Three publish-failed turns must not escalate to tts_error.
    expect(runtime.activeSessionCount).toBe(1);
    expect(endReasons).toEqual([]);
    expect(events.filter(e => e.type === 'voice.session.ended')).toHaveLength(0);
  });

  it('invokes tools during a voice turn via the runner tool loop', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'lookup', input: {} }], usage, provenance }],
      [{ type: 'text_delta', text: 'Found it. ' }, { type: 'message_end', content: 'Found it.', usage, provenance }],
    ]);
    const invokeTool = vi.fn(async () => ({ content: 'result' }));
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), invokeTool });

    await runtime.startSession({
      sessionId: 's4',
      conversationId: 'voice:s4',
      roomName: 'voice-s4',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'look something up', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s4');

    expect(invokeTool).toHaveBeenCalledOnce();
  });

  it('barge-in during a hung tool unwinds without waiting for it and drops the late result (#2265)', async () => {
    const lateResult = 'LATE_SECRET_RESULT_should_not_leak';
    let releaseTool: (result: { content: string }) => void = () => {};
    const gate = new Promise<{ content: string }>((resolve) => {
      releaseTool = resolve;
    });
    let toolSettled = false;
    const invokeTool = vi.fn(() => gate.then((result) => {
      toolSettled = true;
      return result;
    }));
    const info = vi.fn();
    const spyLogger = {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => spyLogger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'lookup', input: {} }], usage, provenance }],
      replyScript('Moving on.'),
    ]);
    const wm = WorkingMemory.createInMemory();
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      invokeTool,
      workingMemory: wm,
      logger: spyLogger,
    });

    await runtime.startSession({
      sessionId: 'tool-barge',
      conversationId: 'voice:tool-barge',
      roomName: 'voice-tool-barge',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'look this up', isFinal: true, speechFinal: true });
    await until(() => {
      expect(invokeTool).toHaveBeenCalledOnce();
    });

    stt.emit({ text: 'never mind the lookup', isFinal: true, speechFinal: true, confidence: 0.95 });
    // The tool is released only further down, so a follow-up turn that waited on
    // it would never reach the model and the session would never go idle. That,
    // not a wall-clock bound, is the proof (#2265).
    await until(() => {
      const followUp = llm.seenMessages.findIndex((msgs) =>
        msgs.some((m) => m.content === 'never mind the lookup'),
      );
      expect(followUp).toBeGreaterThan(0);
    });
    expect(toolSettled).toBe(false);

    await runtime.awaitIdle('tool-barge');
    expect(toolSettled).toBe(false);
    const streamsBeforeLateResult = llm.streamStartedAt.length;
    expect(JSON.stringify(llm.seenMessages)).toContain('never mind the lookup');

    releaseTool({ content: lateResult });
    await until(() => {
      const discarded = info.mock.calls.filter((call) => call[1] === 'voice tool result discarded after barge-in');
      expect(discarded).toHaveLength(1);
      expect(discarded[0]![0]).toMatchObject({ tool: 'lookup', toolCallId: 'c1' });
    });
    expect(toolSettled).toBe(true);
    expect(llm.streamStartedAt).toHaveLength(streamsBeforeLateResult);

    const flat = JSON.stringify(llm.seenMessages);
    expect(flat).not.toContain(lateResult);
    expect(flat).not.toContain(ABORTED_TOOL_RESULT);
    const stored = await wm.getHistory('voice:tool-barge', 'coordinator', { raw: true });
    const storedFlat = JSON.stringify(stored);
    expect(storedFlat).not.toContain(lateResult);
    expect(storedFlat).not.toContain(ABORTED_TOOL_RESULT);
  });

  it("hands the tool bridge the turn's inbound.message id, the parent of its tool audit (#1968)", async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'lookup', input: {} }], usage, provenance }],
      [{ type: 'text_delta', text: 'Found it. ' }, { type: 'message_end', content: 'Found it.', usage, provenance }],
    ]);
    const invokeTool = vi.fn<VoiceToolBridge['invokeTool']>(async () => ({ content: 'result' }));
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      bridge: { resolveVoiceTools: () => [], invokeTool },
    });

    await runtime.startSession({
      sessionId: 's-audit',
      conversationId: 'voice:s-audit',
      roomName: 'voice-s-audit',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'look something up', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-audit');

    const inbound = events.find(e => e.type === 'inbound.message');
    expect(inbound).toBeDefined();
    expect(invokeTool).toHaveBeenCalledOnce();
    expect(invokeTool.mock.calls[0]![1].turnEventId).toBe(inbound!.id);
  });

  it('withholds the inbound.message id when its publish failed, so tool audit never parents on a missing row', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'lookup', input: {} }], usage, provenance }],
      [{ type: 'text_delta', text: 'Found it. ' }, { type: 'message_end', content: 'Found it.', usage, provenance }],
    ]);
    const invokeTool = vi.fn<VoiceToolBridge['invokeTool']>(async () => ({ content: 'result' }));
    const { runtime, stt, bus } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      bridge: { resolveVoiceTools: () => [], invokeTool },
    });
    // The audit write-ahead failing is the only way publish() rejects here.
    const publish = bus.publish.bind(bus);
    vi.spyOn(bus, 'publish').mockImplementation(async (layer, event) => {
      if (event.type === 'inbound.message') throw new Error('audit write failed');
      return publish(layer, event);
    });

    await runtime.startSession({
      sessionId: 's-audit-fail',
      conversationId: 'voice:s-audit-fail',
      roomName: 'voice-s-audit-fail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'look something up', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-audit-fail');

    expect(invokeTool).toHaveBeenCalledOnce();
    expect(invokeTool.mock.calls[0]![1].turnEventId).toBeUndefined();
  });
});

describe('VoiceRuntime brain/context parity (#1551)', () => {
  const reply = (text: string): LLMStreamEvent[] => [
    { type: 'text_delta', text: `${text} ` },
    { type: 'message_end', content: text, usage, provenance },
  ];

  /** Plain-string contents of a message list (voice turns never build block-array content here). */
  const textContents = (msgs: Message[]): string[] =>
    msgs.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

  async function start(runtime: VoiceRuntime, id: string): Promise<void> {
    await runtime.startSession({
      sessionId: id,
      conversationId: `voice:${id}`,
      roomName: `voice-${id}`,
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
  }

  it('assembles the spoken-turn system prompt: identity, brevity, honesty, delegation + roster, time', async () => {
    const llm = new FakeStreamProvider([reply('Hello.')]);
    const bridge: VoiceToolBridge = {
      resolveVoiceTools: () => [],
      invokeTool: async () => ({ content: 'ok' }),
      identityBlock: () => '## Identity & Communication Contract\nYou are Vera, Chief of Staff.',
      specialistRoster: () => '- @calendar: Manages the calendar\n- @contacts: Contact intelligence',
    };
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      timezone: 'America/Toronto',
      bridge,
    });
    await start(runtime, 'sp1');
    stt.emit({ text: 'what is on my calendar tomorrow', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('sp1');

    const messages = llm.seenMessages[0]!;
    expect(messages[0]!.role).toBe('system');
    const systemText = systemTextOf(messages);
    // Persona/identity parity with the coordinator preamble.
    expect(systemText).toContain('You are Vera, Chief of Staff.');
    // Spoken brevity policy still applies with fuller context enabled.
    expect(systemText).toContain(VOICE_SYSTEM_ADDENDUM);
    // Honest-negative policy: failed checks are never narrated as empty results.
    expect(systemText).toContain(VOICE_TOOL_RESULT_POLICY);
    // Delegation guidance + roster so specialist domains are reachable from voice.
    expect(systemText).toContain(VOICE_DELEGATION_GUIDANCE);
    expect(systemText).toContain('## Available Specialists');
    expect(systemText).toContain('- @calendar: Manages the calendar');
    // Same date/timezone grounding the coordinator gets; dynamic block last so
    // the static prefix stays provider-cacheable.
    expect(systemText).toContain('## Current Date & Time');
    expect(systemText).toContain('Timezone: America/Toronto');
    expect(systemText.indexOf('## Current Date & Time'))
      .toBeGreaterThan(systemText.indexOf('## Available Specialists'));
    // The utterance is the final message, exactly once.
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'what is on my calendar tomorrow' });
    expect(messages.filter(m => m.content === 'what is on my calendar tomorrow')).toHaveLength(1);
  });

  it('degrades to the slim prompt when no bridge context or timezone is configured', async () => {
    const llm = new FakeStreamProvider([reply('Hi.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1) });
    await start(runtime, 'sp2');
    stt.emit({ text: 'hello', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('sp2');

    const system = llm.seenMessages[0]![0]!;
    expect(system.content).toBe(SLIM_VOICE_PROMPT);
  });

  it('omits a throwing identity block and still runs the turn', async () => {
    const llm = new FakeStreamProvider([reply('Still here.')]);
    const bridge: VoiceToolBridge = {
      resolveVoiceTools: () => [],
      invokeTool: async () => ({ content: 'ok' }),
      identityBlock: () => {
        throw new Error('identity compile failed');
      },
      specialistRoster: () => '- @calendar: Manages the calendar',
    };
    const { runtime, stt, transport } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), bridge });
    await start(runtime, 'sp3');
    stt.emit({ text: 'are you there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('sp3');

    const system = llm.seenMessages[0]![0]!;
    expect(system.content).toContain(VOICE_SYSTEM_ADDENDUM);
    expect(system.content).toContain('## Available Specialists');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });

  it('sources spoken-turn context from working_memory, including turns persisted before this process', async () => {
    const wm = WorkingMemory.createInMemory();
    // The summary row compaction leaves; it changes at each compaction, so it must
    // not join the base cached block (#2831).
    await wm.addTurn('voice:wm1', 'coordinator', { role: 'system', content: '[Conversation summary]\nEarlier: the offsite.' });
    // Turns persisted mid-call by a previous process — must not be silently dropped.
    await wm.addTurn('voice:wm1', 'coordinator', { role: 'user', content: 'remember the budget is 50k' });
    await wm.addTurn('voice:wm1', 'coordinator', { role: 'assistant', content: 'Noted: the budget is 50k.' });

    const llm = new FakeStreamProvider([reply('It is 50k.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await start(runtime, 'wm1');
    stt.emit({ text: 'what was the budget again', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm1');

    const messages = llm.seenMessages[0]!;
    const contents = textContents(messages);
    expect(contents).toContain('remember the budget is 50k');
    expect(contents).toContain('Noted: the budget is 50k.');
    // Current utterance appended exactly once, as the last message.
    expect(messages[messages.length - 1]!.content).toBe('what was the budget again');
    expect(contents.filter(c => c === 'what was the budget again')).toHaveLength(1);
    const summary = messages.find(m => m.content === '[Conversation summary]\nEarlier: the offsite.');
    expect(summary?.cacheSegment).toBe('extended');
    expect(messages[0]!.cacheSegment).toBeUndefined();
  });

  it('keeps console history and spoken-turn context single-sourced across turns', async () => {
    const wm = WorkingMemory.createInMemory();
    const llm = new FakeStreamProvider([reply('Hi there.'), reply('Yes, still here.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await start(runtime, 'wm2');

    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm2');
    stt.emit({ text: 'still with me', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm2');

    // Turn 2's LLM context contains turn 1 as reloaded from the store.
    const second = llm.seenMessages[1]!;
    const contents = textContents(second);
    expect(contents).toContain('hello curia');
    expect(contents).toContain('Hi there.');
    expect(second[second.length - 1]!.content).toBe('still with me');

    // The store holds exactly what the console history endpoint would read.
    const history = await wm.getHistory('voice:wm2', 'coordinator');
    expect(history).toEqual([
      { role: 'user', content: 'hello curia' },
      { role: 'assistant', content: 'Hi there.' },
      { role: 'user', content: 'still with me' },
      { role: 'assistant', content: 'Yes, still here.' },
    ]);
  });

  it('starts the spoken reply without waiting for a hanging summarizer (#2266)', async () => {
    let releaseSummarizer: (response: LLMResponse) => void = () => {};
    let summarizerResolved = false;
    const summarizerHung = new Promise<LLMResponse>(resolve => {
      releaseSummarizer = resolve;
    });
    const summarizer: LLMProvider = {
      id: 'summarizer',
      chat: vi.fn(() => summarizerHung.then(response => {
        summarizerResolved = true;
        return response;
      })),
    };

    const queryHandler = (sql: string): { rows: unknown[] } => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT COUNT(*) AS n')) return { rows: [{ n: '2', chars: '1000000' }] };
      if (normalized.startsWith('SELECT id, role, content, created_at')) {
        return {
          rows: [{
            id: '00000000-0000-0000-0000-000000000001',
            role: 'user',
            content: 'earlier turn',
            created_at: new Date('2026-01-01T12:00:00Z'),
            actions: null,
          }, {
            id: '00000000-0000-0000-0000-000000000002',
            role: 'user',
            content: 'latest turn',
            created_at: new Date('2026-01-01T12:00:10Z'),
            actions: null,
          }],
        };
      }
      if (normalized.startsWith('SELECT created_at')) {
        return { rows: [{ created_at: new Date('2026-01-01T12:00:10Z') }] };
      }
      return { rows: [] };
    };
    const pool = {
      query: vi.fn().mockImplementation((sql: string) => Promise.resolve(queryHandler(sql))),
      connect: vi.fn().mockImplementation(() => Promise.resolve({
        query: vi.fn().mockImplementation((sql: string) => Promise.resolve(queryHandler(sql))),
        release: vi.fn(),
      })),
    } as unknown as DbPool;
    const memoryLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const wm = WorkingMemory.createWithPostgres(
      pool,
      memoryLogger as never,
      { triggerTokens: 2, keepTokens: 1, maxActiveRows: 200, provider: summarizer, model: 'claude-3-5-haiku-20241022' },
    );

    const llm = new FakeStreamProvider([reply('On my way.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
    });

    try {
      await start(runtime, 'sum1');
      stt.emit({ text: 'what is next', isFinal: true, speechFinal: true });

      // The summarizer is released only in `finally`, so a reply that waited on it
      // would never go idle: the test would time out here rather than pass.
      await runtime.awaitIdle('sum1');
      expect(transport.publishedFrames.length).toBeGreaterThan(0);
      expect(llm.seenMessages.length).toBeGreaterThan(0);
      await until(() => expect(summarizer.chat).toHaveBeenCalled());
      expect(summarizerResolved).toBe(false);
    } finally {
      releaseSummarizer({ type: 'text', content: 'summary of earlier turns', usage, provenance });
      await until(() => {
        const completes = memoryLogger.info.mock.calls.filter(
          call => call[1] === 'working_memory: summarization complete',
        );
        expect(completes.length).toBeGreaterThan(0);
      });
    }
  });

  it('survives a throwing roster provider and an invalid timezone (slimmer prompt, turn completes)', async () => {
    const llm = new FakeStreamProvider([reply('Still speaking.')]);
    const bridge: VoiceToolBridge = {
      resolveVoiceTools: () => [],
      invokeTool: async () => ({ content: 'ok' }),
      identityBlock: () => '## Identity & Communication Contract\nYou are Vera, Chief of Staff.',
      specialistRoster: () => {
        throw new Error('registry down');
      },
    };
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      timezone: 'Not/AZone',
      bridge,
    });
    await start(runtime, 'sp4');
    stt.emit({ text: 'are you still there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('sp4');

    const systemText = systemTextOf(llm.seenMessages[0]!);
    // Healthy blocks still apply; the failing ones are omitted, not fatal.
    expect(systemText).toContain(VOICE_SYSTEM_ADDENDUM);
    expect(systemText).toContain('You are Vera, Chief of Staff.');
    expect(systemText).not.toContain('## Available Specialists');
    expect(systemText).not.toContain('## Current Date & Time');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });

  it('prefers in-process history when the store reads back empty after failed writes', async () => {
    // addTurn fails warn-only, so a clean read returns [] while session.history
    // still holds the conversation — the turn must not go amnesiac.
    const failingWrites = {
      addTurn: vi.fn(async () => {
        throw new Error('insert failed');
      }),
      getHistory: vi.fn(async () => []),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('First answer.'), reply('Second answer.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: failingWrites });
    await start(runtime, 'wm4');

    stt.emit({ text: 'first question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm4');
    stt.emit({ text: 'second question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm4');

    const second = llm.seenMessages[1]!;
    const contents = textContents(second);
    expect(contents).toContain('first question');
    expect(contents).toContain('First answer.');
    expect(second[second.length - 1]!.content).toBe('second question');
  });

  it('reads a call longer than 20 rows that has no summary yet in full (#2877)', async () => {
    // Summarization now triggers on tokens or 200 rows, so a 24-row call has no summary.
    // Its first rows (e.g. a decision made at the start) must still reach the turn.
    const saved = Array.from({ length: 24 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `row ${i + 1}`,
    }));
    const wm = {
      addTurn: vi.fn(async () => {}),
      getHistory: vi.fn(async (_c: string, _a: string, opts?: { maxTurns?: number }) =>
        opts?.maxTurns ? saved.slice(-opts.maxTurns) : saved),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('Answer.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await start(runtime, 'wm-long');

    stt.emit({ text: 'what did we decide?', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm-long');

    const contents = textContents(llm.seenMessages[0]!);
    expect(contents).toContain('row 1');
    expect(contents).toContain('row 24');
  });

  it('falls back to in-process history when the working_memory read exceeds the voice deadline', async () => {
    const stalled = {
      addTurn: vi.fn(async () => {}),
      // Never settles — only the deadline can unblock the turn.
      getHistory: vi.fn(() => new Promise(() => {})),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('First answer.'), reply('Second answer.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: stalled,
      historyReadTimeoutMs: 40,
    });
    await start(runtime, 'wm5');

    stt.emit({ text: 'first question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm5');
    stt.emit({ text: 'second question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm5');

    // Both turns completed despite the stalled store...
    expect(events.filter(e => e.type === 'inbound.message')).toHaveLength(2);
    // ...and turn 2 still carried turn 1 via the in-process fallback.
    const second = llm.seenMessages[1]!;
    const contents = textContents(second);
    expect(contents).toContain('first question');
    expect(contents).toContain('First answer.');
    expect(second[second.length - 1]!.content).toBe('second question');
  });

  it('falls back to in-process history when the working_memory read fails', async () => {
    const failing = {
      addTurn: vi.fn(async () => {}),
      getHistory: vi.fn(async () => {
        throw new Error('db down');
      }),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('First answer.'), reply('Second answer.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: failing });
    await start(runtime, 'wm3');

    stt.emit({ text: 'first question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm3');
    stt.emit({ text: 'second question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('wm3');

    // Both turns completed despite the failing store...
    expect(events.filter(e => e.type === 'inbound.message')).toHaveLength(2);
    // ...and turn 2 still carried turn 1 via the in-process fallback.
    const second = llm.seenMessages[1]!;
    const contents = textContents(second);
    expect(contents).toContain('first question');
    expect(contents).toContain('First answer.');
    expect(second[second.length - 1]!.content).toBe('second question');
  });

  it('reaches specialist-delegated domains: calendar-tomorrow flows through the delegate tool', async () => {
    const calendarEvents = JSON.stringify({
      events: [
        { title: 'Board meeting', start: '2026-07-27T09:00:00-04:00' },
        { title: 'Lunch with Dana', start: '2026-07-27T12:00:00-04:00' },
      ],
    });
    const spoken = 'You have the board meeting at nine and lunch with Dana at noon.';
    const llm = new FakeStreamProvider([
      [{
        type: 'tool_use',
        toolCalls: [{
          id: 'c1',
          name: 'delegate',
          input: { agent: 'calendar', task: "What is on the principal's calendar tomorrow?" },
        }],
        usage,
        provenance,
      }],
      reply(spoken),
    ]);
    const invokeTool = vi.fn(async () => ({ content: calendarEvents }));
    const wm = WorkingMemory.createInMemory();
    const bridge: VoiceToolBridge = {
      resolveVoiceTools: () => [{
        name: 'delegate',
        description: 'Delegate a task to a specialist agent',
        input_schema: { type: 'object', properties: {} },
      }],
      invokeTool,
      specialistRoster: () => "- @calendar: Manages the principal's calendar",
    };
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      timezone: 'America/Toronto',
      workingMemory: wm,
      bridge,
    });
    await start(runtime, 'cal1');
    stt.emit({ text: 'what is on my calendar tomorrow', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('cal1');

    // The turn had time grounding for "tomorrow" and the roster to know delegation exists.
    const systemText = systemTextOf(llm.seenMessages[0]!);
    expect(systemText).toContain('## Current Date & Time');
    expect(systemText).toContain("- @calendar: Manages the principal's calendar");

    // The delegate tool was invoked against the calendar specialist.
    expect(invokeTool).toHaveBeenCalledOnce();
    const [delegateCall] = invokeTool.mock.calls[0]! as unknown as [
      { name: string; input: { agent: string } },
      { conversationId: string; sessionId: string },
    ];
    expect(delegateCall.name).toBe('delegate');
    expect(delegateCall.input.agent).toBe('calendar');

    // The spoken answer reflects the delegated result and lands in the shared history.
    const history = await wm.getHistory('voice:cal1', 'coordinator');
    expect(history[history.length - 1]).toEqual({ role: 'assistant', content: spoken });
  });
});

describe('VoiceRuntime outbound-context bridge (#1594)', () => {
  const reply = (text: string): LLMStreamEvent[] => [
    { type: 'text_delta', text: `${text} ` },
    { type: 'message_end', content: text, usage, provenance },
  ];

  const signalAlertEntry: OutboundContextRow = {
    id: 'entry-signal-alert',
    conversationId: 'signal:ceo',
    channelId: 'signal',
    agentId: 'coordinator',
    contentPreview: 'Google security alert: new sign-in on your account.',
    expectedReply: null,
    delegationHint: null,
    metadata: { subject: 'security-alert' },
    createdAt: new Date(Date.now() - 2 * 60 * 1000),
    expiresAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
    released: false,
    recipientContactIds: null,
    recipientMessages: [],
  };

  /**
   * OutboundContextService stand-in that stubs getActive but uses the real
   * formatInjectionBlock (pure — pool is unused) so prompt assembly exercises
   * the same trailing-whitespace shape production does.
   */
  function fakeOutboundContext(opts: {
    entries?: OutboundContextRow[];
    getActive?: () => Promise<OutboundContextRow[]>;
  }): OutboundContextService {
    const entries = opts.entries ?? [];
    const real = new OutboundContextService(
      // formatInjectionBlock is pure; getActive is overridden below.
      { query: async () => ({ rows: [] }) } as never,
      logger,
    );
    real.getActive = opts.getActive ?? (async () => entries);
    return real;
  }

  it('buildVoiceSystemPrompt output is byte-identical when agendaBlock is absent or null', () => {
    const baseline = buildVoiceSystemPrompt({
      audience: { liveTurn: true },
      timeContextBlock: '## Current Date & Time\nTimezone: America/Toronto',
    });
    expect(buildVoiceSystemPrompt({
      audience: { liveTurn: true },
      timeContextBlock: '## Current Date & Time\nTimezone: America/Toronto',
      agendaBlock: null,
    })).toBe(baseline);
    expect(buildVoiceSystemPrompt({
      audience: { liveTurn: true },
      timeContextBlock: '## Current Date & Time\nTimezone: America/Toronto',
    })).toBe(baseline);
  });

  it('buildVoiceSystemPrompt puts agendaBlock immediately before the time block', () => {
    const prompt = buildVoiceSystemPrompt({
      outboundContextBlock: '[ACTIVE OUTBOUND CONTEXT]\nnote',
      agendaBlock: '## Meeting agendas\nQ3 review',
      timeContextBlock: '## Current Date & Time\nTimezone: America/Toronto',
      audience: { liveTurn: true },
    });
    const outboundAt = prompt.indexOf('[ACTIVE OUTBOUND CONTEXT');
    const agendaAt = prompt.indexOf('## Meeting agendas');
    const timeAt = prompt.indexOf('## Current Date & Time');
    expect(outboundAt).toBeGreaterThanOrEqual(0);
    expect(agendaAt).toBeGreaterThan(outboundAt);
    expect(timeAt).toBeGreaterThan(agendaAt);
  });

  it('buildVoiceSystemPrompt appends a real formatInjectionBlock before the time block', () => {
    const real = new OutboundContextService(
      { query: async () => ({ rows: [] }) } as never,
      logger,
    );
    const preamble = real.formatInjectionBlock([signalAlertEntry], '');
    expect(preamble).not.toBeNull();
    // Voice trims the trailing blank line left by originalContent === ''.
    const outboundContextBlock = preamble!.trimEnd();
    expect(outboundContextBlock.endsWith('---')).toBe(true);
    expect(outboundContextBlock).not.toMatch(/\n\n$/);

    const prompt = buildVoiceSystemPrompt({
      identityBlock: '## Identity\nYou are Vera.',
      outboundContextBlock,
      timeContextBlock: '## Current Date & Time\nTimezone: America/Toronto',
      audience: { liveTurn: true },
    });
    expect(prompt).toContain('[ACTIVE OUTBOUND CONTEXT');
    expect(prompt).toContain('entry_id (for delegate\'s outbound_entry_id or context-bridge-release: NOT a Nylas/email message id): entry-signal-alert');
    expect(prompt).toContain('via signal');
    expect(prompt).toContain('Google security alert: new sign-in on your account.');
    expect(prompt.indexOf('[ACTIVE OUTBOUND CONTEXT'))
      .toBeLessThan(prompt.indexOf('## Current Date & Time'));
    // Empty outbound → identical to the slim path without that section (still
    // includes shared date-resolve + async off-ramp — ADR-038 / #1614).
    expect(buildVoiceSystemPrompt({ audience: { liveTurn: true } })).toBe(SLIM_VOICE_PROMPT);
  });

  it('buildVoiceSystemPrompt composes the shared date-resolve guardrail', () => {
    const prompt = buildVoiceSystemPrompt({ audience: { liveTurn: true } });
    expect(prompt).toContain('date-resolve to verify');
    expect(prompt).toContain('### Date & time');
    expect(prompt.indexOf(VOICE_TOOL_RESULT_POLICY))
      .toBeLessThan(prompt.indexOf(DATE_RESOLVE_GUARDRAIL));
  });

  // The principal's calls have a follow-up task that does after-call work, so
  // they get the now-or-after section; anyone else keeps the after_call hand-off (#2922).
  it.each([
    [true, VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE, VOICE_ASYNC_OFFRAMP_GUIDANCE],
    [false, VOICE_ASYNC_OFFRAMP_GUIDANCE, VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE],
  ])('buildVoiceSystemPrompt picks the call-scope section by audience (liveTurn %s)', (liveTurn, used, unused) => {
    const prompt = buildVoiceSystemPrompt({ audience: { liveTurn } });
    expect(prompt).toContain(used);
    expect(prompt).not.toContain(unused);
    expect(prompt.indexOf(DATE_RESOLVE_GUARDRAIL)).toBeLessThan(prompt.indexOf(used));
  });

  it('buildVoiceSystemPrompt reflects a non-principal audience (#1598)', () => {
    const prompt = buildVoiceSystemPrompt({
      audience: { liveTurn: false, displayName: 'Alex Partner' },
    });
    expect(prompt).toContain('You are speaking to Alex Partner in a live voice call.');
    expect(prompt).toContain('They are not the principal');
    expect(prompt).not.toContain('You are speaking to the principal');
    expect(prompt).toContain(VOICE_SPOKEN_STYLE_ADDENDUM);
  });

  it('buildVoiceAudienceLine omits displayName with U+2028/U+2029 (#1874)', () => {
    for (const sep of ['\u2028', '\u2029']) {
      const line = buildVoiceAudienceLine({
        liveTurn: false,
        displayName: `Alex${sep}Partner`,
      });
      expect(line).toBe(buildVoiceAudienceLine({ liveTurn: false }));
      expect(line).toContain('a non-principal caller');
      expect(line).not.toContain(`Alex${sep}Partner`);
    }
  });

  it('buildVoiceSystemPrompt keeps the principal audience line for liveTurn callers', () => {
    const prompt = buildVoiceSystemPrompt({
      audience: { liveTurn: true, displayName: 'Joseph' },
    });
    expect(prompt).toContain(VOICE_SYSTEM_ADDENDUM);
    expect(prompt).toBe(SLIM_VOICE_PROMPT);
  });

  it('injects an active Signal outbound-context entry into the spoken-turn system prompt', async () => {
    const llm = new FakeStreamProvider([reply('Yes, I messaged you on Signal about the Google alert.')]);
    const outbound = fakeOutboundContext({ entries: [signalAlertEntry] });
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
    });

    await runtime.startSession({
      sessionId: 'oc1',
      conversationId: 'voice:oc1',
      roomName: 'voice-oc1',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'did you message me', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('oc1');

    const systemText = systemTextOf(llm.seenMessages[0]!);
    expect(systemText).toContain('[ACTIVE OUTBOUND CONTEXT');
    expect(systemText).toContain('entry_id (for delegate\'s outbound_entry_id or context-bridge-release: NOT a Nylas/email message id): entry-signal-alert');
    expect(systemText).toContain('via signal');
    expect(systemText).toContain('Google security alert: new sign-in on your account.');
    // Utterance stays a separate user message — not wrapped into the system block.
    expect(llm.seenMessages[0]![llm.seenMessages[0]!.length - 1]).toEqual({
      role: 'user',
      content: 'did you message me',
    });
    expect(systemText).not.toContain('did you message me');
  });

  it('does not inject outbound context for a non-principal (liveTurn=false) caller (#1598)', async () => {
    const llm = new FakeStreamProvider([reply('Hello.')]);
    const getActive = vi.fn(async () => [signalAlertEntry]);
    const outbound = fakeOutboundContext({ getActive });
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
    });

    await runtime.startSession({
      sessionId: 'oc-nonprincipal',
      conversationId: 'voice:oc-nonprincipal',
      roomName: 'voice-oc-nonprincipal',
      agentToken: 'tok',
      openingGreeting: false,
      caller: partnerCaller(),
    });
    stt.emit({ text: 'did you message me', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('oc-nonprincipal');

    expect(getActive).not.toHaveBeenCalled();
    // Every system message, so an outbound block in the uncached one fails this too (#2831).
    const systemText = systemTextOf(llm.seenMessages[0]!);
    expect(systemText).not.toContain('[ACTIVE OUTBOUND CONTEXT');
    expect(systemText).toContain('You are speaking to Alex Partner');
    expect(systemText).not.toContain('You are speaking to the principal');
  });

  it('leaves the system prompt unchanged when getActive returns no entries', async () => {
    const llm = new FakeStreamProvider([reply('Hi.')]);
    const getActive = vi.fn(async () => [] as OutboundContextRow[]);
    const outbound = fakeOutboundContext({ getActive });
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
    });

    await runtime.startSession({
      sessionId: 'oc2',
      conversationId: 'voice:oc2',
      roomName: 'voice-oc2',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('oc2');

    expect(getActive).toHaveBeenCalledOnce();
    const system = llm.seenMessages[0]![0]!;
    expect(system.content).toBe(SLIM_VOICE_PROMPT);
    expect(systemTextOf(llm.seenMessages[0]!)).not.toContain('[ACTIVE OUTBOUND CONTEXT');
  });

  it('still completes the turn when getActive throws', async () => {
    const llm = new FakeStreamProvider([reply('Still here.')]);
    const outbound = fakeOutboundContext({
      getActive: async () => {
        throw new Error('db down');
      },
    });
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
    });

    await runtime.startSession({
      sessionId: 'oc3',
      conversationId: 'voice:oc3',
      roomName: 'voice-oc3',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'are you there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('oc3');

    const system = llm.seenMessages[0]![0]!;
    expect(system.content).toBe(SLIM_VOICE_PROMPT);
    expect(systemTextOf(llm.seenMessages[0]!)).not.toContain('[ACTIVE OUTBOUND CONTEXT');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });

  it('skips injection and still speaks when getActive exceeds the voice deadline', async () => {
    const llm = new FakeStreamProvider([reply('Still speaking.')]);
    const outbound = fakeOutboundContext({
      // Never settles — only the deadline can unblock the turn.
      getActive: () => new Promise(() => {}),
    });
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
      historyReadTimeoutMs: 40,
    });

    await runtime.startSession({
      sessionId: 'oc4',
      conversationId: 'voice:oc4',
      roomName: 'voice-oc4',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'did you message me', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('oc4');

    const system = llm.seenMessages[0]![0]!;
    expect(system.content).toBe(SLIM_VOICE_PROMPT);
    expect(systemTextOf(llm.seenMessages[0]!)).not.toContain('[ACTIVE OUTBOUND CONTEXT');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });
});

describe('VoiceRuntime orphaned-user history sanitization (#1776)', () => {
  const reply = (text: string): LLMStreamEvent[] => [
    { type: 'text_delta', text: `${text} ` },
    { type: 'message_end', content: text, usage, provenance },
  ];

  function consecutiveUserPairs(msgs: Message[]): number {
    let n = 0;
    for (let i = 1; i < msgs.length; i += 1) {
      if (msgs[i]!.role === 'user' && msgs[i - 1]!.role === 'user') n += 1;
    }
    return n;
  }

  /** LLM that throws on the first stream() then replies — models a failed assistant persist. */
  class ThrowThenReplyProvider implements LLMProvider {
    readonly id = 'throw-then-reply';
    readonly seenMessages: Message[][] = [];
    private call = 0;
    constructor(private readonly replyEvents: LLMStreamEvent[]) {}
    async chat(): Promise<LLMResponse> {
      return { type: 'text', content: '', usage, provenance };
    }
    async *stream(params: { messages?: Message[]; options?: Record<string, unknown> }): AsyncIterable<LLMStreamEvent> {
      this.seenMessages.push(params.messages ?? []);
      if (this.call === 0) {
        this.call += 1;
        throw new Error('provider validation');
      }
      this.call += 1;
      for (const event of this.replyEvents) yield event;
    }
  }

  it('drops a stored trailing user turn so the next utterance is not consecutive-user', async () => {
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:orphan1', 'coordinator', { role: 'user', content: 'remember the budget is 50k' });
    await wm.addTurn('voice:orphan1', 'coordinator', { role: 'assistant', content: 'Noted: the budget is 50k.' });
    await wm.addTurn('voice:orphan1', 'coordinator', { role: 'user', content: 'abandoned utterance' });

    const llm = new FakeStreamProvider([reply('It is 50k.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'orphan1',
      conversationId: 'voice:orphan1',
      roomName: 'voice-orphan1',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'what was the budget again', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('orphan1');

    const messages = llm.seenMessages[0]!;
    expect(consecutiveUserPairs(messages)).toBe(0);
    expect(messages.map(m => m.content)).not.toContain('abandoned utterance');
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: 'what was the budget again',
    });
    expect(messages.map(m => m.content)).toContain('remember the budget is 50k');
    expect(messages.map(m => m.content)).toContain('Noted: the budget is 50k.');
  });

  it('greeting cue is not consecutive-user when prior history ends on an orphan', async () => {
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:g-orphan', 'coordinator', { role: 'user', content: 'hung up mid-reply last call' });

    const llm = new FakeStreamProvider([replyScript('Hey boss.')]);
    const { runtime } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'g-orphan',
      conversationId: 'voice:g-orphan',
      roomName: 'voice-g-orphan',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g-orphan');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(consecutiveUserPairs(messages)).toBe(0);
    expect(messages.map(m => m.content)).not.toContain('hung up mid-reply last call');
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: VOICE_GREETING_USER_MESSAGE,
    });
  });

  it('never sends a coordinator-bucket failure marker as literal _curia_protocol JSON', async () => {
    const workingMemory = {
      addTurn: vi.fn(async () => {}),
      getHistory: vi.fn(async () => [
        { role: 'user' as const, content: 'console question' },
        { role: 'assistant' as const, content: LLM_FAILURE_TURN_CONTENT },
      ]),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('Still here.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory,
    });
    await runtime.startSession({
      sessionId: 'marker1',
      conversationId: 'voice:marker1',
      roomName: 'voice-marker1',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'are you there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('marker1');

    const messages = llm.seenMessages[0]!;
    const contents = messages.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    expect(contents.some(c => c.includes('_curia_protocol'))).toBe(false);
    expect(contents).toContain(LLM_FAILURE_USER_MESSAGE);
    expect(contents).toContain('console question');
    expect(consecutiveUserPairs(messages)).toBe(0);
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'are you there' });
  });

  it('pairs an aborted barge-in turn so the next utterance keeps its referent', async () => {
    const wm = WorkingMemory.createInMemory();
    const llm = new FakeStreamProvider(
      [
        [
          { type: 'text_delta', text: 'Booking a flight to Tokyo next Tuesday. ' },
          { type: 'message_end', content: 'Booking a flight to Tokyo next Tuesday.', usage, provenance },
        ],
        reply('Business class to Tokyo next Tuesday — noted.'),
      ],
      3,
    );
    // Holds the first reply after one frame, so the barge-in below lands on a
    // reply the caller is hearing; the follow-up's reply plays out normally.
    const { runtime, stt, events, transport } = makeRuntime({
      llm,
      tts: new HoldingTtsProvider(),
      workingMemory: wm,
    });
    await runtime.startSession({
      sessionId: 'barge-ref',
      conversationId: 'voice:barge-ref',
      roomName: 'voice-barge-ref',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'book me a flight to Tokyo next Tuesday', isFinal: true, speechFinal: true });
    // A fixed sleep here flaked (#2652): when it ended before the first frame,
    // the runtime rightly joined the two utterances as one unfinished sentence (#2240).
    await waitForPublishedFrame(transport);
    stt.emit({ text: 'wait, make it business class', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('barge-ref');

    expect(llm.seenMessages.length).toBeGreaterThanOrEqual(2);
    const second = llm.seenMessages[1]!;
    expect(consecutiveUserPairs(second)).toBe(0);
    expect(second.map(m => m.content)).toContain('book me a flight to Tokyo next Tuesday');
    expect(second.map(m => m.content)).toContain('Booking a flight to Tokyo next Tuesday.');
    expect(second.map(m => m.content)).not.toContain(LLM_FAILURE_USER_MESSAGE);
    expect(second.map(m => m.content).some(c => typeof c === 'string' && c.includes('_curia_protocol'))).toBe(false);
    expect(second[second.length - 1]).toEqual({
      role: 'user',
      content: 'wait, make it business class',
    });

    const stored = await wm.getHistory('voice:barge-ref', 'coordinator', { raw: true });
    expect(stored.some(t => t.content === 'Booking a flight to Tokyo next Tuesday.')).toBe(true);
    expect(stored.some(t => t.content === LLM_FAILURE_TURN_CONTENT)).toBe(false);

    // Interrupting a reply that was playing is a real barge-in: the next
    // utterance is its own turn, not joined to the interrupted one (#2240).
    await runtime.endSession('barge-ref', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 2, turns: 2, bargeInCancels: 1, joinedUtterances: 0, unbackedCompletionClaims: 0 });
  });

  it('joins a turn cancelled before any audio to the next utterance, with no failure marker (#2240)', async () => {
    const wm = WorkingMemory.createInMemory();
    // Holds the first turn in its prelude, so barge-in cancels it before any audio.
    const { outbound, reads } = gatedOutboundContext();

    const llm = new FakeStreamProvider([reply('Afternoon only.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      outboundContextService: outbound,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await runtime.startSession({
      sessionId: 'prelude-abort',
      conversationId: 'voice:prelude-abort',
      roomName: 'voice-prelude-abort',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: "what's on my calendar?", isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    stt.emit({ text: 'just the afternoon', isFinal: true, speechFinal: true, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('prelude-abort');

    // One model call, on the whole sentence — not a reply to the first half.
    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(consecutiveUserPairs(messages)).toBe(0);
    expect(messages.map(m => m.content)).not.toContain(LLM_FAILURE_USER_MESSAGE);
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: "what's on my calendar? just the afternoon",
    });

    const stored = await wm.getHistory('voice:prelude-abort', 'coordinator', { raw: true });
    expect(stored.some(t => t.content === LLM_FAILURE_TURN_CONTENT)).toBe(false);
    expect(stored[stored.length - 1]).toEqual({ role: 'assistant', content: 'Afternoon only.' });
    // A later turn reads the joined sentence, not the cancelled half.
    const later = historyForLlm(await wm.getHistory('voice:prelude-abort', 'coordinator'));
    expect(later.map(t => t.content)).toEqual(["what's on my calendar? just the afternoon", 'Afternoon only.']);

    await runtime.endSession('prelude-abort', 'test');
    // The cancelled half is counted once, as joined; only the joined turn is a turn.
    expect(endedTurnStats(events)).toEqual({ utterances: 2, turns: 1, bargeInCancels: 1, joinedUtterances: 1, unbackedCompletionClaims: 0 });
  });

  it('pairs a mid-reply stream error with the heard fragment, not the failure marker', async () => {
    const wm = WorkingMemory.createInMemory();
    const llm = new FakeStreamProvider([
      [
        { type: 'text_delta', text: 'You have three things today. ' },
        {
          type: 'error',
          error: {
            type: 'PROVIDER_ERROR',
            source: 'fake-stream',
            message: 'boom',
            retryable: true,
            context: {},
            timestamp: new Date(),
          },
        },
      ],
      reply('Your afternoon is clear.'),
    ]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'stream-err',
      conversationId: 'voice:stream-err',
      roomName: 'voice-stream-err',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: "what's on my calendar?", isFinal: true, speechFinal: true });
    await runtime.awaitIdle('stream-err');
    stt.emit({ text: 'just the afternoon', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('stream-err');

    expect(llm.seenMessages).toHaveLength(2);
    const second = llm.seenMessages[1]!;
    expect(consecutiveUserPairs(second)).toBe(0);
    expect(second.map(m => m.content)).toContain("what's on my calendar?");
    expect(second.map(m => m.content)).toContain('You have three things today.');
    expect(second.map(m => m.content)).not.toContain(LLM_FAILURE_USER_MESSAGE);
    expect(second[second.length - 1]).toEqual({ role: 'user', content: 'just the afternoon' });

    const stored = await wm.getHistory('voice:stream-err', 'coordinator', { raw: true });
    expect(stored.some(t => t.content === 'You have three things today.')).toBe(true);
    expect(stored.some(t => t.content === LLM_FAILURE_TURN_CONTENT)).toBe(false);
  });

  it('does not pair an older identical user row when this turn\'s addTurn failed', async () => {
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:dup-hello', 'coordinator', { role: 'user', content: 'hello' });
    const addTurn = vi.spyOn(wm, 'addTurn').mockRejectedValue(new Error('insert failed'));

    const llm = new ThrowThenReplyProvider(reply('Hi again.'));
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'dup-hello',
      conversationId: 'voice:dup-hello',
      roomName: 'voice-dup-hello',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'hello', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('dup-hello');

    addTurn.mockRestore();
    const stored = await wm.getHistory('voice:dup-hello', 'coordinator', { raw: true });
    expect(stored).toEqual([{ role: 'user', content: 'hello' }]);
    expect(stored.some(t => t.role === 'assistant')).toBe(false);
  });

  it('keeps persisted history when in-process fallback is longer but not a continuation', async () => {
    const persisted = WorkingMemory.createInMemory();
    await persisted.addTurn('voice:prefix', 'coordinator', { role: 'user', content: 'old question' });
    await persisted.addTurn('voice:prefix', 'coordinator', { role: 'assistant', content: 'old answer' });
    const wm = {
      addTurn: vi.fn(async () => {
        throw new Error('insert failed');
      }),
      getHistory: vi.fn(async () => persisted.getHistory('voice:prefix', 'coordinator')),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([
      reply('First in-process.'),
      reply('Second in-process.'),
      reply('Third uses the store.'),
    ]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'prefix',
      conversationId: 'voice:prefix',
      roomName: 'voice-prefix',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'first live', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('prefix');
    stt.emit({ text: 'second live', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('prefix');
    stt.emit({ text: 'third live', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('prefix');

    const third = llm.seenMessages[2]!;
    expect(third.map(m => m.content)).toContain('old question');
    expect(third.map(m => m.content)).toContain('old answer');
    expect(third.map(m => m.content)).not.toContain('first live');
    expect(third[third.length - 1]).toEqual({ role: 'user', content: 'third live' });
  });

  it('falls back to in-process history when the store sanitizes to empty after a failed assistant write', async () => {
    const turns: Array<{ role: string; content: string }> = [];
    const wm = {
      addTurn: vi.fn(async (_c: string, _a: string, t: { role: string; content: string }) => {
        if (t.role === 'assistant') throw new Error('assistant insert failed');
        turns.push(t);
      }),
      getHistory: vi.fn(async () => [...turns]),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([
      reply('You have a 3pm with Dana.'),
      reply('Still Dana at 3.'),
    ]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'san-empty',
      conversationId: 'voice:san-empty',
      roomName: 'voice-san-empty',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: "what's my 3pm?", isFinal: true, speechFinal: true });
    await runtime.awaitIdle('san-empty');
    stt.emit({ text: 'and after that?', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('san-empty');

    const second = llm.seenMessages[1]!;
    expect(consecutiveUserPairs(second)).toBe(0);
    expect(second.map(m => m.content)).toContain("what's my 3pm?");
    expect(second.map(m => m.content)).toContain('You have a 3pm with Dana.');
    expect(second[second.length - 1]).toEqual({ role: 'user', content: 'and after that?' });
  });

  it('sanitizes the in-process fallback after a failed persistSuccess leaves an orphan', async () => {
    // addTurn fails and getHistory is empty, so the next turn reads session.history.
    // First LLM throws → persistIncomplete still pairs the in-process user turn.
    const failingWrites = {
      addTurn: vi.fn(async () => {
        throw new Error('insert failed');
      }),
      getHistory: vi.fn(async () => []),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new ThrowThenReplyProvider(reply('Second answer.'));
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: failingWrites,
    });
    await runtime.startSession({
      sessionId: 'fb-orphan',
      conversationId: 'voice:fb-orphan',
      roomName: 'voice-fb-orphan',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'first question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('fb-orphan');
    stt.emit({ text: 'second question', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('fb-orphan');

    expect(llm.seenMessages).toHaveLength(2);
    const second = llm.seenMessages[1]!;
    expect(consecutiveUserPairs(second)).toBe(0);
    expect(second.map(m => m.content)).toContain('first question');
    expect(second.map(m => m.content)).toContain(LLM_FAILURE_USER_MESSAGE);
    expect(second[second.length - 1]).toEqual({ role: 'user', content: 'second question' });
  });

  it('does not drop turns from a well-formed conversation', async () => {
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:healthy', 'coordinator', { role: 'user', content: 'remember the budget is 50k' });
    await wm.addTurn('voice:healthy', 'coordinator', { role: 'assistant', content: 'Noted: the budget is 50k.' });

    const llm = new FakeStreamProvider([reply('It is 50k.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 'healthy',
      conversationId: 'voice:healthy',
      roomName: 'voice-healthy',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'what was the budget again', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('healthy');

    const messages = llm.seenMessages[0]!;
    const contents = messages.map(m => m.content);
    expect(contents).toContain('remember the budget is 50k');
    expect(contents).toContain('Noted: the budget is 50k.');
    expect(consecutiveUserPairs(messages)).toBe(0);
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: 'what was the budget again',
    });
  });
});

describe('VoiceRuntime opening greeting (#1596)', () => {
  it('speaks an LLM greeting before any user speech and does not publish inbound.message', async () => {
    const llm = new FakeStreamProvider([
      replyScript('Good morning — what can I help with?'),
    ]);
    const { store, statuses } = fakeStore();
    const { runtime, events, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(3, 1),
      store,
      timezone: 'America/Toronto',
    });

    await runtime.startSession({
      sessionId: 'g1',
      conversationId: 'voice:g1',
      roomName: 'voice-g1',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g1');

    expect(transport.publishedFrames.length).toBeGreaterThan(0);
    expect(events.filter(e => e.type === 'inbound.message')).toHaveLength(0);
    expect(statuses).toContain('active');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[0]!.role).toBe('system');
    expect(systemTextOf(messages)).toContain(VOICE_GREETING_INSTRUCTION);
    expect(systemTextOf(messages)).toContain('## Current Date & Time');
    const user = messages[messages.length - 1]!;
    expect(user).toEqual({ role: 'user', content: VOICE_GREETING_USER_MESSAGE });
  });

  it('the greeting and the next turn share the cached prefix: same tools and base message; per-turn text is uncached (#2831)', async () => {
    const llm = new FakeStreamProvider([
      replyScript('Good morning — what can I help with?'),
      replyScript('Sure.'),
    ]);
    const lookup: ToolDefinition = { name: 'contact-lookup', description: 'Find a contact.', input_schema: { type: 'object', properties: {} } };
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(3, 1),
      timezone: 'America/Toronto',
      bridge: { resolveVoiceTools: () => [lookup], invokeTool: vi.fn() },
    });

    await runtime.startSession({
      sessionId: 'g-cache',
      conversationId: 'voice:g-cache',
      roomName: 'voice-g-cache',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g-cache');
    stt.emit({ text: 'what is next', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('g-cache');

    expect(llm.seenMessages).toHaveLength(2);
    // Anthropic caches tools ahead of the system prompt: the greeting lists the
    // same tools, with calls forbidden.
    expect(llm.seenTools[0]).toEqual([lookup]);
    expect(llm.seenTools[1]).toEqual([lookup]);
    expect(llm.seenOptions[0]?.toolChoice).toBe('none');
    expect(llm.seenOptions[1]?.toolChoice).toBeUndefined();
    const [greeting, turn] = llm.seenMessages as [Message[], Message[]];
    expect(greeting[0]!.cacheSegment).toBeUndefined();
    expect(turn[0]).toEqual(greeting[0]);
    const uncached = (messages: Message[]) =>
      messages.filter(m => m.role === 'system' && m.cacheSegment === 'uncached');
    expect(uncached(greeting)).toHaveLength(1);
    expect(uncached(greeting)[0]!.content).toContain('## Current Date & Time');
    expect(uncached(greeting)[0]!.content).toContain(VOICE_GREETING_INSTRUCTION);
    expect(uncached(turn)).toHaveLength(1);
    expect(uncached(turn)[0]!.content).toContain('## Current Date & Time');
    expect(uncached(turn)[0]!.content).not.toContain(VOICE_GREETING_INSTRUCTION);
  });

  it('greeting for a non-principal caller has no principal framing (#1874)', async () => {
    const llm = new FakeStreamProvider([
      replyScript('Hi Alex — what can I help with?'),
    ]);
    const { runtime } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(3, 1),
      timezone: 'America/Toronto',
    });

    await runtime.startSession({
      sessionId: 'g-nonprincipal',
      conversationId: 'voice:g-nonprincipal',
      roomName: 'voice-g-nonprincipal',
      agentToken: 'tok',
      caller: partnerCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g-nonprincipal');

    expect(llm.seenMessages).toHaveLength(1);
    expect(llm.seenMessages[0]![0]!.role).toBe('system');
    const content = systemTextOf(llm.seenMessages[0]!);
    expect(content).toContain('<caller_display_name_json>');
    expect(content).toContain(JSON.stringify('Alex Partner'));
    expect(content).toContain('They are not the principal');
    expect(content).not.toContain('The principal just called');
    expect(content).not.toContain('You are speaking to the principal');
    expect(content).not.toContain(VOICE_GREETING_INSTRUCTION);
  });

  // #2921: the greeting sees only recent questions still waiting on an answer, with their age.
  describe('greeting open questions (#2921)', () => {
    const entry = (overrides: Partial<OutboundContextRow> & { id: string }): OutboundContextRow => ({
      conversationId: 'signal:ceo',
      channelId: 'signal',
      agentId: 'coordinator',
      contentPreview: 'Which slot should I book for the call?',
      expectedReply: 'which slot to book',
      delegationHint: null,
      metadata: null,
      createdAt: new Date(Date.now() - 20 * 60 * 1000),
      expiresAt: new Date(Date.now() + 96 * 60 * 60 * 1000),
      released: false,
      recipientContactIds: null,
      recipientMessages: [],
      ...overrides,
    });

    async function greetingSystemText(sessionId: string, entries: OutboundContextRow[]): Promise<string> {
      const llm = new FakeStreamProvider([replyScript('Good evening.')]);
      const outbound = new OutboundContextService({ query: async () => ({ rows: [] }) } as never, logger);
      outbound.getActive = async () => entries;
      const { runtime } = makeRuntime({
        llm,
        tts: new SlowTtsProvider(2, 1),
        outboundContextService: outbound,
      });
      await runtime.startSession({
        sessionId,
        conversationId: `voice:${sessionId}`,
        roomName: `voice-${sessionId}`,
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: true,
      });
      await runtime.awaitIdle(sessionId);
      return systemTextOf(llm.seenMessages[0]!);
    }

    it('lists a recent open question with its age, not the full outbound block', async () => {
      const text = await greetingSystemText('g2', [entry({ id: 'entry-open' })]);
      expect(text).toContain(VOICE_GREETING_INSTRUCTION);
      expect(text).toMatch(/^\[OPEN QUESTIONS YOU ASKED\]$/m);
      expect(text).toContain('- sent 20 minutes ago via signal: "Which slot should I book for the call?"');
      expect(text).not.toContain('[ACTIVE OUTBOUND CONTEXT');
      expect(text).not.toContain('entry-open');
    });

    it('makes no status claim when only stale or answered entries are active', async () => {
      const text = await greetingSystemText('g3', [
        // The incident's shape: a question superseded by a newer recap on the same task.
        // Both are inside the age limit, so only the supersede rule drops the question.
        entry({
          id: 'entry-stale',
          contentPreview: 'The payment drafts are sitting unsent.',
          metadata: { task_id: 'task-call' },
          createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        }),
        entry({
          id: 'entry-recap',
          contentPreview: 'Recap: the reply is out.',
          expectedReply: null,
          metadata: { task_id: 'task-call' },
          createdAt: new Date(Date.now() - 60 * 60 * 1000),
        }),
        entry({
          id: 'entry-old',
          contentPreview: 'Which invoice should I pay first?',
          createdAt: new Date(Date.now() - 6 * 60 * 60 * 1000),
        }),
        entry({ id: 'entry-fyi', contentPreview: 'Google security alert.', expectedReply: null }),
      ]);
      expect(text).toContain(VOICE_GREETING_INSTRUCTION);
      expect(text).toContain('Make no claim about pending work');
      // The instruction names the heading; the block itself is absent.
      expect(text).not.toMatch(/^\[OPEN QUESTIONS YOU ASKED\]$/m);
      expect(text).not.toContain('[ACTIVE OUTBOUND CONTEXT');
      expect(text).not.toContain('unsent');
      expect(text).not.toContain('reply is out');
      expect(text).not.toContain('security alert');
      expect(text).not.toContain('invoice');
    });
  });

  it('barge-in cancels an in-flight greeting so the user turn can proceed', async () => {
    const llm = new FakeStreamProvider(
      [
        [
          { type: 'text_delta', text: 'Good afternoon, hope you are well today. ' },
          { type: 'text_delta', text: 'What would you like to cover? ' },
          {
            type: 'message_end',
            content: 'Good afternoon, hope you are well today. What would you like to cover?',
            usage,
            provenance,
          },
        ],
        replyScript('Got it — calendar is clear.'),
      ],
      3,
    );
    // Holds the greeting after its first frame; the user turn's reply plays out.
    const tts = new HoldingTtsProvider();
    const { runtime, stt, events, transport } = makeRuntime({ llm, tts });

    await runtime.startSession({
      sessionId: 'g3',
      conversationId: 'voice:g3',
      roomName: 'voice-g3',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });

    // The greeting is speaking.
    await waitForPublishedFrame(transport);

    // Principal interrupts mid-greeting.
    stt.emit({ text: 'what is on my calendar', isFinal: false, confidence: 0.9 });
    stt.emit({ text: 'what is on my calendar', isFinal: true, speechFinal: true });

    await runtime.awaitIdle('g3');

    expect(tts.cancelled.size).toBeGreaterThan(0);
    const inbound = events.find(e => e.type === 'inbound.message');
    expect(inbound).toBeDefined();
    expect((inbound as { payload: { content: string } }).payload.content).toBe(
      'what is on my calendar',
    );
    // Greeting + user turn both ran against the LLM.
    expect(llm.seenMessages.length).toBeGreaterThanOrEqual(2);
  });

  it('barge-in during the subscription wait releases the greeting, so the user turn runs', async () => {
    const llm = new FakeStreamProvider([replyScript('Good afternoon.'), replyScript('Your calendar is clear.')], 3);
    const tts = new SlowTtsProvider(1, 0);
    const transport = new FakeAudioTransport();
    transport.holdCallerSubscription();
    const { runtime, stt, events } = makeRuntime({ llm, tts, transport });

    await runtime.startSession({
      sessionId: 'g-held',
      conversationId: 'voice:g-held',
      roomName: 'voice-g-held',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });

    // The greeting has audio but is held: the caller has not subscribed.
    await until(() => expect(tts.requests.length).toBeGreaterThan(0));
    stt.emit({ text: 'what is on my calendar', isFinal: false, confidence: 0.9 });
    stt.emit({ text: 'what is on my calendar', isFinal: true, speechFinal: true });

    // Without the release the user turn queues behind the held greeting forever.
    await until(() => expect(llm.seenMessages.length).toBeGreaterThanOrEqual(2));
    expect(events.some(e => e.type === 'inbound.message')).toBe(true);
    expect(transport.publishedFrames).toHaveLength(0);
    transport.markCallerSubscribed();
    await runtime.endSession('g-held', 'test');
  });

  it('persists synthetic user cue + greeting so later turns stay user-first', async () => {
    const llm = new FakeStreamProvider([replyScript('Hey boss.')]);
    const addTurn = vi.fn(async () => {});
    const workingMemory = {
      addTurn,
      getHistory: vi.fn(async () => []),
    } as unknown as WorkingMemory;

    const { runtime } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory,
    });

    await runtime.startSession({
      sessionId: 'g4',
      conversationId: 'voice:g4',
      roomName: 'voice-g4',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g4');

    expect(addTurn).toHaveBeenCalledTimes(2);
    expect(addTurn).toHaveBeenNthCalledWith(1, 'voice:g4', 'coordinator', {
      role: 'user',
      content: VOICE_GREETING_USER_MESSAGE,
    }, {
      channelId: 'voice',
      // Curia's own opening row. Without this the null sender closes the call
      // to contact recall (#1892).
      synthetic: true,
      summarize: 'background',
    });
    expect(addTurn).toHaveBeenNthCalledWith(2, 'voice:g4', 'coordinator', {
      role: 'assistant',
      content: 'Hey boss.',
    }, {
      channelId: 'voice',
      summarize: 'background',
    });
  });

  it('does not flag caller speech as synthetic when it matches the greeting cue', async () => {
    // The cue is synthetic because VoiceRuntime wrote it. A person saying the
    // same words is a participant; matching the text must not drop them (#1892).
    const llm = new FakeStreamProvider([replyScript('Go ahead.')]);
    const addTurn = vi.fn(async () => {});
    const workingMemory = {
      addTurn,
      getHistory: vi.fn(async () => []),
    } as unknown as WorkingMemory;

    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory,
    });

    await runtime.startSession({
      sessionId: 'g4-said-cue',
      conversationId: 'voice:g4-said-cue',
      roomName: 'voice-g4-said-cue',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: VOICE_GREETING_USER_MESSAGE, isFinal: true, speechFinal: true });
    await runtime.awaitIdle('g4-said-cue');

    expect(addTurn).toHaveBeenNthCalledWith(1, 'voice:g4-said-cue', 'coordinator', {
      role: 'user',
      content: VOICE_GREETING_USER_MESSAGE,
    }, {
      senderContactId: '11111111-1111-1111-1111-111111111111',
      channelId: 'voice',
      summarize: 'background',
    });
  });

  it('completed greeting → user turn assembles a user-first message array (Anthropic contract)', async () => {
    /**
     * Provider stub that throws if the first non-system message is not `user` —
     * locks the regression that a completed greeting must not leave history
     * assistant-led (Anthropic Messages API 400).
     */
    class UserFirstEnforcingProvider extends FakeStreamProvider {
      override async *stream(params: {
        messages?: Message[];
        options?: Record<string, unknown>;
      }): AsyncIterable<LLMStreamEvent> {
        const nonSystem = (params.messages ?? []).filter(m => m.role !== 'system');
        const first = nonSystem[0];
        if (first && first.role !== 'user') {
          throw new Error(
            `provider contract violated: first non-system message must be user, got ${first.role}`,
          );
        }
        yield* super.stream(params);
      }
    }

    const llm = new UserFirstEnforcingProvider([
      replyScript('Good morning.'),
      replyScript('Your calendar is clear this afternoon.'),
    ]);
    const turns: Array<{ role: string; content: string }> = [];
    const workingMemory = {
      addTurn: vi.fn(async (_c: string, _a: string, turn: { role: string; content: string }) => {
        turns.push(turn);
      }),
      getHistory: vi.fn(async () => [...turns]),
    } as unknown as WorkingMemory;

    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory,
    });

    await runtime.startSession({
      sessionId: 'g5',
      conversationId: 'voice:g5',
      roomName: 'voice-g5',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('g5');

    // Greeting completed and persisted cue + assistant.
    expect(turns).toEqual([
      { role: 'user', content: VOICE_GREETING_USER_MESSAGE },
      { role: 'assistant', content: 'Good morning.' },
    ]);

    stt.emit({ text: "what's on my calendar", isFinal: true, speechFinal: true });
    await runtime.awaitIdle('g5');

    expect(llm.seenMessages).toHaveLength(2);
    const userTurnMessages = llm.seenMessages[1]!;
    const nonSystem = userTurnMessages.filter(m => m.role !== 'system');
    expect(nonSystem[0]!.role).toBe('user');
    expect(nonSystem[0]!.content).toBe(VOICE_GREETING_USER_MESSAGE);
    expect(nonSystem[1]).toEqual({ role: 'assistant', content: 'Good morning.' });
    expect(nonSystem[2]).toEqual({ role: 'user', content: "what's on my calendar" });
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
  });
});

describe('transport override (#1672)', () => {
  it('uses a provided transport, never calls createTransport, and skips deleteRoom', async () => {
    const llm = new FakeStreamProvider([]);
    // Standalone fixture transport (not the makeRuntime default) so we can
    // assert it, specifically, was connected/disconnected exactly once.
    const provided = new FakeAudioTransport();
    // Would build a *different* transport if invoked — asserting it's never
    // called proves the runtime short-circuits createTransport entirely.
    const createTransport = vi.fn(() => new FakeAudioTransport());
    const deleteRoom = vi.fn(async () => {});
    const { runtime } = makeRuntime({ llm, createTransport, deleteRoom });

    await runtime.startSession({
      sessionId: 'sess-ext',
      conversationId: 'voice:sess-ext',
      roomName: 'signal-call:42',
      caller: principalCaller(),
      transport: provided,
      openingGreeting: false,
    });

    expect(createTransport).not.toHaveBeenCalled();
    expect(provided.connected).toBe(true);

    await runtime.endSession('sess-ext', 'test_end');

    expect(deleteRoom).not.toHaveBeenCalled();
    expect(provided.disconnectCount).toBe(1);
  });

  it('throws when neither agentToken nor transport is provided', async () => {
    const llm = new FakeStreamProvider([]);
    const { runtime } = makeRuntime({ llm });

    await expect(
      runtime.startSession({
        sessionId: 's',
        conversationId: 'voice:s',
        roomName: 'r',
        caller: principalCaller(),
      }),
    ).rejects.toThrow(/agentToken/);
  });

  it('reaps (disconnects) a transport whose connect() rejects instead of leaking it', async () => {
    // connect() throwing must still route through the catch block's
    // transport.disconnect() call — a transport that connect()s partially
    // (e.g. one of two subprocesses spawned) before throwing must not be
    // left running forever.
    class RejectsOnConnect extends FakeAudioTransport {
      override async connect(): Promise<void> {
        throw new Error('pulseaudio device not found');
      }
    }
    const llm = new FakeStreamProvider([]);
    const provided = new RejectsOnConnect();
    const { runtime } = makeRuntime({ llm });

    await expect(
      runtime.startSession({
        sessionId: 'sess-connect-fail',
        conversationId: 'voice:sess-connect-fail',
        roomName: 'signal-call:43',
        caller: principalCaller(),
        transport: provided,
        openingGreeting: false,
      }),
    ).rejects.toThrow(/pulseaudio device not found/);

    expect(runtime.activeSessionCount).toBe(0);
    expect(provided.disconnectCount).toBe(1);
  });
});

describe('VoiceRuntime contact recent history (#1599)', () => {
  const reply = (text: string): LLMStreamEvent[] => [
    { type: 'text_delta', text: `${text} ` },
    { type: 'message_end', content: text, usage, provenance },
  ];

  const textContents = (msgs: Message[]): string[] =>
    msgs.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

  const BOB = '33333333-3333-3333-3333-333333333333';

  it('lets a voice turn reference the caller Signal thread from earlier today', async () => {
    const caller = principalCaller();
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('signal:+15551212', 'coordinator', { role: 'user', content: 'the board deck is due Friday' }, {
      senderContactId: caller.contactId,
      channelId: 'signal',
    });
    await wm.addTurn('signal:+15551212', 'coordinator', { role: 'assistant', content: 'I will remind you Thursday.' }, {
      channelId: 'signal',
    });
    await wm.addTurn('email:bob', 'coordinator', { role: 'user', content: 'bob private plan' }, {
      senderContactId: BOB,
      channelId: 'email',
    });

    const llm = new FakeStreamProvider([reply('Friday it is.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      timezone: 'America/Toronto',
    });
    await runtime.startSession({
      sessionId: 'recall1',
      conversationId: 'voice:recall1',
      roomName: 'voice-recall1',
      agentToken: 'tok',
      caller,
      openingGreeting: false,
    });
    stt.emit({ text: 'what did I tell you earlier', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('recall1');

    const messages = llm.seenMessages[0]!;
    const contents = textContents(messages);
    const block = contents.find(c => c.includes(CONTACT_RECENT_HISTORY_HEADER));
    expect(block).toBeDefined();
    expect(block).toContain('in the last 48 hours');
    expect(block).not.toContain('from other conversations today');
    expect(block).toContain('the board deck is due Friday');
    expect(block).toContain('I will remind you Thursday.');
    expect(block).not.toContain('bob private plan');
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'what did I tell you earlier' });
  });

  it('does not surface another participant in a shared conversation to a non-principal caller', async () => {
    const caller = partnerCaller();
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('signal:group=g1', 'coordinator', { role: 'user', content: 'alice asked about the venue' }, {
      senderContactId: caller.contactId,
      channelId: 'signal',
    });
    await wm.addTurn('signal:group=g1', 'coordinator', { role: 'user', content: 'bob shared the door code' }, {
      senderContactId: BOB,
      channelId: 'signal',
    });
    await wm.addTurn('signal:group=g1', 'coordinator', { role: 'assistant', content: 'noted both the venue and the code' }, {
      channelId: 'signal',
    });

    const llm = new FakeStreamProvider([reply('The venue.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      timezone: 'America/Toronto',
    });
    await runtime.startSession({
      sessionId: 'recall2',
      conversationId: 'voice:recall2',
      roomName: 'voice-recall2',
      agentToken: 'tok',
      caller,
      openingGreeting: false,
    });
    stt.emit({ text: 'what did we say', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('recall2');

    const contents = textContents(llm.seenMessages[0]!);
    const block = contents.find(c => c.includes(CONTACT_RECENT_HISTORY_HEADER));
    expect(block).toContain('alice asked about the venue');
    expect(contents.join('\n')).not.toContain('bob shared the door code');
    expect(contents.join('\n')).not.toContain('noted both the venue and the code');
  });

  it('recalls the spoken reply from an earlier call that opened with the greeting cue', async () => {
    const caller = principalCaller();
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:earlier', 'coordinator', { role: 'user', content: VOICE_GREETING_USER_MESSAGE }, {
      channelId: 'voice',
      // As VoiceRuntime writes it — Curia's own opening row, not the caller's (#1892).
      synthetic: true,
    });
    await wm.addTurn('voice:earlier', 'coordinator', { role: 'user', content: 'can you move the board prep to 4?' }, {
      senderContactId: caller.contactId,
      channelId: 'voice',
    });
    await wm.addTurn('voice:earlier', 'coordinator', { role: 'assistant', content: 'no, you have the investor call then' }, {
      channelId: 'voice',
    });

    const llm = new FakeStreamProvider([reply('You have the investor call then.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      timezone: 'America/Toronto',
    });
    await runtime.startSession({
      sessionId: 'recall-cue',
      conversationId: 'voice:recall-cue',
      roomName: 'voice-recall-cue',
      agentToken: 'tok',
      caller,
      openingGreeting: false,
    });
    stt.emit({ text: 'what did you say about the board prep', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('recall-cue');

    const contents = textContents(llm.seenMessages[0]!);
    const block = contents.find(c => c.includes(CONTACT_RECENT_HISTORY_HEADER));
    expect(block).toContain('can you move the board prep to 4?');
    expect(block).toContain('no, you have the investor call then');
    expect(block).not.toContain(VOICE_GREETING_USER_MESSAGE);
  });

  it('recalls a voice call from the previous day and drops the one before that', async () => {
    const caller = principalCaller();
    const wm = WorkingMemory.createInMemory();
    await wm.addTurn('voice:yesterday', 'coordinator', { role: 'user', content: 'move the board prep to 4' }, {
      senderContactId: caller.contactId,
      channelId: 'voice',
      createdAt: new Date(Date.now() - 30 * 60 * 60 * 1000),
    });
    await wm.addTurn('voice:yesterday', 'coordinator', { role: 'assistant', content: 'you have the investor call then' }, {
      channelId: 'voice',
      createdAt: new Date(Date.now() - 30 * 60 * 60 * 1000 + 1000),
    });
    await wm.addTurn('voice:older', 'coordinator', { role: 'user', content: 'the call from two days ago' }, {
      senderContactId: caller.contactId,
      channelId: 'voice',
      createdAt: new Date(Date.now() - 60 * 60 * 60 * 1000),
    });

    const llm = new FakeStreamProvider([reply('Investor call.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      timezone: 'America/Toronto',
    });
    await runtime.startSession({
      sessionId: 'recall-prev',
      conversationId: 'voice:recall-prev',
      roomName: 'voice-recall-prev',
      agentToken: 'tok',
      caller,
      openingGreeting: false,
    });
    stt.emit({ text: 'what did I say last time', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('recall-prev');

    const contents = textContents(llm.seenMessages[0]!);
    const block = contents.find(c => c.includes(CONTACT_RECENT_HISTORY_HEADER));
    expect(block).toContain('move the board prep to 4');
    expect(block).toContain('you have the investor call then');
    expect(block).toContain('in the last 48 hours');
    expect(block).not.toContain('from other conversations today');
    expect(block).not.toContain('the call from two days ago');
  });

  it('keeps the live transcript when the contact recall read misses the deadline', async () => {
    const stalled = {
      addTurn: vi.fn(async () => {}),
      getHistory: vi.fn(async () => [
        { role: 'user', content: 'earlier on this call' },
        { role: 'assistant', content: 'I heard you' },
      ]),
      getContactRecentHistory: vi.fn(() => new Promise(() => {})),
      purgeExpired: vi.fn(async () => 0),
    } as unknown as WorkingMemory;

    const llm = new FakeStreamProvider([reply('Still here.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: stalled,
      historyReadTimeoutMs: 40,
      timezone: 'America/Toronto',
    });
    await runtime.startSession({
      sessionId: 'recall3',
      conversationId: 'voice:recall3',
      roomName: 'voice-recall3',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'are you there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('recall3');

    const contents = textContents(llm.seenMessages[0]!);
    expect(contents).toContain('earlier on this call');
    expect(contents).toContain('I heard you');
    expect(contents.join('\n')).not.toContain(CONTACT_RECENT_HISTORY_HEADER);
    expect(llm.seenMessages[0]![llm.seenMessages[0]!.length - 1]).toEqual({
      role: 'user',
      content: 'are you there',
    });
  });
});

describe('VoiceRuntime turn-taking: hold, join, coalesce (#2240)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function start(runtime: VoiceRuntime, sessionId: string): Promise<void> {
    await runtime.startSession({
      sessionId,
      conversationId: `voice:${sessionId}`,
      roomName: `voice-${sessionId}`,
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
  }

  /**
   * Take over setTimeout so the hold window is stepped by hand: "inside the
   * window" then means a fixed number of ms, not a race with the runner. These
   * tests use timer-free TTS (perFrameMs 0) and no working memory, so the turn
   * a hold starts needs no timer to finish.
   */
  function takeOverHoldTimer(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('runs a multi-clause utterance with sub-second pauses as one turn, with no cancels', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('On it.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 80 });
    await start(runtime, 'hold-multi');

    // Each clause ends in an end-of-speech signal, as Deepgram sends at a pause.
    stt.emit({ text: 'I want you to research', isFinal: true, speechFinal: true });
    await advance(30);
    stt.emit({ text: 'tutoring', isFinal: false, confidence: 0.9 });
    stt.emit({ text: 'tutoring programs for Evan', isFinal: true, speechFinal: true });
    await advance(30);
    stt.emit({ text: 'near his school', isFinal: true, speechFinal: true });
    // Deepgram's UtteranceEnd follows speech_final and must not count again.
    stt.emit({ text: '', isFinal: true, speechFinal: true });
    await advance(79);
    expect(llm.seenMessages).toHaveLength(0);

    await advance(1);
    await runtime.awaitIdle('hold-multi');

    expect(llm.seenMessages).toHaveLength(1);
    expect(inboundContents(events)).toEqual(['I want you to research tutoring programs for Evan near his school']);
    await runtime.endSession('hold-multi', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 3, turns: 1, bargeInCancels: 0, joinedUtterances: 2, unbackedCompletionClaims: 0 });
  });

  it('extends the pending utterance when speech arrives inside the hold window', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Got it.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 100 });
    await start(runtime, 'hold-extend');

    stt.emit({ text: 'His school is', isFinal: true, speechFinal: true });
    await advance(60);
    // The caller resumes before the hold expires.
    stt.emit({ text: 'Oakbridge', isFinal: false, confidence: 0.9 });
    await advance(80);
    // Past the first hold's deadline: no turn, because the speech restarted it.
    expect(llm.seenMessages).toHaveLength(0);

    stt.emit({ text: 'Oakbridge Academy', isFinal: true, speechFinal: true });
    await advance(50);
    // The re-armed hold has not expired yet.
    expect(llm.seenMessages).toHaveLength(0);

    await advance(50);
    await runtime.awaitIdle('hold-extend');
    expect(llm.seenMessages).toHaveLength(1);
    expect(inboundContents(events)).toEqual(['His school is Oakbridge Academy']);
  });

  it('lands a local second pass inside the hold, replacing the first draft', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('On it.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350 });
    await start(runtime, 'local-replace');

    stt.emit({ text: 'call priya', isFinal: true, speechFinal: true, speechEndedAgoMs: 200 });
    await advance(200);
    expect(llm.seenMessages).toHaveLength(0);
    stt.emit({
      text: 'call Priya Raghunathan',
      isFinal: true,
      speechFinal: true,
      replaces: true,
      speechEndedAgoMs: 450,
    });
    // The replacement must not restart the 350ms hold.
    await advance(149);
    expect(llm.seenMessages).toHaveLength(0);
    await advance(1);
    await runtime.awaitIdle('local-replace');

    expect(inboundContents(events)).toEqual(['call Priya Raghunathan']);
    await runtime.endSession('local-replace', 'test');
    expect(endedTurnStats(events)).toEqual({
      utterances: 1, turns: 1, bargeInCancels: 0, joinedUtterances: 0, unbackedCompletionClaims: 0,
    });
  });

  it('keeps the first draft when a second pass would exceed maxUtteranceBytes', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('On it.')]);
    const { runtime, stt, events } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, maxUtteranceBytes: 20,
    });
    await start(runtime, 'local-replace-cap');

    stt.emit({ text: 'call priya', isFinal: true, speechFinal: true, speechEndedAgoMs: 200 });
    stt.emit({ text: 'call Priya Raghunathan', isFinal: true, speechFinal: true, replaces: true });
    await advance(350);
    await runtime.awaitIdle('local-replace-cap');

    expect(inboundContents(events)).toEqual(['call priya']);
    await runtime.endSession('local-replace-cap', 'test');
  });

  it('logs a second pass that misses the hold and keeps the first draft', async () => {
    takeOverHoldTimer();
    const info = vi.fn();
    const lateLogger = {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => lateLogger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript('On it.')]);
    const { runtime, stt, events } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, logger: lateLogger,
    });
    await start(runtime, 'local-replace-late');

    stt.emit({ text: 'call priya', isFinal: true, speechFinal: true });
    await advance(350);
    await runtime.awaitIdle('local-replace-late');
    expect(inboundContents(events)).toEqual(['call priya']);

    stt.emit({
      text: 'call Priya Raghunathan',
      isFinal: true,
      speechFinal: true,
      replaces: true,
    });
    const late = info.mock.calls.find(([, message]) => message === 'voice STT replacement arrived after the hold');
    expect(late?.[0]).toMatchObject({
      sessionId: 'local-replace-late',
      'voice.stt_replace_late_ms': expect.any(Number),
    });
    expect(inboundContents(events)).toEqual(['call priya']);
    await runtime.endSession('local-replace-late', 'test');
  });

  it('ignores echo-sized or low-confidence speech inside the hold window', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 60 });
    await start(runtime, 'hold-noise');

    stt.emit({ text: 'call Dana', isFinal: true, speechFinal: true });
    await advance(30);
    stt.emit({ text: 'mm', isFinal: false, confidence: 0.9 });
    stt.emit({ text: 'something', isFinal: false, confidence: 0.1 });
    // The noise did not restart the hold: it fires on the first deadline.
    await advance(30);
    await runtime.awaitIdle('hold-noise');
    expect(llm.seenMessages).toHaveLength(1);

    expect(inboundContents(events)).toEqual(['call Dana']);
  });

  it('runs utterances that finish while a turn is stuck as one turn, not one each', async () => {
    // Models the 2026-10-23 call: a tool stalls (ignoring the abort), the caller
    // keeps talking, and each fragment used to replay as its own turn after it.
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'async-offramp', input: {} }], usage, provenance }],
      replyScript('Understood.'),
      replyScript('Understood.'),
    ]);
    // The tool parks until the end of the test; the turn's abort unwinds the turn
    // without it (the tool call is raced against the abort, #2265).
    const toolGate = new Gate();
    const invokeTool = vi.fn(async () => {
      await toolGate.pass();
      return { content: 'queued' };
    });
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), invokeTool });
    await start(runtime, 'coalesce');

    stt.emit({ text: 'look into tutoring for Evan', isFinal: true, speechFinal: true });
    // The filler is awaited before the tool is called, so by now the turn has played
    // audio and called a tool: either one keeps it from being joined.
    await until(() => expect(invokeTool).toHaveBeenCalledOnce());

    stt.emit({ text: 'Before they begin that work,', isFinal: true, speechFinal: true, confidence: 0.9 });
    stt.emit({ text: 'find facilities that', isFinal: true, speechFinal: true, confidence: 0.9 });
    stt.emit({ text: 'are close to his school', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('coalesce');
    toolGate.open();

    expect(inboundContents(events)).toEqual([
      'look into tutoring for Evan',
      'Before they begin that work, find facilities that are close to his school',
    ]);
    await runtime.endSession('coalesce', 'test');
    // The stalled turn had played its filler, so it is a real barge-in, not joined.
    expect(endedTurnStats(events)).toEqual({ utterances: 4, turns: 2, bargeInCancels: 1, joinedUtterances: 2, unbackedCompletionClaims: 0 });
  });

  it('still runs the held utterance when an interim restarts the hold and no final follows', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Okay.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 60 });
    await start(runtime, 'hold-revised');

    stt.emit({ text: 'send it to Dana', isFinal: true, speechFinal: true });
    await advance(30);
    // An interim Deepgram later revises away: no final, no end-of-speech.
    stt.emit({ text: 'hmm well', isFinal: false, confidence: 0.9 });
    await advance(59);
    expect(llm.seenMessages).toHaveLength(0);
    await advance(1);
    await runtime.awaitIdle('hold-revised');

    expect(inboundContents(events)).toEqual(['send it to Dana']);
  });

  it('re-arms the hold on an end-of-speech that adds a short or low-confidence word', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Will do.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 100 });
    await start(runtime, 'hold-short');

    stt.emit({ text: 'call Dana', isFinal: true, speechFinal: true });
    await advance(70);
    // "ok" fails the speech gate (too short) but is part of the utterance.
    stt.emit({ text: 'ok', isFinal: true, speechFinal: true });
    await advance(60);
    // Past the first deadline (100 ms), inside the re-armed one (170 ms).
    expect(llm.seenMessages).toHaveLength(0);

    await advance(40);
    await runtime.awaitIdle('hold-short');
    expect(inboundContents(events)).toEqual(['call Dana ok']);
  });

  it('counts a final that lands after end-of-speech in the turn the hold flushes it into', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Calling her.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 60 });
    await start(runtime, 'hold-open-words');

    stt.emit({ text: 'call Dana', isFinal: true, speechFinal: true });
    await advance(20);
    // A final segment with no end-of-speech of its own; "ok" is too short to restart the hold.
    stt.emit({ text: 'ok', isFinal: true });
    // So the hold fires on its first deadline.
    await advance(40);
    await runtime.awaitIdle('hold-open-words');
    expect(inboundContents(events)).toEqual(['call Dana ok']);

    // The late end-of-speech carries no new words and must not count again.
    stt.emit({ text: '', isFinal: true, speechFinal: true });
    await runtime.endSession('hold-open-words', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 2, turns: 1, bargeInCancels: 0, joinedUtterances: 1, unbackedCompletionClaims: 0 });
  });

  it('joins speech that arrives during a user turn\'s preamble instead of queuing a second turn', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Booked.'), replyScript('Booked.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await start(runtime, 'preamble');

    stt.emit({ text: 'book the boardroom', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    // The first turn is still reading history; nothing has been sent to the model.
    expect(llm.seenMessages).toHaveLength(0);
    stt.emit({ text: 'for Thursday at ten', isFinal: true, speechFinal: true, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('preamble');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'book the boardroom for Thursday at ten' });
    const stored = await wm.getHistory('voice:preamble', 'coordinator', { raw: true });
    expect(stored.some(t => t.content === LLM_FAILURE_TURN_CONTENT)).toBe(false);
  });

  it('counts a chain of silent cancels once: utterances = turns + joined', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Got it.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await start(runtime, 'chain');

    stt.emit({ text: 'find tutoring', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    stt.emit({ text: 'near his school', isFinal: true, speechFinal: true, confidence: 0.9 });
    // The first turn unwinds; the joined turn starts and parks in its own read.
    reads.release();
    await until(() => expect(reads.calls).toBe(2));
    // Cancel the joined turn in its preamble too.
    stt.emit({ text: 'after three pm', isFinal: true, speechFinal: true, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('chain');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: 'find tutoring near his school after three pm',
    });
    await runtime.endSession('chain', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 3, turns: 1, bargeInCancels: 2, joinedUtterances: 2, unbackedCompletionClaims: 0 });
  });

  it('pairs a carried-over utterance with the failure marker when the caller hangs up', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Never spoken.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await start(runtime, 'carry-hangup');

    stt.emit({ text: 'move my three o clock', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    // Speech cancels the turn before any audio, but never finalizes.
    stt.emit({ text: 'hold on a sec', isFinal: false, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('carry-hangup');
    await runtime.endSession('carry-hangup', 'test');

    expect(llm.seenMessages).toHaveLength(0);
    const stored = await wm.getHistory('voice:carry-hangup', 'coordinator', { raw: true });
    expect(stored).toEqual([
      { role: 'user', content: 'move my three o clock' },
      { role: 'assistant', content: LLM_FAILURE_TURN_CONTENT },
    ]);
    expect(endedTurnStats(events)).toEqual({ utterances: 1, turns: 1, bargeInCancels: 1, joinedUtterances: 0, unbackedCompletionClaims: 0 });
  });

  it('writes an utterance the turn took off the queue when the caller hangs up during the history read', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Never spoken.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await start(runtime, 'inflight-hangup');

    stt.emit({ text: 'send Dana the deck after we hang up', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    const ended = runtime.endSession('inflight-hangup', 'test');
    reads.open();
    await ended;
    await runtime.awaitIdle('inflight-hangup');

    expect(llm.seenMessages).toHaveLength(0);
    const stored = await wm.getHistory('voice:inflight-hangup', 'coordinator', { raw: true });
    expect(stored).toEqual([{ role: 'user', content: 'send Dana the deck after we hang up' }]);
  });

  it('registers spoken sign-in codes of a principal before each store: the turn, and the hang-up write', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const order: string[] = [];
    const addTurn = wm.addTurn.bind(wm);
    vi.spyOn(wm, 'addTurn').mockImplementation(async (...args: Parameters<typeof addTurn>) => {
      order.push(`store:${args[2].content}`);
      return addTurn(...args);
    });
    const trackSpokenCodes = vi.fn(async (utterance: string) => {
      order.push(`track:${utterance}`);
    });
    const llm = new FakeStreamProvider([replyScript('Thanks.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      trackSpokenCodes,
    });
    await start(runtime, 'spoken-code');

    reads.open();
    stt.emit({ text: 'the code is 482913', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('spoken-code');
    stt.emit({ text: 'and it is 771205 now', isFinal: false, speechFinal: false });
    stt.emit({ text: 'and it is 771205 now', isFinal: true, speechFinal: false });
    await runtime.endSession('spoken-code', 'test');

    expect(trackSpokenCodes).toHaveBeenCalledWith('the code is 482913', 'voice:spoken-code');
    expect(order.indexOf('track:the code is 482913')).toBeLessThan(order.indexOf('store:the code is 482913'));
    expect(order.indexOf('track:and it is 771205 now')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('track:and it is 771205 now')).toBeLessThan(order.indexOf('store:and it is 771205 now'));
  });

  it('waits for a turn\'s user-row write, blocked in code registration, before the session end completes', async () => {
    const { wm, reads } = gatedHistoryMemory();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const trackSpokenCodes = vi.fn(async () => {
      await gate;
    });
    const llm = new FakeStreamProvider([replyScript('Never spoken.')]);
    const { runtime, stt } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm, historyReadTimeoutMs: GATED_READ_TIMEOUT_MS, trackSpokenCodes,
    });
    await start(runtime, 'write-hangup');

    reads.open();
    stt.emit({ text: 'send Dana the deck after we hang up', isFinal: true, speechFinal: true });
    await until(() => expect(trackSpokenCodes).toHaveBeenCalledTimes(1));
    let endedDone = false;
    const ended = runtime.endSession('write-hangup', 'test').then(() => {
      endedDone = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(endedDone).toBe(false);
    release();
    await ended;

    const stored = await wm.getHistory('voice:write-hangup', 'coordinator', { raw: true });
    expect(stored[0]).toEqual({ role: 'user', content: 'send Dana the deck after we hang up' });
  });

  it('stores a correction made at hang-up after the earlier turn\'s row, not before it', async () => {
    const { wm, reads } = gatedHistoryMemory();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let calls = 0;
    const trackSpokenCodes = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await gate;
    });
    const llm = new FakeStreamProvider([replyScript('Never spoken.')]);
    const { runtime, stt } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 1), workingMemory: wm, historyReadTimeoutMs: GATED_READ_TIMEOUT_MS, trackSpokenCodes,
    });
    await start(runtime, 'order-hangup');

    reads.open();
    stt.emit({ text: 'set the reminder for 9', isFinal: true, speechFinal: true });
    await until(() => expect(trackSpokenCodes).toHaveBeenCalledTimes(1));
    stt.emit({ text: 'actually make that 10', isFinal: true, speechFinal: true });
    const ended = runtime.endSession('order-hangup', 'test');
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    await ended;

    const stored = await wm.getHistory('voice:order-hangup', 'coordinator', { raw: true });
    const users = stored.filter(t => t.role === 'user').map(t => t.content);
    expect(users.indexOf('set the reminder for 9')).toBe(0);
    expect(users.join(' ')).toContain('actually make that 10');
  });

  it('does not track codes spoken by a non-principal caller', async () => {
    const trackSpokenCodes = vi.fn(async () => {});
    const llm = new FakeStreamProvider([replyScript('Hi.')]);
    const { runtime, stt } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 1), workingMemory: WorkingMemory.createInMemory(), trackSpokenCodes,
    });
    await runtime.startSession({
      sessionId: 'partner-code',
      conversationId: 'voice:partner-code',
      roomName: 'voice-partner-code',
      agentToken: 'tok',
      caller: partnerCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'the code is 482913', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('partner-code');
    await runtime.endSession('partner-code', 'test');
    expect(trackSpokenCodes).not.toHaveBeenCalled();
  });

  it('pairs the carried-over part when the join would exceed maxUtteranceBytes', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Planning review noted.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      workingMemory: wm,
      maxUtteranceBytes: 40,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await start(runtime, 'carry-oversize');

    stt.emit({ text: 'please book the conference room', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    stt.emit({ text: 'for the quarterly planning review', isFinal: true, speechFinal: true, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('carry-oversize');

    expect(inboundContents(events)).toEqual([
      'please book the conference room',
      'for the quarterly planning review',
    ]);
    const stored = await wm.getHistory('voice:carry-oversize', 'coordinator', { raw: true });
    expect(stored.slice(0, 2)).toEqual([
      { role: 'user', content: 'please book the conference room' },
      { role: 'assistant', content: LLM_FAILURE_TURN_CONTENT },
    ]);
    await runtime.endSession('carry-oversize', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 2, turns: 2, bargeInCancels: 1, joinedUtterances: 0, unbackedCompletionClaims: 0 });
  });

  it('never joins a turn that invoked a tool, even when no audio played', async () => {
    const wm = WorkingMemory.createInMemory();
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'email-send', input: {} }], usage, provenance }],
      replyScript('Copied Dana.'),
      replyScript('Copied Dana.'),
    ]);
    // The send parks until the end of the test, so the barge-in lands mid-tool.
    const toolGate = new Gate();
    const invokeTool = vi.fn(async () => {
      await toolGate.pass();
      return { content: 'sent' };
    });
    // A TTS that yields no frames: the filler finishes without anything heard.
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(0, 1), invokeTool, workingMemory: wm });
    await start(runtime, 'tool-silent');

    stt.emit({ text: 'email the board the deck', isFinal: true, speechFinal: true });
    await until(() => expect(invokeTool).toHaveBeenCalledOnce());
    stt.emit({ text: 'and cc Dana', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('tool-silent');
    toolGate.open();

    // Joined, the model would see the send request again and could resend it.
    expect(inboundContents(events)).toEqual(['email the board the deck', 'and cc Dana']);
    expect(invokeTool).toHaveBeenCalledOnce();
    const stored = await wm.getHistory('voice:tool-silent', 'coordinator', { raw: true });
    expect(stored.slice(0, 2)).toEqual([
      { role: 'user', content: 'email the board the deck' },
      { role: 'assistant', content: LLM_FAILURE_TURN_CONTENT },
    ]);
    await runtime.endSession('tool-silent', 'test');
    expect(endedTurnStats(events)).toEqual({ utterances: 2, turns: 2, bargeInCancels: 1, joinedUtterances: 0, unbackedCompletionClaims: 0 });
  });

  it('drops a pending hold when the session ends', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Never spoken.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 50 });
    await start(runtime, 'hold-hangup');

    stt.emit({ text: 'one more thing', isFinal: true, speechFinal: true });
    expect(vi.getTimerCount()).toBe(1);
    await runtime.endSession('hold-hangup', 'test');
    // Teardown cleared the hold, so stepping past its deadline runs nothing.
    expect(vi.getTimerCount()).toBe(0);
    await advance(100);

    expect(llm.seenMessages).toHaveLength(0);
  });
});

describe('VoiceRuntime speculative turn start (#2831)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function start(runtime: VoiceRuntime, sessionId: string): Promise<void> {
    await runtime.startSession({
      sessionId,
      conversationId: `voice:${sessionId}`,
      roomName: `voice-${sessionId}`,
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
  }

  /** The hold is stepped by hand, as in the hold tests; TTS and memory set no timers. */
  function takeOverHoldTimer(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  function spyLogger(): { logger: Logger; info: ReturnType<typeof vi.fn> } {
    const info = vi.fn();
    const logger = {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    return { logger, info };
  }

  function logged(info: ReturnType<typeof vi.fn>, message: string): Array<Record<string, unknown>> {
    return info.mock.calls
      .filter(([, msg]) => msg === message)
      .map(([fields]) => fields as Record<string, unknown>);
  }

  /** Working memory with no timers: rows in order, read back as history. */
  function recordingMemory(): { wm: WorkingMemory; saved: string[] } {
    const saved: string[] = [];
    const wm = {
      addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
        saved.push(`${turn.role}:${turn.content}`);
      },
      getHistory: async () => saved.map((row) => {
        const split = row.indexOf(':');
        return { role: row.slice(0, split), content: row.slice(split + 1) };
      }),
    } as unknown as WorkingMemory;
    return { wm, saved };
  }

  const lastUserMessage = (llm: FakeStreamProvider, call: number): unknown => {
    const messages = llm.seenMessages[call]!;
    return messages[messages.length - 1];
  };

  it('starts the model call at end-of-speech and speaks and writes only once the hold closes', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const { wm, saved } = recordingMemory();
    const llm = new FakeStreamProvider([replyScript('Calling her now.')]);
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, workingMemory: wm, logger: spy,
    });
    await start(runtime, 'spec-confirm');

    stt.emit({ text: 'call Dana', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    // The reply is ready inside the hold, but nothing is said, published or stored.
    await advance(349);
    expect(tts.requests).toHaveLength(0);
    expect(inboundContents(events)).toEqual([]);
    expect(saved).toEqual([]);

    await advance(1);
    await runtime.awaitIdle('spec-confirm');
    expect(tts.requests.map(r => r.text)).toEqual(['Calling her now.']);
    expect(inboundContents(events)).toEqual(['call Dana']);
    expect(saved).toEqual(['user:call Dana', 'assistant:Calling her now.']);
    expect(logged(info, 'voice speculative turn confirmed')).toEqual([
      expect.objectContaining({ 'voice.speculative_lead_ms': expect.any(Number), 'voice.speculative_aborts': 0 }),
    ]);
    await runtime.endSession('spec-confirm', 'test');
    expect(endedTurnStats(events)).toEqual({
      utterances: 1, turns: 1, bargeInCancels: 0, joinedUtterances: 0, unbackedCompletionClaims: 0,
    });
  });

  it('drops the turn unheard when the caller resumes inside the hold, and answers the whole utterance', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const { wm, saved } = recordingMemory();
    const llm = new FakeStreamProvider([replyScript('Which school?'), replyScript('Noted.')]);
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, workingMemory: wm, logger: spy,
    });
    await start(runtime, 'spec-resume');

    stt.emit({ text: 'His school is', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(200);
    stt.emit({ text: 'Oakbridge', isFinal: false, confidence: 0.9 });
    stt.emit({ text: 'Oakbridge Academy', isFinal: true, speechFinal: true });
    // The restart is on everything said so far, at the new end-of-speech.
    await until(() => expect(llm.seenMessages).toHaveLength(2));
    expect(lastUserMessage(llm, 1)).toEqual({ role: 'user', content: 'His school is Oakbridge Academy' });

    await advance(350);
    await runtime.awaitIdle('spec-resume');
    expect(tts.requests.map(r => r.text)).toEqual(['Noted.']);
    expect(inboundContents(events)).toEqual(['His school is Oakbridge Academy']);
    expect(saved).toEqual(['user:His school is Oakbridge Academy', 'assistant:Noted.']);
    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'resumed' }),
    ]);
    expect(logged(info, 'voice speculative turn confirmed')).toEqual([
      expect.objectContaining({ 'voice.speculative_aborts': 1 }),
    ]);
    await runtime.endSession('spec-resume', 'test');
    // Not a barge-in: nothing was said, and the dropped turn is not a turn.
    expect(endedTurnStats(events)).toEqual({
      utterances: 2, turns: 1, bargeInCancels: 0, joinedUtterances: 1, unbackedCompletionClaims: 0,
    });
  });

  it('runs no tool for a turn the caller resumes over, and runs it once the hold confirms', async () => {
    takeOverHoldTimer();
    const toolTurn = (id: string): LLMStreamEvent[] => [
      { type: 'tool_use', toolCalls: [{ id, name: 'calendar-list-events', input: {} }], usage, provenance },
    ];
    const llm = new FakeStreamProvider([
      toolTurn('c1'),
      toolTurn('c2'),
      replyScript('You are free at ten.'),
    ]);
    const invokeTool = vi.fn(async () => ({ content: '[]' }));
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, invokeTool,
    });
    await start(runtime, 'spec-tools');

    stt.emit({ text: 'am I free tomorrow', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(100);
    stt.emit({ text: 'morning', isFinal: true, speechFinal: true, confidence: 0.9 });
    await until(() => expect(llm.seenMessages).toHaveLength(2));
    await advance(349);
    // The second turn asked for the tool too; neither has run it inside the hold.
    expect(invokeTool).not.toHaveBeenCalled();
    expect(tts.requests).toHaveLength(0);

    await advance(1);
    await runtime.awaitIdle('spec-tools');
    expect(invokeTool).toHaveBeenCalledOnce();
    expect(inboundContents(events)).toEqual(['am I free tomorrow morning']);
    expect(tts.requests.map(r => r.text)).toContain('You are free at ten.');
    await runtime.endSession('spec-tools', 'test');
  });

  it('keeps the turn when the second pass only recases the words, and stores its wording', async () => {
    takeOverHoldTimer();
    const { wm, saved } = recordingMemory();
    const llm = new FakeStreamProvider([replyScript('Calling her.')]);
    const { runtime, stt, events } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, workingMemory: wm,
    });
    await start(runtime, 'spec-recase');

    stt.emit({ text: 'call dana', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(200);
    stt.emit({ text: 'Call Dana.', isFinal: true, speechFinal: true, replaces: true });
    await advance(150);
    await runtime.awaitIdle('spec-recase');

    expect(llm.seenMessages).toHaveLength(1);
    expect(inboundContents(events)).toEqual(['Call Dana.']);
    expect(saved).toEqual(['user:Call Dana.', 'assistant:Calling her.']);
    await runtime.endSession('spec-recase', 'test');
  });

  it('restarts on the second pass when it changes the words', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Calling Priya.'), replyScript('Calling Priya Raghunathan.')]);
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, logger: spy,
    });
    await start(runtime, 'spec-revise');

    stt.emit({ text: 'call priya', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(200);
    stt.emit({ text: 'Call Priya Raghunathan.', isFinal: true, speechFinal: true, replaces: true });
    await until(() => expect(llm.seenMessages).toHaveLength(2));
    expect(lastUserMessage(llm, 1)).toEqual({ role: 'user', content: 'Call Priya Raghunathan.' });
    // The replacement does not move the hold.
    await advance(150);
    await runtime.awaitIdle('spec-revise');

    expect(tts.requests.map(r => r.text)).toEqual(['Calling Priya Raghunathan.']);
    expect(inboundContents(events)).toEqual(['Call Priya Raghunathan.']);
    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'revised' }),
    ]);
    await runtime.endSession('spec-revise', 'test');
  });

  it('drops an early start and holds again when the caller\'s voice returns inside the hold, before any words', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'email-send', input: {} }], usage, provenance }],
    ]);
    const invokeTool = vi.fn(async () => ({ content: 'sent' }));
    const { runtime, stt, transport, events } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, invokeTool, logger: spy,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await start(runtime, 'spec-onset');

    stt.emit({ text: 'send that to Bob', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(150);
    stt.emitSpeechStarted({ startedAgoMs: 100 });
    for (let i = 0; i < 10; i += 1) {
      transport.emitRemoteAudio({ pcm: new Int16Array(320).fill(8000), sampleRate: 16_000, channels: 1 });
    }
    await advance(200);

    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'resumed' }),
    ]);
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(0);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(inboundContents(events)).toEqual([]);
    await runtime.endSession('spec-onset', 'test');
  });

  it('confirms the early start when the onset inside the hold carries no voice (a cough)', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, logger: spy,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await start(runtime, 'spec-cough');

    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(150);
    stt.emitSpeechStarted({ startedAgoMs: 100 });
    for (let i = 0; i < 10; i += 1) {
      transport.emitRemoteAudio({ pcm: new Int16Array(320).fill(50), sampleRate: 16_000, channels: 1 });
    }
    await advance(200);

    expect(logged(info, 'voice speculative turn abandoned')).toHaveLength(0);
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(1);
    await runtime.awaitIdle('spec-cough');
    await runtime.endSession('spec-cough', 'test');
  });

  it('treats a voiced onset after the last word as a resume even when the final arrives after it', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'email-send', input: {} }], usage, provenance }],
    ]);
    const invokeTool = vi.fn(async () => ({ content: 'sent' }));
    const { runtime, stt, transport } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, invokeTool, logger: spy,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await start(runtime, 'spec-late-final');

    // The last word ended 300 ms before the final arrived; the caller started
    // again 100 ms before the onset event, which comes 80 ms after the final.
    stt.emit({ text: 'send that to Bob', isFinal: true, speechFinal: true, speechEndedAgoMs: 300 });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(80);
    stt.emitSpeechStarted({ startedAgoMs: 100 });
    for (let i = 0; i < 10; i += 1) {
      transport.emitRemoteAudio({ pcm: new Int16Array(320).fill(8000), sampleRate: 16_000, channels: 1 });
    }
    await advance(300);

    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'resumed' }),
    ]);
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(0);
    expect(invokeTool).not.toHaveBeenCalled();
    await runtime.endSession('spec-late-final', 'test');
  });

  it('holds again, then resumes, for an onset too young to judge when the hold closes', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, logger: spy,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await start(runtime, 'spec-young-onset');

    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(320);
    stt.emitSpeechStarted({ startedAgoMs: 0 });
    await advance(30);

    // The hold closed on an onset 30 ms old: nothing confirmed, nothing dropped.
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(0);
    expect(logged(info, 'voice speculative turn abandoned')).toHaveLength(0);

    // Voiced audio after the onset, 20 ms a frame.
    for (let i = 0; i < 10; i += 1) {
      await advance(20);
      transport.emitRemoteAudio({ pcm: new Int16Array(320).fill(8000), sampleRate: 16_000, channels: 1 });
    }
    await advance(350);

    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'resumed' }),
    ]);
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(0);
    await runtime.endSession('spec-young-onset', 'test');
  });

  it('keeps the first end of speech for the resume check across a second-pass restart', async () => {
    takeOverHoldTimer();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('One.'), replyScript('Two.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, logger: spy,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await start(runtime, 'spec-revise-onset');

    stt.emit({ text: 'call priya', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(100);
    // The caller resumed 50 ms ago; the corrected transcript restarts the turn after it.
    stt.emitSpeechStarted({ startedAgoMs: 50 });
    stt.emit({ text: 'Call Priya Raghunathan.', isFinal: true, speechFinal: true, replaces: true });
    await until(() => expect(llm.seenMessages).toHaveLength(2));
    await advance(100);
    for (let i = 0; i < 5; i += 1) {
      transport.emitRemoteAudio({ pcm: new Int16Array(320).fill(8000), sampleRate: 16_000, channels: 1 });
    }
    await advance(150);

    expect(logged(info, 'voice speculative turn abandoned').map(f => f.reason)).toContain('resumed');
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(0);
    await runtime.endSession('spec-revise-onset', 'test');
  });

  it('keeps the finalized words as a user row, with no reply, when the caller hangs up inside the hold', async () => {
    takeOverHoldTimer();
    const { wm, saved } = recordingMemory();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, workingMemory: wm,
    });
    await start(runtime, 'spec-hangup');

    stt.emit({ text: 'never mind', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await runtime.endSession('spec-hangup', 'test');
    await advance(350);

    expect(tts.requests).toHaveLength(0);
    expect(inboundContents(events)).toEqual([]);
    // The speculative turn never happened (no reply), but the principal's words are in the
    // transcript, so the post-call follow-up sees an instruction given just before hang-up (#2922).
    expect(saved).toEqual(['user:never mind']);
    expect(endedTurnStats(events)).toMatchObject({ turns: 0, bargeInCancels: 0 });
  });

  it('answers the utterance after the mic returns when a mute lands inside the hold', async () => {
    takeOverHoldTimer();
    const llm = new FakeStreamProvider([replyScript('Unheard.'), replyScript('Hello back.')]);
    const tts = new SlowTtsProvider(2, 0);
    const { runtime, stt, transport, events } = makeRuntime({
      llm, tts, turnHoldMs: 350, speculativeTurnStart: true, pauseGraceMs: 60_000,
    });
    await start(runtime, 'spec-mute');

    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    transport.emitCallerMuted(true);
    await advance(350);
    await runtime.awaitIdle('spec-mute');
    expect(tts.requests).toHaveLength(0);
    expect(inboundContents(events)).toEqual([]);

    transport.emitCallerMuted(false);
    await runtime.awaitIdle('spec-mute');
    expect(inboundContents(events)).toEqual(['hello curia']);
    expect(tts.requests.map(r => r.text)).toEqual(['Hello back.']);
    await runtime.endSession('spec-mute', 'test');
  });

  it('drops an early start still queued behind a cancelled turn, so that turn\'s words join', async () => {
    // The first turn is parked reading history when the caller adds to it: the
    // barge-in cancels it, but it is still unwinding when the second hold closes.
    const { wm, reads } = gatedHistoryMemory();
    const { logger: spy, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Booked.'), replyScript('Booked.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 0),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      turnHoldMs: 30,
      speculativeTurnStart: true,
      logger: spy,
    });
    await start(runtime, 'spec-chained');

    stt.emit({ text: 'book the boardroom', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    // Confirmed, then cancelled by the barge-in below while parked.
    await until(() => expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(1));
    stt.emit({ text: 'for Thursday at ten', isFinal: true, speechFinal: true, confidence: 0.9 });
    // The hold closes while the cancelled turn is still parked.
    await until(() => expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'changed' }),
    ]));
    reads.open();
    await runtime.awaitIdle('spec-chained');

    // One reply, to the whole request, as the queue path joins it.
    expect(llm.seenMessages).toHaveLength(1);
    expect(lastUserMessage(llm, 0)).toEqual({ role: 'user', content: 'book the boardroom for Thursday at ten' });
    await runtime.endSession('spec-chained', 'test');
  });

  it('drops the carry and answers the second pass alone when its longer text no longer fits with the carry', async () => {
    // A turn cancelled before any audio leaves "hello" as a carry; the early start
    // on "call bob" fits with it (14 of 16 bytes), the second pass "Call, Bob!!!"
    // has the same words but does not (18).
    const { wm, reads } = gatedHistoryMemory();
    const { logger: spy, info } = spyLogger();
    const warn = vi.mocked(spy.warn);
    const llm = new FakeStreamProvider([replyScript('Calling Bob.'), replyScript('Calling Bob.')]);
    const { runtime, stt, events } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 0),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      turnHoldMs: 350,
      maxUtteranceBytes: 16,
      speculativeTurnStart: true,
      logger: spy,
    });
    await start(runtime, 'spec-carry-bytes');

    stt.emit({ text: 'hello', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    await until(() => expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(1));
    // Barge in on the parked turn, then let it unwind: it leaves "hello" as the carry.
    stt.emit({ text: 'call bob', isFinal: false, confidence: 0.9 });
    reads.open();
    await runtime.awaitIdle('spec-carry-bytes');

    stt.emit({ text: 'call bob', isFinal: true, speechFinal: true, confidence: 0.9 });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    expect(lastUserMessage(llm, 0)).toEqual({ role: 'user', content: 'hello call bob' });
    stt.emit({ text: 'Call, Bob!!!', isFinal: true, speechFinal: true, replaces: true });
    await runtime.awaitIdle('spec-carry-bytes');

    expect(logged(info, 'voice speculative turn abandoned')).toEqual([
      expect.objectContaining({ reason: 'changed' }),
    ]);
    // Only the first turn's confirm: the second pass was never confirmed.
    expect(logged(info, 'voice speculative turn confirmed')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      'joined voice utterance exceeded maxUtteranceBytes; dropping the carried-over part',
    );
    expect(inboundContents(events)).toEqual(['hello', 'Call, Bob!!!']);
    const stored = JSON.stringify(await wm.getHistory('voice:spec-carry-bytes', 'coordinator', { raw: true }));
    expect(stored).not.toContain('hello Call, Bob!!!');
    expect(stored).toContain('Call, Bob!!!');
    await runtime.endSession('spec-carry-bytes', 'test');
  });

  it('holds an early start queued behind a cancelled turn when the mic mutes, until it returns', async () => {
    const { wm, reads } = gatedHistoryMemory();
    const llm = new FakeStreamProvider([replyScript('Booked.'), replyScript('Booked.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 0),
      workingMemory: wm,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      turnHoldMs: 30,
      speculativeTurnStart: true,
      pauseGraceMs: 60_000,
    });
    await start(runtime, 'spec-chained-mute');

    stt.emit({ text: 'book the boardroom', isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    await new Promise(r => setTimeout(r, 60));
    stt.emit({ text: 'for Thursday at ten', isFinal: true, speechFinal: true, confidence: 0.9 });
    transport.emitCallerMuted(true);
    await new Promise(r => setTimeout(r, 60));
    reads.open();
    await runtime.awaitIdle('spec-chained-mute');
    expect(llm.seenMessages).toHaveLength(0);

    transport.emitCallerMuted(false);
    await runtime.awaitIdle('spec-chained-mute');
    expect(llm.seenMessages).toHaveLength(1);
    expect(lastUserMessage(llm, 0)).toEqual({ role: 'user', content: 'book the boardroom for Thursday at ten' });
    await runtime.endSession('spec-chained-mute', 'test');
  });

  it('runs no tool when the caller barges in while the confirmed turn is still saving their words', async () => {
    takeOverHoldTimer();
    // The user-row write parks, so the barge-in lands after the hold confirmed the
    // turn but before its tool call is released.
    const writes = new Gate();
    const wm = {
      addTurn: async () => {
        await writes.pass();
      },
      getHistory: async () => [],
    } as unknown as WorkingMemory;
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'email-send', input: {} }], usage, provenance }],
    ]);
    const invokeTool = vi.fn(async () => ({ content: 'sent' }));
    const { runtime, stt } = makeRuntime({
      llm, tts: new SlowTtsProvider(2, 0), turnHoldMs: 350, speculativeTurnStart: true, workingMemory: wm, invokeTool,
    });
    await start(runtime, 'spec-confirm-barge');

    stt.emit({ text: 'send that to Bob', isFinal: true, speechFinal: true });
    await until(() => expect(llm.seenMessages).toHaveLength(1));
    await advance(350);
    await until(() => expect(writes.calls).toBe(1));
    stt.emit({ text: 'no wait', isFinal: false, confidence: 0.9 });
    writes.open();
    await advance(0);
    await runtime.awaitIdle('spec-confirm-barge');

    expect(invokeTool).not.toHaveBeenCalled();
    await runtime.endSession('spec-confirm-barge', 'test');
  });

  it('waits for the hold as before when a turn is already running', async () => {
    const llm = new FakeStreamProvider([replyScript('First.'), replyScript('Second.')]);
    // The first reply holds before its first frame, so its turn is still running.
    const tts = new HoldingTtsProvider();
    const { runtime, stt, events } = makeRuntime({
      llm, tts, turnHoldMs: 50, speculativeTurnStart: true,
    });
    await start(runtime, 'spec-busy');

    stt.emit({ text: 'first thing', isFinal: true, speechFinal: true });
    await until(() => expect(tts.requests).toHaveLength(1));
    stt.emit({ text: 'mm', isFinal: true, speechFinal: true });
    // No second model call starts behind the running turn.
    await new Promise(r => setTimeout(r, 20));
    expect(llm.seenMessages).toHaveLength(1);
    tts.release();
    await until(() => expect(inboundContents(events)).toHaveLength(2));
    await runtime.awaitIdle('spec-busy');
    expect(inboundContents(events)).toEqual(['first thing', 'mm']);
    await runtime.endSession('spec-busy', 'test');
  });
});

describe('VoiceRuntime first-token turn kind (#2271)', () => {
  // Greetings also log round 0, so ADR-038's user-turn gate needs turnKind to
  // leave them out: they send no tools and are the call's cold first request.
  it('tags the greeting and user-turn first-token lines with turnKind', async () => {
    const info = vi.fn();
    const spyLogger: Logger = {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => spyLogger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript('Hello there.'), replyScript('Sure thing.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger: spyLogger });

    await runtime.startSession({
      sessionId: 'turn-kind',
      conversationId: 'voice:turn-kind',
      roomName: 'voice-turn-kind',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: true,
    });
    await runtime.awaitIdle('turn-kind');

    stt.emit({ text: 'what is on today', isFinal: true, speechFinal: true, confidence: 0.95 });
    await until(() => {
      expect(info.mock.calls.filter(([, msg]) => msg === 'voice llm first token')).toHaveLength(2);
    });

    const kinds = info.mock.calls
      .filter(([, msg]) => msg === 'voice llm first token')
      .map(([fields]) => (fields as { turnKind?: string }).turnKind);
    expect(kinds).toEqual(['greeting', 'user']);
  });
});

// #2922: the duration cap's warning is spoken after the reply in progress, never
// across it, and it is recorded as something Curia said.
describe('VoiceRuntime.announce (#2922)', () => {
  it('waits for the running reply, speaks the line, and records it', async () => {
    const wm = WorkingMemory.createInMemory();
    const events: string[] = [];
    class LoggingTts extends SlowTtsProvider {
      override async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
        events.push(`start ${opts.text}`);
        yield* super.synthesize(opts);
        events.push(`end ${opts.text}`);
      }
    }
    const tts = new LoggingTts(20, 5);
    const llm = new FakeStreamProvider([replyScript('Here is your week.')]);
    const { runtime, stt } = makeRuntime({ llm, tts, workingMemory: wm });
    await runtime.startSession({
      sessionId: 's-announce',
      conversationId: 'voice:s-announce',
      roomName: 'voice-s-announce',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'what is on this week', isFinal: true, speechFinal: true });
    await vi.waitFor(() => expect(tts.requests.length).toBeGreaterThan(0));
    await runtime.announce('s-announce', 'Heads-up: two minutes left.');
    await runtime.awaitIdle('s-announce');

    expect(events).toEqual([
      'start Here is your week.',
      'end Here is your week.',
      'start Heads-up: two minutes left.',
      'end Heads-up: two minutes left.',
    ]);
    const rows = await wm.getTranscriptRows('voice:s-announce', 'coordinator');
    expect(rows.at(-1)).toMatchObject({ role: 'assistant', content: 'Heads-up: two minutes left.' });
  });

  it('keeps both the reply and the warning in the next turn\'s context', async () => {
    const wm = WorkingMemory.createInMemory();
    const llm = new FakeStreamProvider([replyScript('Here is your week.'), replyScript('Second one it is.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(1, 1), workingMemory: wm });
    await runtime.startSession({
      sessionId: 's-announce-ctx',
      conversationId: 'voice:s-announce-ctx',
      roomName: 'voice-s-announce-ctx',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'what is on this week', isFinal: true, speechFinal: true });
    await vi.waitFor(() => expect(llm.seenMessages.length).toBe(1));
    await runtime.announce('s-announce-ctx', 'Heads-up: two minutes left.');
    stt.emit({ text: 'go with the second one', isFinal: true, speechFinal: true });
    await vi.waitFor(() => expect(llm.seenMessages.length).toBe(2));

    const context = llm.seenMessages[1]!.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(context).toContain('Here is your week.');
    expect(context).toContain('Heads-up: two minutes left.');
  });

  it('does nothing for a session that is not live', async () => {
    const tts = new SlowTtsProvider(1, 1);
    const { runtime } = makeRuntime({ llm: new FakeStreamProvider([]), tts });
    await runtime.announce('no-such-session', 'Heads-up.');
    expect(tts.requests).toEqual([]);
  });
});

describe('VoiceRuntime agendas (#2322)', () => {
  const agenda = {
    agendaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    title: 'Q3 review',
    topics: ['Pipeline'],
    role: null,
    context: 'Board wants a status.',
    source: 'principal' as const,
    sensitivity: 'internal' as const,
    scheduledFor: null,
    history: [],
  };

  function systemText(messages: Message[]): string {
    return messages
      .filter((message) => message.role === 'system' && typeof message.content === 'string')
      .map((message) => message.content as string)
      .join('\n');
  }

  function storeWithAppend() {
    const base = fakeStore();
    const appendAgendaLoad = vi.fn(async () => undefined);
    const store = Object.assign(base.store, { appendAgendaLoad });
    return { store, appendAgendaLoad };
  }

  it('preloaded agenda appears in every turn\'s system prompt', async () => {
    const llm = new FakeStreamProvider([
      replyScript('Hello.'),
      replyScript('Still here.'),
    ]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(1, 1) });
    await runtime.startSession({
      sessionId: 's-preload',
      conversationId: 'voice:s-preload',
      roomName: 'voice-s-preload',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
      agendas: { loaded: [agenda], index: [] },
    });
    stt.emit({ text: 'let us start', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-preload');
    stt.emit({ text: 'next', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-preload');
    expect(llm.seenMessages.length).toBeGreaterThanOrEqual(2);
    for (const messages of llm.seenMessages) {
      expect(systemText(messages)).toContain('Q3 review');
      expect(systemText(messages)).toContain('Board wants a status.');
    }
  });

  it('a successful meeting-agenda-load result adds the agenda to the next turn\'s prompt and records the load', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'meeting-agenda-load', input: { agenda_id: agenda.agendaId } }], usage, provenance }],
      replyScript('Loaded.'),
      replyScript('Continuing.'),
    ]);
    const { store, appendAgendaLoad } = storeWithAppend();
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      store,
      invokeTool: async () => ({ content: JSON.stringify({ agenda }) }),
    });
    await runtime.startSession({
      sessionId: 's-load',
      conversationId: 'voice:s-load',
      roomName: 'voice-s-load',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
      agendas: {
        loaded: [],
        index: [{ agendaId: agenda.agendaId, title: agenda.title, scheduledFor: null }],
      },
    });
    stt.emit({ text: 'use the q3 agenda', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-load');
    stt.emit({ text: 'go on', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-load');

    const first = systemText(llm.seenMessages[0] ?? []);
    expect(first).toContain(agenda.agendaId);
    expect(first).toContain('Ask the caller if you are unsure');
    expect(first).not.toContain('Board wants a status.');

    const last = systemText(llm.seenMessages[llm.seenMessages.length - 1] ?? []);
    expect(last).toContain('Board wants a status.');
    expect(last).not.toContain('Ask the caller if you are unsure');
    expect(appendAgendaLoad).toHaveBeenCalledOnce();
  });

  // #2922: the post-call follow-up needs to know what the call's tools did; the
  // model never sees the action line.
  it('records each tool\'s action line on the session, keeping it from the model', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'task-create', input: { title: 'OKR reminder' } }], usage, provenance }],
      replyScript('Done.'),
    ]);
    const base = fakeStore();
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      store: base.store,
      invokeTool: async () => ({
        content: '{"task_id":"t-1"}',
        actionLine: 'created task t-1 "OKR reminder"',
        // A hand-off's coordinator lines: each is its own entry, none folded into "and N more".
        moreActionLines: ['coordinator did: created task t-2 "Second reminder"', 'coordinator did: created task t-3 "Third reminder"'],
      }),
    });
    await runtime.startSession({
      sessionId: 's-actions',
      conversationId: 'voice:s-actions',
      roomName: 'voice-s-actions',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'remind me before the OKR call', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-actions');

    expect(base.callActions).toEqual([
      'created task t-1 "OKR reminder"',
      'coordinator did: created task t-2 "Second reminder"',
      'coordinator did: created task t-3 "Third reminder"',
    ]);
    expect(JSON.stringify(llm.seenMessages)).not.toContain('created task t-');
  });

  // #2428: a hand-off that waits on the call must stop when the turn is cancelled.
  it('passes the turn\'s abort signal to tool calls', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'async-offramp', input: { brief: 'x', mode: 'now' } }], usage, provenance }],
      replyScript('Okay.'),
    ]);
    let seen: unknown;
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      invokeTool: async (_call, ctx) => {
        seen = (ctx as { signal?: unknown } | undefined)?.signal;
        return { content: '{"completed":true}' };
      },
    });
    await runtime.startSession({
      sessionId: 's-signal',
      conversationId: 'voice:s-signal',
      roomName: 'voice-s-signal',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'set that up', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-signal');
    expect(seen).toBeInstanceOf(AbortSignal);
  });

  // #2428: the tool now succeeds for an agenda the call already holds.
  it('asking again for an agenda already open records no second load', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'meeting-agenda-load', input: { agenda_id: agenda.agendaId } }], usage, provenance }],
      replyScript('Here it is.'),
    ]);
    const { store, appendAgendaLoad } = storeWithAppend();
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      store,
      invokeTool: async () => ({ content: JSON.stringify({ agenda }) }),
    });
    await runtime.startSession({
      sessionId: 's-reopen',
      conversationId: 'voice:s-reopen',
      roomName: 'voice-s-reopen',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
      agendas: { loaded: [agenda], index: [] },
    });
    stt.emit({ text: 'pull up the agenda', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-reopen');
    expect(appendAgendaLoad).not.toHaveBeenCalled();
  });

  it('a failed meeting-agenda-load leaves prompt and store untouched', async () => {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'meeting-agenda-load', input: { agenda_id: agenda.agendaId } }], usage, provenance }],
      replyScript('Cannot.'),
      replyScript('Still queued.'),
    ]);
    const { store, appendAgendaLoad } = storeWithAppend();
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      store,
      invokeTool: async () => ({ content: 'That agenda has expired.', is_error: true }),
    });
    await runtime.startSession({
      sessionId: 's-load-fail',
      conversationId: 'voice:s-load-fail',
      roomName: 'voice-s-load-fail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
      agendas: {
        loaded: [],
        index: [{ agendaId: agenda.agendaId, title: agenda.title, scheduledFor: null }],
      },
    });
    stt.emit({ text: 'use the q3 agenda', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-load-fail');
    stt.emit({ text: 'go on', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-load-fail');

    const last = systemText(llm.seenMessages[llm.seenMessages.length - 1] ?? []);
    expect(last).toContain('Ask the caller if you are unsure');
    expect(last).not.toContain('Board wants a status.');
    expect(appendAgendaLoad).not.toHaveBeenCalled();
  });
});

describe('VoiceRuntime meeting notes (#2347)', () => {
  function systemText(messages: Message[]): string {
    return messages
      .filter((message) => message.role === 'system' && typeof message.content === 'string')
      .map((message) => message.content as string)
      .join('\n');
  }

  // The handler writes the mark; the runtime only reads its (audited) result.
  async function callWithNotes(toolResult: { content: string; is_error?: boolean }) {
    const llm = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [{ id: 'c1', name: 'meeting-notes-start', input: { recap: true } }], usage, provenance }],
      replyScript('Sure.'),
      replyScript('Go on.'),
    ]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      invokeTool: async () => toolResult,
    });
    await runtime.startSession({
      sessionId: 's-notes',
      conversationId: 'voice:s-notes',
      roomName: 'voice-s-notes',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'keep notes and send me a recap', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-notes');
    stt.emit({ text: 'first item', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-notes');
    return llm;
  }

  it('restates a recap in every later turn\'s prompt after a successful result', async () => {
    const llm = await callWithNotes({ content: JSON.stringify({ notes_on: true, recap: true }) });
    expect(systemText(llm.seenMessages[0] ?? [])).not.toContain('## Meeting notes');
    const last = systemText(llm.seenMessages[llm.seenMessages.length - 1] ?? []);
    expect(last).toContain('## Meeting notes');
    expect(last).toContain('Do not hand the recap off');
  });

  it('restates notes without a recap when none was asked for', async () => {
    const llm = await callWithNotes({ content: JSON.stringify({ notes_on: true, recap: false }) });
    const last = systemText(llm.seenMessages[llm.seenMessages.length - 1] ?? []);
    expect(last).toContain('A recap goes out only if an agenda topic');
  });

  it('leaves notes off after a failed result', async () => {
    const llm = await callWithNotes({ content: 'Notes could not be started for this call.', is_error: true });
    const last = systemText(llm.seenMessages[llm.seenMessages.length - 1] ?? []);
    expect(last).not.toContain('## Meeting notes');
  });

  it('does not speak into a muted call and ends it after the pause grace', async () => {
    vi.useFakeTimers();
    try {
      const saved: string[] = [];
      const workingMemory = {
        addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
          saved.push(`${turn.role}:${turn.content}`);
        },
      } as unknown as WorkingMemory;
      const llm = new FakeStreamProvider([replyScript('Hi there.')]);
      const { store, endReasons } = fakeStore();
      const { runtime, stt, transport } = makeRuntime({
        llm,
        store,
        workingMemory,
        pauseGraceMs: 120_000,
      });

      await runtime.startSession({
        sessionId: 's-pause',
        conversationId: 'voice:s-pause',
        roomName: 'voice-s-pause',
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: false,
      });

      transport.emitCallerMuted(true);
      stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
      await runtime.awaitIdle('s-pause');
      expect(transport.publishedFrames.length).toBe(0);
      expect(llm.seenMessages).toHaveLength(0);
      expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual([]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(endReasons).toContain('pause_grace');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the call when the mic unmutes before the pause grace', async () => {
    vi.useFakeTimers();
    try {
      const llm = new FakeStreamProvider([[]]);
      const { store, endReasons } = fakeStore();
      const { runtime, transport } = makeRuntime({
        llm,
        store,
        pauseGraceMs: 120_000,
      });

      await runtime.startSession({
        sessionId: 's-unpause',
        conversationId: 'voice:s-unpause',
        roomName: 'voice-s-unpause',
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: false,
      });

      transport.emitCallerMuted(true);
      transport.emitCallerMuted(false);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(endReasons).not.toContain('pause_grace');
    } finally {
      vi.useRealTimers();
    }
    // endSession uses the real clock; the fake-timer block already checked the grace.
  });

  it('answers a held utterance when the mic returns, and survives several mute cycles', async () => {
    const saved: string[] = [];
    const workingMemory = {
      addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
        saved.push(`${turn.role}:${turn.content}`);
      },
      getHistory: async () => saved.map((row) => {
        const split = row.indexOf(':');
        return { role: row.slice(0, split), content: row.slice(split + 1) };
      }),
    } as unknown as WorkingMemory;
    const llm = new FakeStreamProvider([replyScript('Hello back.')]);
    const { store, endReasons } = fakeStore();
    const { runtime, stt, transport } = makeRuntime({
      llm,
      store,
      workingMemory,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-hold',
      conversationId: 'voice:s-hold',
      roomName: 'voice-s-hold',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    for (let i = 0; i < 3; i += 1) {
      transport.emitCallerMuted(true);
      transport.emitCallerMuted(false);
    }
    transport.emitCallerMuted(true);
    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('s-hold');
    expect(llm.seenMessages).toHaveLength(0);
    expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual([]);

    transport.emitCallerMuted(false);
    await runtime.awaitIdle('s-hold');
    expect(llm.seenMessages).toHaveLength(1);
    expect(saved).toContain('assistant:Hello back.');
    expect(endReasons).not.toContain('pause_grace');
    await runtime.endSession('s-hold', 'test');
  });

  it('cancels speech when the mic mutes mid-reply and does not save the unheard reply', async () => {
    const saved: string[] = [];
    const workingMemory = {
      addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
        saved.push(`${turn.role}:${turn.content}`);
      },
      getHistory: async () => [],
      purgeExpired: async () => 0,
    } as unknown as WorkingMemory;
    const llm = new FakeStreamProvider([replyScript('A long answer.')]);
    // The reply reaches TTS and holds before its first frame, so the mute lands mid-reply, unheard.
    const tts = new HoldingTtsProvider({ frames: 0 });
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts,
      workingMemory,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-mid',
      conversationId: 'voice:s-mid',
      roomName: 'voice-s-mid',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await until(() => {
      expect(tts.requests.length).toBeGreaterThan(0);
    });
    const clearsBefore = transport.clearQueuedAudioCount;
    transport.emitCallerMuted(true);
    // Audio already queued in the transport must not play after the mute.
    expect(transport.clearQueuedAudioCount).toBe(clearsBefore + 1);
    await runtime.awaitIdle('s-mid');
    expect(tts.cancelled.size).toBeGreaterThan(0);
    expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual([]);
    await runtime.endSession('s-mid', 'test');
  });

  it('does not save a sentence that was sent to TTS but muted before its first frame', async () => {
    const saved: string[] = [];
    const workingMemory = {
      addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
        saved.push(`${turn.role}:${turn.content}`);
      },
      getHistory: async () => saved.map((row) => {
        const split = row.indexOf(':');
        return { role: row.slice(0, split), content: row.slice(split + 1) };
      }),
      purgeExpired: async () => 0,
    } as unknown as WorkingMemory;
    // The second sentence reaches TTS but its first frame never comes before the mute.
    class SlowSecondSentenceTts extends SlowTtsProvider {
      readonly asked: string[] = [];
      override async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
        this.asked.push(opts.text);
        if (opts.text.includes('Never heard')) {
          await new Promise<void>(resolve => {
            if (opts.signal?.aborted) resolve();
            opts.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        yield* super.synthesize(opts);
      }
    }
    const llm = new FakeStreamProvider([replyScript('First one. Never heard this part.')]);
    const tts = new SlowSecondSentenceTts(3, 5);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts,
      workingMemory,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-queued',
      conversationId: 'voice:s-queued',
      roomName: 'voice-s-queued',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await until(() => {
      expect(tts.asked).toContain('Never heard this part.');
    });
    transport.emitCallerMuted(true);
    await runtime.awaitIdle('s-queued');
    expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual(['assistant:First one.']);
    await runtime.endSession('s-queued', 'test');
  });

  it('passes channels.voice.first_clause_min_words through to the reply chunking (#2831)', async () => {
    const speak = async (firstClauseMinWords: number | undefined): Promise<string[]> => {
      const llm = new FakeStreamProvider([replyScript('Good morning, my friend and boss, your first meeting is at nine. Then lunch.')]);
      const tts = new SlowTtsProvider(1, 0);
      const { runtime, stt } = makeRuntime({ llm, tts, firstClauseMinWords });
      await runtime.startSession({
        sessionId: 's-clause',
        conversationId: 'voice:s-clause',
        roomName: 'voice-s-clause',
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: false,
      });
      stt.emit({ text: 'what is on today', isFinal: true, speechFinal: true });
      await runtime.awaitIdle('s-clause');
      await runtime.endSession('s-clause', 'test');
      return tts.requests.map((request) => request.text);
    };
    expect(await speak(2)).toEqual(['Good morning,', 'my friend and boss, your first meeting is at nine.', 'Then lunch.']);
    expect(await speak(undefined)).toEqual(['Good morning, my friend and boss,', 'your first meeting is at nine.', 'Then lunch.']);
  });

  it('saves the heard sentence when mute lands after the first frame, and does not replay the rest', async () => {
    const saved: string[] = [];
    const workingMemory = {
      addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
        saved.push(`${turn.role}:${turn.content}`);
      },
      getHistory: async () => saved.map((row) => {
        const split = row.indexOf(':');
        return { role: row.slice(0, split), content: row.slice(split + 1) };
      }),
      purgeExpired: async () => 0,
    } as unknown as WorkingMemory;
    const llm = new FakeStreamProvider([replyScript('Heard this. The rest stays quiet.')]);
    // Holds the first sentence after one frame, so the mute lands while it plays.
    const tts = new HoldingTtsProvider();
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts,
      workingMemory,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-heard',
      conversationId: 'voice:s-heard',
      roomName: 'voice-s-heard',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(transport);
    transport.emitCallerMuted(true);
    await runtime.awaitIdle('s-heard');
    expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual(['assistant:Heard this.']);
    expect(saved.some((row) => row.includes('The rest stays quiet'))).toBe(false);

    transport.emitCallerMuted(false);
    await runtime.awaitIdle('s-heard');
    expect(llm.seenMessages).toHaveLength(1);
    expect(tts.requests.map((request) => request.text)).toEqual(['Heard this.']);
    await runtime.endSession('s-heard', 'test');
  });

  it('an idle mute does not replay a later barge-in as its own turn', async () => {
    // Holds the turn in its prelude, so the barge-in cancels it before any audio.
    const { outbound, reads } = gatedOutboundContext();
    const llm = new FakeStreamProvider([replyScript('Afternoon only.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-idle-barge',
      conversationId: 'voice:s-idle-barge',
      roomName: 'voice-s-idle-barge',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    transport.emitCallerMuted(true);
    transport.emitCallerMuted(false);
    stt.emit({ text: "what's on my calendar?", isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    // The barge-in is an interim; its final comes later. A stale hold would
    // speak the first half alone in the gap between them.
    stt.emit({ text: 'just the', isFinal: false, speechFinal: false, confidence: 0.9 });
    reads.open();
    // The cancelled turn unwinds here; a stale hold would drain its carry now,
    // on the same chain, and reach the model with the first half alone.
    await runtime.awaitIdle('s-idle-barge');
    expect(llm.seenMessages).toHaveLength(0);
    stt.emit({ text: 'just the afternoon', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('s-idle-barge');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: "what's on my calendar? just the afternoon",
    });
    await runtime.endSession('s-idle-barge', 'test');
  });

  it('an unmute with no pause in effect does not speak a barge-in carry alone', async () => {
    // Holds the turn in its prelude, so the barge-in cancels it before any audio.
    const { outbound, reads } = gatedOutboundContext();
    const llm = new FakeStreamProvider([replyScript('Afternoon only.'), replyScript('Afternoon only.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-stray-unmute',
      conversationId: 'voice:s-stray-unmute',
      roomName: 'voice-s-stray-unmute',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: "what's on my calendar?", isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(1));
    stt.emit({ text: 'just the', isFinal: false, speechFinal: false, confidence: 0.9 });
    reads.open();
    // The cancelled turn has unwound and left its carry.
    await runtime.awaitIdle('s-stray-unmute');
    // A Mute-button release (curia.mute=user, or the track unmuting) with no
    // background pause before it.
    transport.emitCallerMuted(false);
    await runtime.awaitIdle('s-stray-unmute');
    stt.emit({ text: 'just the afternoon', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('s-stray-unmute');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: "what's on my calendar? just the afternoon",
    });
    await runtime.endSession('s-stray-unmute', 'test');
  });

  it('a mute and unmute during the greeting leave no hold for a later barge-in', async () => {
    // Holds each turn in its prelude until the test lets it on.
    const { outbound, reads } = gatedOutboundContext();
    const llm = new FakeStreamProvider([replyScript('Afternoon only.'), replyScript('Afternoon only.')]);
    const { runtime, stt, transport } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(2, 1),
      outboundContextService: outbound,
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
      pauseGraceMs: 60_000,
    });
    await runtime.startSession({
      sessionId: 's-greet-mute',
      conversationId: 'voice:s-greet-mute',
      roomName: 'voice-s-greet-mute',
      agentToken: 'tok',
      caller: principalCaller(),
    });

    // The greeting is still loading context: no audio yet.
    await until(() => expect(reads.calls).toBe(1));
    transport.emitCallerMuted(true);
    transport.emitCallerMuted(false);
    reads.release();
    await runtime.awaitIdle('s-greet-mute');
    expect(llm.seenMessages).toHaveLength(0);

    stt.emit({ text: "what's on my calendar?", isFinal: true, speechFinal: true });
    await until(() => expect(reads.calls).toBe(2));
    stt.emit({ text: 'just the', isFinal: false, speechFinal: false, confidence: 0.9 });
    reads.open();
    // The cancelled turn unwinds here; a stale hold would drain its carry now,
    // on the same chain, and reach the model with the first half alone.
    await runtime.awaitIdle('s-greet-mute');
    expect(llm.seenMessages).toHaveLength(0);
    stt.emit({ text: 'just the afternoon', isFinal: true, speechFinal: true, confidence: 0.9 });
    await runtime.awaitIdle('s-greet-mute');

    expect(llm.seenMessages).toHaveLength(1);
    const messages = llm.seenMessages[0]!;
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: "what's on my calendar? just the afternoon",
    });
    await runtime.endSession('s-greet-mute', 'test');
  });

  it('keeps a muted utterance when the pause grace ends the call', async () => {
    vi.useFakeTimers();
    try {
      const saved: string[] = [];
      const workingMemory = {
        addTurn: async (_conversationId: string, _agentId: string, turn: { role: string; content: string }) => {
          saved.push(`${turn.role}:${turn.content}`);
        },
      } as unknown as WorkingMemory;
      const llm = new FakeStreamProvider([replyScript('Hi there.')]);
      const { store, endReasons } = fakeStore();
      const { runtime, stt, transport } = makeRuntime({
        llm,
        store,
        workingMemory,
        pauseGraceMs: 120_000,
      });
      await runtime.startSession({
        sessionId: 's-queued',
        conversationId: 'voice:s-queued',
        roomName: 'voice-s-queued',
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: false,
      });

      transport.emitCallerMuted(true);
      stt.emit({ text: 'hello curia', isFinal: true, speechFinal: true });
      await runtime.awaitIdle('s-queued');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(endReasons).toContain('pause_grace');
      expect(saved).toContain('user:hello curia');
      expect(saved.filter((row) => row.startsWith('assistant:'))).toEqual([]);
      expect(llm.seenMessages).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // #2347: one recap, one path. The delegation sentence must agree with the
  // meeting-notes-start and async-offramp descriptions on the turn that chooses.
  it('names meeting-notes-start for the recap and async-offramp for other after-call sends', () => {
    const prompt = buildVoiceSystemPrompt({
      specialistRoster: '- @ceo-inbox: the principal\'s inbox',
      audience: { liveTurn: true },
    });
    expect(prompt).toContain('reading the principal\'s inbox');
    expect(prompt).toContain('A recap of this call is meeting-notes-start.');
    // #2428: a message to anyone, and work needing the vault, scheduling or browsing.
    expect(prompt).toContain('or a message to anyone goes to async-offramp');
  });
});

describe('VoiceRuntime audio timing telemetry (#2379)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function spyLogger(): { logger: Logger; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
    const info = vi.fn();
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(),
      info,
      warn,
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    return { logger, info, warn };
  }

  function infoFields(info: ReturnType<typeof vi.fn>, message: string): Array<Record<string, unknown>> {
    return info.mock.calls
      .filter(([, msg]) => msg === message)
      .map(([fields]) => fields as Record<string, unknown>);
  }

  /** TTS with 100 ms frames, delivered much faster than real time. */
  class BigFrameTtsProvider extends SlowTtsProvider {
    override async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
      for await (const frame of super.synthesize(opts)) {
        yield { ...frame, pcm: new Int16Array(2400) };
      }
    }
  }

  it('logs the end-of-speech wait, queue wait and last word → first audio on the TTFA line', async () => {
    const { logger, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger });
    await runtime.startSession({
      sessionId: 'gap',
      conversationId: 'voice:gap',
      roomName: 'voice-gap',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'what is on today', isFinal: true, speechFinal: true, speechStartedAgoMs: 1500, speechEndedAgoMs: 400 });
    await runtime.awaitIdle('gap');

    const [ttfa] = infoFields(info, 'voice time-to-first-audio');
    expect(ttfa).toBeDefined();
    const wait = ttfa!['voice.end_of_speech_wait_ms'] as number;
    const queued = ttfa!['voice.turn_queue_wait_ms'] as number;
    const toAudio = ttfa!['voice.last_word_to_audio_ms'] as number;
    expect(wait).toBeGreaterThanOrEqual(400);
    expect(queued).toBeGreaterThanOrEqual(0);
    expect(toAudio).toBeGreaterThanOrEqual(wait + queued);
  });

  it('omits the gap fields when the utterance had no word timings, never reusing an older one', async () => {
    const { logger, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.'), replyScript('Okay.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger });
    await runtime.startSession({
      sessionId: 'gap-stale',
      conversationId: 'voice:gap-stale',
      roomName: 'voice-gap-stale',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });

    stt.emit({ text: 'what is on today', isFinal: true, speechFinal: true, speechEndedAgoMs: 400 });
    await runtime.awaitIdle('gap-stale');
    // A final with no word timings: its gap is unknown, not the previous one's.
    stt.emit({ text: 'and tomorrow', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('gap-stale');

    const lines = infoFields(info, 'voice time-to-first-audio');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveProperty(['voice.end_of_speech_wait_ms']);
    expect(lines[1]).not.toHaveProperty(['voice.end_of_speech_wait_ms']);
    expect(lines[1]).not.toHaveProperty(['voice.last_word_to_audio_ms']);
  });

  it('logs barge-in detect time and queued audio at info, and flushes the transport queue', async () => {
    const { logger, info } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('This is a fairly long spoken answer.')], 2);
    const { runtime, stt, transport } = makeRuntime({ llm, tts: new BigFrameTtsProvider(50, 2), logger });
    await runtime.startSession({
      sessionId: 'barge-log',
      conversationId: 'voice:barge-log',
      roomName: 'voice-barge-log',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    // Frozen before the turn, so each 100 ms frame lands that much further ahead of
    // the clock however slowly the runner publishes it.
    vi.useFakeTimers({ toFake: ['Date'] });
    stt.emit({ text: 'tell me a story', isFinal: true, speechFinal: true });
    await until(() => expect(transport.publishedFrames.length).toBeGreaterThan(5));
    transport.queuedMs = 840;

    stt.emit({ text: 'actually wait', isFinal: false, confidence: 0.9, speechStartedAgoMs: 350 });
    await runtime.awaitIdle('barge-log');

    const [barge] = infoFields(info, 'voice barge-in: cancelled assistant turn');
    expect(barge).toMatchObject({
      'voice.barge_in_detect_ms': 350,
      'voice.barge_in_transport_queued_ms': 840,
      flushed: true,
    });
    // Six or more 100 ms frames were accepted with the clock standing still.
    expect(barge!['voice.barge_in_accepted_ahead_ms']).toBeGreaterThan(500);
    expect(barge!['voice.barge_in_turn_audio_ms']).toBeGreaterThan(500);
    expect(transport.clearQueuedAudioCount).toBe(1);
  });

  it('clears again when a frame finishes publishing after the barge-in flush', async () => {
    const llm = new FakeStreamProvider([replyScript('This is a fairly long spoken answer.')], 2);
    // Holds the third frame inside publishAudio, so barge-in lands mid-publish.
    let releasePublish!: () => void;
    const publishGate = new Promise<void>(resolve => {
      releasePublish = resolve;
    });
    class SlowPublishTransport extends FakeAudioTransport {
      parked = false;
      override async publishAudio(frame: PcmFrame): Promise<void> {
        if (this.publishedFrames.length === 2) {
          this.parked = true;
          await publishGate;
        }
        await super.publishAudio(frame);
      }
    }
    const transport = new SlowPublishTransport();
    const { runtime, stt } = makeRuntime({ llm, transport, tts: new SlowTtsProvider(20, 1) });
    await runtime.startSession({
      sessionId: 'late-frame',
      conversationId: 'voice:late-frame',
      roomName: 'voice-late-frame',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'tell me a story', isFinal: true, speechFinal: true });
    // The third frame is parked inside publishAudio.
    await until(() => expect(transport.parked).toBe(true));

    stt.emit({ text: 'actually wait', isFinal: false, confidence: 0.9 });
    expect(transport.clearQueuedAudioCount).toBe(1);
    releasePublish();
    await runtime.awaitIdle('late-frame');

    expect(transport.clearQueuedAudioCount).toBe(2);
  });

  it('warns with the terms (not the sentence) when a reply names an internal component', async () => {
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript("I'll ask the calendar specialist.")]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger });
    await runtime.startSession({
      sessionId: 'jargon',
      conversationId: 'voice:jargon',
      roomName: 'voice-jargon',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'am I free tomorrow', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('jargon');

    const named = warn.mock.calls.filter(([, msg]) => msg === 'voice reply named an internal component');
    expect(named).toHaveLength(1);
    expect(named[0]![0]).toEqual({ sessionId: 'jargon', terms: ['calendar specialist'] });
  });

  it('logs TTS chunks that arrive slower than real time as starved, and a call summary', async () => {
    const { logger, info, warn } = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    // 160-sample frames are 6.7 ms of audio at 24 kHz, delivered every 20 ms of a
    // frozen clock that this TTS moves itself, so the gaps are exact.
    class ClockedTtsProvider extends SlowTtsProvider {
      override async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
        for await (const frame of super.synthesize(opts)) {
          vi.setSystemTime(Date.now() + 20);
          yield frame;
        }
      }
    }
    const { runtime, stt } = makeRuntime({ llm, tts: new ClockedTtsProvider(5, 1), logger });
    await runtime.startSession({
      sessionId: 'starve',
      conversationId: 'voice:starve',
      roomName: 'voice-starve',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    stt.emit({ text: 'hello there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('starve');

    const [chunk] = infoFields(info, 'voice TTS chunk delivered');
    expect(chunk).toMatchObject({ starvedCount: 4, chars: 5, aborted: false });
    expect(chunk!['voice.tts_starved_ms']).toBeGreaterThan(0);

    // A call shorter than one window stays quiet until it ends.
    expect(
      warn.mock.calls.filter(
        ([, msg]) => msg === 'voice speech delivery is falling behind playback; the caller hears gaps',
      ),
    ).toHaveLength(0);

    await runtime.endSession('starve', 'test');
    const [summary] = infoFields(info, 'voice session audio summary');
    expect(summary).toMatchObject({ 'voice.tts_chunks': 1, 'voice.tts_starved_count': 4 });
    // It is judged when it ends: 33 ms of audio, 60 ms dry.
    const starved = warn.mock.calls.filter(
      ([, msg]) => msg === 'voice speech delivery is falling behind playback; the caller hears gaps',
    );
    expect(starved).toHaveLength(1);
    expect(starved[0]![0]).toMatchObject({ sessionId: 'starve' });
  });

  it('warns once a window of TTS audio is starved past the threshold (#2831)', async () => {
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    // Fifteen 1 s frames, each arriving 1.2 s after the last: 200 ms dry per
    // frame after the first, 2.8 s starved in 15 s of audio, past the 5% line.
    class LaggingTtsProvider implements TextToSpeechProvider {
      readonly id = 'lagging-tts';
      async *synthesize(): AsyncIterable<PcmFrame> {
        for (let i = 0; i < 15; i += 1) {
          vi.setSystemTime(Date.now() + 1200);
          yield { pcm: new Int16Array(24000), sampleRate: 24000, channels: 1 };
        }
      }
      cancel(): void {}
    }
    const { runtime, stt } = makeRuntime({ llm, tts: new LaggingTtsProvider(), logger });
    await runtime.startSession({
      sessionId: 'starve-warn',
      conversationId: 'voice:starve-warn',
      roomName: 'voice-starve-warn',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    stt.emit({ text: 'hello there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('starve-warn');
    const isStarveWarning = ([, msg]: unknown[]) =>
      msg === 'voice speech delivery is falling behind playback; the caller hears gaps';
    // The window closed mid-call at 15 s: the warning is out before hangup.
    expect(warn.mock.calls.filter(isStarveWarning)).toHaveLength(1);
    // Ending the call adds no second warning.
    await runtime.endSession('starve-warn', 'test');

    const warned = warn.mock.calls.filter(isStarveWarning);
    expect(warned).toHaveLength(1);
    expect(warned[0]![0]).toMatchObject({
      sessionId: 'starve-warn',
      'voice.tts_audio_ms': 15000,
      'voice.tts_starved_ms': 2800,
    });
  });

  it('counts audio delivered before a synthesis error toward the final starvation window (#2831)', async () => {
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    // Three 1 s frames 1.2 s apart (400 ms starved in 3 s of audio), then the read fails.
    class FailingTtsProvider implements TextToSpeechProvider {
      readonly id = 'failing-tts';
      async *synthesize(): AsyncIterable<PcmFrame> {
        for (let i = 0; i < 3; i += 1) {
          vi.setSystemTime(Date.now() + 1200);
          yield { pcm: new Int16Array(24000), sampleRate: 24000, channels: 1 };
        }
        throw new Error('read failed');
      }
      cancel(): void {}
    }
    const { runtime, stt } = makeRuntime({ llm, tts: new FailingTtsProvider(), logger });
    await runtime.startSession({
      sessionId: 'starve-throw',
      conversationId: 'voice:starve-throw',
      roomName: 'voice-starve-throw',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    stt.emit({ text: 'hello there', isFinal: true, speechFinal: true });
    await runtime.awaitIdle('starve-throw');
    expect(warn.mock.calls.some(([, msg]) => msg === 'TTS synthesis failed')).toBe(true);

    await runtime.endSession('starve-throw', 'test');
    const warned = warn.mock.calls.filter(
      ([, msg]) => msg === 'voice speech delivery is falling behind playback; the caller hears gaps',
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]![0]).toMatchObject({
      'voice.tts_audio_ms': 3000,
      'voice.tts_starved_ms': 400,
    });
  });
});

describe('VoiceRuntime barge-in on speech onset (#2401)', () => {
  // These tests decide outcomes by comparing timestamps (is Curia still audible,
  // which inbound audio is after the onset) and by the onset/confirm timers. None
  // of that may ride on how fast the runner is (#2539), so each test freezes the
  // clock before its turn starts; the two timer windows are advanced by hand.
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Freeze Date.now() so the audibility and onset arithmetic is exact. */
  function freezeClock(): void {
    vi.useFakeTimers({ toFake: ['Date'] });
  }

  /** Freeze Date.now() and take over the timers, for tests that wait out a window. */
  function takeOverClock(): void {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  }

  /** Release the fake clock and let any TTS loop stalled on a faked timer finish. */
  async function releaseClock(): Promise<void> {
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
  }

  function spyLogger(): { logger: Logger; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
    const info = vi.fn();
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(),
      info,
      warn,
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    return { logger, info, warn };
  }

  const BARGE_IN_LOG = 'voice barge-in: cancelled assistant turn';
  const UNCONFIRMED_LOG = 'voice barge-in on speech onset was not followed by speech';

  /** 20 ms of 16 kHz inbound audio at a steady amplitude. 8000 ≈ -12 dBFS; 50 ≈ -56 dBFS. */
  const inboundFrame = (amplitude: number): PcmFrame => ({
    pcm: new Int16Array(320).fill(amplitude),
    sampleRate: 16_000,
    channels: 1,
  });
  const LOUD = 8000;
  const ECHO = 50;
  /**
   * Deepgram reports an onset a few hundred ms after the audio it marks, so audio
   * handed over right after the event mostly played after the onset. An onset at 0 ms
   * would put a same-millisecond chunk wholly before it.
   */
  const ONSET_LAG_MS = 200;

  function emitInbound(transport: FakeAudioTransport, amplitude: number, frames: number): void {
    for (let i = 0; i < frames; i += 1) transport.emitRemoteAudio(inboundFrame(amplitude));
  }

  /** TTS whose frames hold a full second each, so Curia stays audible after publishing. */
  class LongFrameTtsProvider extends SlowTtsProvider {
    override async *synthesize(opts: TtsSynthesizeOptions): AsyncIterable<PcmFrame> {
      for await (const frame of super.synthesize(opts)) {
        yield { ...frame, pcm: new Int16Array(frame.sampleRate) };
      }
    }
  }

  async function speakingSession(overrides: Partial<Parameters<typeof makeRuntime>[0]> = {}) {
    // Freeze Date before the turn starts, so the first published frame stays audible
    // however long the runner pauses afterwards. An earlier session in this test may
    // already have frozen it.
    if (!vi.isFakeTimers()) freezeClock();
    const spy = spyLogger();
    const llm = new FakeStreamProvider([replyScript('This is a fairly long spoken answer.'), replyScript('Okay.')], 3);
    // One-second frames keep Curia audible well past the first publish, however
    // slowly the runner schedules the test (short frames lapse within ~7 ms).
    const tts = (overrides.tts ?? new LongFrameTtsProvider(50, 5)) as SlowTtsProvider;
    const rig = makeRuntime({ llm, logger: spy.logger, ...overrides, tts });
    await rig.runtime.startSession({
      sessionId: 'onset',
      conversationId: 'voice:onset',
      roomName: 'voice-onset',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    rig.stt.emit({ text: 'tell me a long story', isFinal: true, speechFinal: true });
    await waitForPublishedFrame(rig.transport);
    expect(rig.transport.publishedFrames.length).toBeGreaterThan(0);
    return { ...rig, ...spy, tts };
  }

  function bargeIns(info: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return info.mock.calls.filter(([, msg]) => msg === BARGE_IN_LOG).map(([fields]) => fields as Record<string, unknown>);
  }

  it('barges in on speech onset backed by the caller\'s level, before any transcript', async () => {
    const { runtime, stt, transport, tts, info } = await speakingSession();

    stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(transport, LOUD, 5);

    expect(tts.cancelled.size).toBeGreaterThan(0);
    expect(transport.clearQueuedAudioCount).toBe(1);
    const [line] = bargeIns(info);
    expect(line).toMatchObject({ trigger: 'speech_start', turnActive: true, flushed: true, 'voice.barge_in_caller_dbfs': -12.2 });
    expect(line!['voice.barge_in_detect_ms']).toEqual(expect.any(Number));
    await runtime.endSession('onset', 'test');
  });

  it('counts voiced audio that arrived before the onset event did', async () => {
    const { runtime, stt, transport, tts } = await speakingSession();

    // Deepgram reports onset a few hundred ms late; the frames since then count.
    emitInbound(transport, LOUD, 6);
    stt.emitSpeechStarted({ startedAgoMs: 200 });

    expect(tts.cancelled.size).toBeGreaterThan(0);
    await runtime.endSession('onset', 'test');
  });

  it('ignores an onset when the caller\'s audio stays at echo level (echo guard)', async () => {
    // Long frames keep Curia audible past the onset window, so the ignored onset is logged.
    const { runtime, stt, transport, tts, info } = await speakingSession();
    // Each published frame adds a second of audio; the timers stop publishing once
    // faked, so queue enough that Curia is still audible when the window lapses.
    await until(() => expect(transport.publishedFrames.length).toBeGreaterThanOrEqual(4));
    takeOverClock();

    stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(transport, ECHO, 40);

    expect(tts.cancelled.size).toBe(0);
    expect(transport.clearQueuedAudioCount).toBe(0);
    expect(bargeIns(info)).toEqual([]);
    // The onset window lapses: the ignored onset logs the caller's level, for tuning the threshold.
    await vi.advanceTimersByTimeAsync(1_000);
    const ignored = info.mock.calls.filter(([, msg]) => msg === 'voice speech onset below barge-in level; Curia kept talking');
    expect(ignored.map(([fields]) => fields)).toEqual([
      expect.objectContaining({ 'voice.speech_start_caller_dbfs': -56.3, minDbfs: -35 }),
    ]);
    expect(tts.cancelled.size).toBe(0);
    await releaseClock();
    await runtime.endSession('onset', 'test');
  });

  it('ignores loud audio from before the onset', async () => {
    const { runtime, stt, transport, tts } = await speakingSession();

    emitInbound(transport, LOUD, 10);
    vi.setSystemTime(Date.now() + 50);
    stt.emitSpeechStarted({ startedAgoMs: 0 });
    emitInbound(transport, ECHO, 10);

    expect(tts.cancelled.size).toBe(0);
    await runtime.awaitIdle('onset');
    await runtime.endSession('onset', 'test');
  });

  it('ignores a loud chunk that arrived just before the onset, though it shares the onset\'s millisecond', async () => {
    const { runtime, stt, transport, tts } = await speakingSession();

    // One transport chunk: ten frames (200 ms of audio) handed over together, all of
    // it before the onset that follows at once. Each frame ends one frame before the next.
    emitInbound(transport, LOUD, 10);
    stt.emitSpeechStarted({ startedAgoMs: 0 });
    emitInbound(transport, ECHO, 10);

    expect(tts.cancelled.size).toBe(0);
    await runtime.awaitIdle('onset');
    await runtime.endSession('onset', 'test');
  });

  it('honours a raised threshold', async () => {
    const { runtime, stt, transport, tts } = await speakingSession({ bargeInSpeechStartMinDbfs: -6 });

    stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(transport, LOUD, 20); // ≈ -12 dBFS, under -6

    expect(tts.cancelled.size).toBe(0);
    await runtime.awaitIdle('onset');
    await runtime.endSession('onset', 'test');
  });

  it('does nothing on onset when disabled; the transcript gate still barges in', async () => {
    const { runtime, stt, transport, tts, info } = await speakingSession({ bargeInOnSpeechStart: false });

    stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(transport, LOUD, 20);
    expect(tts.cancelled.size).toBe(0);

    stt.emit({ text: 'actually wait', isFinal: false, confidence: 0.9 });
    expect(tts.cancelled.size).toBeGreaterThan(0);
    expect(bargeIns(info)[0]).toMatchObject({ trigger: 'transcript' });
    await runtime.endSession('onset', 'test');
  });

  it('does not barge in on onset before any audio has played', async () => {
    const spy = spyLogger();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    // The model is still thinking: nothing is audible yet. The latch fires when the
    // turn has reached the model, so the turn is active before the onset lands.
    let streamStarted: () => void = () => {};
    const started = new Promise<void>(resolve => {
      streamStarted = resolve;
    });
    const llm: LLMProvider = {
      id: 'held',
      async chat() {
        throw new Error('unused');
      },
      async *stream() {
        streamStarted();
        await gate;
        yield* replyScript('Done.');
      },
    };
    const { runtime, stt, transport } = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger: spy.logger });
    await runtime.startSession({
      sessionId: 'onset',
      conversationId: 'voice:onset',
      roomName: 'voice-onset',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    stt.emit({ text: 'what is on today', isFinal: true, speechFinal: true });

    await started;

    // The turn is active and the held model has published nothing: only the audioQueued guard stops a cancel.
    stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(transport, LOUD, 10);
    expect(bargeIns(spy.info)).toEqual([]);

    release();
    await runtime.awaitIdle('onset');
    expect(transport.publishedFrames.length).toBeGreaterThan(0);
    await runtime.endSession('onset', 'test');
  });

  it('warns when an onset barge-in is not followed by words, and not when it is', async () => {
    // The first session freezes Date before its turn starts, so all four are built on a
    // frozen Date; the timers are taken over only after, to advance the windows by hand.
    const unconfirmed = await speakingSession();
    const confirmed = await speakingSession();
    const shortReply = await speakingSession();
    const echoFragment = await speakingSession();
    takeOverClock();

    unconfirmed.stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(unconfirmed.transport, LOUD, 5);

    confirmed.stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(confirmed.transport, LOUD, 5);
    confirmed.stt.emit({ text: 'hold on a second', isFinal: false, confidence: 0.9 });

    // A reply too short to start a barge-in still confirms one: it was the caller.
    shortReply.stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(shortReply.transport, LOUD, 5);
    shortReply.stt.emit({ text: 'no', isFinal: true, confidence: 0.9 });

    // A low-confidence fragment does not: echo can produce one.
    echoFragment.stt.emitSpeechStarted({ startedAgoMs: ONSET_LAG_MS });
    emitInbound(echoFragment.transport, LOUD, 5);
    echoFragment.stt.emit({ text: 'no', isFinal: false, confidence: 0.1 });

    // Just short of the confirm window nothing has warned yet; past it, the unconfirmed ones do.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(unconfirmed.warn.mock.calls.filter(([, msg]) => msg === UNCONFIRMED_LOG)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const unconfirmedWarnings = (rig: { warn: ReturnType<typeof vi.fn> }) =>
      rig.warn.mock.calls.filter(([, msg]) => msg === UNCONFIRMED_LOG);
    expect(unconfirmedWarnings(unconfirmed)).toHaveLength(1);
    expect(unconfirmedWarnings(confirmed)).toHaveLength(0);
    expect(unconfirmedWarnings(shortReply)).toHaveLength(0);
    expect(unconfirmedWarnings(echoFragment)).toHaveLength(1);
    await releaseClock();
    for (const rig of [unconfirmed, confirmed, shortReply, echoFragment]) await rig.runtime.endSession('onset', 'test');
  });

  it('drops a finished reply\'s queued tail on barge-in', async () => {
    const spy = spyLogger();
    const llm = new FakeStreamProvider([replyScript('Sure.')]);
    const { runtime, stt, transport, events } = makeRuntime({ llm, tts: new LongFrameTtsProvider(2, 1), logger: spy.logger });
    await runtime.startSession({
      sessionId: 'tail',
      conversationId: 'voice:tail',
      roomName: 'voice-tail',
      agentToken: 'tok',
      caller: principalCaller(),
      openingGreeting: false,
    });
    // Frozen before the turn, so the two seconds of audio stay ahead of the clock
    // however long the runner pauses before the interim below.
    freezeClock();
    stt.emit({ text: 'quick one', isFinal: true, speechFinal: true });
    // The turn is over, but two seconds of its audio are still ahead of the clock.
    await runtime.awaitIdle('tail');

    stt.emit({ text: 'thanks that is all', isFinal: false, confidence: 0.9 });
    expect(transport.clearQueuedAudioCount).toBe(1);
    expect(bargeIns(spy.info)[0]).toMatchObject({ trigger: 'transcript', turnActive: false, flushed: true });

    // Flushed once: later interims find nothing queued.
    stt.emit({ text: 'thanks that is all really', isFinal: false, confidence: 0.9 });
    expect(transport.clearQueuedAudioCount).toBe(1);
    await runtime.endSession('tail', 'test');
    // Not a cancelled turn: the reply had finished.
    expect(endedTurnStats(events)).toMatchObject({ bargeInCancels: 0 });
  });

  it('counts the transport\'s playout latency as audible, then drops it once flushed', async () => {
    async function finishedReply(latencyMs: number | undefined) {
      const spy = spyLogger();
      const llm = new FakeStreamProvider([replyScript('Sure.')]);
      const rig = makeRuntime({ llm, tts: new SlowTtsProvider(2, 1), logger: spy.logger });
      rig.transport.playoutLatencyMs = latencyMs;
      await rig.runtime.startSession({
        sessionId: 'tail',
        conversationId: 'voice:tail',
        roomName: 'voice-tail',
        agentToken: 'tok',
        caller: principalCaller(),
        openingGreeting: false,
      });
      // Frozen before the turn, so the playout latency cannot lapse while the runner
      // is paused; then the reply's few ms of audio are moved past the estimate.
      freezeClock();
      rig.stt.emit({ text: 'quick one', isFinal: true, speechFinal: true });
      await rig.runtime.awaitIdle('tail');
      vi.setSystemTime(Date.now() + 50);
      return { ...rig, ...spy };
    }

    // Signal-like: PulseAudio may still be playing the reply.
    const signal = await finishedReply(2_000);
    signal.stt.emit({ text: 'thanks that is all', isFinal: false, confidence: 0.9 });
    expect(signal.transport.clearQueuedAudioCount).toBe(1);
    expect(bargeIns(signal.info)[0]).toMatchObject({ trigger: 'transcript', turnActive: false, flushed: true });
    // The flush emptied it, latency included.
    signal.stt.emit({ text: 'thanks that is all really', isFinal: false, confidence: 0.9 });
    expect(signal.transport.clearQueuedAudioCount).toBe(1);
    await signal.runtime.endSession('tail', 'test');

    // No declared latency: past the estimate, nothing is left to drop.
    const plain = await finishedReply(undefined);
    plain.stt.emit({ text: 'thanks that is all', isFinal: false, confidence: 0.9 });
    expect(plain.transport.clearQueuedAudioCount).toBe(0);
    await plain.runtime.endSession('tail', 'test');
  });
});

describe('VoiceRuntime principal turn callback (#2862)', () => {
  async function callerTurns(
    caller: ReturnType<typeof principalCaller>,
    onPrincipalTurn: (now: Date) => Promise<void>,
    sessionId: string,
  ) {
    const llm = new FakeStreamProvider([replyScript('Sure.'), replyScript('Done.')]);
    const { runtime, stt } = makeRuntime({ llm, tts: new SlowTtsProvider(1, 1), onPrincipalTurn });
    await runtime.startSession({
      sessionId,
      conversationId: `voice:${sessionId}`,
      roomName: `voice-${sessionId}`,
      agentToken: 'tok',
      openingGreeting: false,
      caller,
    });
    stt.emit({ text: 'first', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(sessionId);
    stt.emit({ text: 'second', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(sessionId);
    return llm;
  }

  it('calls it once per principal user turn', async () => {
    const onPrincipalTurn = vi.fn(async () => {});
    await callerTurns(principalCaller(), onPrincipalTurn, 'opt-principal');
    expect(onPrincipalTurn).toHaveBeenCalledTimes(2);
    expect(onPrincipalTurn).toHaveBeenCalledWith(expect.any(Date));
  });

  it('does not call it for a non-principal caller', async () => {
    const onPrincipalTurn = vi.fn(async () => {});
    await callerTurns(partnerCaller(), onPrincipalTurn, 'opt-partner');
    expect(onPrincipalTurn).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', async () => { throw new Error('state write failed'); }],
    ['throws synchronously', (() => { throw new Error('boom'); }) as () => Promise<void>],
  ])('does not fail the turn when the callback %s', async (_label, cb) => {
    const onPrincipalTurn = vi.fn(cb);
    const llm = await callerTurns(principalCaller(), onPrincipalTurn, `opt-throw-${_label.replace(' ', '-')}`);
    expect(onPrincipalTurn).toHaveBeenCalledTimes(2);
    expect(llm.seenMessages).toHaveLength(2);
  });
});

describe('VoiceRuntime principal priorities (#2363)', () => {
  const PRIORITIES_DOC = '---\ntitle: Priorities\nas_of: 2026-11-20\n---\n\n## Close the Series A\nRunway.\n';

  const systemText = systemTextOf;

  function warnLogger() {
    const warn = vi.fn();
    const log = {
      debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), trace: vi.fn(),
      child: () => log,
    } as unknown as Logger;
    return { log, warn };
  }

  /** Greeting plus two caller turns; returns each LLM call's system prompt. */
  async function runCall(opts: {
    sessionId: string;
    readPriorities?: () => Promise<string | null>;
    caller?: ReturnType<typeof principalCaller>;
    logger?: Logger;
    historyReadTimeoutMs?: number;
  }): Promise<string[]> {
    const llm = new FakeStreamProvider([replyScript('Hi.'), replyScript('Sure.'), replyScript('Done.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      readPriorities: opts.readPriorities,
      logger: opts.logger,
      historyReadTimeoutMs: opts.historyReadTimeoutMs,
    });
    await runtime.startSession({
      sessionId: opts.sessionId,
      conversationId: `voice:${opts.sessionId}`,
      roomName: `voice-${opts.sessionId}`,
      agentToken: 'tok',
      caller: opts.caller ?? principalCaller(),
    });
    await runtime.awaitIdle(opts.sessionId);
    stt.emit({ text: 'what should I focus on', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(opts.sessionId);
    stt.emit({ text: 'thanks', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(opts.sessionId);
    expect(llm.seenMessages).toHaveLength(3);
    return llm.seenMessages.map(systemText);
  }

  it('reads the priorities once per session and puts them in every caller turn\'s prompt', async () => {
    const readPriorities = vi.fn(async () => PRIORITIES_DOC);
    const [, ...turns] = await runCall({ sessionId: 'prio-once', readPriorities });

    expect(readPriorities).toHaveBeenCalledTimes(1);
    const block = formatPrioritiesPromptBlock(PRIORITIES_DOC)!;
    expect(turns).toHaveLength(2);
    for (const prompt of turns) {
      expect(prompt).toContain(block);
      expect(prompt).toContain('## Close the Series A');
    }
  });

  it('keeps the priorities out of the opening greeting, so a call never opens on them', async () => {
    const without = await runCall({ sessionId: 'prio-greet-baseline' });
    const [greeting] = await runCall({ sessionId: 'prio-greet', readPriorities: async () => PRIORITIES_DOC });
    expect(greeting).toBe(without[0]);
  });

  it('does not hold the greeting for a slow priorities read', async () => {
    const reads = new Gate();
    const llm = new FakeStreamProvider([replyScript('Hi.')]);
    const { runtime } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      readPriorities: async () => { await reads.pass(); return PRIORITIES_DOC; },
      historyReadTimeoutMs: GATED_READ_TIMEOUT_MS,
    });
    await runtime.startSession({
      sessionId: 'prio-greet-slow',
      conversationId: 'voice:prio-greet-slow',
      roomName: 'voice-prio-greet-slow',
      agentToken: 'tok',
      caller: principalCaller(),
    });
    await runtime.awaitIdle('prio-greet-slow');
    expect(llm.seenMessages).toHaveLength(1);
    reads.open();
  });

  it('leaves the prompt unchanged when there is no priorities document', async () => {
    const without = await runCall({ sessionId: 'prio-none-baseline' });
    const missing = await runCall({ sessionId: 'prio-none', readPriorities: async () => null });
    const blank = await runCall({ sessionId: 'prio-blank', readPriorities: async () => '  \n' });
    expect(missing).toEqual(without);
    expect(blank).toEqual(without);
  });

  it('logs a warning and carries on without priorities when the read fails', async () => {
    const { log, warn } = warnLogger();
    const without = await runCall({ sessionId: 'prio-fail-baseline' });
    const prompts = await runCall({
      sessionId: 'prio-fail',
      readPriorities: async () => { throw new Error('db down'); },
      logger: log,
    });
    expect(prompts).toEqual(without);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'prio-fail' }),
      'priorities read failed; call proceeds without priorities',
    );
  });

  it('carries on without priorities when the read misses the voice deadline', async () => {
    const { log, warn } = warnLogger();
    const reads = new Gate();
    const prompts = await runCall({
      sessionId: 'prio-slow',
      readPriorities: async () => { await reads.pass(); return PRIORITIES_DOC; },
      logger: log,
      historyReadTimeoutMs: 20,
    });
    reads.open();
    for (const prompt of prompts) expect(prompt).not.toContain('## Principal priorities');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'prio-slow', timeoutMs: 20 }),
      'priorities read exceeded the voice deadline; call proceeds without priorities',
    );
  });

  it('warns about an oversized priorities document but still injects it', async () => {
    const { log, warn } = warnLogger();
    const big = `## Big\n${'x'.repeat(DEFAULT_PINNED_CONTEXT_WARN_CHARS)}\n`;
    const [, turn] = await runCall({ sessionId: 'prio-big', readPriorities: async () => big, logger: log });
    expect(turn).toContain(formatPrioritiesPromptBlock(big)!);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'prio-big', chars: big.length }),
      'priorities document exceeds the size warning threshold — injected in full',
    );
  });

  it('never reads or injects the priorities for a non-principal caller', async () => {
    const readPriorities = vi.fn(async () => PRIORITIES_DOC);
    const prompts = await runCall({ sessionId: 'prio-partner', readPriorities, caller: partnerCaller() });
    expect(readPriorities).not.toHaveBeenCalled();
    for (const prompt of prompts) expect(prompt).not.toContain('Close the Series A');
  });

  it('fences the document so its own headings and fences cannot break out', () => {
    const block = formatPrioritiesPromptBlock('## A\n```\ncode\n```\n')!;
    expect(block).toContain('````\n## A\n```\ncode\n```\n````');
  });
});

describe('VoiceRuntime sent today (#2922)', () => {
  const SENT = '## Sent today\n- 6:01 PM: email from the principal\'s mailbox, to "dana@example.com"';

  /** Greeting plus two caller turns; returns each LLM call's messages. */
  async function runCall(opts: {
    sessionId: string;
    readSentToday?: (now: Date) => Promise<string | null>;
    caller?: ReturnType<typeof principalCaller>;
    logger?: Logger;
    historyReadTimeoutMs?: number;
  }): Promise<Message[][]> {
    const llm = new FakeStreamProvider([replyScript('Hi.'), replyScript('Sure.'), replyScript('Done.')]);
    const { runtime, stt } = makeRuntime({
      llm,
      tts: new SlowTtsProvider(1, 1),
      readSentToday: opts.readSentToday,
      logger: opts.logger,
      historyReadTimeoutMs: opts.historyReadTimeoutMs,
    });
    await runtime.startSession({
      sessionId: opts.sessionId,
      conversationId: `voice:${opts.sessionId}`,
      roomName: `voice-${opts.sessionId}`,
      agentToken: 'tok',
      caller: opts.caller ?? principalCaller(),
    });
    await runtime.awaitIdle(opts.sessionId);
    stt.emit({ text: 'who sent the email to Dana', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(opts.sessionId);
    stt.emit({ text: 'thanks', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(opts.sessionId);
    expect(llm.seenMessages).toHaveLength(3);
    return llm.seenMessages;
  }

  it('reads it on every caller turn and puts it in the extended segment, not the greeting', async () => {
    const readSentToday = vi.fn(async () => SENT);
    const [greeting, ...turns] = await runCall({ sessionId: 'sent-turns', readSentToday });

    expect(readSentToday).toHaveBeenCalledTimes(2);
    expect(systemTextOf(greeting!)).not.toContain('## Sent today');
    for (const messages of turns) {
      const extended = messages.filter(m => m.role === 'system' && m.cacheSegment === 'extended');
      expect(extended.some(m => String(m.content).includes(SENT))).toBe(true);
    }
  });

  it('carries on without it when the read fails or misses the deadline', async () => {
    const reads = new Gate();
    const error = vi.fn();
    const warn = vi.fn();
    const log = {
      debug: vi.fn(), info: vi.fn(), warn, error, fatal: vi.fn(), trace: vi.fn(),
      child: () => log,
    } as unknown as Logger;
    const failed = await runCall({
      sessionId: 'sent-fail',
      readSentToday: async () => { throw new Error('db down'); },
      logger: log,
    });
    const slow = await runCall({
      sessionId: 'sent-slow',
      readSentToday: async () => { await reads.pass(); return SENT; },
      logger: log,
      historyReadTimeoutMs: 20,
    });
    reads.open();
    for (const messages of [...failed, ...slow]) expect(systemTextOf(messages)).not.toContain('## Sent today');
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sent-fail' }),
      'sent-today read failed; turn proceeds without it',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sent-slow', timeoutMs: 20 }),
      'sent-today read exceeded the voice deadline; turn proceeds without it',
    );
  });

  it('never reads or injects it for a non-principal caller', async () => {
    const readSentToday = vi.fn(async () => SENT);
    const calls = await runCall({ sessionId: 'sent-partner', readSentToday, caller: partnerCaller() });
    expect(readSentToday).not.toHaveBeenCalled();
    for (const messages of calls) expect(systemTextOf(messages)).not.toContain('## Sent today');
  });
});

describe('VoiceRuntime intent check (#2765)', () => {
  async function runCall(sessionId: string, caller: ReturnType<typeof principalCaller>) {
    const llm = new FakeStreamProvider([replyScript('Hi.'), replyScript('Done.')]);
    const { runtime, stt, events } = makeRuntime({ llm, tts: new SlowTtsProvider(1, 1) });
    const checks: Array<{ taskEventId: string; conversationId: string; channelId: string; text: string }> = [];
    runtime.setIntentCheck({ check: async (input) => { checks.push(input); } });
    await runtime.startSession({ sessionId, conversationId: `voice:${sessionId}`, roomName: `voice-${sessionId}`, agentToken: 'tok', caller });
    await runtime.awaitIdle(sessionId);
    // The greeting is Curia's own turn: nothing to check.
    expect(checks).toHaveLength(0);
    stt.emit({ text: 'push my two pm to thursday', isFinal: true, speechFinal: true });
    await runtime.awaitIdle(sessionId);
    return { checks, events };
  }

  it("labels the principal's spoken turn once its reply is spoken, keyed on the turn's inbound", async () => {
    const { checks, events } = await runCall('intent-principal', principalCaller());
    const inbound = events.filter((e) => e.type === 'inbound.message');
    expect(inbound).toHaveLength(1);
    expect(checks).toEqual([{
      taskEventId: inbound[0]!.id,
      conversationId: 'voice:intent-principal',
      channelId: 'voice',
      text: 'push my two pm to thursday',
    }]);
  });

  it('does not check a caller who is not the principal', async () => {
    const { checks } = await runCall('intent-partner', partnerCaller());
    expect(checks).toHaveLength(0);
  });
});
