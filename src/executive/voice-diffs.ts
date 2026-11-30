// voice-diffs.ts — the (draft, sent) pair format voice learning reads (#1419). Written by
// ceo-inbox-sent-observe to pending-diffs.md and parsed by parsePendingDiffs
// (skills/_shared/voice-learn-logic.ts); the onboarding calibration (#2802) stores its shadow pairs
// in the same format. skills/_shared/sent-observe-match.ts re-exports these.

export interface DraftMatch {
  messageId: string;
  draftId: string;
  threadId: string;
  draftBody: string;
  sentSubject: string;
  sentRecipients: string[];
  sentAt: string;
}

/** Format a (draft, sent) pair for the rolling evidence doc. */
export function formatDiffBlock(match: DraftMatch, sentBody: string, mailbox?: string): string {
  return [
    '',
    `## Diff — draft ${match.draftId} ↔ sent ${match.messageId}`,
    '',
    ...(mailbox ? [`- mailbox: ${mailbox}`] : []),
    `- thread_id: ${match.threadId || '(none)'}`,
    `- sent_at: ${match.sentAt}`,
    `- subject: ${match.sentSubject}`,
    `- recipients: ${match.sentRecipients.join(', ')}`,
    '',
    '### Draft',
    '',
    match.draftBody.trim() || '_(empty)_',
    '',
    '### Sent',
    '',
    sentBody.trim() || '_(empty)_',
    '',
    '---',
    '',
  ].join('\n');
}
