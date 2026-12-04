import { describe, it, expect, vi } from 'vitest';
import {
  VoiceLearnHandler,
  CONFIG_NAMESPACE,
  DIFFS_CHECKPOINT_KEY,
} from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import { WRITING_STYLE_PATH } from '../../../../src/writing-style/document.js';
import type { EntityMemory } from '../../../../src/memory/entity-memory.js';
import { PENDING_DIFFS_PATH } from '../../../ceo-inbox/tools/ceo-inbox-sent-observe/handler.js';
import { VOICE_PROPOSAL_KEY } from '../../../_shared/learning-state.js';

/** A model reply proposing one new rule per line given. */
function editsReply(...rules: string[]): string {
  return JSON.stringify({ edits: rules.map((r) => ({ current: null, proposed: r, evidence: 'Cases 1-3' })) });
}

const DIFFS = `
# Pending voice diffs

## Diff — draft d1 ↔ sent m1
- sent_at: 2026-07-01T12:00:00.000Z
- subject: Hello
- recipients: sam@example.com
### Draft
Hi Alice, Best regards
### Sent
Hi Alice, Thanks
---
## Diff — draft d2 ↔ sent m2
- sent_at: 2026-07-02T12:00:00.000Z
- subject: Hello
### Draft
Hello Bob, Best regards
### Sent
Hello Bob, Thanks
---
## Diff — draft d3 ↔ sent m3
- sent_at: 2026-07-03T12:00:00.000Z
- subject: Hello
### Draft
Hi Carol, Best regards
### Sent
Hi Carol, Thanks
---
`;

// Map-backed fake EntityMemory matching the (findEntities, getFacts, storeFact, createEntity)
// surface ConfigStore actually calls — same idiom used in ceo-inbox-sent-observe's and
// resolve-learning-digest's test suites, reused here so ConfigStore.get/set behave like real
// persistent storage across two separate handler.execute() calls (needed to prove the
// checkpoint survives from one weekly run to the next).
function makeEntityMemory(): EntityMemory & { __values: Map<string, string> } {
  const values = new Map<string, string>();
  const anchor = {
    id: 'anchor-1',
    label: `config:${CONFIG_NAMESPACE}`,
    type: 'concept' as const,
    properties: { category: 'config', namespace: CONFIG_NAMESPACE },
    aliases: [],
    temporal: {
      createdAt: new Date(),
      lastConfirmedAt: new Date(),
      confidence: 0.9,
      decayClass: 'permanent' as const,
      source: 'system:config-store',
    },
    sensitivity: 'internal' as const,
  };

  return {
    __values: values,
    findEntities: vi.fn(async (label: string) => (label === anchor.label ? [anchor] : [])),
    getFacts: vi.fn(async () =>
      [...values.entries()].map(([key, value]) => ({
        id: `fact-${key}`,
        label: key,
        properties: { key, value, namespace: CONFIG_NAMESPACE },
        type: 'fact' as const,
        aliases: [],
        temporal: {
          createdAt: new Date(),
          lastConfirmedAt: new Date(),
          confidence: 0.9,
          decayClass: 'permanent' as const,
          source: 'system:config-store',
        },
        sensitivity: 'internal' as const,
      })),
    ),
    storeFact: vi.fn(async (params: { label: string; properties?: Record<string, unknown> }) => {
      values.set(params.label, String(params.properties?.value ?? ''));
      return { stored: true, action: 'created' as const };
    }),
    createEntity: vi.fn(async () => ({ entity: anchor, created: true })),
  } as unknown as EntityMemory & { __values: Map<string, string> };
}

