import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { BACKLOG_COUNT_CAP, OnboardingTriageReleaseHandler, countBacklog } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';
import type { ListTasksFilters } from '../../../../src/db/task-repo.js';

const logger = pino({ level: 'silent' });

function makeWorld(inboxStatus: string, extraTags: string[] = [], parentStatus = 'open', principalMailboxes?: unknown, countTimeoutMs?: number, ctxExtra: Record<string, unknown> = {}) {
  const tasks = [
    { id: 'parent', status: parentStatus, tags: ['onboarding'], parentTaskId: null, createdBy: 'onboarding' },
    {
      id: 'inbox',
      status: inboxStatus,
      tags: ['onboarding', 'onboarding:topic:inbox-expectations', 'onboarding:session:first-conversation', ...extraTags],
      parentTaskId: 'parent',
      createdBy: 'onboarding',
    },
  ] as TaskRow[];
  const taskRepo = {
    listTasks: vi.fn(async (f: ListTasksFilters) =>
      tasks.filter((t) =>
        (!f.tag || t.tags.includes(f.tag)) &&
        (!f.statuses || f.statuses.includes(t.status)) &&
        (!f.parentTaskId || t.parentTaskId === f.parentTaskId)),
    ),
    getTask: vi.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
  };
  const onboardingService = {
    releaseTriageHold: vi.fn(async () => {}),
    readState: vi.fn(async () => ({ taskId: 'parent' })),
  };
  const run = () =>
    new OnboardingTriageReleaseHandler(countTimeoutMs).execute({
      input: {},
      log: logger,
      onboardingService,
      taskRepo,
      principalMailboxes,
      ...ctxExtra,
    } as unknown as ToolContext);
  return { run, onboardingService };
}

describe('onboarding-triage-release', () => {
  it('refuses while the inbox-expectations topic is not done', async () => {
    const w = makeWorld('open');
    const result = await w.run();
    expect(result.success).toBe(false);
    expect(w.onboardingService.releaseTriageHold).not.toHaveBeenCalled();
  });

  it('refuses when the inbox-expectations topic was declined', async () => {
    const w = makeWorld('done', ['onboarding:declined']);
    const result = await w.run();
    expect(result.success).toBe(false);
    expect(w.onboardingService.releaseTriageHold).not.toHaveBeenCalled();
  });

  it('releases the hold once the inbox-expectations topic is done', async () => {
    const w = makeWorld('done');
    const result = await w.run();
    expect(result.success).toBe(true);
    expect(w.onboardingService.releaseTriageHold).toHaveBeenCalledTimes(1);
  });

  // Marking inbox-expectations done can complete the onboarding task when it was the last topic.
  it('releases the hold when completing inbox-expectations also completed the onboarding task', async () => {
    const w = makeWorld('done', [], 'done');
    const result = await w.run();
    expect(result.success).toBe(true);
    expect(w.onboardingService.releaseTriageHold).toHaveBeenCalledTimes(1);
  });

  it('still refuses a declined inbox-expectations on a completed onboarding task', async () => {
    const w = makeWorld('done', ['onboarding:declined'], 'done');
    const result = await w.run();
    expect(result.success).toBe(false);
    expect(w.onboardingService.releaseTriageHold).not.toHaveBeenCalled();
  });

  it('refuses when the run was cancelled', async () => {
    const w = makeWorld('done', [], 'cancelled');
    const result = await w.run();
    expect(result.success).toBe(false);
    expect(w.onboardingService.releaseTriageHold).not.toHaveBeenCalled();
  });
});

const DAY = 86_400;
// A recent start line, so its 14-day cutoff is always inside a sweep's reach.
const startSec = Math.floor(Date.now() / 1000) - 2 * DAY;
const START = new Date(startSec * 1000);
const SWEEP_SINCE = new Date((startSec - 14 * DAY) * 1000).toISOString();

function msg(date: number, over: Partial<{ unread: boolean; folders: string[]; from: string }> = {}) {
  return { unread: over.unread ?? true, folders: over.folders ?? ['INBOX'], from: [{ email: over.from ?? 'someone@example.com' }], date };
}

/** A client serving `all` in pages of 20, newest first, as Nylas does. */
function pagedClient(all: ReturnType<typeof msg>[]) {
  return {
    listMessagesPage: vi.fn(async (o: { pageToken?: string; limit: number }) => {
      const at = o.pageToken ? Number(o.pageToken) : 0;
      const next = at + o.limit;
      return { messages: all.slice(at, next), ...(next < all.length ? { nextCursor: String(next) } : {}) };
    }),
  };
}

