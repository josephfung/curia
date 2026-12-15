// handler.test.ts — delegate skill: forwarding of relay context for specialist resume (#995).
import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { DelegateHandler } from './handler.js';
import type { ToolContext } from '../../src/skills/types.js';
import type { EventBus } from '../../src/bus/bus.js';
import type { BusEvent, AgentTaskEvent } from '../../src/bus/events.js';
import { createAgentResponse } from '../../src/bus/events.js';
import { turnActionLine } from '../../src/agents/turn-action-lines.js';
import { encodeResumeToken } from '../../src/agents/resume-token.js';
import { DelegationGuard, delegationKey, parseDelegateFailureData } from '../../src/agents/delegation-guard.js';
import { AgentRegistry } from '../../src/agents/agent-registry.js';
import type { VerificationRuntime } from '../../src/verification/index.js';
import type { Verification } from '../../src/verification/types.js';
import { isLiveTurnGrantActive, issueLiveTurnGrant } from '../../src/autonomy/live-turn-grants.js';

/** Fake bus that, when an agent.task is published, immediately delivers a successful
 *  agent.response parented to it so DelegateHandler's await resolves. */
function makeBus(responseContent = 'done') {
  const published: BusEvent[] = [];
  const responseHandlers: Array<(e: BusEvent) => unknown> = [];
  const bus = {
    subscribe(type: string, _layer: string, handler: (e: BusEvent) => unknown) {
      if (type === 'agent.response') responseHandlers.push(handler);
    },
    async publish(_layer: string, event: BusEvent) {
      published.push(event);
      if (event.type === 'agent.task') {
        const task = event as AgentTaskEvent;
        const resp = createAgentResponse({
          agentId: task.payload.agentId,
          conversationId: task.payload.conversationId,
          content: responseContent,
          skillsCalled: [],
          parentEventId: task.id,
        });
        for (const h of responseHandlers) await h(resp);
      }
    },
  } as unknown as EventBus;
  return { bus, published };
}

const agentRegistryMock: {
  has: (n: string) => boolean;
  get: (n: string) => { name: string; role: string };
  listSpecialists: () => Array<{ name: string }>;
} = {
  has: (n: string) => n === 'research-analyst',
  get: (n: string) => ({ name: n, role: 'specialist' }),
  listSpecialists: () => [{ name: 'research-analyst' }],
};

const agentRegistry = agentRegistryMock as unknown as ToolContext['agentRegistry'];

function useCalendarRegistry(): void {
  agentRegistryMock.has = (n: string) => n === 'calendar';
  agentRegistryMock.get = (n: string) => ({ name: n, role: 'specialist' });
  agentRegistryMock.listSpecialists = () => [{ name: 'calendar' }];
}

function restoreDefaultRegistry(): void {
  agentRegistryMock.has = (n: string) => n === 'research-analyst';
  agentRegistryMock.get = (n: string) => ({ name: n, role: 'specialist' });
  agentRegistryMock.listSpecialists = () => [{ name: 'research-analyst' }];
}

function makeCtx(bus: EventBus, over: Partial<ToolContext> = {}): ToolContext {
  return {
    input: { agent: 'research-analyst', task: 'find the acquisition comps' },
    log: pino({ level: 'silent' }),
    bus,
    agentRegistry,
    agentId: 'coordinator',
    conversationId: 'user-conv',
    channelId: 'email',
    taskMetadata: { originator: { contactId: 'ceo', systemRole: 'principal', channel: 'email', initiatedAt: 't' } },
    ...over,
  } as unknown as ToolContext;
}

describe('DelegateHandler unknown target (#2885)', () => {
  function registryWith(running: string[], notRunning: string[]): ToolContext['agentRegistry'] {
    const registry = new AgentRegistry();
    registry.register('coordinator', { role: 'coordinator', description: 'Coordinator' });
    for (const name of running) registry.register(name, { role: 'specialist', description: name });
    registry.markNotRunning(notRunning);
    return registry;
  }

  it('says an installed agent that is not running is switched off, and not to retry or call it temporary', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, {
      input: { agent: 'calendar', task: 'place a hold on Monday at 7pm' },
      agentRegistry: registryWith(['contacts'], ['calendar']),
    }));
    expect(result.success).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain("'calendar'");
    expect(error).toMatch(/not switched on/);
    expect(error).toMatch(/retrying will not help/i);
    expect(error).toMatch(/not a temporary/i);
    expect(published.some((e) => e.type === 'agent.task')).toBe(false);
  });

  it('keeps the unknown-name error, with the specialists that exist, for a name no install has', async () => {
    const { bus } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, {
      input: { agent: 'calender', task: 'place a hold' },
      agentRegistry: registryWith(['contacts'], ['calendar']),
    }));
    expect(result).toEqual({ success: false, error: "Agent 'calender' not found. Available specialists: contacts" });
  });
});

