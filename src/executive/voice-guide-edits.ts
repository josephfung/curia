// Writing-voice guide edits (#2801): the shape a voice proposal takes.
//
// A proposal is a list of specific edits to the current guide, not a rewritten guide, so the
// principal sees exactly what would change and approving touches nothing else. Shared so every
// producer (the weekly voice-learn job, the onboarding calibration in src/onboarding/deep-dive,
// #2802) proposes in the same shape and resolve-learning-digest applies it the same way. It lives in
// src so the calibration can use it; skills/_shared/voice-guide-edits.ts re-exports it.

import { extractFirstJsonObject, stripCodeFence } from '../util/json-extract.js';

/** How a model replies with guide edits (parseVoiceGuideEdits), less the `evidence` line each producer words. */
export const VOICE_GUIDE_EDITS_REPLY_FORMAT: readonly string[] = [
  'Reply with JSON only, no prose:',
  '{"edits": [{"current": string | null, "proposed": string | null, "evidence": string}]}',
  '- current: one whole line copied exactly from the current guide that this edit changes, or',
  '  null to add a new rule.',
  '- proposed: the replacement line, or null to remove `current`. A new rule is one markdown',
  '  bullet line ("- ...").',
];

export interface VoiceGuideEdit {
  /** Text in the current guide this edit changes; null adds a new rule. */
  current: string | null;
  /** Replacement text; null removes `current`. */
  proposed: string | null;
  /** Which evidence supports the edit, briefly. */
  evidence: string;
}

export type UnmatchedReason = 'not-found' | 'ambiguous';

export interface ApplyVoiceGuideEditsResult {
  guide: string;
  applied: VoiceGuideEdit[];
  /** Edits the guide already reflects (a rule it holds, a replacement made, a removal done); left as is. */
  alreadyApplied: VoiceGuideEdit[];
  unmatched: Array<{ edit: VoiceGuideEdit; reason: UnmatchedReason }>;
}

/** One line of text, null when blank; undefined when invalid. Each edit names a single rule line,
 *  so a value can't carry extra lines that read as part of the notification (a fake "Why:"). */
function optionalText(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  // No line breaks (a fake "Why:"). Angle brackets are legal: a guide line can hold `->`, and the
  // edit must quote it exactly. `literal()` neutralises them when the edit is rendered.
  if (/[\r\n]/.test(t)) return undefined;
  return t === '' ? null : t;
}

/** A stored or model-produced edit, normalized; null when the value is not a valid edit. */
export function toVoiceGuideEdit(v: unknown): VoiceGuideEdit | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  // An omitted key is malformed, not an addition (no current) or a removal (no proposed).
  if (!('current' in o) || !('proposed' in o)) return null;
  const current = optionalText(o.current);
  const proposed = optionalText(o.proposed);
  if (current === undefined || proposed === undefined) return null;
  if (current === null && proposed === null) return null;
  if (typeof o.evidence !== 'string') return null;
  return { current, proposed, evidence: o.evidence.trim() };
}

/**
 * Parse the model's `{"edits": [...]}` reply. Returns the edits (possibly empty: the model found
 * nothing worth changing), or null when the reply is not that shape or any entry is malformed.
 * All-or-nothing so a half-understood reply never becomes a partial proposal.
 */
