import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';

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
];

interface Play {
  slug: string;
  data: Record<string, unknown>;
  body: string;
}

function loadPlays(): Play[] {
  if (!existsSync(PLAYS_DIR)) return [];
  return readdirSync(PLAYS_DIR)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort()
    .map((file) => {
      const raw = readFileSync(join(PLAYS_DIR, file), 'utf8').replace(/\r\n/g, '\n');
      const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
      if (!match) throw new Error(`${file}: no front matter`);
      return {
        slug: file.slice(0, -'.md'.length),
        data: yaml.load(match[1]) as Record<string, unknown>,
        body: match[2],
      };
    });
}

const plays = loadPlays();
const named = plays.map((p) => [p.slug, p] as const);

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
