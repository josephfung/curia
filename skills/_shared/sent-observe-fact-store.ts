// Stores the facts a sent-mail run extracted (#2960) through the same sequence memory-store uses:
// resolve the entity, redirect canonical person attributes to the contact record, then storeFact.
// Duplicated from memory-store on purpose (scope discipline: that tool is not refactored here).
//
// Logging hygiene matches memory-store: never log entity names, labels or values. Node ids,
// attribute keys and counts only.

import type { ToolContext } from '../../src/skills/types.js';
import type { KgNode } from '../../src/memory/types.js';
import { buildCanonicalPatch, principalLockedFields } from '../../src/contacts/canonical-attribute-guard.js';
import type { FactSend, SentFact } from './sent-observe-facts.js';

// Fields the contact layer uses to reach someone: text in an email must never change where Curia sends.
const ROUTING_FIELDS = ['primaryEmail', 'primaryPhone'] as const;

export interface FactStoreOutcome {
  stored: number;
  redirected: number;
  /** `label` is the fact label (`<attribute>: <value>`) for the digest note; never logged. */
  conflicts: Array<{ key: string; label: string; reason: string }>;
  rateLimited: boolean;
}

/**
 * Store a run's facts. `source` is per run (`sent-mail:<mailboxId>:<runStartedAtMs>`); its rate-limit
 * counter is cleared in a `finally`. Errors from entityMemory / contactService propagate.
 */
export async function storeSentFacts(
  ctx: ToolContext,
  facts: readonly SentFact[],
  sends: readonly FactSend[],
  source: string,
): Promise<FactStoreOutcome> {
  const outcome: FactStoreOutcome = { stored: 0, redirected: 0, conflicts: [], rateLimited: false };
  const { entityMemory, contactService } = ctx;
  if (!entityMemory) throw new Error('sent-observe fact store: entity memory not available');

  try {
    for (const fact of facts) {
      const label = `${fact.attribute}: ${fact.value}`;

      // --- Resolve the entity ---
      let entityNodeId: string;
      let entityType: KgNode['type'];
      // True when the node was matched by display name alone (a recipient with no contact by email):
      // it may be a different person, or the principal, so it never redirects to a contact record.
      let nameMatched = false;
      if (fact.subject.kind === 'recipient') {
        const recipient = sends[fact.send]?.recipients[fact.subject.index];
        if (!recipient) continue; // parser guarantees a listed recipient; defensive only
        const resolved = await contactService?.resolveByChannelIdentity('email', recipient.email.trim().toLowerCase());
        if (resolved?.kgNodeId) {
          entityNodeId = resolved.kgNodeId;
          entityType = 'person';
        } else {
          const r = await entityMemory.resolveOrCreate({
            label: recipient.name ?? recipient.email,
            type: 'person',
            source,
            confidence: 0.6,
          });
          if (r.kind === 'ambiguous') {
            recordAmbiguous(outcome, fact, label, r.candidates.length, ctx);
            continue;
          }
          entityNodeId = r.node.id;
          entityType = r.node.type;
          nameMatched = true;
        }
      } else {
        const r = await entityMemory.resolveOrCreate({
          label: fact.subject.label,
          type: fact.subject.type,
          source,
          confidence: 0.6,
        });
        if (r.kind === 'ambiguous') {
          recordAmbiguous(outcome, fact, label, r.candidates.length, ctx);
          continue;
        }
        entityNodeId = r.node.id;
        entityType = r.node.type;
      }

      // --- Canonical contact attribute redirect ---
      if (entityType === 'person' && contactService) {
        const patch = buildCanonicalPatch(fact.attribute, fact.value);
        if (patch && nameMatched) {
          ctx.log.debug(
            { entityNodeId, attribute: fact.attribute },
            'sent-observe facts: canonical redirect skipped — node matched by name, not by email',
          );
        } else if (patch && !patch.fallbackToKg && ROUTING_FIELDS.some((f) => f in patch.fields)) {
          ctx.log.debug(
            { entityNodeId, attribute: fact.attribute },
            'sent-observe facts: canonical redirect skipped — routing field stays in the KG',
          );
        } else if (patch && !patch.fallbackToKg) {
          let contact;
          try {
            contact = await contactService.findContactByKgNodeId(entityNodeId);
          } catch (err) {
            ctx.log.error(
              { entityNodeId, attribute: fact.attribute, errorName: err instanceof Error ? err.name : typeof err },
              'sent-observe facts: findContactByKgNodeId failed — falling back to KG write',
            );
          }
          // Sent mail is never a live principal turn, so a principal-locked field stays in the KG.
          if (contact && principalLockedFields(contact, patch.fields).length === 0) {
            try {
              await contactService.updateContactFields(contact.id, patch.fields);
              outcome.redirected += 1;
              continue;
            } catch (err) {
              // Unlike memory-store (which returns an error to its agent), a batch run has no one
              // to retry: keep the fact in the KG.
              ctx.log.warn(
                { entityNodeId, attribute: fact.attribute, errorName: err instanceof Error ? err.name : typeof err },
                'sent-observe facts: canonical redirect failed — falling back to KG write',
              );
            }
          }
        }
      }

      // --- Store the fact ---
      const result = await entityMemory.storeFact({
        entityNodeId,
        label,
        properties: { attribute: fact.attribute, value: fact.value },
        confidence: 0.8,
        decayClass: fact.decayClass,
        source,
      });

      if (result.stored) {
        outcome.stored += 1;
      } else if (result.action === 'conflict') {
        ctx.log.warn({ entityNodeId, attribute: fact.attribute, existingNodeId: result.existingNodeId }, 'sent-observe facts: fact conflicts with existing KG data');
        outcome.conflicts.push({
          key: `fact-conflict:${entityNodeId}:${fact.attribute}`,
          label,
          reason: result.conflict ?? 'conflicts with an existing fact',
        });
      } else if (result.action === 'rate_limited') {
        ctx.log.warn({ entityNodeId, attribute: fact.attribute }, 'sent-observe facts: write rate limit reached — stopping');
        outcome.rateLimited = true;
        break;
      } else {
        // auto_rejected (existing fact is more confident) and entity_not_found (deleted mid-run):
        // nothing stored and nothing for the principal to decide.
        ctx.log.info({ entityNodeId, attribute: fact.attribute, action: result.action }, 'sent-observe facts: fact not stored');
      }
    }
  } finally {
    entityMemory.resetRateLimit(source);
  }
  return outcome;
}

function recordAmbiguous(
  outcome: FactStoreOutcome,
  fact: SentFact,
  label: string,
  candidateCount: number,
  ctx: ToolContext,
): void {
  ctx.log.debug({ candidateCount, attribute: fact.attribute }, 'sent-observe facts: ambiguous entity');
  outcome.conflicts.push({
    key: `fact-conflict:ambiguous:${fact.attribute}:${fact.send}`,
    label,
    reason: 'ambiguous entity',
  });
}
