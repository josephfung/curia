import { describe, it, expect, vi } from 'vitest';
import type { WorkingDocRow } from '../../../src/db/working-docs-repo.js';
import {
  WRITING_STYLE_PATH,
  readWritingStyle,
  writeWritingStyle,
} from '../../../src/writing-style/document.js';

function doc(overrides: Partial<WorkingDocRow> = {}): WorkingDocRow {
  return {
    id: 'id-1',
    path: WRITING_STYLE_PATH,
    type: 'agent-settings',
    frontmatter: { title: 'Writing style' },
    body: 'body text',
    version: 3,
    sectionVersions: {},
    byteSize: 10,
    taskId: null,
    conversationId: null,
    agentId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    archivedAt: null,
    ...overrides,
  };
}

function fakeRepo(opts: { live?: WorkingDocRow | null; exists?: boolean } = {}) {
  return {
    read: vi.fn().mockResolvedValue(opts.live ?? null),
    existsAtPath: vi.fn().mockResolvedValue(opts.exists ?? false),
    create: vi.fn().mockResolvedValue(doc({ version: 1 })),
    update: vi.fn().mockResolvedValue({ ok: true, document: doc({ version: 4 }) }),
  };
}

describe('writing-style document', () => {
  it('readWritingStyle returns body and version of the live document', async () => {
    const repo = fakeRepo({ live: doc() });
    expect(await readWritingStyle(repo)).toEqual({ body: 'body text', version: 3 });
    expect(repo.read).toHaveBeenCalledWith(WRITING_STYLE_PATH);
  });

  it('readWritingStyle returns null when none', async () => {
    expect(await readWritingStyle(fakeRepo())).toBeNull();
  });

  it('writeWritingStyle creates with type agent-settings, title Writing style, taskId null', async () => {
    const repo = fakeRepo();
    const result = await writeWritingStyle(repo, 'hello', null, 'agent-x');
    expect(result).toEqual({ ok: true, version: 1 });
    expect(repo.create).toHaveBeenCalledWith({
      path: WRITING_STYLE_PATH,
      type: 'agent-settings',
      frontmatter: { title: 'Writing style' },
      body: 'hello',
      taskId: null,
      agentId: 'agent-x',
    });
  });

  it('writeWritingStyle with null version and an archived doc at the path returns archived and creates nothing', async () => {
    const repo = fakeRepo({ live: null, exists: true });
    expect(await writeWritingStyle(repo, 'hello', null)).toEqual({ ok: false, reason: 'archived' });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('writeWritingStyle updates with expectedVersion', async () => {
    const repo = fakeRepo({ live: doc() });
    const result = await writeWritingStyle(repo, 'new body', 3);
    expect(result).toEqual({ ok: true, version: 4 });
    expect(repo.update).toHaveBeenCalledWith(WRITING_STYLE_PATH, { body: 'new body', expectedVersion: 3 });
  });

  it('writeWritingStyle refuses a console-only document and does not update it', async () => {
    const repo = fakeRepo({ live: doc({ frontmatter: { title: 'Writing style', editable_by: 'console' } }) });
    expect(await writeWritingStyle(repo, 'new body', 3)).toEqual({ ok: false, reason: 'console-only' });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('writeWritingStyle stamps agentId on the update path too', async () => {
    const repo = fakeRepo({ live: doc() });
    await writeWritingStyle(repo, 'new body', 3, 'coordinator');
    expect(repo.update).toHaveBeenCalledWith(WRITING_STYLE_PATH, { body: 'new body', expectedVersion: 3, agentId: 'coordinator' });
  });

  it('writeWritingStyle returns conflict when update reports conflict', async () => {
    const repo = fakeRepo({ live: doc() });
    repo.update.mockResolvedValue({ ok: false, conflict: true, document: doc({ version: 9 }) });
    expect(await writeWritingStyle(repo, 'x', 3)).toEqual({ ok: false, reason: 'conflict' });
  });

  it('writeWritingStyle returns conflict when create loses the race', async () => {
    const repo = fakeRepo();
    repo.create.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
    // The racing writer's live document is now visible.
    repo.read.mockResolvedValue(doc());
    expect(await writeWritingStyle(repo, 'x', null)).toEqual({ ok: false, reason: 'conflict' });
  });

  it('writeWritingStyle propagates a non-duplicate create error even when the document is visible', async () => {
    const repo = fakeRepo();
    // A dropped connection may have committed our own write: not a conflict.
    repo.create.mockRejectedValue(Object.assign(new Error('connection terminated'), { code: '57P01' }));
    repo.read.mockResolvedValue(doc());
    await expect(writeWritingStyle(repo, 'x', null)).rejects.toThrow('connection terminated');
  });
});
