// Which contacts a drafting turn is writing to (#2753).
//
// Ids come from structure already on the turn: resolved-entity blocks, the
// inbound sender, and UUIDs in the task or a tool result. The assembler drops
// any id that is not a contact.

import { parseResolvedContactIds } from '../agents/resolved-entities.js';
import { isUuid, UUID_PATTERN } from '../util/uuid.js';

/** Agents that compose messages to contacts. The block is injected only for these. */
export const WRITING_AGENT_IDS: ReadonlySet<string> = new Set(['coordinator', 'ceo-inbox']);

/** Context-budget tier for the turn-start injection. Mid-turn updates are after the snapshot. */
export const RECIPIENT_CONTEXT_TIER = 'recipient_context';

// Composed from the shared pattern so a scan of free text uses the one UUID shape (#1879).
const UUID_IN_TEXT = new RegExp(UUID_PATTERN, 'g');

/** How many candidate ids to hand the assembler. It keeps the ones that are contacts. */
export const RECIPIENT_ID_CANDIDATE_CAP = 12;

/**
 * Contact ids a writing turn might draft to, in the order they appear.
 * Resolved-entity ids come first: those are contacts by construction. Bare
 * UUIDs follow, and the principal's own id is left out.
 */
export function collectRecipientContactIds(
  texts: readonly string[],
  options: { principalContactId?: string; senderContactId?: string; limit?: number } = {},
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
  for (const text of texts) {
    for (const id of parseResolvedContactIds(text)) add(id);
  }
  for (const text of texts) {
    UUID_IN_TEXT.lastIndex = 0;
    for (const match of text.matchAll(UUID_IN_TEXT)) add(match[0] ?? '');
  }
  return ordered.slice(0, limit);
}
