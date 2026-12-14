// Input order in tool manifests (#2475, #2325): required inputs first, optional ones after,
// and `mailbox` last on ceo-inbox and calendar tools.
//
// Some providers constrain tool-call decoding to the declared property order: an optional
// input can be skipped but not reordered, so once the model writes a later key, every
// earlier optional key is locked out and silently missing (Morph and Wafer dropped
// doc-write's `content` in prod, 2026-10-26/27). A required input that follows an optional
// one invites exactly that. Put the main payload (`body`, `content`, `message`) right after
// the required inputs, then optional metadata.
//
// Covers every tool.json under skills/. A justified exception goes in ALLOWED with a
// one-line reason.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SKILLS_DIR = path.resolve(import.meta.dirname, '../../../skills');

/** Tool name → why an optional input may precede a required one. Empty since #2325. */
const ALLOWED: Record<string, string> = {};

/** "string? (...)", "string[]? (...)", "object[]? (...)" mark an optional input. */
function isOptional(spec: unknown): boolean {
  return typeof spec === 'string' && /^[^\s(]*\?(\s|$)/.test(spec);
}

type Manifest = { name: string; relative: string; inputs: Array<[string, unknown]> };

/** Every tool.json in both layouts: skills/<tool>/ and skills/<bundle>/tools/<tool>/. */
function manifests(): Manifest[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const flat = path.join(SKILLS_DIR, entry.name, 'tool.json');
    if (fs.existsSync(flat)) files.push(flat);
    const toolsDir = path.join(SKILLS_DIR, entry.name, 'tools');
    if (!fs.existsSync(toolsDir)) continue;
    for (const tool of fs.readdirSync(toolsDir, { withFileTypes: true })) {
      const file = path.join(toolsDir, tool.name, 'tool.json');
      if (tool.isDirectory() && fs.existsSync(file)) files.push(file);
    }
  }
  return files.map((file) => {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as { name: string; inputs?: Record<string, unknown> };
    return { name: json.name, relative: path.relative(SKILLS_DIR, file), inputs: Object.entries(json.inputs ?? {}) };
  });
}

/** Name of the first required input that follows an optional one, or null. */
function firstMisplacedRequired(inputs: Array<[string, unknown]>): string | null {
  let seenOptional = false;
  for (const [key, spec] of inputs) {
    if (isOptional(spec)) seenOptional = true;
    else if (seenOptional) return key;
  }
  return null;
}

describe('firstMisplacedRequired', () => {
  it('flags a required input declared after an optional one', () => {
    // email-send before #2325: a dropped `cc` sent the email without it.
    const bad = Object.entries({
      to: 'string (contact ID)',
      cc: 'string? (comma-separated contact IDs)',
      subject: 'string',
      body: 'string',
    });
    expect(firstMisplacedRequired(bad)).toBe('subject');
  });

  it('accepts required inputs first and recognises union and array optionals', () => {
    const good = Object.entries({
      done: 'number',
      next: 'string',
      cursor: 'string|object|null? (opaque resume position)',
      accumulator: 'object[]|object?',
      tags: 'string[]?',
    });
    expect(firstMisplacedRequired(good)).toBeNull();
  });
});

describe('tool manifest input order', () => {
  const all = manifests();

  it('finds manifests in both layouts', () => {
    // A broken walk returning [] would make every check below vacuous.
    expect(all.length).toBeGreaterThan(100);
    expect(all.some((m) => m.relative.includes(`${path.sep}tools${path.sep}`))).toBe(true);
    expect(all.some((m) => !m.relative.includes(`${path.sep}tools${path.sep}`))).toBe(true);
  });

  it.each(all.filter((m) => !(m.name in ALLOWED)).map((m) => [m.name, m] as const))(
    '%s lists required inputs before optional ones',
    (_name, m) => {
      expect(firstMisplacedRequired(m.inputs), `${m.relative}: move required inputs ahead of optional ones`).toBeNull();
    },
  );

  it('allowlists only tools that exist and are still out of order', () => {
    for (const name of Object.keys(ALLOWED)) {
      const m = all.find((x) => x.name === name);
      expect(m, `ALLOWED names unknown tool ${name}`).toBeDefined();
      expect(firstMisplacedRequired(m!.inputs), `${name} is in order now; drop it from ALLOWED`).not.toBeNull();
    }
  });

  it('leads doc-write with path, mode, content, type, body', () => {
    // Every field after path and mode is optional, so the generic lint cannot see this order:
    // `body` before `type` can make create save an empty document, and `content` after other
    // optionals gets dropped by providers that decode in declared order.
    const docWrite = all.find((m) => m.name === 'doc-write');
    expect(docWrite).toBeDefined();
    expect(docWrite!.inputs.slice(0, 5).map(([k]) => k)).toEqual(['path', 'mode', 'content', 'type', 'body']);
  });

  it('puts mailbox last on every ceo-inbox and calendar tool, as an optional input', () => {
    for (const m of all.filter((x) => x.name.startsWith('ceo-inbox-') || x.name.startsWith('calendar-'))) {
      const keys = m.inputs.map(([k]) => k);
      expect(keys.at(-1), `${m.name} must end with mailbox`).toBe('mailbox');
      expect(isOptional(m.inputs.at(-1)![1]), `${m.name}: mailbox must be optional`).toBe(true);
    }
  });
});
