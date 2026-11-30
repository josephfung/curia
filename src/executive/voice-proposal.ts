// voice-proposal.ts — where a pending writing-voice proposal is stored (#2801), in src so the
// onboarding calibration (#2802) writes the same slot voice-learn does. skills/_shared/learning-state.ts
// re-exports these and holds the reader; resolve-learning-digest applies or dismisses the proposal.
import type { ConfigStore } from '../memory/config-store.js';
import type { VoiceGuideEdit } from './voice-guide-edits.js';

/** Same namespace as the watermark/idle-backoff/checkpoint/dismiss-cooldown keys. */
export const LEARNING_STATE_NAMESPACE = 'ceo_inbox';
/** The one pending voice proposal; a new one replaces it. */
export const VOICE_PROPOSAL_KEY = 'voice_learn.proposal';

/** A pending writing-voice proposal: specific edits to the guide, not a whole guide (#2801). */
export interface VoiceGuideProposal {
  status: string;
  generatedAt: string;
  edits: VoiceGuideEdit[];
}

export async function writeVoiceProposal(store: Pick<ConfigStore, 'set'>, proposal: VoiceGuideProposal | null): Promise<boolean> {
  return (await store.set(LEARNING_STATE_NAMESPACE, VOICE_PROPOSAL_KEY, JSON.stringify(proposal))).stored;
}
