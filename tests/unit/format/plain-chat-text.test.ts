import { describe, expect, it } from 'vitest';
import { isPlainTextChannel, plainTextForChannel, toPlainChatText } from '../../../src/format/plain-chat-text.js';

// Em dashes become a spaced hyphen, what people type in a text message (#2942).
const EM_DASH_CASES: Array<[string, string, string]> = [
  ['a spaced dash becomes a spaced hyphen', 'Connected — thanks.', 'Connected - thanks.'],
  ['an unspaced dash between words gets spaces', "It's done—it was quick.", "It's done - it was quick."],
  ['uneven spacing is normalised', 'Urgent —reaches you', 'Urgent - reaches you'],
  ['each dash of a pair is replaced', 'The deep dive — which takes about a day — starts now.', 'The deep dive - which takes about a day - starts now.'],
  ['a number range takes a bare hyphen', 'Open 9—5 on weekdays.', 'Open 9-5 on weekdays.'],
  ['a spaced number range keeps its spaces', 'It takes 2 — 3 hours.', 'It takes 2 - 3 hours.'],
  ['a dash at the start of a line goes', 'Best,\n— Curia', 'Best,\nCuria'],
  ['a dash at the end of a line goes', "Here's what I found —\n1. One\n2. Two", "Here's what I found\n1. One\n2. Two"],
  ['a dash at the very end goes', 'Talk soon —', 'Talk soon'],
  ['a dash after a bullet is the start of the item', '- — item', '- item'],
  ['a continuation line keeps its indent', '- a\n  — b', '- a\n  b'],
  ['a leading dash in a quote continuation goes', '> a\n> — b', '> a\n> b'],
  ['a dash after a stripped marker still ends the line', '**Urgent** —', 'Urgent'],
  ['a dash inside closing emphasis adds no second space', 'Please **hold —** confirm.', 'Please hold - confirm.'],
  ['a dash inside closing italics adds no second space', 'Please *hold —* confirm.', 'Please hold - confirm.'],
  ['a dash inside opening emphasis adds no second space', 'one **— two**', 'one - two'],
  ['a dash inside opening italics adds no second space', 'one *— two* three', 'one - two three'],
  ['a dash hugging both marker runs adds no spaces', 'one **—** two', 'one - two'],
  ['an en dash is left alone', 'Office hours are 9:30–5:30 – weekdays.', 'Office hours are 9:30–5:30 – weekdays.'],
  ['a dash inside link text', '[Plan — v2](https://example.com/p)', 'Plan - v2 (https://example.com/p)'],
];

const MARKDOWN_CASES: Array<[string, string, string]> = [
  ['bold markers are stripped', 'The **Urgent** bucket', 'The Urgent bucket'],
  ['underscore bold is stripped', '__Note__: call back', 'Note: call back'],
  ['italic is stripped', "That's *really* useful", "That's really useful"],
  ['bold italic is stripped', '***Now*** please', 'Now please'],
  ['headings become plain lines', '## Your week\nThree meetings.', 'Your week\nThree meetings.'],
  ['closing heading hashes go too', '### Today ###', 'Today'],
  ['list bullets stay', '- item\n* item\n+ item', '- item\n* item\n+ item'],
  ['a bullet with a dash keeps both as hyphens', '- **Urgent** — today', '- Urgent - today'],
  ['nested bullets stay as written', '- top\n  - nested', '- top\n  - nested'],
  ['numbered lists keep their numbers', '1. **One**\n2. Two', '1. One\n2. Two'],
  ['a heading inside a bullet loses its marker', '- ## Today', '- Today'],
  ['numbering with a parenthesis stays as written', '1) **One**\n2) Two', '1) One\n2) Two'],
  ['a dashed thematic break is dropped, not kept as a bullet', 'Above\n- - -\nBelow', 'Above\n\nBelow'],
  ['a bullet list of labels keeps its bullets', '- **Urgent** — needs you today\n- **Handled** — done for you', '- Urgent - needs you today\n- Handled - done for you'],
  ['a setext underline is dropped', 'Above\n---\nBelow', 'Above\n\nBelow'],
  ['a quoted setext underline keeps its quote prefix', '> Agenda\n> ===', '> Agenda\n> '],
  ['a link definition before a setext heading stays', '[agenda]: https://example.com/a\nAgenda\n===\nSee [agenda].', '[agenda]: https://example.com/a\nAgenda\n\nSee [agenda].'],
  ['a starred thematic break is dropped', 'Above\n\n***\n\nBelow', 'Above\n\n\n\nBelow'],
  ['an unpaired bold marker stays as written', '**Urgent needs you', '**Urgent needs you'],
  ['an asterisk used as multiplication stays', '5 * 3 = 15', '5 * 3 = 15'],
  ['an exponent stays', '2**10 is 1024', '2**10 is 1024'],
  ['bold inside a word follows CommonMark', 'key ab**cd**ef here', 'key abcdef here'],
  ['a footnote asterisk stays', 'Prices marked * are estimates.', 'Prices marked * are estimates.'],
  ['a trailing footnote asterisk stays', 'Fees apply*', 'Fees apply*'],
  ['a snake_case word stays', 'The my_file_name field', 'The my_file_name field'],
  ['bold around a URL is stripped without touching the URL', '**See https://example.com/x**', 'See https://example.com/x'],
  ['a signature blank of underscores stays', 'Sign here: ________', 'Sign here: ________'],
  ['a run of asterisks stays', 'Use *** for emphasis', 'Use *** for emphasis'],
  ['an unpaired marker inside a token stays', 'Call 555-**867-5309', 'Call 555-**867-5309'],
  ['a bullet behind a leading dash stays', '— * foo', '* foo'],
  ['a Unicode bullet stays', '• Urgent\n• Handled', '• Urgent\n• Handled'],
  ['nested dash bullets stay', '- - item', '- - item'],
  ['bold around a bullet leaves the bullet', '**- first**', '- first'],
  ['a bullet in front of a fence does not open it', '- ```\n**a**\n```\n**b**', '- ```\na\n```\n**b**'],
  ['prose after a fenced block is still converted', '```js\nconst x = 1;\n```\n**Done** — thanks.', '```js\nconst x = 1;\n```\nDone - thanks.'],
  ['an HTML entity stays as written', 'Q&amp;A **today**', 'Q&amp;A today'],
];

