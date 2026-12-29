// Scenario replay of task-list filters matches the live handler's effective filters (#3043).

import { describe, expect, it } from 'vitest';
import { TaskState } from '../../shared/tool-state.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const listed = {
  tasks: [
    { task_id: A, status: 'open', tags: ['debrief-pending'] },
    { task_id: B, status: 'open', tags: ['other'] },
  ],
  count: 2,
};

function ids(input: Record<string, unknown>): string[] {
  const out = new TaskState().replayOnto(listed, input) as { tasks: Array<{ task_id: string }> };
  return out.tasks.map(t => t.task_id);
}

describe('TaskState.replayOnto task-list filters', () => {
  it('treats a null-like task_id as omitted, so the tag filter alone applies', () => {
    expect(ids({ task_id: 'null', tag: 'debrief-pending' })).toEqual([A]);
    expect(ids({ task_id: 'none' })).toEqual([A, B]);
  });

  it('routes a task id passed as ref to the task_id filter', () => {
    expect(ids({ ref: B })).toEqual([B]);
    expect(ids({ ref: `task:${A}` })).toEqual([A]);
  });

  it('routes a tag passed as ref to the tag filter', () => {
    expect(ids({ ref: 'tag: other' })).toEqual([B]);
  });

  it('keeps an explicitly set task_id over a ref', () => {
    expect(ids({ task_id: A, ref: B })).toEqual([A]);
  });
});
