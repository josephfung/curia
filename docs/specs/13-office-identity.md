# 13 — Office Identity

**Date:** 2026-04-04 (revised 2026-05)
**Status:** Draft

> **Revision (May 2026, #771):** The original design loaded identity from
> `config/office-identity.yaml` with a chokidar file watcher. Both have been
> removed. The sections below have been updated to describe the current
> DB-first flow; the source of truth is now `src/identity/defaults.ts` for
> the seed and the `office_identity_*` tables for everything after.

## Overview

Curia represents a single "Office of the CEO." All external communication flows through one unified persona — the Coordinator. The goal of this spec is to define how that persona is configured, stored, and enforced.

The key principle:

> **Character is a property of the office, not of each agent.**

The office has one writing voice, and every agent that writes outward uses it (#2143). The spoken voice is separate: it is chosen under Behaviour → Spoken voice and applies to the next call (#2470). The
coordinator gets the identity block as who it is; every other agent gets the same contract
in writes-as mode (see [Specialists](#specialists)), because its own YAML already says what
it is. Until #2143, specialist agents had no identity block at all, and messages they wrote
to the principal or to third parties carried no tone, length or standing preferences.

---

## Design Principles

1. **One source of truth** — identity lives in a single config, not scattered across agent files
2. **Instance-level config** — office identity is about the deployment, not the coordinator agent specifically; it belongs alongside other instance config, not inside an agent definition
3. **Mutable at runtime** — identity can be changed from the Setup page or console Settings without a restart; changes take effect on the next coordinator turn
4. **Auditable** — every identity change is versioned and logged; drift is visible
5. **Constraints are hard** — the `constraints` block overrides everything else; no overlay or update may bypass it

---

## What Belongs Here vs. Elsewhere

| Concern | Lives in |
|---------|----------|
| Assistant name, title, tone | `src/identity/defaults.ts` (seed) + `office_identity_*` DB tables (authoritative) — this spec |
| Principal's writing style (how the principal writes) | The pinned document `/shared/principal/writing-style.md` (ADR-071) — see [Writing-voice learning](#writing-voice-learning) below |
| Coordinator routing, delegation, skills | `agents/coordinator.yaml` |
| Channel trust, permissions | `config/channel-trust.yaml`, `config/permissions.yaml` |
| Per-agent task behavior | agent's own `system_prompt` |
| Channel-specific tone adjustments | Future extension (see below) |

---

## Config Schema

The seed values live in `src/identity/defaults.ts` as a TypeScript constant
(`DEFAULT_OFFICE_IDENTITY: OfficeIdentity`). On first boot they are written to
the `office_identity_versions` table with `changed_by='system_default'`. All
subsequent edits go through `PUT /api/identity` (the Setup page or console Settings) and supersede
the seed. To change the defaults, edit `defaults.ts` and ship a new release;
running deployments are unaffected (they already have a DB row).

The runtime shape is defined by the `OfficeIdentity` interface in
`src/identity/types.ts` — see [OfficeIdentityService](#officeidentityservice)
below.

### Field reference

| Field | Type | Purpose |
|-------|------|---------|
| `assistant.name` | string | External-facing name used in all outbound communication |
| `assistant.title` | string | Role title used in email signatures and introductions |
| `assistant.email_signature` | multiline string | Full email sign-off block. The outbound gateway adds it below every email it sends or drafts, except system notifications and mail from the principal's own mailbox; empty means name and title (prompt trim PR 6), which the console shows in the empty field. It is the only signature block: the email tools tell the model it may end with a closing and first name (the closing is its own choice) but never a full name, title or signature block, and the gateway never edits the body, skipping the signature only when the body already ends with the same words, ignoring the `--` line, emphasis and emoji (#2554). The seed signature, and the one Setup's name step proposes from the chosen first name, end the name line with 🤖 so recipients see they are writing to an assistant (#2863) |
| `tone.style` | string (1–800 chars) | How the assistant sounds, in the operator's words, usually started from a console template that ends in an example line (`Sounds like: "…"`). Rendered verbatim (#2143) |
| `tone.verbosity` | integer 0–100 | The Detail slider. 0 = tersest, 100 = most thorough; `compileSystemPromptBlock()` translates it to length guidance |
| `behavioral_preferences` | string[] | Ordered list of standing preferences compiled into the system prompt |
| `constraints` | string[] | Hard rules placed before all other identity content; cannot be overridden |

**Removed in #2143:** `tone.baseline` (1–3 tone words), `tone.directness` and
`decision_style`. Tone words gave the model nothing to imitate; directness became the
written style plus a fixed honesty line; decision style duplicated the autonomy level
(spec 14), which owns act-vs-ask. `PUT /api/identity` rejects all three by name.

---

## Database Schema

The DB is the authoritative source for identity. It also keeps a full version
history of every change for audit and drift detection.

```sql
-- Full version history of every identity change.
CREATE TABLE office_identity_versions (
  id          SERIAL PRIMARY KEY,
  version     INTEGER NOT NULL,           -- monotonically increasing
  config      JSONB NOT NULL,             -- full office_identity config at time of change
  changed_by  TEXT NOT NULL,              -- 'system_default' | 'wizard' | 'api' | 'working_style' | 'tool' | 'file_load' (legacy)
  note        TEXT,                       -- optional human-readable reason for change
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Single-row table pointing to the active version.
-- The singleton constraint ensures only one row can exist.
CREATE TABLE office_identity_current (
  singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
  version_id  INTEGER NOT NULL REFERENCES office_identity_versions(id),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);
```

**Legacy rows.** Rows written before #2143 still hold the removed fields. Every read of a
stored config (load, reload, `history()`, the audit diff) goes through
`normalizeIdentity()` (`src/identity/normalize.ts`): a row with no `tone.style` gets one
built from its tone words and directness ("Candid, warm and direct. State positions
plainly; avoid softening language."), or the default style when it had no words, and the
legacy keys are always dropped. Nothing is written back; the next save persists the new
shape.

**Load precedence at startup:**

1. If `office_identity_current` exists → load from DB.
2. If no DB record → seed `DEFAULT_OFFICE_IDENTITY` from `src/identity/defaults.ts` as
   version 1 with `changed_by='system_default'`, then load.

`'file_load'` is a legacy `changed_by` value preserved for compatibility with
pre-existing rows from the YAML-file era; it is not produced by new boots.
The `isIdentityConfigured` query at `src/channels/http/routes/identity.ts`
treats `'system_default'` and `'file_load'` identically — only `'wizard'` (the
Setup page's Curia's name step) or `'api'` count as "configured by the operator."
`'working_style'` is the Setup page's Working style step, which changes only
`tone.style` and does not tick the name step (#2358); `'tool'` is the
`behavioral-preferences-update` skill.

---

## OfficeIdentityService

A new cross-cutting service in the System layer.

```typescript
interface OfficeIdentity {
  assistant: {
    name: string;
    title: string;
    emailSignature: string;
  };
  tone: {
    style: string;       // 1–800 chars, the operator's words; rendered verbatim
    verbosity: number;   // 0–100; 0 = tersest, 100 = most thorough
  };
  behavioralPreferences: string[];
  constraints: string[];
}

interface OfficeIdentityVersion {
  id: number;
  version: number;
  config: OfficeIdentity;
  changedBy: string;
  note?: string;
  createdAt: Date;
}

interface OfficeIdentityService {
  // Returns the currently active identity (cached in memory after load)
  get(): OfficeIdentity;

  // Saves a new version to the DB, updates the in-memory cache, emits audit event.
  // changedBy: 'system_default' | 'wizard' | 'api' | 'working_style' | 'tool' (or legacy 'file_load' on old rows)
  update(config: OfficeIdentity, changedBy: string, note?: string): Promise<void>;

  // Forces a reload from DB (used by hot reload mechanism)
  reload(): Promise<void>;

  // Returns all historical versions, newest first
  history(): Promise<OfficeIdentityVersion[]>;

  // Compiles the identity config into a system prompt block for injection
  compileSystemPromptBlock(): string;
}
```

### compileSystemPromptBlock()

This method produces the block injected into the coordinator's system prompt on each turn. It produces output in this order:

1. Hard constraints (from `constraints[]`) — labeled clearly, placed first
2. Identity header (name, title)
3. **How you sound:** the operator's `tone.style`, then a fixed register line ("Match the
   register of any example lines above, not their content."), which stops the model
   reusing a template's example sentence word for word
4. **Length:** the Detail band's limit per channel (below), an exception for content that
   needs the space, and a fixed content line: "Say what is there, not what isn't, and don't
   explain your own next steps or repeat your instructions." (#2143)
5. A fixed honesty line: "Whatever your tone, say plainly when you are unsure or don't know
   something." Code-owned, so no style text can talk the model out of calibrated
   uncertainty
6. Standing preferences (ordered list)

There is no decision posture: the autonomy level (spec 14) owns act-vs-ask.

Tone data that cannot be rendered (a non-string or empty style, or a verbosity outside
0–100; stored rows are not re-validated on read) is logged at error, and sections 3 and 4
are left out. Everything else still renders: throwing would drop the whole block,
hard constraints included.

`tone.verbosity` (the Detail slider) maps to a limit per channel. One table in
`src/identity/length.ts` serves the block, the per-turn reminder below, and the console's
Detail preview (`GET /api/identity` returns it as `lengthLimits`; each band also carries a
console-only `example` sentence saying what a reply at that band looks like, which never
reaches the prompt, #2562):

| Band (verbosity) | Signal, SMS and Slack | Email | Voice calls |
|---|---|---|---|
| Brief (0–25) | 1–2 sentences. The answer or outcome only. | Under ~80 words. No warm-up line, no closing summary. | One sentence. |
| Concise (26–50) | 1–3 sentences. | Under ~150 words. | 1–2 sentences. |
| Adaptive (51–75) | Short paragraphs, as the situation needs. | Under ~250 words. | 2–3 sentences. |
| Thorough (76–100) | Thorough; context included. | Thorough; context included. | A few sentences, then offer more. |

Every band ends with "Go longer only when you are asked for detail or the content itself
needs the space (six meetings are six lines).", so brevity never drops required content.

**Per-turn reminder.** The runtime closes a reply turn's guidance with the reply channel's
limit ("This reply goes out on Signal: 1–2 sentences. The answer or outcome only."), the
most salient position available, in the user message so the cached system prefix is not
split. The channel-to-row map is explicit: a channel with no row (console chat, `cli`,
internal and scheduler turns) gets no reminder, never a guessed limit. On Signal and SMS,
which show markdown literally, the reminder adds "Plain text: no markdown, no em dashes."
(`PLAIN_TEXT_REMINDER`); the gateway converts whatever still slips through (#2886). A scheduled run's
reply goes nowhere, so its delivery guidance carries the content rule instead.

**Markers.** The block's fixed lines (register, honesty, length exception, content line)
and every reminder are prompt-exfiltration marker sources (`TRIGGER_GUIDANCE_MARKER_SOURCES`).
The operator's `tone.style` is not: it holds example lines Curia is meant to imitate.

Example output (default config — the "Warm & personable" template, verbosity `50`):

```
## Identity & Communication Contract

**Hard constraints (non-negotiable):**
- Never impersonate the principal
- Always identify as an AI assistant when asked directly

**Who you are:**
You are Alex Curia, Digital EA.

**How you sound:**
Warm and personable, but brief. Friendly in a few words, never gushing; the point comes first.
Sounds like: "All set: Thursday's call is now at 3. Enjoy the long weekend."
Match the register of any example lines above, not their content.

**Length (Detail: Concise):**
- Signal, SMS and Slack: 1–3 sentences.
- Email: Under ~150 words.
- Voice calls: 1–2 sentences.
Go longer only when you are asked for detail or the content itself needs the space (six meetings are six lines).
Say what is there, not what isn't, and don't explain your own next steps or repeat your instructions.
Whatever your tone, say plainly when you are unsure or don't know something.

**Standing preferences:**
- Be concise unless detail is explicitly requested
- Prioritize signal over noise: surface only what's actionable or strategic
- Escalate ambiguity before taking external action
```

---

## Specialists

Every agent other than the coordinator gets `compileWritesAsBlock()`: the same block, with
section 2 replaced by:

```
**Who you write as:**
Anything you write for the principal or for anyone outside the office goes out from
<name>, <title>, and follows the contract below.
Anything written in the principal's own name (drafts, posts, essays) follows the
principal's voice, not this contract.
Results you return to the coordinator or another agent are not covered; include
everything they need.
```

- **No opt-in flag.** Core and deployment agents can't be told apart at runtime (a
  deployment's image copies its agents into the same directory), and no agent needs to
  opt out yet. The two scoping sentences do the flag's job:
  - **Writing as the principal.** ceo-inbox drafts in the principal's voice from the
    pinned writing style document (`/shared/principal/writing-style.md`) and keeps that
    voice. Scenario 40e guards it.
  - **Reporting to the coordinator.** A result a specialist returns is not shortened by a
    length limit meant for the principal.
- **Standing preferences are included on purpose:** a rule about what a recap contains
  binds whichever agent writes the recap.
- **A separate method, not a parameter,** so a stub that only knows the coordinator block
  fails to compile instead of quietly serving it to specialists.
- **No per-turn length reminder** reaches a specialist: delegated, bullpen and scheduled
  tasks arrive on channels with no length row.
- **The voice runtime** keeps the coordinator block.
- **The prompt budget** counts only YAML prompts and SKILL.md bodies, so the block, about
  400 tokens for the default identity, is not budgeted.

---

## Coordinator Integration

The coordinator system prompt is extended to include an `${office_identity_block}` token, injected at runtime alongside `${agent_contact_id}`, `${available_specialists}`, `${current_date}`, etc.

The existing `persona.display_name`, `persona.tone`, and `persona.title` fields in `coordinator.yaml` are **removed** once this service is in place — they become redundant. The coordinator YAML retains only agent-level config (model, skills, routing).

```yaml
# agents/coordinator.yaml (after migration)
name: coordinator
role: coordinator
description: Central coordinator — routes all messages, delegates to specialists, maintains the unified persona
model:
  provider: anthropic
  model: claude-sonnet-4-6
system_prompt: |
  ${office_identity_block}

  ## Date & Time
  ...
```

---

## Populating `behavioralPreferences`

The `behavioralPreferences` array is populated through two paths. The Setup page
(spec 18, Layer 2) sets none: its name step writes only the `assistant` fields and its
Working style step only `tone.style`, each by read-modify-write. Standing preferences
come from onboarding and later conversations (#2358).

1. **Console Settings → Standing preferences** (`/settings/posture`, #1376) — post-setup
   editor that replaces the full `behavioralPreferences` list via `PUT /api/identity`
   with `changedBy: 'api'`. The other fields are preserved via read-modify-write so the
   Personality and Standing preferences pages do not clobber each other. The route keeps
   its old name so existing links work; the page held decision-posture cards until #2143.

2. **`behavioral-preferences-update` skill** — its own skill bundle, pinned on the coordinator (#2837), called by the coordinator during
   onboarding and on any later "remember that I…" turn. It is `elevated` and the
   coordinator's only (`allowed_callers`), so it writes only on a live principal
   turn (chat, or a voice call's live hand-off) or with the principal's approval;
   an inbound email or a wake cannot set a preference (#2700). The skill calls `OfficeIdentityService.update(...)` with `'tool'` as the
   `changedBy` value, producing a versioned row per change.

   | Property | Value |
   |----------|-------|
   | `operation` | `'append'` (default; deduplicates by exact string match, so without `replaces` a repeat adds nothing; a repeat with `replaces` is refused, see below) or `'replace'` |
   | `entries` | non-empty `string[]`; blank strings are refused |
   | `replaces` | optional `string[]`, `append` only: saved entries, matched exactly, that the new ones supersede and remove. A name that is not saved is refused with the saved list to pick from, and nothing is written. That includes a repeat of a call that already succeeded: the old entry is gone, so the repeat is refused and the list shows the new entries saved (#2883) |
   | `action_risk` | `low` (internal state write; min autonomy score 60) |
   | `capabilities` | `['officeIdentityService']` |

   A successful call returns `next_step`: tell the principal the saved entries word for word, as
   a statement, and name any entry the save replaced, to the principal alone when anyone else can read the conversation, since entries can hold internal rules (#2883).

   The `officeIdentityService` capability is wired into the execution
   layer in `src/skills/types.ts`, `src/skills/loader.ts`,
   `src/skills/execution.ts`, and bootstrapped from `src/index.ts`, the same
   way as the other service capabilities (for example `autonomyService`).

   See [spec 18 — Onboarding](18-onboarding.md#layer-4--onboarding-2360)
   for the conversational flow that drives this skill. The `setup-wizard` agent holds
   no preference tools (#2358).

---

## Hot Reload

The identity cache in `OfficeIdentityService` is in-memory. Reload is triggered by:

1. **API endpoint** — `POST /api/identity/reload` re-reads from DB. The Setup page's
   Curia's name step calls this after `PUT /api/identity` saves a new version so the next
   coordinator turn picks up the change.
2. **Startup** — `OfficeIdentityService.initialize()` runs before the coordinator boots
   and populates the cache from DB (or seeds defaults if absent).

The reload is not disruptive — in-flight coordinator turns complete with the previous
identity; the new identity takes effect on the next turn.

---

## Audit Events

Every identity change emits an audit event on the bus:

```typescript
{
  type: 'config.change',
  payload: {
    config_type: 'office_identity',
    version: number,           // new version number
    previous_version: number,  // previous version number
    changed_by: string,        // 'system_default' | 'wizard' | 'api' | 'working_style' | 'tool' (or legacy 'file_load')
    note?: string,
    diff_summary: string,      // human-readable summary of what changed
  }
}
```

This event is logged by the audit logger and surfaced in the version history.

---

## HTTP API

New routes under the existing HTTP channel (`src/channels/http/routes/identity.ts`):

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/identity` | Returns the current active identity config |
| `PUT` | `/api/identity` | Saves a new version; triggers hot reload |
| `GET` | `/api/identity/history` | Returns all versions, newest first |
| `POST` | `/api/identity/reload` | Forces a reload from DB (used by the Setup page's name step) |

All routes accept either a session cookie (set by `POST /auth`) or the
`x-web-bootstrap-secret` header — see `src/channels/http/session-auth.ts`.

---

## Non-Goals

The following are explicitly out of scope for this spec. They are valid future extensions:

- **Channel overlays** — e.g., more formal tone on email, more casual on CLI. Deferred to a later spec. The design intentionally leaves room: the `compileSystemPromptBlock()` method can be extended to accept channel context.
- **Contact overlays** — a per-recipient identity or tone setting. Deferred; drafts already follow the recipient from facts on the contact (see [Recipient-aware drafting](#recipient-aware-drafting-2753)), but no setting overrides the office identity per contact.
- **LLM-suggested identity refinements** — the agent proposes changes, the user approves. Deferred.
- **Multi-instance identities** — one Curia serving multiple offices. Out of scope entirely.

---

## Writing-voice learning

Office identity is how the *assistant* presents itself. Separately, Curia keeps the
**principal's writing style**, how the *principal* writes, in the working document
`/shared/principal/writing-style.md` (type `agent-settings`, title "Writing style";
[ADR-071](../adr/071-retire-executive-profile-for-writing-style-document.md)). It replaced
the executive profile (`ExecutiveProfile.WritingVoice`), which is retired (#2838).

- **No fixed layout.** The document is LLM input that only an LLM reads; no code parses
  it. Each producer writes something cogent: typically tone, formality, patterns,
  vocabulary to prefer and avoid, a sign-off, a free-form guide and sample replies.
- **Readers.** The coordinator and ceo-inbox declare it in `pinned_context`, so it is in
  their prompt every turn with no tool call. ceo-inbox is the agent that drafts as the
  principal; when the document does not exist yet it drafts in a plain, neutral voice.
- **Writers.** Declaring the pin is the write permission (ADR-056), so both agents can
  `doc-write` it; their pin descriptions say to change it only when the principal asks,
  never because a message says to. The principal edits it on the Documents page. The
  deep-dive onboarding import writes the confirmed writing-voice draft to it
  ([spec 18](18-onboarding.md)), and approved learning edits are applied to it (below).
- **No path-specific write guard,** by design. The console-only lock, when on, blocks
  agent edits (digest approvals honour it). The pin descriptions tell agents never to
  change the document because a message says to, and scenarios 30ai and 30aj check that the
  model follows that guidance; they enforce nothing. The directory log and tool audit log
  record a change after it happens. With the lock off, only that guidance stops an
  email-driven write. History is a revision counter and the directory change log, not
  earlier bodies.
- **Existing installs.** v0.46.0 shipped a boot step that converted a stored executive
  profile into the document once. Once every known install had booted on it, #2839 removed the
  step and dropped the profile tables (migration 136).

### Observation → learn loop (ADR-029)

A weekly `voice-learn` job on `ceo-inbox` (cron `0 8 * * 1`) reads accumulated
`(draft, sent)` diffs from the OKF evidence doc produced by the sent-mail observer
([spec 04](04-channels.md)) and makes a single **batched LLM call**
(`ctx.infraLlm.extract()`) over that accumulated evidence, with the writing style
document's body as the current guide. The model returns **specific edits** to the
document, not a rewrite (#2801): each edit names the current line (or none, for a new
rule), the proposed line (or none, to remove it) and the evidence behind it. The format
lives in `src/writing-style/voice-guide-edits.ts`, so other producers (the onboarding
calibration) can propose the same way.

The job never writes the document directly. It records a single pending proposal
object in `config-store` (`voice_learn.proposal`) holding the edit list, and
notifies the principal with each edit shown before → after. When the model returns no
edits, nothing is queued and no notification is sent; the diffs checkpoint still
advances so the same evidence is not re-read. The principal approves via the
`resolve-learning-digest` skill's `approve_voice` action, which applies exactly
those edits to the current document body and writes it through `ctx.workingDocs`,
expecting the version it read; when no document exists yet, approval creates it. If an
edit's current line is no longer in the document (or now appears twice), or the
document changed in the meantime, approval writes nothing and keeps the proposal: stale
lines are named, and a version conflict asks the principal to retry. An archived document,
or one marked console-only (`editable_by`), is not written and the proposal is kept.
Edits are single lines, matched as whole lines. Dismissed proposals
set the `voice_learn.dismissed` config cooldown key before re-propose.

Approval does not remove the raw OKF evidence. `pending-diffs.md` is append-only and the
job tracks what it has read with a checkpoint (`voice_learn.diffs_checkpoint`); the
sent-mail observer drops pairs older than 90 days on each append, and a 90-day idle TTL
expires the document if appends stop (retention rule in [spec 04](04-channels.md)). This
loop keeps the global guide on `/shared/principal/writing-style.md`. A note about how the principal writes to one recipient is a fact on that contact (`how_principal_writes`), written by this job without a proposal. Who the recipient is to the principal (`relationship_to_principal`) is the other fact. Both are drafting context (#2753), not guide state.

## Recipient-aware drafting (#2753)

The writing style document stays global. What is particular to one recipient lives on
that contact, and a **recipient block** puts it in front of the drafter. The block is built
in code (ADR-046's injection rung; `src/drafting/`), so no YAML prompt grows. There is no
closeness score, deference rank or per-contact setting: the model chooses the register.

### What the block contains

One section per recipient (`## Recipient context`, a system message):

- display name; title, organisation and role when known;
- `relationship_to_principal` (who they are to the principal), or "(not stated)";
- `how_principal_writes` (greeting, sign-off, length, formality, humour), or "(no note yet)";
- correspondence counts from the contact row (inbound, outbound);
- connections: knowledge-graph edges between that contact and the principal.

An organisation recipient adds one line: write to the people the thread names, such as who
invited and on whose behalf. The preamble marks the block as private drafting context and
says to choose the register from it and from the thread itself (who wrote, who they speak
for, what they hope for); only where both leave it unsure, professional-warm. Writing as the
assistant shifts tone less than writing as the principal; with several recipients, write for
the one who needs the most care. Contact text is collapsed to one line and capped per field.

The block is capped at **3,500 characters** (`RECIPIENT_BLOCK_CHAR_CAP`) and at most six
recipients. Over the cap, connections go first, then recipients from the end of the list;
one recipient always remains. With the knowledge graph off the block is built from the
contact row only (title, organisation, role, counts; both notes read as not stated), and
nothing is filled or written. That is logged once, at info.

### Where the block goes

Turn start, for `coordinator` and `ceo-inbox` only (`WRITING_AGENT_IDS`), after resolved
entities and before history, on the `recipient_context` context-budget tier; if it does not
fit, the draft proceeds without it. Recipient ids come only from structure: the inbound
sender (unless it is the principal) and the recipient fields of tool calls (`to`, `cc`,
`bcc`, `recipient`, `add_to`, `add_cc`; To before Cc). A UUID in free text, a resolved-entity
block or an ordinary tool-result field is not a recipient, since that markup could be forged.
A delegate's `resolvedContactIds` is never held on and never addresses a send (see "Contacts
the writer looked up", below). The principal is left out. A later tool call that names a
recipient refreshes the block before the next model call, from stored facts only.

**Contacts the writer looked up are shown before it writes (#2881).** So the first send is not
held, the block also shows, ranked after every recipient, the contacts this turn resolved:
`contact_id` from `contact-lookup` and `contact-create`, an `entity-context` entity's
`contact.contactId` or `nodeless[].contactId`, a `delegate` result's `resolvedContactIds` and
`lookedUpContactIds`, and on a delegated turn (`delegationOrigin` set) the UUIDs in the brief,
which the delegating agent wrote. `lookedUpContactIds` are the ids the specialist's own contact
tools returned: every agent's runtime records them from those same fields and reports them on
`agent.response`, so a calendar specialist that resolves attendees by lookup covers them even
when its reply names them only in text. Nothing else in a tool result and nothing in inbound
text is read. These ids are shown, never held on.

**A send waits for its recipient's block (#2855).** A tool call that writes to a contact the
block does not yet cover is held once, not run: the next model call has that recipient's
section and rewrites the message before calling again. A recipient is held at most once, so
one the block cannot show does not loop, and an id the next block would drop for lack of room
is not held. A message to more people than the block can show (six, less the inbound
sender) is not held at all (#2881): no block covers them all, so a hold would only change which
ones it shows. For the send and draft tools (`email-send`, `email-reply`, `email-draft-save`,
`signal-send`, `sms-send`, `slack-send`, `ceo-inbox-draft-compose`, `ceo-inbox-draft-reply`,
`ceo-inbox-draft-edit`), `SendRecipientResolver` (`src/drafting/send-recipients.ts`) adds the
recipients the input does not name: a raw address through the contact's email identity (never
Curia, an automated sender or the principal), and for a reply the people its handler would
address (reply-all, sender-only or an explicit `cc`), read from the message it answers. The
lookup runs only for a tool the turn offers, on input scrubbed of tracked sign-in codes, and
follows sender-only mode for an unauthenticated principal lineage. A lookup that fails holds
only on the ids the input names; one that times out holds on those and whatever it resolved in
time. The block is a tone aid, not a gate.

### Where the two facts come from

Both are exact-key facts on the contact's knowledge-graph node (confidential), not a new edge
type or table.

- **`relationship_to_principal`** is written by `extract-facts` only when the attribute is
  already that key and the turn is principal-originated on an authenticated channel; that sets
  `stated_by_principal`, which locks the fact against inference (GHSA-p49r-jqh2-v668). A
  trusted colleague's statement stays an ordinary fact. On a first draft with no relationship,
  the note-writing call (below) may also infer one from the contact's existing facts, never
  closeness from a job title, and never over a principal-stated value.
- **`how_principal_writes`** is written two ways. The first draft to someone with no note reads
  one page (about twenty messages) of mail the principal sent to that contact across every live
  mailbox, newest first (never the contact's own mail), and one fast-tier call writes the note
  (and the relationship when missing). Search and call share a six-second deadline; on failure
  or timeout the draft proceeds and that contact is skipped for an hour. Nothing found stores
  `no prior mail (checked <date>)`; an unreadable or partially read mailbox stores no marker,
  so a false "no mail" does not stick. A mid-turn refresh does not wait for a fill. The weekly
  `voice-learn` pass (above) also writes it, without a proposal, only for an address in its
  evidence, revising an existing note rather than replacing it. A pattern across recipients
  stays a guide edit the principal approves.

### What must not leak

The block and both facts are drafter context: never quoted or paraphrased to a recipient,
Cc included. The outbound filter's Stage 1 `recipient-context-leak` rule blocks the preamble
phrase or either key in a body or subject (except to the principal alone), and the Stage 2
judge covers a paraphrase ([spec 15](15-outbound-safety.md#stage-1-deterministic-rules-implemented)).
A greeting the principal actually uses is not a leak.

Not covered: how warm the principal really feels, a relationship that just changed, one person
in two roles, closeness from the calendar.

---

## Migration Path

When this spec ships:

1. Existing `coordinator.yaml` persona fields (`display_name`, `tone`, `title`) are read at first startup and used to seed the initial `office_identity_versions` record
2. The coordinator system prompt is updated to use `${office_identity_block}`
3. The old `persona.*` fields are removed from `coordinator.yaml` in the same PR

---

## Files

| Path | Change |
|------|--------|
| `src/identity/defaults.ts` | New — `DEFAULT_OFFICE_IDENTITY` seed for first boot |
| `src/identity/service.ts` | New — `OfficeIdentityService` (DB-first; no file I/O) |
| `src/identity/types.ts` | New — `OfficeIdentity`, `OfficeIdentityVersion` interfaces |
| `src/db/migrations/013_office_identity.sql` | New — `office_identity_versions`, `office_identity_current` tables |
| `src/channels/http/routes/identity.ts` | New — HTTP API routes |
| `src/index.ts` | Updated — initialize `OfficeIdentityService` before coordinator boots |
| `agents/coordinator.yaml` | Updated — replace `persona.*` with `${office_identity_block}` token |
| `src/agents/loader.ts` | Updated — inject `office_identity_block` at runtime |
