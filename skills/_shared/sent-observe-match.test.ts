import { describe, it, expect } from 'vitest';
import {
  matchDraftToSent,
  matchTasksByRef,
  matchTasksToSent,
  formatDiffBlock,
  trimEvidenceDoc,
  isCuriaSend,
  type DraftSnapshotLike,
  type SentMessageLike,
} from './sent-observe-match.js';
import { parsePendingDiffs } from './voice-learn-logic.js';
import type { PrincipalSendEntry } from '../../src/skills/principal-send/send-ledger.js';

const baseSent: SentMessageLike = {
  id: 'msg-1',
  threadId: 'thread-1',
  subject: 'Re: Follow up',
  to: [{ email: 'alice@example.com' }],
  cc: [],
  date: 1_720_000_100,
  snippet: 'Following up on our chat',
};

const baseSnap: DraftSnapshotLike = {
  draftId: 'draft-1',
  threadId: 'thread-1',
  subject: 'Re: Follow up',
  recipients: { to: [{ email: 'alice@example.com' }], cc: [] },
  body: 'Thanks Alice — following up.',
  createdAt: '2024-07-03T00:00:00.000Z',
};

describe('matchDraftToSent', () => {
  it('matches on thread_id + recipient overlap', () => {
    const match = matchDraftToSent(baseSent, [baseSnap]);
    expect(match).not.toBeNull();
    expect(match!.draftId).toBe('draft-1');
  });

  it('skips already-matched draft ids (idempotent evidence)', () => {
    const match = matchDraftToSent(baseSent, [baseSnap], new Set(['draft-1']));
    expect(match).toBeNull();
  });

  it('falls back to recipient + subject when thread differs', () => {
    const match = matchDraftToSent(
      { ...baseSent, threadId: 'other-thread' },
      [{ ...baseSnap, threadId: 'draft-thread' }],
    );
    expect(match).not.toBeNull();
    expect(match!.draftId).toBe('draft-1');
  });

  it('prefers a thread-only snapshot over a recipient+subject snapshot', () => {
    // subjectOnly shares recipient+subject but sits on a different thread; threadOnly shares the
    // thread but has no recipient overlap. The thread match must win the preference ordering.
    const subjectOnly = { ...baseSnap, draftId: 'draft-subject', threadId: 'other' };
    const threadOnly = {
      ...baseSnap,
      draftId: 'draft-thread',
      recipients: { to: [{ email: 'nobody@example.com' }], cc: [] },
    };
    const match = matchDraftToSent(baseSent, [subjectOnly, threadOnly]);
    expect(match!.draftId).toBe('draft-thread');
  });
});

describe('matchTasksToSent', () => {
  it('high-confidence when recipient appears in task text with token overlap', () => {
    const matches = matchTasksToSent(baseSent, [
      {
        id: 'task-1',
        title: 'Follow up with Alice',
        description: 'Email alice@example.com about the partnership chat',
        tags: [],
        priority: 40,
      },
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.confidence).toBe('high');
    expect(matches[0]!.taskId).toBe('task-1');
  });

  it('returns low-confidence semantic-only matches', () => {
    const matches = matchTasksToSent(
      {
        ...baseSent,
        to: [{ email: 'other@example.com' }],
        subject: 'Partnership next steps',
        snippet: 'Next steps on the partnership proposal timeline',
      },
      [
        {
          id: 'task-2',
          title: 'Partnership proposal timeline',
          description: 'Decide next steps on the partnership proposal',
          tags: [],
          priority: 50,
        },
      ],
    );
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0]!.confidence).toBe('low');
  });

  it('skips tasks already asked', () => {
    const matches = matchTasksToSent(
      baseSent,
      [
        {
          id: 'task-1',
          title: 'Follow up with Alice',
          description: 'Email alice@example.com',
          tags: [],
          priority: 40,
        },
      ],
      new Set(['task-1']),
    );
    expect(matches).toHaveLength(0);
  });

  it('does not grant high confidence when the local-part is only a substring', () => {
    // recipient ann@example.com must NOT match the word "annual" in the task text.
    const matches = matchTasksToSent(
      {
        ...baseSent,
        to: [{ email: 'ann@example.com' }],
        subject: 'Weekly note',
        snippet: 'A quick weekly note about nothing in particular',
      },
      [
        {
          id: 'task-annual',
          title: 'Annual planning offsite',
          description: 'Organise the annual planning offsite agenda',
          tags: [],
          priority: 40,
        },
      ],
    );
    // Either no match, or at most a low-confidence semantic one — never high via substring.
    expect(matches.every((m) => m.confidence !== 'high')).toBe(true);
  });
});