describe('DelegateHandler specialist failure without a structured reason (#2914)', () => {
  /** Bus whose specialist answers with isError and no reason/retryable (e.g. empty text after tool use). */
  function makeErrorBus(actions?: string[]) {
    const handlers: Array<(e: BusEvent) => unknown> = [];
    return {
      subscribe(type: string, _layer: string, handler: (e: BusEvent) => unknown) {
        if (type === 'agent.response') handlers.push(handler);
      },
      async publish(_layer: string, event: BusEvent) {
        if (event.type !== 'agent.task') return;
        const task = event as AgentTaskEvent;
        const resp = createAgentResponse({
          agentId: task.payload.agentId,
          conversationId: task.payload.conversationId,
          content: 'generic failure',
          isError: true,
          ...(actions && { actions }),
          parentEventId: task.id,
        });
        for (const h of handlers) await h(resp);
      },
    } as unknown as EventBus;
  }

  it('keeps what the specialist did before failing, as a failed result carrying its actions', async () => {
    const actions = ['created task t1 "X"'];
    const result = await new DelegateHandler().execute(makeCtx(makeErrorBus(actions)));
    expect(result.success).toBe(true);
    const data = (result as { data: { agent: string; failed: boolean; message: string; actions: string[] } }).data;
    expect(data.failed).toBe(true);
    expect(data.agent).toBe('research-analyst');
    expect(data.actions).toEqual(actions);
    // Complete enough for the runtime's failure handling to parse, not a silent success.
    expect(parseDelegateFailureData(data)).toMatchObject({ failed: true, reason: 'api_error', retryable: false });
    expect(turnActionLine('delegate', { agent: 'research-analyst', task: 'x' }, result)).toMatch(/^FAILED partway/);
  });

  it('still returns success: false when the failed specialist did nothing', async () => {
    const result = await new DelegateHandler().execute(makeCtx(makeErrorBus()));
    expect(result.success).toBe(false);
  });
});

