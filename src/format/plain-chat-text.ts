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
/** A backslash escape: CommonMark lets any ASCII punctuation be escaped (`\\\\` too). */
const ESCAPE = /\\[!-/:-@[-`{-~]/g;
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
  const [edits, texts]: [Array<{ start: number; end: number; text: string }>, Array<{ node: Text; block: Nodes }>] = [[], []];
  const cut = (from: number, to: number, text = ''): void => void edits.push({ start: from, end: to, text });
  // code, inlineCode and html have no children and no case: their text stays as written.
  const visit = (node: Nodes, block: Nodes): void => {
    const kids = 'children' in node ? (node as Parent).children as Nodes[] : [];
    const [first, last] = [kids[0], kids.at(-1)];
    const inner = first && last ? source.slice(start(first), end(last)) : '';
    if (node.type === 'text') return void texts.push({ node, block });
    if (node.type === 'thematicBreak' || (node.type === 'heading' && !inner)) return cut(start(node), end(node));
    if (node.type === 'paragraph' || node.type === 'heading') block = node;
    if ((node.type === 'strong' || node.type === 'emphasis' || node.type === 'heading') && first && last) {
      // A setext underline (`Title\n===`) goes and leaves its line empty.
      const nl = source.slice(end(last), end(node)).indexOf('\n');
      cut(start(node), start(first));
      cut(node.type === 'heading' && nl !== -1 ? end(last) + nl + 1 : end(last), end(node));
    }
    if (node.type === 'link') {
      // `<url>` and bare URLs (GFM autolink literals) are not `[text](url)`: they stay whole.
      if (source[start(node)] !== '[') return;
      const dest = /^\]\(\s*(?:<([^>\n]*)>|(\S+?))(?=\s|\)$)/.exec(source.slice(last ? end(last) : start(node) + 1, end(node)));
      const target = (dest?.[1] ?? dest?.[2])?.replace(/\\(?=[!-/:-@[-`{-~])/g, '');
      if (target !== undefined && LINK_SCHEME.test(node.url)) {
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
      const from = start(node) + m.index;
      const to = from + m[0].length;
      const lineStart = Math.max(source.lastIndexOf('\n', from - 1) + 1, start(block));
      const lineEnd = Math.min((source.indexOf('\n', to) + 1 || source.length + 1) - 1, end(block));
      // A leading dash goes with the spaces after it; the line's indent stays.
      if (blank(lineStart, from, true)) cut(from + m[0].indexOf('—'), to);
      else if (blank(to, lineEnd)) cut(from, to);
      else if (m[0] === '—' && /\d/.test(source[from - 1] ?? '') && /\d/.test(source[to] ?? '')) cut(from, to, '-');
      else cut(from, to, ' - ');
    }
  }
  let [out, at] = ['', 0];
  for (const e of edits.sort((a, b) => a.start - b.start)) [out, at] = [out + source.slice(at, e.start) + e.text, e.end];
  return out + source.slice(at);
}
