// skills/play-suggestions/tools/plays-catalog/handler.ts
//
// Read-only access to the playbook (#2875): the plays/*.md files that ship in the image and
// are published on meetcuria.com/playbook. `list` returns every play's front matter; `read`
// returns one play in full, including its prompt and its `adapt` guidance. `list` leaves out
// plays whose `needs` aren't connected, so nothing that can't run is ever offered.
//
// The files are read on every call. They change only with a deploy, there are under a hundred,
// and reading fresh means nothing can go stale. Format: plays/README.md.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';

// The handler runs from source under tsx in the image too (/app/skills/...), so the repo-root
// plays/ folder is always four levels up.
const DEFAULT_PLAYS_DIR = path.resolve(import.meta.dirname, '../../../../plays');

const CONNECTIONS = ['mailbox', 'calendar'] as const;
type Connection = (typeof CONNECTIONS)[number];

export interface PlaySummary {
  slug: string;
  title: string;
  category: string;
  when: string;
  summary: string;
  /** What must be connected; empty when the play needs nothing. */
  needs: Connection[];
  helpful_when?: string;
  tags: string[];
  built_in: boolean;
}

export interface Play extends PlaySummary {
  adapt?: string;
  prompt: string;
}

/** Flat `key: value` front matter, parsed the same way as tests/unit/plays.test.ts and the website. */
export function parsePlay(slug: string, raw: string): Play {
  const text = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${slug}.md: no front matter`);
  const data: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const at = line.indexOf(': ');
    if (at === -1) continue;
    data[line.slice(0, at).trim()] = unquote(line.slice(at + 2).trim());
  }
  const list = (value: string | undefined): string[] =>
    (value ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  const needs = list(data.needs).filter((n): n is Connection => (CONNECTIONS as readonly string[]).includes(n));
  return {
    slug,
    title: data.title ?? slug,
    category: data.category ?? '',
    when: data.when ?? '',
    summary: data.summary ?? '',
    needs,
    ...(data.helpful_when ? { helpful_when: data.helpful_when } : {}),
    tags: list(data.tags),
    built_in: data.built_in === 'true',
    ...(data.adapt ? { adapt: data.adapt } : {}),
    prompt: match[2]!.trim(),
  };
}

function unquote(value: string): string {
  const first = value[0];
  if (value.length >= 2 && (first === '"' || first === "'") && value.at(-1) === first) return value.slice(1, -1);
  return value;
}

/**
 * What the principal has connected. The calendar comes with the principal mailbox's connection,
 * so one mailbox means both. Fails closed: with no directory, or an unreadable one, nothing counts
 * as connected, so list offers only plays that need nothing rather than ones that can't run.
 */
async function connectedNow(ctx: ToolContext): Promise<Connection[]> {
  if (!ctx.mailboxDirectory) return [];
  try {
    return (await ctx.mailboxDirectory.list()).length > 0 ? ['mailbox', 'calendar'] : [];
  } catch (err) {
    ctx.log.warn({ err }, 'plays-catalog: mailbox directory unreadable — listing only plays that need nothing');
    return [];
  }
}

export class PlaysCatalogHandler implements ToolHandler {
  constructor(private readonly playsDir: string = DEFAULT_PLAYS_DIR) {}

  async execute(ctx: ToolContext): Promise<ToolResult> {
    const action = ctx.input.action ?? 'list';
    if (action !== 'list' && action !== 'read') {
      return { success: false, error: `action must be "list" or "read", got ${JSON.stringify(action)}` };
    }

    let plays: Play[];
    try {
      plays = await this.load();
    } catch (err) {
      // The folder ships in the image; missing means a broken build, not an empty playbook.
      ctx.log.error({ err, playsDir: this.playsDir }, 'plays-catalog: could not read the playbook');
      return { success: false, error: `Could not read the playbook: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (action === 'read') {
      const slug = ctx.input.slug;
      if (typeof slug !== 'string' || slug.trim() === '') {
        return { success: false, error: 'read needs the play\'s slug (from list)' };
      }
      const play = plays.find((p) => p.slug === slug.trim());
      if (!play) return { success: false, error: `No play with slug "${slug}". Call list for the slugs.` };
      return { success: true, data: play };
    }

    const connected = await connectedNow(ctx);
    const tag = typeof ctx.input.tag === 'string' && ctx.input.tag.trim() !== '' ? ctx.input.tag.trim().toLowerCase() : undefined;

    const matching = plays
      .filter((p) => tag === undefined || p.tags.some((t) => t.toLowerCase() === tag))
      .filter((p) => p.needs.every((n) => connected.includes(n)))
      .map(({ adapt: _adapt, prompt: _prompt, ...summary }) => summary);
    return { success: true, data: { plays: matching, count: matching.length, connected } };
  }

  private async load(): Promise<Play[]> {
    const files = (await fs.readdir(this.playsDir))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .sort();
    return Promise.all(files.map(async (file) =>
      parsePlay(file.slice(0, -'.md'.length), await fs.readFile(path.join(this.playsDir, file), 'utf8'))));
  }
}
