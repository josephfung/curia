# 09 — Contacts & Identity

## Overview

The contact system translates natural-language references to people ("Jenna is my CFO") into verifiable, actionable identities that the framework can use to authenticate senders, authorize actions, and route responses across channels. It bridges the gap between the knowledge graph (rich facts about people) and the channel layer (raw sender IDs on inbound messages).

---

## Data Model

Three tables handle identity resolution, verification, and authorization. Rich context about a person (relationships, history, preferences) lives in the knowledge graph — the contact tables are a thin, fast index for dispatch-time lookups.

### contacts

```sql
CREATE TABLE contacts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kg_node_id      UUID REFERENCES kg_nodes(id),
  display_name    TEXT NOT NULL,
  role            TEXT,
  notes           TEXT,
  -- Capability model (migration 055; see "Tier & Kind" below)
  tier            TEXT NOT NULL DEFAULT 'unknown',  -- CHECK: blocked|unknown|known|trusted|principal
  kind            TEXT NOT NULL DEFAULT 'person',    -- CHECK: person|organization|automated|principal|agent
  -- Canonical attributes (migration 048; see "Canonical Attributes" below)
  preferred_name  TEXT,
  title           TEXT,
  organization    TEXT,
  primary_email   TEXT,    -- CHECK: email format
  primary_phone   TEXT,    -- CHECK: E.164 (^\+[1-9][0-9]{6,14}$)
  timezone        TEXT,    -- IANA tz string, e.g. America/New_York
  locale          TEXT,    -- CHECK: BCP 47, e.g. en-US
  location        TEXT,
  pronouns        TEXT,
  linkedin_url    TEXT,    -- CHECK: starts with http(s)://
  bio             TEXT,    -- CHECK: <= 500 chars
  birthday        TEXT,    -- CHECK: YYYY-MM-DD or --MM-DD (year omitted)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_contacts_kg_node ON contacts (kg_node_id) WHERE kg_node_id IS NOT NULL;
CREATE INDEX idx_contacts_role ON contacts (role) WHERE role IS NOT NULL;
CREATE INDEX idx_contacts_tier ON contacts (tier) WHERE tier != 'unknown';
```

- `display_name` — the working name the Coordinator uses in messages ("Jenna Torres"). Populated from the KG person node's `preferred_name` or `given_name + family_name`.
- `role` — denormalized from the KG for fast access during authorization checks. Kept in sync when the KG node's role property changes.
- `tier` — the contact's **capability tier**, an ordered gate on what actions and disclosures they can drive (see [Tier & Kind](#tier--kind) below). This is the primary authorization input; it replaced the older `status` + `trust_level` pair in migration 055.
- `kind` — the contact's **entity type** (person, organization, automated sender, agent, principal). A semantic facet, not an ordered gate; `automated` contacts opt out of CEO-escalation workflows.
- `kg_node_id` — links to the `kg_nodes` person node that holds structured name fields (`given_name`, `family_name`, `preferred_name`, `pronouns`, `title`), relationships, and temporal metadata.
- `notes` — CEO's freeform notes about the contact ("prefers text over email", "travels a lot in Q4").
- **Canonical attributes** (`preferred_name` … `birthday`) — 12 structured profile fields persisted directly on the contact row (see the dedicated section below).

#### Tier & Kind