const UNTOUCHED_CASES: Array<[string, string]> = [
  ['blank lines between paragraphs', 'First paragraph.\n\nSecond paragraph.'],
  ['a URL followed by a code span', 'See https://example.com/`x` now'],
  ['an inline code span', 'Run `**raw** — as is` now'],
  ['a double-backtick code span holding a backtick', 'Run `` `**raw** — as is` `` now'],
  ['a triple-backtick span mid-line', 'Use ```**raw** — x``` here'],
  ['a fenced code block', '```\n**raw** — text\n- item\n```'],
  ['a fenced block with a language tag', '```js\n**raw** — text\n```'],
  ['a tilde fence', '~~~\n**raw** — text\n~~~'],
  ['a fence with a longer closer', '```\n**raw**\n````'],
  ['an indented code block', 'Run this:\n\n    **raw** — text'],
  ['a bare URL ending in an em dash', 'See https://example.com/a—b now'],
  ['a bracketed URL with an em dash', 'See [https://example.com/plan—draft]'],
  ['a bracketed URL with underscores in its path', 'See [https://example.com/docs/__init__.py]'],
  ['a bracketed URL with a dash after an emphasis-like segment', 'See [https://example.com/docs/__init__.py—reference]'],
  ['a bracketed URL with a dash after a starred segment', 'See [https://example.com/*a*—b]'],
  ['a bracketed URL with an emphasis-like segment','See [https://example.com/*a*/b]'],
  ['a URL', 'See https://example.com/a__b__c/**x**/—y here.'],
  ['plain text', 'Your 3pm moved to Friday. Nothing else changed.'],
];

describe('toPlainChatText — em dashes (#2886)', () => {
  it.each(EM_DASH_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });

  it('leaves no em dash in any converted sentence', () => {
    for (const [, input] of EM_DASH_CASES) {
      expect(toPlainChatText(input)).not.toContain('—');
    }
  });
});

describe('toPlainChatText — markdown (#2886)', () => {
  it.each(MARKDOWN_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });
});

