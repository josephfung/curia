# Operator conversations — design

Date: 2026-12-12
Status: Draft, for review
Amends: [ADR-068](../adr/068-operator-notices.md) ("the operator is told, never talked with")

## Intent

The operator is whoever set Curia up for the principal. Sometimes that is a purely technical
person (the head of IT), sometimes the principal's existing EA. Today the operator only receives
one-way alert emails. They cannot talk to Curia: their email is an unknown sender, Curia's reply to
them is held for the principal, the `operator` setting is a bare name and email that no contact is
linked to, and the diagnostics agent refuses anyone but the principal.

The operator should be able to message Curia on any channel and get status updates and full
diagnostics ("why was that reply held?", "what happened with this id?") without the principal
approving each request. They already have the host and the database, so withholding diagnostics
protects nothing and costs them the convenient path.

## Goals

- Curia knows which contact is the operator, on every channel that contact has.
- The operator talks to the coordinator like anyone else; the coordinator knows who they are and
  can delegate to the diagnostics agent for them.
- The diagnostics agent answers the operator as it answers the principal, including principal
  content in audit rows.
- Curia's replies to the operator are not held as replies to an unknown recipient.
- An EA operator and an IT operator are both served by the same mechanism: the model works out
  what fits from who they are and what they ask.

## Non-goals

- No new tier, no second principal. The operator does not gain approval rights, cannot approve
  sends or held actions, and does not bypass autonomy bands.
- No operator-only channel, endpoint or ops console. Everything goes through the coordinator.
- No per-person console login. The console stays the principal's (one shared secret).
- No change to the one-way alert notices themselves (`sendNotification`, the audience table, the
  "no principal content in notices" rule).

## Anti-goals

- A special channel rule for the operator (for example "diagnostics only over Signal"). Trust is
  the existing layers: channel trust, identity verification, and per-message SPF/DKIM/DMARC on
  email, all already in the sender line. An operator on spoofable email is treated like anyone
  else on spoofable email.
- A second source of truth for who the operator is.
- Anything that lets a model or an extraction make someone the operator.

## Constraints

- One operator per install (the existing setting).
- A "Myself" install has no operator setting; nothing changes for it.
- Installs set up before this change hold `{ name, email }` in the setting and no contact link.
- curia is a public repo: tests and fixtures use synthetic people only.

## Approaches considered

**A. The `operator` setting points at a contact (chosen).** The operator is an ordinary contact
with its own tier, role and channel identities. The setting gains a reference to that contact,
and "is this sender the operator?" is derived from that one reference. Being the operator is
independent of tier: an EA can be `trusted`, an IT lead `known`.

**B. A new `operator` tier between `trusted` and `principal` (rejected).** Every existing
`meetsMinimumTier` check would silently grant the operator more than `trusted`, including send and
approval carve-outs never reviewed for it, and it cannot express "EA, trusted" versus "IT, known".
Needs a migration and an audit of every tier check.

**C. A free-text `role: operator` on a contact (rejected).** Cheapest, but `role` is free text the
model and contact extraction write, so a bad extraction or a prompt injection could make someone
the operator; and the setting would still hold the notice address, so two places say who the
operator is.

The owner also chose to route the operator through the coordinator rather than a dedicated
ops-only surface, so an EA operator can be served naturally and the model's judgment carries who it
is talking to.

## Design

### 1. The setting references a contact

`OperatorSetting` (`src/settings/registry.ts`, `src/notifications/operator-setting.ts`) becomes a
reference: `{ contactId }`. The contact is the one source of truth for who the operator is and how
to reach them. The notice address is the contact's primary verified email, read through the
existing operator-email lookup, which keeps answering with the last address it read when the
database read fails (ADR-068's `database_unavailable` case). *(Design call: the setting stops
holding `email`, so the setting and the contact cannot disagree.)*

