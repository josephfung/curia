// tests/unit/browser/browser-service.test.ts — BrowserService unit tests (mocked Playwright)
// and integration tests (real browser, gated behind RUN_BROWSER_TESTS=1).
//
// Unit tests inject a fake browser factory so no real Playwright process is needed.
// Integration tests spin up a real Chromium instance — run them with:
//   RUN_BROWSER_TESTS=1 pnpm test tests/unit/browser/browser-service.test.ts

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'patchright';
import {
  BrowserService, chromeLaunchEnv, clearStaleX11Lock, clearStaleSingletonLock, isSandboxLaunchFailure, isXServerBinary, SCREEN_SIZE, WINDOW_SIZE,
} from '../../../src/browser/browser-service.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });

// Mock the Ghostery blocker so no real blocklist is fetched in unit tests.
// fakeBlocker is exposed for the blocker-specific assertions in Task 6
// (see "does not fetch" and "attaches the blocker" tests below).
const { fakeBlocker, fromPrebuilt } = vi.hoisted(() => {
  const fb = { enableBlockingInPage: vi.fn().mockResolvedValue(undefined) };
  return { fakeBlocker: fb, fromPrebuilt: vi.fn().mockResolvedValue(fb) };
});
vi.mock('@ghostery/adblocker-playwright', () => ({
  PlaywrightBlocker: { fromPrebuiltAdsAndTracking: fromPrebuilt },
}));

// --- Mock Playwright objects ---

function makeMockPage() {
  return {
    on: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn().mockResolvedValue(null),
    evaluate: vi.fn().mockResolvedValue('page content'),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-png')),
    url: vi.fn().mockReturnValue('https://example.com'),
  };
}

