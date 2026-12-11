// turn-runner.ts — VoiceTurnRunner drives a single spoken assistant turn.
//
// Thin voice wrapper over the streaming turn primitive
// (src/agents/llm/streaming-turn.ts, #1552 / #1563). This file owns only voice UX:
// sentence-chunk TTS, filler speech, barge-in AbortSignal semantics, and the
// audible exhaustion fallback. A tool call is raced against the turn signal so
// barge-in unwinds without waiting for the tool; a late result is logged and
// dropped (#2265). Tool-loop / message assembly / round-cap / stream+abort live
// in the shared primitive.
//
// Text AgentRuntime.handleTask also delegates here via a chat-compatible
// openStream adapter over chatWithRetry (ADR-038) — do not fold voice into
// handleTask; both call the same primitive. Cross-link: src/agents/runtime.ts.
// Sibling: #1551 (brain/context + history read model).

import { randomUUID } from 'node:crypto';
import type { Logger } from '../../logger.js';
import type {
  LLMProvider,
  Message,
  ToolCall,
  ToolDefinition,
} from '../../agents/llm/provider.js';
import type { AgentError } from '../../errors/types.js';
import {
  ABORTED_TOOL_RESULT,
  DEFAULT_STREAMING_MAX_ROUNDS,
  StreamUnsupportedError,
  assertStreamingProvider,
  runStreamingToolLoop,
  type StreamingTurnInvokeTool,
} from '../../agents/llm/streaming-turn.js';
import { NO_REASONING } from '../../agents/llm/sampling-options.js';
import { SentenceChunker, type ChunkBoundary } from './sentence-chunker.js';

export { StreamUnsupportedError, DEFAULT_STREAMING_MAX_ROUNDS };

/** Filler spoken before invoking (potentially slow) tools so the line is not silent. */
const DEFAULT_FILLER = 'One moment.';

/** Spoken when the tool loop exhausts without a message_end so the line is not silent. */
const EXHAUSTION_FALLBACK = 'Sorry, I could not finish that — please try again.';

/** Placeholder when voice has no invokeTool bridge (should not happen in production). */
const MISSING_INVOKE_TOOL_RESULT = 'Tool execution is not wired for voice turns yet.';

/**
 * Start the tool, but resolve as soon as the turn aborts. The call keeps
 * running; its eventual result is logged and dropped so it cannot reach the
 * model or the transcript (#2265).
 */
