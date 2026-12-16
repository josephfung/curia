import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { ensurePlaySuggestionsTask, PLAY_SUGGESTIONS_TAG } from '../../../src/plays/suggestions-task.js';
import type { TaskRepo } from '../../../src/db/task-repo.js';

function repo(existing: unknown[]) {
  return {
    listTasks: vi.fn().mockResolvedValue(existing),
    createTask: vi.fn().mockResolvedValue({ id: 'task-1' }),
  } as unknown as Pick<TaskRepo, 'listTasks' | 'createTask'> & {
    listTasks: ReturnType<typeof vi.fn>;
    createTask: ReturnType<typeof vi.fn>;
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

  // listTasks is asked for every status: a cancelled task ("stop suggesting") must stay cancelled.
  it('does nothing when a task with the tag exists in any status', async () => {
    const r = repo([{ id: 'old', status: 'cancelled' }]);
    expect(await ensurePlaySuggestionsTask(r, logger)).toBeNull();
    expect(r.listTasks).toHaveBeenCalledWith({ tag: PLAY_SUGGESTIONS_TAG, limit: 1 });
    expect(r.createTask).not.toHaveBeenCalled();
  });
});
