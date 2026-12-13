// saved-output.ts — save large tool outputs to the conversation's scratch folder (#2877, ADR-074).
//
// A large successful result is stored in full as a `tool-output` document under
// `/scratch/<conversation segment>/tool-output/`. The model gets the result unchanged
// when it is small enough to inline, or its head plus a pointer to the saved document,
// which doc-read (offset/limit) and doc-search can read. Later turns see a list of
// these documents (src/agents/saved-outputs-block.ts) instead of fetching again.

import { randomBytes } from 'node:crypto';
import * as yaml from 'js-yaml';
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

/**
 * Saved lines longer than this are wrapped, so doc-read can reach every part by line
 * (a minified page is one line). Ordinary text is saved exactly.
 */
export const SAVED_LINE_MAX_CHARS = 4_000;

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

/** The text a result is saved as, and how it was formed. */
export interface SavedForm {
  text: string;
  format: 'text' | 'yaml';
  /** Set when some line was longer than SAVED_LINE_MAX_CHARS and was wrapped. */
  wrappedAt?: number;
}

/** End index for a cut of `text` at `end` that never leaves half a surrogate pair behind. */
function safeCut(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.min(Math.max(end, 0), text.length);
  const last = text.charCodeAt(end - 1);
  return last >= 0xd800 && last <= 0xdbff && end > 1 ? end - 1 : end;
}

/** `text` cut to at most `max` UTF-16 code units, on a character boundary. */
export function cutText(text: string, max: number): string {
  return text.slice(0, safeCut(text, max));
}

/** Room kept inside a result's size cap for the pointer object around a head. */
const POINTER_ROOM_CHARS = 1_000;

/** Room kept for an object preview's pointer and copied fields (agent, sent, response, ...). */
const PREVIEW_ROOM_CHARS = 10_000;

/** Largest doc-read metadata field (version, section_versions, frontmatter) copied onto a preview. */
const PREVIEW_METADATA_MAX_CHARS = 1_500;

/** Indentation and markers YAML adds to a wrapped line. */
const YAML_INDENT_SLACK = 100;

/**
 * `text` cut so its JSON encoding (quotes, backslashes and newlines grow it) is at most
 * `budget` characters, as capOutput bounds a serialized result.
 */
function cutToEncodedLength(text: string, budget: number): string {
  let end = Math.max(budget, 0);
  for (;;) {
    const head = cutText(text, end);
    const encoded = JSON.stringify(head).length;
    if (encoded <= budget || head.length === 0) return head;
    // Shrink in proportion to the overshoot; at least one unit, so the loop always ends.
    end = Math.min(head.length - 1, Math.floor((head.length * budget) / encoded));
  }
}

/** Pieces of at most SAVED_LINE_MAX_CHARS code units, none starting or ending inside a pair. */
function splitLongLine(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < line.length) {
    // SAVED_LINE_MAX_CHARS >= 2, so the cut always moves forward.
    const end = safeCut(line, Math.min(start + SAVED_LINE_MAX_CHARS, line.length));
    parts.push(line.slice(start, end));
    start = end;
  }
  return parts;
}

function wrapLongLines(text: string): { text: string; wrapped: boolean } {
  let wrapped = false;
  const lines = text.split('\n').flatMap((line) => {
    if (line.length <= SAVED_LINE_MAX_CHARS) return [line];
    wrapped = true;
    return splitLongLine(line);
  });
  return { text: wrapped ? lines.join('\n') : text, wrapped };
}

/**
 * Copy of an object with every long string leaf broken into lines, so the YAML dump
 * stays parseable: breaking the dumped text would end block scalars early. A string
 * with a line longer than the limit is rewritten; the rest is untouched.
 */
function wrapStringLeaves(value: unknown, state: { wrapped: boolean }): unknown {
  if (typeof value === 'string') {
    // CRLF and lone CR become LF: a CR makes js-yaml quote the whole string on one line.
    const wrappedText = wrapLongLines(value.replace(/\r\n?/g, '\n'));
    if (wrappedText.wrapped) state.wrapped = true;
    return wrappedText.text;
  }
  if (Array.isArray(value)) return value.map((item) => wrapStringLeaves(item, state));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wrapStringLeaves(item, state)]));
  }
  return value;
}

