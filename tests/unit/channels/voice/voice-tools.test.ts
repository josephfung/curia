// Voice's own tool list (#1968). Spoken turns used to carry the coordinator's 73
// tool definitions; these tests keep the list a small, real, curated subset.

import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { VOICE_TOOL_NAMES, VOICE_TOOL_OMITTED_SENTENCES, withVoiceSpokenNotes } from '../../../../src/channels/voice/voice-tools.js';
import { findInternalJargon } from '../../../../src/channels/voice/spoken-jargon.js';
import { buildVoiceSystemPrompt, VOICE_GREETING_INSTRUCTION } from '../../../../src/channels/voice/voice-runtime.js';
import { measureAgentContext } from '../../../../src/agents/prompt-budget.js';
import { loadAgentConfig } from '../../../../src/agents/loader.js';
import { discoverToolManifests } from '../../../../src/skills/loader.js';
import {
  discoverSkillManifests,
  loadSkillsFromDiscovery,
  registerSyntheticSingletonSkills,
} from '../../../../src/skills/skill-loader.js';
import { resolvePinnedSkills } from '../../../../src/skills/pin-resolution.js';
import { SkillRegistry } from '../../../../src/skills/skill-registry.js';
import { ToolRegistry } from '../../../../src/skills/registry.js';
import { createLogger } from '../../../../src/logger.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const SKILLS_DIR = resolve(REPO_ROOT, 'skills');
const SOURCES = {
  agentsDir: resolve(REPO_ROOT, 'agents'),
  skillsDir: SKILLS_DIR,
  configDir: resolve(REPO_ROOT, 'config'),
};

/**
 * Measured 12,686 bytes over 9 tools when the list was set (#1968), against the
 * coordinator's 81,624 over 73. Small headroom for description edits; a new tool needs
 * the evidence voice-tools.ts asks for, and a raise here.
 */
// #2322 added meeting-agenda-load (voice-only, same standing as async-offramp).
// #2347 added meeting-notes-start (452 bytes; 13,795 total).
// #2428 gave async-offramp a now mode and its result fields (15,084 total).
const VOICE_TOOL_DEFINITION_BYTES_BUDGET = 15_500;

function catalog(): ToolRegistry {
  const registry = new ToolRegistry('America/Toronto');
  const noop = { execute: async () => ({ success: true as const, data: {} }) };
  for (const disc of discoverToolManifests(SKILLS_DIR, createLogger('silent'))) {
    if (disc.manifest) registry.register(disc.manifest, noop);
  }
  return registry;
}

describe('VOICE_TOOL_NAMES', () => {
  const registry = catalog();

  it('names only tools that exist in the catalog', () => {
    const missing = VOICE_TOOL_NAMES.filter(name => !registry.get(name));
    expect(missing).toEqual([]);
  });

  it('has no duplicates', () => {
    expect(new Set(VOICE_TOOL_NAMES).size).toBe(VOICE_TOOL_NAMES.length);
  });

  it('carries what a live call needs within the round cap', () => {
    expect(VOICE_TOOL_NAMES).toEqual(expect.arrayContaining(['delegate', 'date-resolve', 'async-offramp']));
  });

  it('leaves out the discovery tools, which a fixed per-turn tool list cannot honor', () => {
    expect(VOICE_TOOL_NAMES).not.toContain('tool-registry');
    expect(VOICE_TOOL_NAMES).not.toContain('skill-activate');
  });

  it('includes meeting-agenda-load (#2322) and meeting-notes-start (#2347)', () => {
    expect(VOICE_TOOL_NAMES).toContain('meeting-agenda-load');
    expect(VOICE_TOOL_NAMES).toContain('meeting-notes-start');
  });

  // A spoken turn cannot finish a send inside the round cap; the recap leaves the call (#2347).
  it('leaves out email-send', () => {
    expect(VOICE_TOOL_NAMES).not.toContain('email-send');
  });

  // Both tools are on every turn. If both claimed the recap, one ask could send two emails (#2347).
  it('gives the recap of this call to meeting-notes-start alone', () => {
    const offramp = registry.get('async-offramp')!.manifest.description;
    const notes = registry.get('meeting-notes-start')!.manifest.description;
    expect(offramp).toContain('A recap of this call is meeting-notes-start, not this tool.');
    expect(offramp).not.toMatch(/summary for the principal/i);
    expect(notes).toContain('do not also hand it off with async-offramp or delegate');
  });

  it('is reachable by the coordinator (tool pin or listed skill), plus voice-only tools (#2764)', () => {
    const measured = measureAgentContext('coordinator', SOURCES);
    const alwaysOn = new Set(measured.localToolNames);
    const logger = createLogger('silent');
    const tools = new ToolRegistry();
    const noop = { execute: async () => ({ success: true as const, data: {} }) };
    for (const disc of discoverToolManifests(SOURCES.skillsDir, logger)) {
      if (disc.manifest) tools.register(disc.manifest, noop);
    }
    const skills = new SkillRegistry();
    const discovery = discoverSkillManifests(SOURCES.skillsDir, logger);
    loadSkillsFromDiscovery(discovery, skills, logger, new Set(discovery.map((d) => d.name)));
    registerSyntheticSingletonSkills(tools, skills, logger);
    const pins = resolvePinnedSkills(
      loadAgentConfig(resolve(SOURCES.agentsDir, 'coordinator.yaml')).pinned_skills ?? [],
      skills,
      tools,
    );
    const reachable = new Set(alwaysOn);
    for (const listed of pins.listedSkills) {
      const skill = skills.get(listed.name);
      for (const t of skill?.manifest.tools ?? []) reachable.add(t);
    }
    // These hand work TO the coordinator or lock call state, so the coordinator must not carry them.
    const voiceOnly = new Set(['async-offramp', 'meeting-agenda-load', 'meeting-notes-start']);
    for (const name of voiceOnly) expect(alwaysOn.has(name)).toBe(false);
    const beyondCoordinator = VOICE_TOOL_NAMES.filter((name) => !voiceOnly.has(name) && !reachable.has(name));
    expect(beyondCoordinator).toEqual([]);
  });

  // Measured as voice sends them: with the voice-only spoken notes (#2379).
  it(`keeps the tool definitions under ${VOICE_TOOL_DEFINITION_BYTES_BUDGET} bytes`, () => {
    const bytes = withVoiceSpokenNotes(registry.toToolDefinitions([...VOICE_TOOL_NAMES]))
      .reduce((sum, def) => sum + Buffer.byteLength(JSON.stringify(def), 'utf8'), 0);
    expect(bytes).toBeLessThanOrEqual(VOICE_TOOL_DEFINITION_BYTES_BUDGET);
  });
});

