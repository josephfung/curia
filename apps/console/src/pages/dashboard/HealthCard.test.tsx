// @vitest-environment happy-dom
// The health card polls, and says so when the backend stops answering (#2270).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HealthCard } from './HealthCard.js';
import { HEALTH_POLL_MS, HEALTH_TIMEOUT_MS } from './useHealthPoll.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MB = 1024 * 1024;
const healthy = {
  status: 'ok', uptime_s: 60, checks: { db: 'ok' },
  resources: { memory: { source: 'cgroup', used_bytes: 760 * MB, limit_bytes: 2048 * MB, oom_kills: 2 } },
};

/** What GET /api/health does next: answer, or hang until the caller gives up. */
let backend: 'answers' | 'hangs';
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  backend = 'answers';
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    if (path !== '/api/health') return Promise.resolve(new Response('{}', { status: 404 }));
    if (backend === 'answers') {
      return Promise.resolve(new Response(JSON.stringify(healthy), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    return new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const render = () => act(async () => { root.render(<HealthCard />); await vi.advanceTimersByTimeAsync(0); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('HealthCard', () => {
  it('shows memory against the limit and the OOM kills', async () => {
    await render();
    expect(host.textContent).toContain('All systems nominal');
    expect(host.textContent).toContain('memory 760 MB of 2,048 MB · 2 OOM kills');
  });

  it('turns unresponsive when a later check gets no answer, and recovers by itself', async () => {
    await render();
    backend = 'hangs';
    await wait(HEALTH_POLL_MS + HEALTH_TIMEOUT_MS - 1);
    expect(host.textContent).toContain('All systems nominal');
    await wait(1);
    expect(host.textContent).toContain('Backend unresponsive');
    expect(host.textContent).not.toContain('All systems nominal');

    backend = 'answers';
    await wait(HEALTH_POLL_MS);
    expect(host.textContent).toContain('All systems nominal');
    expect(host.textContent).not.toContain('Backend unresponsive');
  });

  it('stops checking once it is gone', async () => {
    await render();
    act(() => root.unmount());
    const calls = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS * 2);
    expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    root = createRoot(host);
  });
});