/**
 * The saved text of a sanitized result. Objects are written as YAML, not JSON: JSON
 * escapes a string's line breaks, so a fetched page in a `body` field would be one line
 * that offset/limit cannot step through. YAML keeps them as block scalars.
 */
export function savedForm(sanitized: unknown, isString: boolean): SavedForm {
  if (isString) {
    const { text, wrapped } = wrapLongLines(sanitized as string);
    return { text, format: 'text', ...(wrapped ? { wrappedAt: SAVED_LINE_MAX_CHARS } : {}) };
  }
  const state = { wrapped: false };
  const text = yaml.dump(wrapStringLeaves(sanitized, state), { lineWidth: -1, noRefs: true, skipInvalid: true });
  // js-yaml writes a multi-line string holding a character it cannot print raw (a tab, a CR,
  // other control characters) as one double-quoted line with the breaks escaped. If any line
  // is still too long, wrap the dumped text itself: it is then plain text, not parseable YAML.
  if (text.split('\n').some((line) => line.length > SAVED_LINE_MAX_CHARS + YAML_INDENT_SLACK)) {
    return { text: wrapLongLines(text).text, format: 'text', wrappedAt: SAVED_LINE_MAX_CHARS };
  }
  return { text, format: 'yaml', ...(state.wrapped ? { wrappedAt: SAVED_LINE_MAX_CHARS } : {}) };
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
  /** The full sanitized output in its saved form (see savedForm). */
  saved: SavedForm;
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
  const full = params.saved.text;
  const size = textSize(full);
  const cut = full.length > SAVED_OUTPUT_MAX_CHARS;
  const body = cut
    ? `${cutText(full, SAVED_OUTPUT_MAX_CHARS)}\n[saved copy cut at ${SAVED_OUTPUT_MAX_CHARS} characters of ${size.total_chars}]`
    : full;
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
      format: params.saved.format,
      ...(params.saved.wrappedAt ? { long_lines_wrapped_at: params.saved.wrappedAt } : {}),
      label: savedOutputLabel(params.toolName, params.input),
    },
    body,
    // Copies, not notes: no backlinks, and no per-link inserts for attacker-sized text.
    skipLinks: true,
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

function readMoreNote(path: string, nextOffset: number, savedChars?: number): string {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  const cut = savedChars !== undefined ? `The saved copy holds only the first ${savedChars} characters. ` : '';
  return `${cut}Read the rest with doc-read (path "${path}", offset ${nextOffset}, limit as needed) or search it with doc-search (path_prefix "${folder}") instead of calling the tool again.`;
}

/** A string result cut to `inlineMaxLength`, with a trailing pointer to the saved copy. */
export function stringHeadWithPointer(text: string, ref: SavedOutputRef, inlineMaxLength: number): string {
  const head = cutText(text, inlineMaxLength);
  return `${head}\n\n[Showing the first ${head.length} of ${ref.total_chars} characters (${ref.total_lines} lines). Full output saved to ${ref.path}. ${readMoreNote(ref.path, nextOffsetAfterHead(head), ref.saved_chars)}]`;
}

/** Longest delegate field copied onto a preview (content-block-relay's own caps are tighter). */
const PREVIEW_FIELD_CHARS = 500;
const PREVIEW_RESPONSE_CHARS = 1_500;
const PREVIEW_SENT_MAX = 40;

/** `text` cut to about `max` code units, keeping both ends when it is longer. */
function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  let tailStart = text.length - half;
  const first = text.charCodeAt(tailStart);
  if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
  return `${cutText(text, half)}\n[…]\n${text.slice(tailStart)}`;
}

/** Scalar delegate fields content-block-relay reads off the audit row (DELEGATE_FACT_KEYS). */
const DELEGATE_PREVIEW_FACT_KEYS = [
  'declined', 'failed', 'blocked', 'possibly_succeeded', 'in_flight', 'in_progress', 'paused',
  'needs_clarification', 'reason', 'cause', 'message', 'question', 'done', 'total', 'next',
  'work_product',
] as const;

