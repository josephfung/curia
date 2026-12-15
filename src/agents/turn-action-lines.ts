/**
 * One line per side-effecting tool call, for the turn's action record (#2914).
 *
 * Lines are built here, in code, from the call's input. From the result only
 * validated ids, boolean outcome flags and a specialist's own code-built
 * action lines are read; the error text is matched for a timeout and never
 * copied. Tool-result text and message bodies, subjects and page text never go
 * into a line. A title or task text the model chose may still repeat someone's
 * words: it is quoted, redacted for credentials, capped, and the history header
 * says quoted text is data. Read-only tools have no describer and produce no line.
 */

import { isOverflowLine, sanitizeActionText } from '../memory/turn-actions.js';
import { createSecretPatterns } from '../security/secret-patterns.js';

type Fields = Record<string, unknown>;

/** How the call ended, as far as the record is concerned. */
type ActionOutcome = 'done' | 'failed' | 'partial' | 'pending';

interface ActionPhrase {
  /** Past tense, for a call that did its work: "created task". */
  past: string;
  /** Base form, for a call that did not: "create task". */
  base: string;
  /** Id of the thing acted on, when known. */
  id?: string;
  /** Key parameters, already formatted. */
  detail?: string;
  /** Overrides the outcome read from the result (e.g. a hold that was not placed). */
  outcome?: ActionOutcome;
  /** Trailing note appended after the detail. */
  suffix?: string;
}

type Describer = (input: Fields, data: Fields | undefined) => ActionPhrase | null;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,79}$/;

