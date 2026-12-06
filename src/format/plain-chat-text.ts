// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// the em dashes a model writes in nearly every sentence read as machine-written. The
// gateway runs this pass on what it sends to those channels, and the runtime on the
// reply it stores for them, so the conversation history the model reads next is plain
// too. Deterministic and line-based, like markdown-to-mrkdwn.ts: not a markdown parser.
//
// Code spans, fenced blocks and URLs are parked first and come back unchanged.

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
const PARK_OPEN = '';
const PARK_CLOSE = '';
const SENTINELS = /[]/g;
const PLACEHOLDER = /(\d+)/g;

/** Fenced blocks, then inline code spans, then URLs (a URL may hold `*`, `__` or a dash). */
const PROTECTED = /```[\s\S]*?```|`[^`\n]+`|(?:https?:\/\/|www\.)[^\s<>]+/g;

/**
 * Convert LLM-authored chat text to plain text for a channel that renders none of it:
 * markdown emphasis, headings and list markers are removed, and each em dash is replaced
 * with the punctuation a person would have typed. En dashes are left alone (number
 * ranges). Running it twice gives the same text as running it once.
 */
export function toPlainChatText(input: string): string {
  const parked: string[] = [];
  const text = input
    .replace(SENTINELS, '')
    .replace(/\r\n?/g, '\n')
    .replace(PROTECTED, (match) => {
      parked.push(match);
      return `${PARK_OPEN}${parked.length - 1}${PARK_CLOSE}`;
    });

  const lines = text.split('\n').map(stripMarkdownLine);
  const plain = lines.map((line, i) => replaceEmDashes(line, lines.slice(i + 1).some((l) => l.trim() !== ''))).join('\n');

  return plain.replace(PLACEHOLDER, (_m, idx: string) => parked[Number(idx)] ?? '');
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
  return text
    // **bold** (also the outer pair of ***bold italic***)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    // __bold__, not inside a word (snake_case and dunder names stay)
    .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1')
    // *italic*: the markers hug the words and sit outside a word, so `5 * 3`, `a*b*c`
    // and a footnote asterisk stay.
    .replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, '$1')
    // A bold marker left without its pair, unless it sits inside a word or number (2**10).
    .replace(/\*\*|__/g, (marker, offset: number, whole: string) =>
      /\w/.test(whole.charAt(offset - 1)) && /\w/.test(whole.charAt(offset + marker.length)) ? marker : '');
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
 * Join `before` and `after` across one em dash. `sep` is the dash with its spacing;
 * `moreBelow` says whether non-blank lines follow this one.
 */
function joinAcrossDash(before: string, sep: string, after: string, moreBelow: boolean): string {
  const left = before.trimEnd();
  const right = after.trimStart();

  // At the start of a line ("— Curia"): the dash goes.
  if (left === '') return right;
  // At the end of a line: a colon when more follows below (a list), otherwise nothing.
  if (right === '') return moreBelow && !/[.!?,;:]$/.test(left) ? `${left}:` : left;
  // A range written with an em dash ("9—5") keeps its meaning as an en dash.
  if (!/\s/.test(sep) && /\d$/.test(left) && /^\d/.test(right)) return `${left}–${right}`;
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
    const sep = parts[i]!;
    const segment = parts[i + 1] ?? '';
    const nextSep = parts[i + 2];
    // "X — aside — Y": a parenthetical pair takes two commas, unless the aside is a
    // clause of its own or ends a sentence.
    if (
      nextSep !== undefined
      && out.trim() !== ''
      && !/[.!?,;:]$/.test(out.trimEnd())
      && segment.trim() !== ''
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
    out = joinAcrossDash(out, sep, segment, moreBelow);
  }
  return out;
}
