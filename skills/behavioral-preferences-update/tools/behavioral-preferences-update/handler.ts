// handler.ts — behavioral-preferences-update skill
//
// Writes to OfficeIdentity.behavioralPreferences via OfficeIdentityService.
// 'append' deduplicates by exact string match (idempotent; skips DB write if nothing changed).
// With 'replaces', append first removes the saved entries the new ones supersede (#2883).
// 'replace' overwrites the full list unconditionally.
// A successful save returns next_step: read the saved entries back to the principal (#2883).

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import type { OfficeIdentity } from '../../../../src/identity/types.js';

/**
 * The read-back step (#2883): the principal hears the saved words, so a widened or embellished
 * entry gets caught when it is written. A statement, not a question: asking for confirmation
 * on every save is friction for an entry the principal rarely needs to change.
 */
export function readBackStep(saved: readonly string[], removed: readonly string[] = []): string {
  const quoted = saved.map((e) => `"${e}"`).join('; ');
  const replaced = removed.length > 0 ? ` It replaces ${removed.map((e) => `"${e}"`).join('; ')}.` : '';
  return `Tell the principal what you saved, word for word, as a statement (not a question): ${quoted}.${replaced}`;
}

export class BehavioralPreferencesUpdateHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.officeIdentityService) {
      // Missing capability = deployment misconfiguration. Log at error so it surfaces in traces.
      ctx.log.error(
        'behavioral-preferences-update: officeIdentityService not in context — ' +
        'check that officeIdentityService is passed to ExecutionLayer constructor',
      );
      return {
        success: false,
        error: 'behavioral-preferences-update requires officeIdentityService in context.',
      };
    }

    const { operation, entries, replaces } = ctx.input as { operation?: unknown; entries?: unknown; replaces?: unknown };

    if (operation !== 'append' && operation !== 'replace') {
      return { success: false, error: 'operation must be "append" or "replace".' };
    }
    if (
      !Array.isArray(entries) ||
      entries.length === 0 ||
      !entries.every((e) => typeof e === 'string')
    ) {
      return { success: false, error: 'entries must be a non-empty array of strings.' };
    }
    // Reject blank entries before anything is removed: a blank must never stand in for a real preference.
    if (entries.some((e: string) => e.trim() === '')) {
      return { success: false, error: 'entries must not contain blank strings.' };
    }
    if (replaces !== undefined) {
      if (operation !== 'append') {
        return { success: false, error: 'replaces is only valid with operation "append".' };
      }
      if (!Array.isArray(replaces) || !replaces.every((e) => typeof e === 'string')) {
        return { success: false, error: 'replaces must be an array of strings.' };
      }
    }

    try {
      const current = ctx.officeIdentityService.get();
      const existing = current.behavioralPreferences;

      let merged: string[];
      let changes: string;

      let removed: string[] = [];

      if (operation === 'append') {
        // An entry to replace must be saved word for word: a near miss would leave both the
        // old and the new entry in force, so it is refused with the saved list to pick from.
        removed = [...new Set((replaces as string[] | undefined) ?? [])];
        const missing = removed.filter((e) => !existing.includes(e));
        if (missing.length > 0) {
          if (missing.length === removed.length && (entries as string[]).every((e) => existing.includes(e))) {
            // A retry of a save that already committed: the replacement removed every `replaces`
            // item, so none is saved now. A partly saved list is not a retry and is refused below.
            return {
              success: true,
              data: {
                preferences: existing,
                summary: 'Behavioral preferences unchanged.',
                changes: 'no changes (replacement already saved)',
                next_step: readBackStep(entries as string[]),
              },
            };
          }
          return {
            success: false,
            error:
              `replaces names entries that are not saved: ${missing.map((e) => `"${e}"`).join(', ')}. ` +
              `Saved entries: ${existing.map((e) => `"${e}"`).join(', ')}.`,
          };
        }
        const kept = existing.filter((e) => !removed.includes(e));
        const newEntries = [...new Set((entries as string[]).filter((e) => !kept.includes(e)))];
        if (newEntries.length === 0 && removed.length === 0) {
          // Nothing to write — return current state without a DB round-trip.
          return {
            success: true,
            data: {
              preferences: existing,
              summary: 'Behavioral preferences unchanged.',
              changes: 'no new entries (all already present)',
              next_step: readBackStep(entries as string[]),
            },
          };
        }
        merged = [...kept, ...newEntries];
        changes =
          `appended ${newEntries.length} entr${newEntries.length === 1 ? 'y' : 'ies'}: ` +
          newEntries.map((e) => `"${e}"`).join(', ') +
          (removed.length > 0 ? `; removed ${removed.map((e) => `"${e}"`).join(', ')}` : '');
      } else {
        merged = entries as string[];
        changes = `replaced all preferences (${existing.length} → ${merged.length} entries)`;
      }

      const actor = ctx.caller?.contactId ?? ctx.caller?.role ?? 'unknown';
      const updated: OfficeIdentity = { ...current, behavioralPreferences: merged };
      await ctx.officeIdentityService.update(
        updated,
        'tool',
        `behavioral-preferences-update: ${changes} (by ${actor})`,
      );

      return {
        success: true,
        data: {
          preferences: merged,
          summary: 'Behavioral preferences updated.',
          changes,
          next_step: readBackStep(entries as string[], removed),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err }, 'behavioral-preferences-update failed');
      return { success: false, error: message };
    }
  }
}
