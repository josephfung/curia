// Fixed fact keys for recipient-aware drafting (#2753).
//
// Both live on the contact's KG node as exact-key facts. Edges stay structural;
// closeness is graded and one-sided, so it is a fact, not a new edge type.
// The principal's own statement (extract-facts) is never replaced by inference.

import type { EntityMemory } from '../memory/entity-memory.js';
import type { KgNode } from '../memory/types.js';

export const RELATIONSHIP_TO_PRINCIPAL = 'relationship_to_principal';
export const HOW_PRINCIPAL_WRITES = 'how_principal_writes';

export type DraftingFactKey = typeof RELATIONSHIP_TO_PRINCIPAL | typeof HOW_PRINCIPAL_WRITES;

export const DRAFTING_FACT_KEYS: readonly DraftingFactKey[] = [
  RELATIONSHIP_TO_PRINCIPAL,
  HOW_PRINCIPAL_WRITES,
];

/** Written when a sent-mail search found nothing, so the next draft does not search again. */
export const NO_PRIOR_MAIL_PREFIX = 'no prior mail (checked ';

const RELATIONSHIP_ATTRIBUTES = new Set([
  'relationship',
  'relationship_to_me',
  'relationship_type',
  'personal_relationship',
  'relation',
  'friendship',
  'friend',
  'family_relationship',
]);

const WRITES_ATTRIBUTES = new Set([
  'writing_style_to_contact',
  'how_they_write',
  'how_i_write',
  'how_principal_writes_to_them',
]);

/** Words that mean who someone is to the principal, not a job title or a preference. */
const RELATIONSHIP_HINT = /\b(friend|family|spouse|partner|sibling|parent|child|investor|board|vendor|agency|cautious|careful|mentor|advisor|colleague)\b/i;

export function isDraftingFactKey(value: string): value is DraftingFactKey {
  return value === RELATIONSHIP_TO_PRINCIPAL || value === HOW_PRINCIPAL_WRITES;
}

/**
 * Map a free-form extract-facts attribute onto a fixed key. Returns null when the
 * fact is not about the relationship or the writing note, so ordinary attributes
 * (job title, diet) stay on whatever key the model chose.
 */
export function routeDraftingFactKey(attribute: string, value: string): DraftingFactKey | null {
  const normalized = attribute.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (isDraftingFactKey(normalized)) return normalized;
  if (WRITES_ATTRIBUTES.has(normalized)) return HOW_PRINCIPAL_WRITES;
  if (RELATIONSHIP_ATTRIBUTES.has(normalized)) return RELATIONSHIP_TO_PRINCIPAL;
  if (RELATIONSHIP_HINT.test(normalized) && RELATIONSHIP_HINT.test(value)) return RELATIONSHIP_TO_PRINCIPAL;
  return null;
}

export function isNoPriorMail(value: string): boolean {
  return value.trim().toLowerCase().startsWith(NO_PRIOR_MAIL_PREFIX);
}

export interface DraftingFact {
  value: string;
  statedByPrincipal: boolean;
  sentSampleCount: number | null;
}

function asRecord(properties: KgNode['properties']): Record<string, unknown> {
  return properties && typeof properties === 'object' ? properties : {};
}

export function readDraftingFact(facts: readonly KgNode[], key: DraftingFactKey): DraftingFact | null {
  const matches = facts.filter((fact) => {
    const props = asRecord(fact.properties);
    return props.key === key || props.attribute === key;
  });
  if (matches.length === 0) return null;
  // A principal statement wins over an inferred twin if both somehow exist.
  const chosen = matches.find((fact) => asRecord(fact.properties).stated_by_principal === true) ?? matches[0]!;
  const props = asRecord(chosen.properties);
  const value = typeof props.value === 'string' ? props.value.trim() : '';
  if (!value) return null;
  const count = props.sent_sample_count;
  return {
    value,
    statedByPrincipal: props.stated_by_principal === true,
    sentSampleCount: typeof count === 'number' && Number.isFinite(count) ? count : null,
  };
}

export interface WriteDraftingFactInput {
  entityNodeId: string;
  key: DraftingFactKey;
  value: string;
  /** True only for the principal's own statement. Inference must not replace one. */
  statedByPrincipal: boolean;
  source: string;
  sentSampleCount?: number;
}

export type WriteDraftingFactResult =
  | { written: true }
  | { written: false; reason: 'principal-stated' | 'empty' | 'not-stored' };

/**
 * Upsert one fixed key. A principal-stated fact is left in place when the incoming
 * write is inference (the first-draft fill or voice-learn). A later statement from
 * the principal still updates it.
 */
export async function writeDraftingFact(
  entityMemory: EntityMemory,
  input: WriteDraftingFactInput,
): Promise<WriteDraftingFactResult> {
  const value = input.value.trim();
  if (!value) return { written: false, reason: 'empty' };
  const facts = await entityMemory.getFacts(input.entityNodeId);
  const existing = readDraftingFact(facts, input.key);
  if (existing?.statedByPrincipal && !input.statedByPrincipal) {
    return { written: false, reason: 'principal-stated' };
  }
  const properties: Record<string, unknown> = {
    attribute: input.key,
    key: input.key,
    value,
    stated_by_principal: input.statedByPrincipal,
  };
  if (input.sentSampleCount !== undefined) properties.sent_sample_count = input.sentSampleCount;
  const result = await entityMemory.storeFact({
    entityNodeId: input.entityNodeId,
    label: `${input.key}: ${value}`,
    properties,
    confidence: input.statedByPrincipal ? 0.95 : 0.7,
    decayClass: 'slow_decay',
    source: input.source,
    sensitivity: 'confidential',
    exactKey: true,
  });
  return result.stored ? { written: true } : { written: false, reason: 'not-stored' };
}
