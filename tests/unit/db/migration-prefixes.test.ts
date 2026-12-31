import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Two branches can each take the next free number, and git reports no conflict because the
// filenames differ. node-pg-migrate then sorts the pair by name; a database that applied them
// in the other order fails checkOrder and Curia does not boot.

const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', '..', 'src', 'db', 'migrations');

// This pair merged in the order it sorts, so no database following main is out of order. Renaming
// either file would fail checkOrder wherever it has already run. Never add to this list:
// renumber the migration that has not merged yet.
const ACCEPTED_DUPLICATES = [
  ['139_add_bullpen_threads_task_id.sql', '139_task_conversation_id_text.sql'],
];

const files = readdirSync(MIGRATIONS_DIR).filter(name => !name.startsWith('.')).sort();

describe('migration filenames', () => {
  it('all start with a three-digit prefix', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter(name => !/^\d{3}_/.test(name))).toEqual([]);
  });

  it('never share a prefix, apart from the accepted 139 pair', () => {
    const byPrefix = new Map<string, string[]>();
    for (const name of files) {
      const prefix = name.slice(0, 3);
      byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), name]);
    }
    const duplicates = [...byPrefix.values()].filter(names => names.length > 1);
    expect(duplicates).toEqual(ACCEPTED_DUPLICATES);
  });
});
