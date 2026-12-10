# ADR-034: Channel-contributed principal carve-out registry

Date: 2026-07-23
Status: Accepted

## Context

Gate C's principal-only carve-out (#1301) needs two pieces of channel knowledge for
each outbound send skill: (1) how to compare a candidate identifier to a verified
principal identity on that channel, and (2) how to parse recipient-shaped skill
input. Those lived as hard-coded branches in `src/contacts/principal-recipient.ts`
(`isPrincipalEmail` / `isPrincipalSignal` / `isPrincipalSlack`, per-skill parsers,
and a central allowlist Set). Adding Slack (#1473) showed the cost: every new
channel touches the same security-critical file in several places.

Pushing the logic into each adapter alone would scatter the fail-closed boundary
and make audits harder — a reviewer could no longer confirm in one place that
unopted skills get no carve-out.

## Decision

Each channel exports a `PrincipalChannelRules` contribution (comparator + optional
`carveoutSkill` opt-in with a recipient parser). Contributions are listed in
`src/contacts/principal-channel-registry.ts` — the single auditable carve-out opt-in (Gate C when written; Gates A/B since #2194)
surface. `principal-recipient.ts` stays channel-agnostic: it looks up the registry
and fails closed when the skill/channel is absent or has no `carveoutSkill`.

Omit `carveoutSkill` to keep the conservative default (identity matching for the
outbound gateway, no carve-out until a send skill opts in). Slack opted in
via `slack-send` (#1526); channels without a send skill still omit the field.
A channel may opt in more than one skill via `carveoutSkills` (email opted in
`email-reply` in #1815). Skills whose recipients are not literal inputs set
`resolveRecipients` so Gate C can fetch them before deciding; a failed resolve
fails closed (escalate, never allow).

*Update (#2194): Gate C's contact-tier path, the original consumer, is gone. The
registry now marks which sends count as "to the principal alone" for the autonomy
score gates (Gates A/B, #2337), the cross-turn backstop and the band send review.
A failed resolve still fails closed: the send is not treated as principal-only.*

## Consequences

- Adding a channel means writing `channels/<name>/principal-rules.ts` (now also
  with `extractRecipients` per ADR-035) and appending one registry entry — no new
  branches inside `principal-recipient.ts`.
- Reviewers audit the carve-out opt-in by reading the registry (and the derived
  `GATE_C_PRINCIPAL_CARVEOUT_SKILLS` Set), not by grepping adapters.
- Call sites use `isPrincipalIdentity(channel, …)` instead of per-channel helpers.
- Trade-off: the registry still imports each channel module explicitly (no
  side-effect self-registration), by design — an invisible register call would
  weaken the audit story.
- Outbound request-shape → recipient projection was deferred to #1513 and is
  now channel-owned via `extractRecipients` on the same contributions (ADR-035).
  Identity compare and Gate C skill parsing do not live in the gateway.
