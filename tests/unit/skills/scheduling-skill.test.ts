// scheduling-skill.test.ts — the scheduling skill (#2765) carries the guidance the five
// scheduling turn-guidance texts used to inject. Loaded from the real files, no LLM.
//
// The phrase checks guard decisions that scenario and finesse runs settled (sources in the
// history of src/agents/prompts/turn-guidance.ts before #2765), not wording for its own sake.

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../../src/logger.js';
import { loadRegistryDefaults } from '../../../src/registry/reconcile.js';
import { discoverSkillManifests, loadSkillsFromDiscovery } from '../../../src/skills/skill-loader.js';
import { SkillRegistry } from '../../../src/skills/skill-registry.js';
import { resolveSkillActivation } from '../../../src/skills/skill-activation.js';
import { ToolRegistry } from '../../../src/skills/registry.js';
import { SCHEDULING_REFERENCE_BY_KEY, SCHEDULING_SKILL_KEYS } from '../../../src/agents/prompts/turn-guidance.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

const defaults = loadRegistryDefaults(path.join(REPO_ROOT, 'config/registry-defaults.yaml'));
const skills = new SkillRegistry();
loadSkillsFromDiscovery(discoverSkillManifests(path.join(REPO_ROOT, 'skills')), skills, createLogger('silent'), new Set(defaults.skills ?? []));
const toolRegistry = new ToolRegistry();

function activate(reference?: string) {
  const result = resolveSkillActivation({
    skillName: 'scheduling',
    skillRegistry: skills,
    toolRegistry,
    agentId: 'coordinator',
    ...(reference ? { reference } : {}),
  });
  if ('error' in result) throw new Error(result.error);
  return result;
}

const flat = (s: string) => s.replace(/\s+/g, ' ');

/** The text a triggered turn gets for `key`: the body plus that key's reference file. */
function forKey(key: (typeof SCHEDULING_SKILL_KEYS)[number]): string {
  const ref = activate(SCHEDULING_REFERENCE_BY_KEY[key]).referenceContent;
  if (!ref) throw new Error(`no reference content for ${key}`);
  return flat(`${activate().instructions} ${ref.content}`);
}

describe('scheduling skill (#2765)', () => {
  const result = activate();
  const body = flat(result.instructions);

  it('activates for the coordinator with instructions and no tools', () => {
    expect(result.tools).toEqual([]);
    expect(body).toContain('## Scheduling');
  });

  it('has one reference file per scheduling key, each named in the body', () => {
    const files = Object.values(SCHEDULING_REFERENCE_BY_KEY);
    expect(Object.keys(SCHEDULING_REFERENCE_BY_KEY).sort()).toEqual([...SCHEDULING_SKILL_KEYS].sort());
    expect(result.references.map((r) => path.basename(r)).sort()).toEqual([...files].sort());
    for (const f of files) expect(body).toContain(`\`${f}\``);
  });

  it('keeps the body to the shared rules (the A/B found the whole skill diluted them)', () => {
    // The shared rules plus the file list; per-request rules live in references/.
    expect(result.instructions.split('\n').length).toBeLessThanOrEqual(40);
  });

  it('states the shared rules in the body: approval, notes, no reasons, the autonomy bands', () => {
    expect(body).toContain('is the principal\'s approval');
    expect(body).toContain('Never ask them to choose');
    expect(body).toContain('an updated invite is not a note, so you write to the people affected');
    expect(body).toContain('Give no reason the principal did not give');
    expect(body).toContain('80 or above: act now, without asking the principal first');
    expect(body).toContain('Below 80: change and send nothing yet. Ask the principal once, privately');
    // Opinion-only and status questions are answered, not acted on.
    expect(body).toContain('passing on someone else\'s request without telling you to act on it');
  });

  it('keeps who writes, by who they are, in the reschedule file (#2608)', () => {
    const text = forKey('reschedule');
    expect(text).toContain('If your record does not say who they are (only a name and an address), search the web');
    expect(text).toContain('move it once they agree, never as settled');
    expect(text).toContain('write to the assistant');
    expect(text).toContain('a draft in the principal\'s mailbox (ceo-inbox)');
    expect(text).toContain('with no work detail');
  });

  it('keeps the running-late rules (#2612, #2614)', () => {
    const text = forKey('running-late');
    expect(text).toContain('Do not ask what they are replying to');
    // Running late overrides who writes: a draft would arrive after the start.
    expect(text).toContain('You send the late note yourself, for anyone, family included, never as a draft');
    expect(text).toContain('even for a customer or investor');
    expect(text).toContain('not a friend, family or the team');
    expect(text).toContain('run over only if the principal is free afterwards');
  });

  it('keeps the make-room, booking-page and request-for-time rules (#2227)', () => {
    expect(forKey('make-room')).toContain('never a slot over an existing event unless that event is moved first');
    expect(forKey('make-room')).toContain('Never move external meetings');
    expect(forKey('booking-link')).toContain('create no event or hold of your own');
    expect(forKey('acquaintance-time-request')).toContain('first read the calendar, even if you will only ask the principal');
  });
});