/** The delegate result fields the prior-turn rewrite reads, bounded, so a preview keeps them. */
function delegateAttribution(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof fields['agent'] === 'string') out['agent'] = cutText(fields['agent'], PREVIEW_FIELD_CHARS);
  if (Array.isArray(fields['sent'])) {
    out['sent'] = (fields['sent'] as unknown[])
      .filter((item): item is string => typeof item === 'string')
      .slice(0, PREVIEW_SENT_MAX)
      .map((item) => cutText(item, PREVIEW_FIELD_CHARS));
  }
  // Only whether drafts exist is read; their content stays in the saved copy.
  if (Array.isArray(fields['draft_emails']) && fields['draft_emails'].length > 0) out['draft_emails'] = [{}];
  if (typeof fields['next_step'] === 'string') out['next_step'] = cutText(fields['next_step'], PREVIEW_FIELD_CHARS);
  if (typeof fields['response'] === 'string') out['response'] = clipMiddle(fields['response'], PREVIEW_RESPONSE_CHARS);
  for (const key of DELEGATE_PREVIEW_FACT_KEYS) {
    const value = fields[key];
    if (typeof value === 'boolean' || typeof value === 'number') out[key] = value;
    else if (typeof value === 'string') {
      // The finished draft of a declined delegation: long like `response`, so clipped alike.
      out[key] = key === 'work_product' ? clipMiddle(value, PREVIEW_RESPONSE_CHARS) : cutText(value, PREVIEW_FIELD_CHARS);
    }
  }
  return out;
}

/**
 * What the tool.result audit row reads off a result's fields, so a preview keeps them:
 * the mailbox ids (`data.mailbox`, `data.messages[*].mailbox`; AuditLogRepo mailbox
 * attribution, #2475), DraftProvenance's draft fields, and the delegate fields the
 * prior-turn rewrite reads (content-block-relay), bounded.
 */
function mailboxAttribution(sanitized: unknown): Record<string, unknown> {
  if (sanitized === null || typeof sanitized !== 'object' || Array.isArray(sanitized)) return {};
  const fields = sanitized as Record<string, unknown>;
  // The fields DraftProvenance reads off a draft tool's audit row (draft-provenance.ts
  // parseResult): without them a previewed draft would read as the principal's own and
  // skip the send path's identity check.
  const draftFields: Record<string, unknown> = {};
  if (typeof fields['draft_id'] === 'string') draftFields['draft_id'] = fields['draft_id'];
  if (typeof fields['already_exists'] === 'boolean') draftFields['already_exists'] = fields['already_exists'];
  if (typeof fields['reply_to_message_id'] === 'string') draftFields['reply_to_message_id'] = fields['reply_to_message_id'];
  const movedFrom = fields['moved_from'];
  if (movedFrom !== null && typeof movedFrom === 'object' && !Array.isArray(movedFrom)) {
    const from = movedFrom as Record<string, unknown>;
    draftFields['moved_from'] = {
      ...(typeof from['draft_id'] === 'string' ? { draft_id: from['draft_id'] } : {}),
      ...(typeof from['mailbox'] === 'string' ? { mailbox: from['mailbox'] } : {}),
    };
  }
  const ids = new Set<string>();
  if (Array.isArray(fields['messages'])) {
    for (const message of fields['messages'] as unknown[]) {
      const id = message !== null && typeof message === 'object' ? (message as Record<string, unknown>)['mailbox'] : undefined;
      if (typeof id === 'string') ids.add(id);
    }
  }
  return {
    ...draftFields,
    ...delegateAttribution(fields),
    ...(typeof fields['mailbox'] === 'string' ? { mailbox: fields['mailbox'] } : {}),
    ...(ids.size > 0 ? { messages: [...ids].map((mailbox) => ({ mailbox })) } : {}),
  };
}

/**
 * A head of `text` cut to `inlineMaxLength` and, when the result's `maxLength` is known,
 * also so its JSON encoding leaves room for the pointer and copied fields under it
 * (quotes, backslashes and newlines grow it; capOutput bounds the same way, #1487).
 */
function boundedHead(text: string, inlineMaxLength: number, maxLength?: number): string {
  const head = cutText(text, inlineMaxLength);
  if (maxLength === undefined) return head;
  const room = Math.min(PREVIEW_ROOM_CHARS, Math.floor(maxLength / 2));
  return cutToEncodedLength(head, maxLength - room);
}

