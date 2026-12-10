import { describe, it, expect } from 'vitest';
import {
  capTurnActionLines,
  carryForwardActionLines,
  expandTurnActions,
  sanitizeActionText,
  SUMMARY_ACTIONS_HEADER,
  turnActionsHeader,
  TURN_ACTIONS_MAX_LINES,
} from '../../../src/memory/turn-actions.js';
import { WorkingMemory } from '../../../src/memory/working-memory.js';

describe('turn action records (#2914)', () => {
  it('sanitizes a line to one bounded line of text', () => {
    expect(sanitizeActionText('created task\n"a"\t\u0007 x')).toBe('created task "a" x');
    const long = sanitizeActionText('x'.repeat(500), 20);
    expect(long).toHaveLength(20);
    expect(long.endsWith('…')).toBe(true);
  });

  it('cuts on a code-point boundary and replaces a lone surrogate', () => {
    // The emoji straddles the cap: it is dropped whole, never split into a lone surrogate.
    // The cap counts UTF-16 units, as String#length does: an emoji takes two.
    expect(sanitizeActionText(`${'a'.repeat(8)}😀bbb`, 11)).toBe(`${'a'.repeat(8)}😀…`);
    expect(sanitizeActionText(`${'a'.repeat(9)}😀bbb`, 11)).toBe(`${'a'.repeat(9)}…`);
    for (let n = 0; n < 12; n += 1) {
      expect(sanitizeActionText(`${'a'.repeat(n)}${'😀'.repeat(8)}`, 11).length).toBeLessThanOrEqual(11);
    }
    const split = sanitizeActionText(`${'a'.repeat(10)}😀bbb`, 11);
    expect(split).toBe(`${'a'.repeat(10)}…`);
    expect(sanitizeActionText('x\ud83dy')).toBe('x�y');
    expect(JSON.stringify(split)).not.toMatch(/\\ud[89ab]/i);
  });

  it('keeps a turn at or under the cap as is', () => {
    const lines = Array.from({ length: TURN_ACTIONS_MAX_LINES }, (_, i) => `action ${i}`);
    expect(capTurnActionLines(lines)).toEqual(lines);
    expect(capTurnActionLines([])).toEqual([]);
  });

  it('folds lines past the cap into one "and N more" line', () => {
    const lines = Array.from({ length: TURN_ACTIONS_MAX_LINES + 3 }, (_, i) => `action ${i}`);
    const capped = capTurnActionLines(lines);
    expect(capped).toHaveLength(TURN_ACTIONS_MAX_LINES + 1);
    expect(capped.at(-1)).toBe('and 3 more action(s) not listed');
  });

  it('carries forward the most recent lines across summarized rows, without overflow lines', () => {
    const carried = carryForwardActionLines(
      [['a1', 'and 2 more action(s) not listed'], null, undefined, ['b1', 'b2'], ['c1']],
      3,
    );
    expect(carried).toEqual(['b1', 'b2', 'c1']);
  });

  it('shows a turn\'s actions as a system row right after it, and a summary\'s with its own header', () => {
    const expanded = expandTurnActions([
      { role: 'system', content: '[Conversation summary]\nearlier', actions: ['created task t0 "Old"'] },
      { role: 'user', content: 'I will share the drive later' },
      { role: 'assistant', content: 'I\'ll check back this afternoon.', actions: ['created task t1 "Follow up"'] },
      { role: 'user', content: 'Thanks!' },
    ]);
    expect(expanded.map(t => t.role)).toEqual(['system', 'system', 'user', 'assistant', 'system', 'user']);
    expect(expanded[1]!.content).toBe(`${SUMMARY_ACTIONS_HEADER}\n- created task t0 "Old"`);
    expect(expanded[4]!.content).toBe(`${turnActionsHeader('I\'ll check back this afternoon.')}\n- created task t1 "Follow up"`);
    // The header names its reply, so it still reads right where a provider moves system rows.
    expect(expanded[4]!.content).toContain('the reply starting "I\'ll check back this afternoon."');
    // The reply text itself is untouched: the record is never part of what was said.
    expect(expanded[3]!.content).toBe('I\'ll check back this afternoon.');
  });

  it('getHistory expands stored actions, and raw history keeps them on the turn', async () => {
    const memory = WorkingMemory.createInMemory();
    await memory.addTurn('c1', 'coordinator', { role: 'user', content: 'hi' });
    await memory.addTurn('c1', 'coordinator', { role: 'assistant', content: 'done', actions: ['created task t1 "X"'] });
    await memory.addTurn('c1', 'coordinator', { role: 'assistant', content: 'nothing', actions: [] });

    const history = await memory.getHistory('c1', 'coordinator');
    expect(history.map(t => t.role)).toEqual(['user', 'assistant', 'system', 'assistant']);
    expect(history[2]!.content).toContain('- created task t1 "X"');

    const raw = await memory.getHistory('c1', 'coordinator', { raw: true });
    expect(raw).toHaveLength(3);
    expect(raw[1]!.actions).toEqual(['created task t1 "X"']);
    expect(raw[2]!.actions).toBeUndefined();
  });
});
