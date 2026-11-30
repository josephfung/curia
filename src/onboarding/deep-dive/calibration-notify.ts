// calibration-notify.ts — the principal's notification for the voice calibration's proposal (#2802):
// the edits in the #2801 before → after format, then side-by-side examples from the held-back set.
// The principal answers `approve voice` or `dismiss voice`, as for a voice-learn proposal.
import { literal, renderVoiceGuideSection, type VoiceGuideEdit } from '../../executive/voice-guide-edits.js';

/** A held-back side by side: what the principal sent, and Curia's draft with the updated guide. */
export interface CalibrationExampleView {
  subject: string;
  sent: string;
  draft: string;
}

/** Longest excerpt of each side shown in an example. */
export const EXAMPLE_MAX_CHARS = 600;

// The examples hold the principal's old mail and model-written drafts. Each line is escaped as the
// edits are (literal), so neither can render as links, formatting or a look-alike instruction.
function quoteBlock(text: string): string {
  const t = text.trim();
  const cut = t.length > EXAMPLE_MAX_CHARS ? `${t.slice(0, EXAMPLE_MAX_CHARS).trimEnd()} …` : t;
  return cut
    .split('\n')
    .map((l) => `> ${literal(l)}`)
    .join('\n');
}

/** `edits` must be non-empty: a run with no kept edits sends nothing. */
export function buildCalibrationProposalNotification(
  edits: VoiceGuideEdit[],
  examples: readonly CalibrationExampleView[],
): { subject: string; body: string } {
  const plural = edits.length === 1 ? '' : 's';
  const sections = examples.map((e, i) =>
    [`Example ${i + 1}: ${literal(e.subject.replace(/\s+/g, ' ').trim())}`, '', 'What you sent:', quoteBlock(e.sent), '', 'My draft with the updated guide:', quoteBlock(e.draft)].join('\n'),
  );
  return {
    subject: 'Writing-voice guide update to review',
    body: [
      `I drafted replies to emails you answered before AI writing tools were common, and compared them with what you sent. ` +
        `With ${edits.length} change${plural} to your writing-voice guide, my drafts came closer to yours on emails I held back to test. ` +
        'Approving applies only these; the rest of the guide stays as it is.',
      '',
      renderVoiceGuideSection(edits).trimEnd(),
      ...(sections.length > 0 ? ['', '### Side by side', '', sections.join('\n\n')] : []),
    ].join('\n'),
  };
}
