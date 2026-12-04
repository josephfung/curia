import { describe, it, expect } from 'vitest';
import { buildVoiceGuideEditsPrompt, parsePendingDiffs, parseRecipientNotes } from './voice-learn-logic.js';

const SAMPLE_DIFFS = `
# Pending voice diffs

## Diff — draft d1 ↔ sent m1

- thread_id: t1
- confidence: high
- sent_at: 2026-07-01T12:00:00.000Z
- subject: Hello
- recipients: alice@example.com

### Draft

Hi Alice, Best regards

### Sent

Hi Alice, Thanks

---

## Diff — draft d2 ↔ sent m2

- thread_id: t2
- confidence: high
- sent_at: 2026-07-02T12:00:00.000Z
- subject: Hello
- recipients: bob@example.com

### Draft

Hello Bob, Best regards

### Sent

Hello Bob, Thanks

---

## Diff — draft d3 ↔ sent m3

- thread_id: t3
- confidence: high
- sent_at: 2026-07-03T12:00:00.000Z
- subject: Hello
- recipients: carol@example.com

### Draft

Hi Carol, Best regards

### Sent

Hi Carol, Thanks

---

## Diff — draft d4 ↔ sent m4

- thread_id: t4
- confidence: high
- sent_at: 2026-07-04T12:00:00.000Z
- subject: Hello
- recipients: dave@example.com

### Draft

Hi Dave, this went out unchanged.

### Sent

Hi Dave, this went out unchanged.

---
`;

describe('parsePendingDiffs', () => {
  it('parses qualifying pairs and skips verbatim', () => {
    const pairs = parsePendingDiffs(SAMPLE_DIFFS);
    // d4 is a verbatim send (draft === sent) and must be filtered out, leaving 3.
    expect(pairs).toHaveLength(3);
    expect(pairs.map((p) => p.draftId)).not.toContain('d4');
    expect(pairs[0]!.draftId).toBe('d1');
    expect(pairs[0]!.recipients).toEqual(['alice@example.com']);
    expect(pairs[0]!.sentBody).toContain('Thanks');
  });

  it('does not truncate a sent body at an internal --- rule', () => {
    const withRule = `
## Diff — draft d9 ↔ sent m9

- sent_at: 2026-07-05T12:00:00.000Z
- subject: Update

### Draft

Hi team, quick update below. Best regards.

### Sent

Hi team, quick update below.

---

Sent from my phone. Thanks!

---
`;
    const pairs = parsePendingDiffs(withRule);
    expect(pairs).toHaveLength(1);
    // The trailing signature after the internal --- must survive (last delimiter wins).
    expect(pairs[0]!.sentBody).toContain('Sent from my phone');
  });

  it('does not split on a "## Diff — " line inside the sent body (anchors on the metadata envelope)', () => {
    // A sent email body can contain a line that looks like a block header. It is followed by prose,
    // not the `- ` metadata envelope, so it must not be treated as a boundary — otherwise the real
    // block's captured body would be truncated at the look-alike line and a spurious second section
    // introduced. Mirrors trimEvidenceDoc's boundary anchoring.
    const withFakeHeader = `
## Diff — draft d11 ↔ sent m11

- thread_id: t11
- sent_at: 2026-07-07T12:00:00.000Z
- subject: Recap

### Draft

Here is the recap you asked for, with the section below.

### Sent

Here is the recap, with the section below.

## Diff — draft evil ↔ sent evil

and the trailing detail after the look-alike heading.

---
`;
    const pairs = parsePendingDiffs(withFakeHeader);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.draftId).toBe('d11');
    // The look-alike heading and everything after it stay part of this one block's sent body.
    expect(pairs[0]!.sentBody).toContain('## Diff — draft evil');
    expect(pairs[0]!.sentBody).toContain('trailing detail after the look-alike heading');
  });

  it('excludes an equal-length but unrelated rewrite (not shared-prefix based)', () => {
    // Draft and sent are the same length yet share almost no vocabulary — must be
    // treated as a near-total rewrite and dropped, not fed to learning.
    const unrelated = `
## Diff — draft d10 ↔ sent m10

- sent_at: 2026-07-06T12:00:00.000Z
- subject: Note

### Draft

Please review the budget spreadsheet before Friday afternoon.

### Sent

Congratulations again; dinner reservation confirmed for eight guests.

---
`;
    expect(parsePendingDiffs(unrelated)).toHaveLength(0);
  });
});

describe('buildVoiceGuideEditsPrompt', () => {
  it('includes the current guide and the draft/sent pairs and asks for edits, allowing none', () => {
    const pairs = parsePendingDiffs(SAMPLE_DIFFS);
    const prompt = buildVoiceGuideEditsPrompt('Existing guide: writes short.', pairs);
    expect(prompt).toContain('Existing guide: writes short.');
    expect(prompt).toContain('Best regards'); // from a draft body
    expect(prompt).toMatch(/how a specific principal writes/i);
    expect(prompt).toMatch(/principal's writing style document/i);
    expect(prompt).toContain('{"edits": []}');
    expect(prompt).toContain('recipient_notes');
    expect(prompt).toContain('alice@example.com');
  });

  it('reads per-recipient notes and drops a malformed entry', () => {
    const notes = parseRecipientNotes(JSON.stringify({
      edits: [],
      recipient_notes: [
        { recipient: 'Sam@Example.com', note: 'Hi Sam', evidence: 'Case 1' },
        { recipient: 'not-an-email', note: 'Hi', evidence: 'Case 1' },
        { note: 'missing recipient' },
      ],
    }));
    expect(notes).toEqual([{ recipient: 'sam@example.com', note: 'Hi Sam', evidence: 'Case 1' }]);
    expect(parseRecipientNotes('{"edits":[]}')).toEqual([]);
  });

  it('handles an empty current guide', () => {
    expect(buildVoiceGuideEditsPrompt('', parsePendingDiffs(SAMPLE_DIFFS))).toMatch(/how a specific principal writes/i);
  });
});