describe('countBacklog', () => {
  it('counts unread INBOX mail before the start line, and the part in the 14 days before it', async () => {
    const client = pagedClient([
      msg(startSec - 1 * DAY),
      msg(startSec - 13 * DAY),
      msg(startSec - 20 * DAY),
      msg(startSec - 40 * DAY),
    ]);
    const counted = await countBacklog(client, new Set(), START);
    expect(counted).toEqual({ unread_before_start: 4, unread_in_sweep_window: 2 });
    expect(client.listMessagesPage).toHaveBeenCalledWith(expect.objectContaining({ folder: 'INBOX', unread: true, receivedBefore: startSec - 1 }));
  });

  it('skips Curia\'s own, read, non-INBOX and on-or-after-start mail', async () => {
    const counted = await countBacklog(pagedClient([
      msg(startSec + 10),
      msg(startSec - DAY, { from: 'curia@example.com' }),
      msg(startSec - DAY, { unread: false }),
      msg(startSec - DAY, { folders: ['SENT'] }),
      msg(startSec - DAY),
    ]), new Set(['curia@example.com']), START);
    expect(counted).toEqual({ unread_before_start: 1, unread_in_sweep_window: 1 });
  });

  it('stops past the cap and says both counts are "over" while still inside the window', async () => {
    const all = Array.from({ length: BACKLOG_COUNT_CAP + 50 }, (_, i) => msg(startSec - 60 - i * 60));
    const client = pagedClient(all);
    const counted = await countBacklog(client, new Set(), START);
    expect(counted).toEqual({
      unread_before_start: BACKLOG_COUNT_CAP, unread_in_sweep_window: BACKLOG_COUNT_CAP,
      before_start_over: true, sweep_window_over: true,
    });
    expect(client.listMessagesPage.mock.calls.length).toBeLessThan(all.length / 20);
  });

  it('keeps the window count exact when the cap is reached past the window', async () => {
    const recent = Array.from({ length: 37 }, (_, i) => msg(startSec - DAY - i * 60));
    const old = Array.from({ length: BACKLOG_COUNT_CAP }, (_, i) => msg(startSec - 30 * DAY - i * 60));
    const counted = await countBacklog(pagedClient([...recent, ...old]), new Set(), START);
    expect(counted).toEqual({ unread_before_start: BACKLOG_COUNT_CAP, unread_in_sweep_window: 37, before_start_over: true });
  });

  it('reports a cursor that does not move as incomplete, without counting the repeated page', async () => {
    const client = { listMessagesPage: vi.fn(async () => ({ messages: [msg(startSec - DAY)], nextCursor: 'same' })) };
    const counted = await countBacklog(client, new Set(), START);
    expect(client.listMessagesPage).toHaveBeenCalledTimes(2);
    expect(counted).toEqual({ unread_before_start: 1, unread_in_sweep_window: 1, count_incomplete: true });
  });

  it('reports a page-cap exit over mostly filtered mail as incomplete, not "over"', async () => {
    const own = Array.from({ length: 1000 }, (_, i) => msg(startSec - 60 - i, { from: 'curia@example.com' }));
    const client = pagedClient([msg(startSec - DAY), ...own]);
    const counted = await countBacklog(client, new Set(['curia@example.com']), START);
    expect(counted).toEqual({ unread_before_start: 1, unread_in_sweep_window: 1, count_incomplete: true });
    expect(client.listMessagesPage.mock.calls.length).toBeLessThanOrEqual(20);
  });
});

