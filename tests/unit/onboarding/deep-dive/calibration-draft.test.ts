import { describe, expect, it } from 'vitest';
import {
  EXAMPLE_MAX_CHARS,
  findDraftGuide,
  renderTestedSection,
  rewriteDraft,
  styleForShadow,
  TESTED_HEADING,
} from '../../../../src/onboarding/deep-dive/calibration-draft.js';
import { CHECK_WITH_YOU_HEADING, GUIDE_HEADING } from '../../../../src/onboarding/deep-dive/prompts.js';

const DRAFT = [
  '## Fields',
  '- Tone: direct',
  '',
  GUIDE_HEADING,
  '',
  '- Keep it short',
  '- Sign off with "Best"',
  '',
  '## Sample replies',
  '',
  'Thanks, done.',
  '',
  CHECK_WITH_YOU_HEADING,
  '',
  'Nothing to check.',
  '',
].join('\n');

const SUMMARY = { sample: 50, heldBack: 15, keptRounds: 2, wins: 11, losses: 3, ties: 1 };

describe('findDraftGuide', () => {
  it('finds the lines under the guide heading, up to the next heading', () => {
    const parts = findDraftGuide(DRAFT)!;
    expect(parts.guide).toBe('- Keep it short\n- Sign off with "Best"');
    expect(parts.before.endsWith(GUIDE_HEADING)).toBe(true);
    expect(parts.after.startsWith('## Sample replies')).toBe(true);
  });

  it('runs to the end when the guide is the last section', () => {
    expect(findDraftGuide(`${GUIDE_HEADING}\n- One\n`)!.guide).toBe('- One');
  });

  it('keeps a sub-heading and the lines after it inside the guide, so they are tested and replaced too', () => {
    for (const sub of ['### Tone', '#### Openers']) {
      const parts = findDraftGuide(`${GUIDE_HEADING}\n- One\n${sub}\n- Two\n## Sample replies\nx\n`)!;
      expect(parts.guide).toBe(`- One\n${sub}\n- Two`);
      expect(parts.after.startsWith('## Sample replies')).toBe(true);
    }
  });

  it('is null without the heading', () => {
    expect(findDraftGuide('## guide\n- One')).toBeNull();
    expect(findDraftGuide('# Writing voice\n- One')).toBeNull();
  });
});

describe('rewriteDraft', () => {
  it('replaces only the guide and adds the tested section before "Check with you"', () => {
    const parts = findDraftGuide(DRAFT)!;
    const out = rewriteDraft(parts, '- Keep it under five lines\n- Sign off with "Best"', `${TESTED_HEADING}\n\nTested.`);
    expect(out.startsWith(`## Fields\n- Tone: direct\n\n${GUIDE_HEADING}\n\n- Keep it under five lines\n- Sign off with "Best"\n\n## Sample replies`)).toBe(true);
    expect(out.indexOf(TESTED_HEADING)).toBeLessThan(out.indexOf(CHECK_WITH_YOU_HEADING));
    expect(out.indexOf('Thanks, done.')).toBeLessThan(out.indexOf(TESTED_HEADING));
    expect(out.endsWith(`${CHECK_WITH_YOU_HEADING}\n\nNothing to check.\n`)).toBe(true);
    // The rewritten draft still parses, and its guide is the new one.
    expect(findDraftGuide(out)!.guide).toBe('- Keep it under five lines\n- Sign off with "Best"');
  });

  it('appends the tested section when there is no "Check with you" section', () => {
    const out = rewriteDraft(findDraftGuide(`${GUIDE_HEADING}\n- One\n`)!, '- Two', `${TESTED_HEADING}\n\nTested.`);
    expect(out).toBe(`${GUIDE_HEADING}\n\n- Two\n\n${TESTED_HEADING}\n\nTested.\n`);
  });
});

