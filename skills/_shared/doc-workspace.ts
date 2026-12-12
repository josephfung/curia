// Shared helpers for doc-* skills (#1209).

import type { ToolContext, ToolResult } from '../../src/skills/types.js';
import type { WorkingDocRow, WorkingDocWriteResult } from '../../src/db/working-docs-repo.js';
import { toLocalIso, formatDisplayTimezone } from '../../src/time/timestamp.js';
import {
  appendDirectoryLogEntry,
  buildIndexProjection,
  extractSectionContent,
  grepDocuments,
  indexPathForDirectory,
  normalizeDirectoryPrefix,
  RESERVED_LEAF_NAMES,
  LOG_FILENAME,
  ttlDaysFrontmatterWarning,
} from '../../src/agents/document-workspace.js';
import { normalizeDocPath } from '../../src/memory/okf.js';
import { sanitizeOutput } from '../../src/skills/sanitize.js';

export function requireWorkingDocs(ctx: ToolContext): ToolResult | null {
  if (!ctx.workingDocs) {
    ctx.log.error('doc-*: workingDocs not available');
    return { success: false, error: 'Document workspace not available — database not configured' };
  }
  return null;
}

/**
 * Metadata of a written document, as every successful doc-write mode returns it.
 * No `body`: echoing the whole document back on each write filled context with
 * text the model just sent (#2877). doc-read returns the body.
 */
export function mapDocumentRow(doc: WorkingDocRow, timezone: string) {
  const updatedUnix = Math.floor(new Date(doc.updatedAt).getTime() / 1000);
  const createdUnix = Math.floor(new Date(doc.createdAt).getTime() / 1000);
  return {
    path: doc.path,
    type: doc.type,
    frontmatter: doc.frontmatter,
    version: doc.version,
    section_versions: doc.sectionVersions,
    byte_size: doc.byteSize,
    task_id: doc.taskId,
    conversation_id: doc.conversationId,
    agent_id: doc.agentId,
    created_at: toLocalIso(createdUnix, timezone),
    updated_at: toLocalIso(updatedUnix, timezone),
    displayTimezone: formatDisplayTimezone(timezone, new Date()),
  };
}

export function mapWriteConflict(result: WorkingDocWriteResult, timezone: string) {
  if (result.ok) return null;
  const updatedUnix = Math.floor(new Date(result.document.updatedAt).getTime() / 1000);
  return {
    conflict: true,
    path: result.document.path,
    version: result.document.version,
    section_versions: result.document.sectionVersions,
    updated_at: toLocalIso(updatedUnix, timezone),
    displayTimezone: formatDisplayTimezone(timezone, new Date()),
  };
}

export async function appendDirectoryLog(
  ctx: ToolContext,
  documentPath: string,
  operation: string,
  summary: string,
  _taskId?: string,
): Promise<void> {
  // Intentionally ignore `_taskId`: directory log.md is shared across tasks in the
  // folder and must stay unowned so one project's archival cannot remove the audit trail
  // (#1819 CodeRabbit).
  void _taskId;
  await appendDirectoryLogEntry(ctx.workingDocs!, ctx.log, {
    documentPath,
    operation,
    summary,
    conversationId: ctx.conversationId ?? undefined,
    agentId: ctx.agentId ?? undefined,
    source: 'doc-write',
  });
}

export async function listDirectoryProjection(
  ctx: ToolContext,
  prefix: string,
): Promise<{ directory: string; index_path: string; manifest: string; documents: WorkingDocRow[] }> {
  const repo = ctx.workingDocs!;
  const directory = normalizeDirectoryPrefix(prefix);
  const documents = await repo.listByPrefix(directory);
  const manifest = buildIndexProjection(directory, documents);
  return {
    directory,
    index_path: indexPathForDirectory(directory),
    manifest,
    documents,
  };
}

/** A 1-based line range of a document body for doc-read (#2877). */
export interface LineRange {
  /** First line, 1-based. Default 1. */
  offset?: number;
  /** Number of lines. Default: to the end of the body. */
  limit?: number;
  /** Characters to skip at the start of the first line, to continue a line cut by the cap. Default 0. */
  charOffset?: number;
}

/**
 * Most characters one doc-read range returns. The execution layer replaces a result over
 * 200,000 serialized characters with a truncated string, losing `next_offset` with it;
 * 32,000 leaves room for JSON escaping (up to 6x for control characters) and metadata.
 */
export const MAX_RANGE_CHARS = 32_000;

/**
 * Lines `offset`..`offset + limit - 1` of `body`, cut short once the page reaches
 * MAX_RANGE_CHARS. `next_offset` is the line to read next, or null when the range reaches
 * the end of the body. A first line longer than the cap comes back cut, with
 * `line_truncated: true`; `next_offset` is then that same line and `next_char_offset` the
 * character to continue from (pass both back as `offset` and `char_offset`).
 */
