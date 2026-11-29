import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { BACKLOG_COUNT_CAP, OnboardingTriageReleaseHandler, countBacklog } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { TaskRow } from '../../../../src/db/queries/tasks.js';
import type { ListTasksFilters } from '../../../../src/db/task-repo.js';

const logger = pino({ level: 'silent' });

function makeWorld(inboxStatus: string, extraTags: string[] = [], parentStatus = 'open', principalMailboxes?: unknown, countTimeoutMs?: number) {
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

const START = new Date('2026-11-20T12:00:00Z');
const startSec = Math.floor(START.getTime() / 1000);
const DAY = 86_400;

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

  it('stops on a cursor that does not move', async () => {
    const client = { listMessagesPage: vi.fn(async () => ({ messages: [msg(startSec - DAY)], nextCursor: 'same' })) };
    const counted = await countBacklog(client, new Set(), START);
    expect(client.listMessagesPage).toHaveBeenCalledTimes(2);
    expect(counted.unread_before_start).toBe(2);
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
        { mailbox: 'mb1', mailbox_label: 'Work', triage_start_at: START.toISOString(), unread_before_start: 2, unread_in_sweep_window: 1 },
        { mailbox: 'legacy', mailbox_label: 'Old', triage_start_at: null },
      ],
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
      mailboxes: [{ mailbox: 'mb1', mailbox_label: 'Work', triage_start_at: START.toISOString(), count_error: 'The unread backlog could not be counted.' }],
    });
  });

  it('still releases when the mailboxes cannot be listed', async () => {
    const mailboxes = { list: vi.fn(async () => { throw new Error('db down'); }), ceoClient: vi.fn() };
    const w = makeWorld('done', [], 'open', mailboxes);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({ released: true, mailboxes: { count_error: 'The mailboxes could not be listed to count their backlog.' } });
  });

  it('stops a slow count at its own time limit and still reports the release', async () => {
    let signal: AbortSignal | undefined;
    const mailboxes = {
      list: vi.fn(async () => [{ id: 'mb1', label: 'Work', triageStartAt: START }]),
      ceoClient: vi.fn(async (_id: string, _log: unknown, budget: { signal: AbortSignal }) => {
        signal = budget.signal;
        return { listMessagesPage: vi.fn(() => new Promise<never>(() => {})) };
      }),
    };
    const w = makeWorld('done', [], 'open', mailboxes, 20);
    const result = await w.run();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({ released: true, mailboxes: { count_error: 'The unread backlog could not be counted in time.' } });
    expect(signal?.aborted).toBe(true);
  });
});
