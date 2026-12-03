import { describe, it, expect } from 'vitest';
import {
  applyVoiceGuideEdits,
  parseVoiceGuideEdits,
  renderVoiceGuideEdits,
  toVoiceGuideEdit,
  type VoiceGuideEdit,
} from '../../../src/writing-style/voice-guide-edits.js';

const GUIDE = '- Writes short.\n- Signs off "Best regards".\n- Never uses emoji.';

describe('parseVoiceGuideEdits', () => {
  it('parses a fenced edit list and normalizes empty strings to null', () => {
    const raw = '```json\n{"edits":[{"current":"","proposed":"- Dry humour.","evidence":"Case 1"}]}\n```';
    expect(parseVoiceGuideEdits(raw)).toEqual([{ current: null, proposed: '- Dry humour.', evidence: 'Case 1' }]);
  });

  it('accepts an empty list (nothing to change)', () => {
    expect(parseVoiceGuideEdits('{"edits": []}')).toEqual([]);
  });

  it('drops an edit that keeps the wording', () => {
    expect(parseVoiceGuideEdits('{"edits":[{"current":"- a","proposed":"- a","evidence":"x"}]}')).toEqual([]);
  });

  it('drops a spacing-only edit and applying one never removes the rule', () => {
    const raw = '{"edits":[{"current":"- Signs off  \\"Thanks\\".","proposed":"- Signs off \\"Thanks\\".","evidence":"x"}]}';
    expect(parseVoiceGuideEdits(raw)).toEqual([]);
    const g = '- Signs off  "Thanks".';
    const r = applyVoiceGuideEdits(g, [
      { current: '- Signs off  "Thanks".', proposed: '- Signs off "Thanks".', evidence: 'x' },
    ]);
    expect(r.guide).toBe('- Signs off "Thanks".');
  });

  it('rejects blank evidence and edits chained on an earlier edit', () => {
    expect(parseVoiceGuideEdits('{"edits":[{"current":"- a","proposed":null,"evidence":"  "}]}')).toBeNull();
    expect(
      parseVoiceGuideEdits(
        '{"edits":[{"current":"- a","proposed":"- b","evidence":"x"},{"current":"- b","proposed":"- c","evidence":"x"}]}',
      ),
    ).toBeNull();
    expect(
      parseVoiceGuideEdits(
        '{"edits":[{"current":null,"proposed":"- b","evidence":"x"},{"current":"- b","proposed":null,"evidence":"x"}]}',
      ),
    ).toBeNull();
  });

  it('returns null for prose, a missing edits array, or any malformed entry', () => {
    expect(parseVoiceGuideEdits('- Writes short.')).toBeNull();
    expect(parseVoiceGuideEdits('{"guide":"- Writes short."}')).toBeNull();
    expect(parseVoiceGuideEdits('{"edits":[{"current":null,"proposed":null,"evidence":"x"}]}')).toBeNull();
    expect(parseVoiceGuideEdits('{"edits":[{"current":null,"proposed":"- a"}]}')).toBeNull();
    expect(parseVoiceGuideEdits('{"edits":[{"current":3,"proposed":"- a","evidence":"x"}]}')).toBeNull();
    // Multi-line values could pass extra lines off as part of the notification.
    expect(parseVoiceGuideEdits('{"edits":[{"current":null,"proposed":"- a\\nWhy: b","evidence":"x"}]}')).toBeNull();
  });

  it('rejects an edit with an omitted current or proposed key instead of reading it as add/remove', () => {
    expect(parseVoiceGuideEdits('{"edits":[{"current":"- a","evidence":"x"}]}')).toBeNull();
    expect(parseVoiceGuideEdits('{"edits":[{"proposed":"- a","evidence":"x"}]}')).toBeNull();
  });

  it('accepts angle brackets and ampersands, rendering them as literal text', () => {
    const edits = parseVoiceGuideEdits(
      '{"edits":[{"current":"- Use -> for steps","proposed":"- Use <b>&nbsp; for steps","evidence":"x<br>y"}]}',
    );
    expect(edits).toEqual([
      { current: '- Use -> for steps', proposed: '- Use <b>&nbsp; for steps', evidence: 'x<br>y' },
    ]);
    const out = renderVoiceGuideEdits(edits!);
    expect(out).toContain('Before: - Use -&gt; for steps');
    expect(out).toContain('After: - Use &lt;b&gt;&amp;nbsp; for steps');
    expect(out).not.toMatch(/<|>/);
  });

  it('matches a rule with a non-breaking space against itself, so a replay finds it', () => {
    const rule = '- Keep it short';
    const r = applyVoiceGuideEdits(`- a\n${rule}`, [{ current: null, proposed: rule, evidence: 'x' }]);
    expect(r.alreadyApplied).toHaveLength(1);
    expect(r.guide).toBe(`- a\n${rule}`);
    const q = applyVoiceGuideEdits(`- a\n${rule}`, [{ current: '- Keep it short', proposed: null, evidence: 'x' }]);
    expect(q.applied).toHaveLength(1);
  });
});

