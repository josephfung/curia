// calibration-sample.ts — which replied-to emails the writing-voice calibration uses, and how they
// split into learning and held-back sets (#2802). Pure: no I/O, no clock.
//
// The gather step (calibration-gather.ts) lists the principal's sent replies with the voice
// sample's picker (pickPreAiVoiceSample: newest before the pre-AI cutoff, else the oldest), reads
// each reply's thread for the email it answered, and hands this module a pool in that order.

import { CALIBRATION_SHORT_TYPE_CAP } from './limits.js';

/** What kind of reply the principal wrote, so the sample covers more than one. A heuristic on the reply's text. */
export type ReplyType = 'decline' | 'scheduling' | 'acknowledgement' | 'substantive' | 'other';

/** The order types are taken in when the sample is spread across them. */
export const REPLY_TYPES: readonly ReplyType[] = ['acknowledgement', 'decline', 'scheduling', 'substantive', 'other'];

/** One email the principal answered, and the answer they sent. */
export interface CalibrationCase {
  /** The principal's reply. */
  messageId: string;
  threadId: string;
  mailboxId: string;
  /** When the reply was sent (ISO). */
  sentAt: string;
  /** The reply's subject. */
  subject: string;
  /** The reply's outside recipients (To, then Cc). */
  recipients: string[];
  /** The email the reply answers: the latest message from someone else before it in the thread. */
  received: { messageId: string; from: string; subject: string; body: string };
  /** The reply's text, quoted history cut. */
  sentBody: string;
  type: ReplyType;
}

/** A reply's subject: `Re:` (any case, `Re[2]:` too). */
export function isReplySubject(subject: string): boolean {
  return /^\s*re(\[\d+\])?\s*:/i.test(subject);
}

const DECLINE =
  /\b(unfortunately|unable to|won'?t be able|not able to|can'?t make|cannot make|have to (pass|decline)|pass on this|not interested|no thanks|decline|regret)\b/i;
const SCHEDULING =
  /\b(meet|meeting|calendar|schedul\w*|reschedul\w*|availab\w*|works for me|(mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|next week|\d{1,2}(:\d\d)?\s?(am|pm))\b/i;
/** At most this many words, and no decline or scheduling cue, reads as a quick acknowledgement. */
const ACK_MAX_WORDS = 25;
/** At least this many words reads as a long, substantive answer. */
const SUBSTANTIVE_MIN_WORDS = 120;

/** The reply type, first match wins: decline, scheduling, short acknowledgement, long answer, other. */
export function classifyReply(body: string): ReplyType {
  if (DECLINE.test(body)) return 'decline';
  if (SCHEDULING.test(body)) return 'scheduling';
  const words = body.split(/\s+/).filter(Boolean).length;
  if (words <= ACK_MAX_WORDS) return 'acknowledgement';
  if (words >= SUBSTANTIVE_MIN_WORDS) return 'substantive';
  return 'other';
}

/** Short, formulaic reply types: capped in the sample (#2887), and not what makes a sample worth calibrating on. */
export const SHORT_REPLY_TYPES: readonly ReplyType[] = ['acknowledgement', 'scheduling'];

/**
 * Up to `n` cases from `pool`, spread across reply types: one of each type in turn
 * (REPLY_TYPES order), each type's cases in pool order, until `n` or the pool runs out. The pool's
 * own order (the voice picker's: era, then distinct recipients first) is kept within a type.
 * Acknowledgements and scheduling replies are capped at CALIBRATION_SHORT_TYPE_CAP each (#2887),
 * so the other types fill the sample.
 */
export function pickCalibrationSample(pool: readonly CalibrationCase[], n: number): CalibrationCase[] {
  const queues = REPLY_TYPES.map((t) => {
    const ofType = pool.filter((c) => c.type === t);
    return SHORT_REPLY_TYPES.includes(t) ? ofType.slice(0, CALIBRATION_SHORT_TYPE_CAP) : ofType;
  });
  const out: CalibrationCase[] = [];
  while (out.length < n && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      const next = q.shift();
      if (next !== undefined && out.length < n) out.push(next);
    }
  }
  return out;
}

/**
 * Split the sample into a learning set and a held-back set of `holdout` cases. The sample cycles
 * through five reply types, so a fixed stride (every 3rd or 5th case) can miss whole types. The
 * held-back indices are instead the `holdout` smallest of frac((i + 1) × golden ratio): a
 * low-discrepancy sequence, so every residue class of the cycle gets about its share. The split
 * is fixed for the whole run: held-back cases never feed the edits.
 */
export function splitHoldout<T>(sample: readonly T[], holdout: number): { learn: T[]; heldBack: T[] } {
  const n = sample.length;
  const k = Math.max(0, Math.min(holdout, n));
  const phi = (Math.sqrt(5) - 1) / 2;
  const held = new Set(
    sample
      .map((_, i) => ({ i, key: ((i + 1) * phi) % 1 }))
      .sort((a, b) => a.key - b.key || a.i - b.i)
      .slice(0, k)
      .map((x) => x.i),
  );
  const learn: T[] = [];
  const heldBack: T[] = [];
  sample.forEach((c, i) => (held.has(i) ? heldBack : learn).push(c));
  return { learn, heldBack };
}
