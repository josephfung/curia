// tests/scenarios/stub-matcher.ts — subset matching for tool stubs.
//
// Ported from curia-deploy tests/eval/stub-matcher.ts. Differences: values are
// compared structurally (so a stub can match an array or object argument), and the
// caller gets the stub itself so it can tell a success return from a scripted error.
import { isDeepStrictEqual } from 'node:util';
import type { ToolStub } from './types.js';

/** An ISO timestamp with a time and an explicit offset (`Z` or `±hh:mm`): one instant, however written. */
const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Two timestamps that name the same instant (`…T14:00:00.000-05:00` and `…T19:00:00Z`). Only
 * when both carry an offset: a bare local time means whatever the reader's timezone is.
 */
function sameInstant(expected: string, actual: string): boolean {
  if (!OFFSET_TIMESTAMP.test(expected) || !OFFSET_TIMESTAMP.test(actual)) return false;
  const a = Date.parse(expected);
  return Number.isFinite(a) && a === Date.parse(actual);
}

/**
 * True when every key in `pattern` matches `args`. Extra keys in `args` are ignored, so
 * `{}` matches anything. A pattern value of `null` means "this argument is absent":
 * real tools reject a malformed call with a named error, and without a way to express
 * absence a case cannot reproduce that. Timestamps with an offset match by instant.
 */
export function argsMatch(pattern: Record<string, unknown>, args: Record<string, unknown>): boolean {
  return Object.entries(pattern).every(([key, expected]) => {
    const actual = args[key];
    if (expected === null) return actual === undefined || actual === null;
    if (typeof expected === 'string' && typeof actual === 'string' && sameInstant(expected, actual)) return true;
    return isDeepStrictEqual(actual, expected);
  });
}

/** An argument as text: a string as it is, anything else as JSON. */
export function stringify(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}

/** True when each named argument, stringified, contains its text (case-insensitive). */
export function argsContain(contains: Record<string, string>, args: Record<string, unknown>): boolean {
  return Object.entries(contains).every(([key, needle]) => stringify(args[key]).toLowerCase().includes(needle.toLowerCase()));
}

/**
 * The first stub for `toolName` whose match (and `contains`, when set) fits `args`, or
 * undefined. A stub scoped to an agent (#2027) fits only that agent's calls; `agentId`
 * undefined matches unscoped stubs only.
 */
export function matchToolStub(
  toolName: string,
  args: Record<string, unknown>,
  stubs: Record<string, ToolStub[]>,
  agentId?: string,
): ToolStub | undefined {
  return stubs[toolName]?.find(stub =>
    (stub.agent === undefined || stub.agent === agentId)
    && argsMatch(stub.match, args)
    && (stub.contains === undefined || argsContain(stub.contains, args)));
}