// The voice model narrated its internals on a live call: "I'll ask the calendar
// specialist", "the coordinator with an async offramp" (#2379). It copies quoted
// examples closely, so none of the examples voice is given may carry those words.
describe('voice spoken phrasing (#2379)', () => {
  const registry = catalog();
  const voiceDefs = withVoiceSpokenNotes(registry.toToolDefinitions([...VOICE_TOOL_NAMES]));

  /** Every `description` string in a tool definition, top level and per input. */
  function descriptions(value: unknown): string[] {
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([key, child]) =>
      key === 'description' && typeof child === 'string' ? [child] : descriptions(child),
    );
  }

  function quotedExamples(text: string): string[] {
    return [...text.matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  }

  it('appends the spoken note to delegate on voice only', () => {
    const shared = registry.get('delegate')!.manifest.description.replace(VOICE_TOOL_OMITTED_SENTENCES['delegate']!, '');
    const voice = voiceDefs.find(def => def.name === 'delegate')!.description;
    expect(voice.startsWith(shared)).toBe(true);
    expect(voice.length).toBeGreaterThan(shared.length);
    expect(voice).toMatch(/one person doing the work/);
    // Other tools pass through unchanged.
    const dateResolve = voiceDefs.find(def => def.name === 'date-resolve')!;
    expect(dateResolve.description).toBe(registry.get('date-resolve')!.manifest.description);
  });

  // Voice cannot activate skills (#2765): the pointer must be cut, and must still be in the
  // manifest, or the cut silently stops matching.
  it('omits the scheduling-skill pointer from delegate on voice only', () => {
    const shared = registry.get('delegate')!.manifest.description;
    for (const [name, sentence] of Object.entries(VOICE_TOOL_OMITTED_SENTENCES)) {
      expect(registry.get(name)!.manifest.description, name).toContain(sentence);
      expect(voiceDefs.find(def => def.name === name)!.description, name).not.toContain(sentence.trim());
    }
    expect(shared).toContain('activate `scheduling`');
  });

  it('gives the delegate and async-offramp tools a spoken example to copy', () => {
    for (const name of ['delegate', 'async-offramp']) {
      const def = voiceDefs.find(d => d.name === name)!;
      expect(quotedExamples(def.description).length, name).toBeGreaterThan(0);
    }
  });

  function voiceTexts(): string[] {
    const prompt = buildVoiceSystemPrompt({
      identityBlock: null,
      specialistRoster: '- @calendar: Calendar and scheduling.',
      audience: { liveTurn: true },
    });
    return [prompt, VOICE_GREETING_INSTRUCTION, ...voiceDefs.flatMap(def => descriptions(def))];
  }

  // How the 10-30 call failed: the prompt said not to name the coordinator or the
  // off-ramp, and the model read those words back. A rule about speech says what to
  // talk about instead, without the words.
  it('names no internal term in a sentence about what not to say', () => {
    const aboutSpeech = /\b(?:say|said|speak|spoken|unspoken|aloud|out loud|name|mention)\b/i;
    const negated = /\b(?:never|not|don't|do not|avoid|unspoken)\b/i;
    const offending = voiceTexts()
      .flatMap(text => text.split(/(?<=[.!?])\s+/))
      .filter(sentence => aboutSpeech.test(sentence) && negated.test(sentence))
      .filter(sentence => findInternalJargon(sentence).length > 0);
    expect(offending).toEqual([]);
  });

  it('keeps every quoted example in voice prompt and tool text free of internal terms', () => {
    const texts = voiceTexts();
    const offending = texts
      .flatMap(quotedExamples)
      .filter(example => findInternalJargon(example).length > 0);
    expect(offending).toEqual([]);
  });
});
