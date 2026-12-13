import { describe, it, expect } from 'vitest';
import type { ConfigStore } from '../../src/memory/config-store.js';
import {
  LEARNING_STATE_NAMESPACE,
  COMPLETION_CANDIDATES_KEY,
  COMPLETION_DIGEST_KEY,
  COMPLETION_DIGEST_HIGH_WATER_KEY,
  VOICE_PROPOSAL_KEY,
  ASKED_TASK_IDS_KEY,
  readCompletionCandidates,
  readCompletionCandidatesChecked,
  writeCompletionCandidates,
  readSettledSends,
  writeSettledSends,
  SETTLED_SENDS_KEY,
  readCompletionDigest,
  writeCompletionDigest,
  readDigestHighWater,
  writeDigestHighWater,
  readNumberedCompletionDigest,
  readVoiceProposal,
  writeVoiceProposal,
  readIdSet,
  writeIdSet,
  composeUndoNote,
  composeConfirmNote,
  digestMapToItems,
  assignDigestNumbers,
  COMPLETION_DIGEST_MAX_AGE_DAYS,
  COMPLETION_DIGEST_MAX_AGE_MS,
  isCompletionDigestItemExpired,
  pruneExpiredCompletionDigest,
  usableCompletionDigestCreatedAt,
  type CompletionCandidateMap,
  type CompletionDigestItem,
  type CompletionDigestMap,
} from './learning-state.js';
import { parseSentJudge } from './sent-observe-judge.js';

// Minimal in-memory ConfigStore double: only get/set, keyed by config key (namespace fixed).
// set() mirrors the real ConfigStore.set()'s `{ stored: boolean }` return shape — the write
// accessors in learning-state.ts now read `.stored` off it, so a double that resolved `undefined`
// would throw at runtime the moment a write accessor's boolean return is exercised.
function fakeStore(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  const store = {
    get: async (_ns: string, key: string) => values.get(key) ?? null,
    set: async (_ns: string, key: string, value: string) => {
      values.set(key, value);
      return { stored: true };
    },
  } as unknown as ConfigStore;
  return { store, values };
}

// Minimal spy Logger double — just enough of the pino.Logger surface (warn) for the corruption
// callback learning-state.ts's read accessors invoke on a JSON.parse failure.
function fakeLogger() {
  const warnCalls: Array<[Record<string, unknown>, string]> = [];
  const logger = {
    warn: (obj: Record<string, unknown>, msg: string) => { warnCalls.push([obj, msg]); },
    info: () => {},
    error: () => {},
    debug: () => {},
  } as unknown as Parameters<typeof readCompletionCandidates>[1];
  return { logger, warnCalls };
}