describe('DelegateHandler relay-context forwarding (#995)', () => {
  it('forwards delegationOrigin (coordinator routing + brief) and originator on the specialist task', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus));
    expect(result.success).toBe(true);

    const task = published.find(e => e.type === 'agent.task');
    expect(task).toBeDefined();
    expect((task as AgentTaskEvent).payload.metadata).toMatchObject({
      delegationOrigin: {
        conversationId: 'user-conv',
        channelId: 'email',
        agentId: 'coordinator',
        originalTask: 'find the acquisition comps',
      },
      originator: { contactId: 'ceo', systemRole: 'principal', channel: 'email', initiatedAt: 't' },
    });
  });

  it('forwards the coordinator task id on delegationOrigin (#1860)', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, { taskEventId: 'task-coord-1' }));
    expect(result.success).toBe(true);
    const task = published.find(e => e.type === 'agent.task');
    expect((task as AgentTaskEvent).payload.metadata).toMatchObject({
      delegationOrigin: { taskEventId: 'task-coord-1', conversationId: 'user-conv' },
    });
  });

  // #2969: the task the request serves rides as structured metadata, not prose.
  it('carries task_id to the specialist as servesTaskId', async () => {
    const { bus, published } = makeBus();
    const taskId = '00000000-0000-4000-8000-0000000000aa';
    const result = await new DelegateHandler().execute(makeCtx(bus, {
      input: { agent: 'research-analyst', task: 'find the acquisition comps', task_id: taskId },
    }));
    expect(result.success).toBe(true);
    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.metadata).toMatchObject({ servesTaskId: taskId });
    expect(task.payload.content).not.toContain(taskId);
  });

  it('rejects a malformed task_id and delegates nothing', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, {
      input: { agent: 'research-analyst', task: 'find the acquisition comps', task_id: 'task-1' },
    }));
    expect(result).toEqual({ success: false, error: expect.stringContaining('Nothing was delegated') });
    expect(published).toHaveLength(0);
  });

  it('forwards delegationOrigin without originator when no originator is in ctx', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { taskMetadata: undefined }),
    );
    expect(result.success).toBe(true);

    const task = published.find(e => e.type === 'agent.task');
    expect(task).toBeDefined();
    expect((task as AgentTaskEvent).payload.metadata).toMatchObject({
      delegationOrigin: {
        conversationId: 'user-conv',
        channelId: 'email',
        agentId: 'coordinator',
        originalTask: 'find the acquisition comps',
      },
    });
    expect((task as AgentTaskEvent).payload.metadata).not.toHaveProperty('originator');
  });

  it('forwards the live-principal-turn signal across a synchronous delegation (#1126)', async () => {
    // The crux of #1126's delegated-elevated support: a specialist delegated-to inside the CEO's
    // live turn inherits liveTurn, so it can satisfy the elevated gate (e.g. contact-set-tier).
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, { liveTurn: true }));
    expect(result.success).toBe(true);

    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    // liveTurn is a DISTINCT payload field, not a metadata-bag key — so it cannot be persisted.
    expect(task.payload.liveTurn).toBe(true);
    expect(task.payload.metadata).not.toHaveProperty('liveTurn');
  });

  it('does NOT forward a live signal when the delegating turn is not live', async () => {
    // An autonomous/woken coordinator turn (no liveTurn) delegating to a specialist must not
    // manufacture live-ness — the sub-task stays non-live and elevated skills stay blocked.
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(makeCtx(bus, { liveTurn: undefined }));
    expect(result.success).toBe(true);

    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.liveTurn).toBeUndefined();
  });

  it('bounds the specialist\'s live turn to a voice hand-off\'s grant, off the metadata bag (#2495, #2515)', async () => {
    const voice = issueLiveTurnGrant({ ttlMs: 60_000 });
    let grantId: string | undefined;
    let activeDuringWait = false;
    const { bus } = makeBus();
    const publish = bus.publish.bind(bus);
    bus.publish = (async (layer: string, event: BusEvent) => {
      if (event.type === 'agent.task') {
        const task = event as AgentTaskEvent;
        grantId = task.payload.liveTurnGrantId;
        expect(task.payload.metadata).not.toHaveProperty('liveTurnGrantId');
        activeDuringWait = isLiveTurnGrantActive(grantId);
        voice.revoke();
        // The call ended mid-wait: the specialist's grant ends with it.
        expect(isLiveTurnGrantActive(grantId)).toBe(false);
      }
      return publish(layer as never, event);
    }) as EventBus['publish'];
    await new DelegateHandler().execute(makeCtx(bus, { liveTurn: true, liveTurnGrantId: voice.id }));
    expect(grantId).toMatch(/^ltg-/);
    expect(grantId).not.toBe(voice.id);
    expect(activeDuringWait).toBe(true);
  });

  it('ends the specialist\'s live turn when the wait ends (#2515)', async () => {
    // Answered, timed out or interrupted: once the coordinator stops waiting, nobody is live
    // in the specialist's exchange, so a later verification or elevated call is not live.
    let grantId: string | undefined;
    let activeDuringWait = false;
    const { bus } = makeBus();
    const publish = bus.publish.bind(bus);
    bus.publish = (async (layer: string, event: BusEvent) => {
      if (event.type === 'agent.task') {
        grantId = (event as AgentTaskEvent).payload.liveTurnGrantId;
        activeDuringWait = isLiveTurnGrantActive(grantId);
      }
      return publish(layer as never, event);
    }) as EventBus['publish'];
    const result = await new DelegateHandler().execute(makeCtx(bus, { liveTurn: true }));
    expect(result.success).toBe(true);
    expect(activeDuringWait).toBe(true);
    expect(isLiveTurnGrantActive(grantId)).toBe(false);
  });

  it('ends the specialist\'s live turn when the wait times out, while it keeps running (#2515)', async () => {
    vi.useFakeTimers();
    try {
      let grantId: string | undefined;
      const bus = {
        subscribe() {},
        // The specialist never answers: publish stays pending, as a running turn does.
        publish(_layer: string, event: BusEvent) {
          if (event.type === 'agent.task') grantId = (event as AgentTaskEvent).payload.liveTurnGrantId;
          return new Promise<void>(() => {});
        },
      } as unknown as EventBus;
      const ctx = makeCtx(bus, { liveTurn: true });
      ctx.input = { agent: 'research-analyst', task: 'find the acquisition comps', timeout_ms: 60_000 };
      const pending = new DelegateHandler().execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(isLiveTurnGrantActive(grantId)).toBe(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await pending;
      expect(isLiveTurnGrantActive(grantId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a slow dispatch claim (#2515)', () => {
    /** A specialist that never answers, behind a claim that takes `claimMs`. */
    function slowClaim(claimMs: number, over: Partial<ToolContext> = {}) {
      const seen: { task?: AgentTaskEvent } = {};
      const bus = {
        subscribe() {},
        publish(_layer: string, event: BusEvent) {
          if (event.type === 'agent.task') seen.task = event as AgentTaskEvent;
          return new Promise<void>(() => {});
        },
      } as unknown as EventBus;
      const ctx = makeCtx(bus, {
        liveTurn: true,
        senderId: 'ceo',
        openDelegationLookup: {
          findInFlight: async () => null,
          acquireRunning: () => new Promise((resolve) => {
            setTimeout(() => resolve({ acquired: true, claim: { delegateEventId: 'd-1' } }), claimMs);
          }),
          releaseRunning: async () => {},
        },
        ...over,
      } as unknown as Partial<ToolContext>);
      ctx.input = { agent: 'research-analyst', task: 'find the acquisition comps', timeout_ms: 60_000 };
      return { ctx, seen };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    // 70s is the claim that outlasts the wait: a TTL started before it would already be spent.
    it.each([40_000, 60_000, 70_000])('keeps the grant for the whole wait after a %dms claim', async (claimMs) => {
      vi.useFakeTimers();
      const { ctx, seen } = slowClaim(claimMs);
      const pending = new DelegateHandler().execute(ctx);
      await vi.advanceTimersByTimeAsync(claimMs);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(isLiveTurnGrantActive(seen.task!.payload.liveTurnGrantId)).toBe(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await pending;
      expect(isLiveTurnGrantActive(seen.task!.payload.liveTurnGrantId)).toBe(false);
    });

    it('does not outlive a parent grant that ended during the claim', async () => {
      vi.useFakeTimers();
      const voice = issueLiveTurnGrant({ ttlMs: 60_000 });
      const { ctx, seen } = slowClaim(70_000, { liveTurnGrantId: voice.id });
      const pending = new DelegateHandler().execute(ctx);
      await vi.advanceTimersByTimeAsync(70_000);
      expect(seen.task!.payload.liveTurnGrantId).not.toBe(voice.id);
      expect(isLiveTurnGrantActive(seen.task!.payload.liveTurnGrantId)).toBe(false);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await pending;
    });

    it('sets the turn deadline from when the wait starts (#2371)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-29T12:00:00Z'));
      const start = Date.now();
      const { ctx, seen } = slowClaim(40_000, { liveTurn: undefined });
      const pending = new DelegateHandler().execute(ctx);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(seen.task!.payload.turnDeadlineAt).toBe(start + 40_000 + 60_000);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await pending;
    });
  });

  it('issues no grant for a turn that is not live (#2515)', async () => {
    const { bus, published } = makeBus();
    await new DelegateHandler().execute(makeCtx(bus, { liveTurn: undefined }));
    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.liveTurnGrantId).toBeUndefined();
  });

  it('forwards a lapsed grant id even when the turn is no longer live (#2495)', async () => {
    const { bus, published } = makeBus();
    await new DelegateHandler().execute(makeCtx(bus, { liveTurn: false, liveTurnGrantId: 'ltg-lapsed-1' }));
    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.liveTurn).toBe(false);
    expect(task.payload.liveTurnGrantId).toBe('ltg-lapsed-1');
  });

  it('drops a live signal and grant that leaked onto a woken task (#2515)', async () => {
    // The specialist's metadata carries no wakeContext, so forwarding the flag would turn a
    // wake into a live principal turn there: the elevated gate and contact-link-identity's
    // principal re-statement would both pass.
    const { bus, published } = makeBus();
    await new DelegateHandler().execute(makeCtx(bus, {
      liveTurn: true,
      liveTurnGrantId: 'ltg-1',
      taskMetadata: {
        originator: { contactId: 'ceo', systemRole: 'principal', channel: 'email', initiatedAt: 't' },
        wakeContext: { derived: false },
      },
    }));
    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.liveTurn).toBeUndefined();
    expect(task.payload.liveTurnGrantId).toBeUndefined();
    expect(task.payload.metadata).not.toHaveProperty('wakeContext');
  });
});

