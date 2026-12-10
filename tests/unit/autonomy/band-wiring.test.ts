// band-wiring.test.ts — boot check for band gating (#2159, #2194).
import { describe, expect, it, vi } from 'vitest';
import { checkBandGatingReady } from '../../../src/autonomy/band-wiring.js';
import type { EscalationJudge } from '../../../src/autonomy/escalation-judge.js';
import type { Logger } from '../../../src/logger.js';

function logger() {
  return { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as Logger & {
    error: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>;
  };
}

describe('checkBandGatingReady', () => {
  it('logs an error when no judge is wired', () => {
    const log = logger();
    checkBandGatingReady(undefined, log);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('band gating has no escalation judge'));
    expect(log.info).not.toHaveBeenCalled();
  });

  it('logs an error when the judge is wired but disabled', () => {
    const log = logger();
    checkBandGatingReady({ isEnabled: () => false } as unknown as EscalationJudge, log);
    expect(log.error).toHaveBeenCalled();
  });

  it('logs band gating at info when the judge is ready', () => {
    const log = logger();
    checkBandGatingReady({ isEnabled: () => true } as unknown as EscalationJudge, log);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Autonomy gating: band'));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([['tier'], [{ toString: 'x' }], [['a']]])('warns that a leftover autonomy.gating (%j) is ignored, without throwing', (value) => {
    const log = logger();
    checkBandGatingReady({ isEnabled: () => true } as unknown as EscalationJudge, log, value);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('autonomy.gating is retired'));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Autonomy gating: band'));
  });
});
