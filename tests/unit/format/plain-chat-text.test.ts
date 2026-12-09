import { describe, expect, it } from 'vitest';
import { isPlainTextChannel, plainTextForChannel, toPlainChatText } from '../../../src/format/plain-chat-text.js';

// Em dash replacement (#2886). Each row is a sentence shape a chat reply really takes; the
// expected text is what a person would have typed without the dash.
const EM_DASH_CASES: Array<[string, string, string]> = [
  ['a short afterthought takes a comma', 'Connected — thanks.', 'Connected, thanks.'],
  ['a new clause becomes a new sentence', "Your mailbox is connected — I'll skim it in the background.", "Your mailbox is connected. I'll skim it in the background."],
  ['a clause after a long lead-in becomes a sentence', "Now, what you'll see in your inbox — every message lands in one of six buckets:", "Now, what you'll see in your inbox. Every message lands in one of six buckets:"],
  ['a curly apostrophe still reads as a clause', 'Connected — I’ll skim it now.', 'Connected. I’ll skim it now.'],
  ['a short label takes a colon', 'Urgent — reaches you on your usual channel.', 'Urgent: reaches you on your usual channel.'],
  ['a label before a question takes a colon', 'Quick question — do you want me to hold Friday?', 'Quick question: do you want me to hold Friday?'],
  ['a label before a list takes a colon', 'Three buckets — Urgent, Handled and Drafted.', 'Three buckets: Urgent, Handled and Drafted.'],
  ['an appositive takes a comma', "I'm Curia — your new chief of staff.", "I'm Curia, your new chief of staff."],
  ['a trailing qualifier takes a comma', 'Warm and direct, with a light touch of humour — never gushing, never stiff.', 'Warm and direct, with a light touch of humour, never gushing, never stiff.'],
  ['a contrast takes a comma', "It's Tuesday — not Monday.", "It's Tuesday, not Monday."],
  ['an acknowledgment is not a label', 'Done — moved your 3pm to Friday.', 'Done, moved your 3pm to Friday.'],
  ['a capitalised continuation after an acknowledgment is a sentence', 'Thanks — Sam will call you back.', 'Thanks. Sam will call you back.'],
  ['a parenthetical pair takes two commas', 'The deep dive — which takes about a day — starts now.', 'The deep dive, which takes about a day, starts now.'],
  ['a pair whose middle is a clause splits into sentences', "Connected — I'm skimming it now — you'll hear from me by Friday.", "Connected. I'm skimming it now. You'll hear from me by Friday."],
  ['an unspaced dash is handled like a spaced one', "It's done—it was quick.", "It's done. It was quick."],
  ['a dash before a list on the next lines becomes a colon', "Here's what I found —\n1. One\n2. Two", "Here's what I found:\n1. One\n2. Two"],
  ['a dash at the very end is dropped', 'Talk soon —', 'Talk soon'],
  ['a dash at the start of a line is dropped', 'Best,\n— Curia', 'Best,\nCuria'],
  ['a dash after sentence punctuation is dropped and the next word capitalised', 'Thanks! — talk soon.', 'Thanks! Talk soon.'],
  ['a dash before punctuation is dropped', 'That one —, the other one.', 'That one, the other one.'],
  ['a number range keeps its meaning as an en dash', 'Open 9—5 on weekdays.', 'Open 9–5 on weekdays.'],
  ['a range before an aside is not paired with it', 'Open 9—5 — weekdays only.', 'Open 9–5, weekdays only.'],
  ['a range after an aside is not paired with it', 'The office is open — Monday 9—5.', 'The office is open, Monday 9–5.'],
  ['two ranges in one sentence', 'Open 9—12 and 2—5.', 'Open 9–12 and 2–5.'],
  ['an en dash range is left alone', 'Office hours are 9:30–5:30.', 'Office hours are 9:30–5:30.'],
  ['a spaced time range stays a range', 'Meet 3pm — 4pm Friday.', 'Meet 3pm–4pm Friday.'],
  ['a spaced number range stays a range', 'It takes 2 — 3 hours.', 'It takes 2–3 hours.'],
  ['a colon is not doubled', 'Note: urgent — call back today please.', 'Note: urgent, call back today please.'],
];

