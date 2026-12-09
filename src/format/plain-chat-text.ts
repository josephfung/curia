// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886, #2897).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// the em dashes a model writes in nearly every sentence read as machine-written. The
// gateway runs this pass on what it sends to those channels, and the runtime on the
// reply it stores for them, so the conversation history the model reads next is plain
// too.
//
// markdown-it decides where code, lists, emphasis and links are. This file only
// turns those tokens into plain lines, then applies the em-dash rules to the
// prose. Code is copied from the source so a dash inside it is never rewritten.

import MarkdownIt, { type Token } from 'markdown-it';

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

// html off: a raw tag stays text. linkify off: a bare URL is not rewritten.
const markdown = new MarkdownIt('commonmark', { html: false, linkify: false });

/** A fence that opens on a list-marker line. CommonMark keeps its body only when that body is indented. */
const LIST_FENCE = /^(\s*)(?:[-*+]|\d+[.)])\s+((`{3,}|~{3,}).*)$/;

/** Parked so `*` and dashes inside a bare URL are not tokens. A link's own URL is left alone. */
const URL_SPAN = /(?:https?:\/\/|www\.)[^\s<>]*[^\s<>*_.,;:!?)]/g;
const LINK_TARGET = /^(?:https?:\/\/|www\.|mailto:|tel:)/;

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
  const source = input.replace(SENTINELS, '').replace(/\r\n?/g, '\n').replace(
    URL_SPAN,
    (url, offset: number, whole: string) => (
      url.includes('](') || whole.slice(offset - 2, offset) === ']('
      || (whole[offset - 1] === '[' && whole.startsWith('](', offset + url.length))
        ? url
        : park(url)
    ),
  );
  const rendered = renderBlocks(markdown.parse(indentListFences(source), {}), source.split('\n'), 0, park);
  const lines = rendered.split('\n');
  let lastFilled = -1;
  lines.forEach((line, index) => { if (line.trim() !== '') lastFilled = index; });
  const plain = lines.map((line, index) => plainLine(line, index < lastFilled)).join('\n');
  let out = plain;
  for (let pass = 0; pass < 3 && PLACEHOLDER.test(out); pass++) {
    PLACEHOLDER.lastIndex = 0;
    out = out.replace(PLACEHOLDER, (_m, idx: string) => parked[Number(idx)] ?? '');
  }
  return out;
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

/** Indent the body of a fence that starts on a list marker, so the code stays inside the fence. */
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

function renderBlocks(tokens: Token[], lines: string[], lastEnd: number, park: (text: string) => string): string {
  const chunks: string[] = [];
  const push = (map: [number, number] | null, text: string): void => {
    if (map) {
      for (let line = lastEnd; line < map[0]; line++) chunks.push('');
      lastEnd = map[1];
    }
    chunks.push(text);
  };
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token.type === 'fence' || token.type === 'code_block') {
      push(token.map, park(verbatim(lines, token)));
      i++;
    } else if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const close = token.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close';
      const inner: Token[] = [];
      i++;
      let depth = 1;
      while (i < tokens.length && depth > 0) {
        const next = tokens[i]!;
        if (next.type === token.type) depth++;
        if (next.type === close) depth--;
        if (depth > 0) inner.push(next);
        i++;
      }
      push(token.map, renderList(inner, lines, token.type === 'ordered_list_open', park));
    } else if (token.type === 'heading_open' || token.type === 'paragraph_open') {
      const inline = tokens[i + 1];
      let text = inline?.type === 'inline' ? renderInline(inline, park) : '';
      text = text.replace(/^(?:[-*+]\s+|#{1,6}\s+)/, '');
      const thematic = token.type === 'heading_open' && /^[-_*]$/.test(token.markup);
      push(token.map ?? inline?.map ?? null, thematic ? `${text}\n` : text);
      i += inline?.type === 'inline' ? 3 : 1;
    } else if (token.type === 'hr') {
      push(token.map, '');
      i++;
    } else {
      i++;
    }
  }
  return chunks.join('\n');
}

function renderList(tokens: Token[], lines: string[], ordered: boolean, park: (text: string) => string): string {
  const items: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i]!.type !== 'list_item_open') {
      i++;
      continue;
    }
    const open = tokens[i]!;
    const inner: Token[] = [];
    i++;
    let depth = 1;
    while (i < tokens.length && depth > 0) {
      const next = tokens[i]!;
      if (next.type === 'list_item_open') depth++;
      if (next.type === 'list_item_close') depth--;
      if (depth > 0) inner.push(next);
      i++;
    }
    const start = inner.find((token) => token.map)?.map?.[0] ?? 0;
    let body = renderBlocks(inner, lines, start, park);
    if (ordered) body = `${open.info || '1'}${open.markup || '.'} ${body}`;
    items.push(body);
  }
  return items.join('\n');
}

/** The original fence. A list marker on the opening line is dropped. */
function verbatim(lines: string[], token: Token): string {
  if (!token.map) return `${token.markup}\n${token.content}${token.markup}`;
  const slice = lines.slice(token.map[0], token.map[1]);
  if (slice.length > 0) slice[0] = slice[0]!.replace(/^(\s*)(?:[-*+]|\d+[.)])\s+(?=[`~]{3,})/, '$1');
  return slice.join('\n');
}

