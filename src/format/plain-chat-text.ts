// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886, #2897).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// the em dashes a model writes in nearly every sentence read as machine-written. The
// gateway runs this pass on what it sends to those channels, and the runtime on the
// reply it stores for them, so the conversation history the model reads next is plain
// too.
//
// Fences, lists, emphasis pairs and links come from markdown-it's tokens. A fence
// that opens on a list-marker line is indented before the parse so the code stays
// inside the fence, then emitted from the original lines. Em dashes, and a marker
// markdown-it leaves as plain text (`**Urgent`, `— * foo`), are still decided on
// those finished lines. Code is parked first, so a dash inside it stays.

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

// Private-use sentinels around a parked code span. Stripped from the input first, so
// text cannot forge a placeholder.
const PARK_OPEN = '\uE000';
const PARK_CLOSE = '\uE001';
const SENTINELS = /[\uE000\uE001]/g;
const PLACEHOLDER = /\uE000(\d+)\uE001/g;

// CommonMark, so a fence, a list and an emphasis pair are tokens rather than a regex.
// html off: a raw tag stays text. linkify off: a bare URL is not rewritten.
const markdown = new MarkdownIt('commonmark', { html: false, linkify: false });

/** A fence that opens on a list-marker line. CommonMark only keeps it in the item when the body is indented. */
const LIST_FENCE = /^(\s*)(?:[-*+]|\d+[.)])\s+((`{3,}|~{3,})(.*))$/;

/**
 * A URL may hold `*`, `__` or a dash. It does not end in a marker or sentence punctuation,
 * so `**https://x.com/a**` keeps its link intact and loses its bold. Parked before the
 * parse, so those characters are never tokens.
 */
const URL_SPAN = /(?:https?:\/\/|www\.)[^\s<>]*[^\s<>*_.,;:!?)]/g;

/** A link this pass rewrites. `[0](x)` is not one. */
const LINK_TARGET = /^(?:https?:\/\/|www\.|mailto:|tel:)/;

/**
 * Convert LLM-authored chat text to plain text for a channel that renders none of it:
 * markdown emphasis, headings and list markers are removed, and each em dash is replaced
 * with the punctuation a person would have typed. En dashes are left alone (number
 * ranges). Running it twice gives the same text as running it once.
 */
export function toPlainChatText(input: string): string {
  const parked: string[] = [];
  const park = (text: string): string => {
    parked.push(text);
    return `${PARK_OPEN}${parked.length - 1}${PARK_CLOSE}`;
  };
  const source = input
    .replace(SENTINELS, '')
    .replace(/\r\n?/g, '\n')
    .replace(URL_SPAN, (url, offset: number, whole: string) => {
      // The match can run from a label into its destination (`[url](url)`). That
      // pair stays, so the link rewrite still sees it. A destination, and a label
      // that is itself the URL, stay too. Anywhere else the URL is parked so `*`
      // and dashes inside it are never tokens.
      if (url.includes('](')) return url;
      if (whole.slice(offset - 2, offset) === '](') return url;
      const wholeLabel = whole[offset - 1] === '['
        && whole.slice(offset + url.length, offset + url.length + 2) === '](';
      return wholeLabel ? url : park(url);
    });
  const tokens = markdown.parse(indentListFences(source), {});
  const rendered = renderBlocks(tokens, source.split('\n'), 0, park);
  // Em dashes are decided on the finished lines, so a dash at the end of a paragraph
  // can see the list below it. Parked code is still a placeholder here.
  const lines = rendered.split('\n');
  let lastFilled = -1;
  lines.forEach((line, index) => { if (line.trim() !== '') lastFilled = index; });
  const plain = lines.map((line, index) => plainLine(line, index < lastFilled)).join('\n');
  return restoreAll(plain, parked);
}

/** A parked fence can hold a parked URL, so restore until none remain. */
function restoreAll(text: string, parked: string[]): string {
  let out = text;
  for (let pass = 0; pass < 4; pass++) {
    const next = out.replace(PLACEHOLDER, (_m, idx: string) => parked[Number(idx)] ?? '');
    if (next === out) return out;
    out = next;
  }
  return out;
}

/**
 * Indent the body of a fence that starts on the list marker's line, so markdown-it
 * keeps `**a**` inside the fence. Line count stays the same, so token maps still
 * point at the original lines, which are what we emit.
 */
function indentListFences(source: string): string {
  const lines = source.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const open = lines[i]!.match(LIST_FENCE);
    if (!open) {
      out.push(lines[i]!);
      i++;
      continue;
    }
    const marker = open[2]![0]!;
    let count = 0;
    while (open[2]![count] === marker) count++;
    out.push(lines[i]!);
    i++;
    while (i < lines.length) {
      const line = lines[i]!;
      out.push(`  ${line}`);
      i++;
      if (isClosingFence(line, marker, count)) break;
    }
  }
  return out.join('\n');
}