describe('DelegateHandler turn deadline (#2371)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the published agent.task carries turnDeadlineAt = dispatch time + the resolved wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-29T12:00:00Z'));
    const now = Date.now();
    const { bus, published } = makeBus();
    const ctx = makeCtx(bus);
    ctx.input = { agent: 'research-analyst', task: 'find the acquisition comps', timeout_ms: 563_000 };
    const result = await new DelegateHandler().execute(ctx);
    expect(result.success).toBe(true);

    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.turnDeadlineAt).toBe(now + 563_000);
    // A distinct payload field, never a metadata key.
    expect(task.payload.metadata).not.toHaveProperty('turnDeadlineAt');
  });
});

describe('DelegateHandler date-resolve brief validation (#1612)', () => {
  afterEach(() => {
    restoreDefaultRegistry();
  });

  it('rejects a calendar brief that contradicts date-resolve output from this turn', async () => {
    const { bus, published } = makeBus();
    useCalendarRegistry();

    const result = await new DelegateHandler().execute(
      makeCtx(bus, {
        input: {
          agent: 'calendar',
          task: 'Schedule a catch-up on August 1, 2026 at 2pm.',
        },
        turnDateResolveResults: [{ isoDate: '2026-07-31', formatted: 'Friday, July 31, 2026' }],
      }),
    );
    if (result.success) throw new Error('expected delegate to reject a contradicting calendar brief');
    expect(result.error).toMatch(/Brief not sent: the calendar specialist was not asked.*must include a date date-resolve produced/i);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  it('accepts a calendar brief that matches date-resolve output from this turn', async () => {
    const { bus, published } = makeBus();
    useCalendarRegistry();

    const result = await new DelegateHandler().execute(
      makeCtx(bus, {
        input: {
          agent: 'calendar',
          task: 'Schedule a catch-up on Friday, July 31, 2026 at 2pm.',
        },
        turnDateResolveResults: [{ isoDate: '2026-07-31', formatted: 'Friday, July 31, 2026' }],
      }),
    );
    expect(result.success).toBe(true);
    expect(published.find(e => e.type === 'agent.task')).toBeDefined();
  });

  it('rejects relative calendar asks when date-resolve was not called this turn', async () => {
    const { bus, published } = makeBus();
    useCalendarRegistry();

    const result = await new DelegateHandler().execute(
      makeCtx(bus, {
        input: {
          agent: 'calendar',
          task: "What's on my calendar next Tuesday?",
        },
      }),
    );
    if (result.success) throw new Error('expected delegate to require date-resolve first');
    expect(result.error).toMatch(/Brief not sent: the calendar specialist was not asked.*names a day .* without its date/i);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  // #2379: the model writes the date into the brief; the clock confirms it, so no
  // date-resolve round. These are the briefs from two voice calls prod refused.
  describe('checked against the clock', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('sends a brief whose stated date matches today', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-31T16:45:00Z') });
      const { bus, published } = makeBus();
      useCalendarRegistry();
      const task = 'Give the principal a summary of his calendar for today, Saturday October 31, 2026, America/Toronto.';

      const result = await new DelegateHandler().execute(
        makeCtx(bus, { input: { agent: 'calendar', task }, timezone: 'America/Toronto' }),
      );
      expect(result.success).toBe(true);
      const sent = published.find(e => e.type === 'agent.task') as AgentTaskEvent | undefined;
      expect(sent?.payload.content).toBe(task);
    });

    it('adds the date to a brief that only says "tomorrow"', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-31T16:45:00Z') });
      const { bus, published } = makeBus();
      useCalendarRegistry();

      const result = await new DelegateHandler().execute(
        makeCtx(bus, { input: { agent: 'calendar', task: "What's on my calendar tomorrow?" }, timezone: 'America/Toronto' }),
      );
      expect(result.success).toBe(true);
      const sent = published.find(e => e.type === 'agent.task') as AgentTaskEvent | undefined;
      expect(sent?.payload.content).toBe("What's on my calendar tomorrow?\n\n(Dates: tomorrow is Sunday, November 1, 2026.)");
    });

    // The runtime records failures under the brief as given; the dates note must not
    // move this handler's guard onto a different key (#2389 review).
    it('keys the identical-delegation guard on the brief as given, not the noted one', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-31T16:45:00Z') });
      const { bus, published } = makeBus();
      useCalendarRegistry();
      const task = "What's on my calendar tomorrow?";
      const delegationGuard = new DelegationGuard();
      delegationGuard.recordFailure(delegationKey('calendar', task), {
        agent: 'calendar',
        reason: 'specialist_failed',
        retryable: false,
        message: 'calendar unavailable',
      });

      const result = await new DelegateHandler().execute(
        makeCtx(bus, { input: { agent: 'calendar', task }, timezone: 'America/Toronto', delegationGuard }),
      );
      expect(result.success).toBe(true);
      expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
    });

    it('rejects a brief whose weekday contradicts its date', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-31T16:45:00Z') });
      const { bus, published } = makeBus();
      useCalendarRegistry();

      const result = await new DelegateHandler().execute(
        makeCtx(bus, { input: { agent: 'calendar', task: 'Calendar for today, Friday, October 31, 2026.' }, timezone: 'America/Toronto' }),
      );
      if (result.success) throw new Error('expected a contradicted brief to be rejected');
      expect(result.error).toMatch(/which is a Saturday/);
      expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
    });
  });

  it('skips date validation when resuming with a resume_token', async () => {
    const { bus, published } = makeBus();
    useCalendarRegistry();
    const resume_token = encodeResumeToken({
      agent: 'calendar',
      originalTask: 'Schedule the Friday meeting.',
      context: 'Waiting on CEO direction for the exact time.',
    });

    const result = await new DelegateHandler().execute(
      makeCtx(bus, {
        input: {
          agent: 'calendar',
          task: 'Use 2pm.',
          resume_token,
        },
      }),
    );
    expect(result.success).toBe(true);
    expect(published.find(e => e.type === 'agent.task')).toBeDefined();
  });
});

