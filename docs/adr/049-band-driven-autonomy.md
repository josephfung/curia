# ADR-049: The autonomy band decides when Curia asks first

Date: 2026-10-18
Status: Accepted

## Context

The autonomy score was meant to be the main dial for how freely Curia acts. In practice two
later gates overruled it and never read the score:

- **Gate C** (`src/skills/execution.ts`) escalated any consequential action whose *initiating*
  contact was below `trusted`, "even when the autonomy score permits them".
- **Stage 2.5** of the outbound filter blocked content by `recipientTier × disclosureClass`
  (`src/autonomy/escalation-policy.ts`). A `known` recipient could never receive
  `third-party` or `confidential` content, even after the principal approved the send.

In October 2026 a time-sensitive billing thread stalled on these gates at a score of 84, the
spot-check band, whose own description says "No need to stop and ask":

| What Curia tried | Outcome | Why |
|---|---|---|
| The same reply to the same recipient | Sent, then escalated | It depended on who wrote last on the thread |
| A reply the principal had approved | Blocked two seconds later | It named the recipient's own colleague, which counts as `third-party` |
| A payment confirmation to the desk that issued the account reference | Blocked | The account reference counted as `confidential` |

The gates did catch one real defect: a draft told a counterparty "I'm out of office until the
13th", which was a false statement in the principal's voice. No tier rule caught it; a human
reading did.

Alternatives considered and rejected:

- **Persisted mandates or counterparty lists** that say who Curia may talk to about what.
  They need fields operators cannot fill well, and they go stale.
- **A deterministic "never by email" list or PII regex.** It brings back the false positives
  this decision removes, and the regex cannot read context.
- **Keeping tier as a veto** on top of the score. That is the arrangement that stalled.

## Decision

1. **The autonomy score is the primary dial.** Each band's behaviour is a row of the table in
   [spec 14](../specs/14-autonomy-engine.md#band-gating-2159); each lower band adds a check.
   Gates A and B (score vs. `action_risk`) are unchanged.
2. **Contact tier only matters when an outsider is steering Curia**, and the escalation judge
   decides that ("purpose: serving or steered"). A steered action is held at every band.
3. **Claims about the principal are fact-checked before sending.** The judge checks them
   against what the drafting turn actually looked up (its tool results, read back from the
   audit log) and the "Who you serve" block. The evidence is passed beside the message, never
   written into it.
4. **One bounce.** Unsupported claims or unneeded disclosures go back to the drafter once.
   The drafter rewrites it; text is never cut out of a message. If the rewrite still has
   findings, at 80+ the send is blocked (not sent, with a digest item) and below 80 it is held.
   *Superseded in part by [ADR-054](054-authority-aware-pii-disclosure.md): personal details
   are ruled on per item and no longer count as unneeded disclosures; PII is never redacted or
   trimmed to a token under band gating.*
5. **Below 80, speaking or committing as the principal asks first.** For a send the gateway
   asks, with the whole message and its resolved recipients, and a hold raises the approval;
   for any other action Gate C asks before the skill runs.
6. **Judge failure fails open at 80+ only,** with a "sent without review" digest item, capped
   at five an hour (then everything holds until the judge answers). Below 80 it holds.
7. **Code guards only Curia's integrity.** The deterministic rules that stay are
   `secret-pattern`, `system-prompt-fragment`, `internal-structure`, `principal-note-markup`,
   the KG-write block for unknown senders (#1290) and the missing-tier fail-closed rule
   (#1059). `contact-data-leak` and the tier × disclosure table are off under band gating
   (deleted in #2194).
8. **Rollback is one setting.** `autonomy.gating: band | tier` shipped as `tier`. Prod flipped
   it to `band` on 2026-10-19, and the default became `band` after a clean week (#2192). The
   tier code paths are deleted one release later (#2194).

   *Update (#2194): done. The tier code paths, the `contact-data-leak` rule and the tier ×
   disclosure table are deleted, so there is no rollback setting. A config that still sets
   `autonomy.gating` boots with the value ignored, and `escalation.judge.timeout_ms` (which
   timed the tier classifiers) is retired the same way. The contact-tier action table
   survives only as the yardstick for the `gate_proceeded` digest item.*

## Consequences

- An approved, legitimate reply is no longer blocked because of whom it mentions or who wrote
  last. The approvals the principal sees at spot-check should be close to zero apart from
  `steered` holds.
- A false statement in the principal's voice is caught by the grounding check rather than by
  luck. A true but unverified claim costs one round trip: the drafter has to look it up.
- More depends on the judge. A judge that is down holds every send the stakes gate covers;
  only a send directed at the principal alone goes unreviewed at 80+ (bounded by the cap),
  and it holds below (spec 14, outage table). The judge must be enabled; config load refuses
  `escalation.judge.enabled: false`.
- A send the principal directs in a live turn is asked only the grounding question, so a
  prompt injection that steers a principal-directed send is no longer backstopped by the
  `contact-data-leak` regex. This is accepted per the design; sampling (Phase 3) is how the
  judge's mistakes are found.
- There is no hard "never by email" list. If sampling shows the judge getting a class of
  disclosure wrong, structure is added then, not before.
- Each send at band gating costs one judge call at the gateway (two when it bounces). Non-send
  actions cost one at Gate C when asked. Evidence read from the audit log is trimmed to about
  12,000 characters, and credentials are redacted before it leaves for the judge's provider.
- Gate C fails closed on a judge or evidence failure for non-send actions at every band:
  *purpose* is an outsider's only check there. Sends keep the spec's fail-open at 80+, capped.

See issue #2159 and `docs/wip/2026-10-15-band-driven-autonomy-design.md`.
