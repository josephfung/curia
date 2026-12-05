// drafts-announcement.ts — where the "your drafts are ready" news goes (#2862). Pure: no I/O, no clock.

import { LIVE_CONVERSATION_MINUTES, UNSTARTED_DRAFTS_HOLD_HOURS } from './constants.js';
import type { OnboardingState } from './state.js';

/**
 * - none: nothing to announce (drafts not ready, or already announced / emailed).
 * - in_conversation: say it in the live non-voice conversation.
 * - hold: say nothing yet (a voice call is live, or the principal has not started the conversation).
 * - email: send the drafts email.
 */
export type DraftsRoute = 'none' | 'in_conversation' | 'hold' | 'email';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function ms(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function decideDraftsRoute(s: OnboardingState, now: Date): DraftsRoute {
  const nowMs = now.getTime();
  const readyAt = ms(s.draftsReadyAt);
  if (readyAt === null) return 'none';
  if (ms(s.draftsAnnouncedAt) !== null || ms(s.draftsEmailWokenAt) !== null) return 'none';

  const startedAt = ms(s.startedAt);
  const lastTurnAt = ms(s.lastPrincipalTurnAt);
  const conversationStarted = lastTurnAt !== null && (startedAt === null || lastTurnAt >= startedAt);

  if (!conversationStarted) {
    return nowMs - readyAt >= UNSTARTED_DRAFTS_HOLD_HOURS * HOUR_MS ? 'email' : 'hold';
  }

  // Half-open window: exactly LIVE_CONVERSATION_MINUTES ago is outside it.
  if (nowMs - lastTurnAt >= LIVE_CONVERSATION_MINUTES * MINUTE_MS) return 'email';
  return s.lastPrincipalTurnChannel === 'voice' ? 'hold' : 'in_conversation';
}

/**
 * Whether the drafts news has gone out: announced in the conversation, or the coordinator woken to
 * email it. Either way the conversation must not announce it again (#2862).
 */
export function isDraftsNewsOut(state: Pick<OnboardingState, 'draftsAnnouncedAt' | 'draftsEmailWokenAt'> | null): boolean {
  return state?.draftsAnnouncedAt != null || state?.draftsEmailWokenAt != null;
}