describe('formatDiffBlock', () => {
  it('includes draft and sent sections', () => {
    const match = matchDraftToSent(baseSent, [baseSnap])!;
    const block = formatDiffBlock(match, 'Sent body text');
    expect(block).toContain('draft draft-1');
    expect(block).toContain('### Draft');
    expect(block).toContain('### Sent');
    expect(block).toContain('Sent body text');
  });
});

describe('trimEvidenceDoc', () => {
  const DRAFT_BODY = 'Thanks Alice, following up on the partnership timeline. Can we meet Tuesday?';
  const SENT_BODY = 'Thanks Alice, following up on the partnership timeline. Could we meet Wednesday instead?';

  // Build a diff block whose sent_at is derived from `date` (unix seconds).
  function diffBlock(date: number): string {
    const sent: SentMessageLike = { ...baseSent, id: `msg-${date}`, date };
    const snap: DraftSnapshotLike = {
      ...baseSnap,
      draftId: `draft-${date}`,
      body: DRAFT_BODY,
      // Draft must not post-date the send, or matchDraftToSent skips it.
      createdAt: new Date((date - 1000) * 1000).toISOString(),
    };
    const match = matchDraftToSent(sent, [snap])!;
    return formatDiffBlock(match, SENT_BODY);
  }

  const OLD = 1_600_000_000; // 2020-09-13
  const NEW = 1_720_000_000; // 2024-07-03
  const CUTOFF = new Date(1_700_000_000_000).toISOString(); // 2023-11-14, between OLD and NEW

  it('drops a diff block older than the cutoff and keeps a newer one (re-parses to the kept pair)', () => {
    const body = `# Pending voice diffs\n${diffBlock(OLD)}${diffBlock(NEW)}`;
    const trimmed = trimEvidenceDoc(body, CUTOFF);

    // Preamble preserved; old block gone; new block intact.
    expect(trimmed).toContain('# Pending voice diffs');
    expect(trimmed).not.toContain(`draft draft-${OLD}`);
    expect(trimmed).toContain(`draft draft-${NEW}`);

    const pairs = parsePendingDiffs(trimmed);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.draftId).toBe(`draft-${NEW}`);
    expect(pairs[0]!.messageId).toBe(`msg-${NEW}`);
  });

  it('drops an old block whose body contains a "## " line without leaving a tail (splits on real headers only)', () => {
    // A sent email body can legitimately contain a markdown H2 that survives htmlToPlainText.
    // The block boundary must be the real Diff header, not any `## ` line — otherwise
    // the old block's tail (which has no `sent_at`) is wrongly retained, partially defeating the
    // retention bound for exactly the sensitive bodies F3 is meant to age out.
    const sentWithHeading = `Here's the plan.\n\n## Agenda\n\n- item one\n- item two`;
    const sent: SentMessageLike = { ...baseSent, id: `msg-${OLD}`, date: OLD };
    const snap: DraftSnapshotLike = {
      ...baseSnap,
      draftId: `draft-${OLD}`,
      body: DRAFT_BODY,
      createdAt: new Date((OLD - 1000) * 1000).toISOString(),
    };
    const oldBlock = formatDiffBlock(matchDraftToSent(sent, [snap])!, sentWithHeading);
    const trimmed = trimEvidenceDoc(`# Pending voice diffs\n${oldBlock}${diffBlock(NEW)}`, CUTOFF);

    // The entire old block is gone — header, metadata, body heading, and tail.
    expect(trimmed).not.toContain(`draft draft-${OLD}`);
    expect(trimmed).not.toContain('## Agenda');
    expect(trimmed).not.toContain('item two');
    // The newer block survives and still round-trips to exactly the kept pair.
    const pairs = parsePendingDiffs(trimmed);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.draftId).toBe(`draft-${NEW}`);
  });

  it('does not mis-split on a "## Diff — " heading inside an email body (anchors on the metadata envelope)', () => {
    // Retention-bypass regression: a sent email whose plaintext body contains a line that looks like
    // a block header must NOT create a false boundary. Only a header immediately followed by the
    // `- thread_id:` metadata envelope is a real boundary. Without the anchor, the expired parent's
    // timestamped prefix would drop while the timestamp-less remainder (the look-alike header plus
    // the sensitive tail after it) survived the purge indefinitely.
    const sentWithFakeHeader = `Following up.\n\n## Diff — draft evil ↔ sent evil\n\nsensitive leaked content`;
    const sent: SentMessageLike = { ...baseSent, id: `msg-${OLD}`, date: OLD };
    const snap: DraftSnapshotLike = {
      ...baseSnap,
      draftId: `draft-${OLD}`,
      body: DRAFT_BODY,
      createdAt: new Date((OLD - 1000) * 1000).toISOString(),
    };
    const oldBlock = formatDiffBlock(matchDraftToSent(sent, [snap])!, sentWithFakeHeader);
    const trimmed = trimEvidenceDoc(`# Pending voice diffs\n${oldBlock}${diffBlock(NEW)}`, CUTOFF);

    // The entire expired block ages out together — real header, metadata, the look-alike heading,
    // and the sensitive tail. None of it survives.
    expect(trimmed).not.toContain(`draft draft-${OLD}`);
    expect(trimmed).not.toContain('draft evil');
    expect(trimmed).not.toContain('sensitive leaked content');
    // The newer block survives intact and still round-trips to exactly the kept pair.
    const pairs = parsePendingDiffs(trimmed);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.draftId).toBe(`draft-${NEW}`);
  });

  it('keeps a block whose sent_at is missing or unparseable (never drops on parse failure)', () => {
    const garbage = `\n## Diff — draft dg ↔ sent mg\n\n- thread_id: t\n- confidence: high\n- sent_at: not-a-date\n- subject: x\n- recipients: a@b.com\n\n### Draft\n\n${DRAFT_BODY}\n\n### Sent\n\n${SENT_BODY}\n\n---\n`;
    const missing = `\n## Diff — draft dm ↔ sent mm\n\n- thread_id: t\n- confidence: high\n- subject: x\n- recipients: a@b.com\n\n### Draft\n\n${DRAFT_BODY}\n\n### Sent\n\n${SENT_BODY}\n\n---\n`;
    // Cutoff in the far future — anything with a valid, older sent_at would be dropped.
    const cutoff = new Date(4_000_000_000_000).toISOString();
    const trimmed = trimEvidenceDoc(`# H\n${garbage}${missing}`, cutoff);
    expect(trimmed).toContain('draft dg');
    expect(trimmed).toContain('draft dm');
  });

  it('returns an empty / block-free body unchanged', () => {
    expect(trimEvidenceDoc('', CUTOFF)).toBe('');
    expect(trimEvidenceDoc('# Just a header\n\nno blocks here\n', CUTOFF)).toBe(
      '# Just a header\n\nno blocks here\n',
    );
  });

  it('returns the body unchanged when the cutoff itself is unparseable', () => {
    const body = `# H\n${diffBlock(OLD)}`;
    expect(trimEvidenceDoc(body, 'not-a-date')).toBe(body);
  });
});

