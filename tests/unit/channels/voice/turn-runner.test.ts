import { describe, it, expect, vi } from 'vitest';
import { createSilentLogger, type Logger } from '../../../../src/logger.js';
import type {
  LLMProvider,
  LLMResponse,
  LLMStreamEvent,
  ToolCall,
} from '../../../../src/agents/llm/provider.js';
import { VoiceTurnRunner, StreamUnsupportedError, VoiceTurnError } from '../../../../src/channels/voice/turn-runner.js';

const logger = createSilentLogger();

const usage = { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const provenance = { requestedModel: 'fake', actualModel: 'fake', providerRequestId: 'req_1' };

/**
 * Fake streaming provider. Each call to stream() consumes the next scripted
 * sequence of events. `delayMs` inserts an await between yields so an abort can
 * interleave.
 */
class FakeStreamProvider implements LLMProvider {
  readonly id = 'fake-stream';
  streamCalls = 0;

  constructor(
    private readonly scripts: LLMStreamEvent[][],
    private readonly delayMs = 0,
  ) {}

  async chat(): Promise<LLMResponse> {
    return { type: 'text', content: '', usage, provenance };
  }

  async *stream(params: { options?: Record<string, unknown> }): AsyncIterable<LLMStreamEvent> {
    const script = this.scripts[this.streamCalls] ?? [];
    this.streamCalls += 1;
    const signal = params.options?.signal as AbortSignal | undefined;
    for (const event of script) {
      if (this.delayMs > 0) await new Promise(r => setTimeout(r, this.delayMs));
      if (signal?.aborted) return;
      yield event;
    }
  }
}

/** Provider missing stream() — used to prove the constructor guard. */
class NoStreamProvider implements LLMProvider {
  readonly id = 'no-stream';
  async chat(): Promise<LLMResponse> {
    return { type: 'text', content: '', usage, provenance };
  }
}

function textDelta(text: string): LLMStreamEvent {
  return { type: 'text_delta', text };
}

describe('VoiceTurnRunner', () => {
  it('refuses a provider without stream()', () => {
    expect(
      () =>
        new VoiceTurnRunner({
          provider: new NoStreamProvider(),
          model: 'fake',
          logger,
          onSpeechText: async () => {},
        }),
    ).toThrow(StreamUnsupportedError);
  });

  it('sentence-chunks streamed text into onSpeechText', async () => {
    const provider = new FakeStreamProvider([
      [
        textDelta('Hello there. '),
        textDelta('How can I '),
        textDelta('help you today? '),
        { type: 'message_end', content: 'Hello there. How can I help you today?', usage, provenance },
      ],
    ]);
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    const result = await runner.runTurn({
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
    });

    expect(spoken).toEqual(['Hello there.', 'How can I help you today?']);
    expect(result.aborted).toBe(false);
    expect(result.finalText).toBe('Hello there. How can I help you today?');
  });

  it('flushes a trailing partial sentence on message_end', async () => {
    const provider = new FakeStreamProvider([
      [textDelta('No terminator here'), { type: 'message_end', content: 'No terminator here', usage, provenance }],
    ]);
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    await runner.runTurn({ messages: [], signal: new AbortController().signal });
    expect(spoken).toEqual(['No terminator here']);
  });

  it('runs the tool loop: filler, invoke, continue with results', async () => {
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: { q: 'weather' } };
    const provider = new FakeStreamProvider([
      // Round 1: model narrates (streamed as deltas) then asks for a tool.
      [textDelta('Let me check. '), { type: 'tool_use', toolCalls: [toolCall], content: 'Let me check.', usage, provenance }],
      // Round 2: model produces the final answer.
      [textDelta('It is sunny. '), { type: 'message_end', content: 'It is sunny.', usage, provenance }],
    ]);

    const spoken: string[] = [];
    const fillers: string[] = [];
    const invokeTool = vi.fn(async (_call: ToolCall) => ({ content: 'sunny, 25C' }));

    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      tools: [{ name: 'lookup', description: 'lookup', input_schema: { type: 'object', properties: {} } }],
      invokeTool,
      onFiller: async text => {
        fillers.push(text);
      },
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    const result = await runner.runTurn({ messages: [{ role: 'user', content: 'weather?' }], signal: new AbortController().signal });

    expect(invokeTool).toHaveBeenCalledOnce();
    expect(invokeTool).toHaveBeenCalledWith(toolCall, expect.objectContaining({ messages: expect.any(Array) }));
    expect(fillers).toEqual(['One moment.']);
    // Preceding text ("Let me check.") is spoken before the filler, then the answer.
    expect(spoken).toContain('Let me check.');
    expect(spoken).toContain('It is sunny.');
    expect(result.toolRounds).toBe(1);
    expect(result.finalText).toBe('It is sunny.');
    expect(provider.streamCalls).toBe(2);
  });

  // A calendar ask took three tool rounds on prod calls (delegate refused, date-resolve,
  // delegate) and the caller heard the filler three times (#2379).
  it('speaks the filler once per turn, however many tool rounds it takes', async () => {
    const call = (id: string, name: string): ToolCall => ({ id, name, input: {} });
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [call('c1', 'delegate')], content: '', usage, provenance }],
      [{ type: 'tool_use', toolCalls: [call('c2', 'date-resolve')], content: '', usage, provenance }],
      [{ type: 'tool_use', toolCalls: [call('c3', 'delegate')], content: '', usage, provenance }],
      [textDelta('You have two things today. '), { type: 'message_end', content: 'You have two things today.', usage, provenance }],
    ]);
    const fillers: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      tools: [{ name: 'delegate', description: 'd', input_schema: { type: 'object', properties: {} } }],
      invokeTool: async () => ({ content: 'ok' }),
      onFiller: async text => {
        fillers.push(text);
      },
      onSpeechText: async () => {},
    });

    const result = await runner.runTurn({ messages: [{ role: 'user', content: 'calendar?' }], signal: new AbortController().signal });

    expect(result.toolRounds).toBe(3);
    expect(fillers).toEqual(['One moment.']);
  });

  it('uses a placeholder tool result when invokeTool is not provided', async () => {
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    let capturedResultContent: string | undefined;
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [toolCall], usage, provenance }],
      [{ type: 'message_end', content: 'ok', usage, provenance }],
    ]);
    // Wrap stream to capture the tool_result content passed on the second call.
    const origStream = provider.stream.bind(provider);
    provider.stream = async function* (params: { messages?: unknown[]; options?: Record<string, unknown> }) {
      if (provider.streamCalls === 1 && Array.isArray(params.messages)) {
        const lastMsg = params.messages[params.messages.length - 1]! as { content: Array<{ content?: string }> };
        capturedResultContent = lastMsg.content[0]!.content;
      }
      yield* origStream(params as never);
    } as never;

    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async () => {},
    });

    await runner.runTurn({ messages: [], signal: new AbortController().signal });
    expect(capturedResultContent).toContain('not wired');
  });

  it('throws VoiceTurnError on a terminal error event', async () => {
    const provider = new FakeStreamProvider([
      [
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
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async () => {},
    });

    const err = await runner.runTurn({
      messages: [],
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VoiceTurnError);
    expect((err as VoiceTurnError).spokenText).toBe('');
  });

  it('attaches already-spoken text to VoiceTurnError on a mid-reply stream error', async () => {
    const spoken: string[] = [];
    const provider = new FakeStreamProvider([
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
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async (text) => {
        spoken.push(text);
      },
    });

    const err = await runner.runTurn({
      messages: [],
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      name: 'VoiceTurnError',
      spokenText: 'You have three things today.',
    });
    expect(spoken).toEqual(['You have three things today.']);
  });

  it('converts a throwing invokeTool into a tool_result error and continues', async () => {
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    let capturedResult: { content?: string; is_error?: boolean } | undefined;
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [toolCall], usage, provenance }],
      [{ type: 'message_end', content: 'recovered', usage, provenance }],
    ]);
    const origStream = provider.stream.bind(provider);
    provider.stream = async function* (params: { messages?: unknown[]; options?: Record<string, unknown> }) {
      if (provider.streamCalls === 1 && Array.isArray(params.messages)) {
        const lastMsg = params.messages[params.messages.length - 1]! as {
          content: Array<{ content?: string; is_error?: boolean }>;
        };
        capturedResult = lastMsg.content[0]!;
      }
      yield* origStream(params as never);
    } as never;

    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      invokeTool: async () => {
        throw new Error('boom');
      },
      onSpeechText: async () => {},
    });

    const result = await runner.runTurn({ messages: [], signal: new AbortController().signal });
    expect(capturedResult?.content).toContain("Tool 'lookup' failed: boom");
    expect(capturedResult?.is_error).toBe(true);
    expect(result.finalText).toBe('recovered');
    expect(result.toolRounds).toBe(1);
  });

  it('accumulates spoken text and speaks a fallback when the tool loop exhausts', async () => {
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    // Eight tool_use rounds with no message_end → hit MAX_TOOL_ROUNDS.
    const scripts: LLMStreamEvent[][] = Array.from({ length: 8 }, () => [
      { type: 'tool_use', toolCalls: [toolCall], usage, provenance },
    ]);
    const provider = new FakeStreamProvider(scripts);
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      invokeTool: async () => ({ content: 'ok' }),
      onFiller: async () => {},
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    const result = await runner.runTurn({ messages: [], signal: new AbortController().signal });
    expect(result.toolRounds).toBe(8);
    expect(spoken).toContain('Sorry, I could not finish that — please try again.');
    expect(result.finalText).toContain('Sorry, I could not finish that — please try again.');
  });

  it('stops cleanly on abort and does not flush the trailing partial sentence', async () => {
    // First a complete sentence (spoken), then a partial that must NOT be flushed
    // once the signal aborts. Delay each yield so the abort lands mid-stream.
    const provider = new FakeStreamProvider(
      [[textDelta('First sentence. '), textDelta('Second partial'), { type: 'message_end', content: 'x', usage, provenance }]],
      5,
    );
    const spoken: string[] = [];
    const controller = new AbortController();
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async text => {
        spoken.push(text);
        // Abort as soon as the first completed sentence is produced.
        controller.abort();
      },
    });

    const result = await runner.runTurn({ messages: [], signal: controller.signal });
    expect(result.aborted).toBe(true);
    // The completed sentence was spoken; the trailing partial was discarded.
    expect(spoken).toEqual(['First sentence.']);
    expect(spoken).not.toContain('Second partial');
  });

  it('returns aborted immediately when the signal is already aborted', async () => {
    const provider = new FakeStreamProvider([[textDelta('never. '), { type: 'message_end', content: 'x', usage, provenance }]]);
    const controller = new AbortController();
    controller.abort();
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    const result = await runner.runTurn({ messages: [], signal: controller.signal });
    expect(result.aborted).toBe(true);
    expect(provider.streamCalls).toBe(0);
    expect(spoken).toEqual([]);
  });

  it('falls back to spokenText when message_end.content is empty', async () => {
    // Multi-round: deltas are spoken via sentence chunker; terminal content is
    // empty. finalText must be the TTS-delivered spokenText, not raw streamedText
    // (#1562 review §3).
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    const provider = new FakeStreamProvider([
      [
        textDelta('Let me check. '),
        { type: 'tool_use', toolCalls: [toolCall], content: 'Let me check.', usage, provenance },
      ],
      [
        textDelta('It is sunny. '),
        { type: 'message_end', content: '', usage, provenance },
      ],
    ]);
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger,
      invokeTool: async () => ({ content: 'ok' }),
      onFiller: async () => {},
      onSpeechText: async text => {
        spoken.push(text);
      },
    });

    const result = await runner.runTurn({
      messages: [],
      signal: new AbortController().signal,
    });

    expect(spoken).toContain('Let me check.');
    expect(spoken).toContain('It is sunny.');
    expect(result.aborted).toBe(false);
    // speak() joins with single spaces — not raw delta concat.
    expect(result.finalText).toBe('Let me check. It is sunny.');
    expect(result.finalText).not.toBe('Let me check. It is sunny. ');
  });
});

