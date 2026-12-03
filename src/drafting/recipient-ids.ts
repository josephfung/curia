// Which contacts a drafting turn is writing to (#2753).
//
// Ids come from structure already on the turn: the inbound sender, resolved-entity
// blocks, recipient fields on tool calls, and the structured ids a delegated
// lookup returned. A UUID in free text or an ordinary tool-result field is not a recipient. The assembler drops any id that is not a contact.

import { parseResolvedContactIds } from '../agents/resolved-entities.js';
import { isUuid } from '../util/uuid.js';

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
  /** `tool_use` inputs, in the order the model called them. */
  toolInputs?: readonly Record<string, unknown>[];
  /** Ids a delegated lookup returned as structured data (its markup is sanitized away). */
  resolvedIds?: readonly string[];
  limit?: number;
}

/**
 * Contact ids a writing turn might draft to, in collection order: the inbound
 * sender, then recipient contact ids from tool calls (To before Cc), then
 * resolved-entity ids (markup, then a delegate's structured `resolvedIds`). The principal's own id is left out.
 */
export function collectRecipientContactIds(
  texts: readonly string[],
  options: RecipientIdOptions = {},
): string[] {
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
  // Explicit recipients before background-resolved ids (markup and structured alike): the
  // assembler keeps the first few, and the contact a tool call is addressed to must not be
  // cut by a long lookup result.
  for (const input of options.toolInputs ?? []) {
    for (const id of recipientIdsInToolInput(input)) add(id);
  }
  for (const text of texts) {
    for (const id of parseResolvedContactIds(text)) add(id);
  }
  for (const id of options.resolvedIds ?? []) add(id);
  return ordered.slice(0, limit);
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