export function sliceLines(
  body: string,
  range: LineRange,
): {
  content: string;
  total_lines: number;
  next_offset: number | null;
  line_truncated?: true;
  next_char_offset?: number;
} {
  // Sanitize with the whole body in view, before any cut: the execution layer sanitizes each
  // returned string on its own, so a credential split across two pages (a char_offset that
  // starts past its prefix) or a multiline <system> block whose opening tag sits on another
  // page would reach the model as fragments the sanitizer cannot recognise. This is the same
  // pass a full read gets (tag characters, dangerous tags, secrets). Offsets index the
  // sanitized text; every next_char_offset comes from this function, so they agree.
  const lines = sanitizeOutput(body).split('\n');
  const total = lines.length;
  const start = Math.max(0, (range.offset ?? 1) - 1);
  if (start >= total) return { content: '', total_lines: total, next_offset: null };
  const wanted = range.limit === undefined ? total : Math.min(total, start + range.limit);

  const charOffset = range.charOffset ?? 0;
  const first = lines[start]!.slice(charOffset);
  if (first.length > MAX_RANGE_CHARS) {
    // Don't cut a surrogate pair in half.
    let cut = MAX_RANGE_CHARS;
    const last = first.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    return {
      content: first.slice(0, cut),
      total_lines: total,
      next_offset: start + 1,
      line_truncated: true,
      next_char_offset: charOffset + cut,
    };
  }

  const parts = [first];
  let chars = first.length;
  let end = start + 1;
  while (end < wanted) {
    const cost = lines[end]!.length + 1;
    if (chars + cost > MAX_RANGE_CHARS) break;
    // A later line over the cap is not cut here: it starts the next page, as its first line.
    parts.push(lines[end]!);
    chars += cost;
    end += 1;
  }
  return { content: parts.join('\n'), total_lines: total, next_offset: end < total ? end + 1 : null };
}

export async function readDocument(
  ctx: ToolContext,
  path: string,
  section?: string,
  range?: LineRange,
): Promise<ToolResult> {
  const guard = requireWorkingDocs(ctx);
  if (guard) return guard;

  const normalized = normalizeDocPath(path);
  const doc = await ctx.workingDocs!.read(normalized);
  if (!doc) {
    return { success: true, data: { found: false, path: normalized } };
  }

  const timezone = ctx.timezone ?? 'UTC';
  const sectionResult = extractSectionContent(doc.body, section);
  const displayTimezone = timezone === 'UTC' ? 'UTC' : formatDisplayTimezone(timezone, new Date());
  const updatedUnix = Math.floor(new Date(doc.updatedAt).getTime() / 1000);
  const data: Record<string, unknown> = {
    found: true,
    path: doc.path,
    type: doc.type,
    frontmatter: doc.frontmatter,
    version: doc.version,
    section_versions: doc.sectionVersions,
    updated_at: toLocalIso(updatedUnix, timezone),
    displayTimezone,
  };
  if (range) {
    Object.assign(data, sliceLines(doc.body, range));
  } else if (section && section.trim()) {
    data.section = sectionResult.section ?? section.trim();
    data.content = sectionResult.content;
    data.section_found = sectionResult.found === true;
  } else {
    data.body = doc.body;
    data.okf = ctx.workingDocs!.toOkf(doc);
  }
  return { success: true, data };
}

export async function searchDocuments(
  ctx: ToolContext,
  query: string,
  pathPrefix?: string,
): Promise<ToolResult> {
  const guard = requireWorkingDocs(ctx);
  if (guard) return guard;

  const prefix = pathPrefix ? normalizeDirectoryPrefix(pathPrefix) : '/';
  const documents = await ctx.workingDocs!.listByPrefix(prefix);
  const matches = grepDocuments(documents, query);
  const timezone = ctx.timezone ?? 'UTC';
  const displayTimezone = timezone === 'UTC' ? 'UTC' : formatDisplayTimezone(timezone, new Date());
  return {
    success: true,
    data: {
      query,
      path_prefix: prefix,
      match_count: matches.length,
      matches: matches.map(m => ({
        path: m.path,
        line_number: m.lineNumber,
        line: m.line,
      })),
      displayTimezone,
    },
  };
}

export function validateWritePath(path: string, _mode: string): string | null {
  const normalized = normalizeDocPath(path);
  const leaf = normalized.split('/').pop() ?? '';
  if (!RESERVED_LEAF_NAMES.has(leaf)) return null;
  if (leaf === LOG_FILENAME) {
    return `Cannot write to reserved file ${leaf} — log entries are appended automatically by doc-write`;
  }
  return `Cannot write to reserved file ${leaf} — use doc-list for the index projection`;
}

export { ttlDaysFrontmatterWarning };
