// The Capabilities catalog names registry entries by hand. A bundle that is renamed or split
// leaves a name the server never lists, and the capability reads "Not available" in Setup and
// Settings with nothing else failing (Email triage kept `learning` after the split into
// learning-jobs and learning-digest). Check every name against what ships on disk.
import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '../../../apps/console/src/pages/capabilities/capabilities.js';

const REPO = new URL('../../../', import.meta.url);
const onDisk = (rel: string): boolean => existsSync(new URL(rel, REPO));

const bundleDirs = readdirSync(new URL('skills/', REPO), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

/** A standalone tool at skills/<name>/, or a bundle's tool at skills/<bundle>/tools/<name>/. */
function toolExists(name: string): boolean {
  return onDisk(`skills/${name}/tool.json`) || bundleDirs.some((b) => onDisk(`skills/${b}/tools/${name}/tool.json`));
}

describe('the Capabilities catalog', () => {
  it('names only agents, bundles and tools that ship', () => {
    const missing: string[] = [];
    for (const cap of CAPABILITIES) {
      for (const a of cap.agents) if (!onDisk(`agents/${a}.yaml`)) missing.push(`${cap.id}: agent ${a}`);
      for (const b of cap.bundles) if (!onDisk(`skills/${b}/SKILL.md`)) missing.push(`${cap.id}: bundle ${b}`);
      for (const t of cap.tools) if (!toolExists(t)) missing.push(`${cap.id}: tool ${t}`);
    }
    expect(missing).toEqual([]);
  });
});