describe('DelegateHandler resume_token decode', () => {
  it('builds a task brief from a valid resume_token (original task + progress + CEO direction)', async () => {
    const { bus, published } = makeBus();
    const resume_token = encodeResumeToken({
      agent: 'research-analyst',
      originalTask: 'compile the acquisition comps',
      context: 'gathered 3 of 5 comps; blocked on the private ones',
    });
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { input: { agent: 'research-analyst', task: 'use the public filings only', resume_token } }),
    );
    expect(result.success).toBe(true);
    const task = published.find(e => e.type === 'agent.task');
    expect(task).toBeDefined();
    expect((task as AgentTaskEvent).payload.content).toContain('compile the acquisition comps'); // original_task
    expect((task as AgentTaskEvent).payload.content).toContain('gathered 3 of 5 comps');          // progress/context
    expect((task as AgentTaskEvent).payload.content).toContain('use the public filings only');    // CEO direction (task)
  });

  // #2969: the resumed run still serves the task the first one did; an explicit task_id wins.
  it.each([
    ['the token\'s task when the call names none', undefined, '00000000-0000-4000-8000-0000000000aa'],
    ['an explicit task_id over the token\'s', '00000000-0000-4000-8000-0000000000bb', '00000000-0000-4000-8000-0000000000bb'],
  ])('carries %s', async (_label, task_id, expected) => {
    const { bus, published } = makeBus();
    const resume_token = encodeResumeToken({
      agent: 'research-analyst', originalTask: 'book the call', context: 'asked which slot',
      servesTaskId: '00000000-0000-4000-8000-0000000000aa',
    });
    const result = await new DelegateHandler().execute(makeCtx(bus, {
      input: { agent: 'research-analyst', task: 'the 3pm slot', resume_token, ...(task_id ? { task_id } : {}) },
    }));
    expect(result.success).toBe(true);
    const task = published.find(e => e.type === 'agent.task') as AgentTaskEvent;
    expect(task.payload.metadata).toMatchObject({ servesTaskId: expected });
  });

  it('rejects a malformed resume_token without publishing a task', async () => {
    const { bus, published } = makeBus();
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { input: { agent: 'research-analyst', task: 'continue', resume_token: '!!!not base64 json!!!' } }),
    );
    if (result.success) throw new Error('expected delegate to reject a malformed resume_token');
    expect(result.error).toMatch(/could not be decoded|corrupted/i);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  it('rejects a resume_token minted for a different specialist (cross-agent guard)', async () => {
    const { bus, published } = makeBus();
    const resume_token = encodeResumeToken({ agent: 'accounts-specialist', originalTask: 'x', context: 'y' });
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { input: { agent: 'research-analyst', task: 'continue', resume_token } }),
    );
    if (result.success) throw new Error('expected delegate to reject a cross-agent resume_token');
    expect(result.error).toMatch(/accounts-specialist/);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  it('rejects a resume_token with an empty agent field (cross-agent guard bypass via falsy agent)', async () => {
    const { bus, published } = makeBus();
    // Encode a token with agent: "" — decodeResumeToken accepts it (validates only typeof),
    // so the handler's strict-equality guard must reject it rather than letting it through via
    // the old `payload.agent && payload.agent !== agent` falsy-bypass.
    const resume_token = Buffer.from(
      JSON.stringify({ v: 1, agent: '', original_task: 'orig task', context: 'progress' }),
    ).toString('base64');
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { input: { agent: 'research-analyst', task: 'continue', resume_token } }),
    );
    if (result.success) throw new Error('expected delegate to reject an empty-agent resume_token');
    expect(result.error).toMatch(/empty agent field|corrupted/i);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  it('rejects a resume_token whose required field is an empty string', async () => {
    const { bus, published } = makeBus();
    // Valid base64/JSON with the right keys, but original_task is empty — the shared decode accepts
    // it (it is a string), so the handler's own empty-field guard must still reject it.
    const resume_token = encodeResumeToken({ agent: 'research-analyst', originalTask: '', context: 'y' });
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { input: { agent: 'research-analyst', task: 'continue', resume_token } }),
    );
    if (result.success) throw new Error('expected delegate to reject an empty-field resume_token');
    expect(result.error).toMatch(/missing required fields/i);
    expect(published.find(e => e.type === 'agent.task')).toBeUndefined();
  });

  it('warns but proceeds when the resume_token version does not match', async () => {
    const { bus, published } = makeBus();
    const logger = pino({ level: 'silent' });
    const warnSpy = vi.spyOn(logger, 'warn');
    // Hand-craft a token with a future version (encodeResumeToken always stamps the current one).
    const resume_token = Buffer.from(
      JSON.stringify({ v: 99, agent: 'research-analyst', original_task: 'orig task', context: 'progress' }),
    ).toString('base64');
    const result = await new DelegateHandler().execute(
      makeCtx(bus, { log: logger, input: { agent: 'research-analyst', task: 'continue', resume_token } }),
    );
    expect(result.success).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ tokenVersion: 99, expectedVersion: 1 }),
      expect.stringMatching(/version mismatch/i),
    );
    // Despite the mismatch it still proceeds and builds the brief.
    const task = published.find(e => e.type === 'agent.task');
    expect(task).toBeDefined();
    expect((task as AgentTaskEvent).payload.content).toContain('orig task');
  });
});

