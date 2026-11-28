// voice-tools.ts — the tool list a spoken turn is given (#1968).
//
// Voice used to inherit the coordinator's whole pin set plus the discovery tools:
// 73 local tool definitions (~20k tokens) on every spoken round, almost all of
// them unusable inside the 8-round streaming cap. This list is voice's own.
//
// Derived from production voice sessions (19 calls, 2026-07-26 → 2026-10-15). Those
// calls asked for: the calendar (5 delegations), the principal's inbox, research,
// social-media drafts, an async off-ramp, and reading and updating the to-do list.
// One call asked to remember a fact. Everything a specialist owns is reached
// through `delegate`, so the specialists' own tools stay off this list.
//
// Deliberately absent:
//   - `tool-registry` / `skill-activate`: the voice turn's tool list is fixed for the
//     turn, so a tool activated mid-call never becomes callable. Discovery only
//     costs rounds. Work that needs it goes through `async-offramp`.
//   - sends, email, scheduler, documents, autonomy approvals: never asked for on a
//     call. Hand them to the async coordinator with `async-offramp`, or delegate.
//
// Add a tool here only with evidence that a live call needs it and can finish with
// it inside the round cap. ADR-037 calls voice a curated subset of the coordinator;
// tests/unit/channels/voice/voice-tools.test.ts holds this list to that.
import type { ToolDefinition } from '../../agents/llm/provider.js';

export const VOICE_TOOL_NAMES: readonly string[] = [
  // Specialist domains: calendar, contacts, inbox, research, social-media drafts.
  'delegate',
  // Calendar briefs must carry a date date-resolve produced this turn (#1612).
  'date-resolve',
  // Heavyweight asks leave the call (#1614). Voice-only: not a coordinator pin.
  'async-offramp',
  // Parked agendas for this call (#2322). Voice-only: locks one agenda and
  // the runtime renders it into the next turn's prompt.
  'meeting-agenda-load',
  // "Keep notes and send me a recap" with no agenda (#2347; asked on the
  // 2026-10-29 call). Voice-only: marks the session for the minutes pipeline.
  'meeting-notes-start',
  // The to-do list the principal reads and edits by voice.
  'task-list',
  'task-create',
  'task-update',
  'task-complete',
  // "Remember that…" / "what do you know about…".
  'memory-query',
  'memory-store',
];

/**
 * Spoken-phrasing notes appended to a shared tool's description on voice only
 * (#2379). The caller hears whatever the model says before a tool call, and
 * the model named the specialist it was about to brief. The coordinator's own
 * "How you speak" rule covers text turns, so the shared manifest stays as is.
 * Voice-only tools (async-offramp) carry their phrasing in their own manifest.
 */
export const VOICE_TOOL_SPOKEN_NOTES: Readonly<Record<string, string>> = {
  delegate:
    'On this call, the caller hears one person doing the work. Say what you are doing ' +
    'in their terms: "Let me check your calendar, one moment." ' +
    '"Let me find a time that works." Talk about the work itself, never about how it gets done.',
};

/**
 * Sentences of a shared tool description that voice must not see. Voice has a fixed tool
 * list and no `skill-activate`, so delegate's pointer to the scheduling skill (#2765) would
 * name a call it cannot make. A test checks each one is still in the manifest.
 */
export const VOICE_TOOL_OMITTED_SENTENCES: Readonly<Record<string, string>> = {
  delegate: ' When the principal wants a meeting moved, cut, cancelled or set up, or is running late, activate `scheduling` before delegating.',
};

/** Voice's copy of the tool definitions: omitted sentences cut, VOICE_TOOL_SPOKEN_NOTES appended. */
export function withVoiceSpokenNotes(defs: readonly ToolDefinition[]): ToolDefinition[] {
  return defs.map(def => {
    const omit = VOICE_TOOL_OMITTED_SENTENCES[def.name];
    const description = omit ? def.description.replace(omit, '') : def.description;
    const note = VOICE_TOOL_SPOKEN_NOTES[def.name];
    return note ? { ...def, description: `${description} ${note}` } : { ...def, description };
  });
}
