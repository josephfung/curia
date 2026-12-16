// relative-days.ts — the bare relative day words, shared by date-resolve and the
// calendar brief check (#1986).
//
// Two places care about these words: the `date-resolve` tool resolves them to a date,
// and `delegate-brief-date-validation` refuses a calendar handoff that uses them
// without a date-resolve result from the same turn. Keeping one list means the check
// can never demand a resolution for a word the tool rejects (which is how "tomorrow"
// ended up blocked: the check knew the word, the tool did not).

/**
 * Day offset from today for each word. A Map rather than an object literal so an
 * input like "constructor" can't hit an inherited property.
 */
export const RELATIVE_DAY_OFFSETS: ReadonlyMap<string, number> = new Map([
  ['yesterday', -1],
  ['today', 0],
  ['tomorrow', 1],
]);

/** ISO weekday (Monday = 1) for each lowercase day name. */
const WEEKDAY_NUMBERS: ReadonlyMap<string, number> = new Map([
  ['monday', 1], ['tuesday', 2], ['wednesday', 3], ['thursday', 4],
  ['friday', 5], ['saturday', 6], ['sunday', 7],
]);

/** Weekday arithmetic on whatever date type the caller holds (luxon's DateTime). */
interface DayClock<T> {
  weekday: number;
  plus(duration: { days: number }): T;
}

/**
 * The day "next <weekday>" or "this <weekday>" names, shared by date-resolve and the
 * calendar brief check (#2922) so the check can never accept a date the tool would not
 * produce. "next" is the soonest future occurrence, never today; "this" is the
 * occurrence in the current ISO week, which may be today or already past. Returns null
 * for a word that is not a weekday. The caller takes the start of the day.
 */
export function resolveQualifiedWeekday<T>(
  qualifier: 'next' | 'this',
  weekday: string,
  now: DayClock<T>,
): T | null {
  const target = WEEKDAY_NUMBERS.get(weekday.toLowerCase());
  if (target === undefined) return null;
  const days = qualifier === 'next'
    ? ((target - now.weekday + 7) % 7) || 7
    : target - now.weekday;
  return now.plus({ days });
}
