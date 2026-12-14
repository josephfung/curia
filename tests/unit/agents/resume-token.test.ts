// resume-token.test.ts — shared encode/decode for delegate resume tokens.
import { describe, it, expect } from 'vitest';
import {
  encodeResumeToken,
  decodeResumeToken,
  RESUME_TOKEN_VERSION,
  MAX_RESUME_TASK_LENGTH,
  MAX_RESUME_CONTEXT_LENGTH,
} from '../../../src/agents/resume-token.js';

describe('resume-token', () => {
  it('round-trips agent / original_task / context with the version stamp', () => {
    const token = encodeResumeToken({ agent: 'research-analyst', originalTask: 'do X', context: 'progress so far' });
    const decoded = decodeResumeToken(token);
    expect(decoded).toEqual({ v: RESUME_TOKEN_VERSION, agent: 'research-analyst', original_task: 'do X', context: 'progress so far' });
  });

  // #2969: a resumed delegation keeps the task it serves.
  it('carries the served task id when it is a UUID, and drops a mangled one', () => {
    const taskId = '00000000-0000-4000-8000-0000000000aa';
    expect(decodeResumeToken(encodeResumeToken({ agent: 'a', originalTask: 'x', context: 'y', servesTaskId: taskId }))?.serves_task_id)
      .toBe(taskId);
    const mangled = Buffer.from(JSON.stringify({ v: 1, agent: 'a', original_task: 'x', context: 'y', serves_task_id: 'task-1' })).toString('base64');
    expect(decodeResumeToken(mangled)).not.toHaveProperty('serves_task_id');
  });

  it('truncates over-budget fields with an ellipsis', () => {
    const token = encodeResumeToken({
      agent: 'a',
      originalTask: 'x'.repeat(MAX_RESUME_TASK_LENGTH + 50),
      context: 'y'.repeat(MAX_RESUME_CONTEXT_LENGTH + 50),
    });
    const decoded = decodeResumeToken(token)!;
    expect(decoded.original_task.endsWith('…')).toBe(true);
    expect(decoded.original_task.length).toBe(MAX_RESUME_TASK_LENGTH + 1);
    expect(decoded.context.endsWith('…')).toBe(true);
    expect(decoded.context.length).toBe(MAX_RESUME_CONTEXT_LENGTH + 1);
  });

  it('returns null for non-base64 / non-JSON input', () => {
    expect(decodeResumeToken('!!!not base64 json!!!')).toBeNull();
  });

  it('returns null for valid base64 that decodes to JSON null', () => {
    // JSON.parse('null') returns JavaScript null; accessing .agent on it would throw without the guard.
    expect(decodeResumeToken(Buffer.from('null').toString('base64'))).toBeNull();
  });

  it('returns null when required string fields are missing or wrong-typed', () => {
    const bad = Buffer.from(JSON.stringify({ v: 1, agent: 'a', original_task: 'x' })).toString('base64'); // no context
    expect(decodeResumeToken(bad)).toBeNull();
    const wrongType = Buffer.from(JSON.stringify({ v: 1, agent: 5, original_task: 'x', context: 'y' })).toString('base64');
    expect(decodeResumeToken(wrongType)).toBeNull();
  });
});