describe('isCuriaSend (#2474 PR 2)', () => {
  const at = '2024-07-03T09:48:20.000Z';
  const sentMsg = { id: 'msg-1', threadId: 'thread-1', to: [{ email: 'Alice@example.com' }], cc: [], date: Math.floor(Date.parse(at) / 1000) + 30 };
  const base: PrincipalSendEntry = { draftId: 'd1', threadId: 'thread-1', conversationIds: [], recipients: ['alice@example.com'], mode: 'autonomous', at, outcome: 'sending' };

  it('matches a sending or sent entry by thread, recipient and time', () => {
    expect(isCuriaSend(sentMsg, [base])).toBe(true);
    expect(isCuriaSend(sentMsg, [{ ...base, outcome: 'sent' }])).toBe(true);
  });

  it('never lets a held entry claim the principal\'s own reply by thread and time', () => {
    expect(isCuriaSend(sentMsg, [{ ...base, outcome: 'held', reasonCode: 'review_hold' }])).toBe(false);
  });

  it('still counts an exact message id match whatever the outcome', () => {
    expect(isCuriaSend(sentMsg, [{ ...base, outcome: 'held', messageId: 'msg-1' }])).toBe(true);
  });

  describe('per mailbox (#2475)', () => {
    const work = { id: 'work', legacy: true };
    const personal = { id: 'personal', legacy: false };

    it('matches within the mailbox only', () => {
      const entry = { ...base, mailbox: 'work' };
      expect(isCuriaSend(sentMsg, [entry], work)).toBe(true);
      expect(isCuriaSend(sentMsg, [entry], personal)).toBe(false);
      expect(isCuriaSend({ ...sentMsg, id: 'msg-9' }, [{ ...entry, messageId: 'msg-9' }], personal)).toBe(false);
    });

    it('matches a legacy entry with no mailbox for the migrated mailbox only', () => {
      expect(isCuriaSend(sentMsg, [base], work)).toBe(true);
      expect(isCuriaSend(sentMsg, [base], personal)).toBe(false);
      expect(isCuriaSend(sentMsg, [{ ...base, messageId: 'msg-1' }], personal)).toBe(false);
    });

    it('treats a deferred-fallback entry (mailbox "mailbox") as the migrated mailbox\'s (R61)', () => {
      const entry = { ...base, mailbox: 'mailbox' };
      expect(isCuriaSend(sentMsg, [entry], { id: 'gmail', legacy: true })).toBe(true);
      expect(isCuriaSend(sentMsg, [entry], personal)).toBe(false);
    });

    it('counts every entry in the global scope and when no scope is given', () => {
      const entry = { ...base, mailbox: 'work' };
      expect(isCuriaSend(sentMsg, [entry], { id: null, legacy: false })).toBe(true);
      expect(isCuriaSend(sentMsg, [entry])).toBe(true);
    });
  });
});

