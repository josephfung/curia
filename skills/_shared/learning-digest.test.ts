import { describe, it, expect } from 'vitest';
import {
  renderVoiceGuideSection,
  renderCompletionSection,
  buildVoiceProposalNotification,
  buildCompletionDigestNotification,
  composeChangeNote,
} from './learning-digest.js';
import type { CompletionDigestItem } from './learning-state.js';

const COMPLETION_ITEMS: CompletionDigestItem[] = [
  {
    kind: 'undo',
    taskId: 'aaa',
    taskTitle: 'Follow up with John',
    note: 'Marked *Follow up with John* done — you emailed john@example.com. Undo?',
  },
  {
    kind: 'confirm',
    taskId: 'bbb',
    taskTitle: 'Plan AGM',
    note: 'Did emailing board@example.com complete *Plan AGM*?',
  },
];

describe('learning digest renderers', () => {
  it('renders the guide section only when present', () => {
    expect(renderVoiceGuideSection(null)).toBe('');
    expect(renderVoiceGuideSection([])).toBe('');
    expect(
      renderVoiceGuideSection([{ current: null, proposed: '- Writes short.', evidence: 'Case 1' }]),
    ).toContain('### Proposed writing-voice update');
  });

  it('renders completion section only when items exist (snapshot)', () => {
    expect(renderCompletionSection([])).toBe('');
    expect(renderCompletionSection(COMPLETION_ITEMS)).toMatchInlineSnapshot(`
      "### Task completion from sent mail

      1. Marked *Follow up with John* done — you emailed john@example.com. Undo? Reply \`undo completion aaa\` or \`dismiss completion aaa\`.
      2. Did emailing board@example.com complete *Plan AGM*? Reply \`confirm completion bbb\` or \`dismiss completion bbb\`.
      "
    `);
  });
});

describe('numbered completion items (#2159 Phase 3)', () => {
  it('renders the stored number and number-based reply commands', () => {
    const items: CompletionDigestItem[] = [
      { ...COMPLETION_ITEMS[0]!, n: 1 },
      { ...COMPLETION_ITEMS[1]!, n: 2 },
    ];
    const out = renderCompletionSection(items);
    // "task N", not a bare number: approvals answer "approve 3" / "dismiss 3", and a learning item's
    // command must never be readable as one (review fix F3).
    expect(out).toContain('2. Did emailing board@example.com complete *Plan AGM*? Reply `confirm task 2` or `dismiss task 2`.');
    expect(out).toContain('1. Marked *Follow up with John* done — you emailed john@example.com. Undo? Reply `undo task 1` or `dismiss task 1`.');
    // The task id is no longer shown once an item has a number.
    expect(out).not.toContain('aaa');
    expect(out).not.toContain('bbb');
  });

  it('shows the item number, not the list position, when numbers are not contiguous', () => {
    const out = renderCompletionSection([{ ...COMPLETION_ITEMS[1]!, n: 7 }]);
    expect(out).toContain('7. Did emailing');
    expect(out).toContain('`confirm task 7`');
  });

  it('the notification body carries the number-based commands', () => {
    const { body } = buildCompletionDigestNotification([{ ...COMPLETION_ITEMS[0]!, n: 3 }]);
    expect(body).toContain('Reply `undo task 3` or `dismiss task 3`.');
  });
});

describe('change-undo and fact-conflict items (#2960)', () => {
  const base = { taskId: 'ccc', taskTitle: 'Send quote', n: 5 };
  it('offers undo and dismiss for a change-undo item, and only dismiss for a fact-conflict item', () => {
    const out = renderCompletionSection([
      { ...base, kind: 'change-undo', note: 'Updated *Send quote*.' },
      { ...base, kind: 'fact-conflict', n: 6, note: 'Your sent mail disagrees with a stored fact.' },
    ]);
    expect(out).toContain('5. Updated *Send quote*. Reply `undo task 5` or `dismiss task 5`.');
    expect(out).toContain('6. Your sent mail disagrees with a stored fact. Reply `dismiss task 6`.');
    expect(out).not.toContain('confirm task');
  });
});

describe('event-driven learning notification bodies (#1466)', () => {
  it('voice proposal notification shows each edit before → after and the approve/dismiss reply commands', () => {
    const { subject, body } = buildVoiceProposalNotification([
      { current: '- Signs off "Best regards".', proposed: '- Signs off "Thanks".', evidence: 'Cases 1-3' },
      { current: null, proposed: '- Dry humour.', evidence: 'Case 4' },
    ]);
    expect(subject).toBe('Writing-voice guide update to review');
    expect(body).toContain('2 changes');
    // Each edit is shown, not a whole guide...
    expect(body).toContain('1. Before: - Signs off "Best regards".');
    expect(body).toContain('After: - Signs off "Thanks".');
    expect(body).toContain('Why: Cases 1-3');
    expect(body).toContain('2. New rule: - Dry humour.');
    // ...along with the section heading and the reply instructions the CEO acts on.
    expect(body).toContain('### Proposed writing-voice update');
    expect(body).toContain('Reply `approve voice` or `dismiss voice`.');
  });

  it('completion notification inlines each undo/confirm item with its reply commands and pluralizes the subject', () => {
    const { subject, body } = buildCompletionDigestNotification(COMPLETION_ITEMS);
    expect(subject).toBe('2 task updates from your sent mail');
    expect(body).toContain('### Task completion from sent mail');
    // Undo items offer leave-it-done as well as undo; confirm items are unchanged (#1936).
    expect(body).toContain('Reply `undo completion aaa` or `dismiss completion aaa`.');
    expect(body).toContain('Reply `confirm completion bbb` or `dismiss completion bbb`.');
  });

  it('completion notification subject is singular for one item', () => {
    const { subject } = buildCompletionDigestNotification([COMPLETION_ITEMS[0]!]);
    expect(subject).toBe('1 task update from your sent mail');
  });

  it('composeChangeNote names what changed, the dates, and that undo restores it', () => {
    const note = composeChangeNote({
      taskTitle: 'Review',
      before: { status: 'open', description: 'a', dueAt: '2026-12-15T17:00:00.000Z', wakeAt: null },
      after: { dueAt: '2026-12-20T17:00:00.000Z', description: 'b' },
      sentAt: '2026-12-09T15:00:00.000Z',
    });
    expect(note).toBe('Updated *Review* from your sent mail (2026-12-09): moved the due date from 2026-12-15 to 2026-12-20; reworded the description. Undo restores the previous version.');
    expect(composeChangeNote({ taskTitle: 'T', before: { status: 'open', description: null, dueAt: null, wakeAt: null }, after: { status: 'cancelled' }, sentAt: '' }))
      .toBe('Updated *T* from your sent mail: cancelled it. Undo restores the previous version.');
  });

  // S: a due date late in the evening in Toronto is the next day in UTC.
  it('composeChangeNote gives dates as the principal\'s local days', () => {
    const note = composeChangeNote({
      taskTitle: 'Review',
      before: { status: 'open', description: null, dueAt: '2026-12-16T03:00:00.000Z', wakeAt: null },
      after: { dueAt: '2026-12-21T03:00:00.000Z' },
      sentAt: '2026-12-10T02:00:00.000Z',
      timezone: 'America/Toronto',
    });
    expect(note).toBe('Updated *Review* from your sent mail (2026-12-09): moved the due date from 2026-12-15 to 2026-12-20. Undo restores the previous version.');
  });
});
