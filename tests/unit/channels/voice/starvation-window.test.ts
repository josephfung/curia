import { describe, expect, it } from 'vitest';
import { StarvationWindow } from '../../../../src/channels/voice/starvation-window.js';

describe('StarvationWindow', () => {
  it('stays quiet until the window holds enough audio', () => {
    const window = new StarvationWindow(10_000, 0.05);
    expect(window.record(9_000, 9_000)).toBeNull();
  });

  it('reports a closed window starved at or past the ratio', () => {
    const window = new StarvationWindow(10_000, 0.05);
    window.record(6_000, 200);
    expect(window.record(4_000, 300)).toEqual({ audioMs: 10_000, starvedMs: 500 });
  });

  it('does not report a closed window under the ratio', () => {
    const window = new StarvationWindow(10_000, 0.05);
    expect(window.record(10_000, 499)).toBeNull();
  });

  it('flush judges a partial window, and an empty one reports nothing', () => {
    const window = new StarvationWindow(10_000, 0.05);
    window.record(2_000, 100);
    expect(window.flush()).toEqual({ audioMs: 2_000, starvedMs: 100 });
    expect(window.flush()).toBeNull();
    window.record(2_000, 99);
    expect(window.flush()).toBeNull();
  });

  it('starts a new window after each close, so a choppy call reports again', () => {
    const window = new StarvationWindow(10_000, 0.05);
    expect(window.record(10_000, 0)).toBeNull();
    // The clean first window does not dilute the second.
    expect(window.record(10_000, 1_000)).toEqual({ audioMs: 10_000, starvedMs: 1_000 });
    expect(window.record(10_000, 1_000)).toEqual({ audioMs: 10_000, starvedMs: 1_000 });
  });
});
