import type {
  KnowledgeGraphStore,
  DecayWarningRow,
  DecayWarningActionResult,
  FactOwnerOptions,
  FactOwnership,
} from './knowledge-graph.js';
// EmbeddingService is part of the public constructor signature so callers don't need
// to know whether it's used directly here or delegated to the store. Currently the store
// owns all embedding calls (createNode embeds labels, semanticSearch embeds queries),
// so EntityMemory holds no direct reference. Kept in the API for forward-compatibility.
import type { EmbeddingService } from './embedding.js';
import type { MemoryValidator } from './validation.js';
import type { Logger } from '../logger.js';
import { maxSensitivity } from './sensitivity.js';
import type { SensitivityClassifier } from './sensitivity.js';
import type {
  KgNode,
  KgEdge,
  NodeType,
  EdgeType,
  Sensitivity,
  StoreFactOptions,
  SearchResult,
} from './types.js';
import { SENSITIVITY_LEVELS } from './types.js';
import { hasConflictingIdentifiers } from './identifier-guard.js';

export interface EdgeResult {
  edge: KgEdge;
  /** The node at the other end of the edge */
  node: KgNode;
  direction: 'inbound' | 'outbound';
}

// -- Public input types --

export interface CreateEntityOptions {
  type: NodeType;
  label: string;
  properties: Record<string, unknown>;
  source: string;
  // Optional confidence override; defaults to 0.7 (the store default).
  // Pass a lower value (e.g. 0.6) when creating nodes from LLM extraction
  // output, where the entity may be a first-time mention with no prior context.
  confidence?: number;
  // Explicit sensitivity override. When omitted, EntityMemory auto-classifies
  // the content using SensitivityClassifier and defaults to 'internal'.
  sensitivity?: Sensitivity;
  // Optional category hint for the classifier (e.g. 'financial').
  sensitivityCategory?: string;
}

export interface StoreFactResult {
  stored: boolean;
  /** The pipeline outcome — lets callers distinguish create/update from conflict / entity_not_found / rate_limited
   *  and take action accordingly (e.g. surfacing a conflict to the principal). */
  action: 'created' | 'updated' | 'conflict' | 'auto_rejected' | 'auto_resolved' | 'entity_not_found' | 'rate_limited';
  /** The ID of the persisted (or existing) fact node, if stored is true. */
  nodeId?: string;
  /** The sensitivity level that was assigned to the node (for audit event emission). */
  sensitivity?: Sensitivity;
  /** True when the sensitivity was re-classified from incoming content because the stored
   *  node could not be read back after an update (race condition / transient DB error).
   *  The emitted audit event sensitivity may differ from what is stored on the node.
   *  The caller should log a warning when this is true. */
  sensitivityFallback?: boolean;
  /** Human-readable contradiction message. Set only for the contradiction outcomes
   *  (`conflict` and `auto_rejected`) — never for operational rejections, so that a caller
   *  can treat a truthy `conflict` as "there is a contradiction to surface to the principal".
   *  See #472: this field used to double as the reason carrier for entity_not_found and
   *  rate_limited, which made that check fire on outcomes that are not contradictions. */
  conflict?: string;
  /** Human-readable operational reason for a non-contradiction rejection — set for
   *  `entity_not_found` and `rate_limited`. Kept separate from `conflict` (see #472). */
  reason?: string;
  /** The ID of the existing fact node involved in a contradiction.
   *  Populated when action === 'conflict' or action === 'auto_rejected' — lets
   *  the caller surface details or record the superseded node. */
  existingNodeId?: string;
}

export interface QueryResult {
  entity: KgNode;
  facts: KgNode[];
  /** Non-fact nodes directly connected to the entity, with the edge that links them. */
  relationships: Array<{ edge: KgEdge; node: KgNode }>;
}

// -- resolveOrCreate types --

export interface ResolveOrCreateOptions {
  label: string;
  type: NodeType;
  source: string;
  /** Confidence to use when auto-creating the entity. Defaults to 0.6 — lower than
   *  the createEntity default (0.7) to reflect that an auto-created node has no
   *  prior context confirming its identity. */
  confidence?: number;
}

export type ResolveOrCreateResult =
  | { kind: 'found'; node: KgNode }
  | { kind: 'created'; node: KgNode }
  | { kind: 'ambiguous'; candidates: KgNode[] };

// Fact node types — used to distinguish fact nodes from entity nodes when walking edges.
// Per types.ts, 'fact' is the only node type that carries atomic facts about entities.
const FACT_TYPE: NodeType = 'fact';

/** Maximum aliases per entity node. Guardrail against degenerate alias accumulation;
 *  real entities rarely have more than 3-4 name variants. */
export const MAX_ALIASES_PER_ENTITY = 10;

/** Max candidates to retrieve from semantic search during fuzzy resolution.
 *  Kept small — we only need the top few potential matches. */
const FUZZY_SEARCH_LIMIT = 5;

/**
 * EntityMemory: the high-level query layer that agents interact with.
 *
 * Wraps KnowledgeGraphStore (raw CRUD) and MemoryValidator (validation pipeline)
 * with domain-level operations: create entities, store facts, link entities,
 * semantic search, and the "what do I know about X?" compound query.
 *
 * Design: EntityMemory owns no storage — it delegates to store and validator.
 * This keeps it thin and testable. The store handles persistence and embeddings;
 * the validator handles rate limiting, deduplication, and contradiction detection.
 *
 * The optional SensitivityClassifier (issue #200) auto-assigns sensitivity to nodes
 * when the caller does not specify one. Without a classifier, nodes default to 'internal'.
 */
export class EntityMemory {
  /** Settles when the last queued exact-key write in this process finishes; see storeFact(). */
  private exactKeyWriteTail: Promise<void> = Promise.resolve();

  constructor(
    private store: KnowledgeGraphStore,
    private validator: MemoryValidator,
    // Read for its profile's fuzzy-resolution thresholds only. All embedding work is
    // delegated to the store (createNode embeds labels; semanticSearch embeds queries).
    private embeddingService: EmbeddingService,
    private logger: Logger,
    private sensitivityClassifier?: SensitivityClassifier,
  ) {}

