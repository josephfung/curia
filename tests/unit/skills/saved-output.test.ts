import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import * as yaml from 'js-yaml';
import {
  SAVED_OUTPUT_MAX_CHARS,
  documentHeadWithPointer,
  objectHeadWithPointer,
  saveToolOutput,
  savedOutputFolder,
  savedOutputLabel,
  savedForm,
  stringHeadWithPointer,
  textSize,
} from '../../../src/skills/saved-output.js';
import { scratchSegmentForConversation } from '../../../src/agents/document-workspace.js';
import type { WorkingDocsRepo } from '../../../src/db/working-docs-repo.js';

import { priorTurnActionsFromRows } from '../../../src/dispatch/content-block-relay.js';
import type { AuditLogRow } from '../../../src/audit/audit-log-repo.js';

const logger = pino({ level: 'silent' });

describe('saved tool outputs (#2877)', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps a conversation id as one path segment', () => {
    expect(scratchSegmentForConversation('slack:C123:1700000000.0001')).toBe('slack:C123:1700000000.0001');
    expect(scratchSegmentForConversation('email:a/b/../c d')).toBe('email:a_b_.._c_d');
    expect(scratchSegmentForConversation('..')).toBe('_');
    expect(savedOutputFolder('voice:s1')).toBe('/scratch/voice:s1/tool-output/');
  });

  it('labels a call from its first identifying input, quoted, redacted and capped', () => {
    expect(savedOutputLabel('ceo-inbox-download-attachment', { attachment_id: 'att-1', filename: 'Q3 deck.pdf' })).toBe('"Q3 deck.pdf"');
    expect(savedOutputLabel('web-search', { query: `say "hi"\nnow ${'x'.repeat(100)}` })).toMatch(/^"say 'hi' now x+…"$/);
    expect(savedOutputLabel('web-search', { query: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).not.toContain('sk-ant');
    expect(savedOutputLabel('scheduler-list', {})).toBe('scheduler-list');
  });

  it('points at the line to continue from, re-reading a partial last line', () => {
    const text = Array.from({ length: 50 }, (_, i) => `row ${i + 1}`).join('\n');
    const ref = { path: '/scratch/c/tool-output/x.md', ...textSize(text) };
    const head = stringHeadWithPointer(text, ref, 20); // 'row 1\nrow 2\nrow 3\nro'
    expect(head).toContain('offset 4');
    expect(head).toContain('of 340 characters (50 lines)');
    const obj = objectHeadWithPointer(text, ref, 20);
    expect(obj.saved_output.note).toContain('offset 4');
  });

  it('saves objects as YAML so a multi-line field keeps its lines, and wraps very long lines', () => {
    const page = Array.from({ length: 30 }, (_, i) => `paragraph ${i + 1}`).join('\n');
    const form = savedForm({ status: 200, body: page }, false);
    expect(form.format).toBe('yaml');
    expect(form.text).toContain('paragraph 30');
    expect(textSize(form.text).total_lines).toBeGreaterThan(30);
    expect(form.wrappedAt).toBeUndefined();

    const minified = savedForm(`<div>${'a b '.repeat(3_000)}</div>`, true);
    expect(minified.wrappedAt).toBe(4_000);
    expect(minified.text.split('\n').every((line) => line.length <= 4_000)).toBe(true);
    expect(minified.text.replace(/\n/g, '')).toBe(`<div>${'a b '.repeat(3_000)}</div>`);
  });

  it('wraps long string leaves before dumping, so the saved YAML still parses', () => {
    const doc = { body: 'word '.repeat(3_000), items: ['x'.repeat(10) + ' ' + 'y '.repeat(3_000)] };
    const form = savedForm(doc, false);
    expect(form.wrappedAt).toBe(4_000);
    expect(form.text.split('\n').every((line) => line.length <= 4_100)).toBe(true);
    const parsed = yaml.load(form.text) as typeof doc;
    expect(parsed.body.replace(/\n/g, '')).toBe(doc.body);
    expect(parsed.items[0]!.replace(/\n/g, '')).toBe(doc.items[0]);
  });

  it('keeps lines short when a string holds tabs or CRs, which js-yaml would double-quote on one line', () => {
    const tabbed = { body: `<div>\n\t${'word\t'.repeat(3_000)}\n</div>` };
    const crlf = { body: `line one\r\n${'word '.repeat(3_000)}\r\nlast` };
    for (const doc of [tabbed, crlf]) {
      const form = savedForm(doc, false);
      expect(form.wrappedAt).toBe(4_000);
      expect(form.text.split('\n').every((line) => line.length <= 4_100)).toBe(true);
    }
    // CRLF normalizes to LF, so the YAML form survives; the tab case falls back to plain text.
    expect(savedForm(crlf, false).format).toBe('yaml');
    expect(savedForm(tabbed, false).format).toBe('text');
  });

  it('keeps the fields DraftProvenance reads on a previewed draft result', () => {
    const ref = { path: '/scratch/c/tool-output/x.md', total_chars: 100, total_lines: 1 };
    const draft = {
      draft_id: 'd1', already_exists: false, reply_to_message_id: 'm1', mailbox: 'mb', body: 'x'.repeat(50),
      moved_from: { draft_id: 'd0', mailbox: 'mb0', junk: 'z' },
    };
    const preview = objectHeadWithPointer('yaml', ref, 10, draft);
    expect(preview).toMatchObject({
      draft_id: 'd1', already_exists: false, reply_to_message_id: 'm1', mailbox: 'mb',
      moved_from: { draft_id: 'd0', mailbox: 'mb0' },
    });
    expect(preview).not.toHaveProperty('body');
    expect((preview['moved_from'] as Record<string, unknown>)['junk']).toBeUndefined();
  });

  it('keeps what the prior-turn rewrite reads off a previewed delegate result', () => {
    const ref = { path: '/scratch/c/tool-output/x.md', total_chars: 100_000, total_lines: 10 };
    const answer = `Headline.\n${'detail '.repeat(20_000)}\nConclusion.`;
    const delegate = {
      agent: 'research', response: answer, sent: ['mail to ann'], draft_emails: [{ body: 'x'.repeat(5_000) }],
      next_step: 'n'.repeat(5_000), possibly_succeeded: true,
    };
    const preview = objectHeadWithPointer('yaml', ref, 10, delegate, 200_000);
    const rowOf = (data: unknown): AuditLogRow => ({
      id: 'r', timestamp: new Date(0), eventType: 'tool.result', sourceLayer: 'execution', sourceId: 'coordinator',
      conversationId: 'c', taskId: null, parentEventId: 'p', payload: { toolName: 'delegate', result: { success: true, data } },
      action: null, outcome: 'success', targetType: null, targetId: null, initiatorType: null, initiatorId: null, entryHash: null,
    });
    const from = (data: unknown) => {
      const actions = priorTurnActionsFromRows([rowOf(data)]);
      if (actions.status !== 'read') throw new Error('expected a read account');
      return actions.calls[0]!;
    };
    const previewed = from(preview);
    expect(previewed).toMatchObject({ agent: 'research', outcome: 'unknown', notSent: 'draft', sent: ['mail to ann'] });
    expect(previewed.excerpt).toContain('Headline.');
    expect(previewed.excerpt).toContain('Conclusion.');
    // Same account as the full result gives.
    const full = from(delegate);
    expect({ ...previewed, excerpt: '' }).toEqual({ ...full, excerpt: '' });
    expect(JSON.stringify(preview).length).toBeLessThan(10_000);
    // A fact-only result (no answer text) keeps its flags too.
    expect(from(objectHeadWithPointer('yaml', ref, 10, { agent: 'a', failed: true, reason: 'declined' }, 200_000)))
      .toMatchObject({ agent: 'a', outcome: 'failed' });
    // A declined delegation with a long finished work product keeps it, clipped, like the full result.
    const declined = { agent: 'writer', declined: true, work_product: `Start.\n${'draft '.repeat(10_000)}\nEnd.` };
    const declinedPreview = objectHeadWithPointer('yaml', ref, 10, declined, 200_000);
    expect(from(declinedPreview)).toMatchObject({ agent: 'writer', outcome: from(declined).outcome });
    expect(JSON.stringify(declinedPreview)).toContain('Start.');
    expect(JSON.stringify(declinedPreview)).toContain('End.');
    expect(JSON.stringify(declinedPreview).length).toBeLessThan(10_000);
  });

  it('words the preview note by the saved format, and bounds the head by encoded size', () => {
    const ref = { path: '/scratch/c/tool-output/x.md', total_chars: 100_000, total_lines: 10 };
    expect(objectHeadWithPointer('abc', ref, 10, undefined, undefined, 'text').saved_output.note).toContain('plain text');
    expect(objectHeadWithPointer('abc', ref, 10).saved_output.note).toContain('YAML');
    const quoted = '"'.repeat(5_000);
    const preview = objectHeadWithPointer(quoted, ref, 5_000, undefined, 6_000);
    expect(JSON.stringify(preview).length).toBeLessThanOrEqual(6_000);
    const doc = documentHeadWithPointer({ path: '/p.md', body: `${quoted}\nx`, total_lines: 2 }, undefined, 5_000, 6_000);
    expect(JSON.stringify(doc).length).toBeLessThanOrEqual(6_000);
  });

  it('bounds a widened doc-read head by its JSON-encoded size', () => {
    const quoted = '"'.repeat(2_000); // each quote encodes to two characters
    const result = documentHeadWithPointer({ path: '/p.md', body: quoted, total_lines: 1 }, undefined, 100, 1_000) as { head: string };
    expect(JSON.stringify(result.head).length).toBeLessThanOrEqual(900);
    expect(result.head.length).toBeGreaterThan(0);
  });

  it('never cuts a surrogate pair, in a head or a wrapped line', () => {
    const ref = { path: '/scratch/c/tool-output/x.md', total_chars: 100, total_lines: 1 };
    // Boundary at 5 falls between the two halves of the emoji at index 4.
    const head = stringHeadWithPointer('abcd😀tail', ref, 5);
    expect(head.startsWith('abcd\n\n[Showing the first 4 of')).toBe(true);
    expect(objectHeadWithPointer('abcd😀tail', ref, 5).head).toBe('abcd');
    const wrapped = savedForm('😀'.repeat(4_000), true).text.split('\n');
    expect(wrapped.length).toBe(2);
    expect(wrapped.every((line) => !/[\ud800-\udbff]$/.test(line) && !/^[\udc00-\udfff]/.test(line))).toBe(true);
    expect(wrapped.join('')).toBe('😀'.repeat(4_000));
  });

  it('a doc-read of one line longer than the head still advances', () => {
    const long = 'w '.repeat(300); // 600 chars on one line, then more lines
    const first = documentHeadWithPointer({ path: '/p.md', body: `${long}\nnext line`, total_lines: 2 }, undefined, 100, 1_000) as {
      head: string; document_pointer: { next_offset?: number };
    };
    // The wider cut holds both lines whole: nothing remains, so no cursor is offered.
    expect(first.head).toBe(`${long}\nnext line`);
    expect(first.document_pointer.next_offset).toBeUndefined();
    const tooLong = documentHeadWithPointer({ path: '/p.md', content: long, total_lines: 5 }, 3, 100, 200) as {
      head: string; document_pointer: { next_offset: number; note: string };
    };
    expect(tooLong.head).toHaveLength(178); // maxLength less the pointer room and the JSON quotes
    expect(tooLong.document_pointer.next_offset).toBe(4);
    expect(tooLong.document_pointer.note).toContain('very long line');
    // The widened head holds the whole text (one long last line): the cursor goes past it.
    const whole = documentHeadWithPointer({ path: '/p.md', content: long, total_lines: 5 }, 3, 100, 1_000) as {
      head: string; document_pointer: { next_offset: number };
    };
    expect(whole.head).toBe(long);
    expect(whole.document_pointer.next_offset).toBe(4);
    const wholeBody = documentHeadWithPointer(
      { path: '/p.md', body: long, total_lines: 1, version: 7, section_versions: { a: 2 }, type: 'note' }, undefined, 100, 1_000,
    ) as { document_pointer: { next_offset?: number }; version: number; section_versions: unknown; type: string };
    // Nothing remains to continue from, and the version doc-write needs survives the preview.
    expect(wholeBody.document_pointer.next_offset).toBeUndefined();
    expect(wholeBody).toMatchObject({ version: 7, section_versions: { a: 2 }, type: 'note' });
  });

  it('caps the saved copy and says so', async () => {
    const create = vi.fn(async () => ({}));
    const body = 'a b '.repeat(SAVED_OUTPUT_MAX_CHARS / 4 + 10);
    const ref = await saveToolOutput({
      repo: { create } as unknown as WorkingDocsRepo, conversationId: 'c', toolName: 't', input: {}, saved: { text: body, format: 'text' }, logger,
    });
    const saved = (create.mock.calls[0] as unknown as [{ body: string }])[0].body;
    expect(saved.length).toBeLessThan(SAVED_OUTPUT_MAX_CHARS + 100);
    expect(saved).toMatch(/\[saved copy cut at 5000000 characters of \d+\]$/);
    expect(ref).toMatchObject({ total_chars: body.length, saved_chars: SAVED_OUTPUT_MAX_CHARS });
    expect(stringHeadWithPointer(body, ref, 100)).toContain('The saved copy holds only the first 5000000 characters.');
    expect(create.mock.calls[0]).toEqual([expect.objectContaining({ skipLinks: true })]);
  });

  it('rejects on timeout and logs a write that fails after it', async () => {
    vi.useFakeTimers();
    let fail: (err: Error) => void = () => {};
    const create = vi.fn(() => new Promise((_, reject) => { fail = reject; }));
    const warn = vi.fn();
    const pending = saveToolOutput({
      repo: { create } as unknown as WorkingDocsRepo, conversationId: 'c', toolName: 't', input: {}, saved: { text: 'x', format: 'text' },
      logger: { warn } as unknown as typeof logger,
    }, 500);
    const outcome = expect(pending).rejects.toThrow(/timed out after 500 ms/);
    await vi.advanceTimersByTimeAsync(500);
    await outcome;
    fail(new Error('late'));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ toolName: 't' }), expect.stringContaining('after the save timed out')));
  });
});