const MARKDOWN_CASES: Array<[string, string, string]> = [
  ['bold markers are stripped', 'The **Urgent** bucket', 'The Urgent bucket'],
  ['underscore bold is stripped', '__Note__: call back', 'Note: call back'],
  ['italic is stripped', "That's *really* useful", "That's really useful"],
  ['bold italic is stripped', '***Now*** please', 'Now please'],
  ['headings become plain lines', '## Your week\nThree meetings.', 'Your week\nThree meetings.'],
  ['closing heading hashes go too', '### Today ###', 'Today'],
  ['dash list markers become plain lines', '- first\n- second', 'first\nsecond'],
  ['star and plus list markers become plain lines', '* first\n+ second', 'first\nsecond'],
  ['nested list markers lose their indent', '- top\n  - nested', 'top\nnested'],
  ['numbered lists keep their numbers', '1. **One**\n2. Two', '1. One\n2. Two'],
  ['a bullet list of labels reads as labelled lines', '- **Urgent** — needs you today\n- **Handled** — done for you', 'Urgent: needs you today\nHandled: done for you'],
  ['a fence on a list-marker line stays verbatim (#2897)', '- ```\n**a**\n```\n**b**', '```\n**a**\n```\nb'],
  ['a line of dashes under text is a heading, so both lines stay', 'Above\n---\nBelow', 'Above\nBelow'],
  ['a dangling bold marker is dropped', '**Urgent needs you', 'Urgent needs you'],
  ['an asterisk used as multiplication stays', '5 * 3 = 15', '5 * 3 = 15'],
  ['an exponent stays', '2**10 is 1024', '2**10 is 1024'],
  ['bold markers inside a word are emphasis', 'key ab**cd**ef here', 'key abcdef here'],
  ['a footnote asterisk stays', 'Prices marked * are estimates.', 'Prices marked * are estimates.'],
  ['a trailing footnote asterisk stays', 'Fees apply*', 'Fees apply*'],
  ['a snake_case word stays', 'The my_file_name field', 'The my_file_name field'],
  ['bold around a URL is stripped without touching the URL', '**See https://example.com/x**', 'See https://example.com/x'],
  ['a signature blank of underscores stays', 'Sign here: ________', 'Sign here: ________'],
  ['a run of asterisks stays', 'Use *** for emphasis', 'Use *** for emphasis'],
  ['an unpaired marker inside a token stays', 'Call 555-**867-5309', 'Call 555-**867-5309'],
  ['a list marker behind a leading dash goes too', '— * foo', 'foo'],
  ['a heading behind a leading dash goes too', '— # Heading', 'Heading'],
  ['a Unicode bullet stays', '• Urgent\n• Handled', '• Urgent\n• Handled'],
  ['a nested bullet marker is removed in one pass', '- - item', 'item'],
  ['bold around a bullet marker is removed in one pass', '**- first**', 'first'],
];

const UNTOUCHED_CASES: Array<[string, string]> = [
  ['a four-backtick block holding a three-backtick line', '````\n**raw** — a\n```\n- item\n````'],
  ['a URL followed by a code span', 'See https://example.com/`x` now'],
  ['an inline code span', 'Run `**raw** — as is` now'],
  ['a double-backtick code span holding a backtick', 'Run `` `**raw** — as is` `` now'],
  ['a fenced code block', '```\n**raw** — text\n- item\n```'],
  ['plain text', 'Your 3pm moved to Friday. Nothing else changed.'],
];

// markdown-it keeps the code and drops the fence chrome it does not need.
const NORMALIZED_CODE_CASES: Array<[string, string, string]> = [
  ['a tilde fence becomes a backtick fence', '~~~\n**raw** — text\n- item\n~~~', '```\n**raw** — text\n- item\n```'],
  ['trailing text keeps the fence open', '~~~\n**raw**\n~~~ not a closing fence\n- item\n~~~', '```\n**raw**\n~~~ not a closing fence\n- item\n```'],
  ['a longer closing fence is just a close', '```\n**raw**\n````', '```\n**raw**\n```'],
  ['a shorter fence line stays inside the block', '~~~~\n**raw**\n~~~\n- item', '```\n**raw**\n~~~\n- item\n```'],
  ['an unclosed fence is closed', '```\n**raw** — text\n- item', '```\n**raw** — text\n- item\n```'],
  ['a triple-backtick span becomes one backtick', 'Use ```**raw** — x``` here', 'Use `**raw** — x` here'],
  ['a URL that contains markdown is read as markdown', 'See https://example.com/a__b__c/**x**/—y here.', 'See https://example.com/a__b__c/x/, y here.'],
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
  ['an em dash inside the link text', '[Plan — v2](https://example.com/p)', 'Plan, v2 (https://example.com/p)'],
  ['a link title is dropped', '[a](https://example.com "Example")', 'a (https://example.com)'],
  ['a bare URL is untouched', 'Go to https://example.com/a_(b) now', 'Go to https://example.com/a_(b) now'],
  ['brackets that are not a link stay', 'Item [1] and arr[0](x) stay', 'Item [1] and arr[0](x) stay'],
  ['a link inside a code span stays', 'Type `[a](https://example.com)` as written', 'Type `[a](https://example.com)` as written'],
];

describe('toPlainChatText — markdown links', () => {
  it.each(LINK_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });

  it('a second pass changes nothing', () => {
    for (const [, input] of LINK_CASES) {
      const once = toPlainChatText(input);
      expect(toPlainChatText(once)).toBe(once);
    }
  });
});

describe('toPlainChatText — protected text', () => {
  it.each(UNTOUCHED_CASES)('leaves %s as written', (_name, input) => {
    expect(toPlainChatText(input)).toBe(input);
  });

  it.each(NORMALIZED_CODE_CASES)('%s', (_name, input, expected) => {
    expect(toPlainChatText(input)).toBe(expected);
  });

  it('converts the prose around a code span', () => {
    expect(toPlainChatText('**Run** `a — b` — then wait.')).toBe('Run `a — b`, then wait.');
  });

  it('drops placeholder sentinels already in the input rather than letting them resolve', () => {
    expect(toPlainChatText('a\uE0000\uE001b')).toBe('a0b');
  });

  it('normalises CRLF line endings', () => {
    expect(toPlainChatText('- one\r\n- two')).toBe('one\ntwo');
  });
});

describe('toPlainChatText — idempotence', () => {
  it('a second pass changes nothing', () => {
    const inputs = [...EM_DASH_CASES, ...MARKDOWN_CASES, ...NORMALIZED_CODE_CASES].map(([, input]) => input)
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
    expect(plainTextForChannel('signal', '**Hi** — there')).toBe('Hi, there');
    expect(plainTextForChannel('email', '**Hi** — there')).toBe('**Hi** — there');
    expect(plainTextForChannel(undefined, '**Hi** — there')).toBe('**Hi** — there');
  });
});