function isClosingFence(line: string, marker: string, count: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith(marker)) return false;
  let n = 0;
  while (trimmed[n] === marker) n++;
  return n >= count && trimmed.slice(n).trim() === '';
}

function renderBlocks(
  tokens: Token[],
  lines: string[],
  lastEnd: number,
  park: (text: string) => string,
): string {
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
      continue;
    }
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const close = token.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close';
      const ordered = token.type === 'ordered_list_open';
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
      push(token.map, renderList(inner, lines, ordered, park));
      continue;
    }
    if (token.type === 'heading_open') {
      const inline = tokens[i + 1];
      const text = inline?.type === 'inline' ? renderProse(inline, park) : '';
      // A `---` underline is a setext heading. That line is the thematic break this
      // pass drops, so the blank line it occupied stays.
      const thematic = token.markup === '-' || token.markup === '*' || token.markup === '_';
      push(token.map, thematic ? `${text}\n` : text);
      i += inline?.type === 'inline' ? 3 : 1;
      continue;
    }
    if (token.type === 'paragraph_open') {
      const inline = tokens[i + 1];
      const map = token.map ?? inline?.map ?? null;
      push(map, inline?.type === 'inline' ? renderProse(inline, park) : '');
      i += inline?.type === 'inline' ? 3 : 1;
      continue;
    }
    if (token.type === 'hr') {
      push(token.map, '');
      i++;
      continue;
    }
    if (token.type === 'inline') {
      push(token.map, renderProse(token, park));
      i++;
      continue;
    }
    i++;
  }
  return chunks.join('\n');
}

function renderList(
  tokens: Token[],
  lines: string[],
  ordered: boolean,
  park: (text: string) => string,
): string {
  const items: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const open = tokens[i]!;
    if (open.type !== 'list_item_open') {
      i++;
      continue;
    }
    i++;
    const inner: Token[] = [];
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
    if (ordered) {
      const prefix = `${open.info || '1'}${open.markup || '.'} `;
      body = body.length === 0 ? prefix.trimEnd() : prefix + body;
    }
    items.push(body);
  }
  return items.join('\n');
}

