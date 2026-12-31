import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CeoInboxDraftDeleteHandler, CHANGED_SINCE_CURIA, NOT_CURIA_DRAFT } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { AuditLogRow } from '../../../../src/audit/audit-log-repo.js';
import { stubPrincipalMailboxes } from '../../../_shared/principal-mailboxes-test-helpers.js';

const HOUR_MS = 3_600_000;
const createdAt = new Date(Date.now() - 2 * HOUR_MS);
const sec = (d: Date): number => Math.floor(d.getTime() / 1000);

function row(toolName: string, draftId: string, at: Date, mailbox = 'work'): AuditLogRow {
  return {
    id: `row-${Math.random()}`,
    timestamp: at,
    eventType: 'tool.result',
    payload: { toolName, result: { success: true, data: { draft_id: draftId, mailbox } } },
    targetType: 'skill',
    targetId: toolName,
  } as unknown as AuditLogRow;
}

/** An audit repo holding `rows`; findToolResults filters by tool name, as the real query does. */
function auditRepo(rows: AuditLogRow[]) {
  return {
    findToolResults: vi.fn(async ({ toolNames }: { toolNames: string[] }) => rows.filter((r) => toolNames.includes(r.targetId as string))),
    findToolResultsForTasks: vi.fn().mockResolvedValue([]),
  };
}

function buildCtx(repo: ReturnType<typeof auditRepo> | undefined, input: Record<string, unknown> = { draft_id: 'draft-1' }): ToolContext {
  return {
    toolName: 'ceo-inbox-draft-delete',
    toolVersion: '0.1.0',
    input,
    principalMailboxes: stubPrincipalMailboxes({}),
    auditLogRepo: repo,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as ToolContext;
}

/** GET answers with the draft (last changed at `draftDate`); DELETE answers `deleteStatus`. */
function serve(draftDate: number, deleteStatus = 200): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if ((init as RequestInit | undefined)?.method === 'DELETE') {
      return new Response(JSON.stringify(deleteStatus < 300 ? {} : { error: { message: 'nope' } }), { status: deleteStatus });
    }
    return new Response(JSON.stringify({
      data: { id: 'draft-1', thread_id: 't1', subject: 'Fwd: invoice', to: [{ email: 'curia@example.com' }], cc: [], bcc: [], body: '<p>x</p>', snippet: 'x', date: draftDate },
    }), { status: 200 });
  });
}

const deleteCalls = (mock: ReturnType<typeof vi.spyOn>) =>
  mock.mock.calls.filter((call: unknown[]) => (call[1] as RequestInit | undefined)?.method === 'DELETE');

