import { describe, it, expect, vi } from 'vitest';
import { ListLearningDigestHandler } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import {
  VOICE_PROPOSAL_KEY,
  COMPLETION_DIGEST_KEY,
  COMPLETION_DIGEST_MAX_AGE_MS,
  LEARNING_STATE_NAMESPACE,
  type CompletionDigestMap,
} from '../../../_shared/learning-state.js';
import type { EntityMemory } from '../../../../src/memory/entity-memory.js';

// Map-backed fake EntityMemory backing ConfigStore.get, same idiom used across the other
// learning-subsystem handler tests (voice-learn, resolve-learning-digest).
function makeMem(): EntityMemory & { __values: Map<string, string> } {
  const values = new Map<string, string>();
  const anchor = {
    id: 'a1',
    label: `config:${LEARNING_STATE_NAMESPACE}`,
    temporal: {
      createdAt: new Date(),
      lastConfirmedAt: new Date(),
      confidence: 0.9,
      decayClass: 'permanent',
      source: 't',
    },
  };
  return {
    __values: values,
    findEntities: vi.fn(async () => (values.size > 0 ? [anchor] : [])),
    getFacts: vi.fn(async () =>
      [...values.entries()].map(([key, value]) => ({
        id: key,
        label: key,
        properties: { key, value, namespace: LEARNING_STATE_NAMESPACE },
        temporal: {
          createdAt: new Date(),
          lastConfirmedAt: new Date(),
          confidence: 0.9,
          decayClass: 'permanent',
          source: 't',
        },
      })),
    ),
    storeFact: vi.fn(async (p: { label: string; properties?: Record<string, unknown> }) => {
      values.set(p.label, String(p.properties?.value ?? ''));
      return { stored: true, action: 'created' };
    }),
    createEntity: vi.fn(async () => ({ entity: anchor, created: false })),
  } as unknown as EntityMemory & { __values: Map<string, string> };
}