function invokeToolUntilAbort(
  invoke: StreamingTurnInvokeTool,
  call: ToolCall,
  ctx: { messages: Message[] } | undefined,
  signal: AbortSignal,
  log: Logger,
): Promise<{ content: string; is_error?: boolean }> {
  const pending = invoke(call, ctx);
  const cancelled = { content: ABORTED_TOOL_RESULT, is_error: true };

  const discardLateResult = (): void => {
    pending.then(
      () => {
        log.info(
          { tool: call.name, toolCallId: call.id },
          'voice tool result discarded after barge-in',
        );
      },
      (err: unknown) => {
        log.warn(
          { err, tool: call.name, toolCallId: call.id },
          'voice tool failed after barge-in; result discarded',
        );
      },
    );
  };

  // Abort can land inside invoke() before the listener below is attached.
  if (signal.aborted) {
    discardLateResult();
    return Promise.resolve(cancelled);
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      discardLateResult();
      resolve(cancelled);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (result) => {
        // abort() sets the flag before listeners run, so this is the
        // already-handled path: onAbort resolved and will log the result.
        if (signal.aborted) return;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err: unknown) => {
        if (signal.aborted) return;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * What ended the turn's first spoken chunk: a sentence or early clause boundary,
 * the flush before a tool call, or the end of the stream (#2831).
 */
type FirstChunkBoundary = ChunkBoundary | 'before_tools' | 'turn_end';

export interface VoiceTurnRunnerConfig {
  /** LLM provider — must implement stream(). */
  provider: LLMProvider;
  model: string;
  logger: Logger;
  /**
   * Logged on the first-token line. Greetings also open at round 0, so ADR-038's
   * user-turn gate filters on this to leave them out (#2271).
   */
  turnKind?: 'greeting' | 'user';
  /** Optional tools available for this turn. */
  tools?: ToolDefinition[];
  /**
   * `'none'` lists `tools` without letting the model call them: the greeting,
   * so its cached prefix (tools, then system) matches later turns (#2831).
   */
  toolChoice?: 'none';
  /**
   * Invoke a tool and return result text; used when the stream yields tool_use.
   * The second argument is the mutable working transcript (text path splices
   * skill-activate blocks there). Voice forwards it and races the call against
   * the turn's abort signal.
   */
  invokeTool?: StreamingTurnInvokeTool;
  /**
   * Max tool-use rounds. Defaults to DEFAULT_STREAMING_MAX_ROUNDS (8).
   * Intentionally not the coordinator's text-path maxTurns — see streaming-turn.ts.
   */
  maxRounds?: number;
  /** Spoken filler emitted before long tool work. */
  onFiller?: (text: string) => Promise<void>;
  /**
   * Words the turn's first chunk needs before it may go to TTS at a clause
   * boundary rather than a sentence end (#2831). 0 turns it off. Default
   * DEFAULT_FIRST_CLAUSE_MIN_WORDS.
   */
  firstClauseMinWords?: number;
  /** Chunks ready for TTS (sentences, or the first clause of the turn). */
  onSpeechText: (text: string, meta: { streamId: string }) => Promise<void>;
}

export interface VoiceTurnResult {
  /** Full assistant text for this turn (empty when aborted before any output). */
  finalText: string;
  /** True when the turn stopped because the AbortSignal fired (barge-in). */
  aborted: boolean;
  /** Number of tool-use rounds executed. */
  toolRounds: number;
  /** streamId used for onSpeechText / TTS correlation for this turn. */
  streamId: string;
}

/** Thrown when the LLM stream yields a terminal error event. */
export class VoiceTurnError extends Error {
  constructor(
    public readonly agentError: AgentError,
    /** Text already handed to TTS before the stream error, if any. */
    public readonly spokenText: string = '',
  ) {
    super(agentError.message);
    this.name = 'VoiceTurnError';
  }
}

export class VoiceTurnRunner {
  private readonly log: Logger;
  private readonly maxRounds: number;

  constructor(private readonly config: VoiceTurnRunnerConfig) {
    // Refuse to construct against a non-streaming provider — voice must never
    // silently full-buffer then speak (ADR-037).
    assertStreamingProvider(config.provider);
    this.maxRounds = config.maxRounds ?? DEFAULT_STREAMING_MAX_ROUNDS;
    this.log = config.logger.child({ component: 'voice-turn-runner' });
  }

  /**
   * Run one spoken assistant turn. Streams text to onSpeechText and drives the
   * tool loop via the shared streaming primitive. Resolves when the model
   * finishes (message_end) or the signal aborts; throws VoiceTurnError if the
   * stream yields a terminal error.
   */
  async runTurn({ messages, signal }: { messages: Message[]; signal: AbortSignal }): Promise<VoiceTurnResult> {
    const streamId = randomUUID();
    const chunker = new SentenceChunker({ firstClauseMinWords: this.config.firstClauseMinWords });
    const turnStartedAt = Date.now();
    let ttftLogged = false;
    // When the turn's first token arrived, for the first-chunk wait (#2831).
    let firstTokenAt: number | null = null;
    let firstChunkLogged = false;
    // Round in flight when the first text arrives. A round that only calls a tool
    // streams no text, so a first token in round ≥1 includes the tool run and is
    // not model latency. ADR-038's gate keeps round 0 only (#2271).
    let currentRound = 0;
    // Per-round timing for the round log (#2831): the round's own first token,
    // measured from the round's request, unlike llm_ttft_ms which counts from the turn.
    let roundStartedAt = turnStartedAt;
    let roundFirstTokenAt: number | null = null;
    // One filler per turn: a turn can take several tool rounds, and repeating it
    // stuttered ("One moment. One moment. One moment.", #2379).
    let fillerSpoken = false;
    // Everything handed to TTS this turn, so finalText matches what was heard
    // even when we fall out of the loop without a message_end.
    let spokenText = '';
    const speak = async (text: string, boundary: FirstChunkBoundary): Promise<void> => {
      // The silence between the first token and the first TTS request is the
      // chunker waiting for a whole first sentence or clause (#2831). The
      // exhaustion fallback has no first token, so it is not counted.
      if (!firstChunkLogged && firstTokenAt !== null) {
        firstChunkLogged = true;
        this.log.info(
          {
            streamId,
            round: currentRound,
            'voice.first_sentence_wait_ms': Date.now() - firstTokenAt,
            'voice.first_chunk_chars': text.length,
            'voice.first_chunk_boundary': boundary,
          },
          'voice first chunk',
        );
      }
      spokenText = spokenText.length > 0 ? `${spokenText} ${text}` : text;
      await this.config.onSpeechText(text, { streamId });
    };

    const result = await runStreamingToolLoop(messages, {
      provider: this.config.provider,
      model: this.config.model,
      tools: this.config.tools,
      maxRounds: this.maxRounds,
      signal,
      invokeTool: this.config.invokeTool
        ? (call, ctx) => invokeToolUntilAbort(this.config.invokeTool!, call, ctx, signal, this.log)
        : undefined,
      missingInvokeToolResult: MISSING_INVOKE_TOOL_RESULT,
      // Time to first token is the budget; voice never reasons (ADR-048 §3).
      requestOptions: {
        reasoning: NO_REASONING,
        ...(this.config.toolChoice ? { toolChoice: this.config.toolChoice } : {}),
      },
      logger: this.log,
      hooks: {
        beforeRound: ({ round }) => {
          currentRound = round;
          roundStartedAt = Date.now();
          roundFirstTokenAt = null;
        },
        onRoundEnd: ({ round, endedWith, usage, provenance }) => {
          // One line per model call, so a slow first token can be read against the
          // prompt size, cache hits and the endpoint that served it. providerRequestId
          // joins it to the llm.call audit row and OpenRouter's generation lookup.
          // llm_round_wall_ms is not pure model time: it includes TTS backpressure
          // and the llm.call audit publish. See "Latency logs" in docs/dev/voice-setup.md.
          this.log.info(
            {
              streamId,
              model: this.config.model,
              turnKind: this.config.turnKind,
              round,
              endedWith,
              'voice.llm_round_ttft_ms': roundFirstTokenAt === null ? null : roundFirstTokenAt - roundStartedAt,
              'voice.llm_round_wall_ms': Date.now() - roundStartedAt,
              'voice.llm_input_tokens': usage.inputTokens,
              'voice.llm_output_tokens': usage.outputTokens,
              'voice.llm_cache_read_tokens': usage.cacheReadInputTokens,
              'voice.llm_cache_creation_tokens': usage.cacheCreationInputTokens,
              actualModel: provenance.actualModel,
              upstreamProvider: provenance.upstreamProvider,
              providerRequestId: provenance.providerRequestId,
            },
            'voice llm round',
          );
        },
        onTextDelta: async (text) => {
          // The #2831 clocks start on visible text only. Some models stream "\n\n"
          // before a tool call; counting it would put the tool run inside the
          // first-chunk wait and give a silent round a first token.
          if (text.trim().length > 0) {
            const now = Date.now();
            roundFirstTokenAt ??= now;
            firstTokenAt ??= now;
          }
          if (!ttftLogged) {
            ttftLogged = true;
            // info, not debug: this is how prod checks ADR-038's first-speech budget (#2245).
            this.log.info(
              {
                streamId,
                model: this.config.model,
                turnKind: this.config.turnKind,
                llm_ttft_ms: Date.now() - turnStartedAt,
                round: currentRound,
              },
              'voice llm first token',
            );
          }
          for (const chunk of chunker.push(text)) {
            if (signal.aborted) break;
            await speak(chunk.text, chunk.boundary);
          }
        },
        onBeforeTools: async () => {
          // Speak whatever preceded the tool call, then a short filler so the
          // line is not silent while the tool runs.
          const remainder = chunker.flush();
          if (remainder) await speak(remainder, 'before_tools');
          if (this.config.onFiller && !fillerSpoken) {
            fillerSpoken = true;
            await this.config.onFiller(DEFAULT_FILLER);
            // Filler is heard but is not part of the assistant reply transcript.
          }
        },
      },
    });

    if (result.aborted) {
      // Barge-in: drop any buffered partial sentence — it must not be spoken
      // or recorded as a completed assistant turn.
      chunker.reset();
      return { finalText: spokenText, aborted: true, toolRounds: result.toolRounds, streamId };
    }

    if (result.stopReason === 'stream_error' && result.error) {
      chunker.reset();
      this.log.warn(
        { streamId, error: result.error.type, source: result.error.source },
        'voice turn stream error',
      );
      throw new VoiceTurnError(result.error, spokenText);
    }

    if (result.stopReason === 'message_end') {
      // Speak any trailing partial sentence that never hit a boundary.
      const remainder = chunker.flush();
      if (remainder && !signal.aborted) {
        await speak(remainder, 'turn_end');
      }
      // Prefer the model's terminal content when non-empty; otherwise fall back
      // to what was actually handed to TTS (sentence-chunked spokenText) — NOT
      // the primitive's streamedText. Empty message_end.content must not silently
      // persist raw delta concat (#1562 review §3).
      const finalText = result.finalText.length > 0 ? result.finalText : spokenText;
      return { finalText, aborted: signal.aborted, toolRounds: result.toolRounds, streamId };
    }

    // Exhausted or empty stream: flush any buffered text and never leave the
    // principal silent.
    const remainder = chunker.flush();
    if (remainder && !signal.aborted) {
      await speak(remainder, 'turn_end');
    }
    if (spokenText.length === 0 && !signal.aborted) {
      await speak(EXHAUSTION_FALLBACK, 'turn_end');
    }
    return { finalText: spokenText, aborted: signal.aborted, toolRounds: result.toolRounds, streamId };
  }
}
