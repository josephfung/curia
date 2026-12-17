// voice-runtime.ts — owns the live duplex loop for each voice session.
//
// Per session it wires: AudioTransport (LiveKit) → SpeechToTextProvider →
// VoiceTurnRunner (streaming LLM + tools) → TextToSpeechProvider → back out the
// transport. Media never touches the bus; only session lifecycle events and the
// final user transcript (inbound.message) do.
//
// Barge-in: while the assistant is talking (TTS or LLM active), any detected
// principal speech cancels the in-flight TTS streams and aborts the turn.
//
// Skills: tools default to empty at construction (bootstrap order — ExecutionLayer
// and coordinator pins land later). Call `configureTools()` once the coordinator
// tool set + ExecutionLayer.invoke are available; the same bridge carries the
// coordinator context providers (identity block, specialist roster) for spoken-
// turn brain parity (#1551). See ADR-037 §6.
//
// History: spoken-turn context reloads from working_memory (the same rows the
// console chat history endpoint reads) each turn; the in-process session history
// is only a fallback when the store is absent or the read fails (#1551).
// Both paths run through historyForLlm before the provider call so consecutive
// same-role turns and trailing unpaired user turns never reach the model (#1776).
//
// liveTurn scope (#1598 / #1126): voice stamps liveTurn once per *session* at
// create time (a continuous call with one human), whereas every other channel
// stamps it per inbound *turn*. The elevated skill gate therefore stays
// satisfied for the call's full duration. This widening is deliberate — a
// voice session is one live conversation, not a sequence of independent
// messages — and must not be copied onto text channels.
import { monitorEventLoopDelay, type ELDHistogram } from 'node:perf_hooks';
import type { EventBus } from '../../bus/bus.js';
import { createInboundMessage, createVoiceSessionEnded } from '../../bus/events.js';
import type { VoiceSessionTurnStats } from '../../bus/events.js';
import type { OutboundContextService } from '../../dispatch/outbound-context.js';
import type { IntentChecker } from '../../intent/intent-check.js';
import type { Logger } from '../../logger.js';
import type { LLMProvider, Message, ToolCall, ToolDefinition } from '../../agents/llm/provider.js';
import { historyCacheSegments } from '../../agents/llm/provider.js';
import { DATE_RESOLVE_GUARDRAIL } from '../../agents/prompts/date-resolve-guardrail.js';
import {
  VOICE_ASYNC_OFFRAMP_GUIDANCE,
  VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE,
} from '../../agents/prompts/voice-async-offramp.js';
import { TurnDateResolveTracker } from '../../agents/delegate-brief-date-validation.js';
import type { WorkingMemory } from '../../memory/working-memory.js';
import { formatAgendaPromptBlock, parseAgendaLoadResult } from '../../meetings/agenda-prompt.js';
import type { AgendaIndexEntry, AgendaSnapshot, SessionAgendaLoad, SessionAgendas } from '../../meetings/types.js';
import { historyForLlm, LLM_FAILURE_TURN_CONTENT } from '../../memory/llm-failure-turn.js';
import {
  CONTACT_RECENT_HISTORY_MAX_TURNS,
  contactRecentHistorySince,
  formatContactRecentHistoryBlock,
  type ContactRecentTurn,
} from '../../memory/contact-recent-history.js';
import { persistableCallerContactId } from './caller-contact-id.js';
import { sanitizeOutput } from '../../skills/sanitize.js';
import { formatTimeContextBlock } from '../../time/time-context.js';
import { DEFAULT_PINNED_CONTEXT_WARN_CHARS, fenced } from '../../agents/pinned-context.js';
import type { AudioTransport } from './audio-transport.js';
import type { VoiceCallerContext } from './caller-context.js';
import {
  buildVoiceGreetingInstruction,
  formatGreetingOpenQuestionsBlock,
  hasUnsafeVoicePromptCharacter,
  selectGreetingOpenQuestions,
  VOICE_GREETING_USER_MESSAGE,
} from './greeting.js';
import type { PcmFrame, SpeechToTextProvider, SttSession, SttTranscriptEvent, TextToSpeechProvider } from '../../speech/index.js';
import { TtsHttpError } from '../../speech/index.js';
import type { VoiceSessionRecord, VoiceSessionStore } from './session-store.js';
import { findInternalJargon } from './spoken-jargon.js';
import { findCompletionClaim } from './completion-claim.js';
import { VoiceTurnError, VoiceTurnRunner } from './turn-runner.js';
import { StarvationWindow, type StarvedWindow } from './starvation-window.js';
import { sameWords, TurnGate } from './speculative-turn.js';
import { revokeLiveTurnGrantsForVoiceSession } from '../../autonomy/live-turn-grants.js';

export {
  buildVoiceGreetingInstruction,
  hasUnsafeVoicePromptCharacter,
  VOICE_GREETING_INSTRUCTION,
  VOICE_GREETING_USER_MESSAGE,
  isVoiceGreetingCueContent,
} from './greeting.js';

const DEFAULT_INBOUND_SAMPLE_RATE = 16000;
const DEFAULT_PUBLISH_SAMPLE_RATE = 24000;
/**
 * How many messages (user + assistant) of in-process history to keep per session.
 * This is the FALLBACK context source only — spoken turns load history from
 * working_memory when it is configured (#1551); the in-process copy covers
 * store-less deployments/tests and mid-call DB read failures.
 */
const MAX_HISTORY_MESSAGES = 8;
/**
 * Max working_memory turns reloaded into a spoken turn's context. Spoken turns
 * are short (1-3 sentences), so this stays well inside the latency budget while
 * giving far more continuity than the in-process window. Summarization (when
 * configured on the shared store) triggers on tokens or at 200 active rows, so a call
 * can run a long time before any summary exists. The cap matches that row trigger so no
 * turn is unread in the meantime (200 spoken rows are a few thousand tokens); once a
 * summary exists, the read adds it on top of the kept rows.
 */
const VOICE_HISTORY_MAX_TURNS = 200;
/**
 * Deadline shared by the per-turn working_memory history read and the
 * contact-scoped recall read. Pool checkout timeouts do not bound the query
 * itself — a stalled read must not stall the spoken turn, so on expiry the
 * turn falls back to in-process history and skips cross-conversation recall.
 */
const DEFAULT_HISTORY_READ_TIMEOUT_MS = 1_000;
/** Ignore tiny interim blobs (echo / noise) when deciding barge-in. */
const BARGE_IN_MIN_CHARS = 3;
/** Ignore low-confidence interims when the provider reports confidence. */
const BARGE_IN_MIN_CONFIDENCE = 0.4;
/**
 * Barge-in on the STT's speech-onset event (#2401). Waiting for an interim that
 * passes the gate above cost ~1.2 s on calls. The onset event comes before any
 * words, so it is guarded by the caller's own level instead: at least
 * SPEECH_START_VOICED_MS of inbound audio at or above the threshold since onset.
 * The far end's echo canceller leaves Curia's voice well below speech level.
 * Overridable with channels.voice.barge_in_speech_start_min_dbfs.
 */
const DEFAULT_SPEECH_START_MIN_DBFS = -35;
const SPEECH_START_VOICED_MS = 100;
/** An onset that never reaches the level is dropped after this long. */
const SPEECH_START_WINDOW_MS = 1_000;
/** Inbound frame levels kept for the onset check; covers the event's arrival lag. */
const INBOUND_LEVEL_HISTORY_MS = 1_500;
/** A speech-onset barge-in with no qualifying transcript this long after is logged as unconfirmed. */
const SPEECH_START_CONFIRM_MS = 2_000;
/**
 * Wait after the STT end-of-speech signal before starting a turn (#2240). Speech
 * inside the window keeps the utterance open, so a principal who pauses
 * mid-thought ("His school is… Oakbridge") is answered once, not per fragment.
 * 600 ms (a turn about a second after the last word) felt sluggish on calls, so
 * it is 350 (#2379): a pause longer than ~750 ms now starts a turn, and speech
 * that resumes during that turn still joins it via barge-in carry-over.
 * Overridable with channels.voice.turn_hold_ms.
 */
const DEFAULT_TURN_HOLD_MS = 350;
/** Agent id used when writing voice turns into working_memory (chat history). */
const VOICE_HISTORY_AGENT_ID = 'coordinator';
/** Default max utterance size — matches Dispatcher maxMessageBytes. */
const DEFAULT_MAX_UTTERANCE_BYTES = 102_400;
/**
 * Consecutive TTS synthesis failures before ending the session. A single
 * transient blip must not tear down an otherwise-healthy call (#1556).
 */
const TTS_CONSECUTIVE_FAILURE_LIMIT = 3;

const HARD_TTS_STATUS_CODES = new Set([401, 403, 404]);

/** Auth / missing-voice hard failures should not wait for the soft threshold. */
function isHardTtsFailure(err: unknown): boolean {
  return err instanceof TtsHttpError && HARD_TTS_STATUS_CODES.has(err.statusCode);
}

/**
 * Collapse consecutive same-role turns and drop a trailing unpaired `user`
 * turn so the next utterance (or greeting cue) is appended onto a
 * provider-safe prefix (#1767 / #1776). String-only: voice history never
 * stores content-block arrays. The summary row's cache segment is set by
 * historyCacheSegments (#2831).
 */
function spokenHistoryForLlm(
  turns: Array<{ role: Message['role']; content: string }>,
  announced: ReadonlySet<string> = new Set(),
): Message[] {
  // A fixed announcement (the cap warning, #2922) follows a reply Curia also spoke. The
  // same-role collapse would drop that reply, so fold the announcement into it first.
  const folded: Array<{ role: Message['role']; content: string }> = [];
  for (const turn of turns) {
    const prev = folded[folded.length - 1];
    if (prev && prev.role === 'assistant' && turn.role === 'assistant' && announced.has(turn.content)) {
      folded[folded.length - 1] = { role: 'assistant', content: joinUtterances(prev.content, turn.content) };
    } else {
      folded.push(turn);
    }
  }
  return historyCacheSegments(historyForLlm(folded));
}

/** Join two pieces of one spoken utterance; either may be empty. */
function joinUtterances(first: string, second: string): string {
  if (!first) return second;
  if (!second) return first;
  return `${first} ${second}`;
}

function stringTurns(messages: Message[]): Array<{ role: Message['role']; content: string }> {
  const out: Array<{ role: Message['role']; content: string }> = [];
  for (const m of messages) {
    if (typeof m.content === 'string') out.push({ role: m.role, content: m.content });
  }
  return out;
}

type DeadlineRace<T> =
  | { status: 'ok'; value: T }
  | { status: 'timeout' }
  | { status: 'error'; err: unknown };

/**
 * Race `read` against an absolute deadline. A late rejection is the caller's
 * job to absorb — this helper settles exactly once.
 */
function raceDeadline<T>(read: Promise<T>, deadlineAt: number): Promise<DeadlineRace<T>> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return Promise.resolve({ status: 'timeout' });
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: DeadlineRace<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), remaining);
    read.then(
      value => finish({ status: 'ok', value }),
      (err: unknown) => finish({ status: 'error', err }),
    );
  });
}

/** True when `prefix` is the leading role/content sequence of `full`. */
function isHistoryPrefix(prefix: Message[], full: Message[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const a = prefix[i]!;
    const b = full[i]!;
    if (a.role !== b.role || a.content !== b.content) return false;
  }
  return true;
}

/**
 * Spoken-style guidance shared by every voice audience. The audience line
 * ("You are speaking to …") is composed separately by buildVoiceAudienceLine()
 * so a non-principal caller never inherits the principal framing (#1598).
 *
 * Known limitation (#2379): a form of address sounds spliced in ("Good morning,
 * Boss" like an old IVR) because Cartesia pauses on the comma before it, and
 * the model writes that comma by habit. A prompt line telling the model to drop
 * it failed on claude-haiku-5-5 (comma in 10/10 turns). Rewriting the text before
 * TTS was declined as a patch. Revisit when models or TTS handle this better.
 */
export const VOICE_SPOKEN_STYLE_ADDENDUM =
  'Reply in a natural, ' +
  'conversational spoken style: 1-3 short sentences, no markdown, no bullet lists, ' +
  'no tables, no code blocks, and no emoji. Spell out anything that must be heard ' +
  'clearly. Keep it brief — the user can always ask for more.';

/**
 * Audience line for the spoken-turn system prompt. Principal framing is only
 * emitted when liveTurn is true — never inferred from channel alone (#1598).
 */
export function buildVoiceAudienceLine(audience: {
  liveTurn: boolean;
  displayName?: string | null;
}): string {
  if (audience.liveTurn) {
    return 'You are speaking to the principal in a live voice call.';
  }
  const name = audience.displayName?.trim();
  if (name && !hasUnsafeVoicePromptCharacter(name)) {
    return (
      `You are speaking to ${name} in a live voice call. They are not the principal — ` +
      'do not treat them as having principal authority.'
    );
  }
  return (
    'You are speaking to a non-principal caller in a live voice call. ' +
    'Do not treat them as having principal authority.'
  );
}

/**
 * Compose the voice system addendum (audience + spoken style) for a resolved caller.
 */
export function buildVoiceSystemAddendum(audience: {
  liveTurn: boolean;
  displayName?: string | null;
}): string {
  return `${buildVoiceAudienceLine(audience)} ${VOICE_SPOKEN_STYLE_ADDENDUM}`;
}

/**
 * Default principal-audience addendum. Kept as a constant so existing tests and
 * the slim-prompt path stay behaviorally identical for console (principal) calls.
 */
export const VOICE_SYSTEM_ADDENDUM = buildVoiceSystemAddendum({ liveTurn: true });

/**
 * Honest-negative policy for spoken tool results. A failed or errored check must
 * be narrated as "couldn't check", never as a confident empty result — "your
 * calendar is clear" after a failed lookup is a trust hazard the principal may
 * act on (#1551).
 *
 * The old example, "I couldn't reach your calendar just now", came back as the
 * spoken account of a refused brief, and then of a turn with no tool call at all
 * (#2922). A refusal that says what to fix is not an outage, so it is fixed and
 * retried, and a failure is spoken only when a result this call shows one.
 */
export const VOICE_TOOL_RESULT_POLICY =
  'When a tool result says what to fix (a brief not sent, an input it did not accept), ' +
  'fix it using only what is already established on this call (what the caller said or a ' +
  'tool result showed) and try again; do ' +
  'not tell the caller about it. If the fix needs a choice only they can make (which ' +
  'date, which person, which of two options), ask them instead of guessing. When a tool call or ' +
  'delegation fails, errors out, or cannot complete, say plainly that you could not ' +
  'check, for example "I couldn\'t check that just now", and offer to try again. Never ' +
  'present a failed or incomplete lookup as a definitive answer. Only report an empty ' +
  'result ("nothing on your calendar tomorrow") when the check succeeded and genuinely ' +
  'returned no items. Say something was sent, booked, done or failed only when a tool ' +
  'result on this call shows it; a saved draft is not a send.';

/**
 * Delegation guidance for spoken turns. The slim Phase 1 prompt never told the
 * voice model that specialist-delegated domains (calendar, contacts, research,
 * the principal's inbox) are reached via the delegate tool, so those domains
 * were effectively unreachable from voice (#1551). Included only when a
 * specialist roster is available from the bridge.
 *
 * "The principal's inbox" used to cover sending too, so a request to email the
 * principal a recap went to the inbox specialist, which only drafts. Its refusal
 * reached the caller as "the email tool refused" (#2347). The recap of the call
 * itself belongs to meeting-notes-start; this sentence must agree with that
 * tool's and async-offramp's descriptions on the turn the model chooses.
 *
 * The closing examples replaced a bare "never mention specialists" clause: the
 * model read the names back ("I'll ask the calendar specialist", #2379). Quoted
 * examples and "never say" sentences here must not name internal terms
 * (spoken-jargon.ts; voice-tools.test.ts).
 */
export const VOICE_DELEGATION_GUIDANCE =
  'Many requests are handled by delegating to a specialist with the delegate tool: ' +
  'calendar and scheduling, contacts and people lookups, research, and reading the ' +
  'principal\'s inbox all belong to the specialists listed below. A recap of this ' +
  'call is meeting-notes-start. Anything that needs the vault or a saved sign-in, a ' +
  'scheduled task, browsing, documents, or a message to anyone goes to async-offramp ' +
  'when the live-call scope section says it does. When a request ' +
  'falls in a specialist\'s domain, delegate rather than answering from memory or ' +
  'guessing. Resolve pronouns before delegating: "my calendar" spoken by the ' +
  'principal means the principal\'s calendar. Fold the specialist\'s result into ' +
  'your own short spoken answer. The caller hears one person doing the work, so ' +
  'say what you are doing in their terms: "Let me check your calendar." "I\'ll ' +
  'take care of that after we hang up." Talk about the work itself, never about ' +
  'how it gets done.';

/**
 * The principal's priorities document (#2363) as a voice prompt block, or null
 * when it is blank so the prompt stays as it would be without one. Voice builds
 * its own prompt, so it never sees the coordinator's `pinned_context`.
 */
export function formatPrioritiesPromptBlock(content: string): string | null {
  if (content.trim() === '') return null;
  return [
    '## Principal priorities',
    "The principal's current priorities, as of the start of this call. Keep them in mind when weighing requests. Bring one up only when the principal asks what to focus on, or when a request clearly clashes with one; otherwise leave them unmentioned. If the principal changes a priority on this call, go with what they said. Speak about the priorities themselves, never about this list or where it came from.",
    fenced(content),
  ].join('\n\n');
}