describe('VoiceTurnRunner barge-in during a tool call (#2265)', () => {
  it('unwinds a hung tool call before the tool settles and discards the late result', async () => {
    const lateResult = 'LATE_SECRET_RESULT_should_not_leak';
    let releaseTool: (result: { content: string }) => void = () => {};
    const gate = new Promise<{ content: string }>((resolve) => {
      releaseTool = resolve;
    });
    const controller = new AbortController();
    const info = vi.fn();
    const spyLogger = {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => spyLogger,
    } as unknown as Logger;
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [toolCall], usage, provenance }],
      [{ type: 'message_end', content: 'should not run', usage, provenance }],
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'fake',
      logger: spyLogger,
      invokeTool: () => {
        queueMicrotask(() => controller.abort());
        return gate;
      },
      onSpeechText: async () => {},
    });

    const outcome = await Promise.race([
      runner.runTurn({ messages: [{ role: 'user', content: 'look it up' }], signal: controller.signal })
        .then((result) => ({ kind: 'done' as const, result })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        // Same margin as the runtime test: under the 15s skill timeout, not a
        // tight wall-clock proof. A hang fails here; a correct unwind returns
        // as soon as the abort listener runs.
        setTimeout(() => resolve({ kind: 'timeout' }), 1_000);
      }),
    ]);
    expect(outcome.kind).toBe('done');
    if (outcome.kind !== 'done') return;
    expect(outcome.result.aborted).toBe(true);
    expect(provider.streamCalls).toBe(1);

    releaseTool({ content: lateResult });
    await vi.waitFor(() => {
      const discarded = info.mock.calls.filter((call) => call[1] === 'voice tool result discarded after barge-in');
      expect(discarded).toHaveLength(1);
      expect(discarded[0]![0]).toMatchObject({ tool: 'lookup', toolCallId: 'call_1' });
    });
    expect(provider.streamCalls).toBe(1);
  });
});

