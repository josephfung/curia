import { describe, expect, it } from 'vitest';
import {
  classifyReply,
  isReplySubject,
  pickCalibrationSample,
  splitHoldout,
  type CalibrationCase,
  type ReplyType,
} from '../../../../src/onboarding/deep-dive/calibration-sample.js';
import { CALIBRATION_SHORT_TYPE_CAP } from '../../../../src/onboarding/deep-dive/limits.js';

function makeCase(id: string, type: ReplyType): CalibrationCase {
  return {
    messageId: id,
    threadId: `t-${id}`,
    mailboxId: 'mb1',
    sentAt: '2022-01-01T00:00:00.000Z',
    subject: `Re: ${id}`,
    recipients: [`${id}@example.org`],
    received: { messageId: `r-${id}`, from: `${id}@example.org`, subject: id, body: 'Hello' },
    sentBody: 'Thanks',
    type,
  };
}

describe('isReplySubject', () => {
  it.each(['Re: plan', 'RE:plan', ' re : plan', 'Re[2]: plan'])('reads %j as a reply', (s) => {
    expect(isReplySubject(s)).toBe(true);
  });
  it.each(['Fwd: plan', 'Regarding plan', 'Plan re: budget', ''])('does not read %j as a reply', (s) => {
    expect(isReplySubject(s)).toBe(false);
  });
});

describe('classifyReply', () => {
  it('reads a decline first, even with a date in it', () => {
    expect(classifyReply('Unfortunately I am unable to join on Tuesday.')).toBe('decline');
  });
  it('reads scheduling cues', () => {
    expect(classifyReply('Thursday at 3pm works for me, see you then.')).toBe('scheduling');
  });
  it('reads a short reply with no cue as an acknowledgement', () => {
    expect(classifyReply('Got it, thanks!')).toBe('acknowledgement');
  });
  it('reads a long reply as substantive', () => {
    expect(classifyReply(Array.from({ length: 130 }, (_, i) => `word${i}`).join(' '))).toBe('substantive');
  });
  it('reads a middling reply as other', () => {
    expect(classifyReply(Array.from({ length: 60 }, (_, i) => `word${i}`).join(' '))).toBe('other');
  });
});

describe('pickCalibrationSample', () => {
  it('takes one of each type in turn, keeping pool order within a type', () => {
    const pool = [
      makeCase('a1', 'acknowledgement'),
      makeCase('a2', 'acknowledgement'),
      makeCase('a3', 'acknowledgement'),
      makeCase('s1', 'scheduling'),
      makeCase('d1', 'decline'),
      makeCase('s2', 'scheduling'),
    ];
    expect(pickCalibrationSample(pool, 10).map((c) => c.messageId)).toEqual(['a1', 'd1', 's1', 'a2', 's2', 'a3']);
  });

  it('stops at n', () => {
    const pool = Array.from({ length: 70 }, (_, i) => makeCase(`c${i}`, i % 3 === 0 ? 'substantive' : 'other'));
    const sample = pickCalibrationSample(pool, 50);
    expect(sample).toHaveLength(50);
    expect(new Set(sample.map((c) => c.type))).toEqual(new Set(['substantive', 'other']));
  });

  it(`caps acknowledgements and scheduling replies at ${CALIBRATION_SHORT_TYPE_CAP} each, filling from the other types (#2887)`, () => {
    const pool = [
      ...Array.from({ length: 20 }, (_, i) => makeCase(`a${i}`, 'acknowledgement')),
      ...Array.from({ length: 20 }, (_, i) => makeCase(`s${i}`, 'scheduling')),
      ...Array.from({ length: 30 }, (_, i) => makeCase(`o${i}`, 'other')),
    ];
    const sample = pickCalibrationSample(pool, 30);
    expect(sample).toHaveLength(30);
    const count = (t: ReplyType) => sample.filter((c) => c.type === t).length;
    expect(count('acknowledgement')).toBe(CALIBRATION_SHORT_TYPE_CAP);
    expect(count('scheduling')).toBe(CALIBRATION_SHORT_TYPE_CAP);
    expect(count('other')).toBe(30 - 2 * CALIBRATION_SHORT_TYPE_CAP);
  });

  it('returns what there is when the pool is small', () => {
    expect(pickCalibrationSample([makeCase('x', 'other')], 50)).toHaveLength(1);
  });
});

describe('splitHoldout', () => {
  it('holds back exactly k of n and keeps the rest to learn from', () => {
    const sample = Array.from({ length: 50 }, (_, i) => i);
    const { learn, heldBack } = splitHoldout(sample, 15);
    expect(heldBack).toHaveLength(15);
    expect(learn).toHaveLength(35);
    expect(new Set([...learn, ...heldBack]).size).toBe(50);
  });

  it('holds back every reply type of a balanced 50-case sample', () => {
    const types: ReplyType[] = ['acknowledgement', 'scheduling', 'decline', 'substantive', 'other'];
    // A sample cycling through all five types (pickCalibrationSample now caps two of them, #2887).
    const sample = Array.from({ length: 50 }, (_, i) => makeCase(`c${i}`, types[i % 5]!));
    const { heldBack } = splitHoldout(sample, 15);
    for (const t of types) {
      expect(heldBack.filter((c) => c.type === t).length).toBeGreaterThanOrEqual(2);
    }
  });

  it('is deterministic', () => {
    const sample = Array.from({ length: 33 }, (_, i) => i);
    expect(splitHoldout(sample, 15)).toEqual(splitHoldout(sample, 15));
    expect(splitHoldout(sample, 15).heldBack).toHaveLength(15);
  });

  it('holds back every case when there are no more than k', () => {
    expect(splitHoldout([1, 2], 15)).toEqual({ learn: [], heldBack: [1, 2] });
  });
});
