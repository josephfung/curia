import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CeoInboxReadHandler } from './handler.js';
import { clearFolderCache } from '../../../_shared/ceo-nylas-client.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { sanitizeObjectOutput } from '../../../../src/skills/sanitize.js';
import { stubPrincipalMailboxes, twoMailboxFixture } from '../../../_shared/principal-mailboxes-test-helpers.js';

function buildCtx(input: Record<string, unknown>): ToolContext {
  return {
    input,
    principalMailboxes: stubPrincipalMailboxes({}),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  } as unknown as ToolContext;
}

function jsonResponse(data: unknown) {
  return new Response(JSON.stringify({ data }), { status: 200 });
}

describe('CeoInboxReadHandler', () => {
  let handler: CeoInboxReadHandler;
  let mockFetch: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    handler = new CeoInboxReadHandler();
    mockFetch = vi.spyOn(globalThis, 'fetch');
    clearFolderCache();
  });

  afterEach(() => {
    mockFetch.mockRestore();
  });

  describe('message path', () => {
    it('reads a message by message_id and returns plain + HTML body', async () => {
      // A fresh Response per call: the locate probe and the read each consume one.
      mockFetch.mockImplementation(async () => jsonResponse({
        id: 'm1',
        thread_id: 't1',
        from: [{ email: 'alice@example.com', name: 'Alice' }],
        to: [{ email: 'ceo@example.com' }],
        cc: [],
        subject: 'Hello',
        body: '<p>Hi there</p>',
        date: 1_700_000_000,
        folders: ['INBOX'],
        attachments: [],
      }));

      const result = await handler.execute(buildCtx({ message_id: 'm1' }));

      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data.id).toBe('m1');
      expect(data.body_plain).toContain('Hi there');
      expect(data.body_html).toBe('<p>Hi there</p>');
      // hit /messages, not /drafts
      const url = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(url.pathname.endsWith('/messages/m1')).toBe(true);
      // System labels only — no /folders lookup: the locate probe and the read, nothing else.
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('keeps a link URL in body_plain after output sanitization (#2853)', async () => {
      mockFetch.mockImplementation(async () => jsonResponse({
        id: 'm1',
        thread_id: 't1',
        from: [{ email: 'alice@example.com', name: 'Alice' }],
        to: [{ email: 'ceo@example.com' }],
        cc: [],
        subject: 'How to donate shares',
        body: '<p>Complete <a href="https://example.org/form.pdf?mode=edit&amp;copy=1&amp;reg=2">this form (pdf)</a>.</p>',
        date: 1_700_000_000,
        folders: ['INBOX'],
        attachments: [],
      }));

      const result = await handler.execute(buildCtx({ message_id: 'm1' }));

      expect(result.success).toBe(true);
      const sanitized = sanitizeObjectOutput((result as { data: unknown }).data) as { body_plain: string };
      expect(sanitized.body_plain).toContain('this form (pdf)');
      // Literal & survives the sanitizer: &copy and &reg must not decode to © and ®.
      expect(sanitized.body_plain).toContain('(https://example.org/form.pdf?mode=edit&copy=1&reg=2)');
    });

    it('maps a Label_N id to its folder display name (#2035)', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ id: 'm1' })) // locate probe
        .mockResolvedValueOnce(jsonResponse({
          id: 'm1',
          thread_id: 't1',
          from: [{ email: 'alice@example.com' }],
          to: [],
          cc: [],
          subject: 'Pitch',
          body: '<p>Invest?</p>',
          date: 1,
          unread: true,
          labels: ['UNREAD', 'Label_39'],
          folders: ['SPAM', 'Label_39'],
          attachments: [],
        }))
        .mockResolvedValueOnce(jsonResponse([
          { id: 'SPAM', name: 'SPAM' },
          { id: 'Label_39', name: '✍️ Drafted' },
        ]));

      const result = await handler.execute(buildCtx({ message_id: 'm1' }));

      expect(result.success).toBe(true);
      const data = (result as { data: { labels: string[] } }).data;
      expect(data.labels).toEqual(['UNREAD', '✍️ Drafted']);
      const folderUrl = new URL(mockFetch.mock.calls[2]![0] as string);
      expect(folderUrl.pathname.endsWith('/folders')).toBe(true);
    });

    it('lists folders once across repeated reads (#2083)', async () => {
      const message = {
        id: 'm1', thread_id: 't1', from: [], to: [], cc: [], subject: 's', body: '', date: 1,
        labels: ['Label_39'], folders: ['Label_39'], attachments: [],
      };
      mockFetch.mockImplementation(async (url: unknown) =>
        new URL(String(url)).pathname.endsWith('/folders')
          ? jsonResponse([{ id: 'Label_39', name: '✍️ Drafted' }])
          : jsonResponse(message),
      );

      for (const id of ['m1', 'm2', 'm3']) {
        const result = await handler.execute(buildCtx({ message_id: id }));
        expect((result as { data: { labels: string[] } }).data.labels).toEqual(['✍️ Drafted']);
      }

      const folderCalls = mockFetch.mock.calls.filter(([url]: unknown[]) => new URL(String(url)).pathname.endsWith('/folders'));
      expect(folderCalls).toHaveLength(1);
    });

    it('returns raw label ids when the folder lookup fails', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ id: 'm1' })) // locate probe
        .mockResolvedValueOnce(jsonResponse({
          id: 'm1',
          thread_id: 't1',
          from: [{ email: 'alice@example.com' }],
          to: [],
          cc: [],
          subject: 'Pitch',
          body: '<p>Invest?</p>',
          date: 1,
          labels: ['Label_39'],
          folders: ['Label_39'],
          attachments: [],
        }))
        .mockResolvedValueOnce(new Response('nope', { status: 404 }));

      const result = await handler.execute(buildCtx({ message_id: 'm1' }));

      expect(result.success).toBe(true);
      const data = (result as { data: { labels: string[] } }).data;
      expect(data.labels).toEqual(['Label_39']);
    });
  });

  describe('draft path (#1000)', () => {
    const RAW_DRAFT = {
      id: 'd1',
      thread_id: 't9',
      subject: 'Quarterly update',
      to: [{ email: 'alice@example.com', name: 'Alice' }],
      cc: [{ email: 'bob@example.com' }],
      bcc: [{ email: 'carol@example.com' }],
      body: '<p>Draft body</p>',
      snippet: 'Draft body',
      date: 1_700_000_500,
    };

    it('reads a draft by draft_id via GET /drafts/{id}', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(RAW_DRAFT));

      const result = await handler.execute(buildCtx({ draft_id: 'd1' }));

      expect(result.success).toBe(true);
      const url = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(url.pathname.endsWith('/drafts/d1')).toBe(true);
      expect(url.pathname).not.toContain('/messages');
    });

    it('returns the full draft content with recipients, bcc, and both body forms', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(RAW_DRAFT));

      const result = await handler.execute(buildCtx({ draft_id: 'd1' }));

      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({
        id: 'd1',
        threadId: 't9',
        subject: 'Quarterly update',
        to: [{ name: 'Alice', email: 'alice@example.com' }],
        cc: [{ name: undefined, email: 'bob@example.com' }],
        bcc: [{ name: undefined, email: 'carol@example.com' }],
        body_html: '<p>Draft body</p>',
        is_draft: true,
        date: 1_700_000_500,
      });
      expect(data.body_plain).toContain('Draft body');
    });

    it('returns a structured error when the draft fetch fails', async () => {
      mockFetch.mockResolvedValue(new Response('not found', { status: 404 }));

      const result = await handler.execute(buildCtx({ draft_id: 'missing' }));

      expect(result).toMatchObject({ success: false, error: expect.any(String) });
    });
  });

  describe('validation', () => {
    it('errors when neither message_id nor draft_id is provided', async () => {
      const result = await handler.execute(buildCtx({}));
      expect(result).toMatchObject({ success: false, error: expect.any(String) });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('errors when both message_id and draft_id are provided', async () => {
      const result = await handler.execute(buildCtx({ message_id: 'm1', draft_id: 'd1' }));
      expect(result).toMatchObject({ success: false, error: expect.any(String) });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});

describe('CeoInboxReadHandler mailbox selection (#2475)', () => {
  afterEach(() => vi.restoreAllMocks());

  function run(holders: Array<'work' | 'personal'>, extra: Record<string, unknown> = {}) {
    const f = twoMailboxFixture(holders);
    vi.spyOn(globalThis, 'fetch').mockImplementation(f.fetchStub as typeof fetch);
    const ctx = {
      input: { message_id: 'x1', ...extra }, principalMailboxes: f.principalMailboxes,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    return { f, result: new CeoInboxReadHandler().execute(ctx) };
  }

  it('acts in the mailbox holding the message', async () => {
    const { f, result } = run(['personal']);
    expect((await result).success).toBe(true);
    expect(f.calls.some((c) => c.grant === 'grant-personal')).toBe(true);
    expect(f.calls.filter((c) => c.method !== 'GET').every((c) => c.grant === 'grant-personal')).toBe(true);
  });

  it('returns mailbox and mailbox_label', async () => {
    const { result } = run(['personal']);
    const r = await result;
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toMatchObject({ mailbox: 'personal', mailbox_label: 'Personal' });
  });

  it('missing mailbox never defaults: the default mailbox does not hold it, so the other one acts', async () => {
    const { f, result } = run(['personal']);
    await result;
    expect(f.calls.filter((c) => c.method !== 'GET').every((c) => c.grant !== 'grant-work')).toBe(true);
  });

  it('an explicit mailbox that does not hold the message is a miss, not a fallback', async () => {
    const { f, result } = run(['personal'], { mailbox: 'work' });
    expect((await result).success).toBe(false);
    expect(f.calls.every((c) => c.grant === 'grant-work')).toBe(true);
  });

  it('an unknown mailbox id is an error and nothing is fetched', async () => {
    const { f, result } = run(['work'], { mailbox: 'nope' });
    const r = await result;
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toContain('nope');
    expect(f.calls).toHaveLength(0);
  });

  it('refuses a message found in more than one mailbox', async () => {
    const { f, result } = run(['work', 'personal']);
    const r = await result;
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toContain('more than one mailbox');
    expect(f.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });
});