function makeCtx(opts: {
  /** Body of the writing style document; omitted = no document exists yet. */
  styleDoc?: string;
  diffs?: string;
  entityMemory?: EntityMemory;
}): ToolContext & {
  __docs: Map<string, { body: string; version: number; type: string; path: string; frontmatter: Record<string, unknown> }>;
  __sendNotification: ReturnType<typeof vi.fn>;
} {
  // Event-driven CEO notification (#1466): a mocked gateway + principal-resolving contactService,
  // so a produced proposal fires notifyLearningProposal. Exposed as __sendNotification for asserts.
  const sendNotification = vi.fn().mockResolvedValue(true);
  const docs = new Map<string, { body: string; version: number; type: string; path: string; frontmatter: Record<string, unknown> }>();
  if (opts.styleDoc !== undefined) {
    docs.set(WRITING_STYLE_PATH, {
      path: WRITING_STYLE_PATH,
      type: 'agent-settings',
      frontmatter: { title: 'Writing style' },
      body: opts.styleDoc,
      version: 3,
    });
  }
  if (opts.diffs !== '') {
    docs.set(PENDING_DIFFS_PATH, {
      path: PENDING_DIFFS_PATH,
      type: 'voice-pending-diffs',
      frontmatter: {},
      body: opts.diffs ?? DIFFS,
      version: 1,
    });
  }

  return {
    input: {},
    agentId: 'ceo-inbox',
    toolName: 'voice-learn',
    toolVersion: '0.2.0',
    entityMemory: opts.entityMemory,
    infraLlm: {
      extract: vi.fn(),
      classify: vi.fn(),
    },
    workingDocs: {
      read: vi.fn(async (path: string) => docs.get(path) ?? null),
      create: vi.fn(async (p: { path: string; type: string; body?: string; frontmatter?: Record<string, unknown> }) => {
        const row = {
          path: p.path,
          type: p.type,
          body: p.body ?? '',
          frontmatter: p.frontmatter ?? {},
          version: 1,
        };
        docs.set(p.path, row);
        return row;
      }),
      append: vi.fn(async (path: string, params: { content: string; expectedVersion: number }) => {
        const cur = docs.get(path)!;
        const next = { ...cur, body: cur.body + params.content, version: cur.version + 1 };
        docs.set(path, next);
        return { ok: true, document: next };
      }),
      update: vi.fn(async (path: string, params: { body?: string; frontmatter?: Record<string, unknown>; expectedVersion: number }) => {
        const cur = docs.get(path)!;
        const next = {
          ...cur,
          ...(params.body !== undefined ? { body: params.body } : {}),
          ...(params.frontmatter !== undefined ? { frontmatter: params.frontmatter } : {}),
          version: cur.version + 1,
        };
        docs.set(path, next);
        return { ok: true, document: next };
      }),
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    outboundGateway: { sendNotification } as unknown as ToolContext['outboundGateway'],
    contactService: {
      findContactBySystemRole: vi.fn().mockResolvedValue({ id: 'principal-1' }),
      getContactWithIdentities: vi.fn().mockResolvedValue({
        identities: [
          { channel: 'email', verified: true, status: 'active', channelIdentifier: 'ceo@example.com' },
        ],
      }),
    } as unknown as ToolContext['contactService'],
    __docs: docs,
    __sendNotification: sendNotification,
  } as unknown as ToolContext & {
    __docs: typeof docs;
    __sendNotification: ReturnType<typeof vi.fn>;
  };
}

describe('VoiceLearnHandler', () => {
  const handler = new VoiceLearnHandler();

  it('proposes guide edits from the diff corpus via the LLM', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ entityMemory: mem });
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      text: editsReply('- Writes short.', '- Dry humour.'),
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    const stored = JSON.parse(mem.__values.get(VOICE_PROPOSAL_KEY)!) as {
      status: string;
      edits: Array<{ current: string | null; proposed: string | null; evidence: string }>;
    };
    expect(stored.status).toBe('pending');
    expect(stored.edits).toEqual([
      { current: null, proposed: '- Writes short.', evidence: 'Cases 1-3' },
      { current: null, proposed: '- Dry humour.', evidence: 'Cases 1-3' },
    ]);
    // document NOT written directly (human-in-the-loop)
    expect(ctx.workingDocs!.update).not.toHaveBeenCalled();
  });

  it('supersedes an existing pending proposal instead of blocking the run', async () => {
    // Pre-seed a stale pending proposal directly in config, as if a prior run wrote it. No
    // checkpoint is seeded, so the checkpoint filter doesn't gate this run's diffs either.
    const mem = makeEntityMemory();
    mem.__values.set(
      VOICE_PROPOSAL_KEY,
      JSON.stringify({
        status: 'pending',
        generatedAt: '2026-07-01T00:00:00.000Z',
        edits: [{ current: null, proposed: '- OLD stale guidance.', evidence: 'old' }],
      }),
    );
    const ctx = makeCtx({ entityMemory: mem });
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      text: editsReply('- Fresh guidance.'),
    });

    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect((result as { data: Record<string, unknown> }).data).toMatchObject({ proposed: true });

    // The whole-object config write supersedes the stale proposal — no accumulation, and the
    // stale edits are entirely gone (not just appended past).
    const stored = mem.__values.get(VOICE_PROPOSAL_KEY)!;
    expect(stored).toContain('Fresh guidance.');
    expect(stored).not.toContain('OLD stale guidance.');
  });

  it('no pairs → no LLM call, no proposal', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ diffs: '# empty\n', entityMemory: mem });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.infraLlm!.extract).not.toHaveBeenCalled();
    expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
  });

  // Event-driven surfacing (#1466): a produced proposal notifies the CEO; a run that produces
  // nothing stays silent (no notification).
  it('notifies the CEO with the edits (not a whole guide) when a proposal is produced', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ entityMemory: mem });
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      text: editsReply('- Writes short.', '- Dry humour.'),
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__sendNotification).toHaveBeenCalledTimes(1);
    const payload = ctx.__sendNotification.mock.calls[0]![0];
    expect(payload.notificationType).toBe('learning_proposal');
    // Principal-routed (#2710): the gateway resolves the address; the handler names none.
    expect(payload).not.toHaveProperty('ceoEmail');
    // Each edit is listed so the CEO can approve/dismiss straight from the email.
    expect(payload.body).toContain('1. New rule: - Writes short.');
    expect(payload.body).toContain('2. New rule: - Dry humour.');
    expect(payload.body).toContain('Why: Cases 1-3');
    expect(payload.body).toContain('Reply `approve voice` or `dismiss voice`.');
  });

  it('does NOT notify when the run produces no proposal (empty diffs)', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ diffs: '# empty\n', entityMemory: mem });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  it('does NOT notify when the LLM fails to produce a proposal', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ entityMemory: mem });
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, error: 'timeout' });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(ctx.__sendNotification).not.toHaveBeenCalled();
  });

  it('does NOT fail the run when the notification send fails (best-effort)', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ entityMemory: mem });
    ctx.__sendNotification.mockResolvedValue(false);
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      text: editsReply('- Writes short.'),
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    // The proposal was still persisted despite the notification not landing.
    expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toContain('Writes short.');
  });

  it('LLM failure → no proposal, success result', async () => {
    const mem = makeEntityMemory();
    const ctx = makeCtx({ entityMemory: mem });
    (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      error: 'timeout',
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(true);
    expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
  });

  // #2801: the model proposes specific edits, and may propose none.
  describe('edit proposals (#2801)', () => {
    function mockReply(ctx: ToolContext, text: string): void {
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, text });
    }
    function storedEdits(mem: { __values: Map<string, string> }): unknown {
      return (JSON.parse(mem.__values.get(VOICE_PROPOSAL_KEY)!) as { edits: unknown }).edits;
    }

    it('no edits → nothing queued, no notification, checkpoint advanced', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      mockReply(ctx, '{"edits": []}');
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: false,
        reason: 'no-edits',
      });
      expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe('2026-07-03T12:00:00.000Z');
    });

    it('edits the guide already reflects count as no edits', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      mockReply(ctx, JSON.stringify({
        edits: [{ current: null, proposed: '- Signs off "Thanks".', evidence: 'Cases 1-3' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ reason: 'no-edits' });
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
    });

    it('queues a replacement of current guide text with its evidence', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({
        entityMemory: mem,
        styleDoc: '- Writes short.\n- Signs off "Best regards".',
      });
      const edit = { current: '- Signs off "Best regards".', proposed: '- Signs off "Thanks".', evidence: 'Cases 1-3' };
      mockReply(ctx, '```json\n' + JSON.stringify({ edits: [edit] }) + '\n```');
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ proposed: true, edits: 1 });
      expect(storedEdits(mem)).toEqual([edit]);
      const body = ctx.__sendNotification.mock.calls[0]![0].body as string;
      expect(body).toContain('1. Before: - Signs off "Best regards".');
      expect(body).toContain('After: - Signs off "Thanks".');
      // The notification lists edits, not the whole guide.
      expect(body).not.toContain('Writes short.');
      expect(ctx.workingDocs!.update).not.toHaveBeenCalled();
    });

    it('drops an edit whose current text is not in the guide and keeps the rest', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Writes short.' });
      const good = { current: null, proposed: '- Dry humour.', evidence: 'Case 2' };
      mockReply(ctx, JSON.stringify({
        edits: [{ current: '- Never said this.', proposed: '- x', evidence: 'Case 1' }, good],
      }));
      await handler.execute(ctx);
      expect(storedEdits(mem)).toEqual([good]);
      expect(ctx.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ unmatched: ['not-found'], kept: 1 }),
        expect.stringContaining('dropped edits'),
      );
    });

    it('every edit unmatched → no proposal and the checkpoint holds for a retry', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Writes short.' });
      mockReply(ctx, JSON.stringify({
        edits: [{ current: '- Never said this.', proposed: '- x', evidence: 'Case 1' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ reason: 'edits-unmatched' });
      expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
    });

    it('a removal of a line the guide does not hold is the model\'s error: checkpoint holds', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Writes short.' });
      mockReply(ctx, JSON.stringify({ edits: [{ current: '- Never said this.', proposed: null, evidence: 'Case 1' }] }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ reason: 'edits-unmatched' });
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
    });

    it('edits may target any line of the document', async () => {
      const mem = makeEntityMemory();
      const body = '## Fields\n\n- Tone: direct, warm\n- Formality: 50 (0 casual, 100 legalese)\n\n## Guide\n\n- Writes short.';
      const ctx = makeCtx({ entityMemory: mem, styleDoc: body });
      const edit = { current: '- Tone: direct, warm', proposed: '- Tone: direct, dry', evidence: 'Cases 1-3' };
      mockReply(ctx, JSON.stringify({ edits: [edit] }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ proposed: true, edits: 1 });
      expect(storedEdits(mem)).toEqual([edit]);
      // The model was shown the whole document, not just a guide section.
      const prompt = (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(prompt).toContain('- Tone: direct, warm');
    });

    it('no document proposes additions only', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem });
      const add = { current: null, proposed: '- Dry humour.', evidence: 'Case 2' };
      mockReply(ctx, JSON.stringify({
        edits: [{ current: '- Tone: direct, warm', proposed: '- x', evidence: 'Case 1' }, add],
      }));
      await handler.execute(ctx);
      expect(storedEdits(mem)).toEqual([add]);
    });

    it('a reply that is not an edit list → no proposal and the checkpoint holds', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem });
      mockReply(ctx, '- Writes short.\n- Dry humour.');
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ reason: 'malformed-edits' });
      expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
    });
  });

  // CodeRabbit finding #11: without a consumption checkpoint, the never-consumed
  // pending-diffs.md doc gets re-fed to the LLM in full on every weekly run — even after a
  // proposal from the SAME evidence was already approved/dismissed — producing a near-duplicate
  // guide proposal indefinitely. These tests prove the checkpoint (persisted via ConfigStore,
  // keyed on the newest `sentAt` actually fed to the LLM) closes that loop.
  describe('diffs checkpoint (evidence consumption)', () => {
    it('persists a checkpoint after a successful proposal, and a second run with no newer diffs skips the LLM', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.', '- Dry humour.'),
      });

      // First run: no checkpoint yet, so all 3 pairs in DIFFS are fed to the LLM. The newest
      // sent_at among them is d3's 2026-07-03T12:00:00.000Z — that becomes the checkpoint.
      const first = await handler.execute(ctx);
      expect(first.success).toBe(true);
      expect((first as { data: Record<string, unknown> }).data).toMatchObject({
        pairs_considered: 3,
        proposed: true,
      });
      expect(ctx.infraLlm!.extract).toHaveBeenCalledTimes(1);
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe('2026-07-03T12:00:00.000Z');

      // Second run: same pending-diffs.md (never consumed/rewritten — the doc itself is
      // untouched), but now a checkpoint is on record. No pair has a sentAt strictly newer than
      // the checkpoint, so the LLM must NOT be called again and no new proposal should be made.
      const second = await handler.execute(ctx);
      expect(second.success).toBe(true);
      const secondData = (second as { data: { reason?: string } }).data;
      expect(secondData).toMatchObject({ pairs_considered: 0, proposed: false });
      expect(secondData.reason).toBe('no-new-evidence');
      // Still exactly one LLM call total — the second run never reached the LLM step.
      expect(ctx.infraLlm!.extract).toHaveBeenCalledTimes(1);
    });

    it('a diff pair newer than the checkpoint is still proposed on the next run', async () => {
      const mem = makeEntityMemory();
      // Seed the checkpoint as if a prior run had already consumed d1 and d2.
      mem.__values.set(DIFFS_CHECKPOINT_KEY, '2026-07-02T12:00:00.000Z');
      const ctx = makeCtx({ entityMemory: mem });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });

      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      // Only d3 (sent_at 2026-07-03) is newer than the checkpoint.
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        pairs_considered: 1,
        proposed: true,
      });
      expect(ctx.infraLlm!.extract).toHaveBeenCalledTimes(1);
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe('2026-07-03T12:00:00.000Z');
    });

    it('without entityMemory wired, falls back to feeding every accumulated pair, but cannot persist a proposal without a config store', async () => {
      const ctx = makeCtx({}); // no entityMemory
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });
      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      // The checkpoint filter still falls back to feeding every accumulated pair
      // (pairs_considered: 3, same as pre-migration). But the proposal now lives ONLY in config
      // (no doc fallback), so without entityMemory there is nowhere to persist the LLM's output —
      // `proposed` is false with `reason: 'no-config-store'`. This is a deliberate behavior change
      // from pre-migration (which expected `proposed: true` here, since the doc write had no
      // entityMemory dependency).
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        pairs_considered: 3,
        proposed: false,
        reason: 'no-config-store',
      });
    });

    // Build `n` diff blocks with strictly increasing sent_at (one per day from 2026-06-01), so the
    // oldest is d1 and the newest is d`n`. Returns the doc text and the ordered sent_at strings so
    // the test can assert against exact checkpoint values. Used to prove batch draining past MAX_PAIRS.
    function buildDiffs(n: number): { text: string; sentAts: string[] } {
      const base = Date.UTC(2026, 5, 1, 12, 0, 0); // 2026-06-01T12:00:00Z
      let text = '\n# Pending voice diffs\n\n';
      const sentAts: string[] = [];
      for (let i = 1; i <= n; i++) {
        const iso = new Date(base + (i - 1) * 86_400_000).toISOString();
        sentAts.push(iso);
        text +=
          `## Diff — draft d${i} ↔ sent m${i}\n` +
          `- sent_at: ${iso}\n` +
          `- subject: Hello\n### Draft\nHi ${i}, Best regards\n### Sent\nHi ${i}, Thanks\n---\n`;
      }
      return { text, sentAts };
    }

    it('drains the OLDEST batch first so a >MAX_PAIRS backlog is never stranded past the checkpoint', async () => {
      // 41 pending pairs — one more than MAX_PAIRS (40). The old `slice(-MAX_PAIRS)` fed the NEWEST
      // 40 and advanced the checkpoint to the newest sent_at, stranding d1 forever. The fix feeds
      // the OLDEST 40 (d1..d40) and advances the checkpoint only to d40's sent_at, so d41 survives.
      const { text, sentAts } = buildDiffs(41);
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, diffs: text });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });

      const first = await handler.execute(ctx);
      expect(first.success).toBe(true);
      // All 41 are eligible (no checkpoint yet), but only the oldest 40 are fed this run, so the
      // checkpoint advances to d40's sent_at (sentAts[39]) — NOT d41's (sentAts[40]).
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe(sentAts[39]);
      // d41 is still strictly newer than the checkpoint, so a second run proposes it rather than
      // dropping it — proof it was not stranded.
      const second = await handler.execute(ctx);
      expect(second.success).toBe(true);
      expect((second as { data: Record<string, unknown> }).data).toMatchObject({
        pairs_considered: 1,
        proposed: true,
      });
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe(sentAts[40]);
    });
  });

  // The comments promise the checkpoint is best-effort; ConfigStore.get/set propagate infra
  // failures, so the handler must swallow them rather than aborting the run or reporting failure.
  describe('checkpoint is genuinely best-effort', () => {
    it('a failing checkpoint READ falls back to feeding every pair, still succeeds', async () => {
      const mem = makeEntityMemory();
      // getFacts backs ConfigStore.get — make it throw so both checkpoint and dismissed reads fail.
      (mem.getFacts as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('store down'));
      const ctx = makeCtx({ entityMemory: mem });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });
      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      // Fell back to feeding all 3 pairs (checkpoint filter disabled) and still proposed.
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        pairs_considered: 3,
        proposed: true,
      });
    });

    it('a failing checkpoint WRITE does not fail the run after the proposal is written', async () => {
      const mem = makeEntityMemory();
      // storeFact backs ConfigStore.set. Pre-migration, the proposal write went through
      // ctx.workingDocs (independent of storeFact), so rejecting storeFact unconditionally only
      // ever hit the checkpoint write. Now the proposal write ALSO goes through storeFact, so we
      // reject only the checkpoint key here to keep isolating a checkpoint-write-only failure —
      // the proposal write (this test's premise) must still succeed.
      (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: { label: string; properties?: Record<string, unknown> }) => {
          if (p.label === DIFFS_CHECKPOINT_KEY) throw new Error('store down');
          mem.__values.set(p.label, String(p.properties?.value ?? ''));
          return { stored: true, action: 'created' as const };
        },
      );
      const ctx = makeCtx({ entityMemory: mem });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });
      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ proposed: true });
      // The proposal was still persisted despite the checkpoint write failing.
      expect(mem.__values.get(VOICE_PROPOSAL_KEY)).toContain('Writes short.');
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
    });

    it('a SOFT-rejected proposal write (stored:false, no throw) does not advance the checkpoint', async () => {
      // Unlike the "checkpoint WRITE fails" test above (which throws only for the checkpoint
      // key, proving the proposal write itself is independent), this drives the opposite and
      // more dangerous case: the PROPOSAL write soft-rejects — resolves normally with
      // stored:false — while the checkpoint write would otherwise succeed. Before the fix,
      // writeVoiceProposal returned void and the handler always advanced the checkpoint right
      // after calling it, so a soft-rejected proposal (nothing actually persisted) would still
      // retire this batch of evidence forever — the proposal is simply lost with no retry.
      const mem = makeEntityMemory();
      (mem.storeFact as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: { label: string; properties?: Record<string, unknown> }) => {
          if (p.label === VOICE_PROPOSAL_KEY) {
            return { stored: false, action: 'conflict' as const };
          }
          mem.__values.set(p.label, String(p.properties?.value ?? ''));
          return { stored: true, action: 'created' as const };
        },
      );
      const ctx = makeCtx({ entityMemory: mem });
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        text: editsReply('- Writes short.'),
      });

      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ proposed: false, reason: 'proposal-not-persisted' });
      // The proposal was never actually stored.
      expect(mem.__values.has(VOICE_PROPOSAL_KEY)).toBe(false);
      // The checkpoint must NOT have advanced — the evidence must retry on the next run.
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
    });
  });

  describe('per-recipient notes (#2753)', () => {
    function mockReply(ctx: ToolContext, text: string): void {
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, text });
    }

    function withSam(ctx: ToolContext): void {
      Object.assign(ctx.contactService as object, {
        resolveByChannelIdentity: vi.fn(async (channel: string, identifier: string) => (
          channel === 'email' && identifier === 'sam@example.com' ? { contactId: 'c-sam' } : null
        )),
        getContact: vi.fn(async (id: string) => (id === 'c-sam' ? { id: 'c-sam', kgNodeId: 'node-sam' } : undefined)),
      });
    }

    // other@example.com is a real contact with a graph node, but never in the evidence.
    function withSamAndOther(ctx: ToolContext): void {
      Object.assign(ctx.contactService as object, {
        resolveByChannelIdentity: vi.fn(async (channel: string, identifier: string) => {
          if (channel !== 'email') return null;
          if (identifier === 'sam@example.com') return { contactId: 'c-sam' };
          if (identifier === 'other@example.com') return { contactId: 'c-other' };
          return null;
        }),
        getContact: vi.fn(async (id: string) => {
          if (id === 'c-sam') return { id: 'c-sam', kgNodeId: 'node-sam' };
          if (id === 'c-other') return { id: 'c-other', kgNodeId: 'node-other' };
          return undefined;
        }),
      });
    }

    it('skips a recipient note for an address the evidence never names', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      withSamAndOther(ctx);
      mockReply(ctx, JSON.stringify({
        edits: [],
        recipient_notes: [{ recipient: 'other@example.com', note: 'Opens with Hi Sam.', evidence: 'Case 1' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: false,
        reason: 'no-edits',
      });
      expect((result as { data: Record<string, unknown> }).data).not.toHaveProperty('recipient_notes');
      const drafting = (mem.storeFact as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => call[0] as { properties?: Record<string, unknown> });
      expect(drafting.some((call) => call.properties?.key === 'how_principal_writes')).toBe(false);
    });

    it('writes a one-recipient edit onto the contact and does not propose it', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      withSam(ctx);
      mockReply(ctx, JSON.stringify({
        edits: [],
        recipient_notes: [{ recipient: 'sam@example.com', note: 'Opens with Hi Sam.', evidence: 'Case 1' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: false,
        reason: 'no-edits',
        recipient_notes: 1,
      });
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
      const drafting = (mem.storeFact as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => call[0] as { properties?: Record<string, unknown>; exactKey?: boolean });
      expect(drafting).toContainEqual(expect.objectContaining({
        exactKey: true,
        properties: expect.objectContaining({
          key: 'how_principal_writes',
          value: 'Opens with Hi Sam.',
          stated_by_principal: false,
        }),
      }));
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe('2026-07-03T12:00:00.000Z');
    });

    it('still proposes a pattern that applies to more than one recipient', async () => {
      const mem = makeEntityMemory();
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Best regards".' });
      withSam(ctx);
      mockReply(ctx, JSON.stringify({
        edits: [{ current: '- Signs off "Best regards".', proposed: '- Signs off "Thanks".', evidence: 'Cases 1-3' }],
        recipient_notes: [{ recipient: 'sam@example.com', note: 'Opens with Hi Sam.', evidence: 'Case 1' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: true,
        recipient_notes: 1,
      });
      expect(ctx.__sendNotification).toHaveBeenCalled();
    });

    it('does not overwrite a writing note the principal stated', async () => {
      const mem = makeEntityMemory();
      const original = mem.getFacts.bind(mem);
      mem.getFacts = vi.fn(async (id: string) => {
        const facts = await original(id);
        if (id !== 'node-sam') return facts;
        return [...facts, {
          id: 'fact-stated',
          label: 'how_principal_writes: Hi Sam',
          type: 'fact' as const,
          properties: {
            key: 'how_principal_writes',
            attribute: 'how_principal_writes',
            value: 'Opens with Hi Sam.',
            stated_by_principal: true,
          },
          aliases: [],
          temporal: {
            createdAt: new Date(),
            lastConfirmedAt: new Date(),
            confidence: 0.95,
            decayClass: 'slow_decay' as const,
            source: 'system:extract-facts',
          },
          sensitivity: 'confidential' as const,
        }];
      }) as unknown as typeof mem.getFacts;
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      withSam(ctx);
      mockReply(ctx, JSON.stringify({
        edits: [],
        recipient_notes: [{ recipient: 'sam@example.com', note: 'Opens with Dear Sam.', evidence: 'Case 1' }],
      }));
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({ proposed: false, reason: 'no-edits' });
      expect((result as { data: Record<string, unknown> }).data).not.toHaveProperty('recipient_notes');
      const drafting = (mem.storeFact as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => (call[0] as { properties?: { key?: string } }).properties?.key);
      expect(drafting).not.toContain('how_principal_writes');
      expect(mem.__values.get(DIFFS_CHECKPOINT_KEY)).toBe('2026-07-03T12:00:00.000Z');
    });

    it('holds the checkpoint and sends nothing when the note merge cannot be read', async () => {
      const mem = makeEntityMemory();
      const original = mem.getFacts.bind(mem);
      mem.getFacts = vi.fn(async (id: string) => {
        const facts = await original(id);
        if (id !== 'node-sam') return facts;
        return [...facts, {
          id: 'fact-note',
          label: 'how_principal_writes: Greets with Hi Sam.',
          type: 'fact' as const,
          properties: {
            key: 'how_principal_writes',
            attribute: 'how_principal_writes',
            value: 'Greets with Hi Sam and stays short.',
            stated_by_principal: false,
          },
          aliases: [],
          temporal: {
            createdAt: new Date(),
            lastConfirmedAt: new Date(),
            confidence: 0.7,
            decayClass: 'slow_decay' as const,
            source: 'system:recipient-context',
          },
          sensitivity: 'confidential' as const,
        }];
      }) as unknown as typeof mem.getFacts;
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      withSam(ctx);
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockImplementation(async (prompt: string) => {
        if (prompt.includes('Update this note')) return { ok: false };
        return {
          ok: true,
          text: JSON.stringify({
            edits: [],
            recipient_notes: [{ recipient: 'sam@example.com', note: 'Signs off with just J.', evidence: 'Case 1' }],
          }),
        };
      });
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: false,
        reason: 'recipient-notes-failed',
      });
      expect(mem.__values.has(DIFFS_CHECKPOINT_KEY)).toBe(false);
      expect(ctx.__sendNotification).not.toHaveBeenCalled();
    });

    it('merges a new observation into the note already on the contact', async () => {
      const mem = makeEntityMemory();
      const original = mem.getFacts.bind(mem);
      mem.getFacts = vi.fn(async (id: string) => {
        const facts = await original(id);
        if (id !== 'node-sam') return facts;
        return [...facts, {
          id: 'fact-note',
          label: 'how_principal_writes: Greets with Hi Sam.',
          type: 'fact' as const,
          properties: {
            key: 'how_principal_writes',
            attribute: 'how_principal_writes',
            value: 'Greets with Hi Sam and stays short.',
            stated_by_principal: false,
          },
          aliases: [],
          temporal: {
            createdAt: new Date(),
            lastConfirmedAt: new Date(),
            confidence: 0.7,
            decayClass: 'slow_decay' as const,
            source: 'system:recipient-context',
          },
          sensitivity: 'confidential' as const,
        }];
      }) as unknown as typeof mem.getFacts;
      const ctx = makeCtx({ entityMemory: mem, styleDoc: '- Signs off "Thanks".' });
      withSam(ctx);
      (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mockImplementation(async (prompt: string) => {
        if (prompt.includes('Update this note')) {
          return { ok: true, text: JSON.stringify({ note: 'Greets with Hi Sam. Signs off with just J.' }) };
        }
        return {
          ok: true,
          text: JSON.stringify({
            edits: [],
            recipient_notes: [{ recipient: 'sam@example.com', note: 'Signs off with just J.', evidence: 'Case 1' }],
          }),
        };
      });
      const result = await handler.execute(ctx);
      expect((result as { data: Record<string, unknown> }).data).toMatchObject({
        proposed: false,
        reason: 'no-edits',
        recipient_notes: 1,
      });
      const mergeCall = (ctx.infraLlm!.extract as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => call[0] as string)
        .find((prompt) => prompt.includes('Update this note'));
      expect(mergeCall).toContain('Greets with Hi Sam and stays short.');
      expect(mergeCall).toContain('<notes_json>');
      const drafting = (mem.storeFact as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => call[0] as { properties?: Record<string, unknown>; exactKey?: boolean })
        .find((call) => call.properties?.key === 'how_principal_writes');
      expect(drafting).toMatchObject({
        exactKey: true,
        properties: expect.objectContaining({
          value: 'Greets with Hi Sam. Signs off with just J.',
          stated_by_principal: false,
        }),
      });
    });
  });
});