/** An object result too large to inline, as a pointer plus the head of its saved copy. */
export function objectHeadWithPointer(
  savedText: string,
  ref: SavedOutputRef,
  inlineMaxLength: number,
  sanitized?: unknown,
  maxLength?: number,
  format: SavedForm['format'] = 'yaml',
): { saved_output: { path: string; total_chars: number; total_lines: number; note: string }; head: string } & Record<string, unknown> {
  const head = boundedHead(savedText, inlineMaxLength, maxLength);
  return {
    ...mailboxAttribution(sanitized),
    saved_output: {
      path: ref.path,
      total_chars: ref.total_chars,
      total_lines: ref.total_lines,
      note: `head holds the first ${head.length} characters of the result, saved as ${format === 'yaml' ? 'YAML' : 'plain text (long lines wrapped)'}.${readMoreNote(ref.path, nextOffsetAfterHead(head), ref.saved_chars)}`,
    },
    head,
  };
}

/**
 * A large doc-read result: the head of the text it returned plus a pointer to the
 * original document and the body line to continue from. No copy is saved.
 */
export function documentHeadWithPointer(
  fields: Record<string, unknown>,
  inputOffset: number | undefined,
  inlineMaxLength: number,
  maxLength: number = inlineMaxLength,
): Record<string, unknown> {
  const path = typeof fields['path'] === 'string' ? fields['path'] : '';
  const isSection = typeof fields['section'] === 'string';
  const text = typeof fields['content'] === 'string'
    ? fields['content']
    : typeof fields['body'] === 'string' ? fields['body'] : JSON.stringify(fields);
  let head = boundedHead(text, inlineMaxLength, maxLength);
  // The first line alone is longer than the head: a continuation by line would repeat this
  // head forever. Give that read the wider maxLength cut, and skip the line if it still doesn't fit.
  const firstLineTooLong = !head.includes('\n') && head.length < text.length;
  if (firstLineTooLong) head = cutToEncodedLength(text, maxLength - Math.min(POINTER_ROOM_CHARS, Math.floor(maxLength / 10)));
  const bodyLines = typeof fields['total_lines'] === 'number'
    ? fields['total_lines']
    : typeof fields['body'] === 'string' ? textSize(fields['body']).total_lines : undefined;
  // A range read starts at its offset; a whole-body read at line 1. A section has no body
  // line numbers, so it gets no next_offset.
  const start = typeof fields['content'] === 'string' ? (inputOffset ?? 1) : 1;
  const headLines = textSize(head).total_lines;
  const lineCut = firstLineTooLong && headLines === 1 && head.length < text.length;
  // The widened head can hold the whole text: its last line is complete, so continue past it.
  const allShown = head.length >= text.length;
  // A whole-body read whose head holds everything has nothing left to continue.
  const nothingLeft = allShown && typeof fields['body'] === 'string';
  const nextOffset = isSection || nothingLeft ? undefined : start + (lineCut ? 1 : allShown ? headLines : headLines - 1);
  // doc-write's append and replace modes need `expected_version` from this read, so the small
  // metadata survives the cut. Frontmatter is copied only when it is bounded.
  const metadata: Record<string, unknown> = {};
  for (const key of ['version', 'section_versions', 'type', 'updated_at', 'frontmatter']) {
    const value = fields[key];
    if (value !== undefined && JSON.stringify(value).length <= PREVIEW_METADATA_MAX_CHARS) metadata[key] = value;
  }
  return {
    found: true,
    ...metadata,
    document_pointer: {
      path,
      ...(bodyLines !== undefined ? { total_lines: bodyLines } : {}),
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      note: nextOffset !== undefined
        ? `head holds the first ${head.length} characters${lineCut ? ' of one very long line; the rest of that line is not shown (doc-search can find text in it)' : ''}. Continue with doc-read offset ${nextOffset} and a smaller limit, not the whole document again.`
        : nothingLeft
          ? `head holds the whole body (${head.length} characters); version and metadata are kept alongside it.`
          : `head holds the first ${head.length} characters of the section. Read the rest with doc-read offset/limit over the body.`,
    },
    head,
  };
}
