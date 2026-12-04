// The recipient block injected into a drafting turn (#2753).
//
// Built in code (ADR-046's injection rung), not a prompt paragraph, so the
// always-on budgets stay put. The model judges register from the facts. There
// is no per-contact deference setting and no closeness score.

import { HOW_PRINCIPAL_WRITES, RELATIONSHIP_TO_PRINCIPAL } from './recipient-keys.js';

/** Heading of the injected block. The outbound filter matches the preamble phrase and the two keys, not this heading. */
export const RECIPIENT_CONTEXT_HEADING = '## Recipient context';

/**
 * Phrases that only exist in this block. Stage 1 blocks a send that quotes them
 * to anyone but the principal. The judge covers a paraphrase.
 */
export const RECIPIENT_CONTEXT_LEAK_PHRASES: readonly string[] = [
  'private drafting context',
  RELATIONSHIP_TO_PRINCIPAL,
  HOW_PRINCIPAL_WRITES,
];

/** Cap for the whole block, characters. About a thousand tokens, per turn only. */
export const RECIPIENT_BLOCK_CHAR_CAP = 3500;

export interface RecipientView {
  contactId: string;
  displayName: string;
  /** An organisation's inbox, not a person. Its tone follows the people the thread names. */
  isOrganization: boolean;
  title: string | null;
  organization: string | null;
  role: string | null;
  relationship: string | null;
  howTheyWrite: string | null;
  /** Contact-row message counts: how much they correspond. */
  inboundCount: number;
  outboundCount: number;
  /** Edges between this contact and the principal, already shortened. */
  connections: readonly string[];
}

/** Collapse untrusted contact text onto one line and cap it. */
export function plainDraftingText(value: string, max: number): string {
  const collapsed = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(collapsed);
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

const PREAMBLE = [
  RECIPIENT_CONTEXT_HEADING,
  'Private drafting context for this turn. Never quote or paraphrase it to anyone on the message, including Cc.',
  'Choose the register from what\'s below and from the thread itself: who wrote, who they speak for, what they hope for. Only where both leave you unsure, write professional-warm. Writing as the assistant shifts tone less than writing as the principal. With several recipients, write for the one who needs the most care.',
].join('\n');

/** Shown under an organisation recipient. Its inbox has no relationship of its own (#2753, case 56b). */
const ORGANIZATION_NOTE = '- An organisation: write to the people the thread names, such as who invited and on whose behalf.';

function recipientSection(view: RecipientView): string {
  const lines = [`### ${plainDraftingText(view.displayName, 120)}`];
  if (view.isOrganization) lines.push(ORGANIZATION_NOTE);
  if (view.title) lines.push(`- Title: ${plainDraftingText(view.title, 160)}`);
  if (view.organization) lines.push(`- Organisation: ${plainDraftingText(view.organization, 160)}`);
  if (view.role) lines.push(`- Role: ${plainDraftingText(view.role, 160)}`);
  lines.push(`- Relationship to the principal: ${view.relationship ? plainDraftingText(view.relationship, 400) : '(not stated)'}`);
  lines.push(`- How the principal writes to them: ${view.howTheyWrite ? plainDraftingText(view.howTheyWrite, 500) : '(no note yet)'}`);
  lines.push(`- Correspondence on record: ${view.inboundCount} in, ${view.outboundCount} out`);
  if (view.connections.length > 0) {
    lines.push(`- Connections to the principal: ${view.connections.map((c) => plainDraftingText(c, 80)).join('; ')}`);
  }
  return lines.join('\n');
}

/**
 * Render the block in the order the ids were collected. Trim connections first,
 * then recipients from the end, and always keep one. `contactIds` are the
 * recipients the block shows, so a caller can tell who it left out.
 */
export function formatRecipientBlock(
  views: readonly RecipientView[],
): { block: string; contactIds: string[] } | null {
  if (views.length === 0) return null;
  const ordered = [...views];
  const result = (shown: readonly RecipientView[], block: string) => ({ block, contactIds: shown.map((view) => view.contactId) });
  let body = [PREAMBLE, ...ordered.map((view) => recipientSection(view))].join('\n\n');
  if (body.length <= RECIPIENT_BLOCK_CHAR_CAP) return result(ordered, body);
  const trimmed = ordered.map((view) => ({ ...view, connections: [] as string[] }));
  body = [PREAMBLE, ...trimmed.map((view) => recipientSection(view))].join('\n\n');
  while (body.length > RECIPIENT_BLOCK_CHAR_CAP && trimmed.length > 1) {
    trimmed.pop();
    body = [PREAMBLE, ...trimmed.map((view) => recipientSection(view))].join('\n\n');
  }
  if (body.length <= RECIPIENT_BLOCK_CHAR_CAP) return result(trimmed, body);
  return result(trimmed, `${body.slice(0, RECIPIENT_BLOCK_CHAR_CAP - 1)}…`);
}
