import { join } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { AgentRegistry, missingDurationHintWarning } from '../../../src/agents/agent-registry.js';
import { loadAllAgentConfigs } from '../../../src/agents/loader.js';

describe('AgentRegistry', () => {
  let registry: AgentRegistry;

  beforeEach(() => {
    registry = new AgentRegistry();
  });

  it('registers and retrieves an agent by name', () => {
    registry.register('coordinator', { role: 'coordinator', description: 'Main coordinator' });
    const agent = registry.get('coordinator');
    expect(agent).toBeDefined();
    expect(agent!.role).toBe('coordinator');
  });

  it('returns undefined for unknown agent', () => {
    expect(registry.get('nonexistent')).toBeUndefined();
  });

  it('lists all registered agents', () => {
    registry.register('coordinator', { role: 'coordinator', description: 'Main coordinator' });
    registry.register('research-analyst', { role: 'specialist', description: 'Research and analysis' });
    const all = registry.list();
    expect(all).toHaveLength(2);
    expect(all.map(a => a.name)).toEqual(['coordinator', 'research-analyst']);
  });

  it('lists only specialist agents (excludes coordinator)', () => {
    registry.register('coordinator', { role: 'coordinator', description: 'Main coordinator' });
    registry.register('research-analyst', { role: 'specialist', description: 'Research' });
    registry.register('expense-tracker', { role: 'specialist', description: 'Expenses' });
    const specialists = registry.listSpecialists();
    expect(specialists).toHaveLength(2);
    expect(specialists.map(a => a.name)).toEqual(['research-analyst', 'expense-tracker']);
  });

  it('throws on duplicate registration', () => {
    registry.register('dup', { role: 'specialist', description: 'First' });
    expect(() => registry.register('dup', { role: 'specialist', description: 'Second' }))
      .toThrow(/already registered/);
  });

  it('remembers agents installed but not running, apart from the running ones (#2885)', () => {
    registry.register('contacts', { role: 'specialist', description: 'Contacts' });
    registry.markNotRunning(['calendar', 'contacts']);
    // A running agent is never reported as off, whatever the list said.
    expect(registry.isNotRunning('calendar')).toBe(true);
    expect(registry.isNotRunning('contacts')).toBe(false);
    expect(registry.isNotRunning('no-such-agent')).toBe(false);
    expect(registry.has('calendar')).toBe(false);
    expect(registry.listSpecialists().map((a) => a.name)).toEqual(['contacts']);
  });

  it('checks existence without retrieving', () => {
    registry.register('research-analyst', { role: 'specialist', description: 'Research' });
    expect(registry.has('research-analyst')).toBe(true);
    expect(registry.has('nonexistent')).toBe(false);
  });

  it('stores an optional principal-facing display name (#1860)', () => {
    registry.register('social-media', {
      role: 'specialist',
      description: 'Drafts posts',
      displayName: 'social team',
    });
    expect(registry.get('social-media')?.displayName).toBe('social team');
  });

  it('names specialists that declare no duration hint, excluding the coordinator (#1857)', () => {
    registry.register('coordinator', { role: 'coordinator', description: 'Main' });
    registry.register('calendar', { role: 'specialist', description: 'Calendar', expectedDurationSeconds: 300 });
    registry.register('contacts', { role: 'specialist', description: 'Contacts' });
    registry.register('diagnostics', { role: 'specialist', description: 'Diagnostics', expectedDurationSeconds: 0 });
    expect(registry.specialistsWithoutDurationHint()).toEqual(['contacts', 'diagnostics']);
    expect(missingDurationHintWarning(registry.specialistsWithoutDurationHint()))
      .toBe('Specialists with no expected_duration_seconds inherit delegate.defaultTimeoutMs: contacts, diagnostics');
  });

  it('names the shipped specialists that still inherit the floor (#1857)', () => {
    const registry = new AgentRegistry();
    for (const config of loadAllAgentConfigs(join(import.meta.dirname, '../../../agents'))) {
      registry.register(config.name, {
        role: config.role ?? 'specialist',
        description: config.description ?? config.name,
        expectedDurationSeconds: config.expected_duration_seconds,
      });
    }
    // contacts (p99 155s), diagnostics (p99 47s), and setup-wizard (unmeasured)
    // are covered by the 450s floor. A new specialist without a hint fails this list.
    expect(registry.specialistsWithoutDurationHint()).toEqual([
      'contacts',
      'diagnostics',
      'setup-wizard',
    ]);
  });

  it('generates a specialist summary for LLM context', () => {
    registry.register('coordinator', { role: 'coordinator', description: 'Main coordinator' });
    registry.register('research-analyst', { role: 'specialist', description: 'Conducts web research and summarizes findings' });
    registry.register('expense-tracker', { role: 'specialist', description: 'Tracks expenses from receipts and emails' });
    const summary = registry.specialistSummary();
    expect(summary).toContain('research-analyst');
    expect(summary).toContain('Conducts web research');
    expect(summary).toContain('expense-tracker');
    expect(summary).not.toContain('coordinator');
  });

  it('renders delegate_when as the roster line, and the description without one', () => {
    registry.register('calendar', {
      role: 'specialist',
      description: 'Calendar domain specialist with a long operational account',
      delegateWhen: 'The principal\'s calendar.\n',
    });
    registry.register('expense-tracker', { role: 'specialist', description: 'Tracks expenses\n' });
    expect(registry.specialistSummary()).toBe(
      '- @calendar: The principal\'s calendar.\n- @expense-tracker: Tracks expenses',
    );
  });

  it('appends an agent\'s limits to its roster line (#2496)', () => {
    registry.register('ceo-inbox', {
      role: 'specialist',
      description: 'The principal\'s inbox.',
      limits: ['send email (drafts only)', 'edit a doc in place.\n'],
    });
    expect(registry.specialistSummary()).toBe(
      '- @ceo-inbox: The principal\'s inbox. Cannot: send email (drafts only); edit a doc in place.',
    );
  });

  it('keeps a multi-line value on its own roster line', () => {
    // A YAML literal block (`|`) keeps its line breaks; the roster must not spill them
    // onto lines with no `- @name:` label.
    registry.register('setup', { role: 'specialist', description: 'x', delegateWhen: 'First line\nsecond line\n\n  third\n' });
    registry.register('expense-tracker', { role: 'specialist', description: 'Tracks\nexpenses\n' });
    expect(registry.specialistSummary()).toBe(
      '- @setup: First line second line third\n- @expense-tracker: Tracks expenses',
    );
  });
});
