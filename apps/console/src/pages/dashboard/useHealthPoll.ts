// useHealthPoll — GET /api/health on an interval, telling a backend that never answers
// (unresponsive) from one that answers with a problem (#2270).

import { useCallback, useEffect, useState } from 'react';
import { fetchHealth, type HealthResponse } from './dashboard-utils.js';

/** Between the end of one check and the start of the next. */
export const HEALTH_POLL_MS = 30_000;
/** Longer than the slowest answer a working backend gives: its probes time out within 10 s. */
export const HEALTH_TIMEOUT_MS = 15_000;

interface HealthPollState {
  data: HealthResponse | null;
  error: string | null;
  unresponsive: boolean;
}

const INITIAL: HealthPollState = { data: null, error: null, unresponsive: false };

export function useHealthPoll(): HealthPollState & { retry: () => void } {
  const [state, setState] = useState<HealthPollState>(INITIAL);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let stopped = false;
    let request: AbortController | null = null;
    let nextPoll: ReturnType<typeof setTimeout> | undefined;

    const poll = async (): Promise<void> => {
      const controller = new AbortController();
      request = controller;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, HEALTH_TIMEOUT_MS);
      let next: HealthPollState;
      try {
        next = { ...INITIAL, data: await fetchHealth(controller.signal) };
      } catch (err) {
        if (!stopped) console.error('[dashboard] health check failed:', err);
        next = timedOut
          ? { ...INITIAL, unresponsive: true }
          : { ...INITIAL, error: err instanceof Error ? err.message : 'Failed to load' };
      } finally {
        clearTimeout(timeout);
      }
      if (stopped) return;
      setState(next);
      nextPoll = setTimeout(() => void poll(), HEALTH_POLL_MS);
    };

    void poll();
    return () => {
      stopped = true;
      request?.abort();
      clearTimeout(nextPoll);
    };
  }, [nonce]);

  const retry = useCallback(() => {
    setState(INITIAL);
    setNonce((n) => n + 1);
  }, []);
  return { ...state, retry };
}