// #2920: a task found by the draft or thread it references, before any lexical guess.
describe('matchTasksByRef', () => {
  const task = (refs: Array<{ kind: 'thread' | 'draft' | 'message'; id: string }>, id = 'task-1') => ({ id, title: 'Pay the contractor', refs });

  it.each([
    ['a send from the only draft the task waits on', [{ kind: 'draft' as const, id: 'draft-1' }], 'draft-1', new Set(['draft-1']), 'low', 'draft-ref'],
    ['a send from one of two drafts, the other already sent', [{ kind: 'draft' as const, id: 'draft-1' }, { kind: 'draft' as const, id: 'draft-2' }], 'draft-1', new Set(['draft-1', 'draft-2']), 'low', 'draft-ref'],
    ['a send on a thread the task references', [{ kind: 'thread' as const, id: 'thread-1' }], null, new Set<string>(), 'low', 'thread-ref'],
  ])('%s', (_label, refs, draftId, sentDrafts, confidence, reason) => {
    expect(matchTasksByRef(baseSent, draftId, [task(refs)], sentDrafts)).toEqual([
      expect.objectContaining({ taskId: 'task-1', messageId: 'msg-1', confidence, reason, taskTitle: 'Pay the contractor' }),
    ]);
  });

  // An early question would mark the task asked and keep the last send from counting.
  it('waits while the task references another draft not yet sent', () => {
    const refs = [{ kind: 'draft' as const, id: 'draft-1' }, { kind: 'draft' as const, id: 'draft-2' }];
    expect(matchTasksByRef(baseSent, 'draft-1', [task(refs)], new Set(['draft-1']))).toEqual([]);
  });

  it('a thread reply with no draft pairing waits while two or more drafts are unsent, not for one', () => {
    const thread = { kind: 'thread' as const, id: 'thread-1' };
    const two = [thread, { kind: 'draft' as const, id: 'draft-1' }, { kind: 'draft' as const, id: 'draft-2' }];
    expect(matchTasksByRef(baseSent, null, [task(two)], new Set())).toEqual([]);
    expect(matchTasksByRef(baseSent, null, [task(two)], new Set(['draft-1']))).toEqual([expect.objectContaining({ reason: 'thread-ref' })]);
    expect(matchTasksByRef(baseSent, null, [task([thread, { kind: 'draft', id: 'draft-1' }])], new Set())).toEqual([expect.objectContaining({ reason: 'thread-ref' })]);
  });

  it('matches nothing for other drafts, threads, message refs, or a task already asked about', () => {
    expect(matchTasksByRef(baseSent, 'draft-9', [task([{ kind: 'draft', id: 'draft-1' }])], new Set(['draft-9']))).toEqual([]);
    expect(matchTasksByRef(baseSent, null, [task([{ kind: 'thread', id: 'thread-2' }, { kind: 'message', id: 'thread-1' }])], new Set())).toEqual([]);
    expect(matchTasksByRef(baseSent, null, [task([{ kind: 'thread', id: 'thread-1' }])], new Set(), new Set(['task-1']))).toEqual([]);
  });
});

