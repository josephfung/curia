// saved-output.ts — save large tool outputs to the conversation's scratch folder (#2877, ADR-074).
//
// A large successful result is stored in full as a `tool-output` document under
// `/scratch/<conversation segment>/tool-output/`. The model gets the result unchanged
// when it is small enough to inline, or its head plus a pointer to the saved document,
// which doc-read (offset/limit) and doc-search can read. Later turns see a list of
// these documents (src/agents/saved-outputs-block.ts) instead of fetching again.

import { randomBytes } from 'node:crypto';
import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import type { Logger } from '../logger.js';
import { scratchSegmentForConversation } from '../agents/document-workspace.js';
import { quotedActionText } from '../agents/turn-action-lines.js';

/** OKF `type` of a saved tool output. */
export const TOOL_OUTPUT_DOC_TYPE = 'tool-output';

/** Defaults for the `skillOutput` save settings (config/default.yaml). */
export const DEFAULT_SAVE_THRESHOLD = 8_000;
export const DEFAULT_INLINE_MAX_LENGTH = 40_000;

/** Longest output saved: past this the saved copy is cut too, and says so. */
export const SAVED_OUTPUT_MAX_CHARS = 5_000_000;

/** Longest a save may take before the call falls back to the plain cut. */
export const SAVE_TIMEOUT_MS = 500;

/** Tools that read documents already: their output is never copied (§1). */
export const DOCUMENT_READ_TOOLS: ReadonlySet<string> = new Set(['doc-read', 'doc-search', 'doc-list']);

/** Folder holding a conversation's saved outputs, with trailing slash. */
export function savedOutputFolder(conversationId: string): string {
  return `/scratch/${scratchSegmentForConversation(conversationId)}/tool-output/`;
}

/** Characters and lines of a saved body. */
export interface TextSize {
  total_chars: number;
  total_lines: number;
}

export function textSize(text: string): TextSize {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return { total_chars: text.length, total_lines: lines };
}

/** Input fields that name what a call fetched, most specific first. */
const LABEL_FIELDS = [
  'filename', 'file_name', 'attachment_id', 'attachmentId', 'path', 'url', 'query', 'q',
  'message_id', 'messageId', 'email_id', 'thread_id', 'threadId', 'event_id', 'spreadsheet_id',
  'range', 'contact_id', 'contactId', 'entity_id', 'name', 'title', 'id',
] as const;

/**
 * A short description of a call built from its input: the first identifying field,
 * quoted, redacted and capped like an action line. The tool name when none applies.
 */
export function savedOutputLabel(toolName: string, input: unknown): string {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const fields = input as Record<string, unknown>;
    for (const key of LABEL_FIELDS) {
      const label = quotedActionText(fields[key], 60);
      if (label) return label;
    }
  }
  return toolName;
}

export interface SaveToolOutputParams {
  repo: WorkingDocsRepo;
  conversationId: string;
  toolName: string;
  input: unknown;
  /** The full sanitized output: a string, or pretty-printed JSON for an object. */
  body: string;
  taskEventId?: string;
  agentId?: string;
  logger: Logger;
  now?: Date;
}

export interface SavedOutputRef extends TextSize {
  path: string;
  /** Present when the saved copy was cut at SAVED_OUTPUT_MAX_CHARS. */
  saved_chars?: number;
}

function utcStamp(now: Date): string {
  const iso = now.toISOString(); // 2026-12-12T18:04:05.123Z
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
}

/** Tool names become one path segment: anything outside a safe set is replaced. */
function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'tool';
}

/**
 * Store one output. Resolves to its reference, or rejects with the repo's error or a
 * timeout after `timeoutMs`. The caller falls back to the plain cut on rejection.
 */