  /**
   * Create a non-fact entity node (person, org, project, etc.).
   * Facts about the entity are stored separately via storeFact().
   *
   * Uses upsertNode internally so that calling createEntity twice with the
   * same (label, type) pair returns the existing node rather than creating
   * a duplicate. The `created` flag lets callers distinguish first-insert
   * from re-assertion, which is useful for applying defaults (e.g. roles in
   * ContactService) without overwriting data set by a later, richer call.
   *
   * Sensitivity is auto-classified from the label + properties unless explicitly
   * provided by the caller.
   */
  async createEntity(options: CreateEntityOptions): Promise<{ entity: KgNode; created: boolean }> {
    const sensitivity: Sensitivity = options.sensitivity
      ?? this.sensitivityClassifier?.classify(options.label, options.properties, options.sensitivityCategory)
      ?? 'internal';

    const { node, created } = await this.store.upsertNode({
      type: options.type,
      label: options.label,
      properties: options.properties,
      source: options.source,
      confidence: options.confidence ?? 0.7,
      sensitivity,
    });
    return { entity: node, created };
  }

  /**
   * Mint a contact-anchored entity node (ADR-040).
   *
   * Unlike createEntity(), this never deduplicates by label: anchored nodes sit outside
   * idx_kg_nodes_unique precisely so two contacts sharing a display name can each hold
   * their own. Callers that want label dedup want createEntity().
   *
   * Only ContactService and the principal/agent bootstrap paths should call this — the
   * node it creates is meaningless until a contact points at it.
   */
  async createAnchoredEntity(options: CreateEntityOptions): Promise<KgNode> {
    const sensitivity: Sensitivity = options.sensitivity
      ?? this.sensitivityClassifier?.classify(options.label, options.properties, options.sensitivityCategory)
      ?? 'internal';

    return this.store.createNode({
      type: options.type,
      label: options.label,
      properties: options.properties,
      source: options.source,
      confidence: options.confidence ?? 0.7,
      sensitivity,
      identitySource: 'contact',
    });
  }

  /**
   * Adopt an existing label-tier node as a contact's identity (ADR-040).
   *
   * This is what preserves the good part of the old behaviour: Curia learns about
   * "Dana Wu" from an email body, Dana later emails in, and her new contact inherits the
   * facts already accumulated about her rather than starting empty.
   *
   * Returns false when the node is gone, archived, or already anchored to another
   * contact — the caller must then mint a fresh node rather than share an identity.
   */
  async adoptEntity(nodeId: string): Promise<boolean> {
    return this.store.anchorNode(nodeId);
  }

  /**
   * Archive an entity node and cascade to its incident edges.
   *
   * Used when a contact is deleted: an anchored node's whole meaning is "this contact",
   * so it retires with the contact rather than lingering as an orphan (ADR-040).
   */
  async archiveEntity(nodeId: string): Promise<void> {
    return this.store.archiveNode(nodeId);
  }

  /** Retrieve an entity node by ID. Returns undefined if not found. */
  async getEntity(id: string): Promise<KgNode | undefined> {
    return this.store.getNode(id);
  }

  /**
   * Update a node's label and/or properties.
   *
   * ╔══════════════════════════════════════════════════════════════════════╗
   * ║  IMPORTANT — READ BEFORE CALLING THIS METHOD                        ║
   * ║                                                                      ║
   * ║  When `updates.label` is provided, this method checks whether the   ║
   * ║  new label collides with an existing node of the same type.         ║
   * ║  If a collision is found, the two nodes are MERGED — the existing   ║
   * ║  node becomes canonical and the node you passed in is DELETED.      ║
   * ║                                                                      ║
   * ║  When merged === true:                                               ║
   * ║    • node.id in the result is DIFFERENT from the id you passed in   ║
   * ║    • The original id no longer exists in the knowledge graph        ║
   * ║    • You MUST update any local reference to the old id              ║
   * ║    • Surface this to the agent — it needs to know the canonical id  ║
   * ║                                                                      ║
   * ║  Example:                                                            ║
   * ║    const { node, merged } = await entityMemory.updateNode(          ║
   * ║      oldId, { label: 'Jane Doe' }                                    ║
   * ║    );                                                                ║
   * ║    if (merged) {                                                     ║
   * ║      // oldId is gone. node.id is the canonical Jane Doe node.      ║
   * ║      // Log, surface to the agent, update your local reference.     ║
   * ║    }                                                                 ║
   * ╚══════════════════════════════════════════════════════════════════════╝
   */
  async updateNode(
    id: string,
    updates: { label?: string; properties?: Record<string, unknown> },
  ): Promise<{ node: KgNode; merged: boolean }> {
    if (!updates.label) {
      // Properties-only update — no collision possible, simple pass-through
      const node = await this.store.updateNode(id, updates);
      return { node, merged: false };
    }

    // Label change: check for a collision with an existing node of the same type
    const current = await this.store.getNode(id);
    if (!current) throw new Error(`Node not found: ${id}`);

    if (current.type !== FACT_TYPE) {
      const candidates = await this.store.findNodesByLabel(updates.label);
      const collision = candidates.find(n => n.type === current.type && n.id !== id);

      if (collision) {
        // Merge: the existing node is canonical; the node being renamed is secondary.
        // mergeEntities handles property merge, fact migration, edge re-pointing,
        // and deletion of the secondary node.
        await this.mergeEntities(collision.id, id);
        // Re-fetch canonical to get post-merge state (properties may have been updated)
        const canonical = await this.store.getNode(collision.id);
        if (!canonical) throw new Error(`Canonical node not found after merge: ${collision.id}`);
        return { node: canonical, merged: true };
      }
    }

    // No collision — proceed with normal label update.
    // Wrap in try/catch to handle a TOCTOU race: another process may have inserted
    // a conflicting node between the findNodesByLabel check above and the UPDATE here.
    // Postgres error 23505 (unique_violation) indicates exactly this scenario.
    try {
      const node = await this.store.updateNode(id, updates);
      return { node, merged: false };
    } catch (err) {
      const pgCode = (err as { code?: string }).code;
      const errMessage = (err as { message?: string }).message ?? '';
      const isUniqueViolation = pgCode === '23505' || errMessage.toLowerCase().includes('unique');

      if (!isUniqueViolation) throw err;

      // Race lost: re-do collision lookup now that the conflicting row exists.
      // Re-fetch current to ensure we have the latest type (the node may have been
      // modified by the concurrent process between our initial getNode and now).
      const raced = await this.store.getNode(id);
      if (!raced) throw new Error(`Node not found after unique-violation race: ${id}`);

      const racedCandidates = await this.store.findNodesByLabel(updates.label!);
      const racedCollision = racedCandidates.find(n => n.type === raced.type && n.id !== id);

      if (!racedCollision) {
        // The conflicting node was deleted before we re-queried — retry the update.
        const node = await this.store.updateNode(id, updates);
        return { node, merged: false };
      }

      // Collision confirmed post-race: merge as normal.
      await this.mergeEntities(racedCollision.id, id);
      const canonical = await this.store.getNode(racedCollision.id);
      if (!canonical) throw new Error(`Canonical node not found after race-condition merge: ${racedCollision.id}`);
      return { node: canonical, merged: true };
    }
  }