describe('CeoInboxDraftDeleteHandler (#3010)', () => {
  const handler = new CeoInboxDraftDeleteHandler();
  let mockFetch: ReturnType<typeof vi.spyOn>;

  beforeEach(() => { mockFetch = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => { mockFetch.mockRestore(); });

  it('deletes a draft Curia created and nobody changed since', async () => {
    mockFetch = serve(sec(createdAt));
    const result = await handler.execute(buildCtx(auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt)])));
    expect(result).toEqual({ success: true, data: expect.objectContaining({ draft_id: 'draft-1', deleted: true, subject: 'Fwd: invoice', mailbox: 'work' }) });
    expect(deleteCalls(mockFetch)).toHaveLength(1);
  });

  it("counts Curia's own later edit as its last write", async () => {
    const editedAt = new Date(createdAt.getTime() + HOUR_MS);
    mockFetch = serve(sec(editedAt));
    const repo = auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt), row('ceo-inbox-draft-edit', 'draft-1', editedAt)]);
    expect((await handler.execute(buildCtx(repo))).success).toBe(true);
    expect(deleteCalls(mockFetch)).toHaveLength(1);
  });

  it("refuses a draft Curia did not create (an edit alone doesn't make it Curia's)", async () => {
    mockFetch = serve(sec(createdAt));
    const repo = auditRepo([row('ceo-inbox-draft-edit', 'draft-1', createdAt), row('ceo-inbox-draft-compose', 'draft-2', createdAt)]);
    expect(await handler.execute(buildCtx(repo))).toEqual({ success: false, error: NOT_CURIA_DRAFT, errorType: 'POLICY_HOLD' });
    expect(deleteCalls(mockFetch)).toHaveLength(0);
  });

  it('refuses on a create recorded in another mailbox, even a removed one (no loose match)', async () => {
    mockFetch = serve(sec(createdAt));
    const repo = auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt, 'removed-mailbox')]);
    expect(await handler.execute(buildCtx(repo))).toEqual({ success: false, error: NOT_CURIA_DRAFT, errorType: 'POLICY_HOLD' });
    expect(deleteCalls(mockFetch)).toHaveLength(0);
  });

  it('refuses a draft changed after Curia last wrote it', async () => {
    mockFetch = serve(sec(createdAt) + 10 * 60);
    const result = await handler.execute(buildCtx(auditRepo([row('ceo-inbox-draft-reply', 'draft-1', createdAt)])));
    expect(result).toEqual({ success: false, error: CHANGED_SINCE_CURIA, errorType: 'POLICY_HOLD' });
    expect(deleteCalls(mockFetch)).toHaveLength(0);
  });

  it('reads the draft after the audit lookups, so an edit saved during them is refused', async () => {
    // The principal saves the draft while the audit lookup runs: the draft read must come after it.
    let edited = false;
    const repo = auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt)]);
    const find = repo.findToolResults.getMockImplementation()!;
    repo.findToolResults.mockImplementation(async (arg) => { edited = true; return find(arg); });
    mockFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method === 'DELETE') return new Response('{}', { status: 200 });
      const date = edited ? sec(createdAt) + 10 * 60 : sec(createdAt);
      return new Response(JSON.stringify({ data: { id: 'draft-1', thread_id: 't1', subject: 's', to: [], cc: [], bcc: [], body: '', snippet: '', date } }), { status: 200 });
    });
    expect(await handler.execute(buildCtx(repo))).toEqual({ success: false, error: CHANGED_SINCE_CURIA, errorType: 'POLICY_HOLD' });
    expect(deleteCalls(mockFetch)).toHaveLength(0);
  });

  it('refuses a draft with no date (read as 0)', async () => {
    mockFetch = serve(0);
    const result = await handler.execute(buildCtx(auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt)])));
    expect(result).toEqual({ success: false, error: CHANGED_SINCE_CURIA, errorType: 'POLICY_HOLD' });
    expect(deleteCalls(mockFetch)).toHaveLength(0);
  });

  it('refuses when who wrote the draft cannot be read', async () => {
    mockFetch = serve(sec(createdAt));
    const repo = auditRepo([]);
    repo.findToolResults.mockRejectedValue(new Error('db down'));
    const result = await handler.execute(buildCtx(repo));
    expect(result.success).toBe(false);
    expect(deleteCalls(mockFetch)).toHaveLength(0);
    expect((await handler.execute(buildCtx(undefined))).success).toBe(false);
  });

  it('treats a draft already gone at delete time as deleted', async () => {
    mockFetch = serve(sec(createdAt), 404);
    const result = await handler.execute(buildCtx(auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt)])));
    expect(result.success).toBe(true);
  });

  it('says the outcome is unknown when the delete fails without a 4xx', async () => {
    mockFetch = serve(sec(createdAt), 500);
    const result = await handler.execute(buildCtx(auditRepo([row('ceo-inbox-draft-compose', 'draft-1', createdAt)])));
    expect(result).toEqual({ success: false, error: expect.stringContaining('may or may not be gone') });
  });

  it('requires draft_id', async () => {
    expect((await handler.execute(buildCtx(auditRepo([]), {}))).success).toBe(false);
  });
});