export async function saveToolOutput(
  params: SaveToolOutputParams,
  timeoutMs: number = SAVE_TIMEOUT_MS,
): Promise<SavedOutputRef> {
  const now = params.now ?? new Date();
  const size = textSize(params.body);
  const cut = params.body.length > SAVED_OUTPUT_MAX_CHARS;
  const body = cut
    ? `${params.body.slice(0, SAVED_OUTPUT_MAX_CHARS)}\n[saved copy cut at ${SAVED_OUTPUT_MAX_CHARS} characters of ${size.total_chars}]`
    : params.body;
  const path = `${savedOutputFolder(params.conversationId)}${utcStamp(now)}-${safeSegment(params.toolName)}-${randomBytes(3).toString('hex')}.md`;

  const write = params.repo.create({
    path,
    type: TOOL_OUTPUT_DOC_TYPE,
    frontmatter: {
      tool: params.toolName,
      saved_at: now.toISOString(),
      ...(params.taskEventId ? { task_event_id: params.taskEventId } : {}),
      total_chars: size.total_chars,
      total_lines: size.total_lines,
      label: savedOutputLabel(params.toolName, params.input),
    },
    body,
    conversationId: params.conversationId,
    ...(params.agentId ? { agentId: params.agentId } : {}),
  });

  let timedOut = false;
  // A write still running at the timeout may land later: nothing in this turn points at
  // it, but the saved-outputs block lists it on later turns. A late failure is logged
  // here, so it never surfaces as an unhandled rejection.
  write.catch((err: unknown) => {
    if (timedOut) {
      params.logger.warn({ err, toolName: params.toolName, path }, 'saved tool output: write failed after the save timed out');
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`saving tool output timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([write, timeout]);
  } finally {
    clearTimeout(timer);
  }
  return { path, ...size, ...(cut ? { saved_chars: SAVED_OUTPUT_MAX_CHARS } : {}) };
}

/** Line the head ends on, so the model knows where to continue with doc-read. */
function nextOffsetAfterHead(head: string): number {
  // The head's last line may be partial: re-reading it is cheaper than skipping its rest.
  return textSize(head).total_lines;
}

function readMoreNote(path: string, nextOffset: number): string {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  return `Read the rest with doc-read (path "${path}", offset ${nextOffset}, limit as needed) or search it with doc-search (path_prefix "${folder}") instead of calling the tool again.`;
}

/** A string result cut to `inlineMaxLength`, with a trailing pointer to the saved copy. */
export function stringHeadWithPointer(text: string, ref: SavedOutputRef, inlineMaxLength: number): string {
  const head = text.slice(0, inlineMaxLength);
  return `${head}\n\n[Showing the first ${head.length} of ${ref.total_chars} characters (${ref.total_lines} lines). Full output saved to ${ref.path}. ${readMoreNote(ref.path, nextOffsetAfterHead(head))}]`;
}

/** An object result too large to inline, as a pointer plus the head of its pretty JSON. */
export function objectHeadWithPointer(
  pretty: string,
  ref: SavedOutputRef,
  inlineMaxLength: number,
): { saved_output: { path: string; total_chars: number; total_lines: number; note: string }; head: string } {
  const head = pretty.slice(0, inlineMaxLength);
  return {
    saved_output: {
      path: ref.path,
      total_chars: ref.total_chars,
      total_lines: ref.total_lines,
      note: `head holds the first ${head.length} characters of the pretty-printed JSON result. ${readMoreNote(ref.path, nextOffsetAfterHead(head))}`,
    },
    head,
  };
}

/**
 * A large doc-read result: the head of its pretty JSON plus a pointer to the original
 * document, which doc-read reads by range. No copy is saved.
 */
export function documentHeadWithPointer(
  pretty: string,
  documentPath: string,
  bodyLines: number | undefined,
  inlineMaxLength: number,
): { document_pointer: { path: string; total_chars: number; total_lines?: number; note: string }; head: string } {
  const head = pretty.slice(0, inlineMaxLength);
  return {
    document_pointer: {
      path: documentPath,
      total_chars: pretty.length,
      ...(bodyLines !== undefined ? { total_lines: bodyLines } : {}),
      note: `head holds the first ${head.length} characters of the result. Read the document in parts with doc-read offset/limit (body lines), not the whole document again.`,
    },
    head,
  };
}
