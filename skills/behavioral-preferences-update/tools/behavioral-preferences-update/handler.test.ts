// handler.test.ts — behavioral-preferences-update skill
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BehavioralPreferencesUpdateHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { OfficeIdentity } from '../../../../src/identity/types.js';

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    input: {},
    log: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    caller: { role: 'principal', contactId: 'contact-123' },
    ...overrides,
  } as unknown as ToolContext;
}

const BASE_IDENTITY: OfficeIdentity = {
  assistant: { name: 'Curia', title: 'Chief of Staff', emailSignature: '' },
  tone: { style: 'Professional.', verbosity: 50 },
  behavioralPreferences: ['Be concise', 'Prioritize signal over noise'],
  constraints: [],
};

function makeOfficeIdentityService(identity: OfficeIdentity = BASE_IDENTITY) {
  // Clone so tests don't share mutable state.
  const state: OfficeIdentity = {
    ...identity,
    behavioralPreferences: [...identity.behavioralPreferences],
  };
  return {
    get: vi.fn((): OfficeIdentity => ({ ...state, behavioralPreferences: [...state.behavioralPreferences] })),
    update: vi.fn(async (config: OfficeIdentity, _changedBy: string, _note?: string) => {
      state.behavioralPreferences = [...config.behavioralPreferences];
    }),
  };
}

describe('BehavioralPreferencesUpdateHandler', () => {
  let handler: BehavioralPreferencesUpdateHandler;

  beforeEach(() => {
    handler = new BehavioralPreferencesUpdateHandler();
  });

  it('append adds new entries to existing preferences', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Reply within 24h'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as { preferences: string[]; summary: string; changes: string };
    expect(data.preferences).toEqual([
      'Be concise',
      'Prioritize signal over noise',
      'Reply within 24h',
    ]);
    expect(service.update).toHaveBeenCalledOnce();
  });

  it('append is idempotent — entries already present are not duplicated', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Be concise'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as { preferences: string[] };
    // 'Be concise' was already present — list length must not grow.
    expect(data.preferences).toEqual(['Be concise', 'Prioritize signal over noise']);
    // No DB write when nothing changed.
    expect(service.update).not.toHaveBeenCalled();
  });

  it('replace overwrites the entire list', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'replace', entries: ['New preference only'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as { preferences: string[] };
    expect(data.preferences).toEqual(['New preference only']);
    expect(service.update).toHaveBeenCalledOnce();
  });

  it('a save returns a read-back step quoting the saved entries as a statement (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Reply within 24h'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as { next_step: string };
    expect(data.next_step).toContain(
      'Tell the principal what you saved, word for word, as a statement (not a question): "Reply within 24h".',
    );
    // On a shared thread the read-back goes to the principal alone, so saved rules don't leak.
    expect(data.next_step).toContain('send it to the principal alone, not in the shared reply');
  });

  it('append with replaces removes the superseded entry and names it in the read-back (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Be concise: two lines at most'], replaces: ['Be concise'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as { preferences: string[]; changes: string; next_step: string };
    expect(data.preferences).toEqual(['Prioritize signal over noise', 'Be concise: two lines at most']);
    expect(data.changes).toContain('removed "Be concise"');
    expect(data.next_step).toContain('It replaces "Be concise".');
    expect(service.update).toHaveBeenCalledOnce();
  });

  it('append with replaces naming an entry that is not saved changes nothing (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Be brief'], replaces: ['Be concise.'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain('"Be concise."');
    expect(result.error).toContain('Saved entries: "Be concise", "Prioritize signal over noise"');
    expect(service.update).not.toHaveBeenCalled();
  });

  it('a repeat of a committed replacement is refused with the saved list, and writes nothing more (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const input = { operation: 'append', entries: ['Be concise: two lines at most'], replaces: ['Be concise'] };
    const svc = service as unknown as ToolContext['officeIdentityService'];

    await handler.execute(makeContext({ officeIdentityService: svc, input }));
    const retry = await handler.execute(makeContext({ officeIdentityService: svc, input }));

    expect(retry.success).toBe(false);
    if (retry.success) return;
    expect(retry.error).toContain('Saved entries: "Prioritize signal over noise", "Be concise: two lines at most"');
    expect(service.update).toHaveBeenCalledOnce();
  });

  it('a replaces list that is only partly gone is refused, not taken as a retry (#2883)', async () => {
    const service = makeOfficeIdentityService({
      ...BASE_IDENTITY,
      behavioralPreferences: ['Old sales', 'New sales'],
    });
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['New sales'], replaces: ['Old sales', 'Old coffee'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain('"Old coffee"');
    expect(service.update).not.toHaveBeenCalled();
  });

  it('a paraphrased replaces beside the saved old entry is refused, never a clean success (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: ['Prioritize signal over noise'], replaces: ['Be concise.'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain('"Be concise."');
    expect(result.error).toContain('Saved entries: "Be concise"');
    expect(service.update).not.toHaveBeenCalled();
  });

  it.each([
    ['append', ['  ']],
    ['append', ['Real one', '']],
    ['replace', ['\n']],
  ])('%s with blank entries %j is refused before anything is removed (#2883)', async (operation, entries) => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation, entries, ...(operation === 'append' ? { replaces: ['Be concise'] } : {}) },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect(service.update).not.toHaveBeenCalled();
  });

  it('replaces is refused with operation replace (#2883)', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'replace', entries: ['Only this'], replaces: ['Be concise'] },
    });

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect(service.update).not.toHaveBeenCalled();
  });

  it('returns failure when officeIdentityService is absent', async () => {
    const ctx = makeContext({ input: { operation: 'append', entries: ['x'] } });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
  });

  it('returns failure for an unrecognised operation', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'upsert', entries: ['x'] },
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
  });

  it('returns failure for an empty entries array', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: [] },
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
  });

  it('returns failure for a non-array entries value', async () => {
    const service = makeOfficeIdentityService();
    const ctx = makeContext({
      officeIdentityService: service as unknown as ToolContext['officeIdentityService'],
      input: { operation: 'append', entries: 'not-an-array' },
    });
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
  });

  it('manifest is elevated and callable only by the coordinator (#2700)', () => {
    // Preferences land in every agent's system prompt and in voice, so a non-principal turn
    // (an inbound email, a wake) must not reach it.
    const manifest = JSON.parse(
      readFileSync(new URL('./tool.json', import.meta.url), 'utf8'),
    ) as { sensitivity: string; allowed_callers: string[] };
    expect(manifest.sensitivity).toBe('elevated');
    expect(manifest.allowed_callers).toEqual(['coordinator']);
  });
});
