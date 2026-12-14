import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { replaceActiveSkillsBlock } from '../../../src/db/active-skills-progress.js';
import { minutesTaskNeedsRepair, minutesTaskNote, withMinutesTaskLock } from '../../../src/meetings/minutes-task.js';

function lockingPool(unlock: () => Promise<void>): {
  pool: Pool;
  release: ReturnType<typeof vi.fn>;
} {
  const release = vi.fn();
  let calls = 0;
  const client = {
    query: vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { rows: [] };
      await unlock();
      return { rows: [] };
    }),
    release,
  };
  return { pool: { connect: async () => client } as unknown as Pool, release };
}

describe('withMinutesTaskLock', () => {
  it('returns the callback result when the unlock fails and destroys the connection', async () => {
    const { pool, release } = lockingPool(async () => {
      throw new Error('unlock failed');
    });
    await expect(withMinutesTaskLock(pool, 'meeting-minutes:sess', async () => 'done')).resolves.toBe('done');
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((release.mock.calls[0]?.[0] as Error).message).toBe('unlock failed');
  });

  it('keeps the callback error when the unlock also fails', async () => {
    const { pool, release } = lockingPool(async () => {
      throw new Error('unlock failed');
    });
    await expect(withMinutesTaskLock(pool, 'meeting-minutes:sess', async () => {
      throw new Error('task write failed');
    })).rejects.toThrow('task write failed');
    expect((release.mock.calls[0]?.[0] as Error).message).toBe('unlock failed');
  });
});

describe('minutesTaskNote call actions (#2922)', () => {
  const base = { minutesRef: '/m.md', minutesUrl: 'https://office.example/m', recap: 'not_earned' as const, principalCall: true };

  // The wake is system-originated for every notes call, so the note says who called.
  it('names the caller as the principal only when the session mark says so', () => {
    expect(minutesTaskNote({ ...base, callActions: [] })).toContain('Caller: the verified principal.');
    const outsider = minutesTaskNote({ ...base, principalCall: false, callActions: [] });
    expect(outsider).toContain('Caller: not verified as the principal.');
    expect(outsider).not.toContain('verified principal.');
  });

  // A tool running at hang-up leaves no line, so an empty record is not proof nothing ran.
  it('says no action was recorded, and that the record can miss work', () => {
    const last = minutesTaskNote({ ...base, callActions: [] }).split('\n').at(-1);
    expect(last).toMatch(/^Done during the call: no action was recorded\. /);
    expect(last).toContain('check it is not already done');
  });

  it('lists the first 30 lines and counts the rest', () => {
    const lines = Array.from({ length: 32 }, (_, i) => `created task t-${i}`);
    const note = minutesTaskNote({ ...base, callActions: lines }).split('\n');
    expect(note).toContain('- created task t-29');
    expect(note).not.toContain('- created task t-30');
    expect(note.at(-1)).toBe('- and 2 more not listed');
  });
});

describe('minutesTaskNeedsRepair', () => {
  it('repairs a task whose stored block still names the removed playbook (#2400)', () => {
    const progress = { activeSkills: replaceActiveSkillsBlock(['meeting-minutes-structuring']) };
    expect(minutesTaskNeedsRepair({ status: 'pending', progress }, true)).toBe(true);
  });

  it('leaves a task with the meetings bundle and a wake alone', () => {
    const progress = { activeSkills: replaceActiveSkillsBlock(['meetings']) };
    expect(minutesTaskNeedsRepair({ status: 'pending', progress }, true)).toBe(false);
  });
});
