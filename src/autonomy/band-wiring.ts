// band-wiring.ts — boot-time check for band gating (#2159).
//
// Band gating reviews every send with the escalation judge. Config load already refuses
// `escalation.judge.enabled: false`; this catches the rest — a judge that failed to wire —
// so an operator sees it in the boot log rather than as a run of held sends. It also flags
// a leftover `autonomy.gating` (retired in #2194), so `gating: tier` cannot pass for a rollback.

import type { Logger } from '../logger.js';
import type { EscalationJudge } from './escalation-judge.js';

export function checkBandGatingReady(
  judge: EscalationJudge | undefined,
  logger: Logger,
  retiredGating?: unknown,
): void {
  if (retiredGating !== undefined) {
    // The value is never logged: it is an arbitrary parsed YAML node and need not stringify.
    logger.warn(
      'autonomy.gating is retired (#2194) and ignored: band gating is the only policy — remove it from config',
    );
  }
  if (!judge?.isEnabled()) {
    logger.error(
      'band gating has no escalation judge — every send review fails: every autonomous send holds; at 80+ up to 5 principal-directed sends an hour go out unreviewed',
    );
    return;
  }
  logger.info('Autonomy gating: band — the score decides; the escalation judge reviews sends');
}