- **One link helper**, used by Setup, the console and the boot link. Given a name and email it
  finds a contact with that email identity or creates one (kind `person`, tier `known`, email
  identity verified, since it was typed on the authenticated Setup page or console). For an
  existing match *(design calls)*:
  - the principal's own contact: refuse ("that is the principal; choose Myself instead");
  - tier `blocked`: refuse with a clear error;
  - tier `unknown`: raise to `known`;
  - an unverified email identity: mark it verified;
  - `known` or higher: leave the tier as it is.
- **Setup** ("someone else"): after the operator enters name and email, Setup calls the helper and
  stores the contact id.
- **Console** (System → Operator): choosing or changing the operator calls the helper; clearing
  the operator clears the reference and leaves the contact as it is.
- **Existing installs**: at boot, a setting still in the old `{ name, email }` shape is linked
  through the helper and rewritten as `{ contactId }`. Idempotent; a failure logs at `error` and
  retries on the next boot. Until linked, the install behaves as today (notices go to the stored
  email).
- **The contact's lifecycle** *(design calls)*: a merge that folds the operator contact into
  another follows the merge (the reference moves to the surviving id, on `contact.merged`).
  Deleting the operator contact is refused while it is the operator ("change the operator
  first"), so alerts never silently fall back to the principal. A blocked operator contact keeps
  the reference, but its messages are dropped like any blocked contact's.
- The operator's other channels (Signal, SMS, Slack) are added to that contact in the console.
  *Maintainer decision (2026-12-12, after the final review):* the agent contact skills
  (link-identity, set-identity-status, unlink-identity, merge) refuse the operator's contact, as
  they refuse the principal's, because an address an agent added there would be recognized as the
  operator. The check reads the setting and fails closed.

### 2. The sender line says "operator"

`src/agents/prompts/sender-line.ts` gains one fact: when the resolved contact is the operator
contact, the line says so ("This sender is the operator: the person who set Curia up for the
principal and runs it."). The dispatcher computes it from the setting, never from anything on the
message or the contact's free-text fields.

**It uses the principal's existing authentication rule, not a new one** *(design call)*. The
principal already gets "identity yes, authority no" when a message matches their address but its
channel did not prove they sent it (`UNAUTHENTICATED_PRINCIPAL_LINE`, GHSA-p49r-jqh2-v668). The
operator fact follows the same test: an operator match whose channel proved the sender (a
verified identity; on email, SPF/DKIM/DMARC pass) gets the operator line; an unproven match gets
an operator counterpart of that line ("matches the operator's address, but its channel did not
prove they sent it; don't share diagnostics or internal state on this turn"). So a forged From
reaches no audit content, and no channel is special-cased.

The dispatcher reads the operator reference through a cached settings read, refreshed when the
setting changes. If the read fails, the operator fact is false for that turn (fail closed) and
the failure is logged at `warn`.

### 3. The coordinator and diagnostics serve the operator

- **Coordinator prompt**: one short rule. The operator may ask about Curia's own status and
  behavior and get diagnostics; for anything else, treat them as the contact they are (their tier
  and role decide, as for anyone). Keep it within the coordinator prompt budget.
- **Diagnostics agent** (`agents/diagnostics.yaml`): `description`, `delegate_when` and the
  "Audience — principal only" section become "the principal or the operator". It still declines
  third parties and never phrases findings for forwarding. The audience rule is prompt-only today
  (the tool handlers check no originator), so no handler changes are needed.
- **Enabled with an operator**: the diagnostics agent and its skills (`audit-query`,
  `audit-trace`, `ops-lookup`) stay opt-in on a fresh install, but linking an operator enables
  them: at Setup, in the console, and at the boot link for existing installs *(design call)*, as
  starting onboarding enables the calendar agent (#2885). If someone later disables diagnostics,
  the coordinator simply has no diagnostics agent to delegate to and answers status questions
  from what it can see; the coordinator rule doesn't name the agent.

### 4. Commissioning (ADR-063)

*Not built here: ADR-063's classifier (#2569) does not exist yet. When it lands, its input must
include the operator fact.* The turn classifier gets the operator fact in its context. An operator asking about Curia's own
state or behavior is "serves the principal", not commissioned work. Everything else is classified
as for any contact: an EA operator asking Curia to schedule for the principal serves the
principal; asking for work for their own benefit is commissioned, as for anyone.

### 5. Replies to the operator

Because the operator is a `known`-or-higher contact, Curia's replies are no longer replies to an
unknown recipient. Band review runs on every send not addressed to the principal alone, so it
would hold or bounce diagnostics; section 8 therefore exempts the operator-only audience from it
too (maintainer-approved, 2026-12-12), replacing this section's earlier "no operator-specific
exemption".

### 6. Notices are unchanged, except "no contact"

Alert notices stay one-way, keep their audience table and keep "no principal content". ADR-068's
"a system notice creates no contact" still holds for the send path; the operator now has a contact
because Setup created it, not because a notice did. Replies to a notice are ordinary inbound
messages from the operator contact.

### 7. ADR-068 amendment

Amend ADR-068: the operator is a contact referenced by the setting; Curia talks with them through
the coordinator; they get diagnostics; they still hold no approval rights and no tier of their
own. Update spec 08 (operations), spec 09 (contacts) and the diagnostics agent's spec lines.

### 8. Outbound checks: the operator alone is treated like the principal alone

Without this, almost every diagnostics reply is blocked. `OutboundContentFilter`'s deterministic
stage blocks system-prompt markers, bus event type names, internal field names, trust-system
vocabulary, principal-note markup and recipient-context leaks, and the audience-leak judge blocks
internal state. A diagnostics answer is made of exactly that (audit rows are named by event type).
The principal is exempt from all of it when they are the sole recipient
(`principalIsSoleRecipient`), and operator notices already skip the judge
(`skipped_operator_notice`, #2885).

- **The exemption widens to "privileged sole audience"**: every recipient is the principal or one
  of the operator contact's verified channel identities. The deterministic-stage bypasses that
  apply to `principalIsSoleRecipient` apply here, and the judge skips with a new outcome,
  `skipped_operator_sole`, so the audit row says why it did not run. Band review and PII
  redaction also treat it as private (maintainer-approved, 2026-12-12). A message to the principal
  and the operator together qualifies. `principalIsSoleRecipient` itself is not widened.
- **Secret patterns still block**, for every recipient, as they do for the principal.
- **Any other recipient runs the full pipeline.** A Signal group or an email thread with anyone
  else on it is checked as today.
- **The test is on the recipient, not the requester.** Replies are addressed to the operator
  contact's verified identity, so a forged inbound request still delivers its answer to the real
  operator, never to the forger. This exemption therefore does not depend on section 2's
  authentication rule.

Rejected: keeping the judge with an "addressed to the operator" hint. The deterministic stage
would still block first, so the bypass is needed anyway, and the judge call would add cost and
false blocks for no gain.

## Audit

The sender's operator status is recorded where the sender context is already audited
(`delegation.requester_context` gains an `isOperator` flag), so "who asked for these diagnostics"
is answerable from the log.

## Left to the builder

- Exact wording of the sender-line fact and the coordinator rule (within the prompt budget).
- Whether the boot-time link lives with the existing settings migration code or the contact
  service.
- Test coverage: setting parse with and without `contactId`; Setup and console create/link;
  each link-helper match case; boot link idempotence and rewrite; merge follows, delete refused;
  sender line only from the setting; an unproven operator match (forged From) gets the
  unauthenticated line and no diagnostics; settings read failure fails closed; classifier treats an operator status
  question as serving the principal; diagnostics delegation for the operator; a held-reply
  regression test for the reported case; outbound to the operator alone passes internal-structure
  and skips the judge (`skipped_operator_sole`), operator plus a third party runs both, and a
  secret still blocks to the operator.
- A targeted scenario (ask first, with a cost estimate) for an operator asking "why was that held?"
  over a verified and an unverified channel.
