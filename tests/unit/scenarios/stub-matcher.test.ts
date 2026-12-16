import { describe, it, expect } from 'vitest';
import { argsContain, argsMatch, matchToolStub } from '../../scenarios/stub-matcher.js';
import type { ToolStub } from '../../scenarios/types.js';

describe('argsMatch', () => {
  it('matches when every key in the pattern equals the argument (extra args ignored)', () => {
    expect(argsMatch({ action: 'edit' }, { action: 'edit', job_id: 'j1' })).toBe(true);
    expect(argsMatch({ action: 'edit' }, { action: 'pause' })).toBe(false);
  });

  it('treats {} as a catch-all', () => {
    expect(argsMatch({}, {})).toBe(true);
    expect(argsMatch({}, { anything: 1 })).toBe(true);
  });

  it('treats null as "argument absent"', () => {
    expect(argsMatch({ status: null }, {})).toBe(true);
    expect(argsMatch({ status: null }, { status: null })).toBe(true);
    expect(argsMatch({ status: null }, { status: 'active' })).toBe(false);
    // An empty string is present, not absent.
    expect(argsMatch({ status: null }, { status: '' })).toBe(false);
  });

  it('compares objects and arrays structurally', () => {
    expect(argsMatch({ ids: ['a', 'b'] }, { ids: ['a', 'b'] })).toBe(true);
    expect(argsMatch({ ids: ['a', 'b'] }, { ids: ['b', 'a'] })).toBe(false);
    expect(argsMatch({ meta: { x: 1 } }, { meta: { x: 1 } })).toBe(true);
  });

  it('matches timestamps with an offset by instant, however they are written (#2603)', () => {
    const start = '2026-12-24T14:00:00.000-05:00';
    for (const same of ['2026-12-24T14:00:00-05:00', '2026-12-24T19:00:00Z', '2026-12-24T19:00Z', '2026-12-24T20:00:00.000+01:00']) {
      expect(argsMatch({ start }, { start: same }), same).toBe(true);
    }
    expect(argsMatch({ start }, { start: '2026-12-24T14:30:00-05:00' })).toBe(false);
    // A time with no offset is not one instant: only the exact string matches.
    expect(argsMatch({ start }, { start: '2026-12-24T14:00:00' })).toBe(false);
    expect(argsMatch({ start: '2026-12-24T14:00:00' }, { start: '2026-12-24T14:00:00' })).toBe(true);
  });
});

describe('argsContain', () => {
  it('needs each named argument to contain its text, case-insensitively', () => {
    expect(argsContain({ title: 'q3 budget' }, { title: 'Q3 Budget review with Dana' })).toBe(true);
    expect(argsContain({ title: 'q3 budget' }, { title: 'Budget review' })).toBe(false);
    expect(argsContain({ title: 'q3 budget' }, {})).toBe(false);
  });
});

describe('matchToolStub', () => {
  const stubs: Record<string, ToolStub[]> = {
    'scheduler-update': [
      { match: { action: 'edit', job_id: 'job-1' }, return: { updated: true } },
      { match: {}, error: 'job not found' },
    ],
  };

  it('returns the first matching stub', () => {
    expect(matchToolStub('scheduler-update', { action: 'edit', job_id: 'job-1' }, stubs))
      .toEqual({ match: { action: 'edit', job_id: 'job-1' }, return: { updated: true } });
    expect(matchToolStub('scheduler-update', { action: 'edit', job_id: 'other' }, stubs)?.error)
      .toBe('job not found');
  });

  it('requires a stub\'s contains as well as its match', () => {
    const withContains: Record<string, ToolStub[]> = {
      'calendar-create-event': [
        { match: { mailbox: 'work' }, contains: { title: 'Q3 budget' }, return: { created: true } },
        { match: { mailbox: 'work' }, error: 'wrong event' },
      ],
    };
    expect(matchToolStub('calendar-create-event', { mailbox: 'work', title: 'Q3 Budget' }, withContains)?.return).toEqual({ created: true });
    expect(matchToolStub('calendar-create-event', { mailbox: 'work', title: 'Lunch' }, withContains)?.error).toBe('wrong event');
  });

  it('returns undefined for an unstubbed tool or no match', () => {
    expect(matchToolStub('email-send', {}, stubs)).toBeUndefined();
    expect(matchToolStub('x', {}, { x: [{ match: { a: 1 }, return: {} }] })).toBeUndefined();
  });
});