function makeMockBrowser() {
  return {
    isConnected: vi.fn().mockReturnValue(true),
    on: vi.fn(),
    version: vi.fn().mockReturnValue('123.0.0.0'),
    // Set per-test for incognito cases (Task 5).
    newContext: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

// The persistent context is the warm "browser" in the new model. browser() returns
// the underlying Browser so the service can spin up incognito contexts off it.
function makeMockContext(page: ReturnType<typeof makeMockPage>, browser: ReturnType<typeof makeMockBrowser>) {
  return {
    newPage: vi.fn().mockResolvedValue(page),
    close: vi.fn().mockResolvedValue(undefined),
    browser: vi.fn().mockReturnValue(browser),
    on: vi.fn(),
  };
}

// --- Unit tests ---

describe('BrowserService (unit — mocked browser)', () => {
  let service: BrowserService;
  let mockPage: ReturnType<typeof makeMockPage>;
  let mockBrowser: ReturnType<typeof makeMockBrowser>;
  let mockContext: ReturnType<typeof makeMockContext>;

  // Isolate unit tests from the host display environment.
  // BrowserService.start() calls maybeStartXvfb() which spawns Xvfb on Linux
  // when DISPLAY is unset — even when a fake browserFactory is injected. Setting
  // DISPLAY here prevents that spawn so the unit suite works on bare Linux CI
  // images that don't have Xvfb installed. We restore the original value (or
  // delete it) in afterEach to avoid cross-test pollution.
  let savedDisplay: string | undefined;

  beforeEach(async () => {
    savedDisplay = process.env.DISPLAY;
    process.env.DISPLAY = savedDisplay ?? ':99';

    mockPage = makeMockPage();
    mockBrowser = makeMockBrowser();
    mockContext = makeMockContext(mockPage, mockBrowser);

    service = new BrowserService({
      logger,
      sessionTtlMs: 1000,
      sweepIntervalMs: 60000,
      // Inject a fake persistent context so no real Playwright process is needed.
      contextFactory: async () => mockContext as never,
    });
    await service.start();
    // Reset blocker spies between tests so Task 6 assertions are per-test, not cumulative.
    fromPrebuilt.mockClear();
    fakeBlocker.enableBlockingInPage.mockClear();
  });

  afterEach(async () => {
    await service.stop();
    if (savedDisplay === undefined) {
      delete process.env.DISPLAY;
    } else {
      process.env.DISPLAY = savedDisplay;
    }
  });

  it('creates a new session when no session_id is provided', async () => {
    const result = await service.getOrCreateSession(undefined);
    expect(result.sessionId).toBeTruthy();
    expect(typeof result.sessionId).toBe('string');
    expect(mockContext.newPage).toHaveBeenCalledOnce();
  });

  // #2244: page errors are kept on the session for diagnosing a page that never paints.
  it('records the page\'s console errors and uncaught errors on the session', async () => {
    const { session } = await service.getOrCreateSession(undefined);
    const handlers = new Map<string, (arg: unknown) => void>(
      mockPage.on.mock.calls.map((call) => [call[0] as string, call[1] as (arg: unknown) => void]),
    );
    const before = Date.now();
    handlers.get('console')!({ type: () => 'error', text: () => 'Failed to load resource: net::ERR_FAILED' });
    handlers.get('console')!({ type: () => 'warning', text: () => 'not an error' });
    handlers.get('pageerror')!(new TypeError('x is undefined'));
    expect(session.recentConsoleErrors(before)).toEqual([
      'Failed to load resource: net::ERR_FAILED',
      'Uncaught TypeError: x is undefined',
    ]);
  });

  it('reuses an existing session when a valid session_id is provided', async () => {
    const first = await service.getOrCreateSession(undefined);
    const second = await service.getOrCreateSession(first.sessionId);
    expect(second.sessionId).toBe(first.sessionId);
    // newPage called only once — second call reused existing session
    expect(mockContext.newPage).toHaveBeenCalledOnce();
  });

  it('creates a fresh session when the provided session_id has expired', async () => {
    const first = await service.getOrCreateSession(undefined);

    // Manually expire the session by backdating lastUsedAt
    const session = service.getSession(first.sessionId);
    session!.lastUsedAt = Date.now() - 5000; // well past 1000ms TTL

    const second = await service.getOrCreateSession(first.sessionId);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(mockContext.newPage).toHaveBeenCalledTimes(2);
    expect(mockPage.close).toHaveBeenCalledOnce();
  });

  it('keeps a session alive for long flows: the default idle TTL is 30 minutes', async () => {
    // A long survey (dozens of clicks, some slow) idles between agent turns; the old 10-minute
    // default evicted the session mid-flow, after which every ref went stale. Build with the
    // DEFAULT TTL (no override) and confirm a 20-minute-idle session is still reused.
    const longService = new BrowserService({
      logger,
      sweepIntervalMs: 60000,
      contextFactory: async () => mockContext as never,
    });
    await longService.start();
    try {
      const first = await longService.getOrCreateSession(undefined);
      const session = longService.getSession(first.sessionId);
      session!.lastUsedAt = Date.now() - 20 * 60_000; // idle 20 min — under the 30-min default
      const second = await longService.getOrCreateSession(first.sessionId);
      expect(second.sessionId).toBe(first.sessionId); // same session, not evicted
    } finally {
      await longService.stop();
    }
  });

  it('keep-warm exempts a session from the idle TTL so a parked task can resume it', async () => {
    const first = await service.getOrCreateSession(undefined, { keepWarm: true });
    const session = service.getSession(first.sessionId);
    // Idle well past the 1000ms TTL — a normal session would be evicted and replaced.
    session!.lastUsedAt = Date.now() - 60_000;
    const second = await service.getOrCreateSession(first.sessionId);
    expect(second.sessionId).toBe(first.sessionId); // pinned → same live session
    expect(mockContext.newPage).toHaveBeenCalledOnce(); // no fresh page minted
  });

  it('keep-warm sessions survive the sweep', async () => {
    const { sessionId } = await service.getOrCreateSession(undefined, { keepWarm: true });
    service.getSession(sessionId)!.lastUsedAt = Date.now() - 60_000; // idle past TTL
    await service.sweep();
    expect(service.getSession(sessionId)).toBeDefined(); // not swept
    expect(mockPage.close).not.toHaveBeenCalled();
  });

  it('passing keepWarm on a later call upgrades an existing session to pinned', async () => {
    const first = await service.getOrCreateSession(undefined); // not pinned
    expect(service.getSession(first.sessionId)!.keepWarm).toBe(false);
    // Reuse while still fresh, now asking to keep it warm.
    await service.getOrCreateSession(first.sessionId, { keepWarm: true });
    expect(service.getSession(first.sessionId)!.keepWarm).toBe(true);
    // It now survives going idle past the TTL.
    service.getSession(first.sessionId)!.lastUsedAt = Date.now() - 60_000;
    const again = await service.getOrCreateSession(first.sessionId);
    expect(again.sessionId).toBe(first.sessionId);
  });

  it('evicts a keep-warm session once it exceeds the absolute-age cap', async () => {
    const capped = new BrowserService({
      logger,
      sessionTtlMs: 1000,
      sweepIntervalMs: 60000,
      keepWarmMaxAgeMs: 10_000, // 10s absolute cap on a pinned session's lifetime
      contextFactory: async () => mockContext as never,
    });
    await capped.start();
    try {
      const first = await capped.getOrCreateSession(undefined, { keepWarm: true });
      const session = capped.getSession(first.sessionId)!;
      // Not idle (so only the age cap can evict it), but created long ago.
      session.lastUsedAt = Date.now();
      (session as unknown as { createdAt: number }).createdAt = Date.now() - 60_000; // 60s > 10s cap
      const second = await capped.getOrCreateSession(first.sessionId);
      expect(second.sessionId).not.toBe(first.sessionId); // aged out despite keep-warm
    } finally {
      await capped.stop();
    }
  });

  it('keeps concurrent keep-warm sessions independent (per-task isolation, no collision)', async () => {
    const a = await service.getOrCreateSession(undefined, { keepWarm: true });
    const b = await service.getOrCreateSession(undefined, { keepWarm: true });
    expect(a.sessionId).not.toBe(b.sessionId); // two distinct sessions, not one shared tab
    // Both idle past the TTL; both survive because each is pinned on its own.
    service.getSession(a.sessionId)!.lastUsedAt = Date.now() - 60_000;
    service.getSession(b.sessionId)!.lastUsedAt = Date.now() - 60_000;
    await service.sweep();
    expect(service.getSession(a.sessionId)).toBeDefined();
    expect(service.getSession(b.sessionId)).toBeDefined();
  });

  // #2270: at the cap, a new session takes the slot of the least recently used idle one.
  describe('session cap', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 }); });
    afterEach(() => { vi.useRealTimers(); });

    async function capped(maxSessions: number) {
      const svc = new BrowserService({
        logger, sweepIntervalMs: 60_000, maxSessions,
        contextFactory: async () => makeMockContext(makeMockPage(), mockBrowser) as never,
      });
      await svc.start();
      return svc;
    }

    /** Open a session, one second after the last, and leave it idle. */
    async function openIdle(svc: BrowserService, opts: { keepWarm?: boolean } = {}) {
      vi.advanceTimersByTime(1_000);
      const opened = await svc.getOrCreateSession(undefined, opts);
      opened.release();
      return opened;
    }

    it('evicts the least recently used idle session, not the oldest', async () => {
      const svc = await capped(2);
      const a = await openIdle(svc);
      const b = await openIdle(svc);
      vi.advanceTimersByTime(1_000);
      (await svc.getOrCreateSession(a.sessionId)).release();

      const c = await openIdle(svc);
      expect(svc.getSession(b.sessionId)).toBeUndefined();
      expect(b.session.page.close).toHaveBeenCalled();
      expect(svc.getSession(a.sessionId)).toBeDefined();
      expect(svc.getSession(c.sessionId)).toBeDefined();
      await svc.stop();
    });

    it('evicts a keep-warm session only when no other session is idle', async () => {
      const svc = await capped(2);
      const warm = await openIdle(svc, { keepWarm: true });
      const plain = await openIdle(svc);

      const next = await svc.getOrCreateSession(undefined); // stays in use
      expect(svc.getSession(plain.sessionId)).toBeUndefined();
      expect(svc.getSession(warm.sessionId)).toBeDefined();

      await openIdle(svc);
      expect(svc.getSession(warm.sessionId)).toBeUndefined();
      expect(svc.getSession(next.sessionId)).toBeDefined();
      await svc.stop();
    });

    it('refuses a new session when every one has a call in progress, until one ends', async () => {
      const svc = await capped(1);
      const first = await svc.getOrCreateSession(undefined);
      // Two overlapping calls on one session: the first to end does not free it.
      const again = await svc.getOrCreateSession(first.sessionId);
      first.release();
      first.release();
      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/browser\.maxSessions/);
      expect(svc.getSession(first.sessionId)).toBeDefined();

      again.release();
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('counts sessions still being opened', async () => {
      const svc = await capped(1);
      const results = await Promise.allSettled([svc.getOrCreateSession(undefined), svc.getOrCreateSession(undefined)]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      await svc.stop();
    });

    it('keeps an evicted session in the cap until its close finishes', async () => {
      const svc = await capped(1);
      const a = await openIdle(svc);
      let finishClose!: () => void;
      (a.session.page.close as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>((r) => { finishClose = r; }));

      const next = svc.getOrCreateSession(undefined);
      const opened = vi.fn();
      void next.then(opened);
      await new Promise((r) => setTimeout(r, 20));
      expect(opened).not.toHaveBeenCalled(); // waits for the victim's teardown

      finishClose();
      await expect(next).resolves.toBeDefined();
      await svc.stop();
    });

    it('refuses the new session and keeps the victim when its close fails', async () => {
      const svc = await capped(1);
      const a = await openIdle(svc);
      (a.session.page.close as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('close failed'));

      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/could not be closed/);
      expect((svc as unknown as { sessions: Map<string, unknown> }).sessions.has(a.sessionId)).toBe(true); // still counted, retried by the next call
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('does not hand back a session whose eviction close timed out, even when the close lands late', async () => {
      const svc = await capped(2);
      const a = await openIdle(svc);
      const b = await openIdle(svc);
      let finishClose!: () => void;
      (a.session.page.close as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>((r) => { finishClose = r; }));
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_100_000 });

      const refused = expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/could not be closed/);
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      expect(svc.getSession(a.sessionId)).toBeUndefined(); // half closed: not live for sign-in checks either

      // A caller asking for the half-closed session gets a fresh one instead, and its call survives the late close.
      const fresh = await svc.getOrCreateSession(a.sessionId);
      expect(fresh.sessionId).not.toBe(a.sessionId);
      finishClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.getSession(a.sessionId)).toBeUndefined();
      expect(svc.getSession(fresh.sessionId)).toBeDefined();
      expect(svc.getSession(b.sessionId)).toBeUndefined(); // evicted instead: the stalled close is still pending
      fresh.release();
      await svc.stop();
    });

    it('keeps an incognito victim counted while its first close is pending, even if a second close() would return at once', async () => {
      const svc = await capped(1);
      let finishClose!: () => void;
      let closeCalls = 0;
      const ownedContext = {
        newPage: vi.fn().mockResolvedValue(makeMockPage()),
        // Like Patchright: a close while one is in flight returns at once.
        close: vi.fn().mockImplementation(() => (closeCalls++ === 0 ? new Promise<void>((r) => { finishClose = r; }) : Promise.resolve())),
      };
      mockBrowser.newContext.mockResolvedValueOnce(ownedContext);
      const a = await svc.getOrCreateSession(undefined, { incognito: true });
      a.release();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_100_000 });

      const first = expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/could not be closed/);
      await vi.advanceTimersByTimeAsync(5_000);
      await first;
      const second = expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/could not be closed/);
      await vi.advanceTimersByTimeAsync(5_000);
      await second; // still waiting on the original close, not freed by the second call
      expect(ownedContext.close).toHaveBeenCalledTimes(1);

      finishClose();
      await vi.advanceTimersByTimeAsync(0);
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('returns an abandoned call at once but keeps its slot counted until the cleanup close lands', async () => {
      const svc = await capped(1);
      let finishClose!: () => void;
      const stuckContext = { newPage: vi.fn(() => new Promise(() => {})), close: vi.fn(() => new Promise<void>((r) => { finishClose = r; })) };
      mockBrowser.newContext.mockResolvedValueOnce(stuckContext);
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { incognito: true, signal: controller.signal });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('tool timeout');
      expect(stuckContext.close).toHaveBeenCalled();
      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/browser sessions have a call in progress/); // context still closing

      finishClose();
      await new Promise((r) => setTimeout(r, 10));
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('returns at once when the abort arrives while a cleanup close is pending, keeping the slot counted', async () => {
      const svc = await capped(1);
      let finishClose!: () => void;
      const failingContext = {
        newPage: vi.fn(() => Promise.reject(new Error('target closed'))),
        close: vi.fn(() => new Promise<void>((r) => { finishClose = r; })),
      };
      mockBrowser.newContext.mockResolvedValueOnce(failingContext);
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { incognito: true, signal: controller.signal });
      const settled = vi.fn();
      void pending.catch(settled);
      await new Promise((r) => setTimeout(r, 10));
      expect(failingContext.close).toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled(); // still waiting on the close
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('target closed');
      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/browser sessions have a call in progress/); // context still closing

      finishClose();
      await new Promise((r) => setTimeout(r, 10));
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('keeps the slot counted while a context that arrived late is still closing', async () => {
      const svc = await capped(1);
      let finishClose!: () => void;
      const lateContext = { newPage: vi.fn(), close: vi.fn(() => new Promise<void>((r) => { finishClose = r; })) };
      let deliver!: (c: typeof lateContext) => void;
      mockBrowser.newContext.mockReturnValueOnce(new Promise((r) => { deliver = r; }));
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { incognito: true, signal: controller.signal });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('tool timeout');
      deliver(lateContext);
      await new Promise((r) => setTimeout(r, 10));
      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/browser sessions have a call in progress/);

      finishClose();
      await new Promise((r) => setTimeout(r, 10));
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it.each(['closeSession', 'stop'] as const)('does not hang %s() on a session whose eviction close stalled', async (op) => {
      const svc = await capped(1);
      const a = await openIdle(svc);
      (a.session.page.close as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>(() => {}));
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_100_000 });

      const refused = expect(svc.getOrCreateSession(undefined)).rejects.toThrow(/could not be closed/);
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;

      const done = op === 'stop' ? svc.stop() : svc.closeSession(a.sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      if (op === 'closeSession') await svc.stop();
    });

    it('frees the slot and closes a page that arrives late when opening it never answers', async () => {
      const svc = await capped(1);
      const latePage = makeMockPage();
      let deliver!: (p: typeof latePage) => void;
      const context = (svc as unknown as { context: { newPage: ReturnType<typeof vi.fn> } }).context;
      context.newPage.mockReturnValueOnce(new Promise((r) => { deliver = r; }));
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('tool timeout');
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();

      deliver(latePage);
      await new Promise((r) => setTimeout(r, 10));
      expect(latePage.close).toHaveBeenCalled();
      await svc.stop();
    });

    it('frees the slot and closes a context that arrives late when an incognito open never answers', async () => {
      const svc = await capped(1);
      const lateContext = { newPage: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
      let deliver!: (c: typeof lateContext) => void;
      mockBrowser.newContext.mockReturnValueOnce(new Promise((r) => { deliver = r; }));
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { incognito: true, signal: controller.signal });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('tool timeout');
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();

      deliver(lateContext);
      await new Promise((r) => setTimeout(r, 10));
      expect(lateContext.close).toHaveBeenCalled();
      await svc.stop();
    });

    it('frees the slot and the page when the call is abandoned while the ad blocker loads', async () => {
      const svc = await capped(1);
      const page = makeMockPage();
      const context = (svc as unknown as { context: { newPage: ReturnType<typeof vi.fn> } }).context;
      context.newPage.mockResolvedValueOnce(page);
      (svc as unknown as { getBlocker: () => Promise<null> }).getBlocker = () => new Promise(() => {}); // never settles
      const controller = new AbortController();

      const pending = svc.getOrCreateSession(undefined, { blockAds: true, signal: controller.signal });
      await new Promise((r) => setTimeout(r, 10));
      controller.abort(new Error('tool timeout'));
      await expect(pending).rejects.toThrow('tool timeout');
      expect(page.close).toHaveBeenCalled();
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });

    it('frees the slot when opening a page fails', async () => {
      const svc = await capped(1);
      const context = (svc as unknown as { context: { newPage: ReturnType<typeof vi.fn> } }).context;
      context.newPage.mockRejectedValueOnce(new Error('page failed'));
      await expect(svc.getOrCreateSession(undefined)).rejects.toThrow('page failed');
      await expect(svc.getOrCreateSession(undefined)).resolves.toBeDefined();
      await svc.stop();
    });
  });

  it('closeSession() closes the context and removes the session', async () => {
    const { sessionId } = await service.getOrCreateSession(undefined);
    await service.closeSession(sessionId);
    expect(mockPage.close).toHaveBeenCalledOnce();
    expect(service.getSession(sessionId)).toBeUndefined();
  });

  it('sweep removes expired sessions', async () => {
    const { sessionId } = await service.getOrCreateSession(undefined);

    // Backdating makes this session eligible for sweep
    const session = service.getSession(sessionId);
    session!.lastUsedAt = Date.now() - 5000;

    await service.sweep();
    expect(service.getSession(sessionId)).toBeUndefined();
    expect(mockPage.close).toHaveBeenCalledOnce();
  });

  it('stop() closes all sessions and the browser', async () => {
    await service.getOrCreateSession(undefined);
    await service.getOrCreateSession(undefined); // two sessions
    await service.stop();
    expect(mockPage.close).toHaveBeenCalledTimes(2);
    expect(mockContext.close).toHaveBeenCalledOnce();
  });

  // Task 5: incognito session isolation
  it('incognito session uses a fresh isolated context, not the persistent profile', async () => {
    const incognitoPage = makeMockPage();
    const incognitoContext = {
      newPage: vi.fn().mockResolvedValue(incognitoPage),
      close: vi.fn().mockResolvedValue(undefined),
      browser: vi.fn().mockReturnValue(mockBrowser),
      on: vi.fn(),
    };
    mockBrowser.newContext.mockResolvedValue(incognitoContext as never);

    const { sessionId } = await service.getOrCreateSession(undefined, { incognito: true });

    // Came from a fresh context off the browser, NOT the persistent profile.
    expect(mockBrowser.newContext).toHaveBeenCalledOnce();
    expect(mockContext.newPage).not.toHaveBeenCalled();

    // Closing the session tears down the OWNED context (isolation), not just a page.
    await service.closeSession(sessionId);
    expect(incognitoContext.close).toHaveBeenCalledOnce();
  });

  // Task 6: opt-in lazy ad blocker
  it('does not fetch or attach the blocker by default (off for login/form flows)', async () => {
    await service.getOrCreateSession(undefined);
    expect(fromPrebuilt).not.toHaveBeenCalled();
    expect(fakeBlocker.enableBlockingInPage).not.toHaveBeenCalled();
  });

  it('attaches the blocker only when block_ads is true, fetching the list lazily once', async () => {
    await service.getOrCreateSession(undefined, { blockAds: true });
    await service.getOrCreateSession(undefined, { blockAds: true });
    // Blocklist fetched once and cached across opt-ins.
    expect(fromPrebuilt).toHaveBeenCalledOnce();
    // Attached per opt-in session.
    expect(fakeBlocker.enableBlockingInPage).toHaveBeenCalledTimes(2);
  });

  it('reports channel fallback inactive by default', () => {
    expect(service.isChannelFallbackActive()).toBe(false);
  });

  // Proxy propagation: the incognito path calls browser.newContext(buildContextOptions()),
  // which is the same fingerprint-options builder the persistent launch uses. Asserting the
  // options here proves the configured proxy reaches BOTH context types (real
  // launchPersistentContext takes the same object). No proxy configured on the outer
  // `service`, so these tests spin up dedicated instances.
  it('propagates a configured proxy (with credentials) into context options', async () => {
    const page = makeMockPage();
    const browser = makeMockBrowser();
    const ctx = makeMockContext(page, browser);
    const incognitoCtx = { newPage: vi.fn().mockResolvedValue(makeMockPage()), close: vi.fn().mockResolvedValue(undefined), browser: vi.fn().mockReturnValue(browser), on: vi.fn() };
    browser.newContext.mockResolvedValue(incognitoCtx as never);

    const svc = new BrowserService({
      logger,
      sessionTtlMs: 1000,
      sweepIntervalMs: 60000,
      proxy: 'http://wguser:wgpass@browser-proxy:8888',
      contextFactory: async () => ctx as never,
    });
    await svc.start();
    await svc.getOrCreateSession(undefined, { incognito: true });

    expect(browser.newContext).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: { server: 'http://browser-proxy:8888', username: 'wguser', password: 'wgpass' },
      }),
    );
    await svc.stop();
  });

  it('sets no proxy in context options when none is configured', async () => {
    // The outer `service` has no proxy. Exercise the same incognito seam and assert absence.
    const incognitoPage = makeMockPage();
    const incognitoContext = { newPage: vi.fn().mockResolvedValue(incognitoPage), close: vi.fn().mockResolvedValue(undefined), browser: vi.fn().mockReturnValue(mockBrowser), on: vi.fn() };
    mockBrowser.newContext.mockResolvedValue(incognitoContext as never);

    await service.getOrCreateSession(undefined, { incognito: true });

    const opts = mockBrowser.newContext.mock.calls[0]![0] as { proxy?: unknown };
    expect(opts.proxy).toBeUndefined();
  });

  // #2221: a Playwright viewport forces `screen` to the viewport size (window bigger than
  // its screen), and Playwright's `locale` collapses navigator.languages to one entry.
  // Neither may reach any context; the launch flags carry geometry and languages instead.
  it('sets no viewport or locale emulation in context options', async () => {
    const incognitoContext = { newPage: vi.fn().mockResolvedValue(makeMockPage()), close: vi.fn().mockResolvedValue(undefined), browser: vi.fn().mockReturnValue(mockBrowser), on: vi.fn() };
    mockBrowser.newContext.mockResolvedValue(incognitoContext as never);

    await service.getOrCreateSession(undefined, { incognito: true });

    const opts = mockBrowser.newContext.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts.viewport).toBeNull();
    expect(opts).not.toHaveProperty('locale');
  });

  describe('launch flags (#2221)', () => {
    let profileDir: string;
    beforeEach(() => {
      profileDir = mkdtempSync(join(tmpdir(), 'curia-profile-'));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      rmSync(profileDir, { recursive: true, force: true });
    });

    async function launchArgs(opts: { locale?: string; languages?: string[] }): Promise<{ args: string[]; viewport: unknown; locale: unknown }> {
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockResolvedValue(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir, ...opts });
      await svc.start();
      await svc.stop();
      const options = launch.mock.calls[0]![1] as { args: string[]; viewport: unknown; locale?: unknown };
      return { args: options.args, viewport: options.viewport, locale: options.locale };
    }

    it('sizes the window inside the Xvfb screen', async () => {
      expect(WINDOW_SIZE.width).toBeLessThan(SCREEN_SIZE.width);
      expect(WINDOW_SIZE.height).toBeLessThan(SCREEN_SIZE.height);
      const { args, viewport } = await launchArgs({});
      expect(args).toContain(`--window-size=${WINDOW_SIZE.width},${WINDOW_SIZE.height}`);
      expect(viewport).toBeNull();
    });

    it('passes the locale and ordered language list as native flags', async () => {
      const { args, locale } = await launchArgs({ locale: 'en-CA', languages: ['en-CA', 'en-US', 'en'] });
      expect(args).toContain('--lang=en-CA');
      expect(args).toContain('--accept-lang=en-CA,en-US,en');
      expect(locale).toBeUndefined();
    });

    it('puts the locale first and drops duplicates', async () => {
      const { args } = await launchArgs({ locale: 'en-CA', languages: ['en-US', 'en-CA', 'en'] });
      expect(args).toContain('--accept-lang=en-CA,en-US,en');
    });

    it('defaults to en-US alone', async () => {
      const { args } = await launchArgs({});
      expect(args).toContain('--lang=en-US');
      expect(args).toContain('--accept-lang=en-US');
    });
  });

  // #2521: in-process Chrome gets an allowlisted environment, never Curia's secrets.
  describe('Chrome launch environment (#2521)', () => {
    let profileDir: string;
    beforeEach(() => {
      profileDir = mkdtempSync(join(tmpdir(), 'curia-profile-'));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(profileDir, { recursive: true, force: true });
    });

    it('launches Chrome without Curia\'s secrets', async () => {
      vi.stubEnv('SECRET_ENCRYPTION_KEY', 'vault-key');
      vi.stubEnv('DATABASE_URL', 'postgres://curia:pw@postgres:5432/curia');
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
      vi.stubEnv('HOME', '/home/curia');
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockResolvedValue(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir, locale: 'en-CA' });
      await svc.start();
      await svc.stop();
      const env = (launch.mock.calls[0]![1] as { env: Record<string, string> }).env;
      expect(env).not.toHaveProperty('SECRET_ENCRYPTION_KEY');
      expect(env).not.toHaveProperty('DATABASE_URL');
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(env.HOME).toBe('/home/curia');
      expect(env.LANG).toBe('en_CA.UTF-8');
    });

    it('keeps only allowlisted variables, and sets LANG over an inherited one', () => {
      const env = chromeLaunchEnv({
        HOME: '/home/curia',
        PATH: '/usr/bin',
        DISPLAY: ':99',
        TZ: 'America/Toronto',
        LANG: 'C.UTF-8',
        LC_ALL: 'C',
        SECRET_ENCRYPTION_KEY: 'vault-key',
        NYLAS_API_KEY: 'nyk',
      }, 'en-CA');
      expect(env).toEqual({
        HOME: '/home/curia',
        PATH: '/usr/bin',
        DISPLAY: ':99',
        TZ: 'America/Toronto',
        LANG: 'en_CA.UTF-8',
      });
    });

    it('omits allowlisted variables the parent does not set', () => {
      expect(chromeLaunchEnv({}, 'en-US')).toEqual({ LANG: 'en_US.UTF-8' });
    });

    it('passes the display/session variables an existing desktop display needs, but not proxy settings', () => {
      const env = chromeLaunchEnv({
        DISPLAY: ':0',
        XAUTHORITY: '/run/user/1000/gdm/Xauthority',
        WAYLAND_DISPLAY: 'wayland-0',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        HTTPS_PROXY: 'http://user:pw@proxy:3128',
        NO_PROXY: 'localhost',
      }, 'en-US');
      expect(env).toEqual({
        DISPLAY: ':0',
        XAUTHORITY: '/run/user/1000/gdm/Xauthority',
        WAYLAND_DISPLAY: 'wayland-0',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LANG: 'en_US.UTF-8',
      });
    });
  });

  // #2521: Playwright adds --no-sandbox unless chromiumSandbox is true, so that option is
  // what must be asserted, and --no-sandbox must never be passed by hand.
  describe('Chrome sandbox (#2521)', () => {
    let profileDir: string;
    beforeEach(() => {
      profileDir = mkdtempSync(join(tmpdir(), 'curia-profile-'));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      rmSync(profileDir, { recursive: true, force: true });
    });

    // The stderr Playwright copies into the error when Docker's default seccomp profile
    // blocks the namespace sandbox (captured from a real launch).
    const sandboxFailure = new Error(
      'browserType.launchPersistentContext: Target page, context or browser has been closed\n' +
      '[pid=19][err] Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted\n' +
      '[pid=19][err] [19:19:1107/222520.002992:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:228] Zygote process exited prematurely with exit code 1',
    );

    function launchOptions(launch: { mock: { calls: unknown[][] } }, call = 0): { args: string[]; chromiumSandbox?: unknown; channel?: unknown } {
      return launch.mock.calls[call]![1] as { args: string[]; chromiumSandbox?: unknown; channel?: unknown };
    }

    it('always runs Chrome sandboxed', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockResolvedValue(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir });
      await svc.start();
      await svc.stop();
      expect(launchOptions(launch).chromiumSandbox).toBe(true);
      expect(launchOptions(launch).args).not.toContain('--no-sandbox');
    });

    it('sandboxes the configured channel and passes no --no-sandbox', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockResolvedValue(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      await svc.start();
      expect(launchOptions(launch).channel).toBe('chrome');
      expect(launchOptions(launch).chromiumSandbox).toBe(true);
      expect(launchOptions(launch).args).not.toContain('--no-sandbox');
      await svc.stop();
    });

    it('tries sandboxed bundled Chromium when the channel cannot sandbox, never unsandboxed', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockRejectedValueOnce(sandboxFailure)
        .mockResolvedValueOnce(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      await svc.start();
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launchOptions(launch, 1).channel).toBeUndefined();
      expect(launchOptions(launch, 1).chromiumSandbox).toBe(true);
      expect(launchOptions(launch, 1).args).not.toContain('--no-sandbox');
      await svc.stop();
    });

    it('fails with a sandbox error when the channel and bundled Chromium both cannot sandbox', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext').mockRejectedValue(sandboxFailure);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      const err = await svc.start().catch((e: unknown) => e);
      expect((err as Error).message).toContain('Chrome sandbox could not start');
      // The channel is already set, so the advice is its AppArmor profile, not "use channel: chrome".
      expect((err as Error).message).toContain('AppArmor profile');
      expect((err as Error).message).not.toContain('use channel: chrome');
      // Two sandboxed attempts, none without the sandbox.
      expect(launch).toHaveBeenCalledTimes(2);
      for (const call of [0, 1]) expect(launchOptions(launch, call).chromiumSandbox).toBe(true);
      await svc.stop();
    });

    it('advises channel: chrome only when no channel was configured', async () => {
      vi.spyOn(chromium, 'launchPersistentContext').mockRejectedValue(sandboxFailure);
      const svc = new BrowserService({ logger, profileDir });
      await expect(svc.start()).rejects.toThrow('use channel: chrome');
      await svc.stop();
    });

    it('fails with a sandbox error when bundled Chromium is the only browser', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext').mockRejectedValue(sandboxFailure);
      const svc = new BrowserService({ logger, profileDir });
      await expect(svc.start()).rejects.toThrow('docker/seccomp-chrome.json');
      expect(launch).toHaveBeenCalledOnce();
      await svc.stop();
    });

    it('still falls back to bundled Chromium when the channel fails for another reason', async () => {
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockRejectedValueOnce(new Error('Chromium distribution \'chrome\' is not found'))
        .mockResolvedValueOnce(makeMockContext(makeMockPage(), makeMockBrowser()) as never);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      await svc.start();
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launchOptions(launch, 1).channel).toBeUndefined();
      expect(launchOptions(launch, 1).chromiumSandbox).toBe(true);
      expect(svc.isChannelFallbackActive()).toBe(true);
      await svc.stop();
    });

    it('reports a sandbox failure in the bundled-Chromium fallback as one', async () => {
      vi.spyOn(chromium, 'launchPersistentContext')
        .mockRejectedValueOnce(new Error('Chromium distribution \'chrome\' is not found'))
        .mockRejectedValueOnce(sandboxFailure);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      const err = await svc.start().catch((e: unknown) => e);
      expect((err as Error).message).toContain('Chrome sandbox could not start');
      // The channel failed for another reason, so neither "use channel: chrome" nor its AppArmor profile applies.
      expect((err as Error).message).toContain('is it installed?');
      expect((err as Error).message).not.toContain('use channel: chrome');
      await svc.stop();
    });

    // Whatever stops the fallback, the channel's sandbox failure is what the operator can fix.
    it.each([
      ['is not installed', "Executable doesn't exist at /ms-playwright/chromium-1187/chrome-linux/chrome"],
      ['cannot use the profile', 'Failed to create a ProcessSingleton for your profile directory'],
    ])('keeps the sandbox diagnosis when the channel cannot sandbox and bundled Chromium %s', async (_name, fallbackMessage) => {
      const fallbackFailure = new Error(fallbackMessage);
      const launch = vi.spyOn(chromium, 'launchPersistentContext')
        .mockRejectedValueOnce(sandboxFailure)
        .mockRejectedValueOnce(fallbackFailure);
      const errorLog = vi.spyOn(logger, 'error');
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      const err = await svc.start().catch((e: unknown) => e) as Error;
      expect(launch).toHaveBeenCalledTimes(2);
      expect(err.message).toContain('docker/seccomp-chrome.json');
      expect(err.message).toContain('channel: chrome could not sandbox, and bundled Chromium did not start');
      expect(err.message).toContain('AppArmor profile');
      expect(err.message).not.toContain('use channel: chrome');
      expect(err.cause).toBe(sandboxFailure);
      // The fallback's own failure is not in the message, so it has to reach the log.
      expect(errorLog).toHaveBeenCalledWith({ err: fallbackFailure }, expect.any(String));
      await svc.stop();
    });

    it('rethrows the fallback failure when neither launch hit the sandbox', async () => {
      const fallbackFailure = new Error("Executable doesn't exist at /ms-playwright/chromium-1187/chrome-linux/chrome");
      vi.spyOn(chromium, 'launchPersistentContext')
        .mockRejectedValueOnce(new Error('Chromium distribution \'chrome\' is not found'))
        .mockRejectedValueOnce(fallbackFailure);
      const svc = new BrowserService({ logger, profileDir, channel: 'chrome' });
      await expect(svc.start()).rejects.toBe(fallbackFailure);
      await svc.stop();
    });

    // The error must point only at the fix. An off switch named here would be the first
    // thing anyone tried. (#2521)
    it('names the profile and offers no way to run unsandboxed', async () => {
      vi.spyOn(chromium, 'launchPersistentContext').mockRejectedValue(sandboxFailure);
      const svc = new BrowserService({ logger, profileDir });
      const err = await svc.start().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('docker/seccomp-chrome.json');
      expect((err as Error).message).not.toMatch(/no-sandbox|sandbox: false|unsandboxed/);
      expect((err as Error).cause).toBe(sandboxFailure);
      await svc.stop();
    });
  });

  it('does not restart the browser when a disconnect fires after stop()', async () => {
    // Dedicated instance with a counting factory so we can assert no relaunch happens.
    const page = makeMockPage();
    const browser = makeMockBrowser();
    const ctx = makeMockContext(page, browser);
    const factory = vi.fn().mockResolvedValue(ctx);
    const svc = new BrowserService({
      logger,
      sessionTtlMs: 1000,
      sweepIntervalMs: 60000,
      contextFactory: factory as never,
    });
    await svc.start();
    expect(factory).toHaveBeenCalledOnce();

    // Grab the 'disconnected' handler the service registered on the browser.
    const onCall = browser.on.mock.calls.find(c => c[0] === 'disconnected');
    expect(onCall).toBeDefined();
    const disconnectHandler = onCall![1] as () => void;

    await svc.stop();        // running -> false
    disconnectHandler();     // simulate a late/teardown 'disconnected' after shutdown

    // No crash-recovery relaunch: the factory is still called exactly once.
    expect(factory).toHaveBeenCalledOnce();
  });
});