describe('learning-state config accessors', () => {
  it('uses the ceo_inbox namespace', () => {
    expect(LEARNING_STATE_NAMESPACE).toBe('ceo_inbox');
  });

  it('reads an empty map when the key is unset or garbage', async () => {
    const { store } = fakeStore({ [COMPLETION_CANDIDATES_KEY]: 'not json' });
    expect(await readCompletionCandidates(store)).toEqual({});
    expect(await readCompletionDigest(fakeStore().store)).toEqual({});
    expect(await readVoiceProposal(fakeStore().store)).toBeNull();
    expect([...(await readIdSet(fakeStore().store, ASKED_TASK_IDS_KEY))]).toEqual([]);
  });

  it('round-trips a completion-candidate map and removes by writing the map without the entry', async () => {
    const { store, values } = fakeStore();
    const map: CompletionCandidateMap = {
      t1: { messageId: 'm1', confidence: 'high', reason: 'r', sentAt: 's', subject: 'sub', recipients: ['a@x'], taskTitle: 'T1' },
      t10: { messageId: 'm10', confidence: 'low', reason: 'r', sentAt: 's', subject: 'sub', recipients: ['b@x'], taskTitle: 'T10' },
    };
    await writeCompletionCandidates(store, map);
    expect(JSON.parse(values.get(COMPLETION_CANDIDATES_KEY)!)).toEqual(map);

    // Remove t1 by writing the map without it — t10 is untouched (no boundary bleed).
    const { t1: _drop, ...rest } = await readCompletionCandidates(store);
    void _drop;
    await writeCompletionCandidates(store, rest);
    const after = await readCompletionCandidates(store);
    expect(after.t1).toBeUndefined();
    expect(after.t10).toBeDefined();
  });

  it('supersedes a pending voice proposal by whole-object write', async () => {
    const { store } = fakeStore();
    const edit = (proposed: string) => ({ current: null, proposed, evidence: 'Case 1' });
    await writeVoiceProposal(store, { status: 'pending', generatedAt: 'g1', edits: [edit('- first')] });
    await writeVoiceProposal(store, { status: 'pending', generatedAt: 'g2', edits: [edit('- second')] });
    expect(await readVoiceProposal(store)).toEqual({ status: 'pending', generatedAt: 'g2', edits: [edit('- second')] });
    await writeVoiceProposal(store, null);
    expect(await readVoiceProposal(store)).toBeNull();
  });

  it('round-trips an id set', async () => {
    const { store } = fakeStore();
    await writeIdSet(store, ASKED_TASK_IDS_KEY, new Set(['a', 'b']));
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY))].sort()).toEqual(['a', 'b']);
  });

  it('round-trips a digest map and flattens to items carrying their taskId', async () => {
    const { store } = fakeStore();
    const map: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'n1' },
      t2: { kind: 'confirm', taskId: 't2', taskTitle: 'Plan AGM', note: 'n2' },
    };
    await writeCompletionDigest(store, map);
    const items = digestMapToItems(await readCompletionDigest(store));
    expect(items).toHaveLength(2);
    expect(items[0]!.taskId).toBe('t1');
    expect(items.find((i) => i.taskId === 't2')!.kind).toBe('confirm');
  });

  describe('changed candidates and change-undo items (#2960)', () => {
    const base = { messageId: 'm1', confidence: 'high' as const, reason: 'r', sentAt: 's', subject: 'sub', recipients: ['a@x'], taskTitle: 'T1' };

    it('round-trips a changed candidate', async () => {
      const { store } = fakeStore();
      const map: CompletionCandidateMap = {
        t1: { ...base, kind: 'changed', change: { description: 'New text', dueAt: null, wakeAt: '2026-12-20T15:00:00.000Z' } },
        t2: { ...base, kind: 'changed', change: { status: 'cancelled' } },
      };
      await writeCompletionCandidates(store, map);
      expect(await readCompletionCandidates(store)).toEqual(map);
    });

    // C: whatever the judge's parser emits must survive the queue, or a valid candidate is dropped on read.
    it('round-trips every change the judge parser can emit', async () => {
      const reply = JSON.stringify([{ email: 'S1', tasks: [
        { task: 'T1', verdict: 'changed', confident: true, reason: 'r', change: { description: 'd'.repeat(2000), due_at: '2027-03-01T00:00:00Z' } },
        { task: 'T2', verdict: 'changed', confident: true, reason: 'r', change: { due_at: null, wake_at: '2027-01-05T10:00:00-05:00', status: 'cancelled' } },
        { task: 'T3', verdict: 'changed', confident: true, reason: 'r', change: { due_at: '0001-01-01T00:00:00Z' } },
      ] }]);
      const parsed = parseSentJudge(reply, 1, [
        { owner: 'ceo', description: null }, { owner: 'curia', description: null }, { owner: 'ceo', description: null },
      ]);
      const map: CompletionCandidateMap = {};
      for (const v of parsed!.verdicts) {
        if (v.verdict === 'changed') map[`t${v.task}`] = { ...base, kind: 'changed', change: v.change };
      }
      expect(Object.keys(map)).toHaveLength(3);
      const { store } = fakeStore();
      await writeCompletionCandidates(store, map);
      expect(await readCompletionCandidates(store)).toEqual(map);
    });

    it("reads a stored candidate without kind as kind 'done'", async () => {
      const { store } = fakeStore({ [COMPLETION_CANDIDATES_KEY]: JSON.stringify({ t1: base }) });
      expect((await readCompletionCandidates(store)).t1!.kind).toBe('done');
    });

    it('drops a candidate with an unknown kind, or a changed one with a missing or malformed change', async () => {
      const bad = {
        unknown: { ...base, kind: 'moved' },
        noChange: { ...base, kind: 'changed' },
        emptyChange: { ...base, kind: 'changed', change: {} },
        badStatus: { ...base, kind: 'changed', change: { status: 'done' } },
        badDue: { ...base, kind: 'changed', change: { dueAt: 'tomorrow' } },
        badDesc: { ...base, kind: 'changed', change: { description: 5 } },
        ok: { ...base, kind: 'changed', change: { dueAt: '2026-12-20T15:00:00.000Z' } },
      };
      const { store } = fakeStore({ [COMPLETION_CANDIDATES_KEY]: JSON.stringify(bad) });
      const { logger, warnCalls } = fakeLogger();
      const result = await readCompletionCandidates(store, logger);
      expect(Object.keys(result)).toEqual(['ok']);
      expect(warnCalls[0]![0]).toMatchObject({ dropped: 6 });
    });

    const snapshot = { status: 'open', description: 'Old', dueAt: '2026-12-15T15:00:00.000Z', wakeAt: null };

    it('round-trips a change-undo digest item with before and after', async () => {
      const { store } = fakeStore();
      const map: CompletionDigestMap = {
        t1: { kind: 'change-undo', taskId: 't1', taskTitle: 'T', note: 'n', before: snapshot, after: { description: 'New', dueAt: null } },
      };
      await writeCompletionDigest(store, map);
      expect(await readCompletionDigest(store)).toEqual(map);
    });

    it('round-trips wakeAtKnown on a snapshot, reads an item without it unchanged, and drops a non-boolean one', async () => {
      const item = { kind: 'change-undo' as const, taskId: 't', taskTitle: 'T', note: 'n', after: { wakeAt: '2026-12-20T15:00:00.000Z' } };
      const stored = {
        known: { ...item, before: { ...snapshot, wakeAtKnown: true } },
        legacy: { ...item, before: snapshot },
        bad: { ...item, before: { ...snapshot, wakeAtKnown: 'yes' } },
      };
      const result = await readCompletionDigest(fakeStore({ [COMPLETION_DIGEST_KEY]: JSON.stringify(stored) }).store);
      expect(result.known!.before).toEqual({ ...snapshot, wakeAtKnown: true });
      expect(result.legacy!.before).toEqual(snapshot);
      expect(result.bad).toBeUndefined();
    });

    it('accepts a fact-conflict item and drops unknown kinds and malformed before/after', async () => {
      const item = { taskId: 't', taskTitle: 'T', note: 'n' };
      const stored = {
        fact: { kind: 'fact-conflict', ...item },
        unknown: { kind: 'other', ...item },
        noBefore: { kind: 'change-undo', ...item, after: { dueAt: null } },
        badBefore: { kind: 'change-undo', ...item, before: { status: 'open' }, after: { dueAt: null } },
        badAfter: { kind: 'change-undo', ...item, before: snapshot, after: { status: 'done' } },
      };
      const { store } = fakeStore({ [COMPLETION_DIGEST_KEY]: JSON.stringify(stored) });
      const { logger, warnCalls } = fakeLogger();
      const result = await readCompletionDigest(store, logger);
      expect(Object.keys(result)).toEqual(['fact']);
      expect(warnCalls[0]![0]).toMatchObject({ dropped: 4 });
    });
  });

  it('logs corruption via the provided logger when a stored value fails to parse, and still degrades to empty', async () => {
    // Finding 4: a corrupt stored value used to silently reset to empty with zero
    // observability. readCompletionCandidates must still degrade to {} (skill contract) but
    // now surfaces the corruption through an optional logger so it's not a silent data loss.
    const { store } = fakeStore({ [COMPLETION_CANDIDATES_KEY]: 'not json' });
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionCandidates(store, logger);
    expect(result).toEqual({});
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![1]).toMatch(/failed to parse/);
    // PII fix: the log payload carries only the key and the raw value's length — never the raw
    // content itself (which can hold recipients/subjects/task-titles/proposal text).
    expect(warnCalls[0]![0]).toEqual({ key: COMPLETION_CANDIDATES_KEY, rawLength: 'not json'.length });
    expect(warnCalls[0]![0]).not.toHaveProperty('rawSnippet');
  });

  it('logs corruption and returns {} when a map key holds valid JSON with the wrong top-level shape (an array)', async () => {
    // The value parses fine (JSON.parse succeeds on "[]") but a map key must hold a plain
    // object, not an array — this used to pass straight through as CompletionCandidateMap.
    const { store } = fakeStore({ [COMPLETION_CANDIDATES_KEY]: '[]' });
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionCandidates(store, logger);
    expect(result).toEqual({});
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![1]).toMatch(/failed to parse/);
    expect(warnCalls[0]![0]).toMatchObject({ key: COMPLETION_CANDIDATES_KEY });
  });

  it('logs corruption and returns null when the voice proposal holds valid JSON missing guide/status', async () => {
    const { store } = fakeStore({ [VOICE_PROPOSAL_KEY]: '{"x":1}' });
    const { logger, warnCalls } = fakeLogger();
    const result = await readVoiceProposal(store, logger);
    expect(result).toBeNull();
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![1]).toMatch(/failed to parse/);
    expect(warnCalls[0]![0]).toMatchObject({ key: VOICE_PROPOSAL_KEY });
  });

  it('readCompletionCandidatesChecked reports a corrupt or wrong-shape value, not an unset or entry-level one', async () => {
    expect((await readCompletionCandidatesChecked(fakeStore({ [COMPLETION_CANDIDATES_KEY]: 'not json' }).store)).corrupt).toBe(true);
    expect((await readCompletionCandidatesChecked(fakeStore({ [COMPLETION_CANDIDATES_KEY]: '[]' }).store)).corrupt).toBe(true);
    expect(await readCompletionCandidatesChecked(fakeStore().store)).toEqual({ map: {}, corrupt: false });
    expect(await readCompletionCandidatesChecked(fakeStore({ [COMPLETION_CANDIDATES_KEY]: '{"bad":{}}' }).store)).toEqual({ map: {}, corrupt: false });
  });

  describe('settled sends (#2960)', () => {
    it('round-trips, and reads unset as empty', async () => {
      const { store } = fakeStore();
      expect(await readSettledSends(store)).toEqual({ map: {}, corrupt: false });
      const map = { m1: { sentAt: 100, judged: true as const }, m2: { sentAt: 200, facts: true as const } };
      await writeSettledSends(store, map);
      expect(await readSettledSends(store)).toEqual({ map, corrupt: false });
    });

    it.each([
      ['unparseable', 'nope'],
      ['an array', '[]'],
      ['an entry without a sent date', '{"m1":{"judged":true}}'],
      ['an entry with a bad flag', '{"m1":{"sentAt":1,"judged":"yes"}}'],
    ])('reports %s as corrupt (the caller fails closed)', async (_name, raw) => {
      const { logger, warnCalls } = fakeLogger();
      expect(await readSettledSends(fakeStore({ [SETTLED_SENDS_KEY]: raw }).store, logger)).toEqual({ map: {}, corrupt: true });
      expect(warnCalls[0]![0]).toEqual({ key: SETTLED_SENDS_KEY, rawLength: raw.length });
    });
  });

  it('does not log corruption for an unset (null) value — absence is not corruption', async () => {
    const { store } = fakeStore();
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionCandidates(store, logger);
    expect(result).toEqual({});
    expect(warnCalls).toHaveLength(0);
  });

  it('drops a malformed candidate entry (would crash the consumer) but keeps the valid ones', async () => {
    // `{"bad": {}}` is a structurally-valid map with a malformed value: task-completion would
    // throw on `candidate.recipients[0]`. The reader drops it, keeps the good entry, and logs a
    // PII-safe count (never the dropped content).
    const good = { messageId: 'm1', confidence: 'high', reason: 'r', sentAt: 's', subject: 'sub', recipients: ['a@x'], taskTitle: 'T1' };
    const { store } = fakeStore({
      [COMPLETION_CANDIDATES_KEY]: JSON.stringify({ good, bad: {} }),
    });
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionCandidates(store, logger);
    expect(result.good).toEqual({ ...good, kind: 'done' });
    expect(result.bad).toBeUndefined();
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![0]).toEqual({ key: COMPLETION_CANDIDATES_KEY, dropped: 1 });
    expect(warnCalls[0]![1]).toMatch(/dropped malformed/);
  });

  it('drops a null digest entry (would crash renderCompletionSection) rather than surfacing it', async () => {
    const { store } = fakeStore({
      [COMPLETION_DIGEST_KEY]: JSON.stringify({ t1: null }),
    });
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionDigest(store, logger);
    expect(result).toEqual({});
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![0]).toEqual({ key: COMPLETION_DIGEST_KEY, dropped: 1 });
  });

  it('drops non-string members from a stored id set (a numeric id would silently bypass the guard)', async () => {
    // `set.has("42")` never matches a numeric 42, so a non-string member would quietly defeat the
    // idempotency guard rather than throw. Drop them, keep the valid string ids, log a count.
    const { store } = fakeStore({
      [ASKED_TASK_IDS_KEY]: JSON.stringify(['a', 42, 'b', null]),
    });
    const { logger, warnCalls } = fakeLogger();
    const result = await readIdSet(store, ASKED_TASK_IDS_KEY, logger);
    expect([...result].sort()).toEqual(['a', 'b']);
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![0]).toEqual({ key: ASKED_TASK_IDS_KEY, dropped: 2 });
    expect(warnCalls[0]![1]).toMatch(/non-string/);
  });

  it('rejects a voice proposal missing generatedAt (incomplete contract)', async () => {
    const { store } = fakeStore({
      [VOICE_PROPOSAL_KEY]: JSON.stringify({
        status: 'pending',
        edits: [{ current: null, proposed: '- x', evidence: 'e' }],
      }),
    });
    const { logger, warnCalls } = fakeLogger();
    expect(await readVoiceProposal(store, logger)).toBeNull();
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![0]).toMatchObject({ key: VOICE_PROPOSAL_KEY });
  });

  it('rejects a voice proposal holding a malformed edit', async () => {
    const { store } = fakeStore({
      [VOICE_PROPOSAL_KEY]: JSON.stringify({
        status: 'pending',
        generatedAt: 'g',
        edits: [{ current: null, proposed: null, evidence: 'e' }],
      }),
    });
    const { logger, warnCalls } = fakeLogger();
    expect(await readVoiceProposal(store, logger)).toBeNull();
    expect(warnCalls[0]![1]).toMatch(/failed to parse/);
  });

  it('discards a pre-#2801 full-guide proposal by name, not as corruption', async () => {
    const { store } = fakeStore({
      [VOICE_PROPOSAL_KEY]: JSON.stringify({ status: 'pending', generatedAt: 'g', guide: '- old' }),
    });
    const { logger, warnCalls } = fakeLogger();
    expect(await readVoiceProposal(store, logger)).toBeNull();
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]![0]).toMatchObject({ key: VOICE_PROPOSAL_KEY });
    expect(warnCalls[0]![1]).toMatch(/pre-#2801/);
  });

  it('keeps a digest item written before createdAt existed, and does not write', async () => {
    const item: CompletionDigestItem = { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'n1' };
    const raw = JSON.stringify({ t1: item });
    const { store, values } = fakeStore({ [COMPLETION_DIGEST_KEY]: raw });
    (store as unknown as { set: () => Promise<never> }).set = async () => {
      throw new Error('readCompletionDigest must not write');
    };
    expect(await readCompletionDigest(store)).toEqual({ t1: item });
    expect(values.get(COMPLETION_DIGEST_KEY)).toBe(raw);
  });

  it('keeps a non-ISO clock unaged, logs a count, and does not write or mutate storage', async () => {
    // Date.parse("0") and Date.parse("2") succeed and land decades ago. They must not expire.
    const raw = JSON.stringify({
      numeric: { kind: 'undo', taskId: 'numeric', taskTitle: 'T', note: 'n', createdAt: 1 },
      zero: { kind: 'undo', taskId: 'zero', taskTitle: 'T', note: 'n', createdAt: '0' },
      two: { kind: 'confirm', taskId: 'two', taskTitle: 'T', note: 'n', createdAt: '2' },
      legacy: { kind: 'confirm', taskId: 'legacy', taskTitle: 'T', note: 'n' },
      malformed: null,
    });
    const { store, values } = fakeStore({ [COMPLETION_DIGEST_KEY]: raw });
    (store as unknown as { set: () => Promise<never> }).set = async () => {
      throw new Error('readCompletionDigest must not write');
    };
    const { logger, warnCalls } = fakeLogger();
    const result = await readCompletionDigest(store, logger);
    expect(result.numeric).toEqual({ kind: 'undo', taskId: 'numeric', taskTitle: 'T', note: 'n' });
    expect(result.zero!.createdAt).toBeUndefined();
    expect(result.two!.createdAt).toBeUndefined();
    expect(result.legacy).toEqual({ kind: 'confirm', taskId: 'legacy', taskTitle: 'T', note: 'n' });
    expect(result.malformed).toBeUndefined();
    expect(values.get(COMPLETION_DIGEST_KEY)).toBe(raw);
    expect(isCompletionDigestItemExpired(result.zero!, Date.now())).toBe(false);
    expect(usableCompletionDigestCreatedAt('0')).toBeUndefined();
    expect(usableCompletionDigestCreatedAt('2')).toBeUndefined();
    const clockWarn = warnCalls.find((call) => /ISO-8601/.test(call[1]));
    expect(clockWarn?.[0]).toEqual({ key: COMPLETION_DIGEST_KEY, badClocks: 3 });
    expect(JSON.stringify(clockWarn)).not.toContain('"0"');
  });

  it('pruneExpiredCompletionDigest drops only a strictly-older ISO instant and returns the same map otherwise', () => {
    const now = Date.parse('2026-09-29T00:00:00.000Z');
    const old: CompletionDigestItem = {
      kind: 'undo',
      taskId: 'old',
      taskTitle: 'Old',
      note: 'n',
      createdAt: new Date(now - COMPLETION_DIGEST_MAX_AGE_MS - 1).toISOString(),
    };
    const young: CompletionDigestItem = {
      kind: 'confirm',
      taskId: 'young',
      taskTitle: 'Young',
      note: 'n',
      createdAt: new Date(now - (COMPLETION_DIGEST_MAX_AGE_DAYS - 1) * 86_400_000).toISOString(),
    };
    const junk: CompletionDigestItem = {
      kind: 'undo',
      taskId: 'junk',
      taskTitle: 'Junk',
      note: 'n',
      createdAt: '0',
    };
    const legacy: CompletionDigestItem = { kind: 'undo', taskId: 'legacy', taskTitle: 'Legacy', note: 'n' };
    const map: CompletionDigestMap = { old, young, junk, legacy };
    const pruned = pruneExpiredCompletionDigest(map, now);
    expect(pruned).not.toBe(map);
    expect(pruned.old).toBeUndefined();
    expect(pruned.young).toEqual(young);
    expect(pruned.junk).toEqual(junk);
    expect(pruned.legacy).toEqual(legacy);
    const boundary: CompletionDigestItem = {
      kind: 'undo',
      taskId: 'edge',
      taskTitle: 'Edge',
      note: 'n',
      createdAt: new Date(now - COMPLETION_DIGEST_MAX_AGE_MS).toISOString(),
    };
    expect(isCompletionDigestItemExpired(boundary, now)).toBe(false);
    expect(isCompletionDigestItemExpired(old, now)).toBe(true);
    expect(isCompletionDigestItemExpired(young, now)).toBe(false);
    // Identity is load-bearing for any caller that skips a write when nothing aged out.
    const fresh: CompletionDigestMap = { young, junk, legacy };
    expect(pruneExpiredCompletionDigest(fresh, now)).toBe(fresh);
  });

  it('logs a PII-safe kind breakdown when it drops expired items, and stays quiet otherwise', () => {
    const now = Date.parse('2026-09-29T00:00:00.000Z');
    const oldUndo: CompletionDigestItem = {
      kind: 'undo',
      taskId: 'old-undo',
      taskTitle: 'Secret title undo',
      note: 'n',
      createdAt: new Date(now - COMPLETION_DIGEST_MAX_AGE_MS - 1).toISOString(),
    };
    const oldConfirm: CompletionDigestItem = {
      kind: 'confirm',
      taskId: 'old-confirm',
      taskTitle: 'Secret title confirm',
      note: 'n',
      createdAt: new Date(now - COMPLETION_DIGEST_MAX_AGE_MS - 1).toISOString(),
    };
    const young: CompletionDigestItem = {
      kind: 'confirm',
      taskId: 'young',
      taskTitle: 'Young',
      note: 'n',
      createdAt: new Date(now).toISOString(),
    };
    const infoCalls: Array<[Record<string, unknown>, string]> = [];
    const logger = {
      warn: () => {},
      info: (obj: Record<string, unknown>, msg: string) => {
        infoCalls.push([obj, msg]);
      },
      error: () => {},
      debug: () => {},
    } as unknown as Parameters<typeof readCompletionDigest>[1];

    const oldChange: CompletionDigestItem = { ...oldUndo, kind: 'change-undo', taskId: 'old-change' };
    const oldConflict: CompletionDigestItem = { ...oldUndo, kind: 'fact-conflict', taskId: 'old-conflict' };
    const pruned = pruneExpiredCompletionDigest({ oldUndo, oldConfirm, oldChange, oldConflict, young }, now, logger);
    expect(pruned.oldUndo).toBeUndefined();
    expect(pruned.oldConfirm).toBeUndefined();
    expect(pruned.young).toEqual(young);
    expect(infoCalls).toHaveLength(1);
    // change-undo counts with undo; fact-conflict is its own count.
    expect(infoCalls[0]![0]).toEqual({ key: COMPLETION_DIGEST_KEY, pruned: 4, undo: 2, confirm: 1, factConflict: 1 });
    expect(infoCalls[0]![1]).toMatch(/90-day/);
    const serialized = JSON.stringify(infoCalls);
    expect(serialized).not.toContain('Secret title');
    expect(serialized).not.toContain('old-undo');

    infoCalls.length = 0;
    expect(pruneExpiredCompletionDigest({ young }, now, logger)).toEqual({ young });
    expect(infoCalls).toHaveLength(0);
  });

  it('still returns an expired item from readCompletionDigest and does not write it away', async () => {
    const old: CompletionDigestItem = {
      kind: 'undo',
      taskId: 'old',
      taskTitle: 'Old',
      note: 'n',
      createdAt: new Date(Date.now() - COMPLETION_DIGEST_MAX_AGE_MS - 60_000).toISOString(),
    };
    const raw = JSON.stringify({ old, malformed: { nope: true } });
    const { store, values } = fakeStore({ [COMPLETION_DIGEST_KEY]: raw });
    (store as unknown as { set: () => Promise<never> }).set = async () => {
      throw new Error('readCompletionDigest must not write');
    };
    const result = await readCompletionDigest(store);
    expect(result.old).toEqual(old);
    expect(result.malformed).toBeUndefined();
    expect(values.get(COMPLETION_DIGEST_KEY)).toBe(raw);
  });

  it('composes undo/confirm note text verbatim to the pre-migration copy', () => {
    expect(composeUndoNote({ taskTitle: 'Ship', recipient: 'a@x', sentAt: '2026-07-01T12:00:00.000Z' }))
      .toBe('Marked *Ship* done — you emailed a@x (2026-07-01). Undo?');
    expect(composeConfirmNote({ taskTitle: 'Ship', recipient: 'a@x' }))
      .toBe('Did emailing a@x complete *Ship*?');
  });

  it('composeConfirmNote asks about a gone draft without naming a recipient (#2920)', () => {
    expect(composeConfirmNote({ taskTitle: 'Pay', recipient: 'them', reason: 'draft-gone' }))
      .toBe('A draft for *Pay* is no longer in your Drafts. Is the task done, or dropped?');
  });

  describe('assignDigestNumbers (#2159 Phase 3 numbering)', () => {
    const item = (taskId: string, extra: Partial<CompletionDigestItem> = {}): CompletionDigestItem => ({
      kind: 'confirm',
      taskId,
      taskTitle: taskId,
      note: 'n',
      ...extra,
    });

    it('gives an unnumbered entry max+1 (never a gap number) and keeps existing numbers', () => {
      const map: CompletionDigestMap = { a: item('a', { n: 1 }), b: item('b'), c: item('c', { n: 3 }) };
      const out = assignDigestNumbers(map);
      expect(out.a!.n).toBe(1);
      expect(out.b!.n).toBe(4);
      expect(out.c!.n).toBe(3);
    });

    it('numbers unnumbered entries in createdAt order, then by key', () => {
      const map: CompletionDigestMap = {
        z: item('z', { createdAt: '2026-01-01T00:00:00.000Z' }),
        b: item('b', { createdAt: '2026-02-01T00:00:00.000Z' }),
        a: item('a', { createdAt: '2026-02-01T00:00:00.000Z' }),
        // No usable clock sorts after the dated ones.
        m: item('m'),
      };
      const out = assignDigestNumbers(map);
      expect([out.z!.n, out.a!.n, out.b!.n, out.m!.n]).toEqual([1, 2, 3, 4]);
    });

    it('is stable: a resolved number is not reused while items are live, the others keep theirs', () => {
      const map: CompletionDigestMap = assignDigestNumbers({
        a: item('a', { n: 1 }),
        c: item('c', { n: 3 }),
        b: item('b', { n: 2 }),
      });
      const { a: _resolved, ...rest } = map;
      void _resolved;
      const out = assignDigestNumbers({ ...rest, d: item('d') });
      // A stale "confirm 1" must not hit the new item, so d goes above the live max.
      expect(out.d!.n).toBe(4);
      expect(out.b!.n).toBe(2);
      expect(out.c!.n).toBe(3);
    });

    it('numbers above the high-water mark, so resolving the top item does not free its number', () => {
      // Items 1-3 were shown and "confirm task 3" resolved the top one. The mark still says 3,
      // so a late or repeated "confirm task 3" cannot land on the next new item.
      const out = assignDigestNumbers({ a: item('a', { n: 1 }), b: item('b', { n: 2 }), d: item('d') }, 3);
      expect(out.d!.n).toBe(4);
      expect(out.a!.n).toBe(1);
      expect(out.b!.n).toBe(2);
    });

    it('restarts at 1 only when no numbered item remains', () => {
      expect(assignDigestNumbers({ d: item('d') }).d!.n).toBe(1);
    });

    it('is pure and idempotent', () => {
      const map: CompletionDigestMap = { a: item('a'), b: item('b') };
      const out = assignDigestNumbers(map);
      expect(map.a!.n).toBeUndefined();
      expect(assignDigestNumbers(out)).toEqual(out);
    });

    it('renumbers a duplicate or invalid stored n rather than letting two items share a number', () => {
      const map = {
        a: item('a', { n: 1, createdAt: '2026-01-01T00:00:00.000Z' }),
        b: item('b', { n: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
        c: item('c', { n: 0 }),
      } as CompletionDigestMap;
      const out = assignDigestNumbers(map);
      const numbers = Object.values(out).map((i) => i.n);
      expect(new Set(numbers).size).toBe(3);
      expect(out.a!.n).toBe(1);
      // Repairs are deterministic and above the live max (createdAt order, no clock last).
      expect(out.b!.n).toBe(2);
      expect(out.c!.n).toBe(3);
    });

    it('round-trips the high-water mark and reads 0 when none is stored', async () => {
      const { store, values } = fakeStore();
      expect(await readDigestHighWater(store)).toBe(0);
      expect(await writeDigestHighWater(store, 7)).toBe(true);
      expect(values.get(COMPLETION_DIGEST_HIGH_WATER_KEY)).toBe('7');
      expect(await readDigestHighWater(store)).toBe(7);
    });

    it('reads a corrupt high-water mark as 0 and warns', async () => {
      const { logger, warnCalls } = fakeLogger();
      for (const raw of ['not json', '-2', '1.5', '"3"']) {
        const { store } = fakeStore({ [COMPLETION_DIGEST_HIGH_WATER_KEY]: raw });
        expect(await readDigestHighWater(store, logger)).toBe(0);
      }
      expect(warnCalls).toHaveLength(4);
      expect(warnCalls[0]![0]).toMatchObject({ key: COMPLETION_DIGEST_HIGH_WATER_KEY });
    });

    it('readNumberedCompletionDigest numbers above the stored mark, and ignores the mark on an empty digest', async () => {
      const { store } = fakeStore({
        [COMPLETION_DIGEST_KEY]: JSON.stringify({
          a: { kind: 'undo', taskId: 'a', taskTitle: 'A', note: 'n', n: 1 },
          // A junk n is repaired; it must get the number the writer would give it: above the mark.
          b: { kind: 'undo', taskId: 'b', taskTitle: 'B', note: 'n', n: 'two' },
        }),
        [COMPLETION_DIGEST_HIGH_WATER_KEY]: '4',
      });
      const { map, highWater } = await readNumberedCompletionDigest(store);
      expect(highWater).toBe(4);
      expect(map.a!.n).toBe(1);
      expect(map.b!.n).toBe(5);

      const empty = fakeStore({ [COMPLETION_DIGEST_HIGH_WATER_KEY]: '4' });
      expect(await readNumberedCompletionDigest(empty.store)).toEqual({ map: {}, highWater: 0 });
    });

    it('readCompletionDigest keeps a stored n and drops a non-positive-integer one', async () => {
      const { store } = fakeStore({
        [COMPLETION_DIGEST_KEY]: JSON.stringify({
          a: { kind: 'undo', taskId: 'a', taskTitle: 'A', note: 'n', n: 4 },
          b: { kind: 'undo', taskId: 'b', taskTitle: 'B', note: 'n', n: 'two' },
        }),
      });
      const map = await readCompletionDigest(store);
      expect(map.a!.n).toBe(4);
      expect(map.b!.n).toBeUndefined();
    });
  });
});

