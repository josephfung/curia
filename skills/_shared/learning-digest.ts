// Shared renderers for voice proposals + task-completion digest sections (#1425).
// The markdown parsers/formatters that used to live here were retired once all callers
// migrated to config JSON (#1438); only the render* functions remain live.

// CompletionDigestItem now lives in learning-state.ts (#1438) since it's also the config-store
// map value type. renderCompletionSection reads kind/n/taskId/note, all present there.
import type { CompletionDigestItem, TaskSnapshot } from './learning-state.js';
import type { TaskChange } from './sent-observe-judge.js';
import { DateTime } from 'luxon';
import { renderVoiceGuideEdits, type VoiceGuideEdit } from '../../src/writing-style/voice-guide-edits.js';

/** Render digest sections — empty string when no items (omit section). */
export function renderVoiceGuideSection(edits: VoiceGuideEdit[] | null): string {
  if (!edits || edits.length === 0) return '';
  return [
    '### Proposed writing-voice update',
    '',
    renderVoiceGuideEdits(edits),
    '',
    'Reply `approve voice` or `dismiss voice`.',
    '',
  ].join('\n');
}

export function renderCompletionSection(items: CompletionDigestItem[]): string {
  if (items.length === 0) return '';
  const lines = [
    '### Task completion from sent mail',
    '',
    ...items.map((i, idx) => {
      // The principal answers by item number ("confirm task 2"), not by quoting a task id (#2159
      // Phase 3). The word "task" keeps it apart from approvals, which are answered "approve 3" /
      // "dismiss 3" in the same number space: a bare "dismiss 2" here could be read as dismissing
      // Approval 2 (review fix F3). An unnumbered item (a caller that skipped assignDigestNumbers)
      // falls back to the task-id form, which resolve-learning-digest still accepts, rather than
      // printing a number nothing would resolve.
      const ref = i.n !== undefined ? `task ${i.n}` : `completion ${i.taskId}`;
      const label = i.n ?? idx + 1;
      // Leave-it-done is dismiss, the same escape confirm items already offer (#1936).
      // A change-undo item restores the prior values ("undo task N"); a fact-conflict item has
      // nothing to apply, so dismiss is its only reply.
      if (i.kind === 'fact-conflict') return `${label}. ${i.note} Reply \`dismiss ${ref}\`.`;
      const verb = i.kind === 'undo' || i.kind === 'change-undo' ? 'undo' : 'confirm';
      return `${label}. ${i.note} Reply \`${verb} ${ref}\` or \`dismiss ${ref}\`.`;
    }),
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Event-driven notification bodies (#1466)
//
// After #1464 removed the scheduled daily digest, these standalone builders let a generator
// surface a learning item the moment it's produced — the only path that now reaches the principal for
// approve/dismiss/undo/confirm. They wrap the render* helpers above (which already inline both the
// reviewable content AND the reply commands) with a short preamble, so the principal can act directly
// from the notification. The principal's reply still resolves via resolve-learning-digest, unchanged.
// ---------------------------------------------------------------------------

/** Notification for a freshly-produced writing-voice proposal (voice-learn). `edits` must be
 *  non-empty: a run with no edits sends nothing (#2801). */
export function buildVoiceProposalNotification(edits: VoiceGuideEdit[]): { subject: string; body: string } {
  const plural = edits.length === 1 ? '' : 's';
  return {
    subject: 'Writing-voice guide update to review',
    body: [
      `From your recent email edits, I'd make ${edits.length} change${plural} to your writing-voice guide. Approving applies only these; the rest of the guide stays as it is.`,
      '',
      // trimEnd drops the trailing blank line renderVoiceGuideSection appends for digest spacing.
      renderVoiceGuideSection(edits).trimEnd(),
    ].join('\n'),
  };
}

/** Notification for freshly-produced sent-mail task-completion items (task-completion-from-sent).
 *  `items` are this run's new undo/confirm entries — the caller must not pass an empty array
 *  (renderCompletionSection would omit the section, leaving a bare preamble). */
export function buildCompletionDigestNotification(
  items: CompletionDigestItem[],
): { subject: string; body: string } {
  const plural = items.length === 1 ? '' : 's';
  return {
    subject: `${items.length} task update${plural} from your sent mail`,
    body: [
      'I matched some of your sent mail to open tasks. Please review:',
      '',
      renderCompletionSection(items).trimEnd(),
    ].join('\n'),
  };
}

/** Human note for an applied sent-mail change (a `change-undo` item): what changed, from what, and that
 *  undo restores it. Dates are the principal's local days (`timezone`, UTC when absent). The reply
 *  command with the item's number is appended by the renderer. */
export function composeChangeNote(params: {
  taskTitle: string;
  before: TaskSnapshot;
  after: TaskChange;
  sentAt: string;
  timezone?: string;
}): string {
  const zone = params.timezone ?? 'UTC';
  const day = (iso: string | null): string => {
    if (!iso) return 'none';
    return DateTime.fromISO(iso, { zone }).toISODate() ?? iso.slice(0, 10);
  };
  const parts: string[] = [];
  if (params.after.status === 'cancelled') parts.push('cancelled it');
  if (params.after.dueAt !== undefined) {
    parts.push(`moved the due date from ${day(params.before.dueAt)} to ${params.after.dueAt === null ? 'none' : day(params.after.dueAt)}`);
  }
  if (params.after.wakeAt !== undefined) {
    parts.push(
      params.before.wakeAt
        ? `moved the next check from ${day(params.before.wakeAt)} to ${day(params.after.wakeAt)}`
        : `moved the next check to ${day(params.after.wakeAt)}`,
    );
  }
  if (params.after.description !== undefined) parts.push('reworded the description');
  const when = params.sentAt ? ` (${day(params.sentAt)})` : '';
  return `Updated *${params.taskTitle}* from your sent mail${when}: ${parts.join('; ')}. Undo restores the previous version.`;
}