// --- clearStaleX11Lock (stale Xvfb lock cleanup) ---

describe('clearStaleX11Lock', () => {
  let dir: string;       // fake tmp dir standing in for /tmp
  let lockPath: string;  // fake /tmp/.X99-lock
  let socketPath: string; // fake /tmp/.X11-unix/X99

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xvfb-lock-test-'));
    mkdirSync(join(dir, '.X11-unix'), { recursive: true });
    lockPath = join(dir, '.X99-lock');
    socketPath = join(dir, '.X11-unix', 'X99');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('removes a stale lock + socket when no live process owns the display', () => {
    // X servers write the owning PID left-padded to 10 chars with a trailing newline.
    writeFileSync(lockPath, '      4242\n');
    writeFileSync(socketPath, '');

    const removed = clearStaleX11Lock({
      displayNum: 99,
      tmpDir: dir,
      // Owning PID is dead — this is the crash-leftover case from the issue.
      isProcessAlive: () => false,
      logger,
    });

    expect(removed).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(socketPath)).toBe(false);
  });

  it('leaves the lock + socket intact when a live X server owns the display', () => {
    writeFileSync(lockPath, '      4242\n');
    writeFileSync(socketPath, '');

    const removed = clearStaleX11Lock({
      displayNum: 99,
      tmpDir: dir,
      // A genuinely live owner must never be clobbered.
      isProcessAlive: () => true,
      logger,
    });

    expect(removed).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(socketPath)).toBe(true);
  });

  it('treats an unparseable lock as stale and removes it (liveness check is skipped)', () => {
    writeFileSync(lockPath, 'not-a-pid\n');
    const aliveCheck = vi.fn().mockReturnValue(true);

    const removed = clearStaleX11Lock({ displayNum: 99, tmpDir: dir, isProcessAlive: aliveCheck, logger });

    expect(removed).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    // No PID to check, so the liveness probe should never run.
    expect(aliveCheck).not.toHaveBeenCalled();
  });

  it('is a no-op when no lock or socket is present', () => {
    const removed = clearStaleX11Lock({
      displayNum: 99,
      tmpDir: dir,
      isProcessAlive: () => false,
      logger,
    });
    expect(removed).toBe(false);
  });

  it('leaves a lockless socket untouched — no PID means ownership cannot be proven', () => {
    // Socket present but no lock file. Without a recorded PID we can't prove the
    // display is free, so we must not remove it (could clobber a live server). A
    // genuinely stale lockless socket is harmless — the X server recreates it.
    writeFileSync(socketPath, '');
    const aliveCheck = vi.fn().mockReturnValue(false);

    const removed = clearStaleX11Lock({ displayNum: 99, tmpDir: dir, isProcessAlive: aliveCheck, logger });

    expect(removed).toBe(false);
    expect(existsSync(socketPath)).toBe(true);
    expect(aliveCheck).not.toHaveBeenCalled();
  });
});