describe('VoiceTurnRunner reasoning (ADR-048 §3)', () => {
  // Pinned to the literal value, not the constant: on Haiku 5.5 anything but
  // `none` lets the model think before speaking (ADR-038 2026-10-22 addendum, #2245).
  it("sends reasoning effort 'none' with the abort signal on every stream request", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const provider = new FakeStreamProvider([[{ type: 'message_end', content: 'Hi.', usage, provenance }]]);
    const original = provider.stream.bind(provider);
    provider.stream = async function* (params: { options?: Record<string, unknown> }) {
      seen.push(params.options);
      yield* original(params);
    };
    const runner = new VoiceTurnRunner({ provider, model: 'fake', logger, onSpeechText: async () => {} });
    const signal = new AbortController().signal;
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal });
    expect(seen).toEqual([{ reasoning: { effort: 'none' }, signal }]);
  });
});

describe('VoiceTurnRunner first-token log', () => {
  it('logs llm_ttft_ms with the model at info, once per turn', async () => {
    const info = vi.fn();
    const spyLogger = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => spyLogger } as unknown as Logger;
    const provider = new FakeStreamProvider([
      [textDelta('One. '), textDelta('Two.'), { type: 'message_end', content: 'One. Two.', usage, provenance }],
    ]);
    const runner = new VoiceTurnRunner({ provider, model: 'claude-haiku-5-5', logger: spyLogger, onSpeechText: async () => {} });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    const firstToken = info.mock.calls.filter(([, msg]) => msg === 'voice llm first token');
    expect(firstToken).toHaveLength(1);
    expect(firstToken[0]![0]).toMatchObject({ model: 'claude-haiku-5-5', llm_ttft_ms: expect.any(Number), round: 0 });
  });

  // A round that only calls a tool streams no text, so the first token lands in a
  // later round and llm_ttft_ms spans the tool run. `round` lets the ADR-038 gate
  // keep only round-0 lines, which measure the model alone (#2271).
  it('names the round that produced the first text when an earlier round only called a tool', async () => {
    const info = vi.fn();
    const spyLogger = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => spyLogger } as unknown as Logger;
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [toolCall], usage, provenance }],
      [textDelta('Found it.'), { type: 'message_end', content: 'Found it.', usage, provenance }],
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'claude-haiku-5-5',
      logger: spyLogger,
      invokeTool: async () => ({ content: 'ok' }),
      onSpeechText: async () => {},
    });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    const firstToken = info.mock.calls.filter(([, msg]) => msg === 'voice llm first token');
    expect(firstToken).toHaveLength(1);
    expect(firstToken[0]![0]).toMatchObject({ round: 1 });
  });
});

