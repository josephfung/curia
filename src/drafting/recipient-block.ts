// The recipient block injected into a drafting turn (#2753).
//
// Built in code (ADR-046's injection rung), not a prompt paragraph, so the
// always-on budgets stay put. The model judges register from the facts. There
// is no per-contact deference setting and no closeness score.

import { HOW_PRINCIPAL_WRITES, RELATIONSHIP_TO_PRINCIPAL, isNoPriorMail } from './recipient-keys.js';

/** Heading the outbound filter treats as a leak if it shows up in a send. */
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

const CAREFUL = /\b(board|investor|vendor|agency|client|customer|formal|cautious|careful|counsel|attorney|regulator|chair)\b/i;
const WARM = /\b(friend|family|spouse|partner|sibling|casual|warm|nickname)\b/i;

export interface RecipientView {
  contactId: string;
  displayName: string;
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

/**
 * Higher means more guarded. Unknown recipients outrank a warm friend, and a
 * careful relationship outranks unknown. The most guarded recipient is listed
 * first and sets the tone for a multi-recipient draft.
 */
export function guardRank(view: RecipientView): number {
  const rel = view.relationship ?? '';
  const writes = view.howTheyWrite ?? '';
  if (CAREFUL.test(rel) || CAREFUL.test(writes)) return 3;
  const noHistory = !writes || isNoPriorMail(writes);
  if (noHistory && !WARM.test(rel)) return 2;
  if (WARM.test(rel) || WARM.test(writes)) return 0;
  return 1;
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
  'Private drafting context for this turn. Use it to choose the register. Never quote or paraphrase it to anyone on the message, including Cc.',
  'Where a relationship or a writing note is missing or uncertain, write professional-warm. Go casual only on positive evidence. Writing as the assistant shifts tone less than writing as the principal.',
  'When several recipients are listed, the most guarded one sets the tone for the whole message.',
].join('\n');

function recipientSection(view: RecipientView, setsTone: boolean): string {
  const lines = [`### ${plainDraftingText(view.displayName, 120)}${setsTone ? ' (most guarded — sets the tone)' : ''}`];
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

/** Render the block, most guarded first, trimmed to the character cap. */
export function formatRecipientBlock(views: readonly RecipientView[]): string | null {
  if (views.length === 0) return null;
  const ordered = [...views].sort((a, b) => guardRank(b) - guardRank(a) || a.displayName.localeCompare(b.displayName));
  const sections = ordered.map((view, index) => recipientSection(view, index === 0 && ordered.length > 1));
  let body = [PREAMBLE, ...sections].join('\n\n');
  if (body.length <= RECIPIENT_BLOCK_CHAR_CAP) return body;
  // Drop connections first, then recipients from the least guarded end, keeping one.
  const trimmed = ordered.map((view) => ({ ...view, connections: [] as string[] }));
  body = [PREAMBLE, ...trimmed.map((view, index) => recipientSection(view, index === 0 && trimmed.length > 1))].join('\n\n');
  while (body.length > RECIPIENT_BLOCK_CHAR_CAP && trimmed.length > 1) {
    trimmed.pop();
    body = [PREAMBLE, ...trimmed.map((view, index) => recipientSection(view, index === 0 && trimmed.length > 1))].join('\n\n');
  }
  if (body.length <= RECIPIENT_BLOCK_CHAR_CAP) return body;
  return `${body.slice(0, RECIPIENT_BLOCK_CHAR_CAP - 1)}…`;
}
