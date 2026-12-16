// minutes-writer.ts — standard-tier minutes plus structured topic coverage (#2322).
//
// The model writes markdown, then one trailing json fence. A missing or
// malformed fence leaves coverage null so the pipeline can return the agendas
// instead of inventing what was discussed.

import type { InfraLlm } from '../skills/infra-llm.js';
import { encodeUntrustedJson, extractFirstJsonObject, stripCodeFence } from '../util/json-extract.js';
import type { AgendaCoverage, AgendaSnapshot, TopicCoverage } from './types.js';
import { TOPIC_COVERAGE } from './types.js';

/**
 * Items the caller dropped or put off get their own section (#2922). On the Dec 14
 * kick-off "scratch both" and "hold off on both" reached the minutes only as prose,
 * nothing acted on them, and the next agenda would raise the same people again.
 * The follow-up acts on each line at its source (skills/meetings/SKILL.md), so a
 * line says where the item came from.
 */
const DROPPED_AND_HELD =
  'If the caller dropped items ("scratch that", "no need") or put them off ("hold off", "later"), add a section headed "Dropped and held", one line per item: who or what it is (with the email\'s subject or topic when one was named), '
  + 'where it came from (an email awaiting a reply, a task, a relationship to keep up, or other), dropped or held, and until when if the caller said.';

// principalCall is the trusted verification flag (#2922): an unverified caller's minutes
// never carry the section the follow-up acts on, so the gate is code, not a wake-note line.
export interface MinutesInput {
  agendas: AgendaSnapshot[];
  transcriptBody: string;
  principalCall: boolean;
}

export function buildMinutesPrompt(input: MinutesInput): string {
  const dropped = input.principalCall ? [DROPPED_AND_HELD] : [];
  if (input.agendas.length === 0) {
    // The caller asked for notes on a call with no agenda (#2347).
    return [
      'Write meeting minutes from the transcript below. No agenda was set.',
      'Use one section per topic the caller raised. For each say what was discussed, what was decided, and what was asked for.',
      ...dropped,
      'Keep open questions as they were said. Attribute who said or committed to what.',
      'End with one fenced json block and nothing after it:',
      '```json',
      '{"coverage":[]}',
      '```',
      'Transcript:',
      encodeUntrustedJson(input.transcriptBody),
    ].join('\n');
  }
  return [
    'Write meeting minutes from the transcript and the agendas below.',
    'Use one section per agenda. For each topic say what was discussed, what was decided, and the coverage: covered, partial, or not_reached.',
    'Add a section for anything discussed outside the agendas.',
    ...dropped,
    'Keep open questions as they were said. Attribute who said or committed to what.',
    'End with one fenced json block and nothing after it:',
    '```json',
    '{"coverage":[{"agendaId":"…","topics":[{"topic":"…","coverage":"covered"}]}]}',
    '```',
    'Agendas:',
    encodeUntrustedJson(input.agendas),
    'Transcript:',
    encodeUntrustedJson(input.transcriptBody),
  ].join('\n');
}

function isTopicCoverage(value: unknown): value is TopicCoverage {
  return typeof value === 'string' && TOPIC_COVERAGE.includes(value as TopicCoverage);
}

function coverageFromFence(fenceBody: string, agendas: AgendaSnapshot[]): AgendaCoverage[] | null {
  const extracted = extractFirstJsonObject(stripCodeFence(fenceBody));
  if (!extracted) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(extracted);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { coverage?: unknown }).coverage)) {
    return null;
  }
  return normaliseCoverage((parsed as { coverage: unknown[] }).coverage, agendas);
}

// A reply cut off by the token cap stops inside the block (#2428). Keep each
// complete topic object, whatever its key order, under the agendaId before it;
// a block with none of them is as good as missing. A topic object is flat: a
// `{...}` whose only braces sit inside JSON strings (a topic named "Budget {Q4}")
// is a complete one; the agenda object, which nests, is not.
const SALVAGE = /"agendaId"\s*:\s*"([^"\\]*)"|(\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\})/g;