/**
 * Inputs to the per-turn system prompt for a spoken turn (see
 * buildVoiceSystemPromptParts for how they are cached). The builders are pure:
 * callers resolve/guard the dynamic parts (identity compile, roster lookup,
 * outbound context, time formatting) themselves.
 *
 * Shared guardrails (ADR-038) are composed from `src/agents/prompts/` — do not
 * copy-paste coordinator YAML lines here.
 *
 * Brain stance (#1551, revised by ADR-038): spoken turns get a curated subset
 * of the coordinator's context — office identity/persona block, specialist
 * roster + delegation guidance, shared channel-agnostic guardrails (starting
 * with date-resolve, #1595), the voice async off-ramp (#1614), and a fresh
 * date/time block. They deliberately do NOT get the coordinator's full YAML
 * system prompt or KG/sender enrichment (latency + text-channel content that
 * makes no sense spoken). Active outbound-context entries are included for
 * principal (liveTurn) callers only (#1594 / #1598) so voice can acknowledge
 * recent proactive sends on other channels without leaking them to a
 * non-principal audience. The principal's priorities document is likewise
 * principal-only, read once per call (#2363). See ADR-037 Consequences and ADR-038.
 */
export interface VoiceSystemPromptInput {
  /** Compiled office identity/persona block; omitted when null/empty. */
  identityBlock?: string | null;
  /** Specialist roster body ("- @name: description" lines); enables delegation guidance. */
  specialistRoster?: string | null;
  /**
   * Pre-formatted [ACTIVE OUTBOUND CONTEXT] block from
   * OutboundContextService.formatInjectionBlock (cross-channel proactive sends), or on the
   * greeting the narrower open-question block (#2921).
   * Omitted when null/empty — same bridge text channels get via the dispatcher (#1594).
   * Callers must already have gated this on liveTurn (#1598).
   */
  outboundContextBlock?: string | null;
  /** Pre-formatted "## Current Date & Time" block; omitted when null/empty. */
  timeContextBlock?: string | null;
  /**
   * The principal's priorities (#2363), read once per session. Fixed for the
   * call, so it is cached, in its own segment because the greeting leaves it
   * out. Callers must already have gated this on liveTurn.
   */
  prioritiesBlock?: string | null;
  /**
   * What Curia sent today (#2922, sent-today.ts), so "who sent that?" is answered
   * from the activity log. Re-read each turn but rarely changes, so it joins the
   * priorities in `extended`. Callers must already have gated this on liveTurn.
   */
  sentTodayBlock?: string | null;
  /**
   * Loaded and queued agendas for this call (#2322). Omitted or null keeps the
   * prompt byte-identical to a call with no agendas. Per-turn: notes and agenda
   * state change during the call.
   */
  agendaBlock?: string | null;
  /**
   * Resolved audience for the voice addendum. Required so a missing audience
   * cannot silently default to principal framing (#1598).
   */
  audience: { liveTurn: boolean; displayName?: string | null };
}

/**
 * The voice system prompt split by prompt-cache segment (#2831, see
 * SystemCacheSegment). One joined block cached it badly on Anthropic: the clock
 * changes every minute, and outbound-context ages and the agenda change during
 * the call, so the first turn after any change re-wrote ~10k cached tokens.
 */
export interface VoiceSystemPromptParts {
  /** Fixed for the call, and the same in the greeting as in later turns. */
  base: string;
  /** Absent from the greeting, and rarely changes in a call (priorities, today's sends). */
  extended: string | null;
  /** Changes between turns: outbound context, agenda and notes, the clock. */
  uncached: string | null;
}

export function buildVoiceSystemPromptParts(parts: VoiceSystemPromptInput): VoiceSystemPromptParts {
  const sections: string[] = [];
  if (parts.identityBlock) sections.push(parts.identityBlock);
  sections.push(buildVoiceSystemAddendum(parts.audience));
  sections.push(VOICE_TOOL_RESULT_POLICY);
  // Channel-agnostic date-arithmetic rule — same module the coordinator composes
  // (ADR-038 / #1595). Always present: voice already pins date-resolve via
  // coordinator tools; the failure mode was missing instruction, not missing tool.
  sections.push(DATE_RESOLVE_GUARDRAIL);
  // Async off-ramp (#1614 / ADR-038 gate #3). A principal call's follow-up task
  // does its after-call work (#2922), so it gets the simpler now-or-after section;
  // anyone else's call has no follow-up, so after-call work is an `after_call`
  // hand-off. The audience is fixed for the call, so the base segment stays cached.
  sections.push(
    parts.audience.liveTurn ? VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE : VOICE_ASYNC_OFFRAMP_GUIDANCE,
  );
  if (parts.specialistRoster) {
    sections.push(
      VOICE_DELEGATION_GUIDANCE + '\n\n## Available Specialists\n' + parts.specialistRoster,
    );
  }
  // Per-turn suffix: outbound context, agenda, then time. Kept in this order,
  // after everything cached, so a provider that caches any matching prefix
  // (OpenRouter models) still reuses the start.
  const perTurn: string[] = [];
  if (parts.outboundContextBlock) perTurn.push(parts.outboundContextBlock);
  if (parts.agendaBlock) perTurn.push(parts.agendaBlock);
  if (parts.timeContextBlock) perTurn.push(parts.timeContextBlock);
  return {
    base: sections.join('\n\n'),
    extended: [parts.prioritiesBlock, parts.sentTodayBlock].filter(Boolean).join('\n\n') || null,
    uncached: perTurn.length > 0 ? perTurn.join('\n\n') : null,
  };
}

/** The whole voice system prompt as one string, in the order a turn sends it. */
export function buildVoiceSystemPrompt(parts: VoiceSystemPromptInput): string {
  const { base, extended, uncached } = buildVoiceSystemPromptParts(parts);
  return [base, extended, uncached].filter(Boolean).join('\n\n');
}

/**
 * The system messages of a voice turn, each in its cache segment. The recent
 * history with this contact is re-read every turn and dropped on a timeout, so
 * it joins the priorities in `extended`, where a change re-writes only that
 * block. `turnInstruction` (the greeting's) is per-turn, so the greeting and
 * the next turn share the cached `base` block.
 */
export function voiceSystemMessages(
  prompt: VoiceSystemPromptParts,
  contactRecent: string | null,
  turnInstruction?: string,
): Message[] {
  const uncached = [prompt.uncached, turnInstruction].filter(Boolean).join('\n\n');
  const messages: Message[] = [{ role: 'system', content: prompt.base }];
  if (contactRecent) messages.push({ role: 'system', content: contactRecent, cacheSegment: 'extended' });
  if (prompt.extended) messages.push({ role: 'system', content: prompt.extended, cacheSegment: 'extended' });
  if (uncached) messages.push({ role: 'system', content: uncached, cacheSegment: 'uncached' });
  return messages;
}

/** Transport optionally advertises its negotiated sample rates for STT/TTS. */
type RateAwareTransport = AudioTransport & {
  inboundSampleRate?: number;
  publishSampleRate?: number;
};

export interface VoiceRuntimeConfig {
  bus: EventBus;
  logger: Logger;
  sessionStore: VoiceSessionStore;
  stt: SpeechToTextProvider;
  tts: TextToSpeechProvider;
  /** LLM provider — must implement stream(). VoiceRuntime refuses turns otherwise. */
  llm: LLMProvider;
  model: string;
  livekitUrl: string;
  /**
   * Builds the per-session audio transport (LiveKitRoomSession in prod, fake in tests).
   * `callerIdentity` is the resolved contact id minted in the caller's LiveKit token (#1598);
   * the transport uses it to detect caller disconnect (ParticipantDisconnected).
   */
  createTransport: (opts: { roomName: string; token: string; livekitUrl: string; callerIdentity: string }) => AudioTransport;
  /** Optional TTS voice id. */
  voiceId?: string;
  /**
   * Optional working-memory store so user + assistant transcripts appear in
   * console chat history (same path as web chat). Spoken egress stays on TTS —
   * this does not go through OutboundGateway (parity with web chat).
   */
  workingMemory?: WorkingMemory;
  /**
   * Best-effort LiveKit room delete after session end (cleanup). Does not revoke
   * JWTs — a leaked token remains valid until TTL and may auto-recreate the room.
   * Failures must not throw into hangup.
   */
  deleteRoom?: (roomName: string) => Promise<void>;
  /** Optional static tool set for voice turns. Prefer configureTools() post-boot. */
  tools?: ToolDefinition[];
  /** Optional per-turn tool resolver (takes precedence over `tools`). */
  resolveVoiceTools?: () => ToolDefinition[];
  /** Optional tool invoker; when absent the runner returns a not-wired placeholder. */
  invokeTool?: (
    call: ToolCall,
    ctx: {
      conversationId: string;
      sessionId: string;
      /** Resolved caller identity — required so the fallback path cannot drop authorization context. */
      caller: VoiceCallerContext;
      turnDateResolveResults?: readonly import('../../agents/delegate-brief-date-validation.js').TurnDateResolveResult[];
      /** The turn's inbound.message id — the parent of its tool audit events (#1968). */
      turnEventId?: string;
      /** Aborted when the turn is cancelled (barge-in, hang-up). A waiting hand-off stops holding the call (#2428). */
      signal?: AbortSignal;
    },
  ) => Promise<VoiceToolResult>;
  /**
   * Max UTF-8 bytes for an accumulated STT utterance before it is dropped.
   * Mirrors the dispatcher `maxMessageBytes` guard (voice bypasses the dispatcher).
   */
  maxUtteranceBytes?: number;
  /**
   * Barge in on the STT's speech-onset event, before any words (#2401). Default
   * true. False leaves only the interim-transcript gate.
   */
  bargeInOnSpeechStart?: boolean;
  /** Inbound level (dBFS) the onset path requires. Default DEFAULT_SPEECH_START_MIN_DBFS. */
  bargeInSpeechStartMinDbfs?: number;
  /**
   * Hold (ms) between the STT end-of-speech signal and starting the turn; speech
   * inside it extends the utterance (#2240). Default DEFAULT_TURN_HOLD_MS. 0
   * starts the turn on the signal itself.
   */
  turnHoldMs?: number;
  /**
   * Start the turn's model call at end-of-speech, while the hold is still open
   * (#2831). Its speech, tool calls and transcript writes wait for the hold to
   * close; speech inside the hold abandons it. Default true.
   */
  speculativeTurnStart?: boolean;
  /**
   * Words a reply's first chunk needs before it goes to TTS at a clause boundary
   * instead of a sentence end (#2831). 0 turns it off. Default
   * DEFAULT_FIRST_CLAUSE_MIN_WORDS (sentence-chunker.ts).
   */
  firstClauseMinWords?: number;
  /**
   * How long a caller-mic mute (the installed app in the background) may last
   * before the call ends. Default two minutes. A disconnect still ends immediately.
   */
  pauseGraceMs?: number;
  /**
   * IANA timezone for the per-turn date/time block (same block the coordinator
   * gets — formatTimeContextBlock). Without it, "tomorrow / next week" is
   * un-anchored for every voice tool call (#1551). Omitted → no time block.
   */
  timezone?: string;
  /**
   * Deadline (ms) for per-turn Postgres reads on the spoken critical path
   * (working_memory history, contact-scoped recall, and outbound-context
   * getActive). On expiry the turn degrades — in-process history / no
   * cross-conversation block / no context injection — rather than stalling.
   * Default 1000ms. History and contact recall share one deadline.
   */
  historyReadTimeoutMs?: number;
  /**
   * Cross-channel outbound-context bridge — the same service the dispatcher
   * injects into text-channel task content. Voice bypasses the dispatcher, so
   * VoiceRuntime must read getActive() itself (#1594). Optional: absent → no
   * injection (tests / pool-less boots).
   *
   * Gated on the session caller's liveTurn (#1598): non-principal callers must
   * never hear "messages you've sent" (cross-channel audience leak).
   */
  outboundContextService?: OutboundContextService;
  /**
   * Reads the principal's priorities document (#2363): its text, or null when
   * there is none. Called once per principal session, at session start, under
   * the historyReadTimeoutMs deadline. Absent → no priorities block.
   */
  readPriorities?: () => Promise<string | null>;
  /**
   * Reads what Curia sent today as a prompt block (#2922, sent-today.ts). Called on each
   * user turn of a principal (liveTurn) caller under the historyReadTimeoutMs deadline;
   * a failure or timeout leaves the block out for that turn. Absent → no block.
   */
  readSentToday?: (now: Date) => Promise<string | null>;
  /**
   * Called once per user turn of a principal (liveTurn) caller, with the turn's time. Voice runs
   * its own turn loop, so the coordinator runtime never sees these turns; onboarding records the
   * last principal turn's channel through this (#2862). Fired without awaiting, so it adds no
   * latency; a failure is logged and never reaches the call.
   */
  onPrincipalTurn?: (now: Date) => Promise<void>;
  /**
   * Called with each finalized utterance of a principal (liveTurn) caller before it is stored,
   * so a sign-in code read aloud is registered with the verification tracker and scrubbed from
   * the call's derived documents (#2017). Voice never reaches the dispatcher's own
   * registration. A failure is logged and never reaches the call.
   */
  trackSpokenCodes?: (utterance: string, conversationId: string) => Promise<void>;
}

/** A spoken turn's tool result. `content` goes to the model; `actionLine` never does. */
export interface VoiceToolResult {
  content: string;
  is_error?: boolean;
  /**
   * The call's action record (#2914 `turnActionLine`), built by the bridge from the
   * structured result. Kept on the session so the post-call follow-up does not redo
   * what the call already did (#2922). Absent for read-only tools.
   */
  actionLine?: string;
  /** Further lines for the same call, each recorded as its own entry (a hand-off's coordinator record). */
  moreActionLines?: string[];
}

/**
 * Late-bound coordinator wiring — set after coordinator pins + ExecutionLayer
 * exist. Besides tools, the bridge carries the coordinator context providers
 * for spoken-turn brain parity (#1551); all are optional so partial wiring
 * (and older tests) degrade to the slim prompt rather than failing.
 */
export interface VoiceToolBridge {
  resolveVoiceTools: () => ToolDefinition[];
  invokeTool: (
    call: ToolCall,
    ctx: {
      conversationId: string;
      sessionId: string;
      /** Resolved caller identity for this session — drives liveTurn/originator at the execution layer. */
      caller: VoiceCallerContext;
      turnDateResolveResults?: readonly import('../../agents/delegate-brief-date-validation.js').TurnDateResolveResult[];
      /** The turn's inbound.message id — the parent of its tool audit events (#1968). */
      turnEventId?: string;
      /** Aborted when the turn is cancelled (barge-in, hang-up). A waiting hand-off stops holding the call (#2428). */
      signal?: AbortSignal;
    },
  ) => Promise<VoiceToolResult>;
  /**
   * Per-turn compiled office identity/persona block (hot-reloadable, same as
   * AgentRuntime's preamble). May throw — the runtime guards and omits.
   */
  identityBlock?: () => string | null;
  /** Specialist roster body for the "## Available Specialists" block; null → no delegation guidance. */
  specialistRoster?: () => string | null;
}

interface StartVoiceSessionParams {
  sessionId: string;
  conversationId: string;
  roomName: string;
  /**
   * Agent participant JWT (identity 'curia-agent'). Optional when `transport`
   * is supplied — LiveKit auth is irrelevant to a caller-provided transport
   * (#1672). Required (and validated) when `transport` is absent.
   */
  agentToken?: string;
  /**
   * Resolved caller identity for this session (#1598). Required — omitting it
   * must not silently grant principal standing. Tests pass principalCaller() /
   * partnerCaller() from test-fixtures.ts.
   */
  caller: VoiceCallerContext;
  /**
   * When true (default), run one LLM greeting turn after the transport connects
   * so Curia opens the call (#1596). Per-session — not a runtime-wide flag — so
   * a future Curia-initiated outbound path can pass false without affecting
   * inbound console calls on the same VoiceRuntime instance.
   */
  openingGreeting?: boolean;
  /**
   * Pre-built transport override (#1672). When set, createTransport is not
   * called and deleteRoom is skipped at teardown — the supplier owns the
   * media path lifecycle (e.g. SignalCallBridge / signal-cli tunnel).
   */
  transport?: AudioTransport;
  /**
   * Agendas prepared for this call (#2322). Absent on console calls and on
   * any call that did not go through agenda preparation.
   */
  agendas?: SessionAgendas;
}

/** When an utterance's speech ended, for the turn-gap timings (#2379). */
interface UtteranceTiming {
  /** The last word's end; null without word timings. */
  lastWordAt: number | null;
  /** When the hold fired and the utterance joined the turn queue. */
  endOfSpeechAt: number;
}

/** An utterance's timing plus when its turn left the queue. */
interface TurnGap {
  timing: UtteranceTiming | null;
  startedAt: number;
}

/**
 * A user turn started at end-of-speech, before the hold closed (#2831). The
 * runtime confirms it when the hold fires on the same words, or abandons it.
 */
interface SpeculativeTurn {
  gate: TurnGate;
  controller: AbortController;
  /** The joined utterance the model was sent. */
  utterance: string;
  /** The pending text it was built from, for the check when the hold fires. */
  pendingText: string;
  /** The carry-over it joined; a different one by the hold means it is stale. */
  carry: CarriedUtterance | null;
  startedAt: number;
  /** When the caller stopped; a 'revised' restart keeps the first start's, for the resume check. */
  endOfSpeechAt: number;
  /** Set on confirm: the utterance as finally heard (the second pass's wording). */
  confirmedUtterance: string | null;
  /** Set on confirm, as a flush would. */
  fragments: number;
  turnGap: TurnGap;
}

