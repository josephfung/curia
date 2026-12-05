import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Plays (plays/*.md) are copyable prompts published on meetcuria.com/playbook. The website
// fetches this folder at build time, so a malformed play would break the next site deploy.
// This test catches it in the curia PR instead. Format and prompt rules: plays/README.md.

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const PLAYS_DIR = join(REPO_ROOT, 'plays');

const CATEGORIES = ['briefings', 'email', 'calendar', 'people', 'travel', 'projects', 'finance', 'research', 'health'];
const FIELDS = ['title', 'category', 'when', 'icon', 'order', 'summary'];
const STRING_FIELDS = ['title', 'when', 'icon', 'summary'];
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// Prompts must read naturally pasted into any agent, carry no personal details, and direct the
// action outright (Curia's autonomy settings decide what needs approval, not the prompt).
const FORBIDDEN: RegExp[] = [
  /@[a-z]/i, // agent mentions and email addresses
  /\+?\d[\d\s().-]{8,}\d/, // phone numbers
  /\b[a-z]+-(list|create|get|update|cancel|report|search)\b/i, // Curia tool names
  /\/(projects|shared|scratch|meetings)\//i, // Curia document paths
  /\b(gmail|google calendar|outlook|slack|notion|hubspot|salesforce|quickbooks)\b/i, // integration names
  /ask me (first|before)/i,
  /without (asking )?me\b/i,
  /don't (send|change|do) anything/i,
  /\bI approve\b/i,
  /\bapprove it\b/i,
  /\bone click\b/i, // assumes an approval UI other agents don't have
];

interface Play {
  slug: string;
  data: Record<string, unknown>;
  body: string;
}

function parseFrontMatter(file: string, text: string): { data: Record<string, unknown>; body: string } {
  const raw = text.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error(`${file}: no front matter`);
  const data: Record<string, unknown> = {};
  for (const line of match[1]!.split('\n')) {
    const at = line.indexOf(': ');
    if (at === -1) continue;
    const key = line.slice(0, at).trim();
    const value = unquote(line.slice(at + 2).trim());
    data[key] = key === 'order' ? Number(value) : value;
  }
  return { data, body: match[2]! };
}

function unquote(value: string): string {
  const first = value[0];
  if (value.length >= 2 && (first === '"' || first === "'") && value.at(-1) === first) return value.slice(1, -1);
  return value;
}

function loadPlays(): Play[] {
  if (!existsSync(PLAYS_DIR)) return [];
  return readdirSync(PLAYS_DIR)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort()
    .map((file) => ({
      slug: file.slice(0, -'.md'.length),
      ...parseFrontMatter(file, readFileSync(join(PLAYS_DIR, file), 'utf8')),
    }));
}

const plays = loadPlays();
const named = plays.map((p) => [p.slug, p] as const);

// The website parses front matter the same flat way (src/playbook/parsePlay.js in
// curia-website). If this check used a stricter parser, a value the site shows fine could
// fail here, or the reverse.
describe('play front matter parsing', () => {
  const parse = (lines: string) => parseFrontMatter('x.md', `---\n${lines}\n---\nPrompt.\n`).data;

  it('keeps everything after the first colon-space in a value', () => {
    expect(parse('summary: Pre-mortem: the strongest case')).toEqual({ summary: 'Pre-mortem: the strongest case' });
  });

  it('keeps a # in a value', () => {
    expect(parse('summary: Q3 #1 priority')).toEqual({ summary: 'Q3 #1 priority' });
  });

  it('keeps a number-like title as text', () => {
    expect(parse('title: 2026')).toEqual({ title: '2026' });
  });

  it('reads order as a number and strips matching quotes', () => {
    expect(parse("order: 10\ntitle: '1:1 agenda'")).toEqual({ order: 10, title: '1:1 agenda' });
  });
});

describe('plays (plays/*.md)', () => {
  it('has at least one play', () => {
    expect(plays.length).toBeGreaterThan(0);
  });

  it.each(named)('%s has a kebab-case slug', (_s, p) => {
    expect(p.slug).toMatch(KEBAB);
  });

  it.each(named)('%s has every field, and no others', (_s, p) => {
    expect(Object.keys(p.data).sort()).toEqual([...FIELDS].sort());
  });

  it.each(named)('%s uses a known category', (_s, p) => {
    expect(CATEGORIES).toContain(p.data.category);
  });

  it.each(named)('%s has an integer order', (_s, p) => {
    expect(Number.isInteger(p.data.order)).toBe(true);
  });

  it.each(named)('%s has non-empty single-line text fields', (_s, p) => {
    for (const field of STRING_FIELDS) {
      const value = p.data[field];
      expect(typeof value, field).toBe('string');
      expect((value as string).trim().length, field).toBeGreaterThan(0);
      expect(value as string, field).not.toContain('\n');
    }
  });

  it.each(named)('%s has a kebab-case icon name', (_s, p) => {
    expect(p.data.icon).toMatch(KEBAB);
  });

  it.each(named)('%s summary has no trailing full stop', (_s, p) => {
    expect(p.data.summary).not.toMatch(/\.$/);
  });

  // The spec aims for 80–200 words; the hard bounds here are looser so one slightly
  // short or long prompt doesn't fail the build.
  it.each(named)('%s has a prompt of 60–250 words', (_s, p) => {
    const words = p.body.trim().split(/\s+/).length;
    expect(words).toBeGreaterThanOrEqual(60);
    expect(words).toBeLessThanOrEqual(250);
  });

  it.each(named)('%s prompt is portable and directs the action', (_s, p) => {
    for (const re of FORBIDDEN) expect(p.body, String(re)).not.toMatch(re);
  });

  it('has unique titles', () => {
    const titles = plays.map((p) => p.data.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('has unique order values within each category', () => {
    const seen = new Set<string>();
    for (const p of plays) {
      const key = `${String(p.data.category)}:${String(p.data.order)}`;
      expect(seen.has(key), `${p.slug} repeats ${key}`).toBe(false);
      seen.add(key);
    }
  });
});
