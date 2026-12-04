import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { MemoryValidator } from '../../../src/memory/validation.js';
import { KnowledgeGraphStore } from '../../../src/memory/knowledge-graph.js';
import { EmbeddingService } from '../../../src/memory/embedding.js';

describe('MemoryValidator', () => {
  let store: KnowledgeGraphStore;
  let validator: MemoryValidator;

  beforeEach(() => {
    const embeddingService = EmbeddingService.createForTesting();
    store = KnowledgeGraphStore.createInMemory(embeddingService);
    validator = new MemoryValidator(store, embeddingService);
  });

  describe('deduplication', () => {
    it('detects duplicate fact by exact label match', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });
      // Create a fact and link it to the entity.
      // The dedup logic walks edges from the entity to find connected fact nodes —
      // without this edge, the validator can't discover the existing fact.
      const fact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: {},
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: fact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob lives in Kitchener',
        source: 'test',
      });
      expect(result.action).toBe('update');
    });

    it('allows new fact when no duplicate exists', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob likes coffee',
        source: 'test',
      });
      expect(result.action).toBe('create');
    });

    it('returns merged properties on dedup hit', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const fact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { verified: true },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: fact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob lives in Kitchener',
        properties: { updatedBy: 'agent:coordinator' },
        source: 'test',
      });

      expect(result.action).toBe('update');
      if (result.action === 'update') {
        // Merged properties should contain both old and new fields
        expect(result.mergedProperties).toMatchObject({
          verified: true,
          updatedBy: 'agent:coordinator',
        });
      }
    });
  });

  describe('identifier guard (#2023)', () => {
    async function seed(factLabel: string, incomingLabel: string) {
      const embeddingService = EmbeddingService.createForTesting();
      const localStore = KnowledgeGraphStore.createInMemory(embeddingService);
      const localValidator = new MemoryValidator(localStore, embeddingService);
      const entity = await localStore.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      // Force a similarity of 1.0 by storing the incoming label's vector on the fact.
      const fact = await localStore.createNode({
        type: 'fact',
        label: factLabel,
        properties: {},
        source: 'test',
        embedding: await embeddingService.embed(incomingLabel, 'similarity'),
      });
      await localStore.createEdge({
        sourceNodeId: entity.id, targetNodeId: fact.id, type: 'relates_to', properties: {}, source: 'test',
      });
      return localValidator.validate({ entityNodeId: entity.id, label: incomingLabel, source: 'test' });
    }

    it('does not merge facts whose identifiers conflict', async () => {
      const result = await seed('Order #418-5530217-6094412', 'Order #418-5530217-6094512');
      expect(result.action).toBe('create');
    });

    it('still merges facts with compatible identifiers', async () => {
      const result = await seed('Order #418-5530217-6094412', 'Order #418-5530217-6094412 shipped');
      expect(result.action).toBe('update');
    });
  });

  describe('rate limiting', () => {
    it('rejects writes beyond the per-agent rate limit', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Test',
        properties: {},
        source: 'test',
      });

      const agentTaskKey = 'agent:test/task:task-1';
      // Record 50 writes to hit the limit exactly
      for (let i = 0; i < 50; i++) {
        validator.recordWrite(agentTaskKey);
      }

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'One more fact',
        source: agentTaskKey,
      });
      expect(result.action).toBe('rate_limited');
      expect((result as { action: 'rate_limited'; reason: string }).reason).toContain('rate limit');
    });

    it('allows writes before the limit is reached', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Test',
        properties: {},
        source: 'test',
      });

      const agentTaskKey = 'agent:test/task:task-2';
      // Record 49 writes — one short of the limit
      for (let i = 0; i < 49; i++) {
        validator.recordWrite(agentTaskKey);
      }

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Still allowed',
        source: agentTaskKey,
      });
      expect(result.action).toBe('create');
    });

    it('resets rate limit counter after resetRateLimit()', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Test',
        properties: {},
        source: 'test',
      });

      const agentTaskKey = 'agent:test/task:task-3';
      for (let i = 0; i < 50; i++) {
        validator.recordWrite(agentTaskKey);
      }

      // Sanity check: should be blocked
      const blocked = await validator.validate({
        entityNodeId: entity.id,
        label: 'Blocked',
        source: agentTaskKey,
      });
      expect(blocked.action).toBe('rate_limited');

      // Reset and try again
      validator.resetRateLimit(agentTaskKey);
      const allowed = await validator.validate({
        entityNodeId: entity.id,
        label: 'Allowed after reset',
        source: agentTaskKey,
      });
      expect(allowed.action).toBe('create');
    });
  });

  describe('contradiction detection', () => {
    it('flags contradiction when existing fact has equal confidence', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { attribute: 'location' },
        confidence: 0.8,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Toronto',
        properties: { attribute: 'location' },
        confidence: 0.8,
        source: 'test',
      });

      expect(result.action).toBe('conflict');
    });

    it('includes existing and new fact labels in the reason (auto_rejected when existing has higher confidence)', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { attribute: 'location' },
        confidence: 0.9,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      // Existing confidence (0.9) > incoming confidence (0.7) → auto_rejected (spec line 121)
      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Vancouver',
        properties: { attribute: 'location' },
        confidence: 0.7,
        source: 'test',
      });

      expect(result.action).toBe('auto_rejected');
      if (result.action === 'auto_rejected') {
        expect(result.reason).toContain('Kitchener');
        expect(result.reason).toContain('Vancouver');
      }
    });

    it('proceeds normally when no contradiction exists for the attribute', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      // Existing fact has a DIFFERENT attribute, so no contradiction
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob is 40 years old',
        properties: { attribute: 'age' },
        confidence: 0.9,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Kitchener',
        properties: { attribute: 'location' },
        confidence: 0.8,
        source: 'test',
      });

      // Different attribute — no conflict, should produce a create
      expect(result.action).toBe('create');
    });

    it('falls through to normal validation when no attribute metadata present', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      // No attribute property — contradiction detection is skipped
      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob is a software engineer',
        confidence: 0.8,
        source: 'test',
      });

      expect(result.action).toBe('create');
    });

    it('auto-rejects when existing fact has higher confidence', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { attribute: 'location' },
        confidence: 0.9,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Toronto',
        properties: { attribute: 'location' },
        confidence: 0.7, // lower than existing 0.9
        source: 'agent:coordinator/task:t1/channel:email',
      });

      expect(result.action).toBe('auto_rejected');
      if (result.action === 'auto_rejected') {
        expect(result.reason).toContain('Kitchener');
        expect(result.reason).toContain('Toronto');
        expect(result.reason).toContain('0.9');
        expect(result.reason).toContain('0.7');
      }
    });

    it('preserves the existingNodeId in auto_rejected result', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob works at Acme',
        properties: { attribute: 'employer' },
        confidence: 0.95,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob works at Globex',
        properties: { attribute: 'employer' },
        confidence: 0.5,
        source: 'test',
      });

      expect(result.action).toBe('auto_rejected');
      if (result.action === 'auto_rejected') {
        expect(result.existingNodeId).toBe(existingFact.id);
      }
    });

    it('auto-resolves when existing fact has lower confidence', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { attribute: 'location' },
        confidence: 0.6,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Toronto',
        properties: { attribute: 'location' },
        confidence: 0.9, // higher than existing 0.6
        source: 'agent:coordinator/task:t1/channel:email',
      });

      expect(result.action).toBe('auto_resolved');
      if (result.action === 'auto_resolved') {
        expect(result.existingNodeId).toBe(existingFact.id);
        expect(result.newLabel).toBe('Bob lives in Toronto');
        expect(result.newConfidence).toBe(0.9);

        const pv = result.newProperties.previous_values as Array<{
          label: string; confidence: number; replacedAt: string; replacedBy: string;
        }>;
        expect(Array.isArray(pv)).toBe(true);
        expect(pv).toHaveLength(1);
        expect(pv[0]!.label).toBe('Bob lives in Kitchener');
        expect(pv[0]!.confidence).toBe(0.6);
        expect(pv[0]!.replacedBy).toBe('agent:coordinator/task:t1/channel:email');
        expect(typeof pv[0]!.replacedAt).toBe('string');
      }
    });

    it('does not supersede an exact-key fact when an ordinary write has higher confidence', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Sam', properties: {}, source: 'test',
      });
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'relationship_to_principal: a close friend',
        properties: {
          attribute: 'relationship_to_principal',
          key: 'relationship_to_principal',
          value: 'a close friend',
          exact_key: true,
          stated_by_principal: true,
        },
        confidence: 0.95,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'relationship_to_principal: a vendor',
        properties: { attribute: 'relationship_to_principal', value: 'a vendor' },
        confidence: 1,
        source: 'agent:coordinator/task:t1/channel:email',
      });

      expect(result.action).toBe('create');
      const stored = await store.getNode(existingFact.id);
      expect(stored?.properties).toMatchObject({ value: 'a close friend', stated_by_principal: true });
    });

    it('appends to previous_values when a fact is superseded a second time', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      // Existing fact already has one previous_values entry from a prior supersession
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Toronto',
        properties: {
          attribute: 'location',
          previous_values: [
            {
              label: 'Bob lives in Kitchener',
              confidence: 0.5,
              replacedAt: '2026-01-01T00:00:00.000Z',
              replacedBy: 'agent:coordinator/task:t0/channel:email',
            },
          ],
        },
        confidence: 0.7,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob lives in Vancouver',
        properties: { attribute: 'location' },
        confidence: 0.95,
        source: 'agent:coordinator/task:t2/channel:signal',
      });

      expect(result.action).toBe('auto_resolved');
      if (result.action === 'auto_resolved') {
        const pv = result.newProperties.previous_values as Array<{ label: string }>;
        expect(pv).toHaveLength(2);
        expect(pv[0]!.label).toBe('Bob lives in Kitchener');
        expect(pv[1]!.label).toBe('Bob lives in Toronto');
      }
    });
  });

  describe('multi-valued facts (StoreFactOptions.multiValued)', () => {
    it('allows two facts with different values on the same entity (no contradiction)', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Seth', properties: {}, source: 'test',
      });
      const firstExclusion = await store.createNode({
        type: 'fact',
        label: 'dedup_exclusion: c2',
        properties: { attribute: 'dedup_exclusion', value: 'c2', multi_valued: true },
        confidence: 1.0,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: firstExclusion.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'dedup_exclusion: c3',
        properties: { attribute: 'dedup_exclusion', value: 'c3', multi_valued: true },
        confidence: 1.0,
        source: 'test',
        multiValued: true,
      });

      expect(result.action).toBe('create');
    });

    it('still deduplicates when re-writing the same multi-valued value', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Seth', properties: {}, source: 'test',
      });
      const existingExclusion = await store.createNode({
        type: 'fact',
        label: 'dedup_exclusion: c2',
        properties: { attribute: 'dedup_exclusion', value: 'c2', multi_valued: true },
        confidence: 1.0,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingExclusion.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'dedup_exclusion: c2',
        properties: { attribute: 'dedup_exclusion', value: 'c2', multi_valued: true },
        confidence: 1.0,
        source: 'test',
        multiValued: true,
      });

      // Same label → falls through to validate() dedup → update (idempotent)
      expect(result.action).toBe('update');
    });

    it('still flags contradiction for single-valued attributes (e.g. role)', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Bob', properties: {}, source: 'test',
      });
      const existingFact = await store.createNode({
        type: 'fact',
        label: 'Bob is a CFO',
        properties: { attribute: 'role', value: 'CFO' },
        confidence: 1.0,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingFact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validateContradiction({
        entityNodeId: entity.id,
        label: 'Bob is a CEO',
        properties: { attribute: 'role', value: 'CEO' },
        confidence: 1.0,
        source: 'test',
      });

      expect(result.action).toBe('conflict');
    });

    it('exempts multi-valued facts from dedup-merge when values differ', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Seth', properties: {}, source: 'test',
      });
      const firstExclusion = await store.createNode({
        type: 'fact',
        label: 'dedup_exclusion: c2',
        properties: { attribute: 'dedup_exclusion', value: 'c2', multi_valued: true },
        confidence: 1.0,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: firstExclusion.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      // Even if labels are embedding-similar, different values must not merge
      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'dedup_exclusion: c3',
        properties: { attribute: 'dedup_exclusion', value: 'c3', multi_valued: true },
        source: 'test',
        multiValued: true,
      });

      expect(result.action).toBe('create');
    });

    it('does not merge an unrelated fact into an existing multi-valued fact (guard asymmetry)', async () => {
      const entity = await store.createNode({
        type: 'person', label: 'Seth', properties: {}, source: 'test',
      });
      // Existing multi-valued exclusion — incoming write is NOT multiValued but has a
      // near-identical label. Without checking the existing side, validate() would merge.
      const existingExclusion = await store.createNode({
        type: 'fact',
        label: 'dedup_exclusion: c2',
        properties: { attribute: 'dedup_exclusion', value: 'c2', multi_valued: true },
        confidence: 1.0,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existingExclusion.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        // Same label text as the exclusion → fake embedder yields cosine 1.0
        label: 'dedup_exclusion: c2',
        properties: { note: 'unrelated' },
        source: 'test',
        // deliberately NOT multiValued
      });

      // Existing is multi-valued with value c2; incoming has no value → values differ → create
      expect(result.action).toBe('create');
    });
  });

  describe('exact-key facts (StoreFactOptions.exactKey)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('creates when no fact shares properties.key', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const existing = await store.createNode({
        type: 'fact',
        label: 'foo_1',
        properties: { key: 'foo_1', value: 'a', namespace: 'ns' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existing.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'foo_2',
        properties: { key: 'foo_2', value: 'b', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });

      expect(result.action).toBe('create');
    });

    it('rejects an inferred write over a principal-stated fact, and lets a statement replace it', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'contact:sam', properties: {}, source: 'test',
      });
      const stated = await store.createNode({
        type: 'fact',
        label: 'how_principal_writes: Hi Sam',
        properties: { key: 'how_principal_writes', value: 'Hi Sam', stated_by_principal: true },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id, targetNodeId: stated.id, type: 'relates_to', properties: {}, source: 'test',
      });
      const write = (value: string, statedByPrincipal: boolean) => validator.validate({
        entityNodeId: entity.id,
        label: `how_principal_writes: ${value}`,
        properties: { key: 'how_principal_writes', value, stated_by_principal: statedByPrincipal },
        source: 'test',
        exactKey: true,
      });

      expect((await write('Dear Sam', false)).action).toBe('auto_rejected');
      expect((await write('Hello Sam', true)).action).toBe('update');
    });

    it('updates the matching key and returns newLabel even when cosine would merge', async () => {
      // Force high cosine so this is not a vacuous pass against the fake embedder.
      vi.spyOn(EmbeddingService, 'cosineSimilarity').mockReturnValue(0.99);

      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      // Prose fact without properties.key — semantic merge still applies.
      const prose = await store.createNode({
        type: 'fact',
        label: 'Bob lives in Kitchener',
        properties: { note: 'prose' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: prose.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });
      const semanticProse = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob lives in Kitchener',
        properties: { note: 'updated' },
        source: 'test',
      });
      expect(semanticProse.action).toBe('update');

      // Config-style fact with a string key — semantic write of a *different* key
      // must create (isExactKeyProtected), not merge.
      const existing = await store.createNode({
        type: 'fact',
        label: 'processed_event_ids_1',
        properties: { key: 'processed_event_ids_1', value: '["a"]', namespace: 'ns', exact_key: true },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existing.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const semanticIntoConfig = await validator.validate({
        entityNodeId: entity.id,
        label: 'processed_event_ids_2',
        properties: { key: 'processed_event_ids_2', value: '["b"]', namespace: 'ns' },
        source: 'test',
      });
      expect(semanticIntoConfig.action).toBe('create');

      // With exactKey, different key → create despite high cosine.
      const exact = await validator.validate({
        entityNodeId: entity.id,
        label: 'processed_event_ids_2',
        properties: { key: 'processed_event_ids_2', value: '["b"]', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });
      expect(exact.action).toBe('create');

      // Same key → update with newLabel so label stays aligned.
      const sameKey = await validator.validate({
        entityNodeId: entity.id,
        label: 'processed_event_ids_1',
        properties: { key: 'processed_event_ids_1', value: '["a","c"]', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });
      expect(sameKey.action).toBe('update');
      if (sameKey.action === 'update') {
        expect(sameKey.existingNodeId).toBe(existing.id);
        expect(sameKey.newLabel).toBe('processed_event_ids_1');
        expect(sameKey.mergedProperties.value).toBe('["a","c"]');
        expect(sameKey.mergedProperties.exact_key).toBe(true);
      }
    });

    it('keeps one-character key differences as separate facts under forced high cosine', async () => {
      vi.spyOn(EmbeddingService, 'cosineSimilarity').mockReturnValue(0.99);

      const entity = await store.createNode({
        type: 'concept', label: 'config:debrief', properties: {}, source: 'test',
      });
      const existing = await store.createNode({
        type: 'fact',
        label: 'prompted:j0a3bljsikn3jdv',
        properties: { key: 'prompted:j0a3bljsikn3jdv', value: '1', namespace: 'debrief' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: existing.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'prompted:j0a3bljsik3njdv',
        properties: { key: 'prompted:j0a3bljsik3njdv', value: '1', namespace: 'debrief' },
        source: 'test',
        exactKey: true,
      });

      expect(result.action).toBe('create');
    });

    it('still rate-limits exactKey writes from agent sources', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const agentTaskKey = 'agent:test/task:exact-key-rate';
      for (let i = 0; i < 50; i++) {
        validator.recordWrite(agentTaskKey);
      }

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'k',
        properties: { key: 'k', value: 'v', namespace: 'ns' },
        source: agentTaskKey,
        exactKey: true,
      });
      expect(result.action).toBe('rate_limited');
    });

    it('exempts system:config-store from the rate limit', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      for (let i = 0; i < 50; i++) {
        validator.recordWrite('system:config-store');
      }

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'watermark',
        properties: { key: 'watermark', value: 't51', namespace: 'email' },
        source: 'system:config-store',
        exactKey: true,
      });
      expect(result.action).toBe('create');
    });

    it('still rate-limits system:checkpoint sources (not ConfigStore)', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'person', properties: {}, source: 'test',
      });
      const checkpointSource = 'system:checkpoint/conversation:c1/agent:coordinator/channel:email';
      for (let i = 0; i < 50; i++) {
        validator.recordWrite(checkpointSource);
      }

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'one more fact',
        source: checkpointSource,
      });
      expect(result.action).toBe('rate_limited');
    });

    it('a checkpoint source\'s mailbox provenance does not open a fresh write budget (#2475)', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'person', properties: {}, source: 'test',
      });
      const base = 'system:checkpoint/conversation:c2/agent:ceo-inbox/channel:email';
      for (let i = 0; i < 25; i++) validator.recordWrite(`${base}/mailboxes:work`);
      for (let i = 0; i < 25; i++) validator.recordWrite(`${base}/mailboxes:personal,work`);
      // 50 writes across two mailbox sets: the conversation's one cap is spent.
      for (const source of [`${base}/mailboxes:personal`, base]) {
        const result = await validator.validate({ entityNodeId: entity.id, label: 'one more fact', source });
        expect(result.action, source).toBe('rate_limited');
      }
    });

    it('adopts a legacy label-only fact on exactKey write (no twin)', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const legacy = await store.createNode({
        type: 'fact',
        label: 'writing_guide_url',
        properties: { value: 'old' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: legacy.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'writing_guide_url',
        properties: { key: 'writing_guide_url', value: 'new', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });
      expect(result.action).toBe('update');
      if (result.action === 'update') {
        expect(result.existingNodeId).toBe(legacy.id);
        expect(result.mergedProperties.key).toBe('writing_guide_url');
        expect(result.mergedProperties.exact_key).toBe(true);
        expect(result.mergedProperties.value).toBe('new');
      }
    });

    it('does not adopt a label-only fact with a conflicting namespace (corrupted meta-index)', async () => {
      // Old semantic merge left {label: travel_detection, namespace: travel_detection_v2}.
      // Adopting it on a travel_detection write would overwrite namespace and drop
      // travel_detection_v2 from list_namespaces.
      const index = await store.createNode({
        type: 'concept', label: 'config-store-index', properties: {}, source: 'test',
      });
      const corrupted = await store.createNode({
        type: 'fact',
        label: 'travel_detection',
        properties: { namespace: 'travel_detection_v2' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: index.id,
        targetNodeId: corrupted.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: index.id,
        label: 'travel_detection',
        properties: {
          key: 'travel_detection',
          namespace: 'travel_detection',
        },
        source: 'test',
        exactKey: true,
      });
      expect(result.action).toBe('create');
      if (result.action === 'create') {
        expect(result.validated.properties.namespace).toBe('travel_detection');
      }

      // Corrupted fact must be untouched.
      const still = await store.getNode(corrupted.id);
      expect(still!.properties.namespace).toBe('travel_detection_v2');
      expect(still!.properties.key).toBeUndefined();
    });

    it('adopts a legacy label-only fact when namespace already matches', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const legacy = await store.createNode({
        type: 'fact',
        label: 'writing_guide_url',
        properties: { value: 'old', namespace: 'ns' },
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: legacy.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'writing_guide_url',
        properties: { key: 'writing_guide_url', value: 'new', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });
      expect(result.action).toBe('update');
      if (result.action === 'update') {
        expect(result.existingNodeId).toBe(legacy.id);
      }
    });

    it('throws when exactKey is set without a string properties.key', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });

      await expect(
        validator.validate({
          entityNodeId: entity.id,
          label: 'orphan',
          properties: { value: 'x' },
          source: 'test',
          exactKey: true,
        }),
      ).rejects.toThrow(/exactKey requires a string properties\.key/);
    });

    it('looks up only facts that can match the key, not the whole anchor', async () => {
      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const byKey = vi.spyOn(store, 'getConnectedFactsByKey');
      const all = vi.spyOn(store, 'getConnectedFacts');

      await validator.validate({
        entityNodeId: entity.id,
        label: 'seen:abc',
        properties: { key: 'seen:abc', value: '1' },
        source: 'test',
        exactKey: true,
      });

      expect(byKey).toHaveBeenCalledWith(entity.id, 'seen:abc');
      // The in-memory backend reuses getConnectedFacts internally; the validator
      // itself must not call the unfiltered store method.
      expect(all).not.toHaveBeenCalled();
    });

    it('persists exact_key on create and blocks semantic merge into it', async () => {
      vi.spyOn(EmbeddingService, 'cosineSimilarity').mockReturnValue(0.99);

      const entity = await store.createNode({
        type: 'concept', label: 'config:ns', properties: {}, source: 'test',
      });
      const created = await validator.validate({
        entityNodeId: entity.id,
        label: 'foo_1',
        properties: { key: 'foo_1', value: 'a', namespace: 'ns' },
        source: 'test',
        exactKey: true,
      });
      expect(created.action).toBe('create');
      if (created.action !== 'create') return;
      expect(created.validated.properties.exact_key).toBe(true);

      const fact = await store.createNode({
        type: 'fact',
        label: 'foo_1',
        properties: created.validated.properties,
        source: 'test',
      });
      await store.createEdge({
        sourceNodeId: entity.id,
        targetNodeId: fact.id,
        type: 'relates_to',
        properties: {},
        source: 'test',
      });

      // Semantic write without exactKey must not merge into the protected fact.
      const semantic = await validator.validate({
        entityNodeId: entity.id,
        label: 'foo_2',
        properties: { key: 'foo_2', value: 'b', namespace: 'ns' },
        source: 'test',
      });
      expect(semantic.action).toBe('create');
    });
  });

  describe('source attribution', () => {
    it('records full provenance chain on validation result', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'New fact about Bob',
        source: 'agent:coordinator/task:abc123/channel:cli',
      });

      expect(result.action).toBe('create');
      if (result.action === 'create') {
        expect(result.validated.provenance.source).toBe('agent:coordinator/task:abc123/channel:cli');
      }
    });

    it('preserves confidence and decayClass from options', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob is an executive',
        confidence: 0.95,
        decayClass: 'permanent',
        source: 'agent:coordinator/task:xyz/channel:email',
      });

      expect(result.action).toBe('create');
      if (result.action === 'create') {
        expect(result.validated.provenance.confidence).toBe(0.95);
        expect(result.validated.provenance.decayClass).toBe('permanent');
      }
    });

    it('defaults confidence to 0.7 and decayClass to slow_decay when omitted', async () => {
      const entity = await store.createNode({
        type: 'person',
        label: 'Bob',
        properties: {},
        source: 'test',
      });

      const result = await validator.validate({
        entityNodeId: entity.id,
        label: 'Bob has an office',
        source: 'test',
      });

      expect(result.action).toBe('create');
      if (result.action === 'create') {
        expect(result.validated.provenance.confidence).toBe(0.7);
        expect(result.validated.provenance.decayClass).toBe('slow_decay');
      }
    });
  });
});
