// tests/unit/agents/diagnostics-agent.test.ts
//
// Structural contract tests for the diagnostics agent (#1356). The principal-
// restriction guarantee is enforced by construction: the agent holds only
// read-only query skills plus request-clarification (a principal-DIRECTED pause/
// ask). It has no skill that can send to an arbitrary recipient, write state, or
// delegate — so it physically cannot leak internal state to a non-principal. This
// test is the executable proof; if a future edit adds an outbound or write skill
// to the roster, it fails.

import { describe, it, expect } from 'vitest';
import { loadAgentConfig } from '../../../src/agents/loader.js';
import * as path from 'node:path';

const agentsDir = path.resolve(import.meta.dirname, '../../../agents');
const config = loadAgentConfig(path.join(agentsDir, 'diagnostics.yaml'));

/**
 * The complete toolset the diagnostics agent is allowed to hold: read-only
 * domain tools as pins (#2764 §6) + request-clarification. request-clarification
 * is safe here — it only pauses and routes a question to the PRINCIPAL (via the
 * coordinator's resume flow); it cannot address an arbitrary recipient.
 */
const ALLOWED_PINS = new Set([
  'date-resolve',
  'resolve-time-window',
  'audit-query',
  'audit-trace',
  'ops-lookup',
  'request-clarification',
]);

describe('diagnostics agent config', () => {
  it('runs on the powerful tier', () => {
    expect(config.model.tier).toBe('powerful');
  });

  it('is a specialist (never externally inbound-reachable — dispatcher routes inbound to coordinator)', () => {
    expect(config.role).toBe('specialist');
  });

  it('tool-pins the diagnostics domain plus date-resolve (#2764)', () => {
    expect(config.pinned_skills).toEqual(
      expect.arrayContaining([
        'date-resolve',
        'resolve-time-window',
        'audit-query',
        'audit-trace',
        'ops-lookup',
      ]),
    );
    expect(config.pinned_skills).not.toContain('diagnostics');
  });

  it('pins request-clarification so it can ask the principal mid-diagnosis', () => {
    expect(config.pinned_skills).toContain('request-clarification');
  });

  it('pins NO outbound, delegate, or write-capable skill (structural principal-restriction)', () => {
    for (const pin of config.pinned_skills ?? []) {
      expect(ALLOWED_PINS.has(pin), `unexpected pin on diagnostics: ${pin}`).toBe(true);
    }
    // Spell out the disallowed classes so the intent is legible in the failure output.
    const forbidden = ['email-send', 'email-reply', 'signal-send', 'send-draft', 'delegate', 'memory-store'];
    for (const bad of forbidden) {
      expect(config.pinned_skills ?? []).not.toContain(bad);
    }
  });

  it('does not allow dynamic skill discovery (roster stays locked to the read-only set)', () => {
    expect(config.allow_discovery).toBe(false);
  });

  it('declares its output is for the principal or the operator, never a third party (operator conversations §3)', () => {
    // Whitespace-normalized: the YAML block wraps lines.
    const prompt = config.system_prompt.toLowerCase().replace(/\s+/g, ' ');
    expect(prompt).toContain('audience — the principal or the operator');
    expect(prompt).toContain('never phrase your output as something to forward to a third party');
    // Clarification goes to the principal, so an operator's investigation must not use it.
    expect(prompt).toContain('so do not use it for the operator');
  });

  it('routes the operator to diagnostics in its delegation text', () => {
    expect(config.delegate_when).toContain('The principal or operator asks');
  });
});
