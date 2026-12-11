import { describe, expect, it } from 'vitest';
import { sameWords, TurnGate } from '../../../../src/channels/voice/speculative-turn.js';

describe('TurnGate (#2831)', () => {
  it('settles true once confirmed, and a later abort does not change it', async () => {
    const controller = new AbortController();
    const gate = new TurnGate(controller.signal);
    gate.confirm();
    controller.abort();
    expect(gate.state).toBe('confirmed');
    await expect(gate.settled).resolves.toBe(true);
  });

  it('abandons when its controller aborts while pending, and cannot then be confirmed', async () => {
    const controller = new AbortController();
    const gate = new TurnGate(controller.signal);
    controller.abort();
    gate.confirm();
    expect(gate.state).toBe('abandoned');
    await expect(gate.settled).resolves.toBe(false);
  });

  it('starts abandoned on an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new TurnGate(controller.signal).settled).resolves.toBe(false);
  });
});

describe('sameWords (#2831)', () => {
  it.each([
    ['call dana', 'Call Dana.', true],
    ["what's on tomorrow", "What's on tomorrow?", true],
    ['call priya', 'Call Priya Raghunathan.', false],
    ['call dana', 'call diana', false],
    ['well send the draft', "We'll send the draft.", false],
    ["we'll send it", 'We’ll send it.', true],
    ["say 'hello'", 'Say hello.', true],
  ])('%s vs %s → %s', (a, b, expected) => {
    expect(sameWords(a, b)).toBe(expected);
  });
});
