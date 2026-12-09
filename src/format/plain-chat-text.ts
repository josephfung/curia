// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886, #2897).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// the em dashes a model writes in nearly every sentence read as machine-written. The
// gateway runs this pass on what it sends to those channels, and the runtime on the
// reply it stores for them, so the conversation history the model reads next is plain
// too.
//
// markdown-it turns the message into HTML. html-to-text turns that HTML into lines.
// The em-dash rules then run on those lines. Code is parked first, so a dash inside
// it is never rewritten.

import { createRequire } from 'node:module';
import MarkdownIt from 'markdown-it';

// html-to-text ships no types. Load its CommonJS build and type the one call this file makes.
const _require = createRequire(import.meta.url);
const { convert } = _require('html-to-text') as {
  convert(html: string, options?: object): string;
};

/** Channels whose clients show text exactly as sent: no markdown rendering. */
const PLAIN_TEXT_CHANNELS: ReadonlySet<string> = new Set(['signal', 'sms']);

export function isPlainTextChannel(channel: string | undefined): boolean {
  return channel !== undefined && PLAIN_TEXT_CHANNELS.has(channel);
}

/** The text as it goes out on `channel`: plain for Signal and SMS, unchanged otherwise. */
export function plainTextForChannel(channel: string | undefined, text: string): string {
  return isPlainTextChannel(channel) ? toPlainChatText(text) : text;
}

// A parked span's index. Stripped from the input first, so text cannot forge one.
const PARK_OPEN = '\uE000';
const PARK_CLOSE = '\uE001';
const SENTINELS = /[\uE000\uE001]/g;
const PLACEHOLDER = /\uE000(\d+)\uE001/g;

// `breaks` keeps a newline inside a paragraph, so a second pass does not join the lines.
const markdown = new MarkdownIt('commonmark', { html: false, linkify: false, breaks: true });

/** Destinations we print. Anything else, such as `[0](x)`, stays written as a markdown link. */
const LINK_TARGET = /^(?:https?:\/\/|mailto:|tel:|www\.)/i;

/** A fence that opens on a list-marker line. CommonMark keeps its body only when that body is indented. */
const LIST_FENCE = /^(\s*)(?:[-*+]|\d+[.)])\s+((`{3,}|~{3,}).*)$/;

interface HtmlNode {
  type?: string;
  data?: string;
  children?: HtmlNode[];
  attribs?: Record<string, string>;
}

interface TextBuilder {
  addInline(text: string): void;
  openBlock(options: { leadingLineBreaks: number }): void;
  closeBlock(options: { trailingLineBreaks: number }): void;
  pushWordTransform(fn: (value: string) => string): void;
  popWordTransform(): void;
}

type Walk = (nodes: HtmlNode[], builder: TextBuilder) => void;

/**
 * Convert LLM-authored chat text to plain text for a channel that renders none of it.
 * Running it twice gives the same text as running it once.
 */
export function toPlainChatText(input: string): string {
  const parked: string[] = [];
  const park = (text: string): string => {
    parked.push(text);
    return `${PARK_OPEN}${parked.length - 1}${PARK_CLOSE}`;
  };
  const source = input.replace(SENTINELS, '').replace(/\r\n?/g, '\n');
  const html = markdown.render(indentListFences(source));
  const text = convert(html, {
    wordwrap: false,
    formatters: {
      chatLink: (elem: HtmlNode, walk: Walk, builder: TextBuilder) => formatLink(elem, walk, builder),
      chatFence: (elem: HtmlNode, _walk: Walk, builder: TextBuilder) => formatFence(elem, builder, park),
      chatCode: (elem: HtmlNode, _walk: Walk, builder: TextBuilder) => {
        builder.addInline(park(codeSpan(textContent(elem))));
      },
    },
    selectors: [
      { selector: 'a', format: 'chatLink' },
      { selector: 'pre', format: 'chatFence' },
      { selector: 'code', format: 'chatCode' },
      ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol'].map((selector) => ({
        selector,
        options: {
          uppercase: false,
          leadingLineBreaks: 1,
          trailingLineBreaks: 1,
          ...(selector === 'ul' ? { itemPrefix: '\u200B' } : {}),
        },
      })),
      { selector: 'hr', options: { length: 0, leadingLineBreaks: 1, trailingLineBreaks: 1 } },
    ],
  }).replaceAll('\u200B', '');
  const lines = text.replace(/^\n+|\n+$/g, '').split('\n').map((line) => line.replace(/^[ \t]+/, ''));
  const lastFilled = lines.findLastIndex((line) => line.trim() !== '');
  const plain = lines.map((line, index) => plainLine(line, index < lastFilled)).join('\n');
  return plain.replace(PLACEHOLDER, (_match, idx: string) => parked[Number(idx)] ?? '');
}

/** Em dashes, then a marker a dash was hiding (`— * foo`) or a `**` left without its pair. */
function plainLine(line: string, moreBelow: boolean): string {
  const dashed = replaceEmDashes(line, moreBelow);
  const stripped = dropDanglingMarker(dashed.replace(/^(?:[-*+]\s+|#{1,6}\s+)/, ''));
  return stripped === dashed ? dashed : replaceEmDashes(stripped, moreBelow);
}

/** `**Urgent` and `done**` go. `2**10`, `555-**867` and a run of markers stay. */
function dropDanglingMarker(line: string): string {
  return line.replace(/(?<![*_])(?:\*\*|__)(?![*_])/g, (marker, offset: number, whole: string) => {
    const before = whole.charAt(offset - 1);
    const after = whole.charAt(offset + marker.length);
    const openEdge = /^\s?$/.test(before) && /\S/.test(after);
    const closeEdge = /^\s?$/.test(after) && /\S/.test(before);
    return openEdge || closeEdge ? '' : marker;
  });
}

function formatLink(elem: HtmlNode, walk: Walk, builder: TextBuilder): void {
  const href = elem.attribs?.href ?? '';
  const real = LINK_TARGET.test(href);
  const words: string[] = [];
  builder.pushWordTransform((value) => {
    if (value) words.push(value);
    return real ? value : '';
  });
  walk(elem.children ?? [], builder);
  builder.popWordTransform();
  const label = words.join(' ');
  if (!real) {
    builder.addInline(href === '' ? label : `[${label}](${href})`);
    return;
  }
  if (label !== href) builder.addInline(` (${href})`);
}

/** A code span that parses back to the same characters. */
function codeSpan(content: string): string {
  let size = 1;
  for (const run of content.match(/`+/g) ?? []) size = Math.max(size, run.length + 1);
  const mark = '`'.repeat(size);
  const pad = content.startsWith('`') || content.endsWith('`') ? ' ' : '';
  return `${mark}${pad}${content}${pad}${mark}`;
}