export function parseVoiceGuideEdits(raw: string): VoiceGuideEdit[] | null {
  const json = extractFirstJsonObject(stripCodeFence(raw));
  if (!json) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { edits?: unknown }).edits)) {
    return null;
  }
  const edits: VoiceGuideEdit[] = [];
  const proposedSoFar = new Set<string>();
  for (const entry of (parsed as { edits: unknown[] }).edits) {
    const edit = toVoiceGuideEdit(entry);
    // The principal is shown why each edit is proposed, so blank evidence is a malformed reply.
    if (!edit || edit.evidence === '') return null;
    // Edits apply to the guide as earlier edits left it, so one that starts from what an earlier
    // edit wrote (A→B, then B→C) could pass the stale check when the guide changed by hand. Each
    // edit must start from the guide itself; the model can state A→C instead.
    if (edit.current !== null && proposedSoFar.has(collapseSpaces(edit.current))) return null;
    if (edit.proposed !== null) proposedSoFar.add(collapseSpaces(edit.proposed));
    // An edit that keeps the wording (spacing aside) changes nothing, so it is not worth the
    // principal's review, and applying it could only damage the guide.
    if (edit.current === null || edit.proposed === null || collapseSpaces(edit.current) !== collapseSpaces(edit.proposed)) {
      edits.push(edit);
    }
  }
  return edits;
}

function collapseSpaces(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Spans of `needle` in `haystack` that cover whole lines, tolerant of differences in spaces and
 * tabs within a line, never of line breaks. Edits name whole rules, so a match inside a longer
 * line is not the rule: "- Avoid exclamation marks" must not match
 * "- Avoid exclamation marks in subject lines".
 */
function findSpans(haystack: string, needle: string): Array<{ start: number; end: number }> {
  // Any whitespace but a line break, so a non-breaking space matches itself and a match can't
  // cross lines.
  const pattern = needle.trim().split(/\s+/).map(escapeRegExp).join('[^\\S\\r\\n]+');
  const spans: Array<{ start: number; end: number }> = [];
  for (const m of haystack.matchAll(new RegExp(pattern, 'g'))) {
    const span = { start: m.index, end: m.index + m[0].length };
    if (isWholeLine(haystack, span)) spans.push(span);
  }
  return spans;
}

/** Whether the span covers whole lines (ignoring surrounding spaces). */
function isWholeLine(text: string, span: { start: number; end: number }): boolean {
  const lineStart = text.lastIndexOf('\n', span.start - 1) + 1;
  const nl = text.indexOf('\n', span.end);
  const lineEnd = nl === -1 ? text.length : nl;
  return text.slice(lineStart, span.start).trim() === '' && text.slice(span.end, lineEnd).trim() === '';
}

const EMPTY_LINE = /^\s*(?:[-*+]|\d+[.)])?\s*$/;

/** Replace `start..end` with `text`; a removal that leaves a blank or bare-bullet line drops the line. */
function splice(guide: string, start: number, end: number, text: string | null): string {
  if (text !== null) return guide.slice(0, start) + text + guide.slice(end);
  const lineStart = guide.lastIndexOf('\n', start - 1) + 1;
  const nl = guide.indexOf('\n', end);
  const lineEnd = nl === -1 ? guide.length : nl;
  const rest = guide.slice(lineStart, start) + guide.slice(end, lineEnd);
  if (!EMPTY_LINE.test(rest)) return guide.slice(0, start) + guide.slice(end);
  // Drop the whole line with one adjoining newline.
  if (nl !== -1) return guide.slice(0, lineStart) + guide.slice(nl + 1);
  return guide.slice(0, Math.max(0, lineStart - 1));
}

/** Whether every edit's result is in `guide`: a rule added or replaced is there once, a removed or
 *  replaced rule is gone unless another edit in the set writes that same line. */
function reflectsAll(guide: string, edits: VoiceGuideEdit[]): boolean {
  const written = new Set(edits.flatMap((e) => (e.proposed === null ? [] : [collapseSpaces(e.proposed)])));
  return edits.every((e) => {
    if (e.proposed !== null && findSpans(guide, e.proposed).length !== 1) return false;
    if (e.current === null) return true;
    if (e.proposed !== null && collapseSpaces(e.current) === collapseSpaces(e.proposed)) return false;
    return written.has(collapseSpaces(e.current)) || findSpans(guide, e.current).length === 0;
  });
}

