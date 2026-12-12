// Regression: after #1494 bundling, each specialist's resolved member-tool set
// must match the pre-bundle authority (polymorphic pins prevent over-expansion).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadAgentConfig } from '../../../src/agents/loader.js';
import { parseSkillMd } from '../../../src/skills/skill-md.js';
import { SkillRegistry } from '../../../src/skills/skill-registry.js';
import { ToolRegistry } from '../../../src/skills/registry.js';
import { resolvePinnedSkills } from '../../../src/skills/pin-resolution.js';
import { registerSyntheticSingletonSkills } from '../../../src/skills/skill-loader.js';
import { agentCanSend } from '../../../src/agents/principal-reach.js';
import type { ToolManifest } from '../../../src/skills/types.js';

const agentsDir = resolve(import.meta.dirname, '../../../agents');
const skillsDir = resolve(import.meta.dirname, '../../../skills');

const noopHandler = { execute: async () => ({ success: true as const, data: {} }) };

function toolManifest(name: string): ToolManifest {
  return {
    name,
    description: name,
    version: '0.1.0',
    action_risk: 'none',
    sensitivity: 'normal',
    permissions: [],
    secrets: [],
    timeout: 30000,
    inputs: {},
    outputs: {},
  };
}

function loadOnDiskSkills(registry: SkillRegistry): void {
  for (const name of [
    'calendar',
    'tasks',
    'documents',
    'email',
    'mailbox',
    'ceo-inbox',
    'contacts',
    'contact-trust',
    'contact-upkeep',
    'messaging',
    'autonomy',
    'approvals',
    'diagnostics',
    'scheduler',
    'job-report',
    'web',
    'browser',
    'memory',
    'memory-review',
    'learning-jobs',
    'learning-digest',
    'digest',
    'context-bridge',
    'setup',
    'files',
    'secrets',
  ]) {
    const raw = readFileSync(resolve(skillsDir, name, 'SKILL.md'), 'utf-8');
    const parsed = parseSkillMd(raw);
    registry.register(
      {
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        tools: parsed.tools ?? [],
        instructions: parsed.instructions,
        heartbeat: parsed.heartbeat,
        document_workspace: parsed.document_workspace,
      },
      resolve(skillsDir, name),
    );
  }
}

function resolveAgent(agentFile: string) {
  const config = loadAgentConfig(resolve(agentsDir, agentFile));
  const tools = new ToolRegistry();
  const skills = new SkillRegistry();
  loadOnDiskSkills(skills);

  // Register every tool named by any loaded skill, plus common standalone pins.
  const needed = new Set<string>();
  for (const s of skills.list()) {
    for (const t of s.manifest.tools) needed.add(t);
  }
  for (const pin of config.pinned_skills ?? []) {
    needed.add(pin);
  }
  // Standalone / polymorphic pins that are not skill names
  for (const extra of [
    'entity-context',
    'config-store',
    'date-resolve',
    'delegate',
    'request-clarification',
    'file-parse',
    'tool-registry',
    'image-generate',
    'drive-download-file',
    'signal-send',
    'activity-log',
    'secret-capture-request',
    'list-user-secrets',
    'create_doc',
    'search_drive_files',
  ]) {
    needed.add(extra);
  }
  for (const name of needed) {
    if (!tools.get(name)) tools.register(toolManifest(name), noopHandler);
  }

  // MCP projection stub for coordinator
  if ((config.pinned_skills ?? []).includes('google-workspace')) {
    skills.register(
      {
        name: 'google-workspace',
        description: 'MCP google-workspace',
        tools: ['create_doc', 'search_drive_files'],
        instructions: '',
      },
      '',
    );
  }

  registerSyntheticSingletonSkills(tools, skills);
  return resolvePinnedSkills(config.pinned_skills ?? [], skills, tools);
}

function resolveAgentTools(agentFile: string): string[] {
  return [...resolveAgent(agentFile).toolNames].sort();
}

function resolveAgentListed(agentFile: string): string[] {
  return resolveAgent(agentFile).listedSkills.map((s) => s.name).sort();
}

