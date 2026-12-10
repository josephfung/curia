// Which contacts a drafting turn is writing to (#2753).
//
// Ids come from structure the platform produced: the inbound sender and recipient
// fields on tool calls. Text is never parsed for recipients: a `<resolved_entities>` block in a
// message or tool result could be forged, so it is not a recipient. Nor are the
// conversation's re-injected contacts: they come from that same markup. The
// assembler drops any id that is not a contact.
//
// Context ids (#2881) are contacts the writer looked up this turn, so the block
// reaches it before its first writing call instead of through a held send. They
// are shown, never held on, and rank last. Sources are named: a contact tool's
// result fields, a delegate's `resolvedContactIds` and `lookedUpContactIds` (the
// specialist's own contact-tool results), and the ids in a delegated brief, which
// the delegating agent wrote. A mail body or inbound text never is.

import { isUuid, UUID_PATTERN } from '../util/uuid.js';

/** Agents that compose messages to contacts. The block is injected only for these. */
export const WRITING_AGENT_IDS: ReadonlySet<string> = new Set(['coordinator', 'ceo-inbox']);

/** Context-budget tier for the turn-start injection. Mid-turn updates are after the snapshot. */
export const RECIPIENT_CONTEXT_TIER = 'recipient_context';

/** How many candidate ids to hand the assembler. It keeps the ones that are contacts. */
export const RECIPIENT_ID_CANDIDATE_CAP = 12;

/**
 * Tool-call fields that name who a message is to. To before Cc. Address-only
 * fields (`add_to_addresses`) are not here: they are not contact ids.
 */
const RECIPIENT_FIELDS = ['to', 'cc', 'bcc', 'recipient', 'add_to', 'add_cc'] as const;

export interface RecipientIdOptions {
  principalContactId?: string;
  /** Inbound sender, already known not to be the principal. */
  senderContactId?: string;
  /** Recipients of a held send that its input does not name (a reply's To). They rank right after the sender. */
  sendTargetIds?: readonly string[];
  /** `tool_use` inputs, in the order the model called them. */
  toolInputs?: readonly Record<string, unknown>[];
  /** Contacts the writer looked up this turn, newest first (#2881). They rank last. */
  contextIds?: readonly string[];
  limit?: number;
}

/**
 * Contact ids a writing turn might draft to, in collection order: the inbound
 * sender, then recipients of held sends, then recipient contact ids from tool
 * calls (latest call first, To before Cc within a call), then context ids. The
 * principal's own id is left out.
 */
export function collectRecipientContactIds(options: RecipientIdOptions = {}): string[] {
  const limit = options.limit ?? RECIPIENT_ID_CANDIDATE_CAP;
  const principal = options.principalContactId?.toLowerCase();
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (id: string): void => {
    if (!isUuid(id)) return;
    const key = id.toLowerCase();
    if (principal && key === principal) return;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(key);
  };
  if (options.senderContactId) add(options.senderContactId);
  for (const id of options.sendTargetIds ?? []) add(id);
  // The latest call is the draft in progress, so it goes first; earlier calls are fallbacks.
  const toolInputs = options.toolInputs ?? [];
  for (let i = toolInputs.length - 1; i >= 0; i--) {
    for (const id of recipientIdsInToolInput(toolInputs[i]!)) add(id);
  }
  for (const id of options.contextIds ?? []) add(id);
  return ordered.slice(0, limit);
}

/**
 * Contact ids a successful tool result resolved, from the fields that tool fills from the
 * contact table (#2881). Empty for any other tool: free text in a result is never read.
 */
export function contactIdsInToolResult(toolName: string, data: unknown): string[] {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return [];
  const record = data as Record<string, unknown>;
  const raw: unknown[] = [];
  switch (toolName) {
    case 'delegate':
      raw.push(...arrayField(record, 'resolvedContactIds'), ...arrayField(record, 'lookedUpContactIds'));
      break;
    case 'contact-lookup':
      raw.push(...arrayField(record, 'contacts').map((c) => objectField(c, 'contact_id')));
      break;
    case 'contact-create':
      raw.push(record['contact_id']);
      break;
    case 'entity-context':
      raw.push(...arrayField(record, 'entities').map((e) => objectField(objectField(e, 'contact'), 'contactId')));
      // A contact with no graph node is still a contact the block can show.
      raw.push(...arrayField(record, 'nodeless').map((n) => objectField(n, 'contactId')));
      break;
    default:
      return [];
  }
  return raw.filter(isUuid).map((id) => id.toLowerCase());
}

const UUID_IN_TEXT = new RegExp(UUID_PATTERN, 'g');

/** Every UUID in a delegated brief, in order, lowercased (#2881). The assembler drops non-contacts. */
export function uuidsInBrief(text: string): string[] {
  return [...new Set((text.match(UUID_IN_TEXT) ?? []).map((id) => id.toLowerCase()))];
}

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function objectField(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Contact ids in one tool call's recipient fields, To before Cc, labels stripped. */
export function recipientIdsInToolInput(input: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const field of RECIPIENT_FIELDS) {
    const value = input[field];
    const parts = typeof value === 'string'
      ? value.split(',')
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string')
        : [];
    for (const part of parts) {
      const token = contactIdToken(part);
      if (token) ids.push(token);
    }
  }
  return ids;
}

/** A contact id, or the id half of `id#label`. Empty when the token is not an id. */
function contactIdToken(raw: string): string {
  const token = raw.trim().split('#')[0]?.trim() ?? '';
  return isUuid(token) ? token : '';
}