/**
 * Apply edits in order to `guide`, matching text as whole single lines. An edit whose `current`
 * text is absent or appears more than once is returned in `unmatched` with the reason; the others
 * still apply. An edit the guide already reflects lands in `alreadyApplied`, so re-applying a
 * proposal never duplicates a rule. A replacement whose `proposed` line is already in the guide
 * removes `current` instead of duplicating it. Text no edit touches is left byte-for-byte unchanged,
 * except that an appended rule drops the guide's trailing whitespace.
 */
export function applyVoiceGuideEdits(guide: string, edits: VoiceGuideEdit[]): ApplyVoiceGuideEditsResult {
  let out = guide;
  const applied: VoiceGuideEdit[] = [];
  const alreadyApplied: VoiceGuideEdit[] = [];
  const unmatched: ApplyVoiceGuideEditsResult['unmatched'] = [];
  // A replay of a set already written (approval wrote the guide but the proposal was not cleared).
  // Edits read in order can't see this when one's proposed line is another's current line (B→C then
  // A→B leaves B and C, and replaying B→C would drop B), so check the finished guide as a whole.
  if (edits.length > 0 && reflectsAll(guide, edits)) {
    return { guide, applied, alreadyApplied: [...edits], unmatched };
  }
  for (const edit of edits) {
    const proposedSpans = edit.proposed === null ? [] : findSpans(out, edit.proposed);
    if (edit.current === null) {
      if (proposedSpans.length > 0) {
        alreadyApplied.push(edit);
        continue;
      }
      // proposed is non-null for a valid new-rule edit.
      const rule = edit.proposed!.trim();
      out = out.trim() === '' ? rule : `${out.replace(/\s+$/, '')}\n${rule}`;
      applied.push(edit);
      continue;
    }
    const spans = findSpans(out, edit.current);
    // The guide already holds what the edit wants: a removal whose text is gone, or a
    // replacement whose proposed rule is there once and whose current rule is not.
    if (spans.length === 0 && (edit.proposed === null || proposedSpans.length === 1)) {
      alreadyApplied.push(edit);
      continue;
    }
    if (spans.length !== 1) {
      unmatched.push({ edit, reason: spans.length === 0 ? 'not-found' : 'ambiguous' });
      continue;
    }
    // proposed is already another line of the guide: writing it again would duplicate the rule.
    // (The same line, as for a spacing-only edit, is a rewrite, never a removal.)
    const target = spans[0]!;
    const duplicates = proposedSpans.some((p) => p.end <= target.start || p.start >= target.end);
    const text = duplicates ? null : edit.proposed;
    out = splice(out, target.start, target.end, text);
    applied.push(edit);
  }
  return { guide: out, applied, alreadyApplied, unmatched };
}

/** Escape Markdown and HTML syntax so the email shows the literal text approval will write. */
export function literal(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]()!#~|]/g, '\\$&');
}

/** Render edits as a numbered before → after list for the principal. */
export function renderVoiceGuideEdits(edits: VoiceGuideEdit[]): string {
  const pad = '   ';
  return edits
    .map((e, i) => {
      const lines: string[] = [];
      if (e.current === null) {
        lines.push(`${i + 1}. New rule: ${literal(e.proposed!)}`);
      } else if (e.proposed === null) {
        lines.push(`${i + 1}. Remove: ${literal(e.current)}`);
      } else {
        lines.push(`${i + 1}. Before: ${literal(e.current)}`);
        lines.push(`${pad}After: ${literal(e.proposed)}`);
      }
      if (e.evidence) lines.push(`${pad}Why: ${literal(e.evidence.replace(/\s+/g, ' '))}`);
      return lines.join('\n');
    })
    .join('\n');
}

/** The proposal's section: the edits, then how to answer. Empty string when there are none. */
export function renderVoiceGuideSection(edits: VoiceGuideEdit[] | null): string {
  if (!edits || edits.length === 0) return '';
  return [
    '### Proposed writing-voice update',
    '',
    renderVoiceGuideEdits(edits),
    '',
    'Reply `approve voice` or `dismiss voice`.',
    '',
  ].join('\n');
}