describe('resolved pin sets after #1494 bundling', () => {
  it('diagnostics resolves query tools + resolve-time-window + date-resolve + request-clarification', () => {
    expect(resolveAgentTools('diagnostics.yaml')).toEqual(
      [
        'audit-query',
        'audit-trace',
        'date-resolve',
        'ops-lookup',
        'request-clarification',
        'resolve-time-window',
      ].sort(),
    );
  });

  it('meeting-debrief keeps individual task-* pins (not plan/checkpoint from tasks bundle)', () => {
    const tools = resolveAgentTools('meeting-debrief.yaml');
    expect(tools).toEqual(
      expect.arrayContaining(['task-create', 'task-list', 'task-update', 'task-complete']),
    );
    expect(tools).toContain('scheduler-report');
    expect(tools).not.toContain('plan');
    expect(tools).not.toContain('checkpoint');
    expect(tools).not.toContain('scheduler-list');
    expect(tools).not.toContain('scheduler-create');
  });

  it('contacts tool-pins everyday contacts tools and lists trust/upkeep (#2764)', () => {
    const config = loadAgentConfig(resolve(agentsDir, 'contacts.yaml'));
    expect(config.pinned_skills).not.toContain('contacts');
    expect(config.pinned_skills).toContain('contact-lookup');
    expect(config.pinned_skills).toContain('contact-trust');
    expect(config.pinned_skills).toContain('contact-upkeep');
    expect(config.pinned_skills).toContain('entity-context');
    const tools = resolveAgentTools('contacts.yaml');
    expect(tools).toContain('entity-context');
    expect(tools).toContain('contact-lookup');
    expect(tools).not.toContain('contact-grant-permission');
    expect(resolveAgentListed('contacts.yaml')).toEqual(
      expect.arrayContaining(['contact-trust', 'contact-upkeep']),
    );
  });

  it('calendar and ceo-inbox tool-pin their domain members (#2764)', () => {
    const calendar = loadAgentConfig(resolve(agentsDir, 'calendar.yaml'));
    expect(calendar.pinned_skills).not.toContain('calendar');
    expect(calendar.pinned_skills).toContain('calendar-list-events');
    expect(calendar.pinned_skills).toContain('calendar-holds-sweep');
    const ceo = loadAgentConfig(resolve(agentsDir, 'ceo-inbox.yaml'));
    expect(ceo.pinned_skills).not.toContain('ceo-inbox');
    expect(ceo.pinned_skills).toContain('ceo-inbox-list');
    expect(ceo.pinned_skills).toContain('ceo-inbox-shadow-draft');
  });

  it('ceo-inbox learning producers do not pull digest review tools', () => {
    const tools = resolveAgentTools('ceo-inbox.yaml');
    expect(tools).toContain('voice-learn');
    // The heartbeat calls the sent pass in code (#2960); no agent turn reaches it.
    expect(tools).not.toContain('task-completion-from-sent');
    expect(tools).not.toContain('ceo-inbox-sent-observe');
    expect(tools).not.toContain('list-learning-digest');
    expect(tools).not.toContain('resolve-learning-digest');
  });

  it('coordinator lists google-workspace for its description; MCP tools stay off the fixed set (#2764)', () => {
    const config = loadAgentConfig(resolve(agentsDir, 'coordinator.yaml'));
    expect(config.pinned_skills).toContain('google-workspace');
    // Listed under on_demand: description only — member tools are not eager pins.
    const coordinatorTools = resolveAgentTools('coordinator.yaml');
    expect(coordinatorTools).not.toContain('create_doc');
    expect(coordinatorTools).not.toContain('search_drive_files');
    expect(config.pinned_skills).not.toContain('create_doc');
    // #2764: contact tools are listed via the contacts skill, not always-on tool pins.
    expect(config.pinned_skills).toContain('contacts');
    expect(config.pinned_skills).not.toContain('contact-update');
    expect(config.pinned_skills).not.toContain('contact-lookup');
    // #1853: principal calendar stays on @calendar — never widen coordinator pins
    expect(config.pinned_skills).not.toContain('calendar');
    expect(config.pinned_skills).not.toContain('calendar-list-events');
  });

  // #1502: the KG relationship tools moved from the contacts bundle to the memory
  // bundle. They must NOT come along with the contacts bundle anymore, and the
  // contacts agent keeps them only via its explicit individual pins (resolved set
  // unchanged). The coordinator gains them because it pins the whole memory bundle.
  it('query/delete-relationship live in the memory bundle, not contacts', () => {
    const skills = new SkillRegistry();
    loadOnDiskSkills(skills);
    const memory = skills.get('memory');
    const contacts = skills.get('contacts');
    expect(memory?.manifest.tools).toEqual(
      expect.arrayContaining(['query-relationships', 'delete-relationship']),
    );
    expect(contacts?.manifest.tools).not.toContain('query-relationships');
    expect(contacts?.manifest.tools).not.toContain('delete-relationship');
  });

  it('contacts still resolves the relationship tools via explicit individual pins', () => {
    const config = loadAgentConfig(resolve(agentsDir, 'contacts.yaml'));
    // contacts pins the contacts bundle (which no longer carries them) AND the two
    // tools individually — so removing them from the bundle is behavior-preserving.
    expect(config.pinned_skills).toContain('query-relationships');
    expect(config.pinned_skills).toContain('delete-relationship');
    const tools = resolveAgentTools('contacts.yaml');
    expect(tools).toContain('query-relationships');
    expect(tools).toContain('delete-relationship');
  });

  it('coordinator lists memory so relationship tools load on activation (#1502 / #2764)', () => {
    const tools = resolveAgentTools('coordinator.yaml');
    expect(tools).not.toContain('query-relationships');
    expect(tools).not.toContain('delete-relationship');
    expect(resolveAgentListed('coordinator.yaml')).toContain('memory');
  });

  it('coordinator lists the secrets skill instead of tool-pinning vault tools (#1497 / #2764)', () => {
    const config = loadAgentConfig(resolve(agentsDir, 'coordinator.yaml'));
    expect(config.pinned_skills).toContain('secrets');
    expect(config.pinned_skills).not.toContain('list-user-secrets');
    expect(config.pinned_skills).not.toContain('secret-capture-request');
    expect(resolveAgentListed('coordinator.yaml')).toContain('secrets');
    expect(resolveAgentListed('coordinator.yaml')).toContain('files');
    const tools = resolveAgentTools('coordinator.yaml');
    expect(tools).not.toContain('list-user-secrets');
    expect(tools).not.toContain('secret-capture-request');
    expect(tools).not.toContain('file-parse');
    expect(tools).not.toContain('archive-extract');
  });

  // #1960: unused for the 30-day baseline, so they are reached through discovery
  // instead of riding along on every coordinator call.
  it('coordinator leaves image-generate and drive-download-file to discovery', () => {
    const config = loadAgentConfig(resolve(agentsDir, 'coordinator.yaml'));
    expect(config.allow_discovery).toBe(true);
    const tools = resolveAgentTools('coordinator.yaml');
    expect(tools).not.toContain('image-generate');
    expect(tools).not.toContain('drive-download-file');
  });

  it('principalReach still sees listed send tools for every shipped agent (#2764)', () => {
    // Mirrors agent-assembly's reachToolNames: tool pins ∪ listed skill members.
    const agents = [
      'coordinator.yaml',
      'ceo-inbox.yaml',
      'calendar.yaml',
      'contacts.yaml',
      'meeting-debrief.yaml',
      'diagnostics.yaml',
      'research-analyst.yaml',
      'setup-wizard.yaml',
    ];
    const canSendByAgent = new Map<string, boolean>();
    for (const file of agents) {
      const resolution = resolveAgent(file);
      const reachTools = [...resolution.toolNames];
      const seen = new Set(reachTools);
      for (const listed of resolution.listedSkills) {
        // resolveAgent already loaded the skill into a throwaway registry; re-resolve
        // via a fresh call is expensive — instead expand from on-disk SKILL.md tools
        // already registered when resolveAgent ran by re-reading listed names.
        const skillTools = (() => {
          // Use pin-resolution's listed skill name against a new registry load.
          const skills = new SkillRegistry();
          loadOnDiskSkills(skills);
          return skills.get(listed.name)?.manifest.tools ?? [];
        })();
        for (const t of skillTools) {
          if (!seen.has(t)) {
            seen.add(t);
            reachTools.push(t);
          }
        }
      }
      canSendByAgent.set(file, agentCanSend(reachTools));
    }
    // Coordinator reaches the principal via listed messaging (+ email) skills.
    expect(canSendByAgent.get('coordinator.yaml')).toBe(true);
    // Specialists do not carry channel-send skills; reach stays off.
    for (const file of agents) {
      if (file === 'coordinator.yaml') continue;
      expect(canSendByAgent.get(file), file).toBe(false);
    }
    // Boot tool pins alone must NOT be enough for the coordinator (sends are listed).
    const bootOnly = resolveAgent('coordinator.yaml');
    expect(agentCanSend([...bootOnly.toolNames])).toBe(false);
  });
});