  /**
   * Find entity nodes by label (case-insensitive, exact match).
   * Delegates to store.findNodesByLabel which uses ILIKE in Postgres
   * and a toLowerCase comparison in the in-memory backend.
   */
  async findEntities(label: string): Promise<KgNode[]> {
    return this.store.findNodesByLabel(label);
  }

  /**
   * Find or create an entity node by label.
   *
   * Resolution logic (in order):
   *   1 exact match  → return { kind: 'found', node }
   *   2+ exact matches, exactly one has the expected type → { kind: 'found', node: typeMatch }
   *   2+ exact matches, several share the expected type → { kind: 'ambiguous', candidates }
   *   2+ exact matches, none has the expected type → { kind: 'ambiguous', candidates }
   *   0 exact matches, fuzzy score ≥ fuzzyResolve → auto-resolve, learn alias, return { kind: 'found', node }
   *   0 exact matches, fuzzy score in [fuzzyAmbiguityFloor, fuzzyResolve) → return { kind: 'ambiguous', candidates }
   *   0 exact matches, fuzzy score < fuzzyAmbiguityFloor → create via createEntity(), return { kind: 'created', node }
   *   (both thresholds come from the embedding profile; 0.90 and 0.75 for OpenAI's model)
   *
   * Three phases: (1) exact label match via findNodesByLabel, (2) embedding-based fuzzy
   * resolution when exact match finds nothing, (3) create if no plausible candidate exists.
   *
   * This is the shared primitive used by both memory-store (agent-directed writes)
   * and extract-facts (background batch extraction). Callers handle 'ambiguous'
   * differently: memory-store surfaces candidates to the agent for disambiguation;
   * extract-facts tries its optional subject_contact_id tiebreaker and otherwise skips
   * the fact, counting it. Neither guesses — see #1694.
   */
  async resolveOrCreate(options: ResolveOrCreateOptions): Promise<ResolveOrCreateResult> {
    // Phase 1: exact match on canonical label + aliases
    const matches = await this.store.findNodesByLabel(options.label);

    if (matches.length === 1) {
      const node = matches[0]!;
      // Single-match returns 'found' even when the type doesn't match the caller's
      // hint. This is intentional: a lone label match almost always represents the
      // same real-world entity under a different type classification. The 2+ path
      // uses type as a tiebreaker because multiple nodes genuinely share a name;
      // with one match there is nothing to disambiguate. We log a warning so
      // operators can spot patterns that suggest genuinely distinct entities.
      // See: https://github.com/josephfung/curia/issues/474
      if (node.type !== options.type) {
        this.logger.warn(
          // nodeId, not label: the caller-supplied name is PII and the
          // pino redact list does not cover it.
          { expectedType: options.type, actualType: node.type, nodeId: node.id },
          'resolveOrCreate: single match type differs from caller hint',
        );
      }
      return { kind: 'found', node };
    }

    if (matches.length > 1) {
      // 2+ matches — type is the discriminator, but only when it actually discriminates.
      //
      // Exactly one candidate of the requested type is unambiguous: a person "River" and
      // an organization "River" are different entities, and a caller asking for a person
      // means the person. Treating that as ambiguous would make every cross-type label
      // collision unresolvable.
      //
      // Two or more candidates of the requested type is a different situation entirely.
      // Nothing in the label, the type, or the ordering distinguishes them, so returning
      // the first is not a resolution — it is a coin flip that silently attaches the
      // caller's fact to whichever node the backend happened to return first. Under
      // ADR-040, where two contacts named "Seth Berman" each hold their own person node,
      // that coin flip is the misattribution the whole change exists to prevent. It is
      // also already reachable today through shared aliases, which carry no cross-node
      // uniqueness. Declining and letting the caller disambiguate loses a fact; guessing
      // corrupts one. (#1694)
      const typeMatches = matches.filter(n => n.type === options.type);
      if (typeMatches.length === 1) {
        return { kind: 'found', node: typeMatches[0]! };
      }
      // Either nothing matched the requested type, or several did. Both need the caller
      // to pick. When several share the type, surface only those — the cross-type
      // candidates are noise for a caller that already told us which type it wants.
      return {
        kind: 'ambiguous',
        candidates: typeMatches.length > 1 ? typeMatches : matches,
      };
    }

    // Phase 2: no exact match — try embedding-based fuzzy resolution.
    // semanticSearch() embeds the query and returns results sorted by score desc.
    // Does not filter by entity type — consistent with single-match behavior above (which
    // also returns 'found' across types). Type is only used as a tiebreaker.
    //
    // Facts are excluded in the query, not afterwards: facts often name their entity and
    // can outscore it, so dropping them from the top FUZZY_SEARCH_LIMIT left no candidate
    // and phase 3 created a duplicate (#2248).
    //
    // The entire phase is wrapped so that embedding API failures or transient DB
    // errors fall through gracefully to Phase 3 (entity creation). This preserves
    // the pre-PR behavior as the degraded-mode path — fact storage must not block
    // on embedding service availability.
    try {
      const rawFuzzyResults = await this.store.semanticSearch(options.label, {
        limit: FUZZY_SEARCH_LIMIT,
        entitiesOnly: true,
        purpose: 'similarity',
      });
      // Labels carrying different order numbers / ids embed almost identically but
      // are different things. Drop such candidates before partitioning so they are
      // neither auto-resolved nor offered as ambiguous; phase 3 creates instead (#2023).
      const fuzzyResults = rawFuzzyResults.filter(
        r => !hasConflictingIdentifiers(options.label, r.node.label),
      );
      if (fuzzyResults.length < rawFuzzyResults.length) {
        // Leave a trace of the veto. Node ids only: labels are entity names (PII).
        const vetoedNodeIds = rawFuzzyResults.filter(r => !fuzzyResults.includes(r)).map(r => r.node.id);
        this.logger.debug({ vetoedNodeIds }, 'Identifier guard dropped fuzzy entity candidates with conflicting ids');
      }
      const { fuzzyResolve, fuzzyAmbiguityFloor } = this.embeddingService.profile.thresholds;

      // Partition candidates by threshold
      const autoResolve = fuzzyResults.filter(r => r.score >= fuzzyResolve);
      const ambiguous = fuzzyResults.filter(
        r => r.score >= fuzzyAmbiguityFloor && r.score < fuzzyResolve,
      );

      if (autoResolve.length > 0) {
        // Pick the best match; use type as tiebreaker if multiple exceed the threshold
        const typeMatch = autoResolve.find(r => r.node.type === options.type);
        const best = typeMatch ?? autoResolve[0]!;

        if (best.node.type !== options.type) {
          this.logger.warn(
            { expectedType: options.type, actualType: best.node.type, nodeId: best.node.id },
            'resolveOrCreate: fuzzy auto-resolve type differs from caller hint',
          );
        }

        // Learn the alias so future lookups resolve via exact match.
        // addAlias is best-effort — never throws.
        await this.addAlias(best.node.id, options.label);

        // Re-fetch so the returned node reflects the newly learned alias.
        // Falls back to the pre-alias snapshot on getNode failure (best-effort).
        let refreshed: KgNode | undefined;
        try {
          refreshed = await this.store.getNode(best.node.id) ?? undefined;
        } catch (err) {
          this.logger.warn(
            { nodeId: best.node.id, error: err instanceof Error ? err.message : String(err) },
            'resolveOrCreate: failed to re-fetch node after alias learning — returning pre-alias snapshot',
          );
        }
        return { kind: 'found', node: refreshed ?? best.node };
      }

      if (ambiguous.length > 0) {
        return { kind: 'ambiguous', candidates: ambiguous.map(r => r.node) };
      }
    } catch (err) {
      this.logger.warn(
        // No node id yet — log the type hint, not the raw label.
        // errorName, not err.message: embedding/DB errors can echo the query
        // (the caller-supplied name) and pino does not redact it.
        { expectedType: options.type, errorName: err instanceof Error ? err.name : typeof err },
        'resolveOrCreate: fuzzy semantic search failed — falling back to entity creation',
      );
      // Fall through to Phase 3 intentionally: fact storage must not block on
      // embedding API availability. The entity will be created as a new node,
      // which is the same behavior as before this fuzzy-resolution feature.
    }

    // Phase 3: no match at all — create a new entity
    const { entity } = await this.createEntity({
      type: options.type,
      label: options.label,
      properties: {},
      source: options.source,
      confidence: options.confidence ?? 0.6,
    });
    return { kind: 'created', node: entity };
  }

