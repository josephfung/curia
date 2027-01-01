import { createRequire } from 'node:module';
import type { Node, HTMLElement as HtmlElement } from 'node-html-parser';

// node-html-parser is CJS-only. Load via createRequire so the CJS build is used
// reliably under Node ESM + vitest (where Vite's ESM/CJS interop can lose named exports).
const _require = createRequire(import.meta.url);
const { parse, NodeType } = _require('node-html-parser') as typeof import('node-html-parser');

const BLOCK_ELEMENTS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TR', 'TD', 'TH', 'BLOCKQUOTE',
]);

/**
 * Walk the parsed tree and collect raw text fragments into `buf`.
 *
 * SCRIPT and STYLE elements are skipped entirely — neither the tags nor their
 * content are emitted. Using `rawText` (not decoded `.text`) preserves HTML
 * entity encoding in text nodes so entity decoding can happen in a controlled
 * order after remaining tag-like fragments are stripped.
 */
function buildText(node: Node, buf: string[]): void {
  if (node.nodeType === NodeType.TEXT_NODE) {
    buf.push(node.rawText);
    return;
  }
  if (node.nodeType !== NodeType.ELEMENT_NODE) return;

  const el = node as HtmlElement;
  const tag = el.tagName as string | undefined;

  // Root node (tagName is null) — descend without emitting anything
  if (!tag) {
    for (const child of el.childNodes) buildText(child, buf);
    return;
  }

  // Drop script and style blocks entirely (tag + content)
  if (tag === 'SCRIPT' || tag === 'STYLE') return;

  if (tag === 'BR') { buf.push('\n'); return; }
  if (tag === 'HR') { buf.push('\n---\n'); return; }

  for (const child of el.childNodes) buildText(child, buf);

  // Append a newline after each block-level element to preserve paragraph breaks
  if (BLOCK_ELEMENTS.has(tag)) buf.push('\n');
}

const ATTRS = String.raw`(?:[\s/]+=?[^\s/>=]*(?:\s*=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?)*(?:>|$)`;
const END_TAG = new RegExp(String.raw`<\/([a-zA-Z][a-zA-Z0-9]*)` + ATTRS, 'y');
const START_TAG = new RegExp(String.raw`<([a-zA-Z][^\s/>]*)` + ATTRS, 'y');
const COMMENT_END = /-->|--!>/g;
// Elements whose content a browser reads as raw text up to the matching end tag.
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);

/**
 * Tokenize as a browser does, just enough to tell where a comment, start tag, raw-text
 * element or end tag really begins: comments are dropped (an unterminated one runs to the
 * end of the input, as in a browser), start tags and raw text pass through unchanged, and
 * every end tag is reduced to `</name>`.
 */
export function normalizeEndTags(html: string): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    i = lt;

    if (html.startsWith('<!--', i)) {
      const body = i + 4;
      if (html.startsWith('>', body)) { i = body + 1; continue; }
      if (html.startsWith('->', body)) { i = body + 2; continue; }
      COMMENT_END.lastIndex = body;
      const m = COMMENT_END.exec(html);
      if (!m) break; // unterminated: the rest is comment text, hidden
      i = m.index + m[0].length;
      continue;
    }

    END_TAG.lastIndex = i;
    const end = END_TAG.exec(html);
    if (end) {
      out += `</${end[1]}>`;
      i += end[0].length;
      continue;
    }

    START_TAG.lastIndex = i;
    const start = START_TAG.exec(html);
    if (start) {
      out += start[0];
      i += start[0].length;
      const name = start[1]!.toLowerCase();
      if (RAW_TEXT.has(name) && !start[0].endsWith('/>')) {
        const close = new RegExp(`</${name}(?=[\\s/>]|$)`, 'i');
        const rest = html.slice(i);
        const c = close.exec(rest);
        const len = c ? c.index : rest.length;
        out += rest.slice(0, len);
        i += len;
      }
      continue;
    }

    out += '<';
    i += 1;
  }
  return out;
}

/**
 * Convert HTML email body to plain text for LLM consumption.
 *
 * Uses a proper HTML parser (node-html-parser) to remove <script> and <style>
 * blocks, eliminating the regex-based tag-filtering bypass described in CodeQL
 * rule js/bad-tag-filter. As in the HTML spec, a script ends at the first
 * `</script` followed by whitespace, `/` or `>`, even inside a JS string literal.
 * Text after that point is visible page text, so it is kept. (The parser does not
 * model the spec's exception for `<!--` then `<script` inside a script.)
 */
export function htmlToText(html: string | undefined | null): string {
  if (!html) return '';

  // Reduce every end tag to `</name>` the way a browser reads it: whitespace padding and
  // attributes are dropped, and a quoted attribute value may hold `>`. The parser stops at the
  // first `>`, so `</script x=">secret">` would show `secret` as visible text, and the quote
  // proof (quote-proof.ts) would then treat it as text the recipients saw. An unterminated
  // quote swallows the rest of the input, as in a browser (fail closed). A quote opens a value
  // only after `=`; before it, as in `a"=">x">`, it is a name character. An `=` that starts a
  // name, as in `=a=">x">`, is a name character too. Comments are found by tokenizing (see
  // normalizeEndTags), so a `<!--` inside an attribute value or script text is not one.
  const normalized = normalizeEndTags(html);

  const root = parse(normalized, { comment: false });
  const buf: string[] = [];
  buildText(root, buf);

  let text = buf.join('');

  // Strip any HTML-tag-like patterns remaining in the raw text. After the
  // parser removes real SCRIPT/STYLE elements, malformed input may leave
  // literal angle-bracket fragments in text nodes (e.g. the nested-substitution
  // bypass pattern leaves `<scri` and `pt>` as separate text nodes). The loop
  // repeats until stable.
  for (let prev = ''; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]+>/g, '');            // complete tag-like patterns
    text = text.replace(/<[a-zA-Z][^>]{0,500}/g, ''); // incomplete trailing fragments
  }

  // Decode HTML entities. &amp; must come LAST to prevent double-decoding:
  // decoded first, &amp;lt; → &lt; → < (smuggles a literal <).
  text = text.replace(/&lt;/g, '<');
  text = text.replace(/&gt;/g, '>');
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  text = text.replace(/&nbsp;/g, ' ');
  text = text.replace(/&amp;/g, '&');

  // Collapse whitespace runs (preserving paragraph breaks)
  text = text.replace(/[ \t]+/g, ' ');
  text = text.replace(/\n[ \t]+/g, '\n');
  text = text.replace(/[ \t]+\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');

  return text.trim();
}
