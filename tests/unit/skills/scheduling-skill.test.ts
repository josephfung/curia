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

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

function activate() {
  const defaults = loadRegistryDefaults(path.join(REPO_ROOT, 'config/registry-defaults.yaml'));
  const skills = new SkillRegistry();
  loadSkillsFromDiscovery(discoverSkillManifests(path.join(REPO_ROOT, 'skills')), skills, createLogger('silent'), new Set(defaults.skills ?? []));
  return resolveSkillActivation({ skillName: 'scheduling', skillRegistry: skills, toolRegistry: new ToolRegistry(), agentId: 'coordinator' });
}

describe('scheduling skill (#2765)', () => {
  const result = activate();
  if ('error' in result) throw new Error(result.error);
  const body = result.instructions.replace(/\s+/g, ' ');

  it('activates for the coordinator with instructions and no tools', () => {
    expect(result.tools).toEqual([]);
    expect(body).toContain('## Scheduling');
  });

  it('states the shared rules once: approval, who writes, no reasons, the autonomy bands', () => {
    expect(body).toContain('is the principal\'s approval');
    expect(body).toContain('Never ask them to choose');
    expect(body).toContain('an updated invite is not a note, so you write to the people affected');
    expect(body).toContain('move it once they agree, never as settled');
    expect(body).toContain('write to the assistant');
    expect(body).toContain('a draft in the principal\'s mailbox (ceo-inbox)');
    expect(body).toContain('with no work detail');
    expect(body).toContain('Give no reason the principal did not give');
    expect(body).toContain('80 or above: act now, without asking the principal first');
    expect(body).toContain('Below 80: change and send nothing yet. Ask the principal once, privately');
    // Opinion-only and status questions are answered, not acted on.
    expect(body).toContain('passing on someone else\'s request without telling you to act on it');
  });

  it('keeps the running-late rules (#2612, #2614)', () => {
    expect(body).toContain('Do not ask what they are replying to');
    // Running late overrides the shared who-writes rules: a draft would arrive after the start.
    expect(body).toContain('you send the late note yourself, for anyone, family included, never as a draft');
    expect(body).toContain('even for a customer or investor');
    expect(body).toContain('not a friend, family or the team');
    expect(body).toContain('run over only if the principal is free afterwards');
  });

  it('keeps the make-room, booking-page and request-for-time rules (#2227)', () => {
    expect(body).toContain('never a slot over an existing event unless that event is moved first');
    expect(body).toContain('Never move external meetings');
    expect(body).toContain('create no event or hold of your own');
    expect(body).toContain('first read the calendar, even if you will only ask the principal');
  });
});