  /**
   * Store a confirmed name variant as an alias on an entity node.
   *
   * Lowercases the alias before storing. Silently skips if:
   * - The alias matches the canonical label (case-insensitive)
   * - The alias already exists in the aliases array
   * - The entity has reached MAX_ALIASES_PER_ENTITY (10)
   * - The entity node does not exist
   *
   * Does not throw — alias learning is best-effort and should never
   * block fact storage.
   */
  async addAlias(nodeId: string, alias: string): Promise<void> {
    // Non-throwing contract: alias learning must never block fact storage.
    try {
      const lowerAlias = alias.toLowerCase();

      // Reading the node here serves two purposes: canonical-label check (the
      // backend predicate cannot cover this since the label is not in the aliases
      // array) and cap-warning logging. The actual dedup+cap guard is atomic in
      // the backend, so this read is for logging only — not for correctness.
      const node = await this.store.getNode(nodeId);
      if (!node) {
        // nodeId, not alias: the variant is PII and the pino redact list does not cover it.
        this.logger.warn({ nodeId }, 'addAlias: entity node not found');
        return;
      }

      // Skip if alias matches the canonical label (backend predicate won't catch this)
      if (node.label.toLowerCase() === lowerAlias) {
        return;
      }

      // Log before delegating so the warning appears even if the backend silently rejects.
      if (node.aliases.length >= MAX_ALIASES_PER_ENTITY) {
        this.logger.warn(
          { nodeId, count: node.aliases.length, max: MAX_ALIASES_PER_ENTITY },
          'addAlias: alias cap reached — skipping',
        );
        return;
      }

      const added = await this.store.addAlias(nodeId, lowerAlias);
      if (!added) {
        // Backend rejected — likely a dedup or cap race between our pre-flight read and this write.
        // The backend's atomic predicate handled it correctly; this is just for observability.
        this.logger.debug(
          { nodeId },
          'addAlias: backend rejected (dedup or cap race)',
        );
      }
    } catch (err) {
      this.logger.warn(
        { nodeId, errorName: err instanceof Error ? err.name : typeof err },
        'addAlias: unexpected error — skipping',
      );
      // Best-effort: do not rethrow
    }
  }

  /**
   * Store a fact about an entity, running it through the full validation pipeline:
   * rate limiting → deduplication → (optionally) contradiction detection.
   *
   * Returns:
   * - { stored: true, nodeId, sensitivity } on create (new fact node + edge persisted)
   * - { stored: true, nodeId, sensitivity } on update (duplicate merged into existing node)
   * - { stored: false, conflict } on contradiction (conflict / auto_rejected)
   * - { stored: false, reason } on operational rejection (rate_limited / entity_not_found)
   *
   * The sensitivity field in the result is what was actually assigned to the node —
   * the execution layer uses this to populate memory.store audit events.
   *
   * Note: storeFact calls validator.validate(), which handles rate limiting and
   * deduplication but NOT contradiction detection. Contradiction detection
   * requires callers to invoke validator.validateContradiction() directly when
   * they have attribute metadata and a confidence value to compare against.
   *
   * Exact-key writes (#2252) are serialized per (entity, key): the validator's
   * find-or-create is check-then-act, so two overlapping writes of a missing key
   * would otherwise both create a fact. The write runs under a database advisory
   * lock named for the entity and key, which also excludes a second Curia process
   * — the instance lock (ADR-051) is advisory and does not stop one from starting.
   */
  async storeFact(options: StoreFactOptions): Promise<StoreFactResult> {
    const exactKey = options.exactKey === true
      ? (options.properties as Record<string, unknown> | undefined)?.key
      : undefined;
    if (typeof exactKey === 'string') {
      return this.withExactKeyLock(`kg-exact-key:${options.entityNodeId}:${exactKey}`, () =>
        this.storeFactUnserialized(options),
      );
    }
    return this.storeFactUnserialized(options);
  }

