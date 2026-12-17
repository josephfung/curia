import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { ensurePlaySuggestionsTask, PLAY_SUGGESTIONS_TAG } from '../../../src/plays/suggestions-task.js';
import type { TaskRepo } from '../../../src/db/task-repo.js';

// listTasks answers by status: `open` for the seeded statuses, `ended` for done/failed.
function repo(open: unknown[], ended: unknown[] = []) {
  return {
    listTasks: vi.fn(async ({ statuses }: { statuses: string[] }) => (statuses.includes('done') ? ended : open)),
    createTask: vi.fn().mockResolvedValue({ id: 'task-1' }),
    updateTask: vi.fn().mockResolvedValue({}),
  } as unknown as Pick<TaskRepo, 'listTasks' | 'createTask' | 'updateTask'> & {
    listTasks: ReturnType<typeof vi.fn>;
    createTask: ReturnType<typeof vi.fn>;
    updateTask: ReturnType<typeof vi.fn>;
  };
}

const logger = pino({ level: 'silent' });

describe('ensurePlaySuggestionsTask', () => {
  it('seeds one waiting coordinator task that wakes in a week with the skill pre-loaded', async () => {
    const r = repo([]);
    const now = new Date('2026-12-16T15:00:00Z');
    expect(await ensurePlaySuggestionsTask(r, logger, now)).toBe('task-1');
    expect(r.createTask).toHaveBeenCalledTimes(1);
    expect(r.createTask.mock.calls[0]![0]).toMatchObject({
      agentId: 'coordinator',
      tags: [PLAY_SUGGESTIONS_TAG],
      status: 'waiting',
      wakeAt: new Date('2026-12-23T15:00:00Z'),
      createdBy: 'system',
      originator: { contactId: 'system' },
      activeSkills: [PLAY_SUGGESTIONS_TAG],
    });
  });

  // A cancelled task is "stop suggesting", which must stay stopped.
  it('does nothing when an open or cancelled task with the tag exists', async () => {
    const r = repo([{ id: 'old', status: 'cancelled' }]);
    expect(await ensurePlaySuggestionsTask(r, logger)).toBeNull();
    expect(r.listTasks.mock.calls[0]![0]).toMatchObject({ tag: PLAY_SUGGESTIONS_TAG, statuses: expect.arrayContaining(['waiting', 'cancelled']) });
    expect(r.createTask).not.toHaveBeenCalled();
  });

  // The task never finishes by design; one completed by mistake must not end suggestions for good.
  it('seeds again when the only task with the tag is done or failed', async () => {
    const r = repo([], [{ id: 'old', status: 'done' }]);
    expect(await ensurePlaySuggestionsTask(r, logger)).toBe('task-1');
    expect(r.listTasks.mock.calls[0]![0].statuses).not.toContain('done');
  });

  // A low-score run skips the park, so the one-shot wake is spent and nothing re-arms the task.
  it('re-arms a waiting task that has no wake row', async () => {
    const r = repo([{ id: 'old', status: 'waiting', wakeState: null, nextWakeAt: null }]);
    const now = new Date('2026-12-16T15:00:00Z');
    expect(await ensurePlaySuggestionsTask(r, logger, now)).toBeNull();
    expect(r.updateTask).toHaveBeenCalledWith('old', { wakeAt: new Date('2026-12-23T15:00:00Z') });
    expect(r.createTask).not.toHaveBeenCalled();
  });

  it.each([
    ['a pending wake', { status: 'waiting', wakeState: 'pending', nextWakeAt: '2026-12-20T00:00:00Z' }],
    ['a wake running now', { status: 'waiting', wakeState: 'running', nextWakeAt: null }],
    ['a cancelled task', { status: 'cancelled', wakeState: null, nextWakeAt: null }],
  ])('leaves a task with %s alone', async (_name, row) => {
    const r = repo([{ id: 'old', ...row }]);
    expect(await ensurePlaySuggestionsTask(r, logger)).toBeNull();
    expect(r.updateTask).not.toHaveBeenCalled();
  });
});
