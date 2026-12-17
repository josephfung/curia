// skills/play-suggestions/tools/plays-catalog/handler.test.ts
//
// The repo's real plays/ folder for the wiring (every play listed, with its needs), and a
// small fixture folder for the filters, so the cases don't move when plays are edited.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { PlaysCatalogHandler, type Play, type PlaySummary } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';

const MAILBOX = { list: async () => [{ id: 'm1' }] };

function ctx(input: Record<string, unknown>, mailboxDirectory: unknown = MAILBOX): ToolContext {
  return { input, log: pino({ level: 'silent' }), mailboxDirectory } as unknown as ToolContext;
}

function play(fields: Record<string, string>, body = 'Do the thing.'): string {
  return `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${body}\n`;
}

const REPO_PLAYS = path.resolve(import.meta.dirname, '../../../../plays');

describe('plays-catalog on the shipped playbook', () => {
  it('lists every play with its needs, and no prompts', async () => {
    const files = fs.readdirSync(REPO_PLAYS).filter((f) => f.endsWith('.md') && f !== 'README.md');
    const result = await new PlaysCatalogHandler().execute(ctx({}));
    expect(result.success).toBe(true);
    if (!result.success) return;
    const { plays, count } = result.data as { plays: PlaySummary[]; count: number };
    expect(count).toBe(files.length);
    expect(plays.find((p) => p.slug === 'receipt-filing')).toMatchObject({ needs: ['mailbox'], built_in: false });
    expect(plays.find((p) => p.slug === 'deep-dive')?.needs).toEqual([]);
    expect(plays.every((p) => !('prompt' in p))).toBe(true);
  });
});

describe('plays-catalog', () => {
  let dir: string;
  const handler = () => new PlaysCatalogHandler(dir);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plays-'));
    const base = { category: 'email', when: 'Daily', icon: 'mail', order: '10', summary: 'S' };
    fs.writeFileSync(path.join(dir, 'a.md'), play({ ...base, title: 'A', needs: 'mailbox', tags: 'basics, voice', adapt: 'Keep the time' }, 'Prompt A.'));
    fs.writeFileSync(path.join(dir, 'b.md'), play({ ...base, title: 'B', needs: 'mailbox, calendar', tags: 'Advanced' }));
    fs.writeFileSync(path.join(dir, 'c.md'), play({ ...base, title: 'C', needs: 'none', helpful_when: 'You need it', built_in: 'true' }));
    fs.writeFileSync(path.join(dir, 'README.md'), '# not a play\n');
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const slugs = async (input: Record<string, unknown>, directory?: unknown) => {
    const result = await handler().execute(ctx(input, directory === undefined ? MAILBOX : directory));
    if (!result.success) throw new Error(result.error);
    return (result.data as { plays: PlaySummary[] }).plays.map((p) => p.slug);
  };

  it('skips the README', async () => {
    expect(await slugs({})).toEqual(['a', 'b', 'c']);
  });

  it('filters by tag, ignoring case', async () => {
    expect(await slugs({ tag: 'basics' })).toEqual(['a']);
    expect(await slugs({ tag: 'advanced' })).toEqual(['b']);
  });

  it('offers every play once a mailbox, and with it the calendar, is connected', async () => {
    const result = await handler().execute(ctx({}));
    expect(result.success && (result.data as { connected: string[] }).connected).toEqual(['mailbox', 'calendar']);
    expect(await slugs({})).toEqual(['a', 'b', 'c']);
  });

  // Fails closed: a play that can't run is never offered.
  it.each([
    ['no mailbox connected', { list: async () => [] }],
    ['no mailbox directory', null],
    ['an unreadable directory', { list: async () => { throw new Error('db down'); } }],
  ])('offers only plays that need nothing with %s', async (_label, directory) => {
    expect(await slugs({}, directory)).toEqual(['c']);
  });

  it('reads one play in full', async () => {
    const result = await handler().execute(ctx({ action: 'read', slug: 'a' }));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data as Play).toMatchObject({
      slug: 'a', needs: ['mailbox'], tags: ['basics', 'voice'], adapt: 'Keep the time', prompt: 'Prompt A.',
    });
  });

  it('names the miss on an unknown slug', async () => {
    const result = await handler().execute(ctx({ action: 'read', slug: 'nope' }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/No play with slug "nope"/);
  });

  it('fails loudly when the playbook folder is missing', async () => {
    const result = await new PlaysCatalogHandler(path.join(dir, 'missing')).execute(ctx({}));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/Could not read the playbook/);
  });
});
