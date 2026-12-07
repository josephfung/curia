// drafts-announcement.ts — where the "your reference docs are ready" news goes (#2862, #2887).
// Pure: no I/O, no clock.
//
// The deep dive hands its documents off in two batches (#2887): working rules and Priorities as
// soon as they are written, then writing voice once its calibration ends. Each batch stamps
// draftsReadyAt and adds its kinds to draftsReady; the coordinator records what it told the
// principal (draftsAnnounced). What is still to tell is the difference, so a batch that lands
// while an earlier one's news is still on its way is told once, with whichever turn reads it first.

import { UNSTARTED_DRAFTS_HOLD_HOURS, LIVE_CONVERSATION_MINUTES } from './constants.js';
import { DRAFT_KINDS } from './deep-dive/prompts.js';
import type { OnboardingState } from './state.js';

/**
 * - none: nothing to announce (nothing ready, everything ready already told, or a wake for the
 *   latest batch is on its way).
 * - message: wake the coordinator now to tell the principal on their conversation channel.
 * - hold: say nothing yet (a conversation on any channel is live and tells it itself, or the
 *   principal has not started the conversation).
 * - email: wake the coordinator to email the news (the conversation never started).
 */
export type DraftsRoute = 'none' | 'message' | 'hold' | 'email';

/** Every kind a single, pre-#2887 delivery held: a state with no draftsReady list delivered all of them. */
export const LEGACY_KINDS: readonly string[] = DRAFT_KINDS;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function ms(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

type DraftsFields = Pick<OnboardingState, 'draftsReadyAt' | 'draftsReady' | 'draftsAnnounced' | 'draftsAnnouncedAt'>;

/** The kinds delivered so far this run. A state from before #2887 lists none: its one delivery held all three. */
export function readyDrafts(s: DraftsFields | null): string[] {
  if (s === null || ms(s.draftsReadyAt) === null) return [];
  return s.draftsReady ? [...s.draftsReady] : [...LEGACY_KINDS];
}

/** The kinds delivered and not yet told to the principal, in delivery order. */
export function pendingDrafts(s: DraftsFields | null): string[] {
  if (s === null) return [];
  // Before #2887 an announcement covered the one delivery whole.
  const told = s.draftsAnnounced ?? (s.draftsReady === undefined && ms(s.draftsAnnouncedAt) !== null ? LEGACY_KINDS : []);
  return readyDrafts(s).filter((k) => !told.includes(k));
}

/** Whether a coordinator wake for the latest batch's news is on its way (stamped since that batch was ready). */
function wakeOut(s: Pick<OnboardingState, 'draftsReadyAt' | 'draftsWokenAt'>): boolean {
  const readyAt = ms(s.draftsReadyAt);
  const wokenAt = ms(s.draftsWokenAt);
  return readyAt !== null && wokenAt !== null && wokenAt >= readyAt;
}

export function decideDraftsRoute(s: OnboardingState, now: Date): DraftsRoute {
  const nowMs = now.getTime();
  const readyAt = ms(s.draftsReadyAt);
  if (readyAt === null || pendingDrafts(s).length === 0 || wakeOut(s)) return 'none';

  const startedAt = ms(s.startedAt);
  const lastTurnAt = ms(s.lastPrincipalTurnAt);
  const conversationStarted = lastTurnAt !== null && (startedAt === null || lastTurnAt >= startedAt);

  if (!conversationStarted) {
    return nowMs - readyAt >= UNSTARTED_DRAFTS_HOLD_HOURS * HOUR_MS ? 'email' : 'hold';
  }
  // A conversation may still be live, on any channel: its turns tell the news themselves, so hold
  // until it has been quiet for the live window (half-open: exactly LIVE_CONVERSATION_MINUTES ago
  // is outside it). Only news still untold after that is sent, so it is never told twice (#2887).
  if (nowMs - lastTurnAt < LIVE_CONVERSATION_MINUTES * MINUTE_MS) return 'hold';
  // The conversation has gone quiet: the news goes where they talk, whether or not they are still
  // there (#2887). Email is the fallback the skill uses when that send fails.
  return 'message';
}

/**
 * The channel the news goes to on the message route: the principal's last non-voice channel, or
 * their messaging route after a call. Null when neither is known (the coordinator then uses the
 * principal's usual messaging channel from its own context).
 */
export function announceChannel(s: Pick<OnboardingState, 'lastPrincipalTurnChannel' | 'route'>): string | null {
  const last = s.lastPrincipalTurnChannel ?? null;
  if (last !== null && last !== 'voice') return last;
  return s.route;
}

/**
 * Whether the news of everything delivered so far has gone out: told, or a wake to tell it is on
 * its way. Either way the conversation must not announce it again (#2862).
 */
export function isDraftsNewsOut(state: OnboardingState | null): boolean {
  if (state === null || readyDrafts(state).length === 0) return false;
  return pendingDrafts(state).length === 0 || wakeOut(state);
}