interface CarriedUtterance {
  utterance: string;
  /** The user row as stored (sanitized), for the pairing check. */
  storedContent: string;
  /** False when that turn's user-row write failed — never pair an older row. */
  persisted: boolean;
  fragments: number;
}

interface ActiveSession {
  sessionId: string;
  conversationId: string;
  roomName: string;
  /** Per-session resolved caller — drives prompt audience, senderId, liveTurn gates. */
  caller: VoiceCallerContext;
  transport: AudioTransport;
  /** Resolves once the caller can hear Curia. The greeting waits on it (#2470). */
  callerSubscribed: Promise<void>;
  stt: SttSession;
  publishSampleRate: number;
  history: Message[];
  /** Texts of fixed announcements said on this call; history assembly keeps each beside the reply before it. */
  announced: Set<string>;
  /** Serializes turns; barge-in aborts the current turn so the next runs promptly. */
  turnTail: Promise<void>;
  currentController: AbortController | null;
  activeTtsStreamIds: Set<string>;
  llmActive: boolean;
  ttsActive: boolean;
  /** Set once a first transcript is seen so we flip DB status starting→active once. */
  markedActive: boolean;
  /** Final transcript text of the utterance still being spoken (or held). */
  pendingFinalText: string;
  /**
   * The utterance a turn has taken off the queue but not yet written to working memory.
   * Hang-up in that window (the history read) would otherwise lose it: teardown writes it.
   */
  inFlightUtterance: string;
  /**
   * User-row writes a turn has started (code registration, then the insert). Teardown
   * waits for them before the session end is published, so a hang-up during the
   * verification lookup does not end the call ahead of its last instruction.
   */
  pendingUserWrites: Set<Promise<void>>;
  /** The last final fragment appended into `pendingFinalText`, so a second pass can replace it. */
  lastFinalFragment: string;
  /** End-of-speech signals with words that `pendingFinalText` spans. */
  pendingFragments: number;
  /** Final words arrived since the last end-of-speech signal. */
  wordsSinceEndOfSpeech: boolean;
  /** Armed on end-of-speech; the utterance becomes a turn when it fires (#2240). */
  holdTimer: NodeJS.Timeout | null;
  /** The turn started on the held utterance before the hold closed (#2831). */
  speculation: SpeculativeTurn | null;
  /** Speculative turns abandoned since the last confirmed one, for its log line. */
  speculativeAborts: number;
  /** When the last utterance left the hold. A later replacement is already too late. */
  utteranceFlushedAt: number | null;
  /** Finished utterances waiting for the running turn; they run as one turn. */
  queuedUtterance: string;
  queuedFragments: number;
  /** True while a drain of `queuedUtterance` is chained on `turnTail`. */
  drainScheduled: boolean;
  /**
   * Utterance whose turn barge-in cancelled before any audio played. The next
   * turn runs on it joined with what the caller said next (#2240). Its stored
   * user row is unpaired until then; if it never joins (hang-up, oversize join)
   * it is paired with the failure marker instead.
   */
  carryOver: CarriedUtterance | null;
  turnStats: VoiceSessionTurnStats;
  ttsSeq: number;
  ending: boolean;
  /** Consecutive synthesize() failures; reset on a successful synthesis (#1556). */
  consecutiveTtsFailures: number;
  /**
   * True when the session was started with a caller-provided transport
   * (#1672). Skips deleteRoom at teardown — the supplier owns the media
   * lifecycle (e.g. the LiveKit room is not this runtime's to delete).
   */
  externalTransport: boolean;
  /** Agendas locked into this call, rendered into every later turn's prompt. */
  loadedAgendas: AgendaSnapshot[];
  /** Pending agendas offered but not yet loaded. */
  agendaIndex: AgendaIndexEntry[];
  /** Priorities block for this call (#2363), read once at session start; resolves null without one. Never rejects. */
  priorities: Promise<string | null>;
  /** Notes the caller asked for (#2347), from meeting-notes-start's result; restated in every later turn's prompt. */
  notes: { recap: boolean } | null;
  /**
   * Wall-clock estimate of when the pending utterance's last word ended (#2379).
   * Null when its latest final had no word timings, so a stale time never
   * stands in for this utterance's.
   */
  pendingLastWordAt: number | null;
  /** Timing of the latest utterance in `queuedUtterance`, for the turn-gap log. */
  queuedTiming: UtteranceTiming | null;
  /**
   * When published audio finishes playing, assuming the far end plays it in
   * real time from the first frame. Ahead of now = audio still queued (#2379).
   */
  playoutEndsAt: number;
  /**
   * When the caller stops hearing published audio: playoutEndsAt plus the
   * transport's playoutLatencyMs (Signal: PulseAudio's buffer). A flush resets it.
   */
  audibleUntil: number;
  /** Audio published by the current assistant turn, ms. */
  turnAudioMs: number;
  /** Call-wide TTS delivery stats, logged when the session ends (#2379). */
  audioStats: { chunks: number; audioMs: number; gapMs: number; starvedMs: number; starvedCount: number };
  /** Recent TTS delivery, for the sustained-starvation warning (#2831). */
  starvation: StarvationWindow;
  /** Event-loop delay over the call; the host shares one small box (#2379). */
  loopDelay: ELDHistogram;
  /** The caller's mic is muted, so TTS must not be published. */
  callerMuted: boolean;
  /** A background mute aborted a turn that unmute should speak. */
  pauseHeld: boolean;
  /** Fires when a background mute outlasts the grace period. */
  pauseTimer: ReturnType<typeof setTimeout> | null;
  /** Recent inbound frame levels, oldest first, for the speech-onset check (#2401). */
  inboundLevels: InboundLevel[];
  /** A speech onset waiting for enough voiced inbound audio to barge in. */
  speechOnset: { at: number; timer: ReturnType<typeof setTimeout> } | null;
  /** Fires if a speech-onset barge-in is not followed by a qualifying transcript. */
  bargeInConfirmTimer: ReturnType<typeof setTimeout> | null;
}

interface InboundLevel {
  /** Wall-clock arrival of the frame. */
  at: number;
  /**
   * Wall-clock end of the frame's audio. Frames from one transport chunk arrive
   * together, so each ends one frame before the next (#2401).
   */
  end: number;
  ms: number;
  dbfs: number;
}

/** What set off a barge-in, for its log line. */
interface BargeInTrigger {
  trigger: 'transcript' | 'speech_start';
  /** Speech onset → this barge-in, ms, when known. */
  detectMs: number | undefined;
  /** Loudest caller frame since the onset, dBFS (speech_start only); null for silence. */
  callerDbfs?: number | null;
}

/** RMS level of a frame in dBFS; -Infinity for digital silence. */
function frameDbfs(pcm: Int16Array): number {
  if (pcm.length === 0) return -Infinity;
  let sumSquares = 0;
  for (const sample of pcm) sumSquares += sample * sample;
  const rms = Math.sqrt(sumSquares / pcm.length);
  return rms === 0 ? -Infinity : 20 * Math.log10(rms / 32768);
}

/** A session whose end is in progress: one caller tears it down and persists it. */
interface EndingSession {
  session: ActiveSession;
  /** Reason to persist. An explicit caller's reason replaces a transport close's. */
  reason: string;
  fromTransport: boolean;
  /** Settles with the persisted record (null if the store write failed or found it ended). */
  done: Promise<VoiceSessionRecord | null>;
}

/** Resolves when `wait` settles or `signal` aborts, whichever is first. */
function untilAborted(wait: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    void wait.then(done, done);
  });
}

export class VoiceRuntime {
  private readonly log: Logger;
  private readonly sessions = new Map<string, ActiveSession>();
  /** Sessions whose end is in progress; see endSessionWith (#2379). */
  private readonly endingSessions = new Map<string, EndingSession>();
  private toolBridge: VoiceToolBridge | null = null;
  private intentCheck: Pick<IntentChecker, 'check'> | null = null;

  constructor(private readonly config: VoiceRuntimeConfig) {
    this.log = config.logger.child({ component: 'voice-runtime' });
    if (typeof config.llm.stream !== 'function') {
      throw new Error(
        `VoiceRuntime requires a streaming LLM provider; '${config.llm.id}' does not implement stream()`,
      );
    }
  }

  /**
   * Bind coordinator tools + ExecutionLayer invoke after bootstrap. Safe to call
   * once agents are registered; subsequent calls replace the bridge.
   */
  configureTools(bridge: VoiceToolBridge): void {
    this.toolBridge = bridge;
    this.log.info(
      { toolCount: bridge.resolveVoiceTools().length },
      'VoiceRuntime tools configured',
    );
  }