// --- clearStaleSingletonLock (stale Chrome profile lock cleanup) ---

describe('clearStaleSingletonLock', () => {
  let profileDir: string;
  let lockPath: string;   // <profile>/SingletonLock  (symlink -> "<host>-<pid>")
  let cookiePath: string; // <profile>/SingletonCookie
  let socketPath: string; // <profile>/SingletonSocket

  // existsSync follows symlinks, so a dangling Singleton* symlink reads as "missing".
  // Probe the link itself with lstat (throwIfNoEntry:false → undefined instead of a thrown
  // ENOENT, so no catch is needed) for accurate presence/removal assertions.
  const lexists = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;

  // Chrome writes SingletonLock as a symlink whose target is "<hostname>-<pid>".
  const seedLock = (target: string) => {
    symlinkSync(target, lockPath);
    symlinkSync('cookie-value', cookiePath);
    symlinkSync('/tmp/some/SingletonSocket', socketPath);
  };

  beforeEach(() => {
    profileDir = mkdtempSync(join(tmpdir(), 'chrome-profile-test-'));
    lockPath = join(profileDir, 'SingletonLock');
    cookiePath = join(profileDir, 'SingletonCookie');
    socketPath = join(profileDir, 'SingletonSocket');
  });

  afterEach(() => {
    rmSync(profileDir, { recursive: true, force: true });
  });

  it('removes a lock owned by a different host — the cross-container restart case', () => {
    // The prod failure: the lock names a now-dead previous container (9847dc7d797d),
    // while this container is 8e964171a188. Chrome refuses ("in use on another computer").
    seedLock('9847dc7d797d-44');
    const aliveCheck = vi.fn().mockReturnValue(true); // even if it claims alive, it's another host

    const removed = clearStaleSingletonLock({
      profileDir,
      hostname: '8e964171a188',
      isProcessAlive: aliveCheck,
      logger,
    });

    expect(removed).toBe(true);
    expect(lexists(lockPath)).toBe(false);
    expect(lexists(cookiePath)).toBe(false);
    expect(lexists(socketPath)).toBe(false);
    // A PID from another host is meaningless locally, so liveness is never probed.
    expect(aliveCheck).not.toHaveBeenCalled();
  });

  it('removes a same-host lock when the owning PID is dead', () => {
    seedLock('8e964171a188-44');

    const removed = clearStaleSingletonLock({
      profileDir,
      hostname: '8e964171a188',
      isProcessAlive: () => false,
      logger,
    });

    expect(removed).toBe(true);
    expect(lexists(lockPath)).toBe(false);
    expect(lexists(cookiePath)).toBe(false);
    expect(lexists(socketPath)).toBe(false);
  });

  it('leaves a same-host lock intact when the owning PID is alive', () => {
    seedLock('8e964171a188-44');

    const removed = clearStaleSingletonLock({
      profileDir,
      hostname: '8e964171a188',
      isProcessAlive: () => true,
      logger,
    });

    expect(removed).toBe(false);
    expect(lexists(lockPath)).toBe(true);
    expect(lexists(cookiePath)).toBe(true);
    expect(lexists(socketPath)).toBe(true);
  });

  it('treats an unparseable lock target as stale and removes it (no liveness probe)', () => {
    seedLock('no-pid-here-'); // trailing dash → empty pid component
    const aliveCheck = vi.fn().mockReturnValue(true);

    const removed = clearStaleSingletonLock({ profileDir, hostname: 'whatever', isProcessAlive: aliveCheck, logger });

    expect(removed).toBe(true);
    expect(lexists(lockPath)).toBe(false);
    expect(aliveCheck).not.toHaveBeenCalled();
  });

  it('treats a numeric-prefix-garbage pid as unparseable and removes the lock', () => {
    // parseInt('44garbage') === 44 would wrongly read this as a valid owner; a strict
    // digits-only parse must reject it so a same-host live PID 44 can't preserve a corrupt lock.
    seedLock('8e964171a188-44garbage');
    const aliveCheck = vi.fn().mockReturnValue(true);

    const removed = clearStaleSingletonLock({ profileDir, hostname: '8e964171a188', isProcessAlive: aliveCheck, logger });

    expect(removed).toBe(true);
    expect(lexists(lockPath)).toBe(false);
    expect(aliveCheck).not.toHaveBeenCalled();
  });

  it('is a no-op when no SingletonLock is present', () => {
    const removed = clearStaleSingletonLock({ profileDir, hostname: 'host', isProcessAlive: () => false, logger });
    expect(removed).toBe(false);
  });
});

