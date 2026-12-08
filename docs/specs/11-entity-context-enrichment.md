# 11 — Entity Context Enrichment

**Date:** 2026-04-02 (extended 2026-05-23 with Outbound Context Bridge)
**Status:** Draft

## Overview

Skills and agents that operate on entities (people, organizations, offices, events) need rich context: who is this entity, what resources do they have, what are their preferences? Today each skill assembles this context independently — or worse, the LLM guesses (e.g., fabricating calendar IDs). This spec defines entity context enrichment as a **platform-level concern**: the system assembles everything it knows about an entity and hands it to skills/agents as a single structured payload.

### Motivating Examples

| Request | Entities | Context needed |
|---|---|---|
| "What's on my calendar?" | Caller (CEO) | Connected calendars |
| "What's on your calendar?" | Agent (Curia) | Curia's connected calendars |
| "What's on Jenna's calendar tomorrow?" | Jenna | Calendars, timezone, scheduling preferences |
| "Schedule a meeting for me, Jenna, and Greg" | CEO, Jenna, Greg | All calendars, timezones, scheduling preferences, faith (for religious observances) |
| "What's Competitor A's battlecard?" | Competitor A (org) | Known documents, URLs — or nothing (LLM searches) |
| "Crawl my inbox" vs. "crawl your inbox" | CEO vs. Curia | Connected email accounts |
| "What's my Aeroplan number?" | CEO | Stored fact |
| "What's the expense policy for Dreamforce?" | Dreamforce (event) | Known facts, related docs |
| "What's HQ's address?" | HQ (office) | Location facts |

Every example follows the same shape:
1. **Subject resolution** — who/what are we talking about?
2. **Context enrichment** — what does the system know about them?
3. **Action** — skill operates with full context; LLM fills gaps

---

## Design Principles

1. **Enrichment is the primary value, not a fallback.** Even when structured resources (calendars, email accounts) resolve cleanly, the surrounding context (timezone, preferences, relationships) makes skills dramatically more effective.