describe('DelegateHandler resolved entities (#1818)', () => {
  it('returns contact IDs parsed from the specialist <resolved_entities> block', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { bus } = makeBus(
      `Xiaopu Fung is on file.\n<resolved_entities><contact name="Xiaopu Fung" id="${id}" role="Spouse"/></resolved_entities>`,
    );
    const result = await new DelegateHandler().execute(makeCtx(bus));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      agent: 'research-analyst',
      resolvedContactIds: [id],
    });
  });
});

describe('DelegateHandler sign-in code tracking from ceo-inbox (#2017)', () => {
  afterEach(() => {
    restoreDefaultRegistry();
  });

  function useInboxRegistry(): void {
    agentRegistryMock.has = (n: string) => n === 'ceo-inbox' || n === 'research-analyst';
    agentRegistryMock.get = (n: string) => ({ name: n, role: 'specialist' });
    agentRegistryMock.listSpecialists = () => [{ name: 'ceo-inbox' }, { name: 'research-analyst' }];
  }

  function makeVerification(over: Partial<Verification> = {}): Verification {
    return {
      id: 'ver-1',
      purpose: 'sign_in',
      kind: 'code',
      delivery: 'email',
      site: 'aircanada.com',
      pageDomain: 'aircanada.com',
      browserSessionId: 'sess-1',
      taskId: null,
      conversationId: null,
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      resolvedAt: null,
      metadata: {},
      ...over,
    };
  }

  function makeRuntime(rows: Verification[] | Error) {
    const register = vi.fn();
    const closed = vi.fn();
    const listActive = vi.fn(async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    });
    const runtime = { listActive, tracker: { register, closed } } as unknown as VerificationRuntime;
    return { runtime, register, closed, listActive };
  }

  const inboxInput = { agent: 'ceo-inbox', task: 'find the Air Canada code in the inbox' };

  it('registers a 6-8 character code from a ceo-inbox result for the pending email verification', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const { runtime, register } = makeRuntime([makeVerification()]);
    const result = await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
    expect(result.success).toBe(true);
    expect(register).toHaveBeenCalledWith('ver-1', 'aircanada.com', '739204', 'sess-1');
    // The result returned to the coordinator is unchanged.
    if (!result.success) return;
    expect(JSON.stringify(result.data)).toContain('739204');
  });

  it('registers against every pending-or-recent email verification, never a satisfied one, and ignores other deliveries', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Code: 739204');
    const { runtime, register, closed } = makeRuntime([
      makeVerification({ id: 'ver-1' }),
      makeVerification({ id: 'ver-2', pageDomain: 'idp.example.com' }),
      makeVerification({ id: 'ver-sms', delivery: 'sms' }),
      makeVerification({ id: 'ver-late', status: 'expired' }),
      makeVerification({ id: 'ver-done', status: 'satisfied' }),
    ]);
    await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
    expect(register.mock.calls.map(c => c[0]).sort()).toEqual(['ver-1', 'ver-2', 'ver-late']);
    // Only the already-closed row starts its TTL clock; pending rows stay open.
    expect(closed.mock.calls.map(c => c[0])).toEqual(['ver-late']);
  });

  it.each(['expired', 'abandoned'] as const)(
    'still registers for a recently %s email verification and starts its TTL clock',
    async (status) => {
      useInboxRegistry();
      const { bus } = makeBus('Your Air Canada code is 739204');
      const { runtime, register, closed } = makeRuntime([makeVerification({ id: 'ver-r', status })]);
      await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
      expect(register).toHaveBeenCalledWith('ver-r', 'aircanada.com', '739204', 'sess-1');
      expect(closed).toHaveBeenCalledWith('ver-r');
    },
  );

  it('does not start the TTL clock for a pending verification', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const { runtime, closed } = makeRuntime([makeVerification()]);
    await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
    expect(closed).not.toHaveBeenCalled();
  });

  it('does not register a 4-digit code from a ceo-inbox result', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 4821');
    const { runtime, register } = makeRuntime([makeVerification()]);
    const result = await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
    expect(result.success).toBe(true);
    expect(register).not.toHaveBeenCalled();
  });

  it('registers nothing when delegating to another agent', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const { runtime, register, listActive } = makeRuntime([makeVerification()]);
    const result = await new DelegateHandler().execute(makeCtx(bus, { verification: runtime }));
    expect(result.success).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(listActive).not.toHaveBeenCalled();
  });

  it('registers nothing when no email verification is pending or recent', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const { runtime, register } = makeRuntime([makeVerification({ delivery: 'sms' })]);
    await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime }));
    expect(register).not.toHaveBeenCalled();
  });

  it('still delegates normally when no verification runtime is wired', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const result = await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput }));
    expect(result.success).toBe(true);
  });

  it('does not fail the delegation when listing verifications throws, and logs no content', async () => {
    useInboxRegistry();
    const { bus } = makeBus('Your Air Canada code is 739204');
    const { runtime, register } = makeRuntime(new Error('db down'));
    const log = pino({ level: 'silent' });
    const warnSpy = vi.spyOn(log, 'warn');
    const result = await new DelegateHandler().execute(makeCtx(bus, { input: inboxInput, verification: runtime, log }));
    expect(result.success).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('739204');
  });
});
