// calibration-draft.ts — reading and rewriting the writing-voice draft for the voice calibration
// (#2802). The draft's guide is the lines under GUIDE_HEADING; calibration replaces them with the
// calibrated guide and adds a section saying how the guide was tested, with side-by-side examples,
// so the principal reviews the tested guide once, in the deep-dive Review. Pure: no I/O.
import { literal } from '../../writing-style/voice-guide-edits.js';
import { scrubPii } from '../../pii/scrubber.js';
import { CHECK_WITH_YOU_HEADING, GUIDE_HEADING } from './prompts.js';

/** The section calibration adds to the draft. Background for the review, not part of the guide. */
export const TESTED_HEADING = '## How Curia tested this guide';
/** Longest excerpt of each side shown in an example. */
export const EXAMPLE_MAX_CHARS = 600;

/** The draft split around its guide: the text up to and including the heading line, the guide lines, the rest. */
export interface DraftGuide {
  before: string;
  guide: string;
  after: string;
}

/** A heading of the guide's own level or higher ends the guide; a sub-heading (`###`) a model added stays inside it, so it is tested and replaced with the rest. */
const isHeading = (line: string): boolean => /^#{1,2}\s/.test(line.trim());

/** The guide section of a draft, or null when the draft has no GUIDE_HEADING line. */
export function findDraftGuide(body: string): DraftGuide | null {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => l.trim() === GUIDE_HEADING);
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && isHeading(l));
  if (end === -1) end = lines.length;
  return {
    before: lines.slice(0, start + 1).join('\n'),
    guide: lines.slice(start + 1, end).join('\n').trim(),
    after: lines.slice(end).join('\n'),
  };
}

/** A held-back side by side: what the principal sent, and Curia's draft with the calibrated guide. */
export interface CalibrationExampleView {
  subject: string;
  sent: string;
  draft: string;
}

/** What the section reports: the last kept round's held-back judgements. */
export interface CalibrationSummaryView {
  sample: number;
  heldBack: number;
  keptRounds: number;
  wins: number;
  losses: number;
  /** Held-back cases where the guide before and the guide after wrote the same draft. */
  ties: number;
  /** True when the replies are the oldest found, not from before AI writing tools were common. */
  oldest?: boolean;
}

// The examples hold the principal's old mail and model-written drafts. Card numbers, government
// ids and the like are redacted first (scrubPii, the platform's detector), since the draft goes to
// Google Drive at hand-off; then each line is escaped (literal), so nothing renders as links,
// formatting or headings in the draft or its Google Doc.
function quoteBlock(text: string): string {
  const t = scrubPii(text).trim();
  const cut = t.length > EXAMPLE_MAX_CHARS ? `${t.slice(0, EXAMPLE_MAX_CHARS).trimEnd()} …` : t;
  return cut
    .split('\n')
    .map((l) => `> ${literal(l)}`)
    .join('\n');
}

export function renderTestedSection(summary: CalibrationSummaryView, examples: readonly CalibrationExampleView[]): string {
  const rounds = summary.keptRounds === 1 ? 'one round' : `${summary.keptRounds} rounds`;
  return [
    TESTED_HEADING,
    '',
    `Before this review, Curia drafted replies to ${summary.sample} emails you answered ${summary.oldest ? '(the oldest replies we could find)' : 'before AI writing tools were common'}, ` +
      `compared them with what you sent, and refined the guide above over ${rounds}. ` +
      `On ${summary.heldBack} emails held back from those refinements, its drafts with this guide, compared with the guide before its last refinement, were closer to what you sent in ${summary.wins}, ` +
      `further from it in ${summary.losses} and no different in ${summary.ties}. ` +
      'The first version of the guide was written from some of your sent mail, so a few of the held-back emails may have been among it. ' +
      'This section is background for the review, not part of the guide.',
    ...examples.flatMap((e, i) => [
      '',
      `### Example ${i + 1}: ${literal(scrubPii(e.subject).replace(/\s+/g, ' ').trim())}`,
      '',
      'What you sent:',
      '',
      quoteBlock(e.sent),
      '',
      'Curia\'s draft with this guide:',
      '',
      quoteBlock(e.draft),
    ]),
  ].join('\n');
}

/**
 * The writing style document a shadow reply is drafted against: the draft with its guide replaced
 * by `guide`, minus the "Check with you" and "How Curia tested" sections (each runs to the next
 * level-1 or level-2 heading; sections after it, such as "Sample replies", stay). That is what
 * the Review import writes to the pinned writing-style document, so calibration tests the same
 * text live drafting will see. A draft with no guide section is returned trimmed but with no swap.
 */
export function styleForShadow(draftBody: string, guide: string): string {
  const parts = findDraftGuide(draftBody);
  const swapped = parts === null ? draftBody : `${parts.before}\n\n${guide.trim()}\n\n${parts.after}`;
  const kept: string[] = [];
  let skipping = false;
  for (const l of swapped.split('\n')) {
    const t = l.trim();
    if (t === CHECK_WITH_YOU_HEADING || t === TESTED_HEADING) {
      skipping = true;
      continue;
    }
    // A section ends at the next level-1 or level-2 heading; level-3 headings stay inside it.
    if (skipping && /^#{1,2}\s/.test(t)) skipping = false;
    if (!skipping) kept.push(l);
  }
  return kept.join('\n').trim();
}

/**
 * The draft with its guide replaced by `guide` and `tested` added before the "Check with you"
 * section (at the end when there is none). Everything else is left as it was.
 */
export function rewriteDraft(parts: DraftGuide, guide: string, tested: string): string {
  const after = parts.after;
  const checkAt = after.split('\n').findIndex((l) => l.trim() === CHECK_WITH_YOU_HEADING);
  let rest: string;
  if (checkAt === -1) {
    rest = `${after.replace(/\s+$/, '')}${after.trim() === '' ? '' : '\n\n'}${tested}\n`;
  } else {
    const lines = after.split('\n');
    const head = lines.slice(0, checkAt).join('\n').replace(/\s+$/, '');
    rest = `${head}${head === '' ? '' : '\n\n'}${tested}\n\n${lines.slice(checkAt).join('\n')}`;
  }
  return `${parts.before}\n\n${guide.trim()}\n\n${rest}`;
}