Migration 055 (#945) replaced the legacy `status` (`provisional`/`confirmed`/`blocked`) and per-contact `trust_level` (`low`/`medium`/`high`) columns with a single ordered **tier** plus a semantic **kind** facet. The legacy columns were physically dropped in migration 059 (#955); all authorization and disclosure gates now key on `tier`.

**`tier`** — an ordered capability gate (lowest to highest):

| Tier | Meaning | Capability |
|---|---|---|
| `blocked` | Explicitly denied | No permissions; messages may be ignored |
| `unknown` | Unrecognized / auto-created on first contact | Read-only; no consequential actions, no principal-context disclosure |
| `known` | Recognized correspondent | Routine actions; low-sensitivity disclosure |
| `trusted` | Elevated by the CEO or a grant | Elevated actions and disclosure |
| `principal` | The CEO themselves (structural) | Full authority |

Tier comparisons always use `meetsMinimumTier(tier, floor)` — never enumerate specific tiers. New contacts are created at `tier='unknown'` and elevate over time (see [Auto-Elevation](#auto-elevation)). `createContact` rejects `tier ∈ {trusted, principal}` — grants and the structural principal are elevated *after* create, never minted in one call.

**`kind`** — the entity type, independent of tier:

| Kind | Meaning |
|---|---|
| `person` | An individual human (default) |
| `organization` | A company/team node (business-domain senders route here rather than minting a person) |
| `automated` | Noreply/newsletter/bulk sender; opts out of CEO-escalation workflows (#953) |
| `principal` | The structural CEO contact (immutable) |
| `agent` | A Curia agent's own contact identity |

`tier='principal'` and `kind='principal'`/`kind='agent'` are **structural** — `mergeContacts` refuses to delete or downgrade a structural contact, so a `blocked` duplicate can never lock out the principal.

### contact_channel_identities

```sql
CREATE TABLE contact_channel_identities (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id          UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel             TEXT NOT NULL,
  channel_identifier  TEXT NOT NULL,
  label               TEXT,
  verified            BOOLEAN NOT NULL DEFAULT false,
  verified_at         TIMESTAMPTZ,
  source              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active',  -- active | defunct | bounced (migration 036)
  -- The row a `derived` identity was copied from; only derived rows set it (migration 116).
  derived_from_identity_id UUID REFERENCES contact_channel_identities(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE(channel, channel_identifier),
  CHECK (derived_from_identity_id IS NULL OR source = 'derived')
);

-- UNIQUE constraint above creates an implicit index on (channel, channel_identifier)
CREATE INDEX idx_cci_contact ON contact_channel_identities (contact_id);
```

- One contact can have **multiple identifiers per channel** (work email + personal email, work phone + personal phone). Each is a separate row.
- The `UNIQUE(channel, channel_identifier)` constraint prevents two *different* contacts from claiming the same identifier, but allows one contact to have many identifiers on the same channel.
- `label` — optional tag like `"work"`, `"personal"`, `"assistant"` for context.
- `verified` — binary: the CEO has confirmed this identity link, or they haven't. There is no intermediate confidence level. Unverified identities are treated as unknown senders for action gating.
- `source` — how this identity was established:

| Source | Meaning | Verified? |
|---|---|---|
| `ceo_stated` | CEO explicitly provided the identifier, through the console or setup ("Jenna's email is jenna@acme.com") | Yes |
| `agent_stated` | An agent entered the identifier with contact-create or contact-link-identity, after the duplicate check and the provenance check before the write (#2041, #2061, ADR-047) | Yes; an identifier with no source is refused, not stored |
| `agent_called` | ceo-inbox registered a sender it read from the principal's mail, with contact-register (#2061, ADR-047) | Only when the identifier occurs in a message a person sent, a source-tool result (in practice the mail it was read from), or a write the principal approved; otherwise stored unverified, and verified later when an agent re-states it with a source (contact-register or contact-link-identity, #2498) |
| `email_participant` | Extracted from To/CC on an email the CEO sent or was part of. Also the To of an `email-reply` or adapter reply copied from a From header, and only when that address is not an owned mailbox, the receiving provider's Authentication-Results header shows SPF, DKIM, and DMARC pass (a sender-supplied header does not count), and the duplicate check is clear (#2071, ADR-047) | Yes |
| `signal_participant` | Extracted from a Signal sender (E.164) on inbound | Yes |
| `slack_participant` | Extracted from a Slack user id (`U…`) on inbound DM/@mention/thread/reaction | Yes |
| `sms_participant` | Extracted from an SMS sender (E.164) on inbound Telnyx webhook | No (spoofable From; ADR-036) |
| `crm_import` | Pulled from the CEO's CRM during an action | Yes |
| `calendar_attendee` | Extracted from a calendar event | Yes |
| `self_claimed` | The sender identified themselves ("Hi, it's Jenna") | No |
| `outbound_recipient` | First-time recipient of a send, recorded by the outbound gateway after delivery when the caller does not name another source: an address an agent typed into a raw send before #2041, a send-draft to an address with no contact, or an `email-reply` whose From failed the auth, ownership, or duplicate check. A later reply that passes those checks verifies this identity in place and keeps this source (ADR-047, #2071) | No; verified when the principal confirms it, an agent re-states it (after the duplicate check), or a later authenticated reply meets the `email-reply` bar |
| `derived` | A phone-family row (`phone`, `sms`, `signal`) copied from a verified, active E.164 identity on another phone-family channel of the same contact, by `contact-link-identity` or a send skill's recipient resolver. `derived_from_identity_id` names the source row. Marking the source `defunct` marks its derived rows `defunct`, and reactivating it brings them back; `bounced` stays per-row. Never written for a structural contact (ADR-047, #2447) | Yes |

CEO statements, email participants, and authoritative external sources (CRM, calendar) are verified on creation — they represent the CEO's own data and actions. An identifier an agent enters (`agent_stated`, `agent_called`) is verified only when it occurs in text the model did not write: a message a person sent in the conversation, or a result of a tool whose manifest sets `provenance_source` (a web page, a document, a mail listing). A write the principal approved also counts, since the approval showed them the identifier. An unsourced typo is never verified. Agent-stated identities also pass the duplicate check first; see ADR-047. Agents cannot change the principal's identities. Self-claimed identities require explicit CEO confirmation before `verified` flips to `true`. SMS participant identities also start unverified because carrier From can be spoofed; link a verified `sms` identity on the principal for Gate C (distinct from CRM `phone`).

### contact_auth_overrides

```sql
CREATE TABLE contact_auth_overrides (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id      UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  permission      TEXT NOT NULL,
  granted         BOOLEAN NOT NULL,
  granted_by      TEXT NOT NULL DEFAULT 'ceo',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at      TIMESTAMPTZ,

  UNIQUE(contact_id, permission)
);

CREATE INDEX idx_cao_contact_perm ON contact_auth_overrides (contact_id, permission)
  WHERE revoked_at IS NULL;
```

- `granted: true` — explicitly grants a permission beyond the role's defaults.
- `granted: false` — explicitly denies a permission that the role's defaults would allow.
- `revoked_at` — soft-delete timestamp. When an override is revoked, the row is preserved with `revoked_at` set for audit history. Only rows with `revoked_at IS NULL` are active.
- `UNIQUE(contact_id, permission)` — prevents contradictory overrides for the same contact and permission. Updating an override upserts the existing row.
- Overrides always win over role defaults.

---

## Canonical Attributes

Historically everything the system "knew" about a person lived as `kg_nodes` of
`type='fact'`, surfaced as confidence-scored bullet points. That invited two failures:
agents **hallucinated** values (calendar IDs, addresses) when the fact list was thin, and
specialists (calendar, email composition, research) each re-parsed fact bullets for the
same handful of attributes. v0.33 promotes 12 commonly-needed attributes to first-class,
nullable `TEXT` columns on the `contacts` row (migration `048_add_contact_canonical_attributes.sql`).

| Column | Notes |
|---|---|
| `preferred_name` | Short/familiar form; falls back to `display_name`. |
| `title` | Current job title. |
| `organization` | Current employer (free-text). |
| `primary_email` | Lowercased; app-layer validated against `contact_channel_identities`. DB CHECK enforces email format. |
| `primary_phone` | E.164 (`^\+[1-9][0-9]{6,14}$`). |
| `timezone` | IANA tz string (e.g. `America/New_York`). |
| `locale` | BCP 47 (e.g. `en-US`). |
| `location` | City/region (free-text). |
| `pronouns` | Free-text. |
| `linkedin_url` | Must start with `http(s)://`. |
| `bio` | Short narrative, ≤ 500 chars. |
| `birthday` | `YYYY-MM-DD`, or `--MM-DD` when the year is omitted. |

### Writing canonical attributes

There are three write paths, all converging on `ContactService`:

1. **`contact-update` skill** — the direct path for an agent to set canonical attributes
   (`action_risk: low`). Pinned to coordinator, ceo-inbox, research-analyst, and contacts.
   Normalizes phone numbers to E.164.
2. **Redirected fact writes** — `memory-store` and `extract-facts` detect a write whose
   attribute key maps to a canonical field (the `canonical-attribute-guard`,
   whitespace-trimmed) and redirect it to `ContactService` instead of creating a KG fact
   node. The skill result reports a `redirected` counter and a `redirected_to_contact`
   action with the `contact_id`. **New KG fact writes for these attributes are stopped** —
   the column is the single source of truth.
3. **One-time backfill** — `scripts/backfill-contact-attributes.ts`
   (`npm run backfill:contact-attributes`) populates the columns from existing KG facts via
   a 3-hop join with per-column highest-confidence tiebreaking. Safe to re-run (only touches
   NULL columns).

### Reading canonical attributes: entity-context

`EntityContext.contact` exposes all 12 fields as structured values (see
[spec 11 — Entity Context Enrichment](11-entity-context-enrichment.md)), so an agent reads
a typed field rather than reasoning over a scored fact list — including
`contact.primaryEmail` and `contact.preferredName` for outbound address and salutation.
Rich, non-canonical knowledge about a person (relationships, history, preferences)
continues to live in the knowledge graph.

---

## Contact Resolution

The contact resolver runs in the **dispatch layer**, on every inbound message, *before* the Coordinator sees it. Resolution is deterministic — a simple indexed DB query, no LLM involved.

### Inbound Sender Resolution

```
Inbound message arrives
  channel: "signal", sender_id: "+15550001111"
        │
        ▼
  SELECT c.id, c.display_name, c.role, c.kg_node_id, cci.verified
  FROM contact_channel_identities cci
  JOIN contacts c ON c.id = cci.contact_id
  WHERE cci.channel = $1 AND cci.channel_identifier = $2
        │
    ┌───┴────┐
    │ Match? │
    ▼        ▼
   YES      NO → Tag as unknown_sender, apply channel policy
    │
    ▼
  Is cci.verified = true?
    │
  ┌─┴──┐
  YES   NO → Tag as unverified_sender, treat as unknown for action gating
  │
  ▼
  Enrich InboundMessage with:
    contact_id, display_name, role, kg_node_id, verification_status
```

The enriched message is what the Coordinator receives. Instead of "Signal number +15550001111 sent a message," the Coordinator sees "Jenna Torres (CFO, verified) sent a message."

### Participant Extraction

When the CEO sends a message that involves other people (email with To/CC recipients, mentions in conversation), the Coordinator extracts participants and runs them through the resolver:

1. **Email headers** — To and CC addresses are extracted by the email channel adapter and included in `InboundMessage.metadata.participants`.
2. **Conversation mentions** — the Coordinator extracts named entities from the CEO's messages during normal processing.
3. **Calendar/CRM lookups** — when an action requires contacting someone, the Coordinator queries external sources and resolves or creates contacts from the results.

For each extracted participant:
- If a matching contact exists → use it (and enrich with any new channel identifiers)
- If no match → create a new contact with the available information

---

## Identity Establishment

Contacts are built up incrementally through three paths. The CEO doesn't need to provide everything at once.

### Path 1: Proactive (CEO mentions someone)

The CEO mentions a person in conversation. The Coordinator extracts entities and creates or updates the contact.

**Full identifier provided:**
> CEO: "Jenna Torres is my CFO. Her email is jenna@acme.com and she's on Signal at +15550001111."

→ Creates KG person node, contact record, and two verified channel identities (source: `agent_stated`, after the duplicate check; both identifiers occur in the CEO's message, so the provenance check passes; ADR-047).

**Partial mention (no identifiers):**
> CEO: "My CFO Jenna attends all board meetings."

→ Creates KG person node and contact record with role "CFO", but no channel identities yet. Identifiers get attached later through reactive matching or additional CEO statements.

### Path 2: Reactive (unknown sender arrives)

An unknown sender messages on a channel. Under the default `allow` policy the message routes to the coordinator in low-trust mode; identification happens in conversation, not via a hold queue.

**Flow:**
1. Contact resolver finds no match for `(channel, sender_id)`
2. Per-channel unknown sender policy applies (see [Unknown Sender Policy](#unknown-sender-policy)): `allow` auto-creates a `tier='unknown'` contact and routes to the coordinator; `ignore` drops the message
3. The coordinator (or the CEO) identifies the sender. Their identity is already on the auto-created contact: a new person's details go on that contact, and an existing contact is merged with it (`contact-merge`; into the principal, only in the console)
4. Subsequent messages from that sender resolve to the now-known contact; the CEO can elevate the tier with `contact-set-tier`

### Path 3: External Source (CRM, calendar, address book)

The Coordinator needs to contact someone for an action (e.g., "let my 2pm meeting know I'm running late"). It queries external authoritative sources to find contact information.

**Flow:**
1. Coordinator looks up the meeting via calendar skill → finds attendee "Sarah Chen, sarah.chen@acme.com"
2. Resolver checks if sarah.chen@acme.com is a known contact
3. If not → creates contact from CRM/calendar data (source: `calendar_attendee` or `crm_import`, verified: `true`)
4. If the action requires a channel the contact doesn't have (e.g., need phone number for SMS) → queries additional sources (CRM) to enrich

External authoritative sources are the CEO's own systems. Identities from these sources are treated as verified because the CEO trusts their own CRM and calendar.

---

## Principal Contact Resolution

The **principal** is the human Curia is built to serve — the CEO, founder, or operator the deployment belongs to. Exactly one contact is designated as the principal per deployment. Agents that need to send messages to, look up calendars for, or otherwise act on behalf of the principal resolve that contact via a single platform-managed handle, rather than each agent re-discovering "who is the CEO?" on every cron tick.

### Bootstrap-time materialization

The principal contact is created on the console Setup page's "Who it's for" step (`POST /api/setup/principal`, which also takes pronouns; `GET` returns the contact id; [spec 18](18-onboarding.md)) and lives exclusively in the `contacts` table — there is no `CEO_PRIMARY_EMAIL` env var or YAML bootstrap path. `repairPrincipalMetadata` runs at every startup to fix any missing `tier='principal'` or `kind='principal'` flags on the principal row.

At startup, `contactService.findContactBySystemRole('principal')` is the single source of truth for resolving the principal's `contacts.id` (a UUID). All components that need to know who the principal is — the `PiiRedactor` bypass, CEO notifiers, the outbound filter, and the email adapter — read from the principal contact row rather than from config or env. The runtime caches the ID once; the principal's contact ID is immutable for a deployment, so bootstrap-time resolution is always correct — there is no per-turn refresh.

### Exposure to agents: `${principal_contact_id}`

Agent system prompts can reference `${principal_contact_id}` as a runtime template variable. The placeholder is interpolated by `interpolateRuntimeContext()` in `src/agents/loader.ts` when the agent's prompt is materialized, alongside the existing `${agent_contact_id}` (the agent's own identity).

Both placeholders are **opt-in**: only agents that reference the placeholder pay the prompt-bytes cost. Agents that don't need to reach the principal — research-analyst, expense-tracker on receipts, etc. — simply don't reference it and the platform doesn't expand their attack surface with addresses they don't need.

If `findContactBySystemRole('principal')` returns nothing (fresh deployment, before bootstrap), the placeholder resolves to an empty string and a one-time warning is logged. The same defense-in-depth UUID-format check used for `${agent_contact_id}` applies — any non-UUID value resolves to an empty string, so a future change to the ID source can't accidentally inject arbitrary text into the system prompt.

### What is injected and what is fetched on demand

Four distinct things, with four distinct rules:

1. **The principal's `contacts.id`** — resolved once at bootstrap and cached. Exposed to agents as the opt-in `${principal_contact_id}` placeholder (above).
2. **The principal's verified channel identities** (email, phone, Signal, loaded from `contact_channel_identities` at startup) — rendered into **every** agent's system prompt on each task as `### Principal Contact Details`, inside a `## Who you serve` section near the top of the system string, ahead of the YAML body (`principalIdentities` in `src/agents/runtime.ts`, wired in `src/index.ts`; #786, #1950, coordinator prompt trim PR 11). The section first defines "the principal" as the person the agent works for. The block states that the list is complete: an address that is not listed is not the principal's. Each identity's `label` is shown when set. The email that matches `contacts.primary_email` is listed on its own under "Primary email", apart from the other addresses; a `primary_email` that matches no listed identity is not shown, and the identity refresh logs a warning. With no verified active identities the block is omitted rather than rendered empty; `## Who you serve` then carries the profile alone, and is omitted only when there is no profile either. It is injected universally, alongside the principal's profile (item 3) — see the note in the next section.
3. **The principal's profile** — display name, `preferred_name`, `title` and `pronouns`, read from the principal's `contacts` row with the identities (`readPrincipalIdentitySnapshot`) and kept in the shared `principalProfile` holder (`PrincipalProfileRef`). It is rendered into every agent's prompt as `### Principal Profile`, inside `## Who you serve`, ahead of the contact details (`formatPrincipalProfileBlock` in `src/agents/principal-contact-block.ts`; #2226). Values are untrusted: control characters become spaces, whitespace collapses, each value is cut at 80 characters and rendered in quotes. The name line adds *goes by* only when the preferred name differs from the display name; nothing else in the prompt carries the principal's name. **When `pronouns` is unset the block says "not set"**, and an always-on rule tells the agent to use the pronouns on file for anyone, the principal included, and otherwise the name or they/them, never a guess from the name; agents were otherwise guessing "he" in emails to third parties. Unlike the identities, the profile renders even when the principal has no verified identity. A write to `preferred_name`, `title`, `pronouns` or the display name triggers the same refresh as an identity change, through `ContactService.updateContactFields` (`PRINCIPAL_PROMPT_FIELDS`) or the console's `PATCH /api/contacts/:id`, so a profile fact the principal states in chat shows from the next turn. To save one, an agent calls `contact-update` with `contact_id: "principal"`: the reserved alias resolves to the principal's contact server-side (as in the send skills, ADR-047), so the UUID handle stays opt-in. The console's Setup page asks for the pronouns (Who it's for, #2358), onboarding confirms them with the principal, and the console's Contacts page edits all three.
4. **Everything else** — calendar IDs, `timezone`, and the other canonical/mutable [contact attributes](#canonical-attributes) — is **not** injected. It can change within a deployment lifetime, so an agent that needs it calls `entity-context` with `${principal_contact_id}` at the start of its run. As of v0.33 the canonical attributes come back as structured fields on `EntityContext.contact` rather than confidence-scored KG facts, so the agent reads a typed value instead of reasoning over a fact list. This keeps the live values fresh and consolidates "how do I reach the principal and what do I know about them?" into a single skill call per run.

### Why the contact-ID *handle* is opt-in

The `${principal_contact_id}` placeholder (the UUID handle, item 1 above) is deliberately **not** auto-injected into every agent prompt. Two reasons:

1. **Attack surface.** Agents that have no business resolving the principal's calendar or attributes (specialist agents like research-analyst that should report through the coordinator) are not handed a key to do so. The opt-in pattern keeps the surface narrow.
2. **Consistency.** The same opt-in pattern is established for `${agent_contact_id}`. Two handles with two different injection rules would be confusing.

This is distinct from the `### Principal Contact Details` block (item 2 above), which **is** injected universally. The split is deliberate: the *reach-the-principal* channel identities are injected everywhere because hallucinated addresses are a correctness-and-safety problem the `Reaching the principal` convention alone did not prevent (#786), whereas the *contact-ID handle* that unlocks calendar lookups and arbitrary attribute reads stays opt-in to keep each agent's capability surface minimal.

### Sending to the principal and other contacts (#2033)

Send skills (`email-send`, `signal-send`, `sms-send`, `slack-send`) take a contact reference, not an address: a contact UUID, or the reserved alias `principal`. The address comes from that contact's verified, active identities on the skill's channel (the primary when it is one of them, otherwise the oldest). An optional `#label` hint on the reference (`principal#personal`, or a contact ID followed by `#work`, including each `cc` entry) selects that labelled identity when the hint identifies exactly one. A hint that matches none or more than one sends nothing, as does a hint when several addresses are unlabelled; a single unlabelled address still sends. A reference that matches no contact, or a contact with no verified identity on the channel, fails closed. See [ADR-047](../adr/047-send-skills-address-recipients-by-reference.md).

The alias stays within the split above. It resolves only to the verified identities the `### Principal Contact Details` block already shows every agent, and the block tells agents to pass `principal` instead of typing an address. The contact-ID handle stays opt-in. For anyone else, the handle is the contact UUID from `<resolved_entities>` or the contacts specialist.

There is no raw-address path (#2041). Someone with no contact record is added first with `contact-create`, which refuses an address another contact holds and lists contacts that may be the same person until the agent names them in `distinct_from`. The send skills then take the returned contact ID. `email-draft-save` takes a reference too.

### Operating on the principal's calendar (#1217)

Calendar actions are performed **as the CEO**, not as a shared office identity. The calendar
router sends each call through one of the principal's own mailboxes (their Nylas grants, the
registry of #2475) rather than a generic coordinator grant, so RSVPs and event writes originate
from the principal's own account (this fixes the Nylas `omittedAttendeesSpecified` RSVP failure
that arose when acting under the wrong grant). The binding **fails closed**: with no principal
mailbox connected, calendar operations error (`no_mailbox`) rather than silently falling back to
a non-principal grant. Grants are read per call, so a mailbox added or a grant replaced applies
without a restart.

---

## Unknown Sender Policy

When an inbound message can't be matched to any contact, the system applies a per-channel **unknown-sender policy**. As of #947 there are only two policies — `allow` (the default) and `ignore` — and the old hold-and-notify / held-message machinery has been fully removed (`HeldMessageService`, the `held-messages-*` skills, and the `held_messages` table were all deleted; #947, #955).

Policy and channel trust are configured per channel in `config/channel-trust.yaml`:

```yaml
# config/channel-trust.yaml
channels:
  cli:    { trust: high,   unknown_sender: allow }
  web:    { trust: high,   unknown_sender: allow }   # short-circuited to the CEO contact
  signal: { trust: high,   unknown_sender: allow }
  http:   { trust: medium, unknown_sender: ignore }
  email:  { trust: low,    unknown_sender: allow }
```

- **`allow`** — the sender is auto-created as a `tier='unknown'` contact and the message routes **directly to the coordinator in low-trust mode**. The coordinator may reply or ask a clarifying question, but may not take actions, may not share principal context, and must not reveal the restriction (see [02-agent-system.md](02-agent-system.md)). There is no holding step — the message is handled in real time.
- **`ignore`** — the message is silently dropped with no rejection notice to the sender.

When the dispatcher cannot resolve a sender at all (e.g. the channel layer skipped contact creation), it stamps the originator with `tier='unknown'` anyway, so the downstream action gate ([Gate C](#layer-4-action-gate-gate-c)) can treat an unresolved sender as an outsider and escalate (#1059).

**Automated senders.** Before routing, `classifyEmailSender()` (#953) inspects the sender for noreply/newsletter/bulk patterns. A match marks the contact `kind='automated'`; the ceo-inbox agent then defaults such senders to *Cleared* and escalates to the CEO only on an actionable signal. The `contact-list` skill excludes `automated` (and `agent`) contacts from its default view.

Once the coordinator (or the CEO) identifies an unknown sender, the channel identity is linked to a real contact and the sender can be elevated with `contact-set-tier` ("treat Dana as trusted").

---

## Authorization Model

Authorization is evaluated through a layered stack: per-contact overrides take precedence over role defaults, channel trust gates by sensitivity, and a contact-tier action gate (Gate C) governs whether the *initiating* contact is trusted enough to drive a consequential action at all.

### Layer 1: Role Defaults (Config)

Each role has default permissions and default denials, defined in YAML configuration:

```yaml
# config/role-defaults.yaml
roles:
  cfo:
    description: "Chief Financial Officer"
    default_permissions:
      - view_financial_reports
      - view_board_materials
      - request_action_items
      - schedule_meetings
    default_deny:
      - send_on_behalf
      - see_personal_calendar

  board_member:
    description: "Board of Directors member"
    default_permissions:
      - view_board_materials
      - request_meeting_notes
    default_deny:
      - view_financial_reports
      - access_internal_docs

  direct_report:
    description: "Direct report to CEO"
    default_permissions:
      - schedule_meetings
      - request_action_items
    default_deny:
      - view_board_materials
      - view_financial_reports

  advisor:
    description: "External advisor (legal, financial, strategic)"
    default_permissions:
      - schedule_meetings
    default_deny:
      - access_internal_docs
      - send_on_behalf

  investor:
    description: "Investor or board observer"
    default_permissions:
      - view_board_materials
      - request_meeting_notes
    default_deny:
      - view_financial_reports
      - access_internal_docs

  spouse:
    description: "Spouse or life partner"
    default_permissions:
      - see_personal_calendar
      - book_travel
      - manage_personal_appointments
    default_deny:
      - view_financial_reports
      - access_internal_docs

  family_member:
    description: "Family member"
    default_permissions:
      - see_personal_calendar
    default_deny:
      - "*"

  unknown:
    description: "Fallback for contacts with no assigned role"
    default_permissions: []
    default_deny:
      - "*"
```

Roles are **open-ended** — the CEO can create new roles at any time by assigning a role name the system hasn't seen before. When the Coordinator encounters an unknown role, it falls back to `unknown` defaults and asks the CEO what permissions are appropriate. The CEO can either define permissions ad-hoc (stored as per-contact overrides) or create a reusable role entry.

### Layer 2: Per-Contact Overrides (DB)

Stored in `contact_auth_overrides`. Explicit grants and denials that override role defaults:

- CEO says "Jenna can send emails on my behalf" → grant `send_on_behalf` for Jenna
- CEO says "Don't let board members see the Q3 financials yet" → the Coordinator creates individual `view_financial_reports` deny overrides for each current contact with role `board_member`. Note: future contacts assigned the `board_member` role will not inherit these overrides — the Coordinator should mention this to the CEO and offer to update role defaults instead if the restriction is meant to be permanent.

### Layer 3: Channel Trust

Even if a contact's role and overrides permit an action, the originating channel's trust level must be sufficient. This uses the trust thresholds from [06-audit-and-security.md](06-audit-and-security.md#trust-gated-actions) (`security.trust_thresholds`: information queries 0.2, scheduling 0.3, data export and financial 0.8), checked against the message's `messageTrustScore`, of which the channel's trust level is one input.

For the principal the test is not the score but whether the channel authenticated this message (GHSA-p49r-jqh2-v668): a message matching the principal's address over SMS, or email that fails SPF/DKIM/DMARC or SPF alignment, keeps the principal's identity but not their authority, and what needs that authority is confirmed on a verified channel ([06](06-audit-and-security.md#per-channel-authentication), [14](14-autonomy-engine.md#unverified-principal-requests)).

When an action's trust requirement exceeds the channel's trust level, the Coordinator escalates: "Jenna asked for the Q3 financials via email. For security, I need her to confirm via Signal."

### Layer 4: Action Gate (Gate C)

Role, overrides, and channel trust gate *what a contact may ask for*. **Gate C** gates *whether a consequential action may proceed without the principal* — independent of role. Since #2159 the autonomy band decides, and the escalation judge reviews whether an outsider is steering Curia ([spec 14](14-autonomy-engine.md#band-gating-2159), [ADR-049](../adr/049-band-driven-autonomy.md)); the contact-tier veto described in earlier versions was removed in #2194. Gate C still uses the originator's `tier`, which the dispatcher stamps onto every `TaskOriginator` (#950).
- **Authorization Gate-1** (the deny-gate) now evaluates `meetsMinimumTier(tier, 'known')` instead of the legacy `status !== 'confirmed'` check. `unknown` and `blocked` contacts get zero permissions; this is behaviour-preserving under migration 055's mapping (`confirmed ⟺ tier ≥ known`) (#955).
- **Gate C** keeps two tier checks. A knowledge-graph write driven by an `unknown` or `blocked` sender escalates (#1290). The gate is **fail-closed**: an external originator with no resolved tier escalates rather than bypassing the gate (#1059). Everything else is band Gate C's call in the **execution layer**; sends go on to the gateway's band send review. The **dispatcher auto-reply relay** (`handleAgentResponse` → `outbound.message`) runs only the #1059 check (`decideRelayGateC`), so a blocked reply skill cannot divert onto an ungated send (#1733); the relayed reply then gets the gateway's band review. The relay uses `action: 'dispatcher-relay'`; approving that row re-invokes the `dispatcher-relay` skill to publish the withheld outbound.

### Auto-Elevation

Contacts created at `tier='unknown'` are promoted to `tier='known'` automatically, without a CEO confirmation step, via these signals (#951):

1. **Correspondence** — when Curia (or the CEO) sends an outbound message to an unknown contact, the outbound gateway elevates the contact to at least `'known'` before send. Mutual communication is sufficient grounds. A system notification (`sendNotification`, such as an operator notice) records no recipient at all, so it creates and elevates no contact ([ADR-068](../adr/068-operator-notices.md), #2710). The operator has a contact anyway: Setup, the console or the boot link creates or links it (tier `known` at least, email verified), the `operator` setting references it, and the dispatcher stamps `originator.operator` for that contact's messages (a verified identity, in a one-to-one conversation). Like the principal's, the operator's contact is not agent-managed: contact-link-identity, contact-set-identity-status, contact-unlink-identity and contact-merge refuse it (`contactAddressRefusal`), failing closed when the setting cannot be read.
2. **Domain / judgment** — a weekly LLM-judge scan and the dispatcher's scoring pipeline evaluate domain, relationship, and communication signals, elevating contacts that cross the confidence threshold. The dispatcher elevates an email sender this way only on `senderVerified` mail (SPF, DKIM and DMARC pass), since a forged From address would otherwise earn `known` (#2227).

   **Judgment elevation also needs a prior message and a contact record at least 24 hours old (#2500).** The dispatcher elevates by judgment only when at least one inbound message was counted before this one and the contact has been on record for 24 hours or more (`hasEarlierDayHistory` in `src/contacts/confidence-scorer.ts`). So neither the message that created the contact nor a burst of messages minutes after it can make a sender `known`. Someone who writes several times a day still elevates on the second day, because the day is measured from the contact's creation, not from the previous message. A contact created a day ago can therefore qualify on its second message, even one sent minutes after the first. When the history is missing or unreadable, the dispatcher does not elevate. Accepted limit: a contact created earlier without writing (a CC'd participant, a KG or `contact-create` record) counts from its creation.

   *Why:* #951 made elevation generous on the premise that `known` only unlocks light principal context and availability. That premise no longer holds: `known` is allowed `schedule_meetings`, and with default weights a `known` email sender's `messageTrustScore` is `0.6 × 0.4 + 0.4 × confidence − 0.2 × injectionRiskScore`. After one recent counted message and without other confidence boosts, confidence is about 0.2175, so the score is about 0.327 with no injection risk but about 0.277 at a risk score of 0.25, below the 0.30 scheduling threshold. The confidence threshold (0.20) cannot gate this on its own, because recency is worth 0.20 right after any message. `senderVerified` proves the mail came from the sending domain, not who the person is; on free webmail it says nothing about the person. Judgment rests on the sender's own messages only, so it needs a prior message and a record at least a day old, which one sitting cannot produce.

   Evidence from the principal is unaffected and still elevates on the first message. That covers a sender on the principal's own domain, or someone the principal has written to (the #2227 check of the principal's mailbox, reasons `principal-domain` and `principal-correspondence`). It also covers correspondence elevation and domain-validated organizations. Note that correspondence elevation (item 1) fires on any outbound send to an `unknown` contact, including Curia's own autonomous reply to that contact's first message; #2500 does not change it.
3. **One-shot backfill** — `scripts/rederive-contact-tiers.ts` (`rederive:contact-tiers`) recomputes confidence and elevates eligible `unknown` contacts historically. It applies the same `hasEarlierDayHistory` rule as of the contact's latest inbound message: at least two inbound messages, the latest a day or more after the contact was created (#2500).

4. **Onboarding deep dive** — the deep dive's contacts backfill (`src/onboarding/deep-dive/backfill.ts`) creates a two-way correspondent, someone the principal has written to in the scanned window, at `known` with their message counts seeded: the same principal-correspondence evidence #2227 elevates on. A recurring-meeting attendee the principal never wrote to is created at `unknown` (#2885). Only a message in the Sent folder counts as written by the principal: a From header is writable by anyone, so mail forged from the principal's address earns no one `known`. As with any `known` contact, mail forging such an address gets `known` handling. With a knowledge graph wired, the backfill also writes the scan's relationships: the principal `relates_to` each two-way correspondent (with the counts), `collaborates_with` recurring-meeting co-attendees, and each person is `member_of` their non-webmail organization.

This replaced the old daily provisional→confirmed promotion sweep (retired in #955). Elevation never raises a contact to `trusted`/`principal` automatically — those require an explicit CEO grant. The CEO can also set a tier directly with `contact-set-tier`, and a weekly `scan-grant-recommendations` job surfaces scheduling-access recommendations for CEO approve/decline (#952).

### Authorization Check Flow

```
Verified contact requests an action
        │
        ▼
  1. Check contact_auth_overrides FIRST
     → Explicit grant? → use it (skip role defaults)
     → Explicit denial? → use it (skip role defaults)
     → No override? → fall through to step 2
        │
        ▼
  2. Check role defaults
     → Is the action in default_permissions? → allowed
     → Is the action in default_deny? → denied
     → Not listed in either? → escalate to CEO
        │
        ▼
  3. Check channel trust level (final gate)
     → Channel trust >= action's trust requirement? → proceed
     → Channel trust < action's trust requirement? → escalate to CEO
        │
        ▼
  ALLOW / DENY / ESCALATE
```

### Permissions Registry

Permissions are semantic labels the Coordinator interprets — not hard-coded enum values checked in application code. A soft registry provides structure and sensitivity metadata:

```yaml
# config/permissions.yaml
permissions:
  view_financial_reports:
    description: "Access quarterly reports, P&L, budgets"
    sensitivity: high
  view_board_materials:
    description: "Access board decks, minutes, resolutions"
    sensitivity: high
  see_personal_calendar:
    description: "View personal/non-work calendar events"
    sensitivity: medium
  book_travel:
    description: "Book flights, hotels, and transportation"
    sensitivity: medium
  schedule_meetings:
    description: "Schedule or reschedule meetings on CEO's calendar"
    sensitivity: low
  request_action_items:
    description: "Request action items from meetings or tasks"
    sensitivity: low
  request_meeting_notes:
    description: "Request notes or minutes from meetings"
    sensitivity: low
  send_on_behalf:
    description: "Send messages or emails as the CEO"
    sensitivity: high
  access_internal_docs:
    description: "Access internal company documents"
    sensitivity: medium
  see_personal_calendar:
    description: "View personal (non-work) calendar"
    sensitivity: medium
  manage_personal_appointments:
    description: "Create, modify, or cancel personal appointments"
    sensitivity: medium
```

The `sensitivity` field maps directly to channel trust requirements: `high` sensitivity requires a `high` trust channel, `medium` requires `medium` or higher, `low` has no channel restriction. When the trust policy in [06-audit-and-security.md](06-audit-and-security.md#trust-gated-actions) defines an explicit rule for an action category, that rule takes precedence over the generic sensitivity mapping. New permissions can be added at any time — the Coordinator normalizes CEO requests to existing permission names when possible ("can she see my calendar?" → `see_personal_calendar`) and creates new entries when needed.

---

## Contact Management Skills

Contact operations are tools in three skill bundles, split so an agent loads only what the turn needs ([ADR-070](../adr/070-skills-load-on-demand.md), #2764). Sends to a contact by reference are in a fourth bundle, `messaging` (`signal-send`, `slack-send`, `sms-send`, `web-send`); `email-send` stays in `email`.

**`contacts`** — records and identities:

| Tool | Description |
|---|---|
| `contact-create` | Create a new contact (and optionally link to existing KG person node) |
| `contact-register` | Register a sender ceo-inbox read from the principal's mail (source `agent_called`) |
| `contact-link-identity` | Add a channel identity to an existing contact |
| `contact-unlink-identity` | Remove a channel identity from a contact |
| `contact-update` | Set canonical attributes (see *Writing canonical attributes*) |
| `contact-rename` | Change a contact's display name |
| `contact-set-role` | Set or change a contact's role |
| `contact-lookup` | Look up a contact by name, role, or channel identifier |
| `contact-list` | List contacts filtered by role, `tier`, or `kind`, with limit/offset. Default view excludes `automated` and `agent` contacts. Filtering is DB-level for performance. |

**`contact-trust`** — tiers and permissions:

| Tool | Description |
|---|---|
| `contact-set-tier` | Set a contact's `tier` directly ("treat Dana as trusted"); principal-auth guarded, rejects `tier='principal'`. |
| `contact-grant-permission` | Add a permission override (grant or deny). Refused while a pending grant recommendation covers the same contact and permission: that one is answered with `approve-grant-recommendation` |
| `contact-revoke-permission` | Remove a permission override |
| `scan-grant-recommendations` / `approve-grant-recommendation` / `decline-grant-recommendation` | The weekly scheduling-access recommendations (#952) |

**`contact-upkeep`** — duplicates and identity status:

| Tool | Description |
|---|---|
| `contact-find-duplicates` / `contact-dedup-exclude` | Find likely duplicates; mark a pair as distinct people (ADR-039) |
| `contact-merge` | Merge two contacts into one (channel identities, overrides, dedup exclusions, non-conflicting canonical attributes and all contact references always; KG memory fold is best-effort — on failure the merge stays committed and the secondary node is archived). See *Merging contacts*. |
| `contact-set-identity-status` | Mark an identity `active`, `defunct` or `bounced` |

All contact mutations are audit-logged. The Coordinator confirms changes with the CEO before writing:

> Coordinator: "I'll add Jenna's personal phone (+15550002222) to her contact. Confirmed?"
> CEO: "Yes"
> → `contact-link-identity` invoked

### Merging contacts

`ContactService.mergeContacts` folds a secondary contact into a primary in one transaction. Besides the primary's `displayName`, `role`, `notes` and `tier`, it:

- re-attaches the secondary's **channel identities** (exact duplicates, and case-insensitive email duplicates, are dropped), **auth overrides** and **dedup exclusions** (ADR-039);
- copies **non-conflicting canonical attributes**: any attribute that is null on the primary and set on the secondary (title, organization, timezone, locale, location, pronouns, and so on). A value set on both sides keeps the primary's;
- re-points every **contact reference** with `reattachContactReferences`, so none is cascade-deleted, nulled or left stale (#2233):
  - `contact_calendars` (moved rows are demoted from `is_primary` when the primary already has a primary calendar);
  - `grant_recommendations` (a permission the primary already has is dropped);
  - `conversation_resolved_entities`;
  - `tasks.waiting_on_contact_id`, `voice_sessions.caller_contact_id` and `working_memory.sender_contact_id`;
  - the `originator.contactId` field on `tasks`, `scheduled_jobs`, `bullpen_threads`, `secret_capture_tokens` and `pending_delegations`.

A structural contact (principal, agent) is never deleted or downgraded (see *Tier & Kind*). After the commit, the KG nodes are folded best-effort through `EntityMemory.mergeEntities`, and the `contact.merged` event is published.

**Node merge from the console.** Merging two KG nodes from the knowledge-graph explorer (spec 12, *Merging nodes*; [ADR-052](../adr/052-knowledge-graph-node-merge.md)) folds their contacts in the same transaction, by the survivor node's type:

- `person` survivor: all contacts on both nodes fold into **one** contact (the survivor's contact if it has one, otherwise the earliest absorbed contact, re-pointed to the survivor node). The other contacts are merged into it with the same shared helper and `reattachContactReferences` as above, and the user resolves any field or auth-override conflicts in the preview (title, organization, `primary_email`, `timezone`, `bio`, `birthday`, and so on; an auth-override conflict defaults to the side that denies). When the survivor node has no contact, every folded contact is a peer and nothing is prompted: the earliest-created contact wins each field, a deny beats a grant, and a `contacts_disagree` warning lists each case.
- `organization` survivor: absorbed contacts are re-pointed to the survivor node and become `kind='organization'`. They are not merged with each other, because several contacts can share one organization node (ADR-040).
- any other survivor type: refused when the absorbed node has contacts.

When the survivor is the principal's node, the absorbed contact's identities become principal identities and the user must acknowledge the transfer.

---

## Bus Events

New event types added to the bus:

```typescript
// contact.resolved — dispatch layer publishes when a sender is matched
type ContactResolvedEvent = {
  type: 'contact.resolved';
  contact_id: string;
  display_name: string;
  role: string | null;
  kg_node_id: string | null;
  verification_status: 'verified' | 'unverified';
  channel: string;
  channel_identifier: string;
};

// contact.unknown — dispatch layer publishes when a sender can't be matched
type ContactUnknownEvent = {
  type: 'contact.unknown';
  channel: string;
  senderId: string;
  channelTrustLevel: 'low' | 'medium' | 'high';
  messageTrustScore: number;          // computed trust score for the unknown sender's message
  routingDecision: 'allow' | 'ignore'; // mirrors the channel's unknown_sender policy
};
```

Both events are audit-logged before delivery (write-ahead, per [06-audit-and-security.md](06-audit-and-security.md)).

---

## Integration with Existing Specs

| Spec | Integration Point |
|---|---|
| **01 — Memory System** | Contact records link to KG person nodes via `kg_node_id`. Structured name fields (`given_name`, `family_name`, `preferred_name`) are KG node properties. The contact table is an index, not a duplicate of KG data. |
| **02 — Agent System** | Coordinator receives enriched messages with contact context. Role and permissions are included in the Coordinator's system prompt context for each conversation. Specialist agents never see external contact info directly. |
| **03 — Skills & Execution** | Contact management operations (`contact-create`, `contact-link-identity`, etc.) are tools in the `skills/contacts/`, `skills/contact-trust/` and `skills/contact-upkeep/` bundles. |
| **04 — Channels** | Channel adapters produce `InboundMessage` with `sender_id`. The contact resolver in the dispatch layer enriches this before routing to the Coordinator. Email adapter extracts To/CC participants into `metadata.participants`. |
| **05 — Error Recovery** | Contact resolution and authorization check failures are handled as `AgentError` types. If the contacts DB is unreachable, the resolver degrades gracefully: messages are tagged as `resolution_failed` and treated as unknown senders (safe default). Error budgets from spec 05 apply to contact management skills. |
| **06 — Audit & Security** | Every identity resolution is audit-logged. Failed resolution attempts are logged for security review. Authorization decisions (allow/deny/escalate) are audit-logged via the `authorization.decision` bus event (#1379) — the dispatcher emits after `AuthorizationService.evaluate` (Gate-1 + three-layer), the execution layer emits for Gate C on skills, and the dispatch layer also emits Gate C for the auto-reply relay (`action: 'dispatcher-relay'`, #1733); all flow to `audit_log` through the write-ahead bus hook. The per-channel sender allowlist from spec 04 is fully superseded by contact resolution once the contacts system is deployed — all channels use the contact resolver, and the old allowlist config is ignored. |
| **08 — Operations** | Contact tables added via migration. Role defaults and permissions registry added to `config/`. |

---

## Migration

Single migration file adds the three tables:

```
src/db/migrations/XXX_create_contacts.sql
```

The migration depends on `kg_nodes` existing (for the foreign key), so it must run after the knowledge graph migration.

---

## Security Considerations

- **No PII in logs** — contact display names and channel identifiers are audit-logged (they're operational data), but raw message content from unknown senders is redacted per [06-audit-and-security.md](06-audit-and-security.md#redaction).
- **Spoofing defense** — a spoofed email From header might match a known contact's email, but the email channel's low trust level prevents consequential actions. The Coordinator will ask for Signal/CLI confirmation before acting on sensitive requests from email. A spoofed From or SMS caller id that matches the **principal** resolves to the principal's contact but carries no principal authority: only Signal, Slack, the web console, the local CLI, a voice session that authenticated the caller, and email passing SPF, DKIM and DMARC with SPF aligned to the From domain do (GHSA-p49r-jqh2-v668; [06](06-audit-and-security.md#per-channel-authentication)).
- **Impersonation on new channels** — someone claiming to be a known contact on a new channel identity is `self_claimed` (unverified) until the CEO confirms. The Coordinator never auto-promotes self-claimed identities.
- **Auto-elevation of unknown contacts** — contacts created at `tier='unknown'` are elevated to `tier='known'` through correspondence (the outbound gateway bumps the tier on send), domain/judgment signals (a weekly LLM-judge scan plus the dispatcher scoring pipeline), and a one-shot `rederive:contact-tiers` backfill (#951). Elevation never reaches `trusted`/`principal` automatically — those require an explicit CEO grant. This replaced the old provisional→confirmed promotion sweep and `contact-register`'s former auto-promotion (#955); the skill itself remains, for ceo-inbox's sender registration (see the source table above). Self-claimed channel identities are still never auto-verified — elevation acts on the contact's tier, not on identity verification.
- **Contact deletion** — removing a contact also cascades to channel identities and auth overrides (ON DELETE CASCADE). The KG person node is not deleted — it retains historical facts even if the contact record is removed.
- **Allowlist supersession** — once the contact system is deployed, it fully replaces the per-channel sender allowlist from [04-channels.md](04-channels.md#sender-allowlists). All channels use the contact resolver pipeline. Unknown senders follow the unknown sender policy defined in this spec. The old allowlist configuration is ignored. Specs 04 and 06 should be updated to mark the allowlist as deprecated.

---

## Known Deficiencies

_(none currently — authorization decision audit logging shipped in #1379)_