  /**
   * Bind the after-the-turn intent check (#2765), built after this runtime at bootstrap.
   * Spoken principal turns are labelled once their reply has been spoken.
   */
  setIntentCheck(checker: Pick<IntentChecker, 'check'>): void {
    this.intentCheck = checker;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  async startSession(params: StartVoiceSessionParams): Promise<void> {
    if (this.sessions.has(params.sessionId)) {
      this.log.warn({ sessionId: params.sessionId }, 'startSession called for an already-active session; ignoring');
      return;
    }

    // (#1672) A caller-provided transport (e.g. a Signal call bridge) bypasses
    // LiveKit entirely: no createTransport call, no agentToken requirement.
    let transport: RateAwareTransport;
    if (params.transport) {
      transport = params.transport as RateAwareTransport;
    } else {
      if (!params.agentToken) {
        throw new Error('startSession requires agentToken when no transport override is provided');
      }
      transport = this.config.createTransport({
        roomName: params.roomName,
        token: params.agentToken,
        livekitUrl: this.config.livekitUrl,
        callerIdentity: params.caller.contactId,
      }) as RateAwareTransport;
    }

    const inboundSampleRate = transport.inboundSampleRate ?? DEFAULT_INBOUND_SAMPLE_RATE;
    const publishSampleRate = transport.publishSampleRate ?? DEFAULT_PUBLISH_SAMPLE_RATE;

    // Read once, alongside connect and STT startup, so a turn never waits on it twice.
    const priorities = this.loadPriorities(params.sessionId, params.caller);

    let stt: SttSession | undefined;
    // Registered before connect so a mute during connect or STT startup is
    // not dropped. The session object does not exist yet, so the first events
    // are remembered and applied once it does.
    let pendingMute = false;
    let session: ActiveSession | undefined;
    transport.onCallerMuted(muted => {
      if (!session) {
        pendingMute = muted;
        return;
      }
      if (session.ending) return;
      this.handleCallerMuted(session, muted);
    });
    try {
      // connect() lives inside the try (not before it) so a rejection here
      // still reaches the catch below and calls transport.disconnect() —
      // otherwise a transport that partially connects (e.g. one of two
      // spawned child processes) before throwing would never be reaped.
      await transport.connect();

      stt = await this.config.stt.startSession({
        sampleRate: inboundSampleRate,
        onError: err => {
          // Ignore errors that fire before the session is registered — otherwise
          // endSession would only flip the DB row and leave a zombie in the map.
          if (!this.sessions.has(params.sessionId)) {
            this.log.warn(
              { sessionId: params.sessionId, err },
              'STT connection error during startup (session not yet registered)',
            );
            return;
          }
          this.log.warn({ sessionId: params.sessionId, err }, 'STT connection error; ending session');
          void this.endSession(params.sessionId, 'stt_error');
        },
      });

      const active: ActiveSession = {
        sessionId: params.sessionId,
        conversationId: params.conversationId,
        roomName: params.roomName,
        caller: params.caller,
        transport,
        callerSubscribed: transport.whenCallerSubscribed?.() ?? Promise.resolve(),
        stt,
        publishSampleRate,
        history: [],
        announced: new Set(),
        turnTail: Promise.resolve(),
        currentController: null,
        activeTtsStreamIds: new Set(),
        llmActive: false,
        ttsActive: false,
        markedActive: false,
        pendingFinalText: '',
        inFlightUtterance: '',
        pendingUserWrites: new Set(),
        lastFinalFragment: '',
        pendingFragments: 0,
        wordsSinceEndOfSpeech: false,
        holdTimer: null,
        speculation: null,
        speculativeAborts: 0,
        utteranceFlushedAt: null,
        queuedUtterance: '',
        queuedFragments: 0,
        drainScheduled: false,
        carryOver: null,
        turnStats: { utterances: 0, turns: 0, bargeInCancels: 0, joinedUtterances: 0, unbackedCompletionClaims: 0 },
        ttsSeq: 0,
        ending: false,
        consecutiveTtsFailures: 0,
        externalTransport: params.transport !== undefined,
        loadedAgendas: [...(params.agendas?.loaded ?? [])],
        agendaIndex: [...(params.agendas?.index ?? [])],
        priorities,
        notes: null,
        pendingLastWordAt: null,
        queuedTiming: null,
        playoutEndsAt: 0,
        audibleUntil: 0,
        turnAudioMs: 0,
        audioStats: { chunks: 0, audioMs: 0, gapMs: 0, starvedMs: 0, starvedCount: 0 },
        starvation: new StarvationWindow(),
        loopDelay: monitorEventLoopDelay({ resolution: 10 }),
        callerMuted: pendingMute,
        pauseHeld: false,
        pauseTimer: null,
        inboundLevels: [],
        speechOnset: null,
        bargeInConfirmTimer: null,
      };
      session = active;
      active.loopDelay.enable();
      this.sessions.set(params.sessionId, active);
      if (pendingMute) this.handleCallerMuted(active, true);

      // Pipe principal audio → STT.
      transport.onRemoteAudio(frame => {
        active.stt.sendAudio(frame);
        this.recordInboundLevel(active, frame);
      });

      // Principal left / room dropped without DELETE — end the Curia session so
      // STT sockets and voice_sessions rows are not left active. Ignore while
      // endSession is already tearing down (avoids racing hangup → 404).
      transport.onClose(reason => {
        if (active.ending) return;
        this.log.info({ sessionId: params.sessionId, reason }, 'Audio transport closed; ending voice session');
        void this.endSessionWith(params.sessionId, reason, true);
      });

      // Handle transcripts (interim → barge-in; final+endpoint → turn).
      stt.onTranscript(event => {
        this.handleTranscript(active, event);
      });
      // Recorded whatever the barge-in setting: the speculative turn's resume check
      // reads the onset too. Only the barge-in on it is gated (checkSpeechOnset).
      stt.onSpeechStarted?.(event => {
        this.handleSpeechStarted(active, Date.now() - event.startedAgoMs);
      });

      // Inbound console calls: Curia opens the conversation (#1596). Enqueued on
      // the turn chain so a barged-in greeting fully unwinds before the first
      // user turn. Per-session flag — outbound (Curia-initiated) callers pass
      // openingGreeting: false when that path exists.
      if (params.openingGreeting !== false) {
        this.enqueueGreetingTurn(active);
      }

      this.log.info(
        { sessionId: params.sessionId, conversationId: params.conversationId, inboundSampleRate, publishSampleRate },
        'Voice session runtime started',
      );
    } catch (err) {
      this.sessions.get(params.sessionId)?.loopDelay.disable();
      this.sessions.delete(params.sessionId);
      if (stt) {
        try {
          stt.cancel();
        } catch (cancelErr) {
          this.log.debug({ sessionId: params.sessionId, err: cancelErr }, 'error cancelling STT after start failure');
        }
      }
      try {
        await transport.disconnect();
      } catch (disconnectErr) {
        this.log.warn({ sessionId: params.sessionId, err: disconnectErr }, 'error disconnecting transport after start failure');
      }
      throw err;
    }
  }

  /**
   * Swap the previous final for the second-pass text. A replacement that
   * arrives after the hold has already flushed is left alone: the turn is
   * running on the first draft.
   */
  private replaceLastFinal(session: ActiveSession, event: SttTranscriptEvent): void {
    const text = event.text.trim();
    if (text.length === 0) return;
    if (session.pendingFinalText.length === 0) {
      if (session.utteranceFlushedAt !== null) {
        this.log.info(
          {
            sessionId: session.sessionId,
            'voice.stt_replace_late_ms': Date.now() - session.utteranceFlushedAt,
          },
          'voice STT replacement arrived after the hold',
        );
      }
      return;
    }
    const previous = session.lastFinalFragment;
    let next = text;
    if (previous.length > 0 && session.pendingFinalText.endsWith(previous)) {
      const stem = session.pendingFinalText.slice(0, -previous.length).trimEnd();
      next = stem.length > 0 ? `${stem} ${text}` : text;
    }
    // The same cap as a final. The held draft already fits it, so an
    // over-long replacement keeps the draft rather than dropping the utterance.
    const maxBytes = this.config.maxUtteranceBytes ?? DEFAULT_MAX_UTTERANCE_BYTES;
    if (Buffer.byteLength(next, 'utf8') > maxBytes) {
      this.log.warn(
        { sessionId: session.sessionId, nextBytes: Buffer.byteLength(next, 'utf8'), maxBytes },
        'voice STT replacement exceeded maxUtteranceBytes; keeping the streaming draft',
      );
      return;
    }
    session.pendingFinalText = next;
    session.lastFinalFragment = text;
    if (event.speechEndedAgoMs !== undefined) {
      session.pendingLastWordAt = Date.now() - event.speechEndedAgoMs;
    }
    // A turn already started on the draft keeps going when only the case and
    // punctuation changed. Different words: start again on the corrected text.
    const speculation = this.liveSpeculation(session);
    if (speculation && !sameWords(speculation.pendingText, next)) {
      this.abandonSpeculation(session, 'revised');
      this.speculate(session, speculation.endOfSpeechAt);
    }
  }

  private handleTranscript(session: ActiveSession, event: SttTranscriptEvent): void {
    if (session.ending) return;
    // The local second pass. It corrects the final already held; appending it
    // would speak both drafts, and re-arming the hold would push it past the
    // window it is meant to land in.
    if (event.replaces) {
      this.replaceLastFinal(session, event);
      return;
    }
    const text = event.text.trim();

    // Gate on length + confidence so speaker echo / noise neither interrupts
    // Curia mid-sentence nor holds a finished utterance open.
    const confident = event.confidence === undefined || event.confidence >= BARGE_IN_MIN_CONFIDENCE;
    const isSpeech = text.length >= BARGE_IN_MIN_CHARS && confident;

    // Any confident words confirm an onset barge-in, a short "no" included: the
    // length gate is there to stop echo starting a barge-in, not to judge one.
    if (text.length > 0 && confident) this.confirmBargeIn(session);

    // The caller resumed before the hold closed: the turn started on what they
    // had said so far is dropped unheard. This is not a barge-in. Nothing was
    // spoken, and the utterance is still held, so nothing is carried over.
    if (isSpeech && this.liveSpeculation(session)) {
      this.abandonSpeculation(session, 'resumed');
    }

    // Barge-in: speech while the assistant talks cancels it. Audio still queued
    // after the turn ended is the reply's tail, and is dropped too.
    if (isSpeech && (session.llmActive || session.ttsActive || this.audioQueued(session))) {
      this.bargeIn(session, { trigger: 'transcript', detectMs: event.speechStartedAgoMs });
    }

    if (event.isFinal && text.length > 0) {
      session.pendingLastWordAt = event.speechEndedAgoMs !== undefined ? Date.now() - event.speechEndedAgoMs : null;
    }

    // Speech inside the hold window: the caller resumed. Restart the hold rather
    // than clearing it — an interim Deepgram later revises away never brings a
    // final or an end-of-speech, and the held utterance must still run (#2240).
    if (isSpeech && session.holdTimer) {
      this.armHold(session);
    }

    if (!event.isFinal) return;

    if (text.length > 0) {
      const next = session.pendingFinalText ? `${session.pendingFinalText} ${text}` : text;
      const maxBytes = this.config.maxUtteranceBytes ?? DEFAULT_MAX_UTTERANCE_BYTES;
      if (Buffer.byteLength(next, 'utf8') > maxBytes) {
        this.log.warn(
          {
            sessionId: session.sessionId,
            pendingBytes: Buffer.byteLength(session.pendingFinalText, 'utf8'),
            nextBytes: Buffer.byteLength(next, 'utf8'),
            maxBytes,
          },
          'voice utterance exceeded maxUtteranceBytes; dropping pending transcript',
        );
        session.pendingFinalText = '';
        session.lastFinalFragment = '';
        session.pendingFragments = 0;
        session.wordsSinceEndOfSpeech = false;
        return;
      }
      session.pendingFinalText = next;
      session.lastFinalFragment = text;
      session.wordsSinceEndOfSpeech = true;
    }

    // End-of-speech. Deepgram can send it twice per utterance (speech_final,
    // then UtteranceEnd with no words); only one that closes new words counts.
    if (event.speechFinal) {
      const closedWords = session.wordsSinceEndOfSpeech;
      if (closedWords) {
        session.wordsSinceEndOfSpeech = false;
        session.pendingFragments += 1;
        session.turnStats.utterances += 1;
      }
      // End of the caller's speech to the event that closed it, whether a
      // speech_final or an UtteranceEnd after the words. Once per utterance
      // (closedWords). Absent without word timings; a guessed clock would not be
      // the latency the field documents.
      if (closedWords && session.pendingLastWordAt !== null) {
        this.log.info(
          { sessionId: session.sessionId, 'voice.stt_final_ms': Math.max(0, Date.now() - session.pendingLastWordAt) },
          'voice STT final',
        );
      }
      if (session.pendingFinalText.trim().length === 0) return;

      if ((this.config.turnHoldMs ?? DEFAULT_TURN_HOLD_MS) <= 0) {
        this.flushPendingUtterance(session);
        return;
      }
      // Re-arm whenever this end-of-speech closed new words, including a short or
      // low-confidence "ok" that did not pass the speech gate above. One with no
      // new words (UtteranceEnd right after speech_final) keeps the deadline.
      if (closedWords || !session.holdTimer) {
        this.armHold(session);
      }
      // New words: start the turn now, on everything held so far (#2831).
      if (closedWords) {
        this.abandonSpeculation(session, 'resumed');
        // The resume boundary is the last word's end when the STT timed it: the
        // final can arrive after the caller has already started again.
        this.speculate(session, session.pendingLastWordAt ?? Date.now());
      }
    }
  }

  /**
   * Start a user turn on the held utterance before the hold closes (#2831), so
   * the model's time to first token overlaps the hold. Only when no other turn
   * would run first: otherwise the hold flushes into the queue as before.
   */
  private speculate(session: ActiveSession, endOfSpeechAt = Date.now()): void {
    if (this.config.speculativeTurnStart === false) return;
    if (session.ending || session.callerMuted || this.liveSpeculation(session)) return;
    // A turn still unwinding from a cancel is fine: this one chains behind it.
    // If it has not started by the time the hold closes, it is dropped there.
    const running = session.currentController !== null && !session.currentController.signal.aborted;
    if (running || session.drainScheduled || session.queuedUtterance.length > 0) return;
    const pendingText = session.pendingFinalText.trim();
    if (pendingText.length === 0) return;
    const carry = session.carryOver;
    const utterance = joinUtterances(carry?.utterance ?? '', pendingText);
    // An over-long join drops the carry at drain time; leave that to the drain.
    if (carry && Buffer.byteLength(utterance, 'utf8') > (this.config.maxUtteranceBytes ?? DEFAULT_MAX_UTTERANCE_BYTES)) {
      return;
    }
    const controller = new AbortController();
    const speculation: SpeculativeTurn = {
      gate: new TurnGate(controller.signal),
      controller,
      utterance,
      pendingText,
      carry,
      startedAt: Date.now(),
      endOfSpeechAt,
      confirmedUtterance: null,
      fragments: 0,
      turnGap: { timing: null, startedAt: Date.now() },
    };
    session.speculation = speculation;
    session.turnTail = session.turnTail
      .catch(err => {
        this.log.warn({ sessionId: session.sessionId, err }, 'previous voice turn rejected; continuing chain');
      })
      .then(() => this.runSpeculativeTurn(session, speculation));
  }

  /**
   * The speculative turn, if it can still be confirmed. A mute or a barge-in
   * aborts its controller directly, which abandons the gate: that one is
   * cleared here, and the held words flush to the queue as usual.
   */
  private liveSpeculation(session: ActiveSession): SpeculativeTurn | null {
    const speculation = session.speculation;
    if (speculation && speculation.gate.state !== 'pending') session.speculation = null;
    return session.speculation;
  }

  /** Drop a speculative turn unheard: its gate abandons, so it writes and says nothing. */
  private abandonSpeculation(session: ActiveSession, reason: 'resumed' | 'revised' | 'changed' | 'muted' | 'ended'): void {
    const speculation = this.liveSpeculation(session);
    if (!speculation) return;
    session.speculation = null;
    session.speculativeAborts += 1;
    speculation.controller.abort();
    this.log.info(
      { sessionId: session.sessionId, reason, 'voice.speculative_age_ms': Date.now() - speculation.startedAt },
      'voice speculative turn abandoned',
    );
  }

  /**
   * The hold closed. Confirm the speculative turn if it was built from what is
   * held now, ignoring case and punctuation. Returns false when there was none
   * to confirm, or it was stale and is abandoned: the caller flushes as usual.
   */
  private confirmSpeculation(session: ActiveSession, utterance: string, fragments: number): boolean {
    const speculation = this.liveSpeculation(session);
    if (!speculation) return false;
    // Only a speculation that is the running turn: one still chained behind a
    // cancelled turn would skip the drain's checks (a carry that turn leaves when
    // it unwinds, a mute, a hang-up before it starts). The queue path has them.
    // A turn that already ended (the model errored inside the hold) is retried
    // here on purpose, through the queue; it logs as 'changed' like the rest.
    const current = session.currentController === speculation.controller
      && !session.callerMuted
      && session.carryOver === speculation.carry
      && !session.drainScheduled
      && session.queuedUtterance.length === 0
      && sameWords(speculation.pendingText, utterance);
    if (!current) {
      this.abandonSpeculation(session, 'changed');
      return false;
    }
    // An over-long join drops the carry at drain time; leave that to the drain.
    const confirmed = joinUtterances(speculation.carry?.utterance ?? '', utterance);
    if (speculation.carry && Buffer.byteLength(confirmed, 'utf8') > (this.config.maxUtteranceBytes ?? DEFAULT_MAX_UTTERANCE_BYTES)) {
      this.abandonSpeculation(session, 'changed');
      return false;
    }
    session.speculation = null;
    // The turn took the carry-over, as a drain would.
    session.carryOver = null;
    const now = Date.now();
    speculation.confirmedUtterance = confirmed;
    speculation.fragments = (speculation.carry?.fragments ?? 0) + fragments;
    speculation.turnGap.timing = { lastWordAt: session.pendingLastWordAt, endOfSpeechAt: now };
    speculation.turnGap.startedAt = now;
    this.log.info(
      {
        sessionId: session.sessionId,
        'voice.speculative_lead_ms': now - speculation.startedAt,
        'voice.speculative_aborts': session.speculativeAborts,
      },
      'voice speculative turn confirmed',
    );
    session.speculativeAborts = 0;
    speculation.gate.confirm();
    return true;
  }

  /** (Re)start the hold; when it fires, the pending utterance becomes a turn. */
  private armHold(session: ActiveSession): void {
    if (session.holdTimer) clearTimeout(session.holdTimer);
    session.holdTimer = setTimeout(() => {
      session.holdTimer = null;
      this.flushPendingUtterance(session);
    }, this.config.turnHoldMs ?? DEFAULT_TURN_HOLD_MS);
  }

  /** Hand the finished utterance to the turn queue. */
  private flushPendingUtterance(session: ActiveSession): void {
    if (session.holdTimer) {
      clearTimeout(session.holdTimer);
      session.holdTimer = null;
    }
    // A final segment can land after the last end-of-speech (a short "ok", or one
    // Deepgram finalizes mid-speech) and the hold can fire before its own
    // end-of-speech. Close it here, or it would count against the next utterance.
    if (session.wordsSinceEndOfSpeech) {
      session.wordsSinceEndOfSpeech = false;
      session.pendingFragments += 1;
      session.turnStats.utterances += 1;
    }
    // The caller's voice came back after the early start, before any words reached
    // the transcript: that is a resume. Drop the turn and hold again, so a tool it
    // prepared is not released on words the caller is about to extend. The onset
    // must be backed by the caller's level, as for a barge-in: a cough or breath is
    // not a resume. One too young to judge keeps the early start and holds again.
    const early = this.liveSpeculation(session);
    const onset = session.speechOnset;
    if (early && onset && onset.at >= early.endOfSpeechAt) {
      const voiced = this.onsetLevel(session, onset.at).voicedMs >= SPEECH_START_VOICED_MS;
      if (voiced || Date.now() - onset.at < SPEECH_START_VOICED_MS) {
        if (voiced) this.abandonSpeculation(session, 'resumed');
        this.armHold(session);
        return;
      }
    }
    const utterance = session.pendingFinalText.trim();
    const fragments = Math.max(session.pendingFragments, 1);
    session.pendingFinalText = '';
    session.lastFinalFragment = '';
    session.pendingFragments = 0;
    if (utterance.length === 0) {
      this.abandonSpeculation(session, 'changed');
    } else if (this.confirmSpeculation(session, utterance, fragments)) {
      session.utteranceFlushedAt = Date.now();
    } else {
      session.utteranceFlushedAt = Date.now();
      // The early starts dropped for these words end here, on the queued turn.
      if (session.speculativeAborts > 0) {
        this.log.info(
          { sessionId: session.sessionId, 'voice.speculative_aborts': session.speculativeAborts },
          'voice held utterance queued after speculative starts were dropped',
        );
        session.speculativeAborts = 0;
      }
      this.enqueueUtterance(session, utterance, fragments, {
        lastWordAt: session.pendingLastWordAt,
        endOfSpeechAt: Date.now(),
      });
    }
    session.pendingLastWordAt = null;
  }

  /** Published audio may still be playing and the transport can drop it. */
  private audioQueued(session: ActiveSession): boolean {
    return session.transport.clearQueuedAudio !== undefined && session.audibleUntil > Date.now();
  }

  /** Nothing published is left to play: the transport's queue was just dropped. */
  private markPlayoutFlushed(session: ActiveSession): void {
    session.playoutEndsAt = Date.now();
    session.audibleUntil = session.playoutEndsAt;
  }

  private recordInboundLevel(session: ActiveSession, frame: PcmFrame): void {
    const now = Date.now();
    const levels = session.inboundLevels;
    const ms = (frame.pcm.length / frame.sampleRate) * 1000;
    // Earlier frames of the same chunk played before this one: move their ends back.
    for (let i = levels.length - 1; i >= 0 && levels[i]!.at === now; i -= 1) levels[i]!.end -= ms;
    levels.push({ at: now, end: now, ms, dbfs: frameDbfs(frame.pcm) });
    while (levels.length > 0 && levels[0]!.at < now - INBOUND_LEVEL_HISTORY_MS) levels.shift();
    if (session.speechOnset) this.checkSpeechOnset(session);
  }

  /** The STT heard speech begin at `onsetAt` (wall clock). Barge in once the level backs it. */
  private handleSpeechStarted(session: ActiveSession, onsetAt: number): void {
    if (session.ending) return;
    if (session.speechOnset) clearTimeout(session.speechOnset.timer);
    const timer = setTimeout(() => {
      if (session.speechOnset?.timer !== timer) return;
      session.speechOnset = null;
      // Curia was talking and the onset never reached the level: echo, noise, or
      // a quiet caller. The level is what tunes the threshold (#2401).
      if (session.ending || !this.audioQueued(session) || this.config.bargeInOnSpeechStart === false) return;
      this.log.info(
        {
          sessionId: session.sessionId,
          'voice.speech_start_caller_dbfs': this.roundDbfs(this.onsetLevel(session, onsetAt).maxDbfs),
          minDbfs: this.config.bargeInSpeechStartMinDbfs ?? DEFAULT_SPEECH_START_MIN_DBFS,
        },
        'voice speech onset below barge-in level; Curia kept talking',
      );
    }, SPEECH_START_WINDOW_MS);
    session.speechOnset = { at: onsetAt, timer };
    this.checkSpeechOnset(session);
  }

  private checkSpeechOnset(session: ActiveSession): void {
    const onset = session.speechOnset;
    if (!onset || session.ending || this.config.bargeInOnSpeechStart === false) return;
    // Only while Curia is audible. Before the first frame nothing is heard yet,
    // and a cancel there carries the utterance until the caller speaks again, so
    // a cough would leave the turn unspoken. The transcript gate covers it.
    if (!this.audioQueued(session)) return;
    const { voicedMs, maxDbfs } = this.onsetLevel(session, onset.at);
    if (voicedMs < SPEECH_START_VOICED_MS) return;
    clearTimeout(onset.timer);
    session.speechOnset = null;
    this.bargeIn(session, {
      trigger: 'speech_start',
      detectMs: Math.max(0, Date.now() - onset.at),
      callerDbfs: this.roundDbfs(maxDbfs),
    });
  }

  /** Caller audio since `onsetAt`: ms at or above the threshold, and the loudest frame. */
  private onsetLevel(session: ActiveSession, onsetAt: number): { voicedMs: number; maxDbfs: number } {
    const minDbfs = this.config.bargeInSpeechStartMinDbfs ?? DEFAULT_SPEECH_START_MIN_DBFS;
    let voicedMs = 0;
    let maxDbfs = -Infinity;
    for (const level of session.inboundLevels) {
      // Only the part of the frame's audio after the onset counts.
      const afterOnsetMs = Math.min(level.ms, level.end - onsetAt);
      if (afterOnsetMs <= 0) continue;
      if (level.dbfs >= minDbfs) voicedMs += afterOnsetMs;
      maxDbfs = Math.max(maxDbfs, level.dbfs);
    }
    return { voicedMs, maxDbfs };
  }

  /** One decimal for logs; null for no audio or digital silence (JSON has no -Infinity). */
  private roundDbfs(dbfs: number): number | null {
    return Number.isFinite(dbfs) ? Math.round(dbfs * 10) / 10 : null;
  }

  /** A qualifying transcript followed a speech-onset barge-in: it was the caller. */
  private confirmBargeIn(session: ActiveSession): void {
    if (!session.bargeInConfirmTimer) return;
    clearTimeout(session.bargeInConfirmTimer);
    session.bargeInConfirmTimer = null;
  }

  private bargeIn(session: ActiveSession, cause: BargeInTrigger): void {
    const controller = session.currentController;
    const turnActive = controller !== null && !controller.signal.aborted;
    // A finished turn can leave its last seconds queued (Signal: PulseAudio).
    if (!turnActive && !this.audioQueued(session)) return;

    const startedAt = Date.now();
    if (turnActive) {
      for (const streamId of session.activeTtsStreamIds) {
        this.config.tts.cancel(streamId);
      }
      controller.abort();
      session.ttsActive = false;
      session.turnStats.bargeInCancels += 1;
    }
    const stopMs = Date.now() - startedAt;

    // No words yet: a noise loud enough to pass the level guard would cut Curia
    // off just the same. Log it so false barge-ins can be counted (#2401).
    if (cause.trigger === 'speech_start') {
      if (session.bargeInConfirmTimer) clearTimeout(session.bargeInConfirmTimer);
      session.bargeInConfirmTimer = setTimeout(() => {
        session.bargeInConfirmTimer = null;
        if (session.ending) return;
        this.log.warn(
          { sessionId: session.sessionId, confirmMs: SPEECH_START_CONFIRM_MS },
          'voice barge-in on speech onset was not followed by speech',
        );
      }, SPEECH_START_CONFIRM_MS);
    }

    // Audio already handed to the transport keeps playing unless it is dropped.
    // `aheadMs` is how far the transport has accepted writes ahead of the wall
    // clock, which is not what the caller still hears: on Signal, pacat's pipe paces
    // writes to real time once full, and PulseAudio's buffer never enters it. The
    // transport's own figure, when it has one, is the real queue (LiveKit).
    const aheadMs = Math.max(0, session.playoutEndsAt - Date.now());
    let transportQueuedMs: number | undefined;
    try {
      transportQueuedMs = session.transport.queuedAudioMs?.();
    } catch (err) {
      this.log.debug({ sessionId: session.sessionId, err }, 'transport queued-audio read failed');
    }
    let flushed = false;
    if (session.transport.clearQueuedAudio) {
      try {
        session.transport.clearQueuedAudio();
        this.markPlayoutFlushed(session);
        flushed = true;
      } catch (err) {
        this.log.warn({ sessionId: session.sessionId, err }, 'failed to clear queued audio on barge-in');
      }
    }
    // info: speech onset → heard silence is detect + stop + whatever queued audio
    // still plays (#2379). Detect comes from the STT's word timings when present.
    this.log.info(
      {
        sessionId: session.sessionId,
        trigger: cause.trigger,
        turnActive,
        'voice.barge_in_detect_ms': cause.detectMs,
        'voice.barge_in_caller_dbfs': cause.callerDbfs,
        'voice.barge_in_stop_ms': stopMs,
        'voice.barge_in_accepted_ahead_ms': Math.round(aheadMs),
        'voice.barge_in_transport_queued_ms': transportQueuedMs === undefined ? undefined : Math.round(transportQueuedMs),
        'voice.barge_in_turn_audio_ms': Math.round(session.turnAudioMs),
        flushed,
      },
      'voice barge-in: cancelled assistant turn',
    );
  }

  /** Stop TTS and abort the in-flight turn. A mute does not count as a barge-in. */
  private stopSpeaking(session: ActiveSession): void {
    for (const streamId of session.activeTtsStreamIds) {
      this.config.tts.cancel(streamId);
    }
    const controller = session.currentController;
    if (controller && !controller.signal.aborted) controller.abort();
    session.ttsActive = false;
  }

  /**
   * Queue a finished utterance. Utterances that finish while a turn is still
   * running join into one, so they run as a single turn when it ends instead of
   * replaying one turn per fragment (#2240). A carried-over utterance from a
   * silently cancelled turn is joined in front at drain time.
   */
  private enqueueUtterance(
    session: ActiveSession,
    utterance: string,
    fragments: number,
    timing: UtteranceTiming,
  ): void {
    session.queuedUtterance = joinUtterances(session.queuedUtterance, utterance);
    session.queuedFragments += fragments;
    // The latest utterance's timing is the gap the caller waits through.
    session.queuedTiming = timing;
    this.scheduleDrain(session);
  }

  /**
   * Serialize turns onto the tail so a barged-in turn fully unwinds before the
   * next starts. A muted caller leaves the queue where it is; unmute drains it.
   */
  private scheduleDrain(session: ActiveSession): void {
    if (session.drainScheduled) return;
    session.drainScheduled = true;
    session.turnTail = session.turnTail
      .catch(err => {
        this.log.warn({ sessionId: session.sessionId, err }, 'previous voice turn rejected; continuing chain');
      })
      .then(async () => {
        await this.drainQueuedTurn(session);
      });
  }

  private async drainQueuedTurn(session: ActiveSession): Promise<void> {
    session.drainScheduled = false;
    // endSession takes any carry-over itself, synchronously with setting ending.
    if (session.ending) return;
    // Hold the turn while the phone has the mic muted. Unmute drains it.
    if (session.callerMuted) return;
    const carry = session.carryOver;
    const queued = session.queuedUtterance;
    const queuedFragments = session.queuedFragments;
    const timing = session.queuedTiming;
    session.carryOver = null;
    session.queuedUtterance = '';
    session.queuedFragments = 0;
    session.queuedTiming = null;

    let next = joinUtterances(carry?.utterance ?? '', queued);
    let nextFragments = (carry?.fragments ?? 0) + queuedFragments;
    const maxBytes = this.config.maxUtteranceBytes ?? DEFAULT_MAX_UTTERANCE_BYTES;
    if (carry && Buffer.byteLength(next, 'utf8') > maxBytes) {
      this.log.warn(
        { sessionId: session.sessionId, maxBytes },
        'joined voice utterance exceeded maxUtteranceBytes; dropping the carried-over part',
      );
      await this.pairCarriedUtterance(session, carry);
      next = queued;
      nextFragments = queuedFragments;
    }
    if (next.length === 0) return;
    await this.runUserTurn(session, next, nextFragments, timing);
  }

  /**
   * A user turn reached an outcome — a reply, an error, or a hang-up — instead
   * of being carried into a later turn. Every fragment but one in it was joined,
   * so utterances = turns + joinedUtterances across a session.
   */
  private recordTurnOutcome(session: ActiveSession, fragments: number): void {
    session.turnStats.turns += 1;
    session.turnStats.joinedUtterances += Math.max(fragments - 1, 0);
  }

  /** Store a queued utterance that never became a turn, without inventing a reply. */
  private async persistQueuedUtterance(session: ActiveSession, utterance: string): Promise<void> {
    if (!this.config.workingMemory) return;
    const stored = sanitizeOutput(utterance);
    if (stored.length === 0) return;
    await this.trackSpokenCodes(session, utterance);
    try {
      await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
        role: 'user',
        content: stored,
      }, {
        senderContactId: persistableCallerContactId(session.caller.contactId) ?? null,
        channelId: 'voice',
        summarize: 'background',
      });
    } catch (err) {
      this.log.warn(
        { sessionId: session.sessionId, err },
        'failed to persist queued voice utterance — the backgrounded line will be missing from history',
      );
    }
  }

  /**
   * Pair a carried-over utterance that will not join a later turn with the
   * failure marker, so its stored user row is not left unpaired (dropped from
   * later LLM context, shown without a reply in console history).
   */
  private async pairCarriedUtterance(session: ActiveSession, carry: CarriedUtterance): Promise<void> {
    await this.persistIncompleteAssistantTurn(session, {
      inProcessContent: carry.utterance,
      storedContent: carry.storedContent,
      persistToStore: carry.persisted,
    });
    this.recordTurnOutcome(session, carry.fragments);
  }

  private enqueueGreetingTurn(session: ActiveSession): void {
    session.turnTail = session.turnTail
      .catch(err => {
        this.log.warn({ sessionId: session.sessionId, err }, 'previous voice turn rejected; continuing chain');
      })
      .then(() => this.runGreetingTurn(session));
  }

  /** Clear llmActive / currentController for a turn that is unwinding. */
  private clearTurnState(session: ActiveSession, controller: AbortController): void {
    session.llmActive = false;
    if (session.currentController === controller) {
      session.currentController = null;
    }
  }

  private trimSessionHistory(session: ActiveSession): void {
    if (session.history.length > MAX_HISTORY_MESSAGES) {
      session.history.splice(0, session.history.length - MAX_HISTORY_MESSAGES);
    }
  }

  /**
   * Shared spoken-turn lifecycle for greeting and user turns (#1596 review).
   * Owns: controller/`llmActive`, mark-active, ending/aborted checkpoints,
   * speech handler, system prompt, VoiceTurnRunner, and a single finally teardown.
   * Callers supply only what differs (TTFA key, message assembly, tools, persist).
   */
  private async runAssistantTurn(
    session: ActiveSession,
    opts: {
      /** Tags the first-token line so ADR-038's user-turn gate can drop greetings (#2271). */
      turnKind: 'greeting' | 'user';
      ttfaLogKey: 'voice.ttfa_ms' | 'voice.greeting_ttfa_ms';
      ttfaLogMessage: string;
      failureLogMessage: string;
      /**
       * Prior history for message assembly. When omitted the core loads it
       * (greeting). User turns pass the pre-loaded prior so the current
       * utterance can be persisted before the assistant runs.
       */
      priorHistory?: Message[];
      /** Cross-conversation recall block. Omitted when the caller loaded history itself and passed null. */
      contactRecent?: string | null;
      assembleMessages: (ctx: {
        systemPrompt: VoiceSystemPromptParts;
        priorHistory: Message[];
        contactRecent: string | null;
      }) => Message[];
      /**
       * `callable` wires the coordinator tools and filler (user turns). `listed`
       * sends the same tool list but forbids calls (the greeting): Anthropic
       * caches tools ahead of the system prompt, so a greeting without them could
       * never share its cached prefix with the turns after it (#2831).
       */
      tools: 'callable' | 'listed';
      /**
       * The user turn's inbound.message id, passed to the tool bridge for audit
       * (#1968). Read at each tool call: a speculative turn publishes it only once
       * confirmed.
       */
      turnEventId?: () => string | undefined;
      /**
       * A speculative turn (#2831): speech, tool calls and every persist wait for
       * the gate, and `committed` (the user turn's own writes, done on confirm).
       * An abandoned gate means the turn never happened: nothing is persisted.
       */
      speculation?: { committed: Promise<boolean> };
      /**
       * Turn-gap timings (#2379), user turns only: the utterance's timing, and when
       * the turn left the queue (before its bus/history preamble).
       */
      turnGap?: TurnGap;
      /** Persist a completed spoken reply (in-process + working_memory). */
      persistSuccess: (finalText: string) => Promise<void>;
      /**
       * Pair a user turn that was already persisted when this assistant turn
       * does not `persistSuccess` — every exit, including abort during the
       * prelude. `spokenText` is what was handed to TTS (empty when nothing
       * was heard). `cancelledSilently` is true when barge-in cancelled the
       * turn before any audio played (#2240). Greeting omits this; its cue is
       * written only on success.
       */
      persistIncomplete?: (spokenText: string | undefined, outcome: { cancelledSilently: boolean }) => Promise<void>;
      /**
       * Controller the caller already registered (user turns register it before
       * their preamble so barge-in reaches it there too). Created here otherwise.
       */
      controller?: AbortController;
    },
  ): Promise<void> {
    if (session.ending) {
      if (!opts.speculation || await opts.speculation.committed) {
        await this.safePersistIncomplete(opts.persistIncomplete, session, undefined, false);
      }
      return;
    }

    // Register the controller BEFORE any await so a concurrent endSession can
    // abort this turn (otherwise updateStatus yields with currentController
    // still null and a phantom reply can persist after hangup).
    const controller = opts.controller ?? new AbortController();
    session.currentController = controller;
    session.llmActive = true;

    let completed = false;
    let spokenForPairing: string | undefined;
    let audioPlayed = false;
    // Reply sentences that reached the caller as audio. A sentence queued
    // before its first frame was not heard, so a cut-off turn records only these.
    const heardSentences: string[] = [];
    const heardText = (): string | undefined =>
      heardSentences.length > 0 ? heardSentences.join(' ') : undefined;
    // A turn that reached a tool may have had side effects, heard or not.
    let toolInvoked = false;
    try {
      if (!session.markedActive) {
        session.markedActive = true;
        try {
          await this.config.sessionStore.updateStatus(session.sessionId, 'active');
        } catch (err) {
          this.log.warn({ sessionId: session.sessionId, err }, 'failed to mark voice session active');
        }
      }

      if (session.ending || controller.signal.aborted) return;

      let priorHistory = opts.priorHistory;
      let contactRecent = opts.contactRecent ?? null;
      if (!priorHistory) {
        const loaded = await this.loadTurnContext(session);
        priorHistory = loaded.history;
        contactRecent = loaded.contactRecent;
      }
      if (session.ending || controller.signal.aborted) return;

      const turnStartedAt = Date.now();
      session.turnAudioMs = 0;
      let ttfaRecorded = false;
      const fillerStreamId = `${session.sessionId}-filler`;
      const speak = this.createSpeechHandler(session, controller, {
        onSentenceAudio: (sentence, meta) => {
          if (meta.streamId !== fillerStreamId) heardSentences.push(sentence.trim());
        },
        onFirstAudio: () => {
          audioPlayed = true;
          if (ttfaRecorded) return;
          ttfaRecorded = true;
          const now = Date.now();
          // The gap the caller hears, split (#2379): last word → hold fired is the
          // end-of-speech wait (endpointing + hold); hold fired → turn start is time
          // queued behind a running turn; last word → audio is the whole gap.
          // Omitted when this utterance had no word timings.
          const gap = opts.turnGap;
          const gaps = gap && gap.timing?.lastWordAt != null
            ? {
              'voice.end_of_speech_wait_ms': gap.timing.endOfSpeechAt - gap.timing.lastWordAt,
              'voice.turn_queue_wait_ms': gap.startedAt - gap.timing.endOfSpeechAt,
              'voice.last_word_to_audio_ms': now - gap.timing.lastWordAt,
            }
            : {};
          // info: what the caller hears, logged beside llm_ttft_ms for ADR-038's check (#2245).
          this.log.info(
            // A speculative turn started inside the hold: measure from the confirm,
            // so the field keeps its meaning (the hold is outside it, ADR-038).
            { sessionId: session.sessionId, [opts.ttfaLogKey]: now - (opts.speculation && gap ? gap.startedAt : turnStartedAt), ...gaps },
            opts.ttfaLogMessage,
          );
        },
      });
      // A speculative turn says nothing until the hold confirms it (#2831).
      const speculation = opts.speculation;
      const onSpeechText = speculation
        ? async (sentence: string, meta: { streamId: string }): Promise<void> => {
          if (await speculation.committed) await speak(sentence, meta);
        }
        : speak;

      const systemPrompt = await this.buildTurnSystemPrompt(session, opts.turnKind);
      if (session.ending || controller.signal.aborted) return;

      const messages = opts.assembleMessages({ systemPrompt, priorHistory, contactRecent });

      let tools: ToolDefinition[] | undefined;
      let invokeTool: ((call: ToolCall) => Promise<{ content: string; is_error?: boolean }>) | undefined;
      let onFiller: ((text: string) => Promise<void>) | undefined;

      tools = this.toolBridge
        ? this.toolBridge.resolveVoiceTools()
        : (this.config.resolveVoiceTools ? this.config.resolveVoiceTools() : this.config.tools);
      if (opts.tools === 'callable') {
        const turnDateResolveTracker = new TurnDateResolveTracker();
        const invoker = this.toolBridge
          ? this.toolBridge.invokeTool.bind(this.toolBridge)
          : this.config.invokeTool;
        invokeTool = invoker
          ? async (call: ToolCall) => {
            toolInvoked = true;
            const result = await invoker(call, {
              conversationId: session.conversationId,
              sessionId: session.sessionId,
              caller: session.caller,
              turnDateResolveResults: turnDateResolveTracker.snapshot(),
              turnEventId: opts.turnEventId?.(),
              signal: controller.signal,
            });
            if (call.name === 'date-resolve') {
              turnDateResolveTracker.recordFromJsonContent(result.content, result.is_error);
            }
            if (call.name === 'meeting-agenda-load') {
              await this.noteMeetingAgendaLoad(session, result);
            }
            if (call.name === 'meeting-notes-start') {
              this.noteMeetingNotesStart(session, result);
            }
            if (result.actionLine) await this.recordCallAction(session, result.actionLine);
            for (const line of result.moreActionLines ?? []) await this.recordCallAction(session, line);
            // The action line is the system's record, never part of what the model reads.
            return { content: result.content, ...(result.is_error && { is_error: true }) };
          }
          : undefined;

        onFiller = async filler => {
          await onSpeechText(filler, { streamId: fillerStreamId });
        };
      }
      // No tool runs for a turn the caller may still be adding to (#2831), read-only
      // ones included: the hold closes long before most turns reach a tool.
      const unconfirmedInvoke = invokeTool;
      if (speculation && unconfirmedInvoke) {
        invokeTool = async (call: ToolCall) => {
          if (!(await speculation.committed)) {
            return { content: 'The caller kept talking; this turn was dropped before the tool ran.', is_error: true };
          }
          // A barge-in or hang-up while the confirmed turn's own writes ran: a send
          // must not start. Belt and braces: the filler and the runner's own signal
          // check, both after `committed`, normally stop the turn before this runs.
          if (controller.signal.aborted) {
            return { content: 'The turn was cancelled before the tool ran.', is_error: true };
          }
          return unconfirmedInvoke(call);
        };
      }

      const runner = new VoiceTurnRunner({
        provider: this.config.llm,
        model: this.config.model,
        logger: this.log,
        turnKind: opts.turnKind,
        tools,
        ...(opts.tools === 'listed' ? { toolChoice: 'none' as const } : {}),
        invokeTool,
        onFiller,
        firstClauseMinWords: this.config.firstClauseMinWords,
        onSpeechText,
      });

      const result = await runner.runTurn({ messages, signal: controller.signal });
      // A speculative reply that finished before the hold closed waits for it;
      // an abandoned one is dropped in `finally`.
      if (speculation && !(await speculation.committed)) return;
      // A turn that finished while the mic was muted was not heard. Do not
      // record it as something Curia said. An unheard turn is held instead.
      if (session.callerMuted && !audioPlayed) {
        spokenForPairing = undefined;
        return;
      }
      if (result.aborted || session.ending || result.finalText.length === 0) {
        spokenForPairing = heardText();
        return;
      }
      if (session.callerMuted) {
        spokenForPairing = heardText();
        return;
      }

      // #2428: "Done, boss" with no tool call, and nothing was sent. A prod signal,
      // not a filter: the reply was already spoken. The claim, not the reply text.
      if (!toolInvoked) {
        const claim = findCompletionClaim(result.finalText);
        if (claim) {
          session.turnStats.unbackedCompletionClaims += 1;
          this.log.warn({ sessionId: session.sessionId, claim }, 'voice reply claimed an action in a turn with no tool call');
        }
      }
      await opts.persistSuccess(result.finalText);
      completed = true;
    } catch (err) {
      this.log.warn({ sessionId: session.sessionId, err }, opts.failureLogMessage);
      if (err instanceof VoiceTurnError && err.spokenText.length > 0) {
        spokenForPairing = err.spokenText;
      }
    } finally {
      this.clearTurnState(session, controller);
      if (completed) session.pauseHeld = false;
      // A speculative turn that failed or finished early still waits for the hold:
      // only a confirmed one has a user row to pair. An abandoned one never happened.
      const abandoned = opts.speculation !== undefined && !(await opts.speculation.committed);
      if (abandoned) {
        session.pauseHeld = false;
      } else if (!completed) {
        // Barge-in, a background mute, and endSession abort the controller.
        // endSession sets ending. A mute that lands after the model finished,
        // before any audio, is the same hold: the caller did not hear it.
        // A turn that invoked a tool is never joined: rerunning its request in the
        // next turn could repeat a side effect (a send, a booking). The filler can
        // finish without a frame, so `audioPlayed` alone does not rule that out.
        const cancelledSilently =
          (controller.signal.aborted || session.callerMuted)
          && !session.ending && !audioPlayed && !toolInvoked;
        await this.safePersistIncomplete(opts.persistIncomplete, session, spokenForPairing, cancelledSilently);
        // Only a carry is held for unmute, and the greeting leaves none. A hold
        // left from a greeting muted before audio would split a later barge-in.
        if (!cancelledSilently || !opts.persistIncomplete) session.pauseHeld = false;
      }
    }
  }

  private async safePersistIncomplete(
    persistIncomplete:
      | ((spokenText: string | undefined, outcome: { cancelledSilently: boolean }) => Promise<void>)
      | undefined,
    session: ActiveSession,
    spokenText: string | undefined,
    cancelledSilently: boolean,
  ): Promise<void> {
    if (!persistIncomplete) return;
    try {
      await persistIncomplete(spokenText, { cancelledSilently });
    } catch (persistErr) {
      this.log.warn(
        { sessionId: session.sessionId, err: persistErr },
        'voice incomplete-turn persist threw',
      );
    }
  }

  /**
   * Opening turn for inbound console calls (#1596). Speaks an LLM greeting
   * (aware of recent open questions from the outbound-context bridge, #2921,
   * and the time block) before any user speech. Barge-in cancels it the same way as a normal assistant turn.
   *
   * On success, persists a synthetic leading user cue *and* the assistant
   * greeting so later turns stay provider-safe (Anthropic requires user-first).
   * The cue is never published as inbound.message; the console history endpoint
   * filters it from display via isVoiceGreetingCueContent.
   */
  private async runGreetingTurn(session: ActiveSession): Promise<void> {
    await this.runAssistantTurn(session, {
      turnKind: 'greeting',
      ttfaLogKey: 'voice.greeting_ttfa_ms',
      ttfaLogMessage: 'voice greeting time-to-first-audio',
      failureLogMessage: 'voice greeting turn failed',
      // Tools listed, never called: keep the open short and latency-tight
      // (recent open questions are already in the system prompt when present),
      // while the request keeps the later turns' cached prefix. This relies on the
      // provider honoring toolChoice 'none': with no invokeTool, a stray
      // tool_use would get the turn runner's "not wired" stub result.
      tools: 'listed',
      assembleMessages: ({ systemPrompt, priorHistory, contactRecent }) => [
        ...voiceSystemMessages(systemPrompt, contactRecent, buildVoiceGreetingInstruction({
          liveTurn: session.caller.liveTurn,
          displayName: session.caller.displayName,
        })),
        ...priorHistory,
        { role: 'user', content: VOICE_GREETING_USER_MESSAGE },
      ],
      persistSuccess: async (finalText) => {
        // Persist cue + greeting together so history stays user-first for every
        // subsequent provider call (Anthropic/Gemini reject a leading assistant).
        session.history.push(
          { role: 'user', content: VOICE_GREETING_USER_MESSAGE },
          { role: 'assistant', content: finalText },
        );
        this.trimSessionHistory(session);
        if (!this.config.workingMemory) return;
        try {
          await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
            role: 'user',
            content: VOICE_GREETING_USER_MESSAGE,
          }, {
            // The cue is Curia's own row, not something the caller said.
            // The column is what recall and the sender backfill read, so the
            // spoken replies still come back later (#1892).
            channelId: 'voice',
            synthetic: true,
            // Condensation must not sit on the spoken-turn path (#2266).
            summarize: 'background',
          });
          try {
            await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
              role: 'assistant',
              content: finalText,
            }, {
              channelId: 'voice',
              summarize: 'background',
            });
          } catch (assistantErr) {
            // Cue landed but the spoken reply did not — next loadTurnContext will
            // see a cue-only prefix and lose the fact Curia already greeted.
            this.log.warn(
              { sessionId: session.sessionId, err: assistantErr },
              'greeting cue persisted but assistant reply write failed — working memory now missing the spoken greeting',
            );
          }
        } catch (err) {
          this.log.warn(
            { sessionId: session.sessionId, err },
            'failed to persist voice greeting to working memory',
          );
        }
      },
    });
  }

  /**
   * Shared TTS publish path for user turns and the opening greeting. Counts soft
   * TTS failures toward the session teardown threshold (#1556).
   */
  private createSpeechHandler(
    session: ActiveSession,
    controller: AbortController,
    opts: { onFirstAudio?: () => void; onSentenceAudio?: (sentence: string, meta: { streamId: string }) => void },
  ): (sentence: string, meta: { streamId: string }) => Promise<void> {
    return async (sentence: string, meta: { streamId: string }): Promise<void> => {
      if (controller.signal.aborted || session.ending || session.callerMuted) return;
      // A prod signal for #2379, not a filter: the sentence is still spoken.
      // Terms only — the sentence itself is call content.
      const jargon = findInternalJargon(sentence);
      if (jargon.length > 0) {
        this.log.warn({ sessionId: session.sessionId, terms: jargon }, 'voice reply named an internal component');
      }
      const ttsStreamId = `${meta.streamId}:${session.ttsSeq++}`;
      session.activeTtsStreamIds.add(ttsStreamId);
      session.ttsActive = true;
      // Chunk timing (#2379): provider latency, and the playout clock running
      // dry, which the caller hears as silence. Dry before the chunk's first
      // frame is a gap between sentences (or a tool pause after the filler);
      // dry after it means audio arrived slower than real time: choppy speech.
      const requestedAt = Date.now();
      let firstFrameAt: number | null = null;
      // When the provider's first frame arrived, before any subscription wait:
      // tts_first_byte_ms is the provider's latency, not the caller's join.
      let providerFirstAt: number | null = null;
      let gapBeforeMs = 0;
      let chunkAudioMs = 0;
      let starvedMs = 0;
      let starvedCount = 0;
      try {
        for await (const frame of this.config.tts.synthesize({
          text: sentence,
          streamId: ttsStreamId,
          voiceId: this.config.voiceId,
          sampleRate: session.publishSampleRate,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted || session.ending || session.callerMuted) break;
          providerFirstAt ??= Date.now();
          // LiveKit drops audio published before the caller subscribes, which
          // clips the greeting. Later frames await an already-settled promise.
          // The wait is before first-audio accounting so ttfa is what is heard.
          // A barge-in releases it, so a cancelled greeting does not hold the next turn.
          await untilAborted(session.callerSubscribed, controller.signal);
          if (controller.signal.aborted || session.ending || session.callerMuted) break;
          opts.onFirstAudio?.();
          const arrivedAt = Date.now();
          // The turn's first frame starts from silence, so only later frames can find the clock dry.
          const dryMs = session.turnAudioMs > 0 ? Math.max(0, arrivedAt - session.playoutEndsAt) : 0;
          let frameStarvedMs = 0;
          if (firstFrameAt === null) {
            firstFrameAt = arrivedAt;
            gapBeforeMs = dryMs;
            opts.onSentenceAudio?.(sentence, meta);
          } else if (dryMs > 0) {
            starvedMs += dryMs;
            starvedCount += 1;
            frameStarvedMs = dryMs;
          }
          // Publish is outside the TTS failure streak — a LiveKit blip must not
          // be recorded as tts_error (#1556 review).
          try {
            await session.transport.publishAudio(frame);
          } catch (publishErr) {
            this.log.warn(
              { sessionId: session.sessionId, err: publishErr },
              'failed to publish TTS audio frame; not counted as a TTS synthesis failure',
            );
            break;
          }
          // Barge-in can land while this frame is inside publishAudio, after its
          // clear: drop the frame again so a flushed queue stays flushed.
          if (controller.signal.aborted) {
            session.transport.clearQueuedAudio?.();
            break;
          }
          const frameMs = (frame.pcm.length / frame.channels / frame.sampleRate) * 1000;
          session.playoutEndsAt = Math.max(session.playoutEndsAt, Date.now()) + frameMs;
          session.audibleUntil = session.playoutEndsAt + (session.transport.playoutLatencyMs ?? 0);
          session.turnAudioMs += frameMs;
          chunkAudioMs += frameMs;
          // Recorded per delivered frame, not per chunk: a synthesis error or a
          // hangup mid-sentence still leaves what was delivered in the window
          // before the final flush (#2831).
          this.warnIfStarved(session, session.starvation.record(frameMs, frameStarvedMs));
        }
        // Healthy synthesis (including barge-in abort mid-stream) clears the streak.
        if (!session.ending) session.consecutiveTtsFailures = 0;
        if (firstFrameAt !== null) {
          session.audioStats.chunks += 1;
          session.audioStats.audioMs += chunkAudioMs;
          session.audioStats.gapMs += gapBeforeMs;
          session.audioStats.starvedMs += starvedMs;
          session.audioStats.starvedCount += starvedCount;
          this.log.info(
            {
              sessionId: session.sessionId,
              'voice.tts_first_byte_ms': (providerFirstAt ?? firstFrameAt) - requestedAt,
              'voice.tts_total_ms': Date.now() - requestedAt,
              'voice.tts_audio_ms': Math.round(chunkAudioMs),
              'voice.tts_gap_before_ms': Math.round(gapBeforeMs),
              'voice.tts_starved_ms': Math.round(starvedMs),
              starvedCount,
              chars: sentence.length,
              aborted: controller.signal.aborted,
            },
            'voice TTS chunk delivered',
          );
        }
      } catch (err) {
        if (controller.signal.aborted || session.ending) return;
        session.consecutiveTtsFailures += 1;
        const hard = isHardTtsFailure(err);
        this.log.warn(
          {
            sessionId: session.sessionId,
            err,
            consecutiveFailures: session.consecutiveTtsFailures,
            hard,
          },
          'TTS synthesis failed',
        );
        // Soft: tolerate a blip. Hard (auth / bad voice id) or repeated soft → end
        // with tts_error so the console reflects it (mirrors stt_error).
        if (hard || session.consecutiveTtsFailures >= TTS_CONSECUTIVE_FAILURE_LIMIT) {
          this.log.error(
            {
              sessionId: session.sessionId,
              err,
              consecutiveFailures: session.consecutiveTtsFailures,
              hard,
            },
            'TTS synthesis failures exceeded threshold; ending session',
          );
          void this.endSession(session.sessionId, 'tts_error');
        }
      } finally {
        session.activeTtsStreamIds.delete(ttsStreamId);
        if (session.activeTtsStreamIds.size === 0) session.ttsActive = false;
      }
    };
  }

  /**
   * Read the principal's priorities for a new session (#2363). Principal
   * callers only: a non-principal caller never gets them. Settles within the
   * voice read deadline and never rejects — a failed or slow read logs a
   * warning and the call carries on without the priorities.
   */
  private async loadPriorities(sessionId: string, caller: VoiceCallerContext): Promise<string | null> {
    const read = this.config.readPriorities;
    if (!read || !caller.liveTurn) return null;
    const timeoutMs = this.config.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
    // Through a promise so a reader that throws synchronously still lands in the catch below.
    const pending = Promise.resolve().then(read);
    // A read that loses the deadline race settles later with no awaiter — absorb
    // its eventual rejection so it cannot become an unhandled rejection.
    pending.catch(err => {
      this.log.debug({ err, sessionId }, 'priorities read rejected (warned above if before the deadline)');
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        pending,
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        }),
      ]);
      if (outcome === 'timeout') {
        this.log.warn({ sessionId, timeoutMs }, 'priorities read exceeded the voice deadline; call proceeds without priorities');
        return null;
      }
      if (outcome === null) return null;
      // Same threshold as the coordinator's pinned context: injected in full, but
      // a document this large adds to every turn's prompt.
      if (outcome.length > DEFAULT_PINNED_CONTEXT_WARN_CHARS) {
        this.log.warn(
          { sessionId, chars: outcome.length, warnChars: DEFAULT_PINNED_CONTEXT_WARN_CHARS },
          'priorities document exceeds the size warning threshold — injected in full',
        );
      }
      return formatPrioritiesPromptBlock(outcome);
    } catch (err) {
      this.log.warn({ err, sessionId }, 'priorities read failed; call proceeds without priorities');
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * What Curia sent today, for a principal caller's turn (#2922). Settles within the
   * voice read deadline and never rejects: a failed or slow read logs and the turn
   * carries on without the block.
   */
  private async loadSentToday(session: ActiveSession): Promise<string | null> {
    const read = this.config.readSentToday;
    if (!read || !session.caller.liveTurn) return null;
    const timeoutMs = this.config.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
    // Through a promise so a reader that throws synchronously still lands in the catch below.
    const pending = Promise.resolve().then(() => read(new Date()));
    // A read that loses the deadline race settles later with no awaiter — absorb
    // its eventual rejection so it cannot become an unhandled rejection.
    pending.catch(err => {
      this.log.debug({ err, sessionId: session.sessionId }, 'sent-today read rejected (logged above if before the deadline)');
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        pending,
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        }),
      ]);
      if (outcome === 'timeout') {
        this.log.warn({ sessionId: session.sessionId, timeoutMs }, 'sent-today read exceeded the voice deadline; turn proceeds without it');
        return null;
      }
      return outcome;
    } catch (err) {
      this.log.error({ err, sessionId: session.sessionId }, 'sent-today read failed; turn proceeds without it');
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Resolve the dynamic prompt parts (guarding each — a compile failure, bad
   * timezone, or outbound-context read failure must degrade to a slimmer prompt,
   * never abort the spoken turn) and assemble the per-turn system prompt.
   * Mirrors AgentRuntime.processTask's guard-and-omit pattern for the same blocks.
   */
  private async buildTurnSystemPrompt(session: ActiveSession, turnKind: 'greeting' | 'user'): Promise<VoiceSystemPromptParts> {
    let identityBlock: string | null = null;
    if (this.toolBridge?.identityBlock) {
      try {
        identityBlock = this.toolBridge.identityBlock();
      } catch (err) {
        this.log.error({ err }, 'Failed to compile identity block for voice turn — identity omitted this turn');
      }
    }

    let specialistRoster: string | null = null;
    if (this.toolBridge?.specialistRoster) {
      try {
        specialistRoster = this.toolBridge.specialistRoster();
      } catch (err) {
        this.log.error({ err }, 'Failed to resolve specialist roster for voice turn — delegation guidance omitted this turn');
      }
    }

    // Started before the outbound-context read so the two run side by side.
    // Not on the greeting: the call does not open on it, and the greeting never waits on it.
    const sentToday = turnKind === 'user' ? this.loadSentToday(session) : Promise.resolve(null);

    // Same getActive() + formatInjectionBlock() path the dispatcher uses for
    // text channels (#1594). Global (not voice-session-scoped): voice mint
    // conversationId = voice:${sessionId} per call, and proactive sends were
    // registered under signal:/email:/scheduler:/bullpen ids (#1817). Empty
    // result → null → prompt unchanged. Failure and deadline expiry are
    // best-effort: log and continue without the bridge (parity with dispatcher
    // failure mode + loadTurnContext latency contract).
    //
    // Gate on liveTurn (#1598): "messages you've sent" is principal-audience
    // content — never inject it for a non-principal voice caller.
    let outboundContextBlock: string | null = null;
    if (this.config.outboundContextService && session.caller.liveTurn) {
      const timeoutMs = this.config.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
      const read = this.config.outboundContextService.getActive();
      // A read that loses the deadline race settles later with no awaiter —
      // absorb its eventual rejection so it cannot become an unhandled rejection.
      read.catch(err => {
        this.log.debug(
          { err },
          'late outbound-context getActive failure (turn already proceeded)',
        );
      });
      let timer: NodeJS.Timeout | undefined;
      try {
        const outcome = await Promise.race([
          read,
          new Promise<'timeout'>(resolve => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs);
          }),
        ]);
        if (outcome === 'timeout') {
          this.log.warn(
            { timeoutMs },
            'outbound-context getActive exceeded the voice deadline; proceeding without context injection',
          );
        } else if (turnKind === 'greeting') {
          // Only recent open questions, never the full block (#2921; see selectGreetingOpenQuestions).
          const open = selectGreetingOpenQuestions(outcome);
          outboundContextBlock = formatGreetingOpenQuestionsBlock(open);
          this.log.debug(
            { activeCount: outcome.length, openCount: open.length },
            'Greeting open questions selected from active outbound context',
          );
        } else {
          // Pass '' for originalContent — the utterance stays a separate user
          // message; only the [ACTIVE OUTBOUND CONTEXT] preamble goes into the
          // system prompt.
          const preamble = this.config.outboundContextService.formatInjectionBlock(
            outcome,
            '',
          );
          if (preamble !== null) {
            outboundContextBlock = preamble.trimEnd();
            this.log.debug(
              { entryCount: outcome.length },
              'Injected active outbound context into voice system prompt',
            );
          }
        }
      } catch (err) {
        this.log.error(
          { err },
          'Failed to read outbound context entries — proceeding without context injection',
        );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    let timeContextBlock: string | null = null;
    let agendaTimezone: string | undefined;
    const timezone = this.config.timezone?.trim();
    if (timezone) {
      try {
        timeContextBlock = formatTimeContextBlock(timezone, new Date());
        agendaTimezone = timezone;
      } catch (err) {
        this.log.error({ err, timezone }, 'formatTimeContextBlock failed — time context not injected into voice turn; check TIMEZONE config');
      }
    }

    return buildVoiceSystemPromptParts({
      identityBlock,
      specialistRoster,
      outboundContextBlock,
      timeContextBlock,
      // Not in the greeting (#2363): a call must not open on the priorities, and
      // the greeting then never waits on the read.
      prioritiesBlock: turnKind === 'greeting' ? null : await session.priorities,
      sentTodayBlock: await sentToday,
      agendaBlock: formatAgendaPromptBlock({
        loaded: session.loadedAgendas,
        index: session.agendaIndex,
        notes: session.notes,
      }, agendaTimezone),
      audience: {
        liveTurn: session.caller.liveTurn,
        displayName: session.caller.displayName,
      },
    });
  }

  /**
   * A successful meeting-agenda-load joins the session's prompt state and is
   * appended to voice_sessions metadata. A store failure is logged and does
   * not fail the turn — the startup sweep can still settle an in_call agenda.
   */
  private async noteMeetingAgendaLoad(
    session: ActiveSession,
    result: { content: string; is_error?: boolean },
  ): Promise<void> {
    if (result.is_error) return;
    const snapshot = parseAgendaLoadResult(result.content);
    if (!snapshot) return;
    // Asking again for an agenda the call already holds succeeds (#2428); its
    // load is already recorded, so don't append a second one.
    if (session.loadedAgendas.some((agenda) => agenda.agendaId === snapshot.agendaId)) return;
    session.loadedAgendas.push(snapshot);
    session.agendaIndex = session.agendaIndex.filter((entry) => entry.agendaId !== snapshot.agendaId);
    const load: SessionAgendaLoad = {
      agendaId: snapshot.agendaId,
      loadedAt: new Date().toISOString(),
      snapshot,
    };
    try {
      await this.config.sessionStore.appendAgendaLoad(session.sessionId, load);
    } catch (err) {
      this.log.warn(
        { err, sessionId: session.sessionId, agendaId: snapshot.agendaId },
        'failed to record agenda load; startup sweep can recover the in_call agenda',
      );
    }
  }

  /**
   * Keep a tool call's action line on the session (#2922). The post-call follow-up
   * reads them so it does not redo work the call already did. Awaited so the line is
   * stored before the turn goes on. A tool still running at hang-up can finish after
   * the pipeline read the session: its line is then missing, and the note says only
   * what was recorded.
   */
  private async recordCallAction(session: ActiveSession, line: string): Promise<void> {
    try {
      await this.config.sessionStore.appendCallAction(session.sessionId, line);
    } catch (err) {
      this.log.warn(
        { err, sessionId: session.sessionId },
        'failed to record a voice call action; the post-call follow-up may not see it',
      );
    }
  }

  /**
   * meeting-notes-start writes the session mark itself (#2347), so its audited
   * result is the truth. A successful result joins the session's prompt state;
   * an error or an unreadable result leaves notes off.
   */
  private noteMeetingNotesStart(
    session: ActiveSession,
    result: { content: string; is_error?: boolean },
  ): void {
    if (result.is_error) return;
    try {
      const parsed = JSON.parse(result.content) as { notes_on?: unknown; recap?: unknown };
      if (parsed.notes_on === true) session.notes = { recap: parsed.recap === true };
    } catch (err) {
      this.log.warn({ err, sessionId: session.sessionId }, 'meeting-notes-start result was not JSON; notes stay off in the prompt');
    }
  }

  /**
   * Load spoken-turn context from working_memory — the same rows console chat
   * history reads — so persistence and LLM context are single-sourced (#1551).
   * Also loads contact-scoped turns from other conversations (#1599) under the
   * same deadline. Falls back to the in-process session history when no store
   * is configured, the history read fails or exceeds its deadline, or the store
   * reads back empty while the in-process copy is not (a prior addTurn write
   * failed warn-only): a degraded slim turn beats failing — or stalling — the
   * call. A timed-out or failed contact read drops only that block. Callers
   * invoke this BEFORE persisting the current utterance, so the returned turns
   * are strictly prior history.
   *
   * Every return path is passed through {@link spokenHistoryForLlm} so leftover
   * unpaired `user` rows (crash before the pairing write, a previous process)
   * cannot become two consecutive `user` messages. Barge-in, hang-up, empty
   * reply, and provider errors pair the user turn in
   * `persistIncompleteAssistantTurn` — with the heard reply when TTS already
   * spoke, otherwise the failure marker (#1776).
   */
  private async loadTurnContext(
    session: ActiveSession,
  ): Promise<{ history: Message[]; contactRecent: string | null }> {
    const fallback = (): Message[] => spokenHistoryForLlm(stringTurns(session.history), session.announced);
    if (!this.config.workingMemory) return { history: fallback(), contactRecent: null };
    const timeoutMs = this.config.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
    const deadlineAt = Date.now() + timeoutMs;
    const memory = this.config.workingMemory;
    const historyRead = memory.getHistory(
      session.conversationId,
      VOICE_HISTORY_AGENT_ID,
      { maxTurns: VOICE_HISTORY_MAX_TURNS },
    );
    // A read that loses the deadline race settles later with no awaiter —
    // absorb its eventual rejection so it cannot become an unhandled rejection.
    historyRead.catch(err => {
      this.log.debug(
        { sessionId: session.sessionId, err },
        'late working-memory history read failure (turn already proceeded)',
      );
    });

    const contactId = persistableCallerContactId(session.caller.contactId);
    const recentWindow = contactRecentHistorySince(new Date(), this.config.timezone, 'voice');
    const contactRead: Promise<ContactRecentTurn[] | null> =
      contactId && typeof memory.getContactRecentHistory === 'function'
        ? memory.getContactRecentHistory({
          contactId,
          agentId: VOICE_HISTORY_AGENT_ID,
          excludeConversationId: session.conversationId,
          since: recentWindow.since,
          maxTurns: CONTACT_RECENT_HISTORY_MAX_TURNS,
        }).then(
          turns => turns,
          (err: unknown) => {
            this.log.warn(
              { sessionId: session.sessionId, err },
              'contact recent-history read failed; proceeding without it',
            );
            return null;
          },
        )
        : Promise.resolve(null);

    const [historyOutcome, contactOutcome] = await Promise.all([
      raceDeadline(historyRead, deadlineAt),
      raceDeadline(contactRead, deadlineAt),
    ]);

    let history: Message[];
    if (historyOutcome.status === 'timeout') {
      this.log.warn(
        { sessionId: session.sessionId, timeoutMs },
        'working-memory history read exceeded the voice deadline; falling back to in-process history',
      );
      history = fallback();
    } else if (historyOutcome.status === 'error') {
      this.log.warn(
        { sessionId: session.sessionId, err: historyOutcome.err },
        'failed to load voice history from working memory; falling back to in-process history',
      );
      history = fallback();
    } else {
      // A prior addTurn may have failed (warn-only), leaving the store behind
      // the in-process copy (including a store that sanitizes to empty because
      // it still ends on an unpaired user). Prefer the longer in-process copy
      // only when it continues the store as a prefix — otherwise the store
      // wins so an earlier process's turns are not dropped (#1776).
      const sanitized = spokenHistoryForLlm(historyOutcome.value, session.announced);
      if (session.history.length > 0) {
        const fb = fallback();
        history = fb.length > sanitized.length && isHistoryPrefix(sanitized, fb) ? fb : sanitized;
      } else {
        history = sanitized;
      }
    }

    let contactRecent: string | null = null;
    if (contactOutcome.status === 'timeout') {
      this.log.warn(
        { sessionId: session.sessionId, timeoutMs },
        'contact recent-history read exceeded the voice deadline; proceeding without it',
      );
    } else if (contactOutcome.status === 'ok' && contactOutcome.value) {
      try {
        contactRecent = formatContactRecentHistoryBlock(contactOutcome.value, {
          timezone: this.config.timezone,
          windowLabel: recentWindow.windowLabel,
        });
      } catch (err) {
        this.log.warn(
          { sessionId: session.sessionId, err },
          'contact recent-history block failed to render; proceeding without it',
        );
      }
    }

    return { history, contactRecent };
  }

  /**
   * Pair an unpaired user turn when the assistant reply does not complete, so
   * the next spoken turn keeps the interrupted utterance as a referent
   * (#1776 / #1767). Uses the text handed to TTS when the caller heard
   * something; otherwise the LLM-failure marker (empty reply / thrown call).
   */
  private async persistIncompleteAssistantTurn(
    session: ActiveSession,
    contents: {
      inProcessContent: string;
      storedContent: string;
      spokenText?: string;
      /** False when this turn's user `addTurn` failed — do not pair an older same-text row. */
      persistToStore: boolean;
    },
  ): Promise<void> {
    const assistantContent =
      contents.spokenText && contents.spokenText.length > 0
        ? contents.spokenText
        : LLM_FAILURE_TURN_CONTENT;
    const lastInProcess = session.history[session.history.length - 1];
    if (
      lastInProcess?.role === 'user'
      && typeof lastInProcess.content === 'string'
      && lastInProcess.content === contents.inProcessContent
    ) {
      session.history.push({ role: 'assistant', content: assistantContent });
      this.trimSessionHistory(session);
    }

    if (!contents.persistToStore || !this.config.workingMemory) return;
    try {
      // Pairing check against stored content, not the sanitized rewrite (#1775).
      const history = await this.config.workingMemory.getHistory(
        session.conversationId,
        VOICE_HISTORY_AGENT_ID,
        { raw: true, maxTurns: 1 },
      );
      const last = history[history.length - 1];
      if (last?.role !== 'user') return;
      if (last.content !== contents.storedContent) {
        this.log.warn(
          { sessionId: session.sessionId },
          'voice incomplete-turn marker skipped — last user turn is not this utterance',
        );
        return;
      }
      await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
        role: 'assistant',
        content: assistantContent,
      }, {
        channelId: 'voice',
        summarize: 'background',
      });
    } catch (err) {
      this.log.warn(
        { sessionId: session.sessionId, err },
        'failed to persist voice incomplete-turn marker — next turn may drop the unpaired user utterance',
      );
    }
  }

  /** Register sign-in codes in a principal's finalized speech (config.trackSpokenCodes). Never throws. */
  private async trackSpokenCodes(session: ActiveSession, utterance: string): Promise<void> {
    const track = this.config.trackSpokenCodes;
    if (!track || !session.caller.liveTurn) return;
    try {
      await track(utterance, session.conversationId);
    } catch (err) {
      this.log.warn(
        { sessionId: session.sessionId, err },
        'voice sign-in code tracking failed — a code spoken on this call may not be scrubbed from its documents',
      );
    }
  }

  /** Tell the host a principal spoke (config.onPrincipalTurn). Never awaited, never throws. */
  private notifyPrincipalTurn(session: ActiveSession): void {
    const notify = this.config.onPrincipalTurn;
    if (!notify || !session.caller.liveTurn) return;
    // Through a promise so a callback that throws synchronously is caught like a rejection.
    Promise.resolve().then(() => notify(new Date())).catch((err: unknown) => {
      this.log.warn({ err, sessionId: session.sessionId }, 'voice principal-turn callback failed — the call continues');
    });
  }

  /** `fragments` counts the end-of-speech pieces in `utterance`, for turn stats. */
  private async runUserTurn(
    session: ActiveSession,
    utterance: string,
    fragments: number,
    timing: UtteranceTiming | null,
    speculation?: SpeculativeTurn,
  ): Promise<void> {
    // Register the turn before the preamble's awaits (bus publish, history read,
    // user-row write). Speech during them then barges in and joins this
    // utterance, instead of queuing as a second turn that answers it (#2240).
    const controller = speculation?.controller ?? new AbortController();
    session.currentController = controller;
    session.llmActive = true;
    const turnGap: TurnGap = speculation?.turnGap ?? { timing, startedAt: Date.now() };
    let carried = false;
    // A speculative turn's words are still in the hold, which teardown already keeps.
    if (!speculation) session.inFlightUtterance = utterance;
    try {
      await this.runUserTurnBody(session, utterance, fragments, controller, turnGap, () => {
        carried = true;
      }, speculation);
    } finally {
      if (!speculation) session.inFlightUtterance = '';
      this.clearTurnState(session, controller);
      // An abandoned speculative turn reached no outcome: its words are still
      // held, and the turn that answers them counts them.
      const abandoned = speculation !== undefined && speculation.gate.state !== 'confirmed';
      if (!carried && !abandoned) this.recordTurnOutcome(session, speculation?.fragments ?? fragments);
    }
  }

  /** Run a turn started inside the hold (#2831), unless it was dropped while queued. */
  private async runSpeculativeTurn(session: ActiveSession, speculation: SpeculativeTurn): Promise<void> {
    if (speculation.gate.state === 'abandoned') return;
    await this.runUserTurn(session, speculation.utterance, 0, null, speculation);
  }

  private async runUserTurnBody(
    session: ActiveSession,
    utterance: string,
    fragments: number,
    controller: AbortController,
    turnGap: TurnGap,
    onCarried: () => void,
    speculation?: SpeculativeTurn,
  ): Promise<void> {
    if (session.ending) return;

    // What the caller said, as stored and published. A speculative turn takes the
    // confirmed wording (the local second pass may have recased it, #2831).
    let heard = utterance;
    let storedUserContent = sanitizeOutput(utterance);
    let turnEventId: string | undefined;
    let userTurnPersisted = false;

    const publishInbound = async (): Promise<void> => {
      this.notifyPrincipalTurn(session);
      // Publish the final user transcript for bus audit. The dispatcher skips
      // agent.task creation for channelId 'voice' (VoiceRuntime owns the turn).
      // Its id parents the turn's tool audit events (#1968).
      const inbound = createInboundMessage({
        conversationId: session.conversationId,
        channelId: 'voice',
        senderId: session.caller.senderId,
        content: sanitizeOutput(heard),
      });
      // publish() rejects only before or in the audit write-ahead, so a failed publish
      // means no audit row for this id. Tool audit then parents on the session instead
      // of pointing at a missing row. The tools still run: each call's own tool.invoke is
      // written ahead, and a call whose invoke cannot be written does not run.
      turnEventId = inbound.id;
      try {
        await this.config.bus.publish('channel', inbound);
      } catch (err) {
        turnEventId = undefined;
        this.log.warn(
          { sessionId: session.sessionId, err },
          'failed to publish voice inbound.message — this turn\'s tool audit parents on the session',
        );
      }
    };

    // `before` runs inside the registered write, so teardown sees the turn's write from the
    // moment the hold confirms it, not only once the inbound publish has finished.
    const persistUserTurn = (before?: () => Promise<void>): Promise<void> => {
      const write = (async (): Promise<void> => {
        if (before) await before();
        await writeUserTurn();
      })();
      session.pendingUserWrites.add(write);
      return write.finally(() => session.pendingUserWrites.delete(write));
    };
    const writeUserTurn = async (): Promise<void> => {
      storedUserContent = sanitizeOutput(heard);
      await this.trackSpokenCodes(session, heard);
      // Persist user turn to working_memory so console history can show it.
      if (this.config.workingMemory) {
        try {
          await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
            role: 'user',
            content: storedUserContent,
          }, {
            senderContactId: persistableCallerContactId(session.caller.contactId) ?? null,
            channelId: 'voice',
            summarize: 'background',
          });
          userTurnPersisted = true;
        } catch (err) {
          this.log.warn({ sessionId: session.sessionId, err }, 'failed to persist voice user turn to working memory');
        }
      }
      // Keep the user request in the in-process copy even if the assistant reply
      // is aborted. Continuity for the next provider call comes from pairing it
      // in persistIncomplete (heard text, or a marker if nothing was spoken) —
      // historyForLlm would otherwise drop this trailing user turn (#1776).
      session.history.push({ role: 'user', content: heard });
      this.trimSessionHistory(session);
    };

    if (!speculation) await publishInbound();

    // Single authoritative history (#1551): reload prior turns from working_memory
    // BEFORE persisting this utterance, so the current user message is appended
    // to the LLM context exactly once (turns are serialized per session, so the
    // read cannot race the write below).
    const turnContext = await this.loadTurnContext(session);

    // A speculative turn writes nothing until the hold confirms it; the model
    // call runs meanwhile. Never rejects: both writes log their own failures.
    let committed: Promise<boolean> | undefined;
    if (speculation) {
      committed = speculation.gate.settled.then(async confirmed => {
        if (!confirmed) return false;
        heard = speculation.confirmedUtterance ?? utterance;
        await persistUserTurn(publishInbound);
        return true;
      });
    } else {
      if (session.ending) return;
      // Written here from now on, not by teardown (same tick as the check: no await between).
      session.inFlightUtterance = '';
      await persistUserTurn();
    }

    const turnFragments = (): number => speculation?.fragments ?? fragments;
    const userMessage: Message = { role: 'user', content: utterance };

    await this.runAssistantTurn(session, {
      turnKind: 'user',
      ttfaLogKey: 'voice.ttfa_ms',
      ttfaLogMessage: 'voice time-to-first-audio',
      failureLogMessage: 'voice turn failed',
      priorHistory: turnContext.history,
      contactRecent: turnContext.contactRecent,
      tools: 'callable',
      turnEventId: () => turnEventId,
      ...(speculation && committed ? { speculation: { committed } } : {}),
      turnGap,
      controller,
      persistIncomplete: async (spokenText, { cancelledSilently }) => {
        if (cancelledSilently) {
          // The caller spoke over a turn that had not said anything yet: they
          // had not finished. Carry the utterance into the next turn instead of
          // pairing it with a failure marker (#2240). The stored user row stays
          // unpaired; historyForLlm collapses it under the joined row. Turns are
          // serialized and the drain took any earlier carry, so this one is
          // the whole utterance.
          session.carryOver = {
            utterance: heard,
            storedContent: storedUserContent,
            persisted: userTurnPersisted,
            fragments: turnFragments(),
          };
          // A barge-in leaves the carry for the next utterance. A background
          // mute speaks it on unmute. If unmute already happened, speak now.
          if (session.pauseHeld && !session.callerMuted) {
            session.pauseHeld = false;
            this.resumeHeldTurn(session);
          }
          onCarried();
          this.log.debug(
            { sessionId: session.sessionId, fragments: turnFragments() },
            'voice turn cancelled before any audio; joining it to the next utterance',
          );
          return;
        }
        await this.persistIncompleteAssistantTurn(session, {
          inProcessContent: heard,
          storedContent: storedUserContent,
          spokenText,
          persistToStore: userTurnPersisted,
        });
      },
      assembleMessages: ({ systemPrompt, priorHistory: prior, contactRecent }) => [
        ...voiceSystemMessages(systemPrompt, contactRecent),
        ...prior,
        userMessage,
      ],
      persistSuccess: async (finalText) => {
        // Append only the completed assistant reply (user was already pushed).
        session.history.push({ role: 'assistant', content: finalText });
        this.trimSessionHistory(session);
        // The reply is spoken: label the principal's words (#2765). Voice has no skill
        // activation, so this is the baseline for whether voice needs the skill. Not
        // awaited; check() never throws. Without an audited inbound there is no id to join on.
        if (this.intentCheck && session.caller.liveTurn && turnEventId !== undefined) {
          void this.intentCheck.check({
            taskEventId: turnEventId,
            conversationId: session.conversationId,
            channelId: 'voice',
            text: heard,
          });
        }
        // Persist assistant transcript so console history can show what was spoken.
        // Spoken egress stays on TTS — we do not publish outbound.message (web chat
        // also skips OutboundGateway for principal console replies).
        if (!this.config.workingMemory) return;
        try {
          await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
            role: 'assistant',
            content: finalText,
          }, {
            channelId: 'voice',
            summarize: 'background',
          });
        } catch (err) {
          this.log.warn(
            { sessionId: session.sessionId, err },
            'failed to persist voice assistant turn to working memory',
          );
        }
      },
    });
  }

  /**
   * A muted caller mic means the installed app is in the background. Stop
   * speaking immediately and hold any turn that has not been heard. End the
   * call if it stays muted for the grace period. Unmute cancels that timer
   * and speaks the held turn. A disconnect still ends the call at once.
   * The transport does not report a Mute-button press as a mute, but it does
   * report unmutes for it (the `curia.mute=user` attribute, the track unmuting).
   * An unmute with no pause in effect is ignored.
   */
  private handleCallerMuted(session: ActiveSession, muted: boolean): void {
    if (session.ending) return;
    if (muted) {
      // Logged so a device check can see that the phone's background mute reached the server.
      if (!session.callerMuted) this.log.info({ sessionId: session.sessionId }, 'voice caller paused (mic muted)');
      session.callerMuted = true;
      // Only a turn that is actually running is held. An idle mute must not
      // leave this set, or the next barge-in before any audio speaks that
      // half on its own (#2240).
      // An early start inside the hold is dropped, not held: its words still are.
      this.abandonSpeculation(session, 'muted');
      if (session.currentController && !session.currentController.signal.aborted) {
        session.pauseHeld = true;
      }
      this.stopSpeaking(session);
      // Audio already queued in the transport would still play after the mute.
      if (session.transport.clearQueuedAudio) {
        try {
          session.transport.clearQueuedAudio();
          this.markPlayoutFlushed(session);
        } catch (err) {
          this.log.warn({ sessionId: session.sessionId, err }, 'failed to clear queued audio on caller mute');
        }
      }
      if (session.pauseTimer) return;
      const graceMs = this.config.pauseGraceMs ?? 120_000;
      session.pauseTimer = setTimeout(() => {
        session.pauseTimer = null;
        if (session.ending || !session.callerMuted) return;
        this.log.info({ sessionId: session.sessionId }, 'voice pause grace elapsed; ending session');
        void this.endSession(session.sessionId, 'pause_grace');
      }, graceMs);
      return;
    }
    // No pause to end. Resuming here would drain a barge-in's carry before the
    // caller finishes the sentence, splitting it in two (#2240).
    if (!session.callerMuted) return;
    this.log.info({ sessionId: session.sessionId }, 'voice caller resumed (mic unmuted)');
    session.callerMuted = false;
    if (session.pauseTimer) {
      clearTimeout(session.pauseTimer);
      session.pauseTimer = null;
    }
    // The turn has already unwound, or there was none. Drop a stale hold so
    // a later barge-in is joined instead of replayed.
    if (!session.currentController) session.pauseHeld = false;
    this.resumeHeldTurn(session);
  }

  /** Speak a turn that was queued or carried while the mic was muted. */
  private resumeHeldTurn(session: ActiveSession): void {
    if (session.ending || session.callerMuted) return;
    const held = (session.carryOver?.utterance ?? '').trim().length > 0
      || session.queuedUtterance.trim().length > 0;
    if (!held) return;
    this.scheduleDrain(session);
  }

  async endSession(sessionId: string, reason: string): Promise<VoiceSessionRecord | null> {
    return this.endSessionWith(sessionId, reason, false);
  }

  /**
   * End a session once, however many paths ask. Hangups race (#2379): the Signal
   * bridge fires the transport's onClose (`principal_disconnected`) and then calls
   * endSession with `remote_hangup` while the first teardown waits on pacat. The
   * first caller tears down and persists; later callers wait for it and get the
   * same record. An explicit caller's reason replaces a transport close's, so the
   * row keeps the reason the hangup's owner gave, and the ended event keeps the
   * session's turnStats.
   */
  private async endSessionWith(
    sessionId: string,
    reason: string,
    fromTransport: boolean,
  ): Promise<VoiceSessionRecord | null> {
    const ending = this.endingSessions.get(sessionId);
    if (ending) {
      if (ending.fromTransport && !fromTransport) {
        ending.reason = reason;
        ending.fromTransport = false;
      }
      return ending.done;
    }

    const live = this.sessions.get(sessionId);
    if (!live) {
      // Already ended (or never started here): the store dedupes, so no second event.
      return this.persistSessionEnd(sessionId, reason, undefined);
    }

    live.ending = true;
    this.sessions.delete(sessionId);
    // Work the principal handed off on this call stops being a live turn now (#2495).
    revokeLiveTurnGrantsForVoiceSession(sessionId);
    let resolveDone!: (record: VoiceSessionRecord | null) => void;
    const entry: EndingSession = {
      session: live,
      reason,
      fromTransport,
      done: new Promise(resolve => {
        resolveDone = resolve;
      }),
    };
    // Registered before teardown's first step, so a re-entrant call during it
    // (an STT or TTS error fired by cancel) joins this end instead of racing it.
    this.endingSessions.set(sessionId, entry);
    let record: VoiceSessionRecord | null = null;
    try {
      try {
        await this.teardownSession(live);
      } catch (err) {
        // Persist the end anyway: a row left active would never close.
        this.log.error({ sessionId, err }, 'voice session teardown failed; persisting the end anyway');
      }
      record = await this.persistSessionEnd(sessionId, entry.reason, live);
      return record;
    } finally {
      this.endingSessions.delete(sessionId);
      resolveDone(record);
    }
  }

  /** Stop the session's media and pair any carried-over utterance. Never throws. */
  private async teardownSession(session: ActiveSession): Promise<void> {
    const sessionId = session.sessionId;
    this.logAudioSummary(session);
    if (session.holdTimer) {
      clearTimeout(session.holdTimer);
      session.holdTimer = null;
    }
    if (session.pauseTimer) {
      clearTimeout(session.pauseTimer);
      session.pauseTimer = null;
    }
    if (session.speechOnset) {
      clearTimeout(session.speechOnset.timer);
      session.speechOnset = null;
    }
    if (session.bargeInConfirmTimer) {
      clearTimeout(session.bargeInConfirmTimer);
      session.bargeInConfirmTimer = null;
    }
    // Taken in the same tick as `ending` is set, so a drain that runs later
    // finds nothing to join; paired below rather than left unpaired.
    const carry = session.carryOver;
    session.carryOver = null;
    // A muted caller never starts the queued turn, so the grace-period
    // hang-up would otherwise drop what they said. Keep it as a user row
    // with no reply.
    // Words the STT finalized but the turn hold has not queued yet belong with it: a
    // hang-up inside the hold must not lose an after-call instruction (#2922).
    // A turn that took its words off the queue and has not stored them yet (it is still
    // reading history) sees `ending` and returns without writing: teardown writes them.
    const inFlight = session.inFlightUtterance.trim();
    session.inFlightUtterance = '';
    const queued = joinUtterances(
      inFlight,
      joinUtterances(session.queuedUtterance.trim(), session.pendingFinalText.trim()),
    );
    session.queuedUtterance = '';
    session.pendingFinalText = '';
    session.lastFinalFragment = '';
    session.pendingFragments = 0;
    session.queuedFragments = 0;
    // A turn started inside the hold never happened. Its controller may not be
    // the current one yet (it can be chained behind another turn).
    if (session.speculation) {
      this.abandonSpeculation(session, 'ended');
    }

    if (session.currentController && !session.currentController.signal.aborted) {
      session.currentController.abort();
    }
    for (const streamId of session.activeTtsStreamIds) {
      this.config.tts.cancel(streamId);
    }
    try {
      session.stt.cancel();
    } catch (err) {
      this.log.debug({ sessionId, err }, 'error cancelling STT session');
    }
    try {
      await session.transport.disconnect();
    } catch (err) {
      this.log.warn({ sessionId, err }, 'error disconnecting transport');
    }

    // Cleanup LiveKit room after hangup. Room delete does not revoke JWTs —
    // a leaked token remains valid until TTL and may auto-create the room.
    // Skipped for externally-supplied transports (#1672): there is no
    // LiveKit room this runtime created, so nothing to delete.
    if (this.config.deleteRoom && !session.externalTransport) {
      try {
        await this.config.deleteRoom(session.roomName);
      } catch (err) {
        this.log.warn({ sessionId, roomName: session.roomName, err }, 'failed to delete LiveKit room after session end');
      }
    }

    // A silently cancelled utterance the caller never continued: pair its
    // stored row so the next call's history keeps the request (#2240).
    // A turn's own write that is still running (code registration, the insert) must land
    // first: it holds older words than the queued text, and rows are ordered by when they
    // were stored. It is also awaited before the end is published. writeUserTurn logs its
    // own failures, so this never rejects.
    await Promise.allSettled([...session.pendingUserWrites]);
    if (carry) {
      await this.pairCarriedUtterance(session, carry);
    }
    if (queued.length > 0) {
      await this.persistQueuedUtterance(session, queued);
    }
  }

  /** Sustained TTS starvation (#2831): a closed window past the threshold. */
  private warnIfStarved(session: ActiveSession, starved: StarvedWindow | null): void {
    if (!starved) return;
    this.log.warn(
      {
        sessionId: session.sessionId,
        'voice.tts_audio_ms': Math.round(starved.audioMs),
        'voice.tts_starved_ms': Math.round(starved.starvedMs),
      },
      'voice speech delivery is falling behind playback; the caller hears gaps',
    );
  }

  /**
   * One line per call for diagnosing choppy audio (#2379): TTS delivery totals,
   * and event-loop delay over the call (Curia shares its host with LiveKit and
   * the Signal bridge; a stalled loop delays every audio frame).
   */
  private logAudioSummary(session: ActiveSession): void {
    this.warnIfStarved(session, session.starvation.flush());
    const loop = session.loopDelay;
    loop.disable();
    const nsToMs = (ns: number): number => Math.round(ns / 1e4) / 100;
    const stats = session.audioStats;
    this.log.info(
      {
        sessionId: session.sessionId,
        'voice.tts_chunks': stats.chunks,
        'voice.tts_audio_ms': Math.round(stats.audioMs),
        'voice.tts_gap_ms': Math.round(stats.gapMs),
        'voice.tts_starved_ms': Math.round(stats.starvedMs),
        'voice.tts_starved_count': stats.starvedCount,
        // NaN until the histogram has a sample (a call shorter than one tick).
        'voice.loop_delay_p50_ms': loop.count > 0 ? nsToMs(loop.percentile(50)) : null,
        'voice.loop_delay_p99_ms': loop.count > 0 ? nsToMs(loop.percentile(99)) : null,
        'voice.loop_delay_max_ms': loop.count > 0 ? nsToMs(loop.max) : null,
      },
      'voice session audio summary',
    );
  }

  private async persistSessionEnd(
    sessionId: string,
    reason: string,
    session: ActiveSession | undefined,
  ): Promise<VoiceSessionRecord | null> {
    // store.endSession returns null when the row is already 'ended', so the ended
    // event is published at most once even if the adapter and runtime both call in.
    // Wrapped like every other side-effect here: endSession is fire-and-forgotten
    // (`void this.endSession(...)`) from stt.onError / transport.onClose, so a DB
    // hiccup would otherwise become an unhandled rejection and crash the process.
    let ended: VoiceSessionRecord | null = null;
    try {
      ended = await this.config.sessionStore.endSession(sessionId, reason);
    } catch (err) {
      this.log.error({ sessionId, err }, 'failed to persist voice session end');
    }
    if (ended) {
      try {
        await this.config.bus.publish(
          'channel',
          createVoiceSessionEnded({
            sessionId: ended.id,
            conversationId: ended.conversationId,
            reason: ended.endReason ?? reason,
            durationMs: ended.endedAt ? ended.endedAt.getTime() - ended.startedAt.getTime() : undefined,
            ...(session ? { turnStats: { ...session.turnStats } } : {}),
          }),
        );
      } catch (err) {
        this.log.warn({ sessionId, err }, 'failed to publish voice.session.ended');
      }
    }
    return ended;
  }

  /** End every active session (used on adapter/runtime stop). */
  async endAllSessions(reason: string): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map(id => this.endSession(id, reason)));
  }

  /**
   * Say a fixed line on the call (#2922): the duration cap's warning. It waits
   * for a reply in progress to finish rather than cutting across it, and the
   * caller can barge in on it like any reply. No model call. The line joins the
   * call's history, so the transcript and the next turn show it was said.
   */
  async announce(sessionId: string, text: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.ending) return;
    const run = session.turnTail
      .catch(err => {
        this.log.warn({ sessionId, err }, 'previous voice turn rejected; continuing chain');
      })
      .then(() => this.runAnnouncement(session, text));
    session.turnTail = run;
    await run;
  }

  private async runAnnouncement(session: ActiveSession, text: string): Promise<void> {
    if (session.ending) return;
    const controller = new AbortController();
    session.currentController = controller;
    let heard = false;
    try {
      const speak = this.createSpeechHandler(session, controller, { onFirstAudio: () => { heard = true; } });
      await speak(text, { streamId: `${session.sessionId}-announce` });
    } finally {
      this.clearTurnState(session, controller);
    }
    this.log.info({ sessionId: session.sessionId, heard }, 'voice announcement spoken');
    if (!heard) return;
    session.announced.add(text);
    session.history.push({ role: 'assistant', content: text });
    this.trimSessionHistory(session);
    if (!this.config.workingMemory) return;
    try {
      await this.config.workingMemory.addTurn(session.conversationId, VOICE_HISTORY_AGENT_ID, {
        role: 'assistant',
        content: text,
      }, { channelId: 'voice', summarize: 'background' });
    } catch (err) {
      this.log.warn({ sessionId: session.sessionId, err }, 'failed to persist a voice announcement to working memory');
    }
  }

  /**
   * Test-only: await the current turn chain for a session to settle.
   * Loops until the tail stops being replaced by a newly-enqueued turn.
   */
  async awaitIdle(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    let tail: Promise<void>;
    do {
      tail = session.turnTail;
      await tail.catch(() => {});
    } while (tail !== session.turnTail);
  }
}