// --- isXServerBinary (X server detection for the liveness guard) ---

describe('isXServerBinary', () => {
  it('recognizes all common X server flavours, not just Xvfb/Xorg', () => {
    for (const binary of ['X', 'Xvfb', 'Xorg', 'Xwayland', 'Xephyr', 'Xvnc', 'Xnest']) {
      expect(isXServerBinary(binary)).toBe(true);
    }
  });

  it('recognizes an unlisted server following the X<name> convention', () => {
    expect(isXServerBinary('Xfoo')).toBe(true);
  });

  it('rejects non-X-server binaries that merely start with x or mention X', () => {
    // These would be false positives under the old substring match.
    for (const binary of ['node', 'bash', 'xterm', 'Xfce4-session', 'chrome']) {
      expect(isXServerBinary(binary)).toBe(false);
    }
  });
});

// --- isSandboxLaunchFailure (Chrome sandbox setup failure detection, #2521) ---

describe('isSandboxLaunchFailure', () => {
  it('recognizes a namespace sandbox blocked by seccomp', () => {
    expect(isSandboxLaunchFailure(new Error(
      '[pid=19][err] Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted',
    ))).toBe(true);
  });

  it('recognizes Chromium finding no sandbox at all', () => {
    expect(isSandboxLaunchFailure(new Error('[pid=7][err] No usable sandbox! If you are running on Ubuntu 23.10+ ...'))).toBe(true);
  });

  it('recognizes a misconfigured setuid sandbox helper', () => {
    expect(isSandboxLaunchFailure(new Error(
      '[pid=9][err] The SUID sandbox helper binary was found, but is not configured correctly. Rather than run without sandboxing I\'m aborting now. You need to make sure that /opt/google/chrome/chrome-sandbox is owned by root and has mode 4755.',
    ))).toBe(true);
    expect(isSandboxLaunchFailure(new Error('[pid=9][err] The setuid sandbox is not running as root.'))).toBe(true);
  });

  it('ignores other launch failures', () => {
    expect(isSandboxLaunchFailure(new Error('browserType.launchPersistentContext: Chromium sandboxing failed!'))).toBe(true);
    expect(isSandboxLaunchFailure(new Error('Chromium distribution \'chrome\' is not found at /opt/google/chrome/chrome'))).toBe(false);
    expect(isSandboxLaunchFailure(new Error('Missing X server or $DISPLAY'))).toBe(false);
    expect(isSandboxLaunchFailure('not an error')).toBe(false);
  });
});

