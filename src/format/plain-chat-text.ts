// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// the em dashes a model writes in nearly every sentence read as machine-written. The
// gateway runs this pass on what it sends to those channels, and the runtime on the
// reply it stores for them, so the conversation history the model reads next is plain
// too. Deterministic and line-based, like markdown-to-mrkdwn.ts: not a markdown parser.
//
// Code spans, fenced blocks and URLs are parked first and come back unchanged. A markdown
// link `[text](url)` becomes `text (url)`, or just the URL when the text is the URL.

/** Channels whose clients show text exactly as sent: no markdown rendering. */
const PLAIN_TEXT_CHANNELS: ReadonlySet<string> = new Set(['signal', 'sms']);

export function isPlainTextChannel(channel: string | undefined): boolean {
  return channel !== undefined && PLAIN_TEXT_CHANNELS.has(channel);
}

/** The text as it goes out on `channel`: plain for Signal and SMS, unchanged otherwise. */
export function plainTextForChannel(channel: string | undefined, text: string): string {
  return isPlainTextChannel(channel) ? toPlainChatText(text) : text;
}

// Private-use sentinels around a parked span's index. Stripped from the input first, so
// text cannot forge a placeholder.
const PARK_OPEN = '\uE000';
const PARK_CLOSE = '\uE001';
const SENTINELS = /[\uE000\uE001]/g;
const PLACEHOLDER = /\uE000(\d+)\uE001/g;

/**
 * Fenced blocks (backtick or tilde), then inline code spans: parked before anything else
 * looks at the text. As in CommonMark, a fence opens at the start of a line with its whole
 * marker run, and closes on a line of its own holding at least that run, so a shorter run
 * inside the body (three backticks in a four-backtick block) or a fence line with text
 * after it does not end it. An unclosed fence runs to the end of the text. A code span
 * closes on a backtick run as long as the one that opened it, so `` `x` `` holds its
 * inner backticks.
 */
const CODE = /(?<=^|\n)[ \t]{0,3}((`|~)\2{2,})(?!\2)[\s\S]*?(?:\n[ \t]*\1\2*[ \t]*(?=\n|$)|$)|(?<!`)(`+)(?!`)[^\n]+?(?<!`)\3(?!`)/g;

/**
 * A URL may hold `*`, `__` or a dash. It does not end in a marker or sentence punctuation,
 * so `**https://x.com/a**` keeps its link intact and loses its bold.
 */
const URL_SPAN = /(?:https?:\/\/|www\.)[^\s<>]*[^\s<>*_.,;:!?)]/g;

/**
 * `[text](url)` with an http(s), www, mailto or tel target (so `arr[0](x)` is not a link).
 * The URL may hold one level of balanced parentheses; an optional `"title"` is dropped.
 */
const MARKDOWN_LINK =
  /\[([^[\]\n]+)\]\(((?:https?:\/\/|www\.|mailto:|tel:)(?:[^\s()<>]|\([^\s()<>]*\))+)(?:\s+"[^"\n]*")?\)/g;

/**
 * Convert LLM-authored chat text to plain text for a channel that renders none of it:
 * markdown emphasis, headings and list markers are removed, and each em dash is replaced
 * with the punctuation a person would have typed. En dashes are left alone (number
 * ranges). Running it twice gives the same text as running it once.
 */
export function toPlainChatText(input: string): string {
  const parked: string[] = [];
  const park = (match: string): string => {
    parked.push(match);
    return `${PARK_OPEN}${parked.length - 1}${PARK_CLOSE}`;
  };
  const text = input
    .replace(SENTINELS, '')
    .replace(/\r\n?/g, '\n')
    .replace(CODE, park)
    .replace(MARKDOWN_LINK, (_m, label: string, url: string) => (label.trim() === url ? url : `${label} (${url})`))
    // A URL may run straight into a parked code span: keep that span's text, not its placeholder.
    .replace(URL_SPAN, (url) => park(url.replace(PLACEHOLDER, (_m, idx: string) => parked[Number(idx)] ?? '')));

  const lines = text.split('\n').map(stripMarkdownLine);
  // The last non-blank line: a line before it has more text below.
  let lastFilled = -1;
  lines.forEach((l, i) => { if (l.trim() !== '') lastFilled = i; });
  const plain = lines.map((line, i) => plainLine(line, i < lastFilled)).join('\n');

  return plain.replace(PLACEHOLDER, (_m, idx: string) => parked[Number(idx)] ?? '');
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