function formatFence(elem: HtmlNode, builder: TextBuilder, park: (text: string) => string): void {
  let body = textContent(elem);
  if (body !== '' && !body.endsWith('\n')) body += '\n';
  // Longer than any backtick run in the body, so a second pass does not close the fence early.
  let size = 3;
  for (const run of body.match(/`{3,}/g) ?? []) size = Math.max(size, run.length + 1);
  const mark = '`'.repeat(size);
  builder.openBlock({ leadingLineBreaks: 1 });
  builder.addInline(park(`${mark}\n${body}${mark}`));
  builder.closeBlock({ trailingLineBreaks: 1 });
}

function textContent(node: HtmlNode): string {
  if (node.type === 'text') return node.data ?? '';
  return (node.children ?? []).map(textContent).join('');
}

/** Indent the body of a fence that starts on a list marker, so markdown-it keeps the code inside the fence. */
function indentListFences(source: string): string {
  const lines = source.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i]!.match(LIST_FENCE);
    if (!open) {
      out.push(lines[i]!);
      continue;
    }
    const marker = open[2]![0]!;
    let count = 0;
    while (open[2]![count] === marker) count++;
    out.push(lines[i]!);
    for (i += 1; i < lines.length; i++) {
      out.push(`  ${lines[i]}`);
      if (isClosingFence(lines[i]!, marker, count)) break;
    }
  }
  return out.join('\n');
}

function isClosingFence(line: string, marker: string, count: number): boolean {
  const trimmed = line.trim();
  let n = 0;
  while (trimmed[n] === marker) n++;
  return n >= count && trimmed.slice(n).trim() === '';
}


// ---------------------------------------------------------------------------
// Em dashes
// ---------------------------------------------------------------------------

/** First words that open an independent clause: a dash before one becomes a full stop. */
const CLAUSE_OPENERS: ReadonlySet<string> = new Set([
  'i', "i'm", "i'll", "i've", "i'd",
  'we', "we're", "we'll", "we've", "we'd",
  'you', "you're", "you'll", "you've", "you'd",
  'it', "it's", "it'll",
  'they', "they're", "they'll", "they've",
  'he', 'she', "he's", "she's",
  "there's", "here's", "that's",
  'nothing', 'everything', 'everyone', 'someone', 'nobody', 'every', 'each', 'none',
]);

/** Short replies that open a message but are not a label for what follows. */
const ACKNOWLEDGMENTS: ReadonlySet<string> = new Set([
  'thanks', 'thank you', 'done', 'got it', 'sure', 'ok', 'okay', 'great', 'perfect', 'noted',
  'understood', 'connected', 'sorry', 'yes', 'no', 'absolutely', 'will do', 'all set', 'good', 'nice',
]);