/** The original lines of a fence, with a list marker removed from an opening line. */
function verbatim(lines: string[], token: Token): string {
  if (!token.map) return `${token.markup}${token.content}${token.markup}`;
  const slice = lines.slice(token.map[0], token.map[1]);
  if (slice.length === 0) return '';
  slice[0] = slice[0]!.replace(/^(\s*)(?:[-*+]|\d+[.)])\s+(?=[`~]{3,})/, '$1');
  return slice.join('\n');
}

function renderProse(inline: Token, park: (text: string) => string): string {
  const children = inline.children ?? [];
  let rest = inline.content;
  let out = '';
  // Closing emphasis markers that sit inside a word go back out with the opening one.
  const keepMarker: boolean[] = [];
  let link: { href: string; text: string; raw: boolean } | null = null;

  const consume = (marker: string): void => {
    const at = rest.indexOf(marker);
    if (at >= 0) rest = rest.slice(at + marker.length);
  };

  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === 'link_open') {
      const href = String(child.attrGet('href') ?? '');
      link = { href, text: '', raw: !LINK_TARGET.test(href) };
      consume('[');
      continue;
    }
    if (child.type === 'link_close' && link) {
      const label = link.text;
      out += link.raw
        ? `[${label}](${link.href})`
        : label.trim() === link.href ? link.href : `${label} (${link.href})`;
      rest = rest.slice(rest.indexOf(')') + 1);
      link = null;
      continue;
    }
    if (child.type === 'code_inline') {
      const taken = originalCodeSpan(rest, child.markup, child.content);
      const piece = park(taken.span);
      rest = taken.rest;
      if (link) link.text += piece;
      else out += piece;
      continue;
    }
    if (child.type === 'strong_open' || child.type === 'em_open') {
      const close = child.type === 'strong_open' ? 'strong_close' : 'em_close';
      let end = i + 1;
      while (end < children.length && children[end]!.type !== close) end++;
      const prev = children[i - 1];
      const after = children[end + 1];
      const internal = endsWithWord(prev) || startsWithWord(after);
      keepMarker.push(internal);
      if (internal && !link) out += child.markup;
      else if (internal && link) link.text += child.markup;
      consume(child.markup);
      continue;
    }
    if (child.type === 'strong_close' || child.type === 'em_close') {
      const keep = keepMarker.pop() ?? false;
      if (keep && !link) out += child.markup;
      else if (keep && link) link.text += child.markup;
      consume(child.markup);
      continue;
    }
    const piece = child.type === 'softbreak' || child.type === 'hardbreak' ? '\n' : child.content;
    if (piece === '\n') {
      const nl = rest.indexOf('\n');
      if (nl >= 0) rest = rest.slice(nl + 1);
    } else if (rest.startsWith(piece)) {
      rest = rest.slice(piece.length);
    }
    if (link) link.text += piece;
    else out += piece;
  }
  return out;
}

/**
 * The source of a code span. markdown-it drops one leading and trailing space when
 * both are there, so `markup + content + markup` is not the text that was written.
 */
function originalCodeSpan(source: string, markup: string, content: string): { span: string; rest: string } {
  const openAt = source.indexOf(markup);
  if (openAt < 0) return { span: `${markup}${content}${markup}`, rest: source };
  const i = openAt + markup.length;
  let body = content;
  if (!source.startsWith(body, i) && source.startsWith(` ${body}`, i)) body = ` ${body}`;
  if (source.startsWith(`${body} ${markup}`, i)) body = `${body} `;
  const end = i + body.length + markup.length;
  return { span: source.slice(openAt, end), rest: source.slice(end) };
}

function endsWithWord(token: Token | undefined): boolean {
  return token?.type === 'text' && /[\w]$/.test(token.content);
}

function startsWithWord(token: Token | undefined): boolean {
  return token?.type === 'text' && /^[\w]/.test(token.content);
}

/**
 * Replace a line's em dashes, then strip markdown again until nothing changes: dropping a
 * leading dash can uncover a list marker or heading (`— * foo`). Each round removes a dash
 * or a marker and adds neither, so it ends, and a second call finds nothing to do.
 */
function plainLine(stripped: string, moreBelow: boolean): string {
  let line = replaceEmDashes(stripped, moreBelow);
  for (;;) {
    // Strip first: a marker can stand in front of another (`- - item`, `**- first**`) with
    // no em dash left to change the line.
    const next = replaceEmDashes(stripMarkdownLine(line), moreBelow);
    if (next === line) return line;
    line = next;
  }
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function stripMarkdownLine(line: string): string {
  // A thematic break (---, ***, ___) carries no words.
  if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return '';

  const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
  if (heading) return stripInlineMarkdown(heading[1]!);

  // A bulleted item becomes a plain line. Numbered items keep their numbers: they read
  // the same in plain text.
  const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
  if (bullet) return stripInlineMarkdown(bullet[1]!);

  return stripInlineMarkdown(line);
}

function stripInlineMarkdown(text: string): string {
  // Every marker must sit outside a word, so `2**10`, snake_case and `ab**cd**ef` stay.
  return text
    // **bold** (also the outer pair of ***bold italic***)
    .replace(/(?<![\w*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![\w*])/g, '$1')
    // __bold__, not inside a word (snake_case stays) and not a run of underscores (a
    // signature blank). A dunder name standing alone (`__init__`) reads as bold.
    .replace(/(?<!\w)__(?=[^\s_])(.+?)(?<=[^\s_])__(?!\w)/g, '$1')
    // *italic*: the markers hug the words and sit outside a word, so `5 * 3`, `a*b*c`
    // and a footnote asterisk stay.
    .replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, '$1')
    // A bold marker left without its pair goes only at a word's outer edge (`**Urgent`,
    // `done**`): one side space or line edge, the other not. Inside a token (`555-**867`)
    // or in a longer run (`***`, `____`) it stays.
    .replace(/(?<![*_])(?:\*\*|__)(?![*_])/g, (marker, offset: number, whole: string) => {
      const before = whole.charAt(offset - 1);
      const after = whole.charAt(offset + marker.length);
      const openEdge = /^\s?$/.test(before) && /\S/.test(after);
      const closeEdge = /^\s?$/.test(after) && /\S/.test(before);
      return openEdge || closeEdge ? '' : marker;
    });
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
