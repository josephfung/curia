// document.ts — the principal's writing style, held as a pinned working document.
//
// The document at WRITING_STYLE_PATH is LLM input with no fixed layout (design,
// "Format"): no code parses its structure. Only the migration renderer's output is
// specified, and readers treat the body as opaque prose. This module only knows
// where the document lives and how to read/write it with optimistic concurrency.

import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import { editableBy } from '../memory/console-only-docs.js';

export const WRITING_STYLE_PATH = '/shared/principal/writing-style.md';
export const WRITING_STYLE_DOC_TYPE = 'agent-settings';
export const WRITING_STYLE_TITLE = 'Writing style';

export type WriteWritingStyleResult =
  | { ok: true; version: number }
  | { ok: false; reason: 'conflict' | 'archived' | 'console-only' };

/** The live document's body and version, or null when none is at the path. */
export async function readWritingStyle(
  repo: Pick<WorkingDocsRepo, 'read'>,
): Promise<{ body: string; version: number } | null> {
  const doc = await repo.read(WRITING_STYLE_PATH);
  return doc ? { body: doc.body, version: doc.version } : null;
}

/**
 * Write the document. `expectedVersion: null` creates it; a number updates it
 * only if the live version still matches.
 */
export async function writeWritingStyle(
  repo: Pick<WorkingDocsRepo, 'read' | 'create' | 'update' | 'existsAtPath'>,
  body: string,
  expectedVersion: number | null,
  agentId?: string,
): Promise<WriteWritingStyleResult> {
  if (expectedVersion !== null) {
    // Honour the generic console-only lock (#2360): if the principal set this document to be
    // edited only in the console, no agent-side writer changes it. Key presence is the lock, as in
    // doc-write's consoleOnlyWriteError (any value, a blank one included, fails closed).
    const live = await repo.read(WRITING_STYLE_PATH);
    if (live && editableBy(live.frontmatter) !== undefined) return { ok: false, reason: 'console-only' };
    // Stamp the writer on updates as well as creates, so the row names who last changed it.
    const result = await repo.update(WRITING_STYLE_PATH, {
      body,
      expectedVersion,
      ...(agentId !== undefined ? { agentId } : {}),
    });
    return result.ok
      ? { ok: true, version: result.document.version }
      : { ok: false, reason: 'conflict' };
  }

  // Create path. `read` sees only live rows, so an occupied path with no live row
  // is an archived document: never create a second one over an archive.
  if (!(await repo.read(WRITING_STYLE_PATH)) && (await repo.existsAtPath(WRITING_STYLE_PATH))) {
    return { ok: false, reason: 'archived' };
  }

  try {
    const created = await repo.create({
      path: WRITING_STYLE_PATH,
      type: WRITING_STYLE_DOC_TYPE,
      frontmatter: { title: WRITING_STYLE_TITLE },
      body,
      // Durable doc: explicit null keeps it from being archived with a task.
      taskId: null,
      ...(agentId !== undefined ? { agentId } : {}),
    });
    return { ok: true, version: created.version };
  } catch (err) {
    // A concurrent writer took the unique path between our check and the insert.
    // Only a duplicate-path violation (23505) with their live document visible is a lost race.
    // Any other failure, a dropped connection included, may have committed our write: it propagates
    // rather than being reported as "nothing was changed".
    if ((err as { code?: string }).code === '23505' && (await repo.read(WRITING_STYLE_PATH))) {
      return { ok: false, reason: 'conflict' };
    }
    throw err;
  }
}