describe('matchTasksToSent reads the latest progress note (#2920)', () => {
  it('matches on a recipient named only in the note', () => {
    const sentToBank: SentMessageLike = { ...baseSent, to: [{ email: 'payments@bank.example' }], subject: 'Wire request', snippet: 'Please wire the funds today' };
    const t = { id: 'task-1', title: 'Quarterly books', description: null, tags: [], priority: 50 };
    expect(matchTasksToSent(sentToBank, [t])).toEqual([]);
    // The note makes the task a candidate, but only an ask: it never auto-completes.
    expect(matchTasksToSent(sentToBank, [{ ...t, lastNote: 'Wire the funds to payments@bank.example' }])[0])
      .toMatchObject({ taskId: 'task-1', confidence: 'low', reason: 'recipient+semantic' });
  });

  it('a long note never removes a match the title and description alone give', () => {
    const sent: SentMessageLike = { ...baseSent, subject: 'Contractor invoice payment', snippet: 'Contractor invoice payment' };
    const t = { id: 'task-1', title: 'Contractor invoice payment', description: null, tags: [], priority: 50 };
    expect(matchTasksToSent(sent, [t])[0]).toMatchObject({ confidence: 'low', reason: 'semantic' });
    const long = Array.from({ length: 60 }, (_, i) => `unrelatedword${i}`).join(' ');
    expect(matchTasksToSent(sent, [{ ...t, lastNote: long }])[0]).toMatchObject({ confidence: 'low', reason: 'semantic' });
  });

  it('keeps high confidence for a recipient in the description, with or without a note', () => {
    const sentToBank: SentMessageLike = { ...baseSent, to: [{ email: 'payments@bank.example' }], subject: 'Wire request', snippet: 'Please wire the contractor invoice payment' };
    const t = { id: 'task-1', title: 'Contractor invoice payment', description: 'Send to payments@bank.example', tags: [], priority: 50 };
    expect(matchTasksToSent(sentToBank, [t])[0]?.confidence).toBe('high');
    expect(matchTasksToSent(sentToBank, [{ ...t, lastNote: 'Still waiting on the wire.' }])[0]?.confidence).toBe('high');
  });
});
