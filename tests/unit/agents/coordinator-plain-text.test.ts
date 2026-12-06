// tests/unit/agents/coordinator-plain-text.test.ts
//
// The coordinator copies the punctuation of its own prompt into replies (#2886): with 13
// em dashes in it, every Signal message of a first onboarding run had at least one.

import { describe, it, expect } from 'vitest';
import { loadAgentConfig } from '../../../src/agents/loader.js';
import * as path from 'node:path';

const agentsDir = path.resolve(import.meta.dirname, '../../../agents');
const config = loadAgentConfig(path.join(agentsDir, 'coordinator.yaml'));

describe('coordinator prompt — no em dashes (#2886)', () => {
  it('has none in its system prompt or description', () => {
    expect(config.system_prompt).not.toContain('—');
    expect(config.description).not.toContain('—');
  });
});
