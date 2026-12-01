// scheduling-skill.test.ts — the scheduling skill (#2765) loads from the real files, no LLM.
//
// Structure only: what activation and the model's choice of file depend on. Whether the rules
// work is measured by scenario cases 61a–j and the finesse cases, not by pinning their wording.

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../../src/logger.js';
import { loadRegistryDefaults } from '../../../src/registry/reconcile.js';
import { discoverSkillManifests, loadSkillsFromDiscovery } from '../../../src/skills/skill-loader.js';
import { SkillRegistry } from '../../../src/skills/skill-registry.js';
import { resolveSkillActivation } from '../../../src/skills/skill-activation.js';
import { ToolRegistry } from '../../../src/skills/registry.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

const defaults = loadRegistryDefaults(path.join(REPO_ROOT, 'config/registry-defaults.yaml'));
const skills = new SkillRegistry();
loadSkillsFromDiscovery(discoverSkillManifests(path.join(REPO_ROOT, 'skills')), skills, createLogger('silent'), new Set(defaults.skills ?? []));

/** One kind of request per reference file (skills/scheduling/references/). */
const REFERENCES = ['booking-page.md', 'reschedule.md', 'running-late.md', 'time-request.md'];

describe('scheduling skill (#2765)', () => {
  const result = resolveSkillActivation({
    skillName: 'scheduling',
    skillRegistry: skills,
    toolRegistry: new ToolRegistry(),
    agentId: 'coordinator',
  });
  if ('error' in result) throw new Error(result.error);

  it('activates for the coordinator with instructions and no tools', () => {
    expect(result.tools).toEqual([]);
    expect(result.instructions.trim()).not.toBe('');
  });

  it('has one reference file per kind of request, each named in the body', () => {
    // The body names each file with when to load it: the model picks the file, no code map.
    expect(result.references.map((r) => path.basename(r)).sort()).toEqual(REFERENCES);
    for (const f of REFERENCES) expect(result.instructions).toContain(`\`${f}\``);
  });

  it('keeps the body to the shared rules (the A/B found the whole skill diluted them)', () => {
    // The shared rules plus the file list; per-request rules live in references/.
    expect(result.instructions.split('\n').length).toBeLessThanOrEqual(40);
  });
});
