// escalation-policy.test.ts — unit tests for mapActionRiskToConsequenceClass and applyActionPolicy.
//
// This file pins the manifest action_risk → consequence-class mapping and the action table's
// principal-only carve-out. The tier × disclosure table was removed with tier gating (#2194).

import { describe, it, expect } from 'vitest';
import {
  mapActionRiskToConsequenceClass,
  applyActionPolicy,
} from '../../../src/autonomy/escalation-policy.js';
import type { ContactTier } from '../../../src/contacts/types.js';

describe('mapActionRiskToConsequenceClass', () => {
  it('maps each named action_risk label to its consequence class', () => {
    expect(mapActionRiskToConsequenceClass('none')).toBe('none');
    expect(mapActionRiskToConsequenceClass('low')).toBe('reversible-internal');
    // medium (outbound comms) and high (calendar/commitment) are BOTH reversible-external.
    // Whether a given invocation is third-party-facing is a runtime property and is NOT
    // encoded here — Gate C consults the escalation judge for that distinction.
    expect(mapActionRiskToConsequenceClass('medium')).toBe('reversible-external');
    expect(mapActionRiskToConsequenceClass('high')).toBe('reversible-external');
    expect(mapActionRiskToConsequenceClass('critical')).toBe('irreversible');
  });

  it('treats numeric action_risk as irreversible (fail-closed — always escalates non-principal)', () => {
    expect(mapActionRiskToConsequenceClass(0)).toBe('irreversible');
    expect(mapActionRiskToConsequenceClass(55)).toBe('irreversible');
    expect(mapActionRiskToConsequenceClass(100)).toBe('irreversible');
  });

  it('fails closed on an unrecognized label', () => {
    // Defensive: not reachable through the typed ActionRisk union, but guards against a
    // widened/loosened input type silently allowing an action.
    expect(mapActionRiskToConsequenceClass('bogus' as unknown as 'none')).toBe('irreversible');
  });
});

describe('applyActionPolicy — principal-only carve-out (#1301)', () => {
  it('allows known-tier reversible-external to principal even when third-party-facing', () => {
    expect(applyActionPolicy('known', 'reversible-external', true, true)).toBe('allow');
  });

  it('still escalates irreversible actions to the principal', () => {
    expect(applyActionPolicy('known', 'irreversible', false, true)).toBe('escalate');
    expect(applyActionPolicy('trusted', 'irreversible', false, true)).toBe('escalate');
  });

  it('still escalates mixed recipient sets (third-party-facing, not principal-only)', () => {
    expect(applyActionPolicy('known', 'reversible-external', true, false)).toBe('escalate');
  });

  it('still escalates unknown-tier external sends to the principal (not a third-party carve-out)', () => {
    expect(applyActionPolicy('unknown', 'reversible-external', false, true)).toBe('escalate');
  });

  it('does not affect none/internal actions', () => {
    const tiers: ContactTier[] = ['unknown', 'known', 'trusted'];
    for (const tier of tiers) {
      expect(applyActionPolicy(tier, 'none', true, true)).toBe('allow');
      expect(applyActionPolicy(tier, 'reversible-internal', true, true)).toBe('allow');
    }
  });
});