describe('learning-state per-mailbox keys (#2475, D8)', () => {
  const work = { id: 'work', legacy: true };
  const personal = { id: 'personal', legacy: false };
  const map = { t1: { messageId: 'm1', confidence: 'high', reason: 'r', sentAt: 's', subject: 'x', recipients: ['a@example.com'], taskTitle: 'T' } } as CompletionCandidateMap;

  it('stores the per-mailbox sets and queue under the mailbox keys and keeps the others apart', async () => {
    const { store, values } = fakeStore();
    await writeCompletionCandidates(store, map, work);
    await writeIdSet(store, ASKED_TASK_IDS_KEY, new Set(['t1']), personal);
    expect(values.has('sent_observe.work.completion_candidates')).toBe(true);
    expect(values.has('sent_observe.personal.asked_task_ids')).toBe(true);
    expect(values.has(COMPLETION_CANDIDATES_KEY)).toBe(false);
    expect(await readCompletionCandidates(store, undefined, personal)).toEqual({});
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY, undefined, work))]).toEqual([]);
  });

  it('lets only the migrated mailbox read the global key, and its own key wins once written', async () => {
    const { store } = fakeStore({ [ASKED_TASK_IDS_KEY]: '["g1"]', [COMPLETION_CANDIDATES_KEY]: JSON.stringify(map) });
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY, undefined, work))]).toEqual(['g1']);
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY, undefined, personal))]).toEqual([]);
    expect(Object.keys(await readCompletionCandidates(store, undefined, work))).toEqual(['t1']);
    await writeIdSet(store, ASKED_TASK_IDS_KEY, new Set(), work);
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY, undefined, work))]).toEqual([]);
  });

  it('treats a cleared (migrated) global key as unset', async () => {
    const { store } = fakeStore({ [ASKED_TASK_IDS_KEY]: '' });
    expect([...(await readIdSet(store, ASKED_TASK_IDS_KEY, undefined, work))]).toEqual([]);
  });

  it('keeps the digest, its high-water mark and the voice proposal global whatever the scope', async () => {
    const { store, values } = fakeStore();
    await writeCompletionDigest(store, {});
    await writeDigestHighWater(store, 4);
    await writeVoiceProposal(store, null);
    expect([...values.keys()].sort()).toEqual([COMPLETION_DIGEST_HIGH_WATER_KEY, COMPLETION_DIGEST_KEY, VOICE_PROPOSAL_KEY].sort());
  });
});