describe('onboarding-triage-release backlog', () => {
  it('returns each mailbox\'s backlog after releasing, and no count for a mailbox with no start line', async () => {
    const client = pagedClient([msg(startSec - DAY), msg(startSec - 30 * DAY)]);
    const mailboxes = {
      list: vi.fn(async () => [
        { id: 'mb1', label: 'Work', triageStartAt: START },
        { id: 'legacy', label: 'Old', triageStartAt: null },
      ]),
      ceoClient: vi.fn(async () => client),
    };
    const w = makeWorld('done', [], 'open', mailboxes);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({
      released: true,
      mailboxes: [
        { mailbox: 'mb1', mailbox_label: 'Work', triage_start_at: START.toISOString(), sweep_since: SWEEP_SINCE, unread_before_start: 2, unread_in_sweep_window: 1 },
        { mailbox: 'legacy', mailbox_label: 'Old', triage_start_at: null },
      ],
      displayTimezone: 'UTC',
    });
    expect(mailboxes.ceoClient).toHaveBeenCalledTimes(1);
  });

  it('still releases when a mailbox cannot be counted', async () => {
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }]),
      ceoClient: vi.fn(async () => ({ listMessagesPage: vi.fn(async () => { throw new Error('nylas 503'); }) })),
    };
    const w = makeWorld('done', [], 'open', mailboxes);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(w.onboardingService.releaseTriageHold).toHaveBeenCalledTimes(1);
    expect(result.data).toEqual({
      released: true,
      mailboxes: [{ mailbox: 'mb1', mailbox_label: 'Work', triage_start_at: START.toISOString(), sweep_since: SWEEP_SINCE, count_error: 'The unread backlog could not be counted.' }],
      displayTimezone: 'UTC',
    });
  });

  it('gives the cutoff in the principal\'s timezone, and none when it is past a sweep\'s reach', async () => {
    const old = new Date(Date.now() - 400 * DAY * 1000);
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }, { id: 'old', label: 'Old', triageStartAt: old }]),
      ceoClient: vi.fn(async () => pagedClient([])),
    };
    const w = makeWorld('done', [], 'open', mailboxes, undefined, { timezone: 'America/Toronto' });
    const result = await w.run();
    if (!result.success) throw new Error('expected success');
    const [work, tooOld] = (result.data as { mailboxes: Array<Record<string, unknown>> }).mailboxes;
    expect(work!.sweep_since).toMatch(/[-+]\d\d:\d\d$/);
    expect(new Date(work!.sweep_since as string).toISOString()).toBe(SWEEP_SINCE);
    expect(tooOld!.sweep_since).toBeUndefined();
    expect(tooOld!.sweep_too_old).toBe(true);
    expect(tooOld!.unread_before_start).toBe(0);
  });

  it('says so when no principal mailbox capability is available', async () => {
    const w = makeWorld('done');
    const result = await w.run();
    if (!result.success) throw new Error('expected success');
    expect(result.data).toMatchObject({ released: true, mailboxes: { count_error: 'No principal mailbox is available to count.' } });
  });

  it('still releases when the mailboxes cannot be listed', async () => {
    const mailboxes = { list: vi.fn(async () => { throw new Error('db down'); }), ceoClient: vi.fn() };
    const w = makeWorld('done', [], 'open', mailboxes);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ released: true, mailboxes: { count_error: 'The mailboxes could not be listed to count their backlog.' } });
  });

  // A timeout keeps the mailbox ids and cutoffs the sweep offer needs, and the counts that finished.
  it('stops a slow count at its own time limit, keeping each mailbox and the counts that finished', async () => {
    const signals: AbortSignal[] = [];
    const mailboxes = {
      list: vi.fn(async () => [
        { id: 'fast', label: 'Fast', triageStartAt: START },
        { id: 'slow', label: 'Slow', triageStartAt: START },
      ]),
      ceoClient: vi.fn(async (id: string, _log: unknown, budget: { signal: AbortSignal }) => {
        signals.push(budget.signal);
        return id === 'fast' ? pagedClient([msg(startSec - DAY)]) : { listMessagesPage: vi.fn(() => new Promise<never>(() => {})) };
      }),
    };
    const w = makeWorld('done', [], 'open', mailboxes, 20);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      released: true,
      mailboxes: [
        { mailbox: 'fast', sweep_since: SWEEP_SINCE, unread_before_start: 1, unread_in_sweep_window: 1 },
        { mailbox: 'slow', sweep_since: SWEEP_SINCE, count_error: 'The unread backlog could not be counted in time.' },
      ],
    });
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('keeps the count inside the tool\'s own deadline', async () => {
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }]),
      ceoClient: vi.fn(async () => ({ listMessagesPage: vi.fn(() => new Promise<never>(() => {})) })),
    };
    // Ten seconds of margin leave 20 ms of a 25 s count budget.
    const w = makeWorld('done', [], 'open', mailboxes, undefined, { deadline: Date.now() + 10_020 });
    const result = await w.run();
    if (!result.success) throw new Error('expected success');
    expect(result.data).toMatchObject({ mailboxes: [{ mailbox: 'mb1', count_error: 'The unread backlog could not be counted in time.' }] });
  });

  it('aborts the count when the tool is aborted', async () => {
    let signal: AbortSignal | undefined;
    const tool = new AbortController();
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }]),
      ceoClient: vi.fn(async (_id: string, _log: unknown, budget: { signal: AbortSignal }) => {
        signal = budget.signal;
        tool.abort();
        return { listMessagesPage: vi.fn(async () => { throw new Error('aborted'); }) };
      }),
    };
    const w = makeWorld('done', [], 'open', mailboxes, undefined, { signal: tool.signal });
    const result = await w.run();
    expect(result.success).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it('hands the count an already-aborted signal as aborted', async () => {
    let signal: AbortSignal | undefined;
    const tool = new AbortController();
    tool.abort();
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }]),
      ceoClient: vi.fn(async (_id: string, _log: unknown, budget: { signal: AbortSignal }) => {
        signal = budget.signal;
        return pagedClient([]);
      }),
    };
    const w = makeWorld('done', [], 'open', mailboxes, undefined, { signal: tool.signal });
    const result = await w.run();
    expect(result.success).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it('still releases, with times in UTC, when the timezone is invalid', async () => {
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }, { id: 'none', label: 'Legacy', triageStartAt: null }]),
      ceoClient: vi.fn(async () => pagedClient([])),
    };
    const w = makeWorld('done', [], 'open', mailboxes, undefined, { timezone: 'Not/AZone' });
    const result = await w.run();
    if (!result.success) throw new Error('expected success');
    const [work, legacy] = (result.data as { mailboxes: Array<Record<string, unknown>> }).mailboxes;
    expect(new Date(work!.sweep_since as string).toISOString()).toBe(SWEEP_SINCE);
    expect(legacy!.triage_start_at).toBeNull();
  });
});