const LINK_CASES: Array<[string, string, string]> = [
  ['a link shows its text and its URL', 'See [the agenda](https://example.com/agenda) first.', 'See the agenda (https://example.com/agenda) first.'],
  ['a link whose text is its URL shows the URL once', '[https://example.com/a](https://example.com/a)', 'https://example.com/a'],
  ['a www link', '[site](www.example.com/x)', 'site (www.example.com/x)'],
  ['a mailto link', 'Write [Sam](mailto:sam@example.com).', 'Write Sam (mailto:sam@example.com).'],
  ['parentheses inside the URL', 'Read [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) today.', 'Read Foo (https://en.wikipedia.org/wiki/Foo_(bar)) today.'],
  ['two links on one line', '[a](https://a.example) and [b](https://b.example)', 'a (https://a.example) and b (https://b.example)'],
  ['markdown inside the link text', '[**Docs**](https://example.com/docs)', 'Docs (https://example.com/docs)'],
  ['an angle-bracket autolink stays', 'See <https://example.com/**x**> now', 'See <https://example.com/**x**> now'],
  ['an angle-bracket destination has its spaces encoded', '[a](<https://example.com/a b>)', 'a (https://example.com/a%20b)'],
  ['a tab in an angle-bracket destination is encoded too', '[a](<https://example.com/a\tb>)', 'a (https://example.com/a%09b)'],
  ['a link with another scheme stays a link', '[a](ftp://example.com)', '[a](ftp://example.com)'],
  ['an escape in the URL is decoded', '[a](https://x.example/a\\_b)', 'a (https://x.example/a_b)'],
  ['a link title is dropped', '[a](https://example.com "Example")', 'a (https://example.com)'],
  ['a bare URL is untouched', 'Go to https://example.com/a_(b) now', 'Go to https://example.com/a_(b) now'],
  ['brackets that are not a link stay', 'Item [1] and arr[0](x) stay', 'Item [1] and arr[0](x) stay'],
  ['a link wrapped inside a quote keeps its URL', '> [Agenda](\n> https://example.com/agenda)', '> Agenda (https://example.com/agenda)'],
  ['a link title on a quoted line keeps its URL', '> [a](https://example.com\n> "t")', '> a (https://example.com)'],
  ['a link inside a code span stays', 'Type `[a](https://example.com)` as written', 'Type `[a](https://example.com)` as written'],
];

// Left out of the idempotence check on purpose: an escape's output is the literal
// character, which a second pass would read as markdown. Nothing runs the pass twice.
const ESCAPE_CASES: Array<[string, string, string]> = [
  ['an escaped asterisk keeps its asterisk', '\\*not\\* final', '*not* final'],
  ['an escaped underscore keeps its underscore', 'use 5\\_000', 'use 5_000'],
  ['escaped brackets are not a link', '\\[a\\](https://example.com)', '[a](https://example.com)'],
  ['an escape inside an email address', 'Email john\\_doe@example.com — today', 'Email john_doe@example.com - today'],
  ['a backslash before a letter stays', 'C:\\Users\\sam', 'C:\\Users\\sam'],
  ['an escaped backslash keeps one backslash', 'a \\\\* b', 'a \\* b'],
  ['a backslash inside a code span stays', 'Type `\\*` here', 'Type `\\*` here'],
  ['escaped backticks are literal, not a code span', '\\`word\\` here', '`word` here'],
];

describe('toPlainChatText — dropped leading dash', () => {
  // Out of the idempotence check: dropping the dash leaves a heading a second pass reads.
  it('leaves the markdown behind it as written', () => {
    expect(toPlainChatText('— # Heading')).toBe('# Heading');
  });
});

describe('toPlainChatText — backslash escapes', () => {
  it.each(ESCAPE_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });
});

describe('toPlainChatText — markdown links', () => {
  it.each(LINK_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });
});

describe('toPlainChatText — protected text', () => {
  it.each(UNTOUCHED_CASES)('leaves %s as written', (_name, input) => {
    expect(toPlainChatText(input)).toBe(input);
  });

  it('converts the prose around a code span', () => {
    expect(toPlainChatText('**Run** `a — b` — then wait.')).toBe('Run `a — b` - then wait.');
  });

  it('normalises CRLF line endings', () => {
    expect(toPlainChatText('- one\r\n- two')).toBe('- one\n- two');
  });
});

describe('toPlainChatText — idempotence', () => {
  it('a second pass changes nothing', () => {
    const inputs = [...EM_DASH_CASES, ...MARKDOWN_CASES, ...LINK_CASES].map(([, input]) => input)
      .concat(UNTOUCHED_CASES.map(([, input]) => input));
    for (const input of inputs) {
      const once = toPlainChatText(input);
      expect(toPlainChatText(once)).toBe(once);
    }
  });
});

describe('plain-text channels', () => {
  it('covers Signal and SMS only', () => {
    expect(isPlainTextChannel('signal')).toBe(true);
    expect(isPlainTextChannel('sms')).toBe(true);
    for (const channel of ['email', 'slack', 'web', 'voice', 'http', 'scheduler', undefined]) {
      expect(isPlainTextChannel(channel)).toBe(false);
    }
  });

  it('converts text for a plain-text channel and leaves other channels alone', () => {
    expect(plainTextForChannel('signal', '**Hi** — there')).toBe('Hi - there');
    expect(plainTextForChannel('email', '**Hi** — there')).toBe('**Hi** — there');
    expect(plainTextForChannel(undefined, '**Hi** — there')).toBe('**Hi** — there');
  });
});