  /**
   * Runs `fn` under the database lock `lockKey`. Exact-key writes in this process
   * also queue behind one another first, so it holds at most one lock connection
   * at a time and cannot drain the pool while `fn` needs connections of its own.
   * Config writes are low-volume, so queueing different keys costs little.
   */
  private async withExactKeyLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.exactKeyWriteTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.exactKeyWriteTail = previous.then(() => current);
    await previous;
    try {
      return await this.store.withAdvisoryLock(lockKey, fn);
    } finally {
      release();
    }
  }

  private async storeFactUnserialized(options: StoreFactOptions): Promise<StoreFactResult> {
    // Use contradiction detection when the fact carries `attribute` metadata,
    // since an attribute-based fact can directly contradict an existing one
    // (same entity, same attribute, different value). For facts without attribute
    // metadata, fall back to plain dedup + rate-limit validation.
    // An exact-key write is an upsert of that key, not a second fact about the
    // same attribute. Contradiction detection would flag a new value at the same
    // confidence and refuse the update (#2753).
    const hasAttribute = options.exactKey !== true
      && (options.properties as Record<string, unknown> | undefined)?.attribute !== undefined;
    const result = hasAttribute
      ? await this.validator.validateContradiction({
          ...options,
          // validateContradiction requires a concrete confidence value for its
          // conflict reason message; use the caller's value or the same default
          // that storeFact would apply when persisting the node.
          confidence: options.confidence ?? 0.7,
        })
      : await this.validator.validate(options);

    switch (result.action) {
      case 'create': {
        // Resolve sensitivity: caller override → classifier → default 'internal'.
        // The classifier runs on the fact label and any provided properties so that
        // content like "Q3 salary plan: $2.4M" is tagged 'confidential' automatically.
        const sensitivity: Sensitivity = options.sensitivity
          ?? this.sensitivityClassifier?.classify(
            options.label,
            options.properties ?? {},
            options.sensitivityCategory,
          )
          ?? 'internal';

        // Persist the fact node, then link it to the entity with a 'relates_to' edge
        // so getFacts() can discover it. store.createNode() returns the persisted node
        // with its assigned ID, so we use that directly for the edge.
        const persistedNode = await this.store.createNode({
          type: FACT_TYPE,
          label: result.validated.label,
          properties: result.validated.properties,
          confidence: result.validated.provenance.confidence,
          decayClass: result.validated.provenance.decayClass,
          source: result.validated.provenance.source,
          // The validator's dedup vector when it is also the storable one; otherwise
          // the store embeds the label as a document.
          embedding: result.validated.embedding,
          sensitivity,
        });

        // If edge creation fails, the node we just created becomes an orphan
        // (unreachable via any entity) — attempt to clean it up before re-throwing.
        try {
          await this.store.createEdge({
            sourceNodeId: options.entityNodeId,
            targetNodeId: persistedNode.id,
            type: 'relates_to',
            properties: {},
            source: options.source,
          });
        } catch (err) {
          // Attempt to clean up the orphan node. If cleanup also fails, log at error level
          // so the dangling node can be found and removed manually.
          try {
            await this.store.deleteNode(persistedNode.id);
          } catch (cleanupErr) {
            // Include both errors so the log entry is self-contained — an operator can see
            // why the edge failed and why cleanup failed without correlating with caller logs.
            this.logger.error(
              { nodeId: persistedNode.id, edgeCreationErr: err, cleanupErr },
              'storeFact: edge creation failed and orphan cleanup also failed — fact node is now dangling',
            );
          }
          throw err;
        }

        this.validator.recordWrite(options.source);
        return { stored: true, action: 'created', nodeId: persistedNode.id, sensitivity };
      }

      case 'update': {
        // Near-duplicate (or exact-key match) — merge properties into the existing
        // node. exactKey upserts also pass newLabel so label stays aligned with
        // properties.key (#2252); semantic merges leave the label alone.
        await this.store.updateNode(result.existingNodeId, {
          properties: result.mergedProperties,
          ...(result.newLabel !== undefined ? { label: result.newLabel } : {}),
        });
        this.validator.recordWrite(options.source);

        // Read the existing node after the merge to get the current state.
        // A successful updateNode followed by a missing getNode is unexpected — flag it
        // via sensitivityFallback so the caller (execution layer observer) can log a
        // warning. We still emit the audit event rather than dropping it.
        const existingNode = await this.store.getNode(result.existingNodeId);
        const sensitivityFallback = existingNode === undefined;
        const existingSensitivity: Sensitivity = existingNode?.sensitivity ?? 'internal';

        // Ratchet: merged content can only increase sensitivity, never decrease.
        // A near-duplicate that adds PII or financial data must be persisted at the
        // higher level — keeping the original classification would silently under-protect.
        const incomingSensitivity: Sensitivity = options.sensitivity
          ?? this.sensitivityClassifier?.classify(
            options.label,
            result.mergedProperties ?? options.properties ?? {},
            options.sensitivityCategory,
          )
          ?? 'internal';
        const sensitivity = maxSensitivity(existingSensitivity, incomingSensitivity);

        if (!sensitivityFallback && sensitivity !== existingSensitivity) {
          await this.store.updateNode(result.existingNodeId, { sensitivity });
        }

        return { stored: true, action: 'updated', nodeId: result.existingNodeId, sensitivity, sensitivityFallback };
      }

      case 'conflict':
        return {
          stored: false,
          action: 'conflict',
          conflict: result.reason,
          existingNodeId: result.existingNodeId,
        };

      case 'entity_not_found':
        // Operational rejection, not a contradiction — reason rides on `reason` (#472).
        return { stored: false, action: 'entity_not_found', reason: result.reason };

      case 'rate_limited':
        // Operational rejection, not a contradiction — reason rides on `reason` (#472).
        return { stored: false, action: 'rate_limited', reason: result.reason };

      case 'auto_rejected':
        // Spec line 121: incoming confidence was lower — write dropped, no store update.
        // The existing node is left untouched; we surface the reason so the caller can
        // decide whether to log, audit-emit, or surface it to the agent.
        this.logger.info(
          {
            entityNodeId: options.entityNodeId,
            existingNodeId: result.existingNodeId,
            reason: result.reason,
          },
          'storeFact: incoming fact auto-rejected — existing fact has higher confidence',
        );
        return {
          stored: false,
          action: 'auto_rejected',
          conflict: result.reason,
          existingNodeId: result.existingNodeId,
        };

      case 'auto_resolved': {
        // Incoming fact has higher confidence than the existing one — supersede in place.
        // The validator already built newProperties with the previous_values audit trail,
        // so we don't need to reconstruct it here.
        //
        // Apply the same sensitivity ratchet as the 'update' case: merged content can
        // only increase sensitivity, never decrease. This ensures a high-confidence
        // replacement that adds PII or financial data is stored at the correct level.
        await this.store.updateNode(result.existingNodeId, {
          label: result.newLabel,
          properties: result.newProperties,
          confidence: result.newConfidence,
        });
        this.validator.recordWrite(options.source);

        // Read the node back to get its current sensitivity for the ratchet calculation.
        // If getNode returns undefined (unexpected transient error after a successful update),
        // flag it via sensitivityFallback so the caller can log a warning — same pattern
        // as the 'update' case.
        const existingNode = await this.store.getNode(result.existingNodeId);
        const sensitivityFallback = existingNode === undefined;
        const existingSensitivity: Sensitivity = existingNode?.sensitivity ?? 'internal';

        const incomingSensitivity: Sensitivity = options.sensitivity
          ?? this.sensitivityClassifier?.classify(
            result.newLabel,
            result.newProperties ?? options.properties ?? {},
            options.sensitivityCategory,
          )
          ?? 'internal';
        const sensitivity = maxSensitivity(existingSensitivity, incomingSensitivity);

        if (!sensitivityFallback && sensitivity !== existingSensitivity) {
          await this.store.updateNode(result.existingNodeId, { sensitivity });
        }

        return {
          stored: true,
          action: 'auto_resolved',
          nodeId: result.existingNodeId,
          sensitivity,
          sensitivityFallback,
        };
      }
    }
  }

  /**
   * Get all fact nodes linked to an entity.
   *
   * Walks all edges from the entity node and filters for nodes whose type
   * is 'fact'. This deliberately excludes other entity nodes that happen to
   * be linked (e.g. a person linked to a project via 'works_on') — those are
   * returned by query() as relationships instead.
   */
  async getFacts(entityNodeId: string): Promise<KgNode[]> {
    // Single JOIN (Postgres) / one walk (in-memory) — avoids N getNode round
    // trips on large config anchors (#2252). Dangling edges are simply absent
    // from the join result rather than logged here.
    return this.store.getConnectedFacts(entityNodeId);
  }

  /**
   * Find entity-to-entity relationship edges for a node.
   *
   * Returns edges in both directions by default. Excludes edges to 'fact' nodes —
   * those are atomic facts stored on a single entity and are not relationships.
   *
   * Each result includes the connected node and a direction label relative to nodeId.
   * 'outbound' means nodeId is the source; 'inbound' means nodeId is the target.
   */
  async findEdges(
    nodeId: string,
    opts?: { type?: EdgeType; direction?: 'inbound' | 'outbound' | 'both' },
  ): Promise<EdgeResult[]> {
    const direction = opts?.direction ?? 'both';
    const allEdges = await this.store.getEdgesForNode(nodeId);
    const results: EdgeResult[] = [];

    for (const edge of allEdges) {
      // Determine direction relative to nodeId
      const isOutbound = edge.sourceNodeId === nodeId;
      const edgeDirection: 'inbound' | 'outbound' = isOutbound ? 'outbound' : 'inbound';

      // Apply direction filter
      if (direction !== 'both' && edgeDirection !== direction) continue;

      // Apply type filter
      if (opts?.type !== undefined && edge.type !== opts.type) continue;

      // Resolve the node on the other side
      const otherId = isOutbound ? edge.targetNodeId : edge.sourceNodeId;
      const node = await this.store.getNode(otherId);
      if (!node) {
        // Dangling edge — the referenced node no longer exists. This indicates a referential
        // integrity violation (cascade delete failure or missing migration). Skip the edge so
        // the caller still gets a result, but log so this surfaces in monitoring.
        // @TODO: emit a bus event for the audit logger once bus access is available here.
        this.logger.error(
          { edgeId: edge.id, nodeId: otherId, entityNodeId: nodeId },
          'findEdges: dangling edge detected — referenced node does not exist',
        );
        continue;
      }

      // Exclude fact nodes — they're stored facts about a single entity, not relationships
      if (node.type === FACT_TYPE) continue;

      results.push({ edge, node, direction: edgeDirection });
    }

    return results;
  }

  /**
   * Delete a relationship edge by ID. Hard delete — permanent, no soft-delete.
   * The store logs the deletion at debug level internally.
   *
   * @TODO Phase 2: emit a bus event for the audit logger (requires bus access in EntityMemory).
   */
  async deleteEdge(id: string): Promise<void> {
    await this.store.deleteEdge(id);
  }

  /**
   * Create a typed relationship edge between two entity nodes.
   * This is for entity-to-entity links (person works_on project, etc.)
   * rather than entity-to-fact links (which storeFact handles internally).
   */
  async link(
    sourceId: string,
    targetId: string,
    edgeType: EdgeType,
    properties: Record<string, unknown>,
    source: string,
  ): Promise<KgEdge> {
    return this.store.createEdge({
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      type: edgeType,
      properties,
      source,
    });
  }

  /**
   * Merge secondary KG node into primary.
   *
   * Survivorship rules:
   * - Scalar properties: most-recent-wins by comparing node temporal.lastConfirmedAt
   *   timestamps. If timestamps are equal, primary wins.
   * - Facts (child fact nodes): secondary's facts are re-stored on primary
   *   via storeFact() to preserve deduplication logic.
   *
   * Phase 1: scalar properties + facts. Phase 2: relationship edge re-pointing
   * and secondary node deletion (implemented below).
   */
  async mergeEntities(primaryId: string, secondaryId: string): Promise<void> {
    const primaryNode = await this.store.getNode(primaryId);
    const secondaryNode = await this.store.getNode(secondaryId);

    if (!primaryNode) throw new Error(`Primary KG node not found: ${primaryId}`);
    if (!secondaryNode) throw new Error(`Secondary KG node not found: ${secondaryId}`);

    // Merge scalar properties: most-recent-wins by lastConfirmedAt; primary wins on tie.
    const primaryUpdatedAt = primaryNode.temporal.lastConfirmedAt.getTime();
    const secondaryUpdatedAt = secondaryNode.temporal.lastConfirmedAt.getTime();

    const mergedProperties: Record<string, unknown> = { ...primaryNode.properties };

    if (secondaryUpdatedAt > primaryUpdatedAt) {
      // Secondary is more recent — its non-null properties override primary
      for (const [key, val] of Object.entries(secondaryNode.properties)) {
        if (val !== null && val !== undefined) {
          mergedProperties[key] = val;
        }
      }
    } else {
      // Primary wins — fill in only missing properties from secondary
      for (const [key, val] of Object.entries(secondaryNode.properties)) {
        if (val !== null && val !== undefined && !(key in mergedProperties)) {
          mergedProperties[key] = val;
        }
      }
    }

    // Update primary node with the merged property set
    await this.store.updateNode(primaryId, { properties: mergedProperties });

    // Union secondary's aliases into primary.
    // Primary's aliases take priority: secondary extras are dropped if combined > cap.
    const newAliases = secondaryNode.aliases.filter(
      a => !primaryNode.aliases.includes(a),
    );
    const combined = [...primaryNode.aliases, ...newAliases];
    const capped = combined.slice(0, MAX_ALIASES_PER_ENTITY);

    if (capped.length < combined.length) {
      this.logger.warn(
        { primaryId, secondaryId, dropped: combined.slice(MAX_ALIASES_PER_ENTITY) },
        'mergeEntities: alias cap reached — dropping excess secondary aliases',
      );
    }

    if (capped.length > primaryNode.aliases.length) {
      await this.store.updateNode(primaryId, { aliases: capped });
    }

    // Move facts: fetch secondary's facts and re-store them on primary.
    // getFacts() is more efficient than query() here — it returns only fact nodes
    // without resolving relationship edges, which we don't need for the merge.
    // storeFact() will handle deduplication — near-duplicate facts will merge
    // rather than create duplicates.
    const secondaryFacts = await this.getFacts(secondaryId);
    for (const factNode of secondaryFacts) {
      // Fact content lives in the node label; extra attributes may be in properties.
      // We propagate the original source and sensitivity so provenance is preserved.
      await this.storeFact({
        entityNodeId: primaryId,
        label: factNode.label,
        properties: factNode.properties,
        confidence: factNode.temporal.confidence,
        decayClass: factNode.temporal.decayClass,
        source: factNode.temporal.source,
        // Carry the original sensitivity — don't re-classify on merge since the node's
        // content hasn't changed.
        sensitivity: factNode.sensitivity,
      });
    }

    // Phase 2: Re-point secondary's entity relationship edges to primary.
    // We iterate all edges on secondary and upsert equivalent edges on primary.
    // upsertEdge handles the bidirectional uniqueness constraint atomically —
    // if primary already has the same edge, confidence is raised rather than
    // creating a duplicate. Edges to fact nodes are skipped — facts were
    // already re-stored on primary in Phase 1 via storeFact().
    const secondaryEdges = await this.store.getEdgesForNode(secondaryId);
    const secondaryFactNodeIds: string[] = [];

    for (const edge of secondaryEdges) {
      const isOutbound = edge.sourceNodeId === secondaryId;
      const otherId = isOutbound ? edge.targetNodeId : edge.sourceNodeId;

      // Self-loop guard (should not exist, but be defensive)
      if (otherId === secondaryId) continue;
      // Skip edges pointing to primary — would become self-loops after merge
      if (otherId === primaryId) continue;

      const otherNode = await this.store.getNode(otherId);
      if (!otherNode) continue;

      if (otherNode.type === FACT_TYPE) {
        // Collect secondary fact node IDs for cleanup after edge transfer.
        // These were re-stored on primary in Phase 1; deleting them here
        // prevents orphaned fact nodes after the secondary entity is removed.
        secondaryFactNodeIds.push(otherId);
        continue;
      }

      // Transfer the relationship edge to primary
      await this.store.upsertEdge({
        sourceNodeId: isOutbound ? primaryId : otherId,
        targetNodeId: isOutbound ? otherId : primaryId,
        type: edge.type,
        properties: edge.properties,
        confidence: edge.temporal.confidence,
        decayClass: edge.temporal.decayClass,
        source: edge.temporal.source,
      });
    }

    // Delete secondary's fact nodes (already re-created on primary in Phase 1).
    // Must happen before deleteNode so cascade doesn't beat us to it.
    for (const factNodeId of secondaryFactNodeIds) {
      await this.store.deleteNode(factNodeId);
    }

    // Delete the secondary entity node. ON DELETE CASCADE on kg_edges removes
    // any remaining edges (e.g. self-loops or edges not transferred above).
    await this.store.deleteNode(secondaryId);
  }

  /**
   * Idempotent edge creation between two entity nodes.
   *
   * Delegates to KnowledgeGraphStore.upsertEdge() which handles the atomic
   * ON CONFLICT DO UPDATE at the database level. This is race-condition-safe —
   * concurrent calls will not create duplicate edges.
   *
   * The store performs a bidirectional duplicate check (LEAST/GREATEST on node IDs),
   * raises confidence on re-assertion (never lowers it), and refreshes lastConfirmedAt.
   *
   * Returns the edge and whether it was newly created.
   */
  async upsertEdge(
    sourceId: string,
    targetId: string,
    edgeType: EdgeType,
    properties: Record<string, unknown>,
    source: string,
    confidence: number,
  ): Promise<{ edge: KgEdge; created: boolean }> {
    return this.store.upsertEdge({
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      type: edgeType,
      properties,
      confidence,
      source,
    });
  }

  /**
   * Reset rate limit counters for a given agent+task key.
   * Delegates to the validator so the runtime doesn't need a direct validator reference.
   *
   * Should be called by AgentRuntime after a task completes (success or error) to
   * prevent unbounded growth of the validator's writeCounts map. Without this,
   * each task's source key accumulates indefinitely in a long-running process.
   */
  resetRateLimit(agentTaskKey: string): void {
    this.validator.resetRateLimit(agentTaskKey);
  }

  /**
   * Search across all nodes using two complementary paths:
   *
   * Path 1 — exact alias/label match (GIN-indexed, no embedding cost):
   *   Calls findNodesByLabel(query) which checks both canonical label and aliases.
   *   Matched nodes receive score 1.0 and are returned first.
   *
   * Path 2 — vector semantic search (existing behaviour):
   *   Embeds the query and finds nodes by cosine similarity.
   *   Nodes already returned by Path 1 are deduplicated.
   *
   * The two paths run concurrently. Results are truncated to `limit` after merging.
   *
   * Note: the final result count may be less than `limit` when alias matches overlap
   * with the top vector results. This is a known trade-off of the concurrent design —
   * the vector path is capped at `limit` upfront and overlap nodes are deduped out.
   */
  async search(
    query: string,
    options?: { limit?: number; type?: NodeType; maxSensitivity?: Sensitivity },
  ): Promise<SearchResult[]> {
    const limit = options?.limit ?? 10;

    // Pre-compute sensitivity ceiling rank for in-process filter on alias results.
    // This mirrors the check inside KnowledgeGraphStore.semanticSearch.
    const maxSensitivityRank =
      options?.maxSensitivity !== undefined
        ? SENSITIVITY_LEVELS.indexOf(options.maxSensitivity)
        : undefined;

    // Guard: reject unrecognized maxSensitivity values early.
    // The vector path (semanticSearch) throws on unknown values; we must match
    // that behavior so both paths fail consistently instead of diverging.
    if (maxSensitivityRank === -1) {
      throw new Error(
        `Unknown maxSensitivity: "${options!.maxSensitivity}". Valid values: ${SENSITIVITY_LEVELS.join(', ')}`,
      );
    }

    // Run both paths concurrently — they are independent queries.
    const [labelMatches, vectorResults] = await Promise.all([
      this.store.findNodesByLabel(query),
      this.store.semanticSearch(query, options),
    ]);

    // Path 1: filter alias matches in-process (findNodesByLabel has no filter params).
    const aliasMatchIds = new Set<string>();
    const aliasResults: SearchResult[] = [];
    for (const node of labelMatches) {
      if (options?.type && node.type !== options.type) continue;
      if (maxSensitivityRank !== undefined) {
        const nodeRank = SENSITIVITY_LEVELS.indexOf(node.sensitivity);
        // Exclude nodes with unrecognized sensitivity or above the ceiling.
        if (nodeRank === -1 || nodeRank > maxSensitivityRank) continue;
      }
      aliasMatchIds.add(node.id);
      aliasResults.push({ node, score: 1.0, edges: [] });
    }

    // Merge: alias results first, then vector results (dedup by node id).
    const merged: SearchResult[] = [...aliasResults];
    for (const r of vectorResults) {
      if (!aliasMatchIds.has(r.node.id)) {
        merged.push(r);
      }
    }

    return merged.slice(0, limit);
  }

  /**
   * The entities each fact is attached to (#2502), batched in one query. Search results
   * carry no owner, so a fact that only matched the query's wording reads as belonging to
   * whoever the query named; memory-query labels each fact with these instead. Facts with
   * no live owner are absent from the map.
   */
  async getFactOwners(factIds: string[], options: FactOwnerOptions): Promise<Map<string, FactOwnership>> {
    return this.store.getFactOwners(factIds, options);
  }

  /** List KG nodes flagged for principal re-confirmation by the decay warning pass. */
  async listDecayWarnings(): Promise<DecayWarningRow[]> {
    return this.store.listDecayWarnings();
  }

  /** Confirm a warned node: reset its decay clock. Called when principal verifies the fact is still current. */
  async confirmDecayWarning(nodeId: string): Promise<DecayWarningActionResult> {
    return this.store.confirmDecayWarning(nodeId);
  }

  /** Dismiss a warned node: archive it immediately. Called when principal says it's no longer relevant. */
  async dismissDecayWarning(nodeId: string): Promise<DecayWarningActionResult> {
    return this.store.dismissDecayWarning(nodeId);
  }

  /**
   * "What do I know about X?" — the primary compound query for agents.
   *
   * Returns:
   * - entity: the node itself
   * - facts: all fact nodes linked to the entity
   * - relationships: all non-fact nodes linked to the entity, each paired with
   *   the connecting edge so the caller knows the relationship type and direction
   *
   * Throws if the entity node does not exist, since querying a non-existent entity
   * is almost certainly a caller bug.
   */
  async query(entityNodeId: string): Promise<QueryResult> {
    const entity = await this.store.getNode(entityNodeId);
    if (!entity) {
      throw new Error(`Entity not found: ${entityNodeId}`);
    }

    const edges = await this.store.getEdgesForNode(entityNodeId);
    const facts: KgNode[] = [];
    const relationships: Array<{ edge: KgEdge; node: KgNode }> = [];

    for (const edge of edges) {
      const otherId = edge.sourceNodeId === entityNodeId
        ? edge.targetNodeId
        : edge.sourceNodeId;

      const node = await this.store.getNode(otherId);
      if (!node) {
        // Dangling edge — referenced node no longer exists (referential integrity violation).
        // @TODO: emit a bus event for the audit logger once bus access is available here.
        this.logger.error(
          { edgeId: edge.id, nodeId: otherId, entityNodeId },
          'query: dangling edge detected — referenced node does not exist',
        );
        continue;
      }

      if (node.type === FACT_TYPE) {
        // Fact nodes belong in the facts bucket
        facts.push(node);
      } else {
        // Non-fact nodes (other entities) are direct relationships
        relationships.push({ edge, node });
      }
    }

    return { entity, facts, relationships };
  }
}