// --- Integration tests (real browser) ---

// Explicit '1' comparison — treats "0" and "false" as disabled, not truthy-coerced.
const runBrowserTests = process.env.RUN_BROWSER_TESTS === '1';

describe.skipIf(!runBrowserTests)('BrowserService (integration — real Chromium)', () => {
  let service: BrowserService;

  beforeEach(async () => {
    service = new BrowserService({ logger, sessionTtlMs: 30000, sweepIntervalMs: 60000 });
    await service.start();
  });

  afterEach(async () => {
    await service.stop();
  });

  it('creates a session and navigates to example.com', async () => {
    const { sessionId, session } = await service.getOrCreateSession(undefined);
    await session.page.goto('https://example.com');
    const title = await session.page.title();
    expect(title).toContain('Example');
    await service.closeSession(sessionId);
  });

  it('session state persists across getOrCreateSession calls', async () => {
    const first = await service.getOrCreateSession(undefined);
    await first.session.page.goto('https://example.com');
    const second = await service.getOrCreateSession(first.sessionId);
    // Same page instance — same URL
    expect(second.session.page.url()).toBe('https://example.com/');
  });

  it('full flow: navigate → get cleaned content → close_session', async () => {
    const { sessionId, session } = await service.getOrCreateSession(undefined);

    // Navigate to a known, stable page
    await session.page.goto('https://example.com', { waitUntil: 'domcontentloaded' });

    // Run the same DOM-cleaning evaluate() that the handler uses.
    // Clone the body before stripping so we don't permanently mutate the live DOM —
    // this mirrors the fix applied to getCleanedContent() in the handler.
    //
    // page.evaluate() callbacks run inside the browser — DOM globals (document,
    // HTMLBodyElement, etc.) exist at runtime but aren't in this project's server
    // tsconfig lib. Access them via `globalThis` to satisfy the type-checker without
    // adding "dom" to the lib (which would pollute the server-side type surface).
    const content = await session.page.evaluate((): string => {
      type AnyEl = { remove(): void; querySelectorAll(s: string): ArrayLike<AnyEl>; innerText?: string; textContent?: string | null };
      type Win = { document?: { body?: { cloneNode(deep: boolean): AnyEl | null } } };
      const win = globalThis as unknown as Win;
      const root = win.document?.body?.cloneNode(true) ?? null;
      if (!root) return '';
      const noiseSelectors = ['script', 'style', 'noscript', 'svg', 'iframe', 'template'];
      for (const sel of noiseSelectors) {
        Array.from(root.querySelectorAll(sel)).forEach((el) => el.remove());
      }
      return (root.innerText ?? root.textContent ?? '').trim();
    });

    // example.com is a real, stable page with known content
    expect(content).toContain('Example Domain');
    expect(content).not.toContain('<script>');

    // Explicitly close and confirm the session is gone
    await service.closeSession(sessionId);
    expect(service.getSession(sessionId)).toBeUndefined();
  });

  // Task 10: persistent profile survives a service restart
  //
  // Spins up two independent BrowserService instances sharing the SAME profileDir
  // to prove that cookies written by the first survive into the second.
  // Uses a local profileDir so these services never share state with the outer
  // beforeEach/afterEach service, and cleans up in finally regardless of outcome.
  it('persists cookies across a service restart (persistent profile)', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'curia-profile-'));
    // Both services are declared in the outer scope so finally can always stop them —
    // a throw between s1.start() and s1.stop() must not leak a live browser/Xvfb process.
    let s1: BrowserService | null = null;
    let s2: BrowserService | null = null;
    try {
      s1 = new BrowserService({ logger, sessionTtlMs: 30000, sweepIntervalMs: 60000, profileDir });
      await s1.start();
      const { session } = await s1.getOrCreateSession(undefined);
      await session.page.goto('https://example.com');
      // Set a PERSISTENT cookie (max-age=3600 so it is written to the Cookies DB on
      // disk, not just held in the browser's in-memory session-cookie store).
      // Session cookies (no max-age/expires) are never flushed to disk and therefore
      // cannot survive a browser restart. Must use globalThis cast because "dom" is
      // not in this project's server tsconfig lib (mirrors the pattern from the
      // full-flow integration test above).
      await session.page.evaluate((): void => {
        type Win = { document?: { cookie: string } };
        (globalThis as unknown as Win).document!.cookie = 'curia_test=1; path=/; max-age=3600';
      });
      await s1.stop();
      s1 = null;

      // After context.close(), Playwright kills the browser process, but the OS may
      // take a moment to release the profile's SingletonLock. Retry s2.start() with
      // exponential back-off for up to 5 seconds before giving up.
      s2 = new BrowserService({ logger, sessionTtlMs: 30000, sweepIntervalMs: 60000, profileDir });
      let lastErr: unknown;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await s2.start();
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          const delayMs = 200 * Math.pow(2, attempt); // 200, 400, 800, 1600, 3200ms
          await new Promise<void>(resolve => setTimeout(resolve, delayMs));
        }
      }
      if (lastErr !== undefined) throw lastErr;

      const { session: session2 } = await s2.getOrCreateSession(undefined);
      await session2.page.goto('https://example.com');
      const cookie = await session2.page.evaluate((): string => {
        type Win = { document?: { cookie: string } };
        return (globalThis as unknown as Win).document?.cookie ?? '';
      });
      expect(cookie).toContain('curia_test=1');
      await s2.stop();
      s2 = null;
    } finally {
      // Best-effort stop of either service if the test threw before its own stop() ran,
      // so a failure mid-test can't leak a live browser/Xvfb process into later tests.
      await s1?.stop().catch(() => { /* already stopped or never started */ });
      await s2?.stop().catch(() => { /* already stopped or never started */ });
      rmSync(profileDir, { recursive: true, force: true });
    }
  // Two full browser launches + navigations + stop/restart needs well over the 5s default.
  }, 60_000);
});
