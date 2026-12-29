// task-refs.ts — structured links from a task to the email artifacts it waits on (#2920).
//
// Stored in tasks.refs (migration 138). Written by code from tool results (a draft tool's
// draft id and thread id, the message a triage turn is handling), never typed by the model
// from prose, so a send, a deleted draft or a reply on the thread can find the task.

import { isUuid } from '../util/uuid.js';

export const TASK_REF_KINDS = ['thread', 'draft', 'message'] as const;
export type TaskRefKind = (typeof TASK_REF_KINDS)[number];

export interface TaskRef {
  kind: TaskRefKind;
  /** Provider id (Nylas thread, draft or message id). */
  id: string;
  /** Id of the principal mailbox the id belongs to, when the writer knows it. Not used for matching. */
  mailbox?: string;
}

/** Longest id or mailbox id stored. Provider ids are far shorter; this bounds bad input. */
const MAX_REF_FIELD_LENGTH = 256;

/** Most refs a task keeps. A task touches a handful of drafts and threads, not hundreds. */
export const MAX_TASK_REFS = 50;

function isRefKind(value: unknown): value is TaskRefKind {
  return typeof value === 'string' && (TASK_REF_KINDS as readonly string[]).includes(value);
}

/**
 * A valid ref, or null. The id must be a non-empty, single-line string within the length
 * cap; the mailbox is dropped when it is not one.
 */
export function normalizeTaskRef(value: unknown): TaskRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, id, mailbox } = value as Record<string, unknown>;
  if (!isRefKind(kind) || typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (trimmed === '' || trimmed.length > MAX_REF_FIELD_LENGTH || /\s/.test(trimmed)) return null;
  const ref: TaskRef = { kind, id: trimmed };
  if (typeof mailbox === 'string' && mailbox.trim() !== '' && mailbox.length <= MAX_REF_FIELD_LENGTH) {
    ref.mailbox = mailbox.trim();
  }
  return ref;
}

/** The stored column, keeping only well-formed refs (the column is written by SQL). */
export function parseTaskRefs(value: unknown): TaskRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const ref = normalizeTaskRef(v);
    return ref ? [ref] : [];
  });
}

/**
 * Parse a `kind:id` filter string (task-list's `ref` input), e.g. `thread:abc123`. Returns an
 * error message for a malformed one so the tool can say what was wrong.
 */
export function parseTaskRefFilter(value: string): TaskRef | { error: string } {
  const sep = value.indexOf(':');
  const kind = sep > 0 ? value.slice(0, sep).trim() : '';
  const ref = normalizeTaskRef({ kind, id: sep > 0 ? value.slice(sep + 1) : '' });
  return ref ?? { error: `ref must be kind:id with kind one of ${TASK_REF_KINDS.join(', ')}; a task id goes in task_id, a tag in tag` };
}

/** The containment value that matches a ref regardless of its mailbox. */
export function taskRefContainment(ref: TaskRef): string {
  return JSON.stringify([{ kind: ref.kind, id: ref.id }]);
}

/** Statuses of a task still in play: a ref lookup for dedup or matching considers only these. */
export const ACTIVE_TASK_STATUSES: readonly string[] = ['open', 'in_progress', 'blocked', 'waiting'];

/**
 * Refs from a task tool's `thread_id` / `message_id` inputs (the email the agent is handling).
 * Blank or absent inputs add nothing; a present but malformed one is an error.
 */
export function emailRefsFromInput(input: { thread_id?: unknown; message_id?: unknown }): TaskRef[] | { error: string } {
  const refs: TaskRef[] = [];
  for (const [kind, field] of [['thread', 'thread_id'], ['message', 'message_id']] as const) {
    const value = input[field];
    if (value === undefined || value === null || value === '') continue;
    const ref = normalizeTaskRef({ kind, id: value });
    if (!ref) return { error: `${field} must be a single email ${kind} id` };
    refs.push(ref);
  }
  return refs;
}

/**
 * Task metadata key for the task a delegation or Bullpen consult serves (#2969). `delegate`
 * sets it from its `task_id` input; the Bullpen dispatcher sets it on a wake of a thread
 * opened with one only when that thread is the agent's sole pending thread. The ceo-inbox
 * draft tools link their draft to it when the call names no task of its own, unless the
 * runtime flagged it ambiguous (`SERVES_TASK_ID_AMBIGUOUS_KEY`).
 */
export const SERVES_TASK_ID_KEY = 'servesTaskId';

/**
 * An optional task id from a tool input. Absent or blank → no task; anything else must be a
 * UUID. Callers check it before any write, so a malformed id changes nothing.
 */
export function readOptionalTaskId(raw: unknown): { taskId?: string } | { invalid: true } {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'string' || !isUuid(raw.trim())) return { invalid: true };
  return { taskId: raw.trim() };
}

/**
 * Set by the runtime on a tool call's metadata when another Bullpen thread is pending, so a
 * draft could be for that one. The id stays (resume tokens still carry it); only the draft
 * tools stop linking through it.
 */
export const SERVES_TASK_ID_AMBIGUOUS_KEY = 'servesTaskIdAmbiguous';

/** The task id a delegation or consult carries in its task metadata, when it is a UUID. */
export function servedTaskId(metadata: Record<string, unknown> | undefined): string | undefined {
  const value = metadata?.[SERVES_TASK_ID_KEY];
  return typeof value === 'string' && isUuid(value) ? value : undefined;
}