2. **Context is a hint, not a gate.** Missing resources don't cause hard failures. The enriched context tells the LLM what's available; the LLM reasons about how to handle gaps (e.g., searching a shared drive for a document that isn't indexed).

3. **The platform assembles context; skills consume it.** Skills shouldn't need to call five tools to piece together entity information. One call, structured output.

4. **Entities are KG nodes, not just contacts.** People, organizations, offices, events, projects — all are nodes in the knowledge graph. Contacts are a specialized index over person nodes, not the entity model itself.

5. **Subject resolution is the LLM's job.** The LLM is good at understanding "my", "your", "Jenna's", "Competitor A's." The system provides tools to map those references to entity IDs. The entity-context system takes IDs as input, not natural language.

---

## Entity Model

### Relationship to Existing Systems

The knowledge graph ([spec 01](01-memory-system.md)) already stores entities as `kg_nodes` with types: `person`, `organization`, `project`, `decision`, `event`, `concept`, `fact`. The contact system ([spec 09](09-contacts-and-identity.md)) is a thin index over `person` nodes for dispatch-time lookups.

Entity context enrichment builds on both:
- The **KG** is the source of truth for facts, relationships, and preferences
- **Contacts** provide the identity resolution layer (channel identities, roles, verification)
- **Connected accounts** (calendars, email, integrations) link entities to external services
- The **entity-context system** assembles all of the above into a single payload

### What is an Entity?

An entity is any KG node that skills might operate on. The KG already supports open-ended node types. For entity-context purposes, the important distinction is:

| Category | KG node types | Has connected accounts? | Has contact record? |
|---|---|---|---|
| People | `person` | Yes (calendars, email, integrations) | Yes (contacts table) |
| The agent itself | `person` (with `is_agent: true` flag) | Yes | Yes (seeded contact) |
| Organizations | `organization` | No (today) | No |
| Places | `place` | No | No |
| Events | `event` | No | No |
| Projects | `project` | No | No |

The entity-context system works with all KG node types. For entity types without connected accounts, the context payload contains only KG facts and relationships — which may be exactly what the skill needs, or may signal to the LLM that it needs to search elsewhere.

### Agent Self-Identity

The agent (Curia) is an entity with a seeded contact record, just like any other person. This ensures "your calendar" resolves the same way as "Jenna's calendar."

**At bootstrap:**
1. Create (or verify) a KG `person` node for the agent with `properties.is_agent: true`
2. Create (or verify) a `contacts` record with `kg_node_id` pointing to that node
3. Register the agent's connected accounts (calendar, email) against this contact
4. Inject the agent's `contactId` into the coordinator's system prompt (alongside `current_date`, `timezone`)

The coordinator's system prompt includes:
```
Your contact ID is ${agent_contact_id}. When someone refers to "you" or "your",
use this contact ID for entity-context lookups.
```

---

## Entity Context Payload

When a skill or agent needs context about an entity, the system returns a structured payload:

```typescript
interface EntityContext {
  /** The KG node ID for this entity */
  entityId: string;

  /** KG node type: 'person', 'organization', 'event', etc. */
  entityType: string;

  /** Human-readable label from the KG node */
  label: string;

  /** Contact record (only for person entities with a contact record) */
  contact: {
    contactId: string;
    displayName: string;
    role: string | null;
  } | null;

  /** Known facts from the KG, grouped by category.
   *  Facts include confidence and freshness metadata so the consumer
   *  can weigh how much to trust them. */
  facts: EntityFact[];

  /** Connected accounts: calendars, email, integrations.
   *  These are structured resources with API-level identifiers. */
  connectedAccounts: ConnectedAccount[];

  /** Related entities (first-degree KG edges).
   *  Useful for understanding relationships: "Jenna works at Acme",
   *  "Dreamforce is hosted by Salesforce", etc. */
  relationships: EntityRelationship[];
}

interface EntityFact {
  /** Fact label, e.g. "timezone", "Aeroplan number", "scheduling preference" */
  label: string;
  /** Fact value — a string, number, or structured object */
  value: unknown;
  /** Category for grouping — freeform string, convention-driven.
   *  Common values: 'preference', 'identifier', 'location', 'biographical',
   *  'scheduling', 'faith', 'travel', 'financial'. Not an enum — new
   *  categories emerge naturally as the KG grows. */
  category: string;
  /** Confidence score (0-1) from the KG */
  confidence: number;
  /** When this fact was last confirmed */
  lastConfirmedAt: string;
}

interface ConnectedAccount {
  /** Account type: 'calendar', 'email', 'crm', etc. */
  type: string;
  /** Human-readable label, e.g. "Work calendar", "Personal Gmail" */
  label: string;
  /** Service-specific identifier (Nylas calendar ID, email address, etc.) */
  serviceId: string;
  /** Whether this is the primary account of its type for this entity */
  isPrimary: boolean;
  /** Whether the account is read-only */
  readOnly: boolean;
  /** Additional metadata (timezone for calendars, etc.) */
  metadata: Record<string, unknown>;
}

interface EntityRelationship {
  /** Relationship type: 'works_at', 'attends', 'hosted_by', etc. */
  type: string;
  /** Direction: 'outbound' (this entity → target) or 'inbound' (source → this entity) */
  direction: 'outbound' | 'inbound';
  /** The related entity's KG node ID */
  relatedEntityId: string;
  /** The related entity's label */
  relatedEntityLabel: string;
  /** The related entity's KG node type */
  relatedEntityType: string;
}
```

### What's Not in the Payload

- **Raw KG node properties** — the payload exposes curated facts, not the full JSONB blob. This keeps the payload readable for LLMs and avoids leaking internal schema details.
- **Authorization data** — permissions and auth overrides are a dispatch-layer concern, not a skill-layer concern. Skills don't need to know what Jenna is *allowed* to do; they need to know what she *has*.
- **Message history** — working memory and conversation context are handled by the agent runtime, not entity context.
- **Embeddings** — vector representations are internal to the KG search layer.

---

## Entity Context Assembly

### The `entity-context` Skill

A new skill that assembles the full context payload for one or more entities. Available to all skills as a platform capability.

**Manifest:**
```json
{
  "name": "entity-context",
  "description": "Assemble rich context about one or more entities (people, orgs, events, etc.). Returns known facts, connected accounts, preferences, relationships, and other contextual information. Omit entityIds to get context for the caller.",
  "inputs": {
    "entityIds": "string[]? (KG node IDs or contact IDs — omit for caller's context)",
    "contactIds": "string[]? (convenience alias — resolved to KG node IDs via the contacts table)",
    "includeRelationships": "boolean? (default true — set false to reduce payload size)"
  },
  "outputs": {
    "entities": "EntityContext[]",
    "unresolved": "string[] (IDs that matched no contact and no KG node)",
    "nodeless": "{inputId, contactId, displayName, cause, reason}[]? (contacts that exist but cannot hold facts: cause `missing` = never had a stored profile, cause `archived` = profile was retired; not evidence of absence)",
    "failed": "{inputId, reason}[]? (lookups that errored — retry may succeed; not evidence of absence)"
  }
}
```

**Result buckets** — `assembleMany` and the skill surface four disjoint outcomes per input ID:

| Bucket | Meaning | Agent action |
|---|---|---|
| `entities` | Full `EntityContext` assembled | Use the payload |
| `unresolved` | ID matched no contact and no KG node | Treat as genuinely unknown |
| `nodeless` | Contact exists but cannot hold a KG node — never had one, or the linked node is archived (#1694, #1707) | Report capability gap; do not store facts or infer absence |
| `failed` | Assembly threw (#1702) | If reason says retryable: retry. If not: report failure. **Not** evidence the contact is unknown |

Diagnostic buckets (`nodeless`, `failed`, `unresolved`) are emitted before `entities` in the skill result so head-slice output truncation sacrifices bulk entity data rather than the warnings.

When every requested ID lands in `failed` and `entities`, `unresolved`, and `nodeless` are all empty, the skill returns `success: false` (not a success-shaped empty result with retry hints) so the agent does not loop against a hard-down database. Batches mixing `failed` with `unresolved` or `nodeless` still return `success: true` with all diagnostic buckets.

**Resolution priority for each ID:**
1. If the ID matches a `contacts.id` with a non-null `kg_node_id` pointing at a live (`archived_at IS NULL`) KG node → assemble from that KG node
2. If the ID matches a `contacts.id` with a null `kg_node_id` → include in `nodeless` with `cause: "missing"` (contact exists but never had a stored profile)
3. If the ID matches a `contacts.id` whose `kg_node_id` points at an archived node → include in `nodeless` with `cause: "archived"` (the profile was retired; not silently assembled)
4. If the ID matches a live `kg_nodes.id` directly → assemble from that KG node
5. If the ID matches an archived `kg_nodes.id` owned by a contact → include in `nodeless` with `cause: "archived"` (agents reuse `entities[].entityId` across turns)
6. Special values: `"caller"` → resolve to `ctx.caller.contactId`, `"agent"` → resolve to the agent's contactId
7. If no match (including an unanchored archived node ID) → include in the `unresolved` array (not a hard error)
8. If assembly throws → include in `failed` with a retry classification (not `unresolved`)

### Assembly Pipeline

For each resolved entity:

```
KG node lookup (live rows only — `archived_at IS NULL`)
    │
    ├─→ Extract facts (kg_nodes where type='fact', linked via kg_edges)
    │     Skip archived fact nodes and archived edges
    │     Group by category, include confidence + freshness
    │
    ├─→ Contact record lookup (contacts table, via kg_node_id)
    │     Include displayName, role
    │
    ├─→ Connected accounts lookup
    │     contact_calendars (today)
    │     contact_email_accounts (future)
    │     contact_integrations (future)
    │
    ├─→ First-degree relationships (kg_edges, depth=1)
    │     Skip archived edges and archived related nodes
    │     Include related entity label + type
    │
    └─→ Compose EntityContext payload
```

The pipeline is a database read path — no LLM involvement, no external API calls. It should complete in single-digit milliseconds for typical entities.

### Caching

Entity context changes infrequently compared to how often it's queried. A simple TTL cache (keyed by entity ID, 5-minute TTL) avoids redundant DB queries when multiple skills operate on the same entity in a single conversation.

A cache hit always re-checks that the entity node is still live (`archived_at IS NULL`). If DreamEngine or contact deletion archived it, the cached payload is dropped and the ID is re-assembled into `nodeless`. DreamEngine also flushes the whole cache after a decay pass that archives any node or edge, so retired facts hanging off a still-live entity cannot keep assembling from a TTL hit. Per-mutation invalidation for ordinary contact/KG writes (`clearCacheForEntity`) is still not wired (see Known Deficiencies).

---

## Skill Convention: Working with Entities

### The Pattern

Skills that operate on entities follow a consistent convention:

1. **Accept entity references as input** — `contacts?: string[]` for person-oriented skills, or `entityIds?: string[]` for general-purpose skills. Default to the caller when omitted.
2. **Call `entity-context` for enrichment** — get the full context payload before executing domain logic.
3. **Use the context** — extract what's needed (calendar IDs, timezone, preferences, etc.) from the structured payload.
4. **Handle gaps gracefully** — if the context doesn't have what's needed, return a clear message or suggest next steps. Don't fail silently.

### Example: Calendar List Events (after adoption)

```typescript
async execute(ctx: ToolContext): Promise<ToolResult> {
  // 1. Resolve who we're looking up events for
  const contacts = ctx.input.contacts as string[] | undefined;
  const entityIds = contacts ?? [ctx.caller?.contactId ?? 'caller'];

  // 2. Get enriched context
  const contextResult = await ctx.invoke('entity-context', { contactIds: entityIds });
  if (!contextResult.success) return contextResult;
  const entities = contextResult.data.entities as EntityContext[];

  // 3. Extract calendar IDs from connected accounts
  const calendarIds = entities.flatMap(e =>
    e.connectedAccounts
      .filter(a => a.type === 'calendar')
      .map(a => a.serviceId)
  );

  if (calendarIds.length === 0) {
    return { success: false, error: 'No calendars found for the specified contacts' };
  }

  // 4. Also extract timezone preferences for the response
  const timezones = entities.map(e => ({
    name: e.label,
    timezone: e.facts.find(f => f.label === 'timezone')?.value ?? 'unknown',
  }));

  // 5. Fetch events (same as current implementation)
  // ... but now the skill also has timezone info for formatting
}
```

### Example: Calendar Create Event (after adoption)

```typescript
// "Schedule a meeting for me, Jenna, and Greg at a time that works for everyone"

// 1. LLM resolves names via contact-lookup, then calls:
//    calendar-create-event { contacts: ["primary-user", "jenna-id", "greg-id"], ... }

// 2. Handler gets entity-context for all three
//    - CEO: 2 calendars, timezone ET, prefers mornings
//    - Jenna: 1 calendar, timezone PT, observes Shabbat, prefers afternoons
//    - Greg: 1 calendar, timezone CT, no preferences

// 3. Handler uses calendar IDs to check free/busy
// 4. Handler uses preferences + faith to filter candidate times
// 5. Creates event on CEO's primary calendar, Jenna and Greg as attendees
```

### Example: Non-Calendar Skill (knowledge lookup)

```typescript
// "What's my Aeroplan number?"

// 1. entity-context for caller
//    - facts: [{ label: "Aeroplan number", value: "ABC123", category: "identifier" }]

// 2. Skill returns the fact directly

// "What's Competitor A's battlecard?"

// 1. entity-context for Competitor A
//    - facts: [{ label: "industry", value: "SaaS" }, ...]
//    - connectedAccounts: []
//    - No battlecard fact found

// 2. LLM sees no battlecard in context → reasons: "This is probably a document.
//    Let me search the shared drive." → invokes web-fetch or document-search skill
```

---

## Skill-to-Skill Invocation

The pattern above assumes skills can invoke other skills (e.g., a calendar skill invoking `entity-context`). Today, skills can't do this — they return a result and the agent runtime decides the next step.

Two options:

### Option A: LLM orchestrates (no skill-to-skill calls)

The LLM calls `entity-context` first, then passes the results into the domain skill as additional input. This is the simplest approach and works with the current architecture.

```
LLM: "I need Jenna's calendar context"
  → calls entity-context { contactIds: ["jenna-id"] }
  ← returns EntityContext payload

LLM: "Now I can list her events"
  → calls calendar-list-events { calendarIds: ["cal-from-context"], timeMin: ..., ... }
```

**Pros:** No architecture changes. The LLM already orchestrates multi-step tool use.
**Cons:** Extra round-trip. LLM must extract calendar IDs from the context and pass them — reintroducing the "LLM picks the wrong ID" risk.

### Option B: Execution layer pre-enrichment

The execution layer automatically calls `entity-context` before invoking the handler, based on a manifest declaration. The handler receives the enriched context as part of `ToolContext`.

```json
{
  "name": "calendar-list-events",
  "entity_enrichment": {
    "param": "contacts",
    "default": "caller"
  }
}
```

The execution layer sees this declaration, resolves the entity context, and injects it into `ctx.entityContext` before the handler runs. The handler never calls entity-context directly.

**Pros:** Zero extra LLM round-trips. No risk of the LLM mishandling IDs. Clean handler code.
**Cons:** Framework complexity. Couples entity-context into the execution layer. Pre-enrichment may fetch data the handler doesn't need.

### Recommendation: Option B

Option A reintroduces the exact problem that motivated this spec — the LLM extracting IDs from one tool's output and passing them to another. Option B makes enrichment deterministic and invisible to the LLM. The LLM's only job is resolving natural language to entity IDs; everything after that is framework machinery.

The manifest declaration keeps it opt-in: skills that don't need entity context don't declare `entity_enrichment` and pay no cost. Skills that do declare it get the context automatically.

### Execution Layer Changes

When a skill declares `entity_enrichment`:

1. Extract the entity IDs from the skill's input (the parameter named in `entity_enrichment.param`)
2. If no IDs provided, use the default (`"caller"` → `ctx.caller.contactId`, `"agent"` → agent's contactId)
3. Run the entity-context assembly pipeline (same logic as the `entity-context` skill, but called directly — no bus round-trip)
4. Attach the result to `ctx.entityContext: EntityContext[]`
5. Invoke the handler as usual

The `entity-context` skill itself is still available for cases where the LLM needs to inspect entity context interactively (e.g., "tell me what you know about Jenna").

---

## Connected Accounts Registry

### Current State

Today, `contact_calendars` is the only connected-accounts table. It maps contacts to Nylas calendar IDs.

### Future State

As more integrations are added (email accounts, CRM connections, file storage), each gets its own table following the same pattern:

```
contact_calendars      — Nylas calendar grants
contact_email_accounts — Nylas email grants (future)
contact_integrations   — Generic integrations (future)
```

The entity-context assembly pipeline queries all connected-account tables for the entity and includes them in the `connectedAccounts` array. Each table has its own schema (calendars have timezone; email accounts have signatures; integrations have provider-specific metadata), but the entity-context payload normalizes them into a common `ConnectedAccount` shape.

### Proactive Account Discovery

When the assembly pipeline finds an entity with no connected accounts of a given type, it should proactively check available providers. For example, if a contact has no registered calendars but the system has a Nylas grant that covers their email domain, the pipeline checks Nylas for available calendars and suggests linking them. This surfaces as a `discoveredAccounts` field on the payload — not auto-linked (that requires explicit action), but visible so the LLM can prompt the user: "I found Jenna's calendar on Google — would you like me to connect it?"

### Why Not a Single `entity_resources` Table?

Calendars, email accounts, and CRM connections have fundamentally different schemas, credentials, and lifecycle management. A single polymorphic table would require JSONB for everything, lose type safety, and make migrations painful. Separate tables with a shared query pattern (the entity-context assembly pipeline) gives us type safety per resource type with a unified read path.

---

## Outbound Context Bridge

Entity context enrichment, as described above, answers the question *"what do we know about this entity?"* The **outbound context bridge** answers the complementary question for inbound messages: *"what did we previously send that this might be a reply to, and which agent should hear about it?"*

Both systems are read-time enrichment layers consumed by the dispatcher before agents see inbound content. Entity context flows from the knowledge graph; outbound context flows from a dedicated registry of recent outbound messages.

The design decision behind this subsystem — and the reasons it replaces the v1 `context-memo` body-embedded approach — is recorded in [ADR-019](../adr/019-delegation-aware-outbound-context.md).

### Why a Registry, Not a Memo

The first version (v1) of this feature persisted outbound context as an opaque memo string embedded in the outbound message body itself. That approach was channel-coupled, fragile under reply-quote trimming, and unable to support channels without a body field. It also offered no expiry, no release semantics, and no surface for non-send-skill agents (e.g., the meeting-debrief agent) to claim a reply thread.

The v2 design moves outbound context into a dedicated table with a service layer and a scoped skill capability. See ADR-019 for the full rationale.

### The `outbound_context` Table

A single table records every outbound message Curia sends, with enough metadata for the dispatcher to inject context on matching inbound replies.

| Column | Type | Purpose |
|---|---|---|
| `id` | `UUID` | Primary key |
| `conversation_id` | `TEXT` | Conversation associated with the outbound registration; it does not scope the dispatcher read query |
| `channel_id` | `TEXT` | Channel the message was sent on (`email`, `signal`, future) |
| `agent_id` | `TEXT` | Originating agent (`coordinator`, `research-analyst`, `meeting-debrief`, ...) |
| `content_preview` | `TEXT` | Truncated message body (≤ 300 chars) for the LLM to recognize the thread |
| `expected_reply` | `TEXT?` | Free-form hint about what reply the agent is expecting |
| `delegation_hint` | `TEXT?` | Free-form hint about how a reply should be handled or routed |
| `metadata` | `JSONB?` | Structured delegation context (e.g. `resume_tokens` for multi-turn clarification); capped at 16 KB |
| `created_at` | `TIMESTAMPTZ` | Insert time |
| `expires_at` | `TIMESTAMPTZ` | Auto-expiry deadline |
| `released` | `BOOLEAN` | `true` once an agent explicitly closes the thread |
| `recipient_contact_ids` | `UUID[]?` | Contacts the message was sent to (#2261); `NULL` on rows written before migration 104, which are never shown to a non-principal |
| `recipient_messages` | `JSONB` | Messages those recipients sent while the entry was active, `[{at, from, contact_id, preview, risk_score}]`, the first three and the latest three (#2261) |
| `last_recipient_message_at` | `TIMESTAMPTZ?` | When the latest of those arrived; orders the task-wake list |

A partial index `(expires_at, created_at DESC) WHERE released = false` covers the dispatcher's hot read. A partial GIN index on `recipient_contact_ids` (same predicate) serves the recipient lookup, which uses `@>`.

### `OutboundContextService`

Owns all CRUD against `outbound_context`. Two surfaces:

1. **Full service** — held by the dispatcher and other system-layer code. Methods include `register()`, `getActive(limit)`, `release(id, conversationId?)`, `cleanupExpired()`, and `formatInjectionBlock(entries, originalContent)`.

2. **`ScopedOutboundContext`** — a per-conversation wrapper exposed to skills via the `outboundContext` capability. Pre-binds `conversationId` so skills don't need to know it. Exposes only `register` and `release`, plus `defaultExpiryHours` / `explicitExpiryHours` / `defaultExpiryHoursFor(channelId)` for skills that want to be explicit.

### The `outboundContext` Skill Capability

Send skills and other agents that need to claim reply threads declare `"outboundContext"` in their manifest `capabilities` array. The execution layer wires `ctx.outboundContext: ScopedOutboundContext` at invocation time.

Skills that currently use the capability:

- `email-send` — auto-registers on every successful send; honors explicit `context_bridge` JSON input.
- `email-reply` — same pattern; the registered entry covers the *reply we just sent*, not the original message.
- `signal-send` — same pattern.
- `context-bridge-release` — closes a thread when the LLM detects the conversation has concluded, freeing the slot before TTL expiry. Open to any agent since #1972 (no `allowed_callers`): an agent may release an entry with no delegation hint or one it owns, and the tool refuses an entry whose hint names another agent. To route a reply to that agent, the caller passes the entry id to `delegate` as `outbound_entry_id`; the platform releases the entry when the specialist returns.
- `context-bridge-keep-open` — called by the specialist handling a routed reply to hold the entry open when the exchange still needs another answer from the principal on it (#1972).

A shared helper module `src/dispatch/context-bridge-parse.ts` (not a skill — it's used internally by send-skill handlers) normalizes the optional `context_bridge` JSON string input into the structured `OutboundContextEntry` shape consumed by `register()`.

### Unconditional Auto-Registration

All send-skill handlers register an outbound context entry on success — **regardless of whether the caller passed an explicit `context_bridge` input**. This fixes the v1 bug (#609) where proactive outbounds frequently shipped without a memo and the reply arrived as a context-less inbound.

- **Auto-registered entries** carry the agent ID and content preview only. They expire after the **channel's** default window — 72h on email, 6h on synchronous chat channels.
- **Explicit entries** (caller passed `context_bridge` JSON) carry the full hint set and expire in `explicitExpiryHours` (24h default), raised to the channel default when that is longer so an annotated entry never outlives less than a bare one.
- A caller-specified `expires_in_hours` in the JSON always overrides the defaults, in either direction.

### TTL Configuration

Defaults live under `contextBridge.*` in `config/default.yaml`:

```yaml
contextBridge:
  defaultExpiryHours: 6      # channels with no per-channel entry below
  explicitExpiryHours: 24    # entries with explicit context_bridge JSON
  channelDefaultExpiryHours: # per-channel auto-registration windows
    email: 72
```

The auto-registration TTL is channel-aware because reply rhythms are (#1816): email correspondence runs on business days, so a flat 6h window expired roughly 15 hours before a recipient who answered the next morning, and their reply arrived as an unrecognised cold inbound. Channels absent from `channelDefaultExpiryHours` fall through to `defaultExpiryHours`; raising that global value does not pull a per-channel value down to it. The resolved TTL and its source are logged at registration.

Agent-specific overrides (e.g. `debrief.contextBridgeTtlHours = 48`) are passed via the explicit `context_bridge.expires_in_hours` field by the calling agent.

### Dispatcher Injection

On every **dispatcher-routed principal** inbound (`liveTurn: true`), the dispatcher:

1. Queries `OutboundContextService.getActive()` for the newest non-released, non-expired entries system-wide (conversation-agnostic — proactive sends register under bullpen/scheduler/peer ids that differ from the reply conversation; see ADR-019 / #1817).
2. If any exist, calls `formatInjectionBlock(entries, originalContent)` to prepend an `[ACTIVE OUTBOUND CONTEXT: messages you've sent that may receive replies]` block to the content the coordinator sees.
3. Each block keeps the key name `entry_id` (for `context-bridge-release`) but labels it as an outbound_context UUID — not a Nylas/email message id — plus channel, originating agent, age, expiry-relative time, content preview, and any explicit hint fields.

Non-principal dispatcher inbounds never get that global block — it is principal-audience content (#1848). Voice inbounds never reach this path; `VoiceRuntime` applies the same `liveTurn` gate on its own injection path (#1598). `stampOriginator()` runs once per dispatcher inbound and supplies that signal. It grants `liveTurn` only when the channel authenticated the sender (GHSA-p49r-jqh2-v668), so a message matching the principal's address over SMS, or in email failing SPF, DKIM, DMARC or SPF alignment, gets no global block either; on such a turn the entry tools below are limited as on an outside sender's turn, to the entries sent to the principal, and `context-bridge-clear` is refused (`isUnauthenticatedPrincipal`).

**Recipient-matched block (#2261, Fix B of #1848).** Each entry records the contact IDs it was sent to (`recipient_contact_ids`, written by all five send skills from verified identities; Signal group sends record the members that passed the trust check). A non-principal sender's inbound gets a block of only the active entries sent to them (`getActiveForRecipient`), headed `[ACTIVE OUTBOUND CONTEXT: messages you sent to this sender that may receive replies]`, with the `recipient-outbound-context` turn guidance (act on the entry the message answers, leave the others open). Every gate decides who can see what and fails closed (`Dispatcher.injectRecipientOutboundContext`):

- the sender is a resolved, **verified**, non-blocked contact, and the message is not machine mail;
- the channel authenticated this message's sender (`inboundSenderAuthenticated`: Signal, Slack, the web console, the local CLI, and email with `senderVerified` and an SPF pass aligned with the From domain; never SMS or caller-id voice), since a verified identity alone does not stop a forged From;
- the conversation is **one-to-one** (`inboundIsOneToOne`: a Signal message with `isGroup: false`, a Slack DM, or an email with `curiaRole: 'to'` and `otherRecipientCount: 0`, which the email adapter sets only when it knows its own address). In a group, a channel or a multi-party email the reply would reach people the entry was never sent to.

The recipient block shows what the sender received, the owning agent's id (the hint's leading word) and `bind_reply: true` where set; `expected reply`, the hint's text and the `context` JSON stay on the principal's block. When the block is injected, the dispatcher records the sender's message on those entries (`recipient_messages`, with their contact id and the injection scan's risk score; an email without its Subject line and quoted thread). Principal blocks list the messages under `messages back from its recipients since it was sent`, each JSON-encoded and labelled untrusted, with a flag when the scan scored it. Task wakes list the waking agent's entries that have any as `messages_back_on_open_sends` (up to 10, the waking task's own sends first); a wake an outside contact started lists only the entries sent to that contact and only their own messages, without `expected_reply`, and an unresolved outsider's wake lists none. Placeholders in the wake payload are filled in before the messages are added, so nothing in a contact's words is substituted. On a turn an outside sender started, `context-bridge-release`, `context-bridge-keep-open` and `delegate`'s `outbound_entry_id` refuse any entry not sent to that sender, and `context-bridge-clear` is refused outright (`src/dispatch/outbound-entry-access.ts`). A contact's answer recorded on a principal-owned task leaves it with the principal. A contact merge re-points `recipient_contact_ids` and the recorded messages' contact ids.

The coordinator reads this block, decides whether the inbound is a continuation of an outbound thread, and (if so) delegates to the originating agent (passing the entry as `outbound_entry_id`) — or invokes `context-bridge-release` if the LLM concludes the thread is done and the entry is not another agent's.

### Coordinator Delegation Guidance

The coordinator's system prompt includes explicit guidance for enriching outbound context with delegation hints when delegating to specialists. When the coordinator hands off a task that will produce an outbound message (e.g. asking research-analyst to draft and send an email), it sets the `context_bridge.delegation_hint` to a short instruction the dispatcher will surface back if a reply arrives — for example, *"reply belongs to research-analyst; resume the multi-turn research conversation"*.

### Periodic Cleanup

A scheduled job runs `cleanupExpired()` on a fixed cadence. The dispatcher's read query already filters by `expires_at > now() AND released = false`, so stale rows are invisible to consumers before cleanup runs — cleanup is a storage-hygiene concern, not a correctness concern.

### Cross-References

- [Spec 03 — Skills and Execution](03-tools-and-execution.md): the `outboundContext` capability surface.
- [Spec 04 — Channels](04-channels.md): how `email-send` / `email-reply` / `signal-send` register entries on successful send.
- [Spec 15 — Outbound Safety](15-outbound-safety.md): how outbound-safety gates interact with auto-registration — registration happens on success only, after the safety pipeline has cleared the message.
- [Spec 17 — Meeting Debrief](17-meeting-debrief.md): the debrief agent uses the outbound context bridge with a 48-hour TTL to claim replies to its proactive prompts.
- [ADR-019](../adr/019-delegation-aware-outbound-context.md): the design decision and the v1 → v2 migration rationale.

---

## Migration Path

### Phase 1: Foundation (this spec)

1. **Agent self-identity** — seed Curia's contact record with `is_agent` flag, inject contactId into system prompt
2. **Entity-context assembly function** — shared TypeScript module that assembles the `EntityContext` payload from KG + contacts + connected accounts
3. **`entity-context` skill** — wraps the assembly function as a callable skill for LLM-driven lookups
4. **Execution layer `entity_enrichment`** — manifest declaration triggers automatic pre-enrichment

### Phase 2: Calendar Skill Adoption

5. **Calendar skills adopt the convention** — `calendar-list-events`, `calendar-create-event`, `calendar-find-free-time`, `calendar-check-conflicts` declare `entity_enrichment` in their manifests and receive `ctx.entityContext` with resolved calendar IDs, timezones, and preferences
6. **Remove `calendarId` from skill inputs** — calendar skills no longer accept raw calendar IDs; the entity-context system handles resolution. `calendarId` can remain as a hidden escape hatch but should not appear in the LLM's tool definition.
7. **Update skill descriptions** — remove all guidance about calendar ID lookup; the LLM only thinks in terms of people

### Phase 3: Broader Adoption

8. **Config-store namespaces** — `travel_preferences`, `loyalty_programs`, and similar config-store namespaces adopt entity-context enrichment instead of returning raw key-value lists
9. **Email skills** — when email accounts are added to connected accounts, `email-send`/`email-reply` use entity-context to resolve sender accounts
10. **`entity-lookup` skill** — a new broad-based search skill for resolving any KG entity (orgs, events, places, projects) to entity IDs. Separate from `contact-lookup`, which stays focused on people — contact resolution is identity-sensitive and mistakes there have real consequences (wrong person's calendar, wrong email). `entity-lookup` is more exploratory: fuzzy matching is acceptable, and results are used for context enrichment rather than identity verification.

---

## Integration with Existing Specs

| Spec | Integration Point |
|---|---|
| **01 — Memory System** | Entity context reads from the KG (nodes, edges, facts). The assembly pipeline is a read-only query pattern — it does not write to the KG. Fact categories in the payload map to the KG's `fact` node type. |
| **02 — Agent System** | Agent self-identity (Curia's contact record) is seeded at bootstrap. The agent's contactId is injected into the coordinator's system prompt. |
| **03 — Skills & Execution** | `entity_enrichment` manifest declaration is a new feature of the execution layer. `ctx.entityContext` is a new field on `ToolContext`. The `entity-context` skill is a new local skill. |
| **09 — Contacts & Identity** | Contacts are the identity resolution layer for person entities. Entity-context reads from contacts but does not modify them. The agent's seeded contact record is a new bootstrap step. |

---

## Security Considerations

- **Entity context is read-only.** The assembly pipeline queries the KG, contacts, and connected accounts but never writes. All mutations go through their respective services (ContactService, EntityMemory).
- **No cross-entity leakage.** The entity-context payload includes only the requested entities. A skill asking for Jenna's context does not receive the CEO's connected accounts.
- **Cached context is TTL-bounded, with an archival live-check.** A 5-minute TTL caps staleness for ordinary mutations. Archival is a correctness boundary (#1707): cache hits re-validate `archived_at IS NULL` on the entity node, and DreamEngine flushes the cache after a decay pass that archives anything. Per-mutation invalidation (`clearCacheForEntity`) exists but is not yet wired to the contact/KG write paths (see Known Deficiencies). Stale *preferences* from an unwired write are a convenience issue; stale *retired* knowledge is not served.
- **Agent self-identity is seeded, not self-created.** Curia's contact record is created during bootstrap by the orchestrator, not by the agent itself. The agent cannot modify its own identity.
- **LLM sees entity IDs, not raw KG internals.** The payload exposes curated facts with labels, not raw JSONB properties or internal node IDs beyond what's needed for skill invocation.

---

## Resolved Design Decisions

1. **Fact categorization: freeform with convention.** The `category` field is a plain string, not an enum. Common values (`preference`, `identifier`, `location`, `scheduling`, `faith`, etc.) emerge by convention. No schema enforcement — new categories appear naturally as the KG grows.

2. **Connected account discovery: proactive.** The resolved design has the pipeline, on finding an entity with no connected accounts, check available providers (e.g., Nylas) and surface discoverable accounts in the payload — not auto-linked; the LLM prompts the user to confirm. This is the decided approach, not yet the implemented one: the `discoveredAccounts` field is still pending (see [Known Deficiencies](#known-deficiencies)).

3. **Entity search: separate `entity-lookup` skill.** `contact-lookup` stays focused on people — identity resolution is high-stakes and mistakes have real consequences. A new `entity-lookup` skill handles broad KG search (orgs, events, places, projects) where fuzzy matching is acceptable.

4. **Batch performance: deferred.** Multi-entity lookups will use sequential queries initially. Batch optimization (single DB round-trip) can be added when performance data shows it's needed.

5. **Partial enrichment: deferred.** All skills receive the full context payload. <!-- TODO: add partial enrichment (e.g., "only connected accounts, skip relationships") if profiling shows the full payload is wasteful for simple skills -->

---

## Known Deficiencies

- **Proactive account discovery** — the `discoveredAccounts` field in the entity-context assembly pipeline is not yet implemented.
- **Cache invalidation on mutations is not wired** — `EntityContextAssembler.clearCacheForEntity()` exists and is unit-tested, but no contact/KG write path (`ContactService`, `EntityMemory`) actually calls it. Cached entity context for ordinary mutations (renames, new facts) is bounded only by the 5-minute TTL. Archival is handled separately: cache hits re-check `archived_at`, and DreamEngine flushes the cache after a decay pass that archives (#1707). Remaining gap is convenience-level staleness, not retired knowledge leaking back into context.
- **Calendar `entity_enrichment` manifests** — calendar skills do not yet declare `entity_enrichment` in their manifests. (#544)
- **Remove `calendarId` from tool definitions** — `calendarId` has not yet been removed from LLM-visible tool definitions; pending cleanup.
- **Calendar integration test** — the end-to-end "What's on Jenna's calendar?" integration test is not yet implemented. (#544)
- **`entity-lookup` skill** — the broad KG entity search skill (orgs, events, places) is not yet implemented.
- **Knowledge-skills adoption** — knowledge skills (travel-preferences, loyalty-programs, etc.) have not yet adopted entity context enrichment.
- **Email-skills adoption** — email skills adoption is not yet implemented (pending email connected accounts).