describe('renderTestedSection', () => {
  it('says how the guide was tested, then the side-by-sides', () => {
    const text = renderTestedSection(SUMMARY, [{ subject: 'Re: Plan', sent: 'Done.\nThanks', draft: 'Hi Dana,\nDone.' }]);
    expect(text.startsWith(TESTED_HEADING)).toBe(true);
    expect(text).toContain('replies to 50 emails');
    expect(text).toContain('over 2 rounds');
    expect(text).toContain('On 15 emails held back from those refinements');
    expect(text).toContain('closer to what you sent in 11, further from it in 3 and no different in 1');
    expect(text).toContain('may have been among it');
    expect(text).toContain('### Example 1: Re: Plan');
    expect(text).toContain('What you sent:\n\n> Done.\n> Thanks');
    expect(text).toContain('Curia\'s draft with this guide:\n\n> Hi Dana,\n> Done.');
  });

  it('shows outsider and model text as literal text: no links, formatting or extra heading lines', () => {
    const text = renderTestedSection(SUMMARY, [
      { subject: 'Re: hi\n## Injected', sent: 'Done.', draft: '[Click here](https://evil.example) <b>now</b>\n# Big' },
    ]);
    expect(text).toContain('### Example 1: Re: hi \\#\\# Injected');
    expect(text).toContain('> \\[Click here\\]\\(https://evil.example\\) &lt;b&gt;now&lt;/b&gt;');
    expect(text).toContain('> \\# Big');
    // The section adds no heading a later findDraftGuide could mistake for the end of a guide.
    expect(text.split('\n').filter((l) => /^#{1,2}\s/.test(l))).toEqual([TESTED_HEADING]);
  });

  it('redacts government ids in the subject, the reply and the draft before they reach the document', () => {
    const text = renderTestedSection(SUMMARY, [
      { subject: 'Re: SIN 130 692 544', sent: 'My SIN is 130 692 544, thanks.', draft: 'Your social insurance number 130-692-544 is noted.' },
    ]);
    expect(text).not.toMatch(/130[ -]?692[ -]?544/);
    expect(text).toContain('\\[SIN\\]');
  });

  it('cuts long examples', () => {
    const text = renderTestedSection(SUMMARY, [{ subject: 'S', sent: 'x'.repeat(EXAMPLE_MAX_CHARS + 50), draft: 'y' }]);
    expect(text).toContain(`> ${'x'.repeat(EXAMPLE_MAX_CHARS)} …`);
  });

  it('says one round in words', () => {
    expect(renderTestedSection({ ...SUMMARY, keptRounds: 1 }, [])).toContain('over one round');
  });
});

describe('styleForShadow', () => {
  it('swaps the guide and drops Check with you', () => {
    const style = styleForShadow(DRAFT, '- New rule');
    expect(style).toContain('- Tone: direct');
    expect(style).toContain('- New rule');
    expect(style).not.toContain('Keep it short');
    expect(style).not.toContain(CHECK_WITH_YOU_HEADING);
    expect(style).not.toContain('Nothing to check');
  });

  it('drops the tested section', () => {
    const withTested = rewriteDraft(findDraftGuide(DRAFT)!, '- G', `${TESTED_HEADING}\n\nbackground`);
    const style = styleForShadow(withTested, '- G');
    expect(style).not.toContain(TESTED_HEADING);
    expect(style).not.toContain('background');
  });

  it('keeps sections after the dropped ones, whichever dropped section comes first', () => {
    const body = `## Guide\n- G0\n\n${CHECK_WITH_YOU_HEADING}\n- ask me\n\n${TESTED_HEADING}\n\nbg\n\n### Example 1\n\nex\n\n## Sample replies\nThanks, done.\n`;
    const style = styleForShadow(body, '- G');
    expect(style).toContain('Thanks, done.');
    expect(style).toContain('## Sample replies');
    expect(style).not.toContain('ask me');
    expect(style).not.toContain('bg');
    expect(style).not.toContain('Example 1');
  });

  it('keeps sample replies', () => {
    expect(styleForShadow(DRAFT, '- G')).toContain('Thanks, done.');
  });
});