function renderInline(inline: Token, park: (text: string) => string): string {
  const children = inline.children ?? [];
  let rest = inline.content;
  let out = '';
  const keep: boolean[] = [];
  let link: { href: string; text: string; raw: boolean } | null = null;
  const emit = (piece: string): void => {
    if (link) link.text += piece;
    else out += piece;
  };
  const consume = (marker: string): void => {
    const at = rest.indexOf(marker);
    if (at >= 0) rest = rest.slice(at + marker.length);
  };
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === 'text') {
      emit(child.content);
      consume(child.content);
    } else if (child.type === 'softbreak' || child.type === 'hardbreak') {
      emit('\n');
      consume('\n');
    } else if (child.type === 'code_inline') {
      const taken = takeCode(rest, child.markup, child.content);
      emit(park(taken.span));
      rest = taken.rest;
    } else if (child.type === 'link_open') {
      const href = String(child.attrGet('href') ?? '');
      link = { href, text: '', raw: !LINK_TARGET.test(href) };
      consume('[');
    } else if (child.type === 'link_close' && link) {
      const done = link;
      link = null;
      consume(')');
      emit(done.raw
        ? `[${done.text}](${done.href})`
        : done.text.trim() === done.href ? done.href : `${done.text} (${done.href})`);
    } else if (child.type === 'strong_open' || child.type === 'em_open') {
      const close = child.type === 'strong_open' ? 'strong_close' : 'em_close';
      let end = i + 1;
      while (end < children.length && children[end]!.type !== close) end++;
      const internal = endsWithWord(children[i - 1]) || startsWithWord(children[end + 1]);
      keep.push(internal);
      if (internal) emit(child.markup);
      consume(child.markup);
    } else if (child.type === 'strong_close' || child.type === 'em_close') {
      if (keep.pop()) emit(child.markup);
      consume(child.markup);
    }
  }
  return out;
}

/** markdown-it drops one space from each end of a code span. Copy the source instead. */
function takeCode(source: string, markup: string, content: string): { span: string; rest: string } {
  const openAt = source.indexOf(markup);
  if (openAt < 0) return { span: `${markup}${content}${markup}`, rest: source };
  const start = openAt + markup.length;
  let body = content;
  if (!source.startsWith(body, start) && source.startsWith(` ${body}`, start)) body = ` ${body}`;
  if (source.startsWith(`${body} ${markup}`, start)) body += ' ';
  const end = start + body.length + markup.length;
  return { span: source.slice(openAt, end), rest: source.slice(end) };
}

function endsWithWord(token: Token | undefined): boolean {
  return token?.type === 'text' && /\w$/.test(token.content);
}

function startsWithWord(token: Token | undefined): boolean {
  return token?.type === 'text' && /^\w/.test(token.content);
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
