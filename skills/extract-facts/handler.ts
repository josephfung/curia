// handler.ts — extract-facts skill.
//
// Self-classifying: runs a cheap haiku gate first and exits early when the
// message contains no single-entity attribute facts. Only fires the full
// extraction prompt (sonnet) when the classifier says yes.
//
// Idempotent: storeFact() handles deduplication — reasserting the same fact
// merges into or confirms the existing fact node rather than creating a duplicate.
//
// LLM calls go through the constrained InfraLlm service (classify + extract only),
// which routes through ModelRouter and publishes llm.call bus events for telemetry.

import type { ToolHandler, ToolContext, ToolResult } from '../../src/skills/types.js';
import { DECAY_CLASSES, NODE_TYPES } from '../../src/memory/types.js';
import type { DecayClass, NodeType, KgNode } from '../../src/memory/types.js';
import { buildCanonicalPatch, principalLockedFields } from '../../src/contacts/canonical-attribute-guard.js';
import type { Contact } from '../../src/contacts/types.js';
import { ContactValidationError } from '../../src/contacts/contact-service.js';
import { isPrincipalOriginated } from '../../src/contacts/principal.js';
import { routeDraftingFactKey, writeDraftingFact } from '../../src/drafting/recipient-keys.js';

/**
 * The classifier gate's question; the text follows it after a blank line. Exported so the judge
 * measurement (scripts/judge-eval) asks exactly what production asks (#2078).
 */
export const FACTS_GATE_QUESTION = "Does the following text assert an attribute, fact, or characteristic about a single entity (for example: a person, organisation, project, event, or other entity — such as where they are located, their role, their status, their preferences, or who they are to the principal, such as a friend, family, or someone to be careful with)? Answer only 'yes' or 'no'.";

// Shape of each fact returned by the LLM extraction prompt.
interface ExtractedFact {
  subject: string;
  subjectType: NodeType;
  attribute: string;
  value: string;
  confidence: number;
  decayClass: DecayClass;
}

// LLM-extracted attribute keys are supposed to be snake_case (`home_city`).
// The model can ignore that and put a name in the field; pino does not redact
// `attribute`. Only log the key when it matches the trusted shape.
const LOG_SAFE_ATTRIBUTE = /^[a-z][a-z0-9_]{0,62}$/;

function logSafeAttribute(attribute: string): { attribute?: string } {
  return LOG_SAFE_ATTRIBUTE.test(attribute) ? { attribute } : {};
}

// 'fact' is excluded from the prompt's subject-type list so the LLM never emits
// subjectType:"fact" in its output — entity subjects must be non-fact nodes.
// The ENTITY_NODE_TYPES Set below is the runtime safety net for the same constraint.
const NODE_TYPES_LIST = NODE_TYPES.filter(t => t !== 'fact').join(', ');
const DECAY_CLASSES_LIST = DECAY_CLASSES.join(', ');

