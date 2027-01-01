import { describe, it, expect } from 'vitest';
import { htmlToText } from '../../../../src/channels/email/html-to-text.js';

describe('htmlToText', () => {
  it('returns empty string for null/undefined input', () => {
    expect(htmlToText(null)).toBe('');
    expect(htmlToText(undefined)).toBe('');
    expect(htmlToText('')).toBe('');
  });

  it('strips <script> blocks and their content', () => {
    expect(htmlToText('<p>Hello</p><script>evil()</script><p>World</p>')).toBe('Hello\nWorld');
  });

  it('strips <style> blocks and their content', () => {
    expect(htmlToText('<style>body{color:red}</style><p>Hello</p>')).toBe('Hello');
  });

  it('strips <script> blocks with whitespace-padded closing tags (</script >)', () => {
    expect(htmlToText('<p>Safe</p><script>evil()</script ><p>After</p>')).toBe('Safe\nAfter');
  });

  // ── Security: nested-substitution bypass (parser behavior) ──────────────────
  // The nested-substitution bypass (`<scri<script>X</script>pt>…`) was crafted
  // to exploit single-pass regex sanitizers. A proper HTML parser handles it
  // differently: it correctly identifies and removes the inner <script>X</script>
  // elements, leaving the malformed outer fragments (`<scri` and `pt>`) as literal
  // text nodes. After generic tag stripping, any assembled tag-like patterns are
  // removed but content between them may remain as literal characters in the
  // plain-text output — this is NOT an XSS risk because the output is plain text
  // consumed by an LLM, never rendered as HTML.
  // ─────────────────────────────────────────────────────────────────────────────

  it('strips inner <script> elements from nested-substitution bypass payload', () => {
    // The parser removes the real <script>X</script> and <script>Y</script>
    // elements. The outer malformed fragments (<scri, pt>) are literal text.
    // After generic tag stripping, assembled <script> tag characters are gone.
    const payload =
      '<scri<script>X</script>pt>alert("xss")</scri<script>Y</script>pt>';
    const result = htmlToText(payload);
    expect(result).not.toContain('<script'); // tag characters are stripped
    expect(result).not.toContain('X');       // inner script content is removed
    expect(result).not.toContain('Y');       // inner script content is removed
  });

  it('strips inner <style> elements from nested-substitution bypass payload', () => {
    const payload =
      '<sty<style>X</style>le>body{color:red}</sty<style>Y</style>le>';
    const result = htmlToText(payload);
    expect(result).not.toContain('<style'); // tag characters are stripped
    expect(result).not.toContain('X');      // inner style content is removed
    expect(result).not.toContain('Y');      // inner style content is removed
  });

  it('strips inner <script> elements from deeply nested reconstruction payload', () => {
    const payload =
      '<scri<scri<script>A</script>pt>B</scri<script>C</script>pt>pt>evil()</scri<script>D</script>pt>';
    const result = htmlToText(payload);
    expect(result).not.toContain('<script'); // tag characters are stripped
    expect(result).not.toContain('A');       // inner script content is removed
    expect(result).not.toContain('C');       // inner script content is removed
    expect(result).not.toContain('D');       // inner script content is removed
  });

  // ── Script end tags with attributes (CodeQL js/bad-tag-filter #41) ───────────
  // Per the HTML spec, `</script` followed by whitespace, `/` or `>` ends the
  // script, even with attributes and even inside a JS string literal. What follows
  // is ordinary page text that a browser shows, so it is kept as inert plain text.
  // ─────────────────────────────────────────────────────────────────────────────

  it('ends a <script> block at a closing tag with attributes and keeps the text after it', () => {
    const payload = '<p>Safe</p><script>var x = "</script type=text>"; alert(1);</script><p>After</p>';
    expect(htmlToText(payload)).toBe('Safe\n"; alert(1);After');
  });

  it.each([
    ['script', '<script>x</script a=">secret">'],
    ['script, single quotes', "<script>x</script a='>secret'>"],
    ['non-script tag', '<p>x</p a=">secret">'],
    ['quote mark in the attribute name', '<script>x</script a"=">secret">'],
    ['single quote in the attribute name', "<script>x</script a'='>secret'>"],
    ['quote mark in the attribute name, non-script tag', `<p>x</p a"=">secret">`],
    ['attribute name starting with =', '<p>x</p =a=">secret">'],
    ['attribute name starting with =, script', '<script>x</script =a=">secret">'],
    ['attribute name starting with =, after another attribute', '<p>x</p b=1 =a=">secret">'],
    ['<!-- in a start-tag attribute value', '<p title="<!--">x</p></p a=">secret">'],
    ['<!-- in script text', '<script>var s="<!--";</script a=">secret">'],
    ['<!-- in style text', '<style>a{content:"<!--"}</style a=">secret">'],
    ['<!-- in title text', '<title><!--</title a=">secret">'],
    ['abrupt empty comment <!-->', '<!--></p a=">secret">'],
    ['abrupt empty comment <!--->', '<!---></p a=">secret">'],
    ['comment closed by --!>', '<!-- x --!></p a=">secret">'],
  ])('keeps text hidden in a quoted end-tag attribute out of the output (%s)', (_name, end) => {
    expect(htmlToText(`<p>Safe</p>${end}<p>After</p>`)).not.toContain('secret');
    expect(htmlToText(`<p>Safe</p>${end}<p>After</p>`)).toContain('After');
  });

  it('hides everything after an unterminated comment, as a browser does', () => {
    expect(htmlToText('<p>Safe</p><!-- </p a=">secret">')).toBe('Safe');
    expect(htmlToText('<p>Safe</p><!-- </p a=">secret"><p>After</p>')).toBe('Safe');
  });

  it('drops the rest of the input after an end tag with an unterminated quote', () => {
    const result = htmlToText('<p>Safe</p></p a="><p>secret</p>');
    expect(result).toContain('Safe');
    expect(result).not.toContain('secret');
  });

  it.each([
    ['an unmatched double quote', '<!-- </p a=" -->'],
    ['an unmatched single quote', "<!-- </script a=' -->"],
  ])('keeps the visible text after a comment holding an end-tag fragment with %s', (_name, comment) => {
    expect(htmlToText(`<p>Before</p>${comment}<p>After</p>`)).toBe('Before\nAfter');
  });

  it('converts <br> to newlines', () => {
    expect(htmlToText('Line1<br>Line2<br/>Line3')).toBe('Line1\nLine2\nLine3');
  });

  it('converts block-level closing tags to newlines', () => {
    expect(htmlToText('<p>First</p><p>Second</p>')).toBe('First\nSecond');
  });

  it('decodes common HTML entities (preserving order — &amp; last)', () => {
    expect(htmlToText('&lt;tag&gt; &amp; &quot;quote&quot; &#39;apos&#39; &nbsp;space')).toBe(
      '<tag> & "quote" \'apos\' space',
    );
  });

  it('does not double-decode &amp;lt; into a literal <', () => {
    // If &amp; is decoded before &lt;, &amp;lt; → &lt; → <, smuggling a literal <.
    // Correct order: &lt; first, then &amp; last.
    expect(htmlToText('&amp;lt;')).toBe('&lt;');
  });

  it('collapses runs of whitespace', () => {
    expect(htmlToText('<p>Hello   World</p>')).toBe('Hello World');
  });

  it('separates table cells so adjacent cells are not concatenated', () => {
    const result = htmlToText('<table><tr><td>123</td><td>USD</td></tr></table>');
    expect(result).not.toContain('123USD');
  });

  it('returns the plain-text content of a realistic email body', () => {
    const html = `
      <html><body>
        <style>.hide{display:none}</style>
        <h1>Invoice #123</h1>
        <p>Dear Customer,</p>
        <p>Your invoice for <strong>$50.00</strong> is attached.</p>
        <script>track()</script>
        <p>Thanks!</p>
      </body></html>
    `;
    const result = htmlToText(html);
    expect(result).toContain('Invoice #123');
    expect(result).toContain('Dear Customer');
    expect(result).toContain('$50.00');
    expect(result).toContain('Thanks!');
    expect(result).not.toContain('track()');
    expect(result).not.toContain('.hide');
    expect(result).not.toContain('<script');
    expect(result).not.toContain('<style');
  });
});