function salvageCoverage(fenceBody: string, agendas: AgendaSnapshot[]): AgendaCoverage[] | null {
  const items: Array<{ agendaId: string; topics: Array<{ topic: string; coverage: string }> }> = [];
  let found = 0;
  for (const match of fenceBody.matchAll(SALVAGE)) {
    if (match[1] !== undefined) {
      items.push({ agendaId: match[1], topics: [] });
      continue;
    }
    const current = items[items.length - 1];
    if (!current || match[2] === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[2]);
    } catch {
      continue;
    }
    const { topic, coverage } = (parsed ?? {}) as { topic?: unknown; coverage?: unknown };
    if (typeof topic !== 'string' || typeof coverage !== 'string') continue;
    current.topics.push({ topic, coverage });
    found += 1;
  }
  if (found === 0) return null;
  // An agenda the block never reached is unknown, not unreached: leave it out,
  // so the pipeline treats it as it would with no coverage at all.
  const reached = new Set(items.map((item) => item.agendaId));
  return normaliseCoverage(items, agendas).filter((entry) => reached.has(entry.agendaId));
}

function normaliseCoverage(items: unknown[], agendas: AgendaSnapshot[]): AgendaCoverage[] {
  const known = new Map(agendas.map((agenda) => [agenda.agendaId, new Set(agenda.topics)]));
  const reported = new Map<string, Map<string, TopicCoverage>>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const agendaId = (item as { agendaId?: unknown }).agendaId;
    if (typeof agendaId !== 'string' || !known.has(agendaId)) continue;
    const topics = (item as { topics?: unknown }).topics;
    if (!Array.isArray(topics)) continue;
    const map = reported.get(agendaId) ?? new Map<string, TopicCoverage>();
    const allowed = known.get(agendaId)!;
    for (const topic of topics) {
      if (!topic || typeof topic !== 'object') continue;
      const name = (topic as { topic?: unknown }).topic;
      const coverage = (topic as { coverage?: unknown }).coverage;
      if (typeof name !== 'string' || !allowed.has(name) || !isTopicCoverage(coverage)) continue;
      map.set(name, coverage);
    }
    reported.set(agendaId, map);
  }
  return agendas.map((agenda) => ({
    agendaId: agenda.agendaId,
    topics: agenda.topics.map((topic) => ({
      topic,
      coverage: reported.get(agenda.agendaId)?.get(topic) ?? 'not_reached',
    })),
  }));
}

export function parseMinutesOutput(
  raw: string,
  agendas: AgendaSnapshot[],
): { markdown: string; coverage: AgendaCoverage[] | null } {
  const trimmed = raw.trimEnd();
  // The coverage fence opens on its own line. An inline ```json in the minutes
  // (a transcript can quote one) is prose, not the block (PR #2433 review).
  const match = /(?:^|\r?\n)```json[ \t]*\r?\n([\s\S]*?)```\s*$/.exec(trimmed);
  if (match) {
    const markdown = trimmed.slice(0, match.index).trim();
    return { markdown, coverage: coverageFromFence(match[1] ?? '', agendas) };
  }
  // An unclosed trailing fence is a reply cut off mid-block: keep it out of the minutes.
  const opens = [...trimmed.matchAll(/(?:^|\r?\n)```json[ \t]*(?:\r?\n|$)/g)];
  const open = opens[opens.length - 1];
  if (!open || trimmed.indexOf('```', open.index + open[0].length) !== -1) {
    return { markdown: raw.trim(), coverage: null };
  }
  const fenceBody = trimmed.slice(open.index + open[0].length);
  return {
    markdown: trimmed.slice(0, open.index).trim(),
    coverage: coverageFromFence(fenceBody, agendas) ?? salvageCoverage(fenceBody, agendas),
  };
}

// The standard-tier model reasons even when asked not to; at 8,000 it spent the
// budget thinking and the reply stopped inside the coverage block (#2428).
const MINUTES_MAX_TOKENS = 16000;

export async function writeMinutes(
  llm: InfraLlm,
  input: MinutesInput,
): Promise<{ ok: true; markdown: string; coverage: AgendaCoverage[] | null } | { ok: false; error: string }> {
  const result = await llm.extract(buildMinutesPrompt(input), { tier: 'standard', maxTokens: MINUTES_MAX_TOKENS });
  if (!result.ok) return { ok: false, error: result.error };
  const parsed = parseMinutesOutput(result.text, input.agendas);
  if (parsed.markdown.trim() === '') return { ok: false, error: 'empty minutes' };
  return { ok: true, markdown: parsed.markdown, coverage: parsed.coverage };
}