describe('VoiceTurnRunner latency telemetry (#2831)', () => {
  function spy(): { info: ReturnType<typeof vi.fn>; logger: Logger } {
    const info = vi.fn();
    const spyLogger = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => spyLogger } as unknown as Logger;
    return { info, logger: spyLogger };
  }
  const logged = (info: ReturnType<typeof vi.fn>, msg: string): Record<string, unknown>[] =>
    info.mock.calls.filter(([, m]) => m === msg).map(([fields]) => fields as Record<string, unknown>);

  it('logs one round line per model call with tokens, cache counts and the serving endpoint', async () => {
    const { info, logger: spyLogger } = spy();
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    const toolUsage = { inputTokens: 40, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 1200 };
    const endUsage = { inputTokens: 60, outputTokens: 9, cacheCreationInputTokens: 300, cacheReadInputTokens: 0 };
    const provider = new FakeStreamProvider([
      [{ type: 'tool_use', toolCalls: [toolCall], usage: toolUsage, provenance: { ...provenance, upstreamProvider: 'Anthropic' } }],
      [textDelta('Found it.'), { type: 'message_end', content: 'Found it.', usage: endUsage, provenance: { ...provenance, providerRequestId: 'gen-2' } }],
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'claude-haiku-5-5',
      logger: spyLogger,
      invokeTool: async () => ({ content: 'ok' }),
      onSpeechText: async () => {},
    });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    const rounds = logged(info, 'voice llm round');
    expect(rounds).toHaveLength(2);
    // A tool-only round streams no text, so it has no first token of its own.
    expect(rounds[0]).toMatchObject({
      round: 0,
      endedWith: 'tool_use',
      'voice.llm_round_ttft_ms': null,
      'voice.llm_round_wall_ms': expect.any(Number),
      'voice.llm_input_tokens': 40,
      'voice.llm_cache_read_tokens': 1200,
      'voice.llm_cache_creation_tokens': 0,
      upstreamProvider: 'Anthropic',
      providerRequestId: 'req_1',
    });
    expect(rounds[1]).toMatchObject({
      round: 1,
      endedWith: 'message_end',
      'voice.llm_round_ttft_ms': expect.any(Number),
      'voice.llm_input_tokens': 60,
      'voice.llm_output_tokens': 9,
      'voice.llm_cache_creation_tokens': 300,
      providerRequestId: 'gen-2',
    });
  });

  it('logs the wait from first token to the first chunk handed to TTS, once, with its length', async () => {
    const { info, logger: spyLogger } = spy();
    const provider = new FakeStreamProvider([
      [textDelta('Sure'), textDelta(', one moment. '), textDelta('Done.'), { type: 'message_end', content: 'Sure, one moment. Done.', usage, provenance }],
    ], 30);
    const runner = new VoiceTurnRunner({ provider, model: 'm', logger: spyLogger, onSpeechText: async () => {} });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    const first = logged(info, 'voice first chunk');
    expect(first).toHaveLength(1);
    // The sentence completes one 30ms event after the first visible delta, so a clock
    // started on the completing delta would read ~0 and fail this.
    expect(first[0]!['voice.first_sentence_wait_ms']).toBeGreaterThanOrEqual(20);
    expect(first[0]).toMatchObject({
      'voice.first_sentence_wait_ms': expect.any(Number),
      'voice.first_chunk_chars': 'Sure, one moment.'.length,
      'voice.first_chunk_boundary': 'sentence',
      round: 0,
    });
  });

  it('hands the first clause to TTS early, with the configured minimum, and logs it as a clause', async () => {
    const reply = 'Good morning, your first meeting is at nine, then lunch.';
    const run = async (firstClauseMinWords?: number): Promise<{ spoken: string[]; first: Record<string, unknown> }> => {
      const { info, logger: spyLogger } = spy();
      const spoken: string[] = [];
      let spokenBeforeSecondDelta: string[] = [];
      class SnapshotProvider extends FakeStreamProvider {
        override async *stream(params: { options?: Record<string, unknown> }): AsyncIterable<LLMStreamEvent> {
          for await (const event of super.stream(params)) {
            // The second delta is yielded only after the first clause was handed to TTS.
            if (event.type === 'text_delta' && event.text === 'then lunch.') spokenBeforeSecondDelta = [...spoken];
            yield event;
          }
        }
      }
      const provider = new SnapshotProvider([
        [textDelta('Good morning, your first meeting is at nine, '), textDelta('then lunch.'), { type: 'message_end', content: reply, usage, provenance }],
      ]);
      const runner = new VoiceTurnRunner({
        provider, model: 'm', logger: spyLogger, firstClauseMinWords, onSpeechText: async (t) => { spoken.push(t); },
      });
      await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });
      if (firstClauseMinWords !== 0) {
        expect(spokenBeforeSecondDelta.length).toBeGreaterThan(0);
      }
      return { spoken, first: logged(info, 'voice first chunk')[0]! };
    };

    // Default minimum: "Good morning" (2 words) is too short, so the clause runs to the second comma.
    const byDefault = await run();
    expect(byDefault.spoken).toEqual(['Good morning, your first meeting is at nine,', 'then lunch.']);
    expect(byDefault.first).toMatchObject({ 'voice.first_chunk_boundary': 'clause' });
    expect((await run(2)).spoken).toEqual(['Good morning,', 'your first meeting is at nine, then lunch.']);
    expect((await run(0)).spoken).toEqual([reply]);
  });

  it('names a first chunk that never reached a sentence boundary by what flushed it', async () => {
    const { info, logger: spyLogger } = spy();
    const provider = new FakeStreamProvider([
      [textDelta('No problem'), { type: 'message_end', content: 'No problem', usage, provenance }],
    ]);
    const runner = new VoiceTurnRunner({ provider, model: 'm', logger: spyLogger, onSpeechText: async () => {} });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    expect(logged(info, 'voice first chunk')[0]).toMatchObject({ 'voice.first_chunk_boundary': 'turn_end', 'voice.first_chunk_chars': 10 });
  });

  it('does not start the clocks on whitespace a model streams before a tool call', async () => {
    const { info, logger: spyLogger } = spy();
    const toolCall: ToolCall = { id: 'call_1', name: 'lookup', input: {} };
    const toolMs = 80;
    // A stubbed clock that only the tool call advances, so host scheduling can't move the numbers.
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const provider = new FakeStreamProvider([
      [textDelta('\n\n'), { type: 'tool_use', toolCalls: [toolCall], usage, provenance }],
      [textDelta('Found it.'), { type: 'message_end', content: 'Found it.', usage, provenance }],
    ]);
    const runner = new VoiceTurnRunner({
      provider,
      model: 'm',
      logger: spyLogger,
      invokeTool: async () => {
        clock += toolMs;
        return { content: 'ok' };
      },
      onSpeechText: async () => {},
    });
    try {
      await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });
    } finally {
      nowSpy.mockRestore();
    }

    expect(logged(info, 'voice llm round')[0]).toMatchObject({ round: 0, 'voice.llm_round_ttft_ms': null });
    // Round 1's clock restarts with the round: the tool's run time is not in its ttft.
    expect(logged(info, 'voice llm round')[1]!['voice.llm_round_ttft_ms']).toBe(0);
    const first = logged(info, 'voice first chunk')[0]!;
    expect(first).toMatchObject({ round: 1, 'voice.first_chunk_boundary': 'turn_end' });
    // Measured from round 1's first text, so the tool's run time is not in it.
    expect(first['voice.first_sentence_wait_ms']).toBe(0);
  });

  it('does not log a first chunk for the exhaustion fallback, which had no first token', async () => {
    const { info, logger: spyLogger } = spy();
    const provider = new FakeStreamProvider([[]]);
    const spoken: string[] = [];
    const runner = new VoiceTurnRunner({ provider, model: 'm', logger: spyLogger, onSpeechText: async (t) => { spoken.push(t); } });
    await runner.runTurn({ messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });

    expect(spoken).toHaveLength(1);
    expect(logged(info, 'voice first chunk')).toHaveLength(0);
  });
});
