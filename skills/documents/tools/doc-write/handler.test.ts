import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { DocWriteHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { WorkingDocsRepo, WorkingDocRow } from '../../../../src/db/working-docs-repo.js';
import { AgentRegistry } from '../../../../src/agents/agent-registry.js';
import { WRITING_STYLE_PATH } from '../../../../src/writing-style/document.js';

const silentLog = pino({ level: 'silent' });

function makeDoc(overrides: Partial<WorkingDocRow> = {}): WorkingDocRow {
  return {
    id: 'doc-1',
    path: '/projects/x/brief.md',
    type: 'project-brief',
    frontmatter: {},
    body: 'seed',
    version: 1,
    sectionVersions: {},
    byteSize: 10,
    taskId: null,
    conversationId: null,
    agentId: null,
    createdAt: '2026-06-28T10:00:00.000Z',
    updatedAt: '2026-06-28T10:00:00.000Z',
    archivedAt: null,
    ...overrides,
  };
}

function makeRepo(overrides: Partial<WorkingDocsRepo> = {}): WorkingDocsRepo {
  const created = makeDoc({ path: '/projects/x/new.md', version: 1, body: 'hello' });
  const appended = makeDoc({ version: 2, body: 'seed\n\nmore' });
  return {
    read: vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(null),
    create: vi.fn().mockResolvedValue(created),
    append: vi.fn().mockResolvedValue({ ok: true, document: appended }),
    update: vi.fn(),
    editSection: vi.fn(),
    deleteSection: vi.fn(),
    projectPrefixHasLiveDocs: vi.fn().mockResolvedValue(false),
    existsAtPath: vi.fn().mockResolvedValue(false),
    ...overrides,
  } as unknown as WorkingDocsRepo;
}

function makeCtx(input: Record<string, unknown>, repo?: WorkingDocsRepo): ToolContext {
  return {
    input,
    log: silentLog,
    timezone: 'America/Toronto',
    agentId: 'coordinator',
    workingDocs: repo ?? makeRepo(),
  } as unknown as ToolContext;
}

describe('DocWriteHandler', () => {
  it('returns retention_warning when ttl_days is set on a project path', async () => {
    const repo = makeRepo({
      read: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/new.md',
      mode: 'create',
      type: 'note',
      body: 'hello',
      frontmatter: { ttl_days: 3 },
    }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { retention_warning?: string };
      expect(data.retention_warning).toMatch(/scratch/i);
    }
  });

  it('creates a document and appends log.md', async () => {
    const repo = makeRepo({
      read: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/new.md',
      mode: 'create',
      type: 'note',
      body: 'hello',
      summary: 'Created note',
    }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { action?: string };
      expect(data.action).toBe('created');
    }
    expect(repo.create).toHaveBeenCalled();
  });

  it('does not stamp a task_id on a /meetings/ path, and still stamps project paths', async () => {
    const rootId = '00000000-0000-4000-8000-000000000001';
    const childId = '00000000-0000-4000-8000-000000000002';
    const create = vi.fn().mockResolvedValue(makeDoc());
    const repo = makeRepo({
      read: vi.fn().mockResolvedValue(null),
      create,
    });
    const taskRepo = {
      resolveProjectRootTaskId: vi.fn(async () => rootId),
    };

    const meetings = makeCtx({
      path: '/meetings/agendas/a.md',
      mode: 'create',
      type: 'meeting-agenda',
      body: 'context',
    }, repo);
    (meetings as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: childId },
    };
    (meetings as { taskRepo?: typeof taskRepo }).taskRepo = taskRepo;
    expect((await new DocWriteHandler().execute(meetings)).success).toBe(true);
    const meetingsCreate = create.mock.calls.find(
      (call: unknown[]) => (call[0] as { path?: string }).path === '/meetings/agendas/a.md',
    );
    expect(meetingsCreate).toBeDefined();
    expect((meetingsCreate![0] as { taskId?: string | null }).taskId).toBeNull();

    const project = makeCtx({
      path: '/projects/p/a.md',
      mode: 'create',
      type: 'note',
      body: 'hello',
    }, repo);
    (project as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: childId },
    };
    (project as { taskRepo?: typeof taskRepo }).taskRepo = taskRepo;
    expect((await new DocWriteHandler().execute(project)).success).toBe(true);
    const projectCreate = create.mock.calls.find(
      (call: unknown[]) => (call[0] as { path?: string }).path === '/projects/p/a.md',
    );
    expect(projectCreate).toBeDefined();
    expect((projectCreate![0] as { taskId?: string | null }).taskId).toBe(rootId);
  });

  it('auto-stamps the project-root task_id when a subtask is bound', async () => {
    const rootId = '00000000-0000-4000-8000-000000000001';
    const childId = '00000000-0000-4000-8000-000000000002';
    const repo = makeRepo({
      read: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
    });
    const ctx = makeCtx({
      path: '/projects/social-media/brief.md',
      mode: 'create',
      type: 'brief',
      body: 'hello',
    }, repo);
    (ctx as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: childId },
    };
    (ctx as { taskRepo?: { resolveProjectRootTaskId: (id: string) => Promise<string> } }).taskRepo = {
      resolveProjectRootTaskId: vi.fn(async (id: string) => {
        expect(id).toBe(childId);
        return rootId;
      }),
    };
    const result = await new DocWriteHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({
      taskId: rootId,
    }));
  });

  it('claims unowned docs on append without overwriting an existing owner', async () => {
    const rootId = '00000000-0000-4000-8000-000000000001';
    const otherOwner = '00000000-0000-4000-8000-000000000099';
    const unowned = makeDoc({ path: '/projects/shared/brief.md', taskId: null, version: 1 });
    const owned = makeDoc({ path: '/projects/shared/brief.md', taskId: otherOwner, version: 2 });
    const append = vi.fn()
      .mockResolvedValueOnce({ ok: true, document: makeDoc({ path: unowned.path, taskId: rootId, version: 2 }) })
      .mockResolvedValueOnce({ ok: true, document: owned });
    const repo = makeRepo({
      read: vi.fn()
        .mockResolvedValueOnce(unowned)
        .mockResolvedValueOnce(null) // log.md
        .mockResolvedValueOnce(owned)
        .mockResolvedValueOnce(makeDoc({ path: '/projects/shared/log.md', version: 1 })),
      append,
    });

    const ctxUnowned = makeCtx({
      path: '/projects/shared/brief.md',
      mode: 'append',
      content: 'more',
      expected_version: 1,
    }, repo);
    (ctxUnowned as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: rootId },
    };
    (ctxUnowned as { taskRepo?: { resolveProjectRootTaskId: (id: string) => Promise<string> } }).taskRepo = {
      resolveProjectRootTaskId: vi.fn(async () => rootId),
    };
    expect((await new DocWriteHandler().execute(ctxUnowned)).success).toBe(true);
    expect(append).toHaveBeenCalledWith(
      '/projects/shared/brief.md',
      expect.objectContaining({ taskId: rootId }),
    );

    const ctxOwned = makeCtx({
      path: '/projects/shared/brief.md',
      mode: 'append',
      content: 'more',
      expected_version: 2,
    }, repo);
    (ctxOwned as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: rootId },
    };
    (ctxOwned as { taskRepo?: { resolveProjectRootTaskId: (id: string) => Promise<string> } }).taskRepo = {
      resolveProjectRootTaskId: vi.fn(async () => rootId),
    };
    expect((await new DocWriteHandler().execute(ctxOwned)).success).toBe(true);
    // Handler still passes associatedTaskId; repo COALESCE preserves otherOwner.
    const briefAppends = append.mock.calls.filter(
      (call: unknown[]) => call[0] === '/projects/shared/brief.md',
    );
    expect(briefAppends).toHaveLength(2);
    expect(briefAppends[1]).toEqual([
      '/projects/shared/brief.md',
      expect.objectContaining({ taskId: rootId }),
    ]);
  });

  it('creates directory log.md without a task_id stamp', async () => {
    const rootId = '00000000-0000-4000-8000-000000000001';
    const create = vi.fn()
      .mockResolvedValueOnce(makeDoc({ path: '/projects/x/new.md' }))
      .mockResolvedValueOnce(makeDoc({ path: '/projects/x/log.md', taskId: null }));
    const repo = makeRepo({
      read: vi.fn().mockResolvedValue(null),
      create,
    });
    const ctx = makeCtx({
      path: '/projects/x/new.md',
      mode: 'create',
      type: 'note',
      body: 'hello',
    }, repo);
    (ctx as { taskMetadata?: Record<string, unknown> }).taskMetadata = {
      boundTask: { taskId: rootId },
    };
    (ctx as { taskRepo?: { resolveProjectRootTaskId: (id: string) => Promise<string> } }).taskRepo = {
      resolveProjectRootTaskId: vi.fn(async () => rootId),
    };
    const result = await new DocWriteHandler().execute(ctx);
    expect(result.success).toBe(true);
    const logCreate = create.mock.calls.find(
      (call: unknown[]) => (call[0] as { path?: string }).path === '/projects/x/log.md',
    );
    expect(logCreate).toBeDefined();
    expect((logCreate![0] as { taskId?: string }).taskId).toBeUndefined();
  });

  it('rejects malformed project folder names on create', async () => {
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/Not A Slug/brief.md',
      mode: 'create',
      type: 'brief',
      body: 'nope',
    }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/kebab-case|slug/i);
  });

  it('rejects inventing a brand-new UUID project folder', async () => {
    const uuid = '3467d2d0-1695-4d90-9789-3319ba5a2c65';
    const repo = makeRepo({
      projectPrefixHasLiveDocs: vi.fn().mockResolvedValue(false),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: `/projects/${uuid}/brief.md`,
      mode: 'create',
      type: 'brief',
      body: 'nope',
    }, repo));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/UUID|kebab-case|slug/i);
  });

  it('rejects unresolved placeholder task_id without throwing', async () => {
    const resolveRoot = vi.fn();
    const ctx = makeCtx({
      path: '/projects/social-media/brief.md',
      mode: 'create',
      type: 'brief',
      body: 'hello',
      task_id: '${principal_contact_id}',
    });
    (ctx as { taskRepo?: { resolveProjectRootTaskId: typeof resolveRoot } }).taskRepo = {
      resolveProjectRootTaskId: resolveRoot,
    };
    const result = await new DocWriteHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/Unresolved template placeholder/);
    expect(resolveRoot).not.toHaveBeenCalled();
  });

  it('rejects non-UUID task_id without throwing', async () => {
    const resolveRoot = vi.fn();
    const ctx = makeCtx({
      path: '/projects/social-media/brief.md',
      mode: 'create',
      type: 'brief',
      body: 'hello',
      task_id: 'not-a-uuid',
    });
    (ctx as { taskRepo?: { resolveProjectRootTaskId: typeof resolveRoot } }).taskRepo = {
      resolveProjectRootTaskId: resolveRoot,
    };
    const result = await new DocWriteHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/task UUID/);
    expect(resolveRoot).not.toHaveBeenCalled();
  });

  it('allows create under an existing legacy UUID project directory', async () => {
    const uuid = '3467d2d0-1695-4d90-9789-3319ba5a2c65';
    const repo = makeRepo({
      read: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
      create: vi.fn().mockResolvedValue(makeDoc({ path: `/projects/${uuid}/brief.md` })),
      projectPrefixHasLiveDocs: vi.fn().mockResolvedValue(true),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: `/projects/${uuid}/brief.md`,
      mode: 'create',
      type: 'brief',
      body: 'legacy',
    }, repo));
    expect(result.success).toBe(true);
  });

  it('rejects direct create of reserved index.md', async () => {
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/index.md',
      mode: 'create',
      type: 'index',
    }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/reserved/i);
  });

  it('rejects append to reserved log.md', async () => {
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/log.md',
      mode: 'append',
      content: 'tamper',
      expected_version: 1,
    }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/reserved/i);
  });

  it('succeeds when log append fails after the document write', async () => {
    const repo = makeRepo({
      read: vi.fn().mockImplementation(async (path: string) => {
        if (path.endsWith('/new.md') || path.endsWith('/log.md')) return null;
        return null;
      }),
      create: vi.fn().mockImplementation(async (params: { path: string }) => {
        if (params.path.endsWith('/log.md')) throw new Error('log create failed');
        return makeDoc({ path: '/projects/x/new.md', version: 1, body: 'hello' });
      }),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/new.md',
      mode: 'create',
      type: 'note',
      body: 'hello',
    }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { action?: string };
      expect(data.action).toBe('created');
    }
  });

  it('returns conflict data on version mismatch', async () => {
    const repo = makeRepo({
      read: vi.fn().mockResolvedValue(makeDoc()),
      append: vi.fn().mockResolvedValue({
        ok: false,
        conflict: true,
        document: makeDoc({ version: 3 }),
      }),
    });
    const result = await new DocWriteHandler().execute(makeCtx({
      path: '/projects/x/brief.md',
      mode: 'append',
      content: 'more',
      expected_version: 1,
    }, repo));
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { conflict?: boolean; version?: number };
      expect(data.conflict).toBe(true);
      expect(data.version).toBe(3);
    }
  });

  describe('priorities document (#2362)', () => {
    const PRIORITIES = '/shared/principal/priorities.md';
    const PAST = '/meetings/principal/priorities-past.md';

    function prioritiesCtx(input: Record<string, unknown>, repo: WorkingDocsRepo): ToolContext {
      const registry = new AgentRegistry();
      registry.register('coordinator', { role: 'coordinator', description: 'coord', pinnedDocPaths: [PRIORITIES] });
      const ctx = makeCtx(input, repo) as unknown as Record<string, unknown>;
      ctx.agentRegistry = registry;
      return ctx as unknown as ToolContext;
    }

    it('create fills priorities frontmatter defaults', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'create', type: 'note', body: '## Ship',
      }, repo));
      expect(result.success).toBe(true);
      const call = (repo.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { frontmatter: Record<string, unknown> };
      expect(call.frontmatter).toMatchObject({
        title: 'Priorities',
        past: PAST,
        as_of: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      });
      expect(typeof call.frontmatter.format).toBe('string');
    });

    it('caller frontmatter wins', async () => {
      const repo = makeRepo();
      await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'create', type: 'note', body: 'x',
        frontmatter: { title: 'Mine', as_of: '2020-01-01', extra: 1 },
      }, repo));
      const call = (repo.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { frontmatter: Record<string, unknown> };
      expect(call.frontmatter).toMatchObject({ title: 'Mine', as_of: '2020-01-01', extra: 1, past: PAST });
    });

    it('replace keeps stored past and format when the caller sends only as_of', async () => {
      const stored = makeDoc({
        path: PRIORITIES,
        version: 3,
        frontmatter: { title: 'Priorities', as_of: '2026-01-01', past: PAST, format: 'F' },
      });
      const update = vi.fn().mockResolvedValue({ ok: true, document: stored });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(stored), update });
      const result = await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'replace', body: '## New', expected_version: 3,
        frontmatter: { as_of: '2026-11-24' },
      }, repo));
      expect(result.success).toBe(true);
      expect(update.mock.calls[0]![1].frontmatter).toEqual({
        title: 'Priorities', as_of: '2026-11-24', past: PAST, format: 'F',
      });
    });

    it('replace keeps the stored as_of when the caller omits it', async () => {
      const stored = makeDoc({
        path: PRIORITIES,
        version: 2,
        frontmatter: { title: 'Priorities', as_of: '2026-01-01', past: PAST, format: 'F' },
      });
      const update = vi.fn().mockResolvedValue({ ok: true, document: stored });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(stored), update });
      await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'replace', body: '## New', expected_version: 2,
        frontmatter: { title: 'Priorities' },
      }, repo));
      expect(update.mock.calls[0]![1].frontmatter).toEqual({
        title: 'Priorities', as_of: '2026-01-01', past: PAST, format: 'F',
      });
    });

    it('replace lets the caller override past', async () => {
      const stored = makeDoc({ path: PRIORITIES, version: 1, frontmatter: { past: PAST, format: 'F' } });
      const update = vi.fn().mockResolvedValue({ ok: true, document: stored });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(stored), update });
      await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'replace', body: 'x', expected_version: 1,
        frontmatter: { past: '/meetings/other.md' },
      }, repo));
      expect(update.mock.calls[0]![1].frontmatter).toMatchObject({ past: '/meetings/other.md', format: 'F' });
    });

    it('does not add defaults to other documents', async () => {
      const repo = makeRepo();
      await new DocWriteHandler().execute(makeCtx({
        path: '/projects/x/new.md', mode: 'create', type: 'note', body: 'x',
      }, repo));
      const call = (repo.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { frontmatter?: Record<string, unknown> };
      expect(call.frontmatter).toBeUndefined();
    });

    it('coordinator may write priorities.md', async () => {
      const result = await new DocWriteHandler().execute(prioritiesCtx({
        path: PRIORITIES, mode: 'create', type: 'note', body: 'x',
      }, makeRepo()));
      expect(result.success).toBe(true);
    });

    it('coordinator may write the past document (outside /shared/)', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(prioritiesCtx({
        path: PAST, mode: 'create', type: 'note', body: 'x',
      }, repo));
      expect(result.success).toBe(true);
      expect(repo.create).toHaveBeenCalled();
    });
  });

  describe('published-Doc record (#2758)', () => {
    const RECORD = { id: 'gdoc-1', url: 'https://docs.google.com/document/d/gdoc-1/edit', published_at: 'a', content_hash: 'b' };

    function replaceWith(frontmatter: Record<string, unknown> | undefined) {
      const stored = makeDoc({ version: 2, frontmatter: { title: 'Brief', google_doc: RECORD } });
      const update = vi.fn().mockResolvedValue({ ok: true, document: stored });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(stored), update });
      return { repo, update, input: { path: '/projects/x/brief.md', mode: 'replace', body: 'new', expected_version: 2, ...(frontmatter ? { frontmatter } : {}) } };
    }

    it('replace keeps google_doc when the caller leaves it out', async () => {
      const { repo, update, input } = replaceWith({ title: 'Renamed' });
      await new DocWriteHandler().execute(makeCtx(input, repo));
      expect(update.mock.calls[0]![1].frontmatter).toEqual({ title: 'Renamed', google_doc: RECORD });
    });

    it('replace lets the caller clear google_doc with null', async () => {
      const { repo, update, input } = replaceWith({ title: 'Brief', google_doc: null });
      await new DocWriteHandler().execute(makeCtx(input, repo));
      expect(update.mock.calls[0]![1].frontmatter).toEqual({ title: 'Brief', google_doc: null });
    });

    it('replace without frontmatter leaves the stored frontmatter alone', async () => {
      const { repo, update, input } = replaceWith(undefined);
      await new DocWriteHandler().execute(makeCtx(input, repo));
      expect(update.mock.calls[0]![1].frontmatter).toBeUndefined();
    });
  });

  describe('section-delete (#2339)', () => {
    const PATH = '/projects/x/brief.md';
    const body = '## Board mail\n\n- When: from the board\n\n## Newsletters\n\n- When: Substack\n';

    it('deletes the section, logs it, and reports the new version', async () => {
      const deleteSection = vi.fn().mockResolvedValue({
        ok: true,
        document: makeDoc({ version: 4, body: '## Newsletters\n\n- When: Substack\n' }),
      });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(makeDoc({ version: 3, body })), deleteSection });
      const result = await new DocWriteHandler().execute(makeCtx({
        path: PATH, mode: 'section-delete', section: ' Board mail ', expected_section_version: 2,
      }, repo));
      expect(result.success).toBe(true);
      if (result.success) {
        const data = result.data as { action?: string; document?: { version?: number } };
        expect(data.action).toBe('section-deleted');
        expect(data.document?.version).toBe(4);
      }
      // expectedVersion: the version read for the console-only check (#2360).
      expect(deleteSection).toHaveBeenCalledWith(PATH, {
        section: 'Board mail', expectedSectionVersion: 2, expectedVersion: 3, expectedId: 'doc-1',
      });
      // The folder's log.md (which the read mock reports as existing) gets an entry.
      expect(repo.append).toHaveBeenCalledWith('/projects/x/log.md', expect.objectContaining({
        content: expect.stringContaining('section-delete'),
      }));
    });

    it('fails on a missing section, without logging, so no removal is confirmed', async () => {
      const deleteSection = vi.fn().mockResolvedValue({ ok: false, missingSection: true, document: makeDoc({ body }) });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(makeDoc({ body })), deleteSection });
      const result = await new DocWriteHandler().execute(makeCtx({
        path: PATH, mode: 'section-delete', section: 'Coffee',
      }, repo));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/No section 'Coffee'.*nothing was deleted/);
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.append).not.toHaveBeenCalled();
    });

    it('returns conflict data on a section version mismatch', async () => {
      const deleteSection = vi.fn().mockResolvedValue({
        ok: false, conflict: true, document: makeDoc({ version: 5, sectionVersions: { 'Board mail': 3 } }),
      });
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(makeDoc({ body })), deleteSection });
      const result = await new DocWriteHandler().execute(makeCtx({
        path: PATH, mode: 'section-delete', section: 'Board mail', expected_section_version: 1,
      }, repo));
      expect(result.success).toBe(true);
      if (result.success) {
        const data = result.data as { conflict?: boolean; section_versions?: Record<string, number> };
        expect(data.conflict).toBe(true);
        expect(data.section_versions).toEqual({ 'Board mail': 3 });
      }
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('requires a section and an existing document', async () => {
      const noSection = await new DocWriteHandler().execute(makeCtx({ path: PATH, mode: 'section-delete' }, makeRepo()));
      expect(noSection.success).toBe(false);
      if (!noSection.success) expect(noSection.error).toMatch(/requires section/);

      const repo = makeRepo({ read: vi.fn().mockResolvedValue(null) });
      const noDoc = await new DocWriteHandler().execute(makeCtx({ path: PATH, mode: 'section-delete', section: 'A' }, repo));
      expect(noDoc.success).toBe(false);
      expect(repo.deleteSection).not.toHaveBeenCalled();
    });
  });

  describe('/shared/ write guard (#2338)', () => {
    const SHARED = '/shared/inbox/rules.md';

    function roster(): AgentRegistry {
      const registry = new AgentRegistry();
      registry.register('ceo-inbox', { role: 'specialist', description: 'inbox', pinnedDocPaths: [SHARED] });
      registry.register('editor', { role: 'specialist', description: 'editor', pinnedDocPaths: [SHARED] });
      registry.register('coordinator', { role: 'coordinator', description: 'coord', pinnedDocPaths: [] });
      return registry;
    }

    function sharedCtx(agentId: string | undefined, input: Record<string, unknown>, repo: WorkingDocsRepo): ToolContext {
      const ctx = makeCtx(input, repo) as unknown as Record<string, unknown>;
      ctx.agentId = agentId;
      ctx.agentRegistry = roster();
      return ctx as unknown as ToolContext;
    }

    it('rejects an agent that does not declare the path, without touching the repo', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(sharedCtx('coordinator', {
        path: SHARED, mode: 'create', type: 'agent-settings', body: 'x',
      }, repo));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/pinned_context/);
      expect(repo.read).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('rejects an undeclared path under /shared/ even for an agent that declares another', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(sharedCtx('ceo-inbox', {
        path: '/shared/calendar/rules.md', mode: 'create', type: 'agent-settings', body: 'x',
      }, repo));
      expect(result.success).toBe(false);
    });

    it('rejects a path that normalizes into a declared /shared/ document only when undeclared', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(sharedCtx('coordinator', {
        path: '/projects/../shared/inbox/rules.md', mode: 'create', type: 'agent-settings', body: 'x',
      }, repo));
      expect(result.success).toBe(false);
    });

    it('guards section-delete like every other mode (#2339)', async () => {
      const repo = makeRepo();
      const result = await new DocWriteHandler().execute(sharedCtx('coordinator', {
        path: SHARED, mode: 'section-delete', section: 'Board mail',
      }, repo));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/pinned_context/);
      expect(repo.deleteSection).not.toHaveBeenCalled();
    });

    it('rejects a call with no agent or no roster', async () => {
      const noAgent = await new DocWriteHandler().execute(sharedCtx(undefined, {
        path: SHARED, mode: 'create', type: 'agent-settings', body: 'x',
      }, makeRepo()));
      expect(noAgent.success).toBe(false);

      const ctx = makeCtx({ path: SHARED, mode: 'create', type: 'agent-settings', body: 'x' }, makeRepo());
      (ctx as { agentId?: string }).agentId = 'ceo-inbox';
      expect((await new DocWriteHandler().execute(ctx)).success).toBe(false);
    });

    it('lets every declaring agent write, and never stamps a task_id', async () => {
      const childId = '00000000-0000-4000-8000-000000000002';
      for (const agentId of ['ceo-inbox', 'editor']) {
        const create = vi.fn().mockResolvedValue(makeDoc({ path: SHARED }));
        const repo = makeRepo({ read: vi.fn().mockResolvedValue(null), create });
        const ctx = sharedCtx(agentId, { path: SHARED, mode: 'create', type: 'agent-settings', body: '## A' }, repo);
        (ctx as { taskMetadata?: Record<string, unknown> }).taskMetadata = { boundTask: { taskId: childId } };
        (ctx as { taskRepo?: unknown }).taskRepo = { resolveProjectRootTaskId: vi.fn(async () => childId) };
        const result = await new DocWriteHandler().execute(ctx);
        expect(result.success, agentId).toBe(true);
        expect((create.mock.calls[0]![0] as { taskId?: string | null }).taskId).toBeNull();
      }
    });

    it('refuses to create over an archived /shared/ document, even for a declaring agent', async () => {
      const create = vi.fn();
      const repo = makeRepo({
        read: vi.fn().mockResolvedValue(null),
        existsAtPath: vi.fn().mockResolvedValue(true),
        create,
      });
      const result = await new DocWriteHandler().execute(sharedCtx('ceo-inbox', {
        path: SHARED, mode: 'create', type: 'agent-settings', body: 'x',
      }, repo));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/archived by the principal.*restore it in the console/);
      expect(create).not.toHaveBeenCalled();
    });

    it('allows a principal-approved re-execution, which carries no agent', async () => {
      const create = vi.fn().mockResolvedValue(makeDoc({ path: SHARED }));
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(null), create });
      const ctx = sharedCtx(undefined, { path: SHARED, mode: 'create', type: 'agent-settings', body: 'x' }, repo);
      (ctx as { humanApproved?: boolean }).humanApproved = true;
      expect((await new DocWriteHandler().execute(ctx)).success).toBe(true);
      expect(create).toHaveBeenCalled();
    });

    // #2837 (R9): ceo-inbox pins the writing style document to read it, and pinning grants
    // write. Drain turns carry untrusted mail, so only the coordinator may change the voice.
    describe('writing style document (#2837)', () => {
      function styleCtx(agentId: string, input: Record<string, unknown>, repo: WorkingDocsRepo): ToolContext {
        const registry = new AgentRegistry();
        registry.register('ceo-inbox', { role: 'specialist', description: 'inbox', pinnedDocPaths: [SHARED, WRITING_STYLE_PATH] });
        registry.register('coordinator', { role: 'coordinator', description: 'coord', pinnedDocPaths: [WRITING_STYLE_PATH] });
        const ctx = makeCtx(input, repo) as unknown as Record<string, unknown>;
        ctx.agentId = agentId;
        ctx.agentRegistry = registry;
        return ctx as unknown as ToolContext;
      }

      it('refuses ceo-inbox in every mode, without touching the repo', async () => {
        for (const input of [
          { path: WRITING_STYLE_PATH, mode: 'create', type: 'agent-settings', body: 'x' },
          { path: WRITING_STYLE_PATH, mode: 'section-edit', section: 'Sign-off', body: 'x' },
        ]) {
          const repo = makeRepo();
          const result = await new DocWriteHandler().execute(styleCtx('ceo-inbox', input, repo));
          expect(result.success, input.mode).toBe(false);
          if (!result.success) expect(result.error).toMatch(/writing style/i);
          expect(repo.read).not.toHaveBeenCalled();
        }
      });

      it('lets the coordinator write it', async () => {
        const create = vi.fn().mockResolvedValue(makeDoc({ path: WRITING_STYLE_PATH }));
        const repo = makeRepo({ read: vi.fn().mockResolvedValue(null), create });
        const result = await new DocWriteHandler().execute(styleCtx('coordinator', {
          path: WRITING_STYLE_PATH, mode: 'create', type: 'agent-settings', body: 'x',
        }, repo));
        expect(result.success).toBe(true);
        expect(create).toHaveBeenCalled();
      });

      it('still lets ceo-inbox write its other /shared/ documents', async () => {
        const create = vi.fn().mockResolvedValue(makeDoc({ path: SHARED }));
        const repo = makeRepo({ read: vi.fn().mockResolvedValue(null), create });
        const result = await new DocWriteHandler().execute(styleCtx('ceo-inbox', {
          path: SHARED, mode: 'create', type: 'agent-settings', body: 'x',
        }, repo));
        expect(result.success).toBe(true);
      });
    });
  });

  // #2474 final fixes B1 (security review M1): the principal-mailbox send ledger is the autonomous
  // send cooldown and daily cap. Only PrincipalSendLedger writes it, through the repo directly.
  describe('principal-mailbox send ledger guard', () => {
    const LEDGER = '/scratch/principal-mailbox-sends/d1-1762500000000.md';
    const inputs: Array<[string, Record<string, unknown>]> = [
      ['create', { path: '/scratch/principal-mailbox-sends/forged.md', mode: 'create', type: 'principal-mailbox-send', body: '' }],
      ['append', { path: LEDGER, mode: 'append', content: 'x' }],
      ['replace', { path: LEDGER, mode: 'replace', type: 'note', body: '', expected_version: 1 }],
      ['section-edit', { path: LEDGER, mode: 'section-edit', section: 'A', content: 'x' }],
      ['section-delete', { path: LEDGER, mode: 'section-delete', section: 'A' }],
    ];

    it.each(inputs)('refuses %s under the ledger prefix, without touching the repo', async (_mode, input) => {
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(makeDoc({ path: LEDGER })) });
      const result = await new DocWriteHandler().execute(makeCtx(input, repo));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/record of sends from the principal's mailbox/);
      for (const method of ['read', 'create', 'append', 'update', 'editSection', 'deleteSection'] as const) {
        expect(repo[method], method).not.toHaveBeenCalled();
      }
    });

    it('refuses a path that normalizes or cases its way into the prefix, and a principal-approved replay too', async () => {
      for (const path of ['/projects/../scratch/principal-mailbox-sends/x.md', 'scratch/Principal-Mailbox-Sends/x.md', '/scratch/principal-mailbox-sends']) {
        const result = await new DocWriteHandler().execute(makeCtx({ path, mode: 'create', type: 'note', body: 'x' }));
        expect(result.success, path).toBe(false);
      }
      const ctx = makeCtx({ path: LEDGER, mode: 'replace', type: 'note', body: '' });
      (ctx as { humanApproved?: boolean }).humanApproved = true;
      expect((await new DocWriteHandler().execute(ctx)).success).toBe(false);
    });

    it('still writes elsewhere under /scratch', async () => {
      const create = vi.fn().mockResolvedValue(makeDoc({ path: '/scratch/principal-mailbox-sends-notes.md' }));
      const repo = makeRepo({ read: vi.fn().mockResolvedValue(null), create });
      const result = await new DocWriteHandler().execute(makeCtx({ path: '/scratch/principal-mailbox-sends-notes.md', mode: 'create', type: 'note', body: 'x' }, repo));
      expect(result.success).toBe(true);
    });
  });
  // #2360: a document marked `editable_by: console` is the console's, whatever its path.
  describe('console-only documents (editable_by)', () => {
    const PATH = '/meetings/notes/handbook.md';
    const consoleDoc = () => makeDoc({ path: PATH, frontmatter: { editable_by: 'console' } });
    const okWrite = () => ({ ok: true, document: consoleDoc() });
    const repoWith = (doc: WorkingDocRow | null) => makeRepo({
      read: vi.fn().mockResolvedValue(doc),
      create: vi.fn().mockResolvedValue(makeDoc({ path: PATH })),
      append: vi.fn().mockResolvedValue(okWrite()),
      update: vi.fn().mockResolvedValue(okWrite()),
      editSection: vi.fn().mockResolvedValue(okWrite()),
      deleteSection: vi.fn().mockResolvedValue(okWrite()),
    });
    const ctxFor = (input: Record<string, unknown>, repo: WorkingDocsRepo, humanApproved = false) => {
      const ctx = makeCtx(input, repo) as unknown as { humanApproved?: boolean };
      if (humanApproved) ctx.humanApproved = true;
      return ctx as unknown as ToolContext;
    };
    const MODES: Array<Record<string, unknown>> = [
      { mode: 'create', type: 'note', body: 'x' },
      { mode: 'append', content: 'x', expected_version: 1 },
      { mode: 'replace', body: 'x', expected_version: 1 },
      { mode: 'section-edit', section: 'Style', content: 'x' },
      { mode: 'section-delete', section: 'Style' },
    ];
    // Writes to documents other than log.md (each write also appends the folder's change log).
    const writes = (repo: WorkingDocsRepo) =>
      [repo.create, repo.append, repo.update, repo.editSection, repo.deleteSection]
        .flatMap((fn) => (fn as ReturnType<typeof vi.fn>).mock.calls)
        .filter(([target]) => !String(typeof target === 'string' ? target : (target as { path: string }).path).endsWith('/log.md'))
        .length;

    it('refuses every mode on a console-only document, without writing', async () => {
      for (const input of MODES) {
        const repo = repoWith(consoleDoc());
        const result = await new DocWriteHandler().execute(ctxFor({ path: PATH, ...input }, repo));
        expect(result.success, String(input.mode)).toBe(false);
        if (!result.success) expect(result.error).toMatch(/only in the console/);
        expect(writes(repo), String(input.mode)).toBe(0);
      }
    });

    it('fails closed on the key: any case, any value', async () => {
      const repo = repoWith(makeDoc({ path: PATH, frontmatter: { Editable_By: 'Console ' } }));
      const result = await new DocWriteHandler().execute(ctxFor({ path: PATH, mode: 'append', content: 'x', expected_version: 1 }, repo));
      expect(result.success).toBe(false);
    });

    it('allows a principal-approved re-execution in every mode but create (the document exists)', async () => {
      for (const input of MODES.filter((m) => m.mode !== 'create')) {
        const repo = repoWith(consoleDoc());
        const result = await new DocWriteHandler().execute(ctxFor({ path: PATH, ...input }, repo, true));
        expect(result.success, String(input.mode)).toBe(true);
        expect(writes(repo), String(input.mode)).toBe(1);
      }
    });

    it('refuses setting the key on a new or ordinary document, and removing or changing it, even approved', async () => {
      const ordinary = makeDoc({ path: '/projects/x/brief.md' });
      const cases: Array<[WorkingDocRow | null, Record<string, unknown>]> = [
        [null, { path: '/projects/x/new.md', mode: 'create', type: 'note', body: 'x', frontmatter: { editable_by: 'console' } }],
        [ordinary, { path: ordinary.path, mode: 'replace', body: 'x', expected_version: 1, frontmatter: { editable_by: 'console' } }],
        [consoleDoc(), { path: PATH, mode: 'replace', body: 'x', expected_version: 1, frontmatter: { title: 'Handbook' } }],
        [consoleDoc(), { path: PATH, mode: 'replace', body: 'x', expected_version: 1, frontmatter: { editable_by: 'anyone' } }],
      ];
      for (const [doc, input] of cases) {
        const repo = repoWith(doc);
        const result = await new DocWriteHandler().execute(ctxFor(input, repo, true));
        expect(result.success, JSON.stringify(input)).toBe(false);
        if (!result.success) expect(result.error).toMatch(/editable_by/);
        expect(writes(repo)).toBe(0);
      }
      // An approved replace that keeps the key as it is goes through.
      const keep = repoWith(consoleDoc());
      const kept = await new DocWriteHandler().execute(ctxFor(
        { path: PATH, mode: 'replace', body: 'x', expected_version: 1, frontmatter: { editable_by: 'console' } }, keep, true));
      expect(kept.success).toBe(true);
    });

    // An ordinary document read at version 1 that the console marks before the write lands
    // must not take the write: every mode is bound to the version the check passed.
    it('binds every write to the version the console-only check read', async () => {
      const ordinary = makeDoc({ path: '/meetings/notes/brief.md', version: 1 });
      for (const input of [
        { mode: 'append', content: 'x', expected_version: 2 },
        { mode: 'replace', body: 'x', expected_version: 2 },
      ]) {
        const repo = repoWith(ordinary);
        const result = await new DocWriteHandler().execute(ctxFor({ path: ordinary.path, ...input }, repo));
        expect(result.success, input.mode).toBe(true);
        if (result.success) expect((result.data as { conflict?: boolean; version?: number })).toMatchObject({ conflict: true, version: 1 });
        expect(writes(repo), input.mode).toBe(0);
      }
      // Every mode also names the document it checked: one archived and re-created at the same
      // path is back at version 1 under a new id.
      for (const [mode, fn, extra] of [
        ['append', 'append', { content: 'x', expected_version: 1 }],
        ['replace', 'update', { body: 'x', expected_version: 1 }],
        ['section-edit', 'editSection', { section: 'Style', content: 'x' }],
        ['section-delete', 'deleteSection', { section: 'Style' }],
      ] as const) {
        const repo = repoWith(ordinary);
        await new DocWriteHandler().execute(ctxFor({ path: ordinary.path, mode, ...extra }, repo));
        expect(repo[fn], mode).toHaveBeenCalledWith(ordinary.path, expect.objectContaining({
          expectedId: ordinary.id,
          ...(mode.startsWith('section') ? { expectedVersion: 1 } : {}),
        }));
      }
    });

    it('leaves ordinary documents alone', async () => {
      const brief = makeDoc({ path: '/meetings/notes/research-brief.md', frontmatter: { title: 'Brief' } });
      const repo = repoWith(brief);
      const result = await new DocWriteHandler().execute(ctxFor({ path: brief.path, mode: 'append', content: 'x', expected_version: 1 }, repo));
      expect(result.success).toBe(true);
      expect(writes(repo)).toBe(1);
    });
  });
});