describe('ListLearningDigestHandler', () => {
  it('returns empty message when no items', async () => {
    const ctx = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { sections_markdown: string; message?: string } }).data;
    expect(data.sections_markdown).toBe('');
    expect(data.message).toContain('No pending');
  });

  it('renders both sections when items exist', async () => {
    const mem = makeMem();
    mem.__values.set(
      VOICE_PROPOSAL_KEY,
      JSON.stringify({
        status: 'pending',
        generatedAt: '2026-07-16T00:00:00.000Z',
        edits: [{ current: null, proposed: '- Dry humour.', evidence: 'Case 1' }],
      }),
    );
    const digestMap: CompletionDigestMap = {
      t1: { kind: 'undo', taskId: 't1', taskTitle: 'Follow up', note: 'Marked done. Undo?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const ctx = {
      entityMemory: mem,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { sections_markdown: string; voice_edits: unknown[] | null } }).data;
    expect(data.voice_edits).toEqual([{ current: null, proposed: '- Dry humour.', evidence: 'Case 1' }]);
    expect(data.sections_markdown).toContain('### Proposed writing-voice update');
    expect(data.sections_markdown).toContain('1. New rule: - Dry humour.');
    expect(data.sections_markdown).toContain('### Task completion from sent mail');
    // Legacy entries with no stored number render with a deterministic one (#2159 Phase 3):
    // the principal replies by number, not task id.
    expect(data.sections_markdown).toContain('1. Marked done. Undo? Reply `undo task 1` or `dismiss task 1`.');
  });

  it('lists a change-undo line with undo and a fact-conflict line with dismiss only (#2960)', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      a: {
        kind: 'change-undo', taskId: 'a', taskTitle: 'A', n: 1, createdAt: new Date().toISOString(),
        note: 'Updated *A* from your sent mail: moved the due date. Undo restores the previous version.',
        before: { status: 'open', description: 'D', dueAt: null, wakeAt: null },
        after: { dueAt: '2027-01-05T17:00:00.000Z' },
      },
      'fact-conflict:n1:email': {
        kind: 'fact-conflict', taskId: 'fact-conflict:n1:email', taskTitle: 'Email', n: 2, createdAt: new Date().toISOString(),
        note: 'Your sent mail disagrees with a stored fact.',
      },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const ctx = {
      entityMemory: mem,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    const md = (result as { data: { sections_markdown: string } }).data.sections_markdown;
    expect(md).toContain('moved the due date. Undo restores the previous version. Reply `undo task 1` or `dismiss task 1`.');
    expect(md).toContain('2. Your sent mail disagrees with a stored fact. Reply `dismiss task 2`.');
  });

  it('returns n for each completion item, keeping stored numbers and numbering legacy ones above them', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      a: { kind: 'confirm', taskId: 'a', taskTitle: 'A', note: 'Did A?', n: 3, createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
      b: { kind: 'undo', taskId: 'b', taskTitle: 'B', note: 'Did B?', createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString() },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const ctx = {
      entityMemory: mem,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    const data = (result as { data: { completion_items: Array<{ taskId: string; n: number }> } }).data;
    expect(data.completion_items.map((i) => [i.taskId, i.n])).toEqual([['a', 3], ['b', 4]]);
    // A read does not write: the legacy number is derived, not persisted, until the next write.
    expect(JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual(digestMap);
  });

  it('omits the task-completion section once the only item is past the 90-day backstop', async () => {
    const mem = makeMem();
    const taskId = '469a6706-36d9-4c31-acdd-76814b615a89';
    const digestMap: CompletionDigestMap = {
      [taskId]: {
        kind: 'undo',
        taskId,
        taskTitle: 'Answer fence ownership question',
        note: 'Marked done. Undo?',
        createdAt: new Date(Date.now() - COMPLETION_DIGEST_MAX_AGE_MS - 60_000).toISOString(),
      },
      young: {
        kind: 'confirm',
        taskId: 'young',
        taskTitle: 'Still pending',
        note: 'Did emailing complete it?',
        createdAt: new Date().toISOString(),
      },
    };
    const ctx = {
      entityMemory: mem,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;

    const expiredOnly = { [taskId]: digestMap[taskId]! };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(expiredOnly));
    const empty = await new ListLearningDigestHandler().execute(ctx);
    expect(empty.success).toBe(true);
    const emptyData = (empty as { data: { sections_markdown: string; message?: string } }).data;
    expect(emptyData.sections_markdown).not.toContain('### Task completion from sent mail');
    expect(emptyData.message).toContain('No pending');
    // View-only: the aged item stays in config. This tool does not write.
    expect(mem.storeFact).not.toHaveBeenCalled();
    expect(JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual(expiredOnly);

    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const mixed = await new ListLearningDigestHandler().execute(ctx);
    expect(mixed.success).toBe(true);
    const mixedData = (mixed as { data: { sections_markdown: string } }).data;
    expect(mixedData.sections_markdown).toContain('### Task completion from sent mail');
    // The aged-out item was numbered 1 before it was hidden, so the survivor keeps 2 and the
    // number the principal saw does not shift when a sibling expires.
    expect(mixedData.sections_markdown).toContain('`confirm task 2`');
    expect(mixedData.sections_markdown).not.toContain(taskId);
    expect(JSON.parse(mem.__values.get(COMPLETION_DIGEST_KEY)!)).toEqual(digestMap);
    expect(mem.storeFact).not.toHaveBeenCalled();
  });

  it('does not render the voice section when entityMemory is unavailable', async () => {
    const ctx = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { sections_markdown: string; voice_edits: unknown[] | null } }).data;
    // Without entityMemory neither the voice proposal nor the completion digest (both now
    // config-store values, #1438) can be read, so both sections are omitted.
    expect(data.voice_edits).toBeNull();
    expect(data.sections_markdown).not.toContain('### Proposed writing-voice update');
    expect(data.sections_markdown).not.toContain('### Task completion from sent mail');
  });

  it('renders the completion section from config even with no pending voice proposal', async () => {
    const mem = makeMem();
    const digestMap: CompletionDigestMap = {
      t2: { kind: 'confirm', taskId: 't2', taskTitle: 'Plan AGM', note: 'Did emailing complete it?' },
    };
    mem.__values.set(COMPLETION_DIGEST_KEY, JSON.stringify(digestMap));
    const ctx = {
      entityMemory: mem,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ToolContext;
    const result = await new ListLearningDigestHandler().execute(ctx);
    expect(result.success).toBe(true);
    const data = (result as { data: { sections_markdown: string; voice_edits: unknown[] | null } }).data;
    expect(data.voice_edits).toBeNull();
    expect(data.sections_markdown).not.toContain('### Proposed writing-voice update');
    expect(data.sections_markdown).toContain('### Task completion from sent mail');
    expect(data.sections_markdown).toContain('`confirm task 1`');
  });
});