/** A label is at most this many words: "Urgent", "Quick question", "Three buckets". */
const LABEL_MAX_WORDS = 3;
/** A remainder of at most this many words is an afterthought: "thanks.", "not Monday.". */
const AFTERTHOUGHT_MAX_WORDS = 2;

/** Text ending in a number or a time of day: the left side of a range. */
const NUMBER_END = /\d(?:\s?[ap]m)?$/i;

function firstWord(text: string): string {
  const word = text.trimStart().split(/\s+/, 1)[0] ?? '';
  return word.replace(/’/g, "'").replace(/[^\w']+$/, '').toLowerCase();
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}

/** The text up to the end of its sentence. */
function toSentenceEnd(text: string): string {
  const end = text.search(/[.!?](?=\s|$)/);
  return end === -1 ? text : text.slice(0, end + 1);
}

/** The current sentence of the text written so far. */
function sentenceSoFar(text: string): string {
  const boundaries = [...text.matchAll(/[.!?]\s+/g)];
  const last = boundaries[boundaries.length - 1];
  return last ? text.slice(last.index + last[0].length) : text;
}

function capitalize(text: string): string {
  return text.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

/** Whether the words before a dash are a label for what follows it. */
function isLabel(before: string): boolean {
  const sentence = sentenceSoFar(before).trim();
  if (sentence.includes(':')) return false;
  if (wordCount(sentence) > LABEL_MAX_WORDS) return false;
  if (CLAUSE_OPENERS.has(firstWord(sentence))) return false;
  return !ACKNOWLEDGMENTS.has(sentence.toLowerCase().replace(/[^\p{L}\s]+$/u, ''));
}

/**
 * Join `before` and `after` across one em dash, whatever its spacing;
 * `moreBelow` says whether non-blank lines follow this one.
 */
function joinAcrossDash(before: string, after: string, moreBelow: boolean): string {
  const left = before.trimEnd();
  const right = after.trimStart();

  // At the start of a line ("— Curia"): the dash goes.
  if (left === '') return right;
  // At the end of a line: a colon when more follows below (a list), otherwise nothing.
  if (right === '') return moreBelow && !/[.!?,;:]$/.test(left) ? `${left}:` : left;
  // A range written with an em dash ("9—5", "3pm — 4pm") keeps its meaning as an en dash.
  if (NUMBER_END.test(left) && /^\d/.test(right)) return `${left}–${right}`;
  // Punctuation already ends the words before it: the dash adds nothing.
  if (/[.!?]$/.test(left)) return `${left} ${capitalize(right)}`;
  if (/[,;:]$/.test(left)) return `${left} ${right}`;
  if (/^[.!?,;:)]/.test(right)) return `${left}${right}`;

  // A clause after the dash stands as its own sentence.
  if (CLAUSE_OPENERS.has(firstWord(right))) return `${left}. ${capitalize(right)}`;
  // A word or two to the end of the sentence is an afterthought.
  if (wordCount(toSentenceEnd(right)) <= AFTERTHOUGHT_MAX_WORDS) return `${left}, ${right}`;
  // "Urgent — reaches you": a label introduces what follows.
  if (isLabel(left)) return `${left}: ${right}`;
  // A capital after the dash means the writer started a new sentence.
  if (/^\p{Lu}/u.test(right)) return `${left}. ${right}`;
  return `${left}, ${right}`;
}

function replaceEmDashes(line: string, moreBelow: boolean): string {
  if (!line.includes('—')) return line;
  // [text, dash, text, dash, text, ...]
  const parts = line.split(/([ \t]*—[ \t]*)/);
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const segment = parts[i + 1] ?? '';
    const nextSep = parts[i + 2];
    // "X — aside — Y": a parenthetical pair takes two commas, unless the aside is a
    // clause of its own or ends a sentence.
    if (
      nextSep !== undefined
      && out.trim() !== ''
      && !/[.!?,;:]$/.test(out.trimEnd())
      && segment.trim() !== ''
      // "9—5 — weekdays": the first dash is a range, not the start of a pair.
      && !(NUMBER_END.test(out.trimEnd()) && /^\s*\d/.test(segment))
      // "open — Monday 9—5.": the second dash is a range, not the end of a pair.
      && !(NUMBER_END.test(segment.trimEnd()) && /^\s*\d/.test(parts[i + 3] ?? ''))
      && !/[.!?](?=\s|$)/.test(segment)
      && !CLAUSE_OPENERS.has(firstWord(segment))
    ) {
      const rest = parts[i + 3] ?? '';
      const restTrimmed = rest.trimStart();
      const closing = restTrimmed === '' || /^[.!?,;:)]/.test(restTrimmed) ? '' : ', ';
      out = `${out.trimEnd()}, ${segment.trim()}${closing}${restTrimmed}`;
      i += 2;
      continue;
    }
    out = joinAcrossDash(out, segment, moreBelow);
  }
  return out;
}