function asFields(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

/** An id is shown only when it looks like one, so free text in an id field cannot ride along. */
function idOf(value: unknown): string | undefined {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
}

function text(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Credentials are redacted before the cut, so a key pasted into a title cannot reach later prompts.
  let redacted = value;
  for (const pattern of createSecretPatterns()) redacted = redacted.replace(pattern, '[REDACTED]');
  const clean = sanitizeActionText(redacted, maxChars);
  return clean.length > 0 ? clean : undefined;
}

function quoted(value: unknown, maxChars = 80): string | undefined {
  const clean = text(value, maxChars);
  return clean === undefined ? undefined : `"${clean.replace(/"/g, "'")}"`;
}

/** A value quoted, redacted and capped as action lines do: for labels shown in later prompts (#2877). */
export const quotedActionText = quoted;

/**
 * Formats for unquoted values. Each one is a timestamp, a word or a cron expression: a
 * value outside its format is left out of the line rather than shown as free text.
 */
const TIME = /^[0-9][0-9T:+\-.Z ]{1,39}$/;
const WORD = /^[A-Za-z0-9_-]{1,40}$/;
const CRON = /^[0-9A-Z*/,?#-]{1,20}( [0-9A-Z*/,?#-]{1,20}){4,6}$/;

function field(label: string, value: unknown, format: RegExp): string | undefined {
  return typeof value === 'string' && format.test(value) ? `${label} ${value}` : undefined;
}

function join(...parts: Array<string | undefined | false>): string | undefined {
  const kept = parts.filter((part): part is string => typeof part === 'string' && part.length > 0);
  return kept.length > 0 ? kept.join(', ') : undefined;
}

function recipient(input: Fields): string | undefined {
  if (input['group_id'] !== undefined) return 'to a group';
  const to = idOf(input['recipient']);
  return to === undefined ? undefined : `to ${to}`;
}

/**
 * Field names the handler reports as written, never the model's input keys: an
 * input key is free text (a sign-in code could sit in one), and the handler
 * refuses unknown fields, so `updated_fields` holds canonical names only.
 */
function fieldNames(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value.filter((name): name is string => typeof name === 'string' && WORD.test(name)).slice(0, 6);
  return names.length > 0 ? `fields ${names.join(', ')}` : undefined;
}

function sendTo(input: Fields): string | undefined {
  const to = input['to'];
  const ids = (Array.isArray(to) ? to : [to]).map(idOf).filter((id): id is string => id !== undefined);
  return ids.length > 0 ? `to ${ids.slice(0, 3).join(', ')}` : undefined;
}

/** A send the relay budget held for the principal's digest was queued, not delivered. */
function digestHold(data: Fields | undefined): Pick<ActionPhrase, 'outcome' | 'suffix'> {
  return data?.['deferred_to_digest'] === true
    ? { outcome: 'pending', suffix: 'held for the digest, not delivered yet; do not send it again' }
    : {};
}

const WEB_SEND_CHANNELS:Record<string, { past: string; base: string } | undefined> = {
  web: { past: 'sent an app message', base: 'send an app message' },
  signal: { past: 'sent a Signal message', base: 'send a Signal message' },
  sms: { past: 'sent an SMS', base: 'send an SMS' },
  slack: { past: 'sent a Slack message', base: 'send a Slack message' },
  email: { past: 'sent an email', base: 'send an email' },
};

/** A draft saved in the principal's mailbox; an existing draft is reported, not created. */
const draftSaved: Describer = (_input, data) => ({
  past: data?.['already_exists'] === true ? 'found existing email draft' : 'saved email draft',
  base: 'save email draft',
  id: idOf(data?.['draft_id']),
  // The compose tool succeeds without saving when it needs the mailbox chosen first.
  ...(data?.['needs_mailbox'] === true && { outcome: 'failed' as const }),
});

const draftSent: Describer = (input) => ({ past: 'sent email draft', base: 'send email draft', id: idOf(input['draft_id']) });

const DESCRIBERS: Record<string, Describer> = {
  'task-create': (input, data) => ({
    past: 'created task',
    base: 'create task',
    id: idOf(data?.['task_id']),
    detail: join(quoted(input['title']), field('wake', input['wake_at'], TIME), field('due', input['due_at'], TIME)),
  }),
  'task-update': (input) => ({
    past: 'updated task',
    base: 'update task',
    id: idOf(input['task_id']),
    detail: join(
      field('status', input['status'], WORD),
      field('wake', input['wake_at'], TIME),
      field('due', input['due_at'], TIME),
      field('owner', input['owner'], WORD),
      typeof input['progress_note'] === 'string' && 'added a note',
    ),
  }),
  'task-complete': (input, data) => ({
    // Another turn did the completion (#2858): don't list a second one.
    past: data?.['already_completed'] === true ? 'found task already completed' : 'completed task',
    base: 'complete task',
    id: idOf(input['task_id']),
  }),
  'scheduler-create': (input, data) => ({
    past: 'scheduled job',
    base: 'schedule job',
    id: idOf(data?.['jobId']),
    detail: join(
      field('for', input['agent_id'], WORD),
      field('at', input['run_at'], TIME),
      field('cron', input['cron_expr'], CRON),
      quoted(input['task'], 60),
    ),
  }),
  'scheduler-update': (input) => ({
    past: 'updated scheduled job',
    base: 'update scheduled job',
    id: idOf(input['job_id']),
    detail: join(field('action', input['action'], WORD), field('at', input['run_at'], TIME), field('cron', input['cron_expr'], CRON)),
  }),
  'scheduler-cancel': (input) => ({
    past: 'cancelled scheduled job',
    base: 'cancel scheduled job',
    id: idOf(input['job_id']),
  }),
  'signal-send': (input, data) => ({ past: 'sent a Signal message', base: 'send a Signal message', detail: recipient(input), ...digestHold(data) }),
  'slack-send': (input, data) => ({ past: 'sent a Slack message', base: 'send a Slack message', detail: recipient(input), ...digestHold(data) }),
  'web-send': (input, data) => {
    // The phone send falls back to another channel; the record names the one that took it.
    const via = typeof data?.['channel'] === 'string' ? WEB_SEND_CHANNELS[data['channel']] : undefined;
    return { past: via?.past ?? 'sent an app message', base: via?.base ?? 'send an app message', detail: recipient(input), ...digestHold(data) };
  },
  'sms-send': (input, data) => ({ past: 'sent an SMS', base: 'send an SMS', detail: recipient(input), ...digestHold(data) }),
  'email-send': (input, data) => ({ past: 'sent an email', base: 'send an email', detail: sendTo(input), ...digestHold(data) }),
  'email-reply': (input, data) => ({
    past: 'replied to email',
    base: 'reply to email',
    id: idOf(input['reply_to_message_id']),
    ...digestHold(data),
  }),
  'email-draft-save': (input, data) => ({
    past: 'saved email draft',
    base: 'save email draft',
    id: idOf(data?.['draft_id']),
    detail: sendTo(input),
  }),
  'send-draft': draftSent,
  'ceo-inbox-send-draft': draftSent,
  'ceo-inbox-draft-compose': draftSaved,
  'ceo-inbox-draft-reply': draftSaved,
  'calendar-create-event': (input, data) => ({
    past: 'created calendar event',
    base: 'create calendar event',
    id: idOf(asFields(data?.['event'])?.['id']),
    detail: join(quoted(input['title']), field('start', input['start'], TIME)),
  }),
  'calendar-update-event': (input) => ({
    past: 'updated calendar event',
    base: 'update calendar event',
    id: idOf(input['eventId']),
    detail: join(quoted(input['title']), field('start', input['start'], TIME)),
  }),
  'calendar-delete-event': (input) => ({
    past: 'deleted calendar event',
    base: 'delete calendar event',
    id: idOf(input['eventId']),
  }),
  'calendar-create-hold': (input, data) => ({
    past: 'placed calendar hold',
    base: 'place calendar hold',
    id: idOf(data?.['holdEventId']),
    detail: join(quoted(input['subject']), field('start', input['start'], TIME)),
    // The tool succeeds without placing a hold when holds are off or the slot is too far out.
    ...(data?.['held'] === false && { outcome: 'failed' as const }),
  }),
  'memory-store': (input, data) => {
    const about = join(quoted(input['entity'], 60) && `about ${quoted(input['entity'], 60)}`, field('field', input['field'], WORD));
    // A canonical contact attribute is written to the contact record instead of the graph.
    if (data?.['action'] === 'redirected_to_contact') {
      return { past: 'updated contact', base: 'update contact', id: idOf(data['contact_id']), detail: about };
    }
    return {
      past: 'stored a fact',
      base: 'store a fact',
      // The tool succeeds without writing (ambiguous name, rate limit, conflict, rejected):
      // only an explicit `stored: true` counts as done.
      ...(data !== undefined && data['stored'] !== true && { outcome: 'failed' as const }),
      detail: about,
    };
  },
  'contact-create': (input, data) => ({
    past: 'created contact',
    base: 'create contact',
    id: idOf(data?.['contact_id']),
    detail: quoted(input['name'], 60),
  }),
  'contact-update': (input, data) => ({
    past: 'updated contact',
    base: 'update contact',
    id: idOf(input['contact_id']),
    // A failed call has no data, so it names no fields.
    detail: fieldNames(data?.['updated_fields']),
  }),
  'doc-write': (input, data) => ({
    past: 'wrote document',
    base: 'write document',
    detail: quoted(input['path'], 100),
    // A version mismatch succeeds without writing anything.
    ...(data?.['conflict'] === true && { outcome: 'failed' as const }),
  }),
  'behavioral-preferences-update': (input) => ({
    past: 'updated standing preferences',
    base: 'update standing preferences',
    detail: field('operation', input['operation'], WORD),
  }),
  'delegate': (input, data) => {
    const agent = typeof input['agent'] === 'string' && WORD.test(input['agent']) ? input['agent'] : 'a specialist';
    const notes: string[] = [];
    let outcome: ActionOutcome | undefined;
    if (data?.['in_progress'] === true || data?.['possibly_succeeded'] === true) {
      outcome = 'pending';
      notes.push('still running, result not yet known');
    } else if (data?.['in_flight'] === true && data['queued'] === true) {
      // Refused only because a run was under way: the brief is queued for a later wake.
      outcome = 'pending';
      notes.push('queued behind a run already under way');
    } else if (data?.['paused'] === true) {
      outcome = 'pending';
      notes.push('paused partway, will continue');
    } else if (data?.['needs_clarification'] === true) {
      outcome = 'pending';
      notes.push('waiting on a clarification');
    } else if (data?.['in_flight'] === true || data?.['blocked'] === true || data?.['declined'] === true) {
      // Refused or declined: the specialist did not do the work.
      outcome = 'failed';
    }
    const specialist = specialistActions(data?.['actions']);
    if (specialist) {
      notes.push(`${agent} did: ${specialist}`);
      // A failed or declined run that did some work: not done, and not safe to redo whole.
      // Only specialist lines that report something done count; an all-FAILED record stays failed.
      // The specialist's own record is capped: an "and N more" line may hide completed work, so
      // with no completed line shown the result is unknown (started), not a certain failure.
      if ((outcome === undefined && data?.['failed'] === true) || outcome === 'failed') {
        if (didSomething(data?.['actions'])) outcome = 'partial';
        else if (hasOmittedActions(data?.['actions'])) outcome = 'pending';
      }
    }
    return {
      past: `delegated to ${agent}`,
      base: `delegate to ${agent}`,
      detail: quoted(input['task'], 80),
      ...(outcome !== undefined && { outcome }),
      ...(notes.length > 0 && { suffix: notes.join('; ') }),
    };
  },
  // Voice-only hand-off to the coordinator (#2922). The post-call follow-up reads these
  // lines, so a hand-off still running says so: the follow-up must not hand it off again.
  'async-offramp': (input, data) => {
    const notes: string[] = [];
    let outcome: ActionOutcome | undefined;
    if (data === undefined) {
      // The call failed: turnActionLine marks it so.
    } else if (data['accepted'] !== true) {
      outcome = 'failed';
    } else if (data['mode'] !== 'now') {
      outcome = 'pending';
      notes.push('runs after the call; do not hand it off again');
    } else if (data['needs_answer'] === true) {
      outcome = 'pending';
      notes.push("waiting on the caller's answer");
    } else if (data['still_working'] === true) {
      outcome = 'pending';
      notes.push('still running, result not yet known');
    } else if (data['failed'] === true) {
      outcome = 'failed';
    }
    // The coordinator's own lines are not folded in here: the voice bridge records each as
    // its own entry, so a long record is never cut to "and N more" (#2922).
    if (outcome === 'failed') {
      if (didSomething(data?.['actions'])) outcome = 'partial';
      else if (hasOmittedActions(data?.['actions'])) outcome = 'pending';
    }
    return {
      past: 'handed off',
      base: 'hand off',
      detail: quoted(input['brief'], 80),
      ...(outcome !== undefined && { outcome }),
      ...(notes.length > 0 && { suffix: notes.join('; ') }),
    };
  },
};

/** True when a specialist's record has a line that reports completed work (not FAILED, not started). */
function didSomething(value: unknown): boolean {
  return Array.isArray(value)
    && value.some(line => typeof line === 'string' && line.trim().length > 0 && !/^(FAILED|started:)/.test(line.trim()) && !isOverflowLine(line.trim()));
}

/** True when the specialist's record was capped: an "and N more action(s) not listed" line. */
function hasOmittedActions(value: unknown): boolean {
  return Array.isArray(value) && value.some(line => typeof line === 'string' && isOverflowLine(line.trim()));
}

/** Most of a specialist's own action lines folded into the delegate line. */
const SPECIALIST_ACTIONS_MAX = 3;

/** Most characters the specialist's lines take in the delegate line, so the whole line fits uncut. */
const SPECIALIST_ACTIONS_CHARS = 110;

/** A whole action line's cap: sanitizeActionText's default in memory/turn-actions.ts. */
const MAX_ACTION_LINE_CHARS = 240;

/** Shortest a quoted text is cut to when a line must make room. */
const QUOTE_MIN_CHARS = 12;

/**
 * Cuts a line to `maxChars`, shortening its quoted text first (longest quote
 * first), so the ids and timestamps outside the quotes survive. Only a line
 * still too long with every quote at its minimum is cut at the end.
 */
function fitLine(line: string, maxChars: number): string {
  let fitted = sanitizeActionText(line, Number.MAX_SAFE_INTEGER);
  while (fitted.length > maxChars) {
    let longest: RegExpExecArray | undefined;
    for (const match of fitted.matchAll(/"([^"]*)"/g)) {
      if (match[1]!.length > QUOTE_MIN_CHARS && (longest === undefined || match[1]!.length > longest[1]!.length)) {
        longest = match;
      }
    }
    if (longest === undefined) break;
    const inner = longest[1]!;
    const keep = Math.max(QUOTE_MIN_CHARS, inner.length - (fitted.length - maxChars));
    const start = longest.index;
    const shortened = `${fitted.slice(0, start)}"${sanitizeActionText(inner, keep)}"${fitted.slice(start + longest[0].length)}`;
    // Each pass must make the line shorter, or the loop would never end.
    if (shortened.length >= fitted.length) break;
    fitted = shortened;
  }
  return sanitizeActionText(fitted, maxChars);
}

/**
 * The specialist's action record, from the delegate result (`actions`). Its
 * runtime built those lines with this module, so they are code-built too; they
 * are re-sanitized and capped here all the same. A line that does not fit whole
 * is counted in "and N more" rather than cut through its id or time.
 */
function specialistActions(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines = value
    .filter((line): line is string => typeof line === 'string')
    // A line cut inside a quote ends with an open one: close it so fitLine pairs quotes right.
    .map(line => (line.split('"').length % 2 === 0 ? `${line}"` : line))
    .map(line => fitLine(line, SPECIALIST_ACTIONS_CHARS))
    .filter(line => line.length > 0);
  if (lines.length === 0) return undefined;
  const shown = [lines[0]!];
  for (const line of lines.slice(1, SPECIALIST_ACTIONS_MAX)) {
    if ([...shown, line].join('; ').length > SPECIALIST_ACTIONS_CHARS) break;
    shown.push(line);
  }
  const more = lines.length - shown.length;
  return more > 0 ? `${shown.join('; ')}; and ${more} more` : shown.join('; ');
}

/**
 * The action line for one tool call, or null for a tool that is not recorded
 * (read-only tools, and anything not listed above).
 *
 * A failed call, or a soft failure (`success: true` with `data.failed`), is
 * written as failed so a later turn does not take it as done.
 */
export function turnActionLine(
  toolName: string,
  input: unknown,
  result: { success: boolean; data?: unknown; error?: string },
): string | null {
  if (!Object.hasOwn(DESCRIBERS, toolName)) return null;
  const describe = DESCRIBERS[toolName]!;
  const fields = asFields(input) ?? {};
  const data = result.success ? asFields(result.data) : undefined;
  const phrase = describe(fields, data);
  if (!phrase) return null;

  // The describer can override (some tools succeed without doing the work: failed).
  // A call that timed out may still have taken effect: unknown, not failed.
  const timedOut = !result.success && typeof result.error === 'string' && /timed out after \d+ms/.test(result.error);
  const outcome: ActionOutcome = phrase.outcome
    ?? (timedOut ? 'pending' : result.success && data?.['failed'] !== true ? 'done' : 'failed');

  const verb = outcome === 'done' ? phrase.past : phrase.base;
  const body = [verb, phrase.id, phrase.detail].filter(Boolean).join(' ');
  const tail = phrase.suffix ? ` (${phrase.suffix})` : '';
  const prefix = outcome === 'failed'
    ? 'FAILED, not done: '
    : outcome === 'partial'
      ? 'FAILED partway, some of it done: '
      : outcome === 'pending' ? 'started: ' : '';
  return fitLine(`${prefix}${body}${tail}`, MAX_ACTION_LINE_CHARS);
}