describe('toVoiceGuideEdit', () => {
  it('rejects non-objects', () => {
    expect(toVoiceGuideEdit('x')).toBeNull();
    expect(toVoiceGuideEdit([])).toBeNull();
  });
});

describe('applyVoiceGuideEdits', () => {
  const edit = (current: string | null, proposed: string | null): VoiceGuideEdit => ({ current, proposed, evidence: 'e' });

  it('replaces, removes whole lines and appends, leaving other text unchanged', () => {
    const r = applyVoiceGuideEdits(GUIDE, [
      edit('- Signs off "Best regards".', '- Signs off "Thanks".'),
      edit('- Writes short.', null),
      edit(null, '- Dry humour.'),
    ]);
    expect(r.guide).toBe('- Signs off "Thanks".\n- Never uses emoji.\n- Dry humour.');
    expect(r.applied).toHaveLength(3);
    expect(r.unmatched).toEqual([]);
  });

  it('does not match part of a line', () => {
    const guide = '- Avoid exclamation marks in subject lines\n- Do not cc the board.';
    const r = applyVoiceGuideEdits(guide, [edit('- Avoid exclamation marks', '- x'), edit('not', null)]);
    expect(r.unmatched.map((u) => u.reason)).toEqual(['not-found']);
    // A removal whose whole line is absent already holds; approval accepts that only on a retry.
    expect(r.alreadyApplied).toHaveLength(1);
    expect(r.guide).toBe(guide);
  });

  it('removing the last line drops its newline too', () => {
    expect(applyVoiceGuideEdits(GUIDE, [edit('- Never uses emoji.', null)]).guide).toBe(
      '- Writes short.\n- Signs off "Best regards".',
    );
  });

  it('starts an empty guide with a new rule', () => {
    expect(applyVoiceGuideEdits('', [edit(null, '- Writes short.')]).guide).toBe('- Writes short.');
  });

  it('reports not-found and ambiguous edits without applying them', () => {
    const missing = edit('- Uses bullet lists.', '- x');
    const r = applyVoiceGuideEdits('- Writes plainly.\n- Writes plainly.', [missing, edit('- Writes plainly.', '- x')]);
    expect(r.unmatched).toEqual([
      { edit: missing, reason: 'not-found' },
      { edit: r.unmatched[1]!.edit, reason: 'ambiguous' },
    ]);
    expect(r.guide).toBe('- Writes plainly.\n- Writes plainly.');
  });

  it('treats edits the guide already reflects as already applied', () => {
    const r = applyVoiceGuideEdits(GUIDE, [
      edit(null, '- Writes short.'),
      edit('- Signs off "Cheers".', '- Signs off "Best regards".'),
      edit('- Uses bullet lists.', null),
    ]);
    expect(r.alreadyApplied).toHaveLength(3);
    expect(r.applied).toEqual([]);
    expect(r.guide).toBe(GUIDE);
  });

  it('re-applying an edit that extends a rule does not extend it again', () => {
    const extend = edit('- Signs off with Thanks', '- Signs off with Thanks or Cheers');
    const once = applyVoiceGuideEdits('- Signs off with Thanks\n- No emoji.', [extend]);
    expect(once.guide).toBe('- Signs off with Thanks or Cheers\n- No emoji.');
    const twice = applyVoiceGuideEdits(once.guide, [extend]);
    expect(twice.guide).toBe(once.guide);
    expect(twice.alreadyApplied).toEqual([extend]);
  });

  it('a new rule found only inside a longer rule is still added', () => {
    const r = applyVoiceGuideEdits('- Be brief with the board.', [edit(null, '- Be brief')]);
    expect(r.applied).toHaveLength(1);
    expect(r.guide).toBe('- Be brief with the board.\n- Be brief');
  });

  it('matches across spacing differences and leading indentation', () => {
    const r = applyVoiceGuideEdits('  - Signs off   "Best regards".', [edit('- Signs off "Best regards".', '- Signs off "Thanks".')]);
    expect(r.guide).toBe('  - Signs off "Thanks".');
  });

  it('never matches across a line break, so one edit cannot replace several lines', () => {
    const guide = '- Be brief.\n- End with Thanks.';
    const r = applyVoiceGuideEdits(guide, [edit('- Be brief. - End with Thanks.', '- x'), edit('- Be brief.\n- End with Thanks.', '- x')]);
    expect(r.unmatched.map((u) => u.reason)).toEqual(['not-found', 'not-found']);
    expect(r.guide).toBe(guide);
  });

  it('a replacement whose new line already exists removes the old line instead of duplicating', () => {
    const r = applyVoiceGuideEdits('- A.\n- B.', [edit('- A.', '- B.')]);
    expect(r.guide).toBe('- B.');
    const retry = applyVoiceGuideEdits(r.guide, [edit('- A.', '- B.')]);
    expect(retry.alreadyApplied).toHaveLength(1);
    expect(retry.guide).toBe('- B.');
  });

  it('recognises a retried set whose edits depend on each other in reverse order', () => {
    const edits = [edit('- B.', '- C.'), edit('- A.', '- B.')];
    const first = applyVoiceGuideEdits('- A.\n- B.', edits);
    expect(first.guide).toBe('- B.\n- C.');
    const retry = applyVoiceGuideEdits(first.guide, edits);
    expect(retry.unmatched).toEqual([]);
    expect(retry.applied).toEqual([]);
    expect(retry.alreadyApplied).toEqual(edits);
    expect(retry.guide).toBe(first.guide);
  });

  it('keeps independent pairs sharing a line working, and replays them as done', () => {
    const edits = [edit('- X.', '- Y.'), edit('- Z.', '- X.')];
    const first = applyVoiceGuideEdits('- X.\n- Z.', edits);
    expect(first.guide).toBe('- Y.\n- X.');
    const retry = applyVoiceGuideEdits(first.guide, edits);
    expect(retry.unmatched).toEqual([]);
    expect(retry.guide).toBe(first.guide);
  });

  it('treats regex characters in current text literally', () => {
    const r = applyVoiceGuideEdits('- Uses (rarely) emoji?', [edit('- Uses (rarely) emoji?', '- No emoji.')]);
    expect(r.guide).toBe('- No emoji.');
  });
});

describe('renderVoiceGuideEdits', () => {
  it('numbers each edit and shows before → after, additions, removals and evidence', () => {
    const out = renderVoiceGuideEdits([
      { current: '- a', proposed: '- b', evidence: 'Case 1' },
      { current: null, proposed: '- c', evidence: 'Case 2' },
      { current: '- d', proposed: null, evidence: '' },
    ]);
    expect(out).toBe(
      [
        '1. Before: - a',
        '   After: - b',
        '   Why: Case 1',
        '2. New rule: - c',
        '   Why: Case 2',
        '3. Remove: - d',
      ].join('\n'),
    );
  });

  it('escapes Markdown so the email shows the literal text', () => {
    const out = renderVoiceGuideEdits([{ current: null, proposed: '- see ![alt](u) *x*', evidence: 'a_b' }]);
    expect(out).toBe('1. New rule: - see \\!\\[alt\\]\\(u\\) \\*x\\*\n   Why: a\\_b');
  });
});