export class ExtractFactsHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const { text, source, max_stored, subject_contact_id } = ctx.input as {
      text?: string;
      source?: string;
      max_stored?: number;
      subject_contact_id?: string;
    };

    if (!text || typeof text !== 'string') {
      // Log only safe metadata — never log ctx.input directly (contains full transcript)
      ctx.log.error({ hasText: typeof text === 'string', hasSource: typeof source === 'string' }, 'extract-facts: missing required input "text"');
      return { success: false, error: 'Missing required input: text (string)' };
    }
    if (!source || typeof source !== 'string') {
      ctx.log.error({ hasText: typeof text === 'string', hasSource: typeof source === 'string' }, 'extract-facts: missing required input "source"');
      return { success: false, error: 'Missing required input: source (string)' };
    }
    if (!ctx.entityMemory) {
      ctx.log.error('extract-facts: entity memory not available — is the database configured?');
      return { success: false, error: 'Entity memory not available — database not configured' };
    }

    // Guard: infraLlm is a required capability declared in tool.json.
    if (!ctx.infraLlm) {
      ctx.log.error('extract-facts: infraLlm capability missing — execution layer misconfigured');
      return { success: false, error: 'extract-facts requires infraLlm capability' };
    }

    try {
      const maxStored = typeof max_stored === 'number' && Number.isFinite(max_stored) && max_stored >= 0
        ? Math.floor(max_stored)
        : undefined;

      if (maxStored === 0) {
        ctx.log.info({ stored: 0, redirected: 0, failed: 0 }, 'extract-facts: complete');
        return { success: true, data: { stored: 0, redirected: 0, skipped: false, failed: 0, ambiguous: 0 } };
      }

      // -- Step 1: Classifier gate --
      // Cheap fast-tier call — exits early on messages that carry no facts about a
      // single entity (e.g. action requests, scheduling, relationship-only text).
      const classifyResult = await ctx.infraLlm.classify(`${FACTS_GATE_QUESTION}\n\n${text}`);

      if (!classifyResult.ok) {
        ctx.log.error({ error: classifyResult.error }, 'extract-facts: classifier LLM call failed');
        return { success: false, error: `Classifier LLM call failed: ${classifyResult.error}` };
      }

      const classifierAnswer = classifyResult.text.toLowerCase().trim();

      if (!classifierAnswer.startsWith('yes')) {
        ctx.log.debug({ textPreview: text.slice(0, 80) }, 'extract-facts: classifier gate — no facts, skipping');
        return { success: true, data: { stored: 0, redirected: 0, skipped: true, failed: 0, ambiguous: 0 } };
      }

      // -- Step 2: Extraction prompt --
      // Fast-tier call with the full vocabulary. Returns JSON array of facts. 1000 tokens
      // leaves no room for thinking, so it runs where boot guarantees thinking can be off (#2224).
      const extractionResult = await ctx.infraLlm.extract(
        `Extract single-entity attribute facts from the text below. Return a JSON array of fact objects.

Available subject types (for the entity the fact is about): ${NODE_TYPES_LIST}
Available decay classes: ${DECAY_CLASSES_LIST}

Decay class guidance:
- permanent: identity facts unlikely to ever change (e.g. date of birth, nationality)
- slow_decay: stable attributes that change rarely (e.g. where someone lives, job title)
- fast_decay: time-sensitive or context-specific facts (e.g. currently travelling, in a meeting)

Rules:
- Only extract facts about a SINGLE entity (person, organization, etc.)
- Do NOT extract relationships between two entities — those are handled elsewhere
- Exception: who someone is to the principal (a friend, family, a repeat investor, someone to be careful with) is a fact. Use attribute "relationship_to_principal" and put the description in value. Do not invent another key for that.
- How the principal writes to someone (greeting, sign-off, length, formality, humour) uses attribute "how_principal_writes".
- attribute should be a short snake_case key (e.g. "home_city", "job_title", "dietary_preference")
- value should be a concise string (e.g. "Toronto", "Director", "vegetarian")
- Set confidence between 0.0 and 1.0 based on how explicitly the fact is stated
- Return ONLY valid JSON, no explanation or markdown fences

Format:
[{"subject":"<name>","subjectType":"<nodeType>","attribute":"<attribute>","value":"<value>","confidence":<number>,"decayClass":"<decayClass>"}]

Text:
${text}`,
        { maxTokens: 1000, tier: 'fast' },
      );

      if (!extractionResult.ok) {
        ctx.log.error({ error: extractionResult.error }, 'extract-facts: extraction LLM call failed');
        return { success: false, error: `Extraction LLM call failed: ${extractionResult.error}` };
      }

      // Strip optional markdown code fences the model may include despite instructions.
      const rawText = extractionResult.text.trim();
      const jsonText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');

      let facts: ExtractedFact[];
      try {
        const parsed = JSON.parse(jsonText) as unknown;
        if (!Array.isArray(parsed)) {
          // Log length only — rawText may contain extracted facts (PII).
          // Return failure so the checkpoint processor distinguishes this from a
          // legitimate "no facts" run and logs it for operational visibility.
          ctx.log.warn({ responseLength: rawText.length }, 'extract-facts: extraction returned non-array');
          return { success: false, error: 'Extraction returned non-array response' };
        }
        facts = parsed as ExtractedFact[];
      } catch (err) {
        ctx.log.warn({ err, responseLength: rawText.length }, 'extract-facts: failed to parse extraction JSON');
        return { success: false, error: 'Failed to parse extraction JSON' };
      }

      // -- Steps 3 & 4: Entity resolution + fact storage --
      let stored = 0;
      let redirected = 0;
      // failed counts: malformed LLM output (guard below), rate-limited facts (loop
      // breaks immediately on first hit), and infrastructure errors from storeFact.
      // Contradictions (action:'conflict') are NOT counted as failed — they are expected
      // semantic outcomes logged at warn.
      let failed = 0;
      // ambiguous counts facts dropped because the subject label matched several
      // entity nodes of the same type and nothing could break the tie. Deliberately
      // separate from `failed`: nothing malfunctioned, and the caller's remedy is to
      // supply subject_contact_id (or disambiguate the entities), not to retry. (#1694)
      let ambiguous = 0;

      // Entity node types (fact nodes themselves are excluded as subjects —
      // we look up or create entity nodes, then attach facts to them).
      const ENTITY_NODE_TYPES: ReadonlySet<string> = new Set(
        NODE_TYPES.filter(t => t !== 'fact'),
      );

      // Cache contact lookups by KG node ID within a single execute() call.
      // A transcript may assert several canonical attributes about the same person,
      // which would otherwise trigger an N+1 DB query per fact.
      const contactLookupCache = new Map<string, Contact | null>();

      for (const fact of facts) {
        // Declared before try so the catch block can always reference them,
        // even if an exception fires before the assignments inside try would run.
        // Empty string is the safe sentinel — falsy, so the malformed-fact guard
        // below fires correctly when subject or attribute could not be determined.
        let subject = typeof fact?.subject === 'string' ? fact.subject.trim() : '';
        let attribute = typeof fact?.attribute === 'string' ? fact.attribute.trim() : '';
        // Hoisted so catch can log entityNodeId when resolution completed.
        // Undefined until then — never log the raw subject name (PII).
        let entityNode: KgNode | undefined;

        try {
          // Guard: skip malformed entries where required string fields are absent or blank.
          // Blank strings would create empty-label entities or facts labelled ": ".
          // subject and attribute are pre-computed above; only value needs its typeof check here.
          if (
            !fact ||
            !subject ||
            !attribute ||
            typeof fact.value !== 'string' || !fact.value.trim()
          ) {
            ctx.log.warn(
              {
                // Log only field types — never the raw values (subject/attribute/value may contain PII).
                subjectType: typeof fact?.subject,
                attributeType: typeof fact?.attribute,
                valueType: typeof fact?.value,
              },
              'extract-facts: skipping malformed fact',
            );
            failed++;
            continue;
          }

          // value is not referenced in the catch block so it stays here.
          const value = fact.value.trim();

          // Normalise subject type — fall back to 'person' for unknown or non-entity types.
          const subjectType: NodeType = ENTITY_NODE_TYPES.has(fact.subjectType)
            ? fact.subjectType as NodeType
            : 'person';

          // Normalise decay class — fall back to 'slow_decay' for unknown values.
          const decayClass: DecayClass = (DECAY_CLASSES as readonly string[]).includes(fact.decayClass)
            ? fact.decayClass as DecayClass
            : 'slow_decay';

          // Clamp confidence to [0, 1] in case the LLM returns an out-of-range value.
          const confidence = typeof fact.confidence === 'number'
            ? Math.min(1, Math.max(0, fact.confidence))
            : 0.7;

          // Resolve entity node — finds or auto-creates via resolveOrCreate().
          //
          // On ambiguity this used to take candidates[0] "to avoid stalling a batch
          // job". Under ADR-040 two contacts named "Seth Berman" each hold their own
          // person node, so that is a coin flip that writes the fact onto whichever
          // node sorted first. A dropped fact can be re-extracted; a fact silently
          // attached to the wrong person cannot be found again to correct. (#1694)
          const resolved = await ctx.entityMemory.resolveOrCreate({
            label: subject,
            type: subjectType,
            source,
            confidence: 0.6,
          });

          if (resolved.kind === 'ambiguous') {
            // The only admissible tiebreaker is the caller's subject-contact hint, and
            // only when one candidate IS that contact's node. The hint identifies the
            // conversation's counterpart, which is not a claim that every fact in the
            // transcript is about them — so a hint that matches nothing tells us
            // nothing, and must not be used to pick.
            const hinted = await this.resolveHintedNodeId(ctx, subject_contact_id);
            const match = hinted
              ? resolved.candidates.find(n => n.id === hinted)
              : undefined;

            if (!match) {
              ambiguous++;
              ctx.log.warn(
                {
                  // Deliberately not `subject`: it is an LLM-extracted entity name lifted
                  // from a transcript, so it is usually a person's name, and the pino
                  // redact list covers senderId/email/phoneNumber but not this. The node
                  // ids identify the same entities without the PII, and are strictly more
                  // useful for diagnosis — an operator can look each one up.
                  candidateIds: resolved.candidates.map(n => n.id),
                  candidateCount: resolved.candidates.length,
                  hadContactHint: subject_contact_id !== undefined,
                  hintResolvedToNode: hinted !== undefined,
                },
                'extract-facts: ambiguous subject entity — skipping fact rather than guessing',
              );
              continue;
            }

            entityNode = match;
            ctx.log.debug(
              // Same reasoning as the warn above — chosenId identifies the entity.
              { chosenId: match.id, candidateCount: resolved.candidates.length },
              'extract-facts: ambiguous subject resolved via subject_contact_id',
            );
          } else {
            entityNode = resolved.node;
          }

          // --- Canonical contact attribute guard ---
          //
          // If the entity is a person node linked to a contact record, redirect
          // canonical attribute writes (timezone, title, organization, etc.) to
          // ContactService.updateContactFields() rather than the KG.
          if (entityNode.type === 'person' && ctx.contactService) {
            const patch = buildCanonicalPatch(attribute, value);
            if (patch !== null) {
              if (patch.fallbackToKg) {
                ctx.log.warn(
                  // entityNodeId, not subject: the LLM-extracted name is PII and the
                  // pino redact list does not cover it. attribute is logged only when
                  // it matches snake_case — otherwise it may itself be a name.
                  { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), reason: patch.reason },
                  'extract-facts: canonical attribute normalization failed — falling back to KG write',
                );
              } else {
                // findContactByKgNodeId is called outside the inner try/catch deliberately:
                // if it throws (DB error), we fall through to the KG write rather than
                // propagating. A transient lookup failure should not abort the fact write.
                // Result is cached per execute() call — multiple canonical facts about the
                // same person would otherwise cause an N+1 DB query.
                let contact: Contact | null | undefined;
                if (contactLookupCache.has(entityNode.id)) {
                  contact = contactLookupCache.get(entityNode.id);
                } else {
                  try {
                    contact = await ctx.contactService.findContactByKgNodeId(entityNode.id);
                    contactLookupCache.set(entityNode.id, contact ?? null);
                  } catch (lookupErr) {
                    ctx.log.warn(
                      { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), err: lookupErr },
                      'extract-facts: findContactByKgNodeId failed — falling back to KG write',
                    );
                    // Leave contact undefined — the guard below treats undefined the same as null.
                  }
                }

                // The principal's home timezone is not inferred from mail: a calendar
                // invite footer set it once and stopped inbox triage. The fact still
                // lands in the KG below; only the canonical column is protected.
                if (contact && principalLockedFields(contact, patch.fields).length > 0) {
                  ctx.log.info(
                    { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), contactId: contact.id },
                    'extract-facts: principal field is locked against extraction — keeping the fact in the KG',
                  );
                } else if (contact) {
                  if (maxStored !== undefined && stored + redirected >= maxStored) break;
                  try {
                    await ctx.contactService.updateContactFields(contact.id, patch.fields);
                    ctx.log.info(
                      { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), contactId: contact.id },
                      'extract-facts: canonical attribute redirected to ContactService',
                    );
                    redirected++;
                    if (maxStored !== undefined && stored + redirected >= maxStored) break;
                    continue;
                  } catch (err) {
                    if (err instanceof ContactValidationError) {
                      // Validation failure (e.g. primaryEmail not in CCI) — this is expected
                      // for some inputs; fall through so the information is preserved in the KG.
                      ctx.log.warn(
                        { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), contactId: contact.id, reason: err.message },
                        'extract-facts: canonical attribute validation failed — falling back to KG write',
                      );
                    } else {
                      // Infrastructure or programming error — do not silently diverge the
                      // contacts table from the KG. Increment failed and skip the KG write.
                      ctx.log.error(
                        { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), contactId: contact.id, err },
                        'extract-facts: canonical attribute redirect failed with unexpected error — skipping fact',
                      );
                      failed++;
                      continue;
                    }
                  }
                }
                // No contact record for this person node, or lookup failed — fall through.
              }
            }
          }

          // Use the context-aware source key so the rate limit counter matches
          // what AgentRuntime.resetRateLimit() clears after each task. The
          // LLM-provided `source` is a fallback for test/CLI contexts.
          const effectiveSource = ctx.memoryWriteSource ?? source;
          if (!ctx.memoryWriteSource) {
            ctx.log.debug(
              { fallbackSource: source },
              'extract-facts: memoryWriteSource not set — using input source fallback',
            );
          }

          // Who they are to the principal, and how the principal writes to them, land
          // on fixed exact keys only when the authenticated principal said so. Locking
          // the fact is an authority grant: an unauthenticated match on the principal's
          // address does not get it (GHSA-p49r-jqh2-v668). A trusted colleague's
          // statement stays an ordinary fact, so inference may still fill the key (#2753).
          const draftingKey = routeDraftingFactKey(attribute);
          if (maxStored !== undefined && stored + redirected >= maxStored) break;
          if (draftingKey && isPrincipalOriginated(ctx.taskMetadata)) {
            const drafted = await writeDraftingFact(ctx.entityMemory, {
              entityNodeId: entityNode.id,
              key: draftingKey,
              value,
              statedByPrincipal: true,
              source: effectiveSource,
            });
            if (drafted.written) {
              stored++;
            } else if (drafted.reason === 'principal-stated') {
              ctx.log.info(
                { entityNodeId: entityNode.id, ...logSafeAttribute(draftingKey) },
                'extract-facts: left a principal-stated drafting fact in place',
              );
            } else {
              ctx.log.warn(
                { entityNodeId: entityNode.id, ...logSafeAttribute(draftingKey), reason: drafted.reason },
                'extract-facts: drafting fact not stored',
              );
              failed++;
            }
            continue;
          }

          // Label format: "<attribute>: <value>" — human-readable and dedup-stable.
          // The validator uses semantic similarity on this label for near-duplicate detection.
          const label = `${attribute}: ${value}`;

          if (maxStored !== undefined && stored + redirected >= maxStored) break;

          const result = await ctx.entityMemory.storeFact({
            entityNodeId: entityNode.id,
            label,
            properties: { attribute, value },
            confidence,
            decayClass,
            source: effectiveSource,
          });

          if (result.stored) {
            if (result.action === 'auto_resolved') {
              // Incoming fact superseded a lower-confidence existing fact — audit trail preserved.
              ctx.log.info(
                { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), source: effectiveSource, nodeId: result.nodeId },
                'extract-facts: fact auto-resolved — existing superseded by higher-confidence incoming',
              );
            }
            stored++;
            if (maxStored !== undefined && stored + redirected >= maxStored) break;
          } else if (result.action === 'rate_limited') {
            // The 50-writes-per-task limit is exhausted — all remaining storeFact calls
            // in this batch will also fail, so break immediately rather than burning
            // through the rest of the loop and mis-reporting them as conflicts.
            ctx.log.error(
              { entityNodeId: entityNode.id, ...logSafeAttribute(attribute), source: effectiveSource, reason: result.reason },
              'extract-facts: write rate limit exceeded — aborting remaining facts in batch',
            );
            failed++;
            break;
          } else {
            // conflict, auto_rejected, or entity_not_found — expected semantic outcomes, not infra failures.
            // The two carriers are disjoint (#472): contradictions populate `conflict`,
            // operational rejections populate `reason`. Log both so the branch stays
            // one log line regardless of which outcome landed here.
            ctx.log.warn({ entityNodeId: entityNode.id, ...logSafeAttribute(attribute), conflict: result.conflict, reason: result.reason, action: result.action, source: effectiveSource }, 'extract-facts: fact not stored');
          }
        } catch (err) {
          // Re-throw programming errors — these indicate bugs in this handler (wrong
          // property access, invalid argument, unexpected resolveOrCreate return shape),
          // not transient infra failures. Absorbing them into `failed` hides regressions
          // behind a misleading metric; the outer catch will return { success: false }.
          if (
            err instanceof TypeError ||
            err instanceof ReferenceError ||
            err instanceof RangeError ||
            err instanceof EvalError ||
            err instanceof URIError
          ) {
            ctx.log.error(
              {
                err,
                // Never the raw subject name. entityNodeId is set after resolveOrCreate
                // succeeds; undefined here is the pre-resolve signal.
                entityNodeId: entityNode?.id,
                ...logSafeAttribute(attribute),
              },
              'extract-facts: unexpected programming error in fact loop — re-throwing',
            );
            throw err;
          }
          // Infrastructure errors (DB outage, connection loss) — log at error so they
          // surface in Sentry, then continue processing the remaining facts in the batch.
          ctx.log.error(
            {
              err,
              entityNodeId: entityNode?.id,
              ...logSafeAttribute(attribute),
            },
            'extract-facts: failed to persist fact, skipping',
          );
          failed++;
        }
      }

      ctx.log.info({ stored, redirected, failed, ambiguous }, 'extract-facts: complete');
      return { success: true, data: { stored, redirected, skipped: false, failed, ambiguous } };
    } catch (err) {
      // Two categories of errors reach here:
      // 1. LLMProvider errors (rate limits, auth, timeouts, 5xx) — these are returned as
      //    { type: 'error' } values above, not thrown, so this catch only fires for
      //    unexpected cases (e.g. provider implementation bug that throws instead of returning).
      // 2. Programming errors (TypeError, ReferenceError, RangeError, EvalError, URIError)
      //    re-thrown from the per-fact loop — indicate bugs in this handler, not infra issues.
      ctx.log.error({ err }, 'extract-facts: unexpected error');
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Resolve `subject_contact_id` to the KG node that contact holds, or undefined.
   *
   * Undefined for every "we cannot tell" case, and they are deliberately not
   * distinguished here: no hint supplied, no ContactService wired, the contact does
   * not exist, the contact holds no node (#1694's population), or the lookup failed.
   * All of them mean the same thing to the caller — there is no tiebreaker — and the
   * caller's response is identical: skip the fact rather than guess.
   *
   * Never throws. A contacts-table hiccup must not fail a whole extraction batch;
   * it degrades to "no hint available", which is the safe direction.
   */
  private async resolveHintedNodeId(
    ctx: ToolContext,
    subjectContactId: string | undefined,
  ): Promise<string | undefined> {
    if (!subjectContactId || !ctx.contactService) return undefined;

    try {
      const contact = await ctx.contactService.getContact(subjectContactId);
      if (!contact) {
        ctx.log.debug({ subjectContactId }, 'extract-facts: subject_contact_id matched no contact');
        return undefined;
      }
      if (!contact.kgNodeId) {
        ctx.log.debug(
          { subjectContactId },
          'extract-facts: subject contact holds no KG node — cannot disambiguate',
        );
        return undefined;
      }
      return contact.kgNodeId;
    } catch (err) {
      ctx.log.warn(
        { err, subjectContactId },
        'extract-facts: subject contact lookup failed — proceeding without a tiebreaker',
      );
      return undefined;
    }
  }
}
