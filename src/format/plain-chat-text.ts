// plain-chat-text.ts — the plain-text pass for Signal and SMS (#2886, #2942).
//
// Signal and SMS show markdown literally, so `**Urgent**` arrives with its asterisks, and
// an em dash reads as machine-written. The gateway runs this pass on what it sends to those
// channels, and the runtime on the reply it stores for them, so the history the model reads
// next is plain too. A CommonMark parser finds the markdown and reports where each piece
// sits; the pass edits the source at those offsets, so every other byte stays as written.
import type { Nodes, Parent, Text } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmAutolinkLiteralFromMarkdown } from 'mdast-util-gfm-autolink-literal';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';

/** Channels whose clients show text exactly as sent: no markdown rendering. */
const PLAIN_TEXT_CHANNELS: ReadonlySet<string> = new Set(['signal', 'sms']);

export function isPlainTextChannel(channel: string | undefined): boolean {
  return channel !== undefined && PLAIN_TEXT_CHANNELS.has(channel);
}

/** The text as it goes out on `channel`: plain for Signal and SMS, unchanged otherwise. */
export function plainTextForChannel(channel: string | undefined, text: string): string {
  return isPlainTextChannel(channel) ? toPlainChatText(text) : text;
}
const LINK_SCHEME = /^(?:https?:|www\.|mailto:|tel:)/i;
/** A backslash escape: CommonMark lets any ASCII punctuation be escaped (including an escaped backslash). */
const ESCAPE = /\\[!-/:-@[-`{-~]/g;
/** A URL inside running text (a bracketed `[https://x/a—b]` is text to the parser). */
const URL_IN_TEXT = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
type Edit = { start: number; end: number; text: string };
const start = (node: Nodes): number => node.position!.start.offset!;
const end = (node: Nodes): number => node.position!.end.offset!;

/**
 * Convert LLM-authored chat text to plain text for a channel that renders none of it.
 * Emphasis and heading markers go, a link `[text](url)` becomes `text (url)`, and an em
 * dash becomes a spaced hyphen (a range `9—5` becomes `9-5`; one at a line's start or end
 * goes). Code, bare URLs, list bullets, numbering and spacing stay byte for byte. A second
 * pass changes nothing unless the output is new markdown: an escape (`\*not\*` becomes
 * `*not*`) or a dropped leading dash (`— # Title`). Nothing runs it on its own output.
 */
export function toPlainChatText(input: string): string {
  const source = input.replace(/\r\n?/g, '\n');
  const edits: Edit[] = [];
  const texts: Array<{ node: Text; block: Nodes }> = [];
  const urlSpans = [...source.matchAll(URL_IN_TEXT)].map((u): [number, number] => [u.index, u.index + u[0].length]);
  const cut = (from: number, to: number, text = ''): void => {
    edits.push({ start: from, end: to, text });
  };
  // code, inlineCode and html have no children and no case: their text stays as written.
  const visit = (node: Nodes, block: Nodes): void => {
    const kids = 'children' in node ? (node as Parent).children as Nodes[] : [];
    const [first, last] = [kids[0], kids.at(-1)];
    const inner = first && last ? source.slice(start(first), end(last)) : '';
    if (node.type === 'text') {
      texts.push({ node, block });
      return;
    }
    if (node.type === 'thematicBreak' || (node.type === 'heading' && !inner)) return cut(start(node), end(node));
    if (node.type === 'paragraph' || node.type === 'heading') block = node;
    // Markers inside a URL belong to it (`[https://x/__init__.py]` parses as strong emphasis).
    const inUrl = urlSpans.some(([a, b]) => start(node) > a && start(node) < b);
    if ((node.type === 'strong' || node.type === 'emphasis' || node.type === 'heading') && first && last && !inUrl) {
      const setext = node.type === 'heading' && !/^#{1,6}(?:[ \t]|\n|$)/.test(source.slice(start(node), end(node)));
      if (setext) {
        // A setext heading's span can begin at a link definition before it, and its underline
        // can sit behind a `> `: only the underline's own `=`/`-` run goes, the line stays.
        const nl = source.indexOf('\n', end(last));
        const under = nl === -1 || nl >= end(node) ? null : /[=-]+[ \t]*$/.exec(source.slice(nl + 1, end(node)));
        if (under) cut(nl + 1 + under.index, end(node));
      } else {
        cut(start(node), start(first));
        cut(end(last), end(node));
      }
    }
    if (node.type === 'link') {
      // `<url>` and bare URLs (GFM autolink literals) are not `[text](url)`: they stay whole.
      if (source[start(node)] !== '[') return;
      // The parser's destination: escapes, `<...>` and a wrap onto a quoted line are already resolved.
      // Whitespace is percent-encoded: a plain-text linkifier would stop at it.
      const target = node.url.replace(/\s/g, (c) => encodeURIComponent(c));
      if (target !== '' && LINK_SCHEME.test(target)) {
        if (inner.trim() === '' || inner.trim() === target) return cut(start(node), end(node), target);
        cut(start(node), start(first!));
        cut(end(last!), end(node), ` (${target})`);
      }
    }
    for (const child of kids) visit(child, block);
  };
  // No find-and-replace transforms: their nodes have no position (`a\_b@c.com` threw).
  const autolinks = { ...gfmAutolinkLiteralFromMarkdown(), transforms: [] };
  const tree = fromMarkdown(source, { extensions: [gfmAutolinkLiteral()], mdastExtensions: [autolinks] });
  visit(tree, tree);
  // Deleted markers count as nothing when deciding whether a dash opens or ends a line.
  const gone = new Uint8Array(source.length);
  for (const e of edits) if (e.text === '') gone.fill(1, e.start, e.end);
  // A blockquote's `>` opening a continuation line is a line prefix, not words.
  const blank = (from: number, to: number, quote = false): boolean => {
    for (let i = from; i < to; i++) if (!/\s/.test(source[i]!) && !(quote && source[i] === '>') && !gone[i]) return false;
    return true;
  };
  for (const { node, block } of texts) {
    const slice = source.slice(start(node), end(node));
    for (const m of slice.matchAll(ESCAPE)) cut(start(node) + m.index, start(node) + m.index + 1);
    for (const m of slice.matchAll(/[ \t]*—[ \t]*/g)) {
      // Judged against the whole source: the parser may split a URL across several text nodes.
      const dash = start(node) + m.index + m[0].indexOf('—');
      if (urlSpans.some(([a, b]) => dash > a && dash < b)) continue;
      const from = start(node) + m.index;
      const to = from + m[0].length;
      const lineStart = Math.max(source.lastIndexOf('\n', from - 1) + 1, start(block));
      const lineEnd = Math.min((source.indexOf('\n', to) + 1 || source.length + 1) - 1, end(block));
      // A leading dash goes with the spaces after it; the line's indent stays.
      if (blank(lineStart, from, true)) cut(from + m[0].indexOf('—'), to);
      else if (blank(to, lineEnd)) cut(from, to);
      else if (m[0] === '—' && /\d/.test(source[from - 1] ?? '') && /\d/.test(source[to] ?? '')) cut(from, to, '-');
      else {
        // Markers deleted next to the dash go; a space behind them already separates the words,
        // on either side (`one **— two**` and `**one —** two` both read `one - two`).
        let next = to;
        while (gone[next]) next++;
        let prev = from - 1;
        while (prev >= 0 && gone[prev]) prev--;
        const spaceBefore = prev < from - 1 && /\s/.test(source[prev] ?? '');
        const spaceAfter = next > to && /\s/.test(source[next] ?? '');
        cut(from, to, `${spaceBefore ? '' : ' '}-${spaceAfter ? '' : ' '}`);
      }
    }
  }
  let out = '';
  let at = 0;
  for (const e of edits.sort((a, b) => a.start - b.start)) {
    out += source.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + source.slice(at);
}
