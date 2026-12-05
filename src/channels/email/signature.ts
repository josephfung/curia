// The assistant's email signature, added by the gateway to every email it writes
// (prompt trim PR 6). The signature is the office identity's `emailSignature` setting;
// it was configured in the console but read by nothing, while the coordinator prompt
// told the model to sign with its name and title. Applying it in code makes the
// setting do what it says.

import type { AgentPersona } from '../../skills/types.js';
import { EMAIL_WRAPPER_STYLE } from '../../format/markdown-to-html.js';

/** The signature to add, or undefined when there is no persona to sign as. */
export function emailSignatureText(persona: AgentPersona | undefined): string | undefined {
  if (!persona) return undefined;
  const configured = persona.emailSignature?.trim();
  if (configured) return configured;
  // AgentPersona's contract: with no signature set, build one from name and title.
  const fallback = [persona.displayName, persona.title].map(s => s?.trim()).filter(Boolean).join('\n');
  return fallback || undefined;
}

/**
 * Lowercased words of the text, ignoring a `--` delimiter line, markdown emphasis and
 * emoji. With `keepDecoration`, only whitespace and case are normalized.
 */
function signatureWords(text: string, keepDecoration = false): string {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '');
  if (keepDecoration) return lines.join(' ').replace(/\s+/g, ' ').toLowerCase();
  return lines
    .filter(line => !/^-{2,}$/.test(line))
    .join(' ')
    // Emoji decorate a name line ("Alex Curia 🤖"); a body signed with the same words
    // without it is still signed.
    .replace(/[\p{Extended_Pictographic}‍️]/gu, '')
    .replace(/[*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * True when the body already ends with the signature: the model signed it the same
 * way, or the text was signed once already. Adding it again would sign twice. A short
 * sign-off (a closing and first name) is not the signature, and the signature still goes
 * below it. A signature that is all decoration (emoji, `--`, emphasis) has no words
 * left to compare, so it is compared as written.
 */
export function bodyEndsWithSignature(body: string, signature: string): boolean {
  const sig = signatureWords(signature);
  if (sig !== '') return signatureWords(body).endsWith(sig);
  const raw = signatureWords(signature, true);
  return raw !== '' && signatureWords(body, true).endsWith(raw);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The signature as HTML, styled like the body. Plain text, not markdown: a signature
 * line such as `---` or `*Title*` is shown as written. Empty when there is none.
 */
export function emailSignatureHtml(signature: string | undefined): string {
  const text = signature?.trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).map(line => escapeHtml(line.trimEnd()));
  return `\n<div style="${EMAIL_WRAPPER_STYLE}">\n<p>${lines.join('<br>\n')}</p>\n</div>`;
}
