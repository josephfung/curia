import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { DocReadHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { WorkingDocsRepo, WorkingDocRow } from '../../../../src/db/working-docs-repo.js';

const silentLog = pino({ level: 'silent' });

function makeDoc(overrides: Partial<WorkingDocRow> = {}): WorkingDocRow {
  return {
    id: 'doc-1',
    path: '/projects/x/brief.md',
    type: 'project-brief',
    frontmatter: { title: 'Brief' },
    body: '## Goal\n\nReview follows.\n',
    version: 2,
    sectionVersions: { Goal: 1 },
    byteSize: 100,
    taskId: null,
    conversationId: null,
    agentId: null,
    createdAt: '2026-06-28T10:00:00.000Z',
    updatedAt: '2026-06-28T11:00:00.000Z',
    archivedAt: null,
    ...overrides,
  };
}

function makeRepo(overrides: Partial<WorkingDocsRepo> = {}): WorkingDocsRepo {
  return {
    read: vi.fn().mockResolvedValue(makeDoc()),
    toOkf: vi.fn().mockReturnValue('---\ntype: project-brief\n---\nbody'),
    ...overrides,
  } as unknown as WorkingDocsRepo;
}

function makeCtx(input: Record<string, unknown>, workingDocs?: WorkingDocsRepo | null): ToolContext {
  return {
    input,
    log: silentLog,
    timezone: 'America/Toronto',
    workingDocs: workingDocs === null ? undefined : (workingDocs ?? makeRepo()),
  } as unknown as ToolContext;
}

describe('DocReadHandler', () => {
  it('requires path', async () => {
    const result = await new DocReadHandler().execute(makeCtx({}));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/path/i);
  });

  it('returns found:false when the document is missing', async () => {
    const repo = makeRepo({ read: vi.fn().mockResolvedValue(null) });
    const result = await new DocReadHandler().execute(makeCtx({ path: '/missing.md' }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { found: boolean };
      expect(data.found).toBe(false);
    }
  });

  it('returns full body and okf when no section is requested', async () => {
    const result = await new DocReadHandler().execute(makeCtx({ path: '/projects/x/brief.md' }));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { found: boolean; body?: string; okf?: string; displayTimezone?: string };
      expect(data.found).toBe(true);
      expect(data.body).toContain('Review follows');
      expect(data.okf).toBeTruthy();
      expect(data.displayTimezone).toBeTruthy();
    }
  });

  it('returns section content when section is requested', async () => {
    const result = await new DocReadHandler().execute(makeCtx({
      path: '/projects/x/brief.md',
      section: 'Goal',
    }));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { section?: string; content?: string; section_found?: boolean };
      expect(data.section).toBe('Goal');
      expect(data.content).toContain('Review follows');
      expect(data.section_found).toBe(true);
    }
  });

  it('returns section_found:true for an existing empty section', async () => {
    const repo = makeRepo({
      read: vi.fn().mockResolvedValue(makeDoc({ body: '## Goal\n\n## Notes\n\nfilled\n' })),
    });
    const result = await new DocReadHandler().execute(makeCtx({
      path: '/projects/x/brief.md',
      section: 'Goal',
    }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { section_found?: boolean; content?: string };
      expect(data.section_found).toBe(true);
      expect(data.content).toBe('');
    }
  });

  describe('line ranges (#2877)', () => {
    const body = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
    const repo = () => makeRepo({ read: vi.fn().mockResolvedValue(makeDoc({ body })) });
    type RangeData = { content?: string; total_lines?: number; next_offset?: number | null; body?: string };

    it('returns the requested lines with total_lines and next_offset', async () => {
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 3, limit: 2 }, repo()));
      expect(result.success).toBe(true);
      if (result.success) {
        const data = result.data as RangeData;
        expect(data).toMatchObject({ content: 'line 3\nline 4', total_lines: 10, next_offset: 5 });
        expect(data.body).toBeUndefined();
      }
    });

    it('reads to the end with offset alone and reports next_offset null', async () => {
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 9 }, repo()));
      if (!result.success) throw new Error(result.error);
      expect(result.data).toMatchObject({ content: 'line 9\nline 10', next_offset: null });
    });

    it('returns empty content past the end', async () => {
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 50, limit: 5 }, repo()));
      if (!result.success) throw new Error(result.error);
      expect(result.data).toMatchObject({ content: '', total_lines: 10, next_offset: null });
    });

    it('cuts a page at the character cap and continues from the next unread line', async () => {
      const long = Array.from({ length: 5 }, (_, i) => 'xyzwv'[i]!.repeat(10_000)).join('\n');
      const r = { read: vi.fn().mockResolvedValue(makeDoc({ body: long })) };
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 1 }, makeRepo(r)));
      if (!result.success) throw new Error(result.error);
      const data = result.data as RangeData;
      expect(data.content).toBe([0, 1, 2].map(i => 'xyzwv'[i]!.repeat(10_000)).join('\n'));
      expect(data.next_offset).toBe(4);
    });

    it('reads a 70,000-character line to the end over several calls, with an emoji at each cut', async () => {
      // A 32,000-unit page would end inside an emoji at each of these, so it backs up one unit:
      // pages end at 31,999 and 63,998.
      const chars = Array.from({ length: 70_000 }, (_, i) => String.fromCharCode(97 + (i % 26)));
      for (const at of [31_999, 63_998]) chars.splice(at, 2, ...'😀'.split(''));
      const huge = chars.join('');
      const r = { read: vi.fn().mockResolvedValue(makeDoc({ body: `${huge}\nnext` })) };
      type LongData = RangeData & { line_truncated?: boolean; next_char_offset?: number };

      let offset = 1;
      let charOffset: number | undefined;
      let assembled = '';
      let pages = 0;
      for (; pages < 10; pages++) {
        const result = await new DocReadHandler().execute(
          makeCtx({ path: '/p.md', limit: 1, offset, ...(charOffset === undefined ? {} : { char_offset: charOffset }) }, makeRepo(r)),
        );
        if (!result.success) throw new Error(result.error);
        const data = result.data as LongData;
        expect(data.content!.length).toBeLessThanOrEqual(32_000);
        assembled += data.content;
        if (!data.line_truncated) {
          expect(data.next_offset).toBe(2);
          break;
        }
        expect(data.next_offset).toBe(1);
        offset = data.next_offset!;
        charOffset = data.next_char_offset;
      }
      expect(pages).toBe(2);
      expect(assembled).toBe(huge);
    });

    it('moves on to the next line once an oversized first line is fully read', async () => {
      const r = { read: vi.fn().mockResolvedValue(makeDoc({ body: `${'x'.repeat(40_000)}\nnext` })) };
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 1, char_offset: 32_000 }, makeRepo(r)));
      if (!result.success) throw new Error(result.error);
      expect(result.data).toMatchObject({ content: 'x'.repeat(8000) + '\nnext', next_offset: null });
    });

    it('redacts a credential that sits across a page cut or behind a char_offset', async () => {
      const key = 'sk-ant-api03-' + 'A'.repeat(40);
      // The key starts 10 characters before the 32,000-character cut.
      const body = 'x'.repeat(31_990) + key + 'y'.repeat(100);
      const r = { read: vi.fn().mockResolvedValue(makeDoc({ body })) };
      const first = await new DocReadHandler().execute(makeCtx({ path: '/p.md', limit: 1 }, makeRepo(r)));
      if (!first.success) throw new Error(first.error);
      const page1 = first.data as { content: string; next_char_offset: number };
      expect(page1.content).not.toContain('sk-ant');
      expect(page1.content).toContain('[REDACTED]');
      // A caller starting partway into the key cannot drop the prefix the pattern keys on.
      const second = await new DocReadHandler().execute(
        makeCtx({ path: '/p.md', limit: 1, char_offset: 31_995 }, makeRepo(r)),
      );
      if (!second.success) throw new Error(second.error);
      expect((second.data as { content: string }).content).not.toContain('AAAAAAAA');
    });

    it('suppresses what a full read suppresses: a multiline block, tag characters, a credential hidden in markup', async () => {
      const tagChars = [...'hidden'].map(c => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
      const key = 'sk-ant-api03-' + 'A'.repeat(40);
      const body = [
        'before',
        '<system>',
        'secret instruction',
        'more instruction',
        '</system>',
        `tag${tagChars}chars`,
        `sk-ant-<b>api03-</b>${'A'.repeat(40)}`,
        `plain ${key}`,
        'after',
      ].join('\n');
      const r = { read: vi.fn().mockResolvedValue(makeDoc({ body })) };
      // A range starting inside the block still has the whole body sanitized first.
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset: 3, limit: 6 }, makeRepo(r)));
      if (!result.success) throw new Error(result.error);
      const { content } = result.data as { content: string };
      expect(content).not.toContain('instruction');
      expect(content).not.toContain(tagChars);
      expect(content).not.toContain('AAAAAAAA');
      expect(content).toContain('after');
    });

    it('rejects a negative or non-integer char_offset', async () => {
      for (const char_offset of [-1, 1.5, '2']) {
        const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', char_offset }, repo()));
        expect(result.success).toBe(false);
      }
    });

    it('rejects section together with offset/limit', async () => {
      const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', section: 'Goal', limit: 5 }, repo()));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/section or offset\/limit/);
    });

    it('rejects a non-positive or non-integer offset', async () => {
      for (const offset of [0, 1.5, '2']) {
        const result = await new DocReadHandler().execute(makeCtx({ path: '/p.md', offset }, repo()));
        expect(result.success).toBe(false);
      }
    });
  });
});
