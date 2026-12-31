# 10 — Audit Log Hardening

*The existing audit system (spec 06) captures every bus event in an append-only, write-ahead log with causal tracing. This spec levels it up to meet industry standards for governance, regulatory compliance, and AI-specific auditability — informed by NIST AI RMF, EU AI Act, OWASP LLM Top 10, CADF, SOC 2, and W3C PROV.*

## Motivation

Curia's audit log already does the hard structural work: write-ahead persistence, append-only guarantees, causal chains via `parent_event_id`, and secret redaction. What it lacks is:

1. **Field richness** — events store a JSONB blob but don't expose structured who/what/why fields for fast querying
2. **LLM provenance** — no record of which model version produced which output, or what it cost
3. **Tamper evidence** — append-only by convention, but not cryptographically verifiable
4. **Source attribution** — causal event chains exist, but there's no record of which knowledge graph entities or memory records informed a decision
5. **Human-in-the-loop records** — approval/rejection decisions are logged as events, but don't capture the full decision context (who approved, what they saw, how long they deliberated)

These gaps matter because regulators, auditors, and future-us-doing-incident-response all need answers that the current schema can't efficiently provide.

---

## Schema Evolution

### New Columns on `audit_log`

Add structured, indexed columns alongside the existing JSONB `payload`. The payload remains the full event record; these columns are denormalized for queryability.

```sql
ALTER TABLE audit_log
  ADD COLUMN action         TEXT,            -- controlled vocabulary (see Action Taxonomy below)
  ADD COLUMN outcome        TEXT,            -- 'success' | 'failure' | 'pending' | 'denied' | 'error'
  ADD COLUMN target_type    TEXT,            -- resource type acted upon (e.g., 'contact', 'kg_node', 'email', 'skill')
  ADD COLUMN target_id      TEXT,            -- identifier of the target resource
  ADD COLUMN initiator_type TEXT,            -- 'human' | 'agent' | 'system' | 'scheduler'
  ADD COLUMN initiator_id   TEXT,            -- specific actor (sender email, agent name, 'scheduler')
  ADD COLUMN entry_hash     TEXT;            -- SHA-256 hash of this record + previous hash (see Tamper Evidence)

CREATE INDEX idx_audit_action ON audit_log (action);
CREATE INDEX idx_audit_outcome ON audit_log (outcome) WHERE outcome IS NOT NULL;
CREATE INDEX idx_audit_target ON audit_log (target_type, target_id) WHERE target_type IS NOT NULL;
CREATE INDEX idx_audit_initiator ON audit_log (initiator_type, initiator_id) WHERE initiator_type IS NOT NULL;
```

**Migration strategy:** These columns are all nullable. Existing rows get `NULL` values. New events populate them via the audit logger's field extraction logic (see below). No backfill required — the JSONB payload retains the full record for historical events.

### Field Extraction

The audit logger extracts structured fields from each event payload before INSERT. Extraction rules are deterministic and based on event type:

| Event Type | `action` | `outcome` | `target_type` / `target_id` | `initiator_type` / `initiator_id` |
|---|---|---|---|---|
| `inbound.message` | `receive` | `success` | `conversation` / conversationId | `human` / senderId |
| `agent.task` | `delegate` | `pending` | `agent` / agentId | `system` / `dispatch` |
| `agent.response` | `respond` | `success` | `conversation` / conversationId | `agent` / agentId |
| `agent.task.input_injected` | `inject` | `success` | `conversation` / conversationId | `human` / senderContactId |
| `outbound.message` | `send` | `success` | `conversation` / conversationId | `system` / `dispatch` |
| `outbound.no_reply` | `suppress` | `success` | `conversation` / conversationId | `system` / `dispatch` |
| `outbound.delivered` | `deliver` | `success` | `conversation` / conversationId | `channel` / channelId |
| `outbound.judge` | `judge` | from payload.outcome (`success`/`denied`/`error`) | `conversation` / conversationId | `system` / `dispatch` |
| `tool.invoke` | `execute` | `pending` | `skill` / toolName | `agent` / agentId |
| `tool.result` | `execute` | from `result.success` | `skill` / toolName | `agent` / agentId |
| `memory.store` | `create` | `success` | `kg_node` / nodeId | `agent` / agentId |
| `memory.query` | `read` | `success` | `knowledge_graph` / queryType | `agent` / agentId |
| `contact.resolved` | `resolve` | `success` | `contact` / contactId | `system` / `dispatch` |
| `contact.unknown` | `resolve` | `failure` | `contact` / senderId | `system` / `dispatch` |
| `message.held` | `hold` | `pending` | `message` / heldMessageId | `system` / `dispatch` |

**Design note on `outbound.message` initiator:** The initiator is attributed to `system/dispatch` because the dispatch layer performs the send. To find the upstream agent that composed the response, follow the `parent_event_id` chain back to the `agent.response` event. This keeps the extraction logic simple (no parent lookups) while the causal chain preserves full attribution for deeper queries.

**Design note on `outbound.delivered` vs `outbound.message`:** `outbound.message` is emitted by `dispatch` when an `agent.response` is translated into a send request — it records *intent to send* along the `agent.response → outbound.message → channel` path. `outbound.delivered` is emitted by the channel layer's outbound gateway immediately after a successful wire-level send (email accepted by Nylas, Signal accepted by the daemon) and records *confirmed wire-level delivery*. The two coexist because not every send originates from an `agent.response`: skill-invoked sends (`signal-send`, `email-send`, `email-reply`, etc.) bypass the dispatch translation path entirely. `outbound.delivered` is therefore the canonical "did something actually leave the building?" audit event — security reviews counting outbound traffic should query `outbound.delivered`, not `outbound.message`.

This extraction happens in the audit logger, not in the event factories. The event factories remain unchanged — they produce domain events, not audit records. The audit logger is the translation layer.

### Extraction Failure Policy

If a mapped payload field is missing or has an unexpected type, the audit logger:
1. Sets the structured column to `'[EXTRACTION_FAILED]'` (not NULL — distinguishes extraction failures from pre-migration rows which are NULL)
2. Logs a warning via pino with the event ID and the field that failed
3. Still writes the audit row (never drops an event due to extraction failure — the JSONB payload is always the source of truth)

For event types not in the extraction mapping table (e.g., future event types added before the mapping is updated), all structured columns are NULL. This is expected, not an error — but the audit logger logs a `debug`-level message noting the unmapped event type so it's discoverable.

### Action Taxonomy

A controlled vocabulary for the `action` column. Inspired by CADF and FHIR AuditEvent's C/R/U/D/E model, extended for agent-specific actions:

| Action | Meaning |
|---|---|
| `create` | New resource created (KG node, contact, scheduled job) |
| `read` | Resource queried or retrieved |
| `update` | Existing resource modified |
| `delete` | Resource removed |
| `execute` | Skill or tool invoked |
| `delegate` | Task routed to an agent |
| `respond` | Agent produced a response |
| `send` | Outbound message delivered |
| `suppress` | Outbound delivery explicitly declined (`NO_REPLY`) or otherwise withheld by policy |
| `receive` | Inbound message accepted |
| `inject` | A same-contact follow-up was drained into a live turn (`agent.task.input_injected`, #2018). `task_id` is the host turn, not a payload field named `taskId` |
| `resolve` | Identity or contact resolution attempted |
| `hold` | Message held pending human review |
| `approve` | Human approved a pending action |
| `deny` | Human denied a pending action |
| `authenticate` | Authentication attempted |
| `escalate` | Action escalated to human oversight |
| `configure` | System configuration changed |
| `judge` | Stage-2 outbound LLM judge recorded a decision (#1911) |
| `record` | Harness recorded the requester evidence shown to a delegated specialist (`delegation.requester_context`, #1859) |

New actions can be added as new event types are introduced. The `action` column is a TEXT field, not an enum, to avoid migration churn.

---

## LLM Call Provenance

*Required by NIST AI 600-1, EU AI Act Article 12, OWASP LLM Top 10 (LLM10).*

Every LLM API call made by the agent runtime must produce a structured provenance record in the audit log. This is a new event type, not a modification to existing events.

### New Event Type: `llm.call`

```typescript
interface LlmCallPayload {
  agentId: string;
  conversationId: string;
  // Model provenance — what was requested vs. what actually ran
  requestedModel: string;       // e.g. 'claude-sonnet-4-6'
  actualModel: string;          // from the API response (may differ if provider aliases)
  provider: string;             // 'anthropic' | 'openai' | 'ollama'
  // Token accounting
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;     // computed from provider pricing at call time
  // Timing
  latencyMs: number;
  // Upstream correlation — enables cross-referencing with the provider's own audit logs
  providerRequestId: string;    // Anthropic: x-request-id header; OpenAI: x-request-id header
  // Content fingerprints — not the full prompt/response (those go in a separate table),
  // but enough to verify integrity
  promptHash: string;           // SHA-256 of the full prompt (system + messages + tools)
  responseHash: string;         // SHA-256 of the full response content
  // Sampling — what was actually sent on the provider request (#2038)
  temperature?: number | null;  // finite number when set; null when the request omitted it
  // Reasoning (ADR-048 §5)
  reasoningTokens?: number | null;      // subset of outputTokens; null when the provider reported none
  reasoningEffort?: ReasoningEffort | null; // effort sent; null when the request sent none (provider default)
  upstreamProvider?: string | null;     // OpenRouter's serving endpoint (e.g. 'CoreWeave'); null elsewhere
  reasoningBlocksDropped?: number;      // passed-back blocks the prefix guard dropped; 0 when none
}
```

The `llm.call` event is published by the agent runtime after every LLM API call completes. Its `parentEventId` references the `agent.task` event that triggered it. Multiple `llm.call` events can trace to the same task (multi-turn tool-use loops produce one per LLM round-trip).

### Bus Layer Permissions for New Event Types

These new event types require updates to the layer permissions table in [spec 06](06-audit-and-security.md):

| Event Type | Publishing Layer | Rationale |
|---|---|---|
| `llm.call` | `agent` | The agent runtime makes LLM calls; add to agent's publish allowlist |
| `human.decision` | `dispatch` | Approval gates are enforced at the dispatch layer |
| `config.change` | `system` | Bootstrap orchestrator runs at system level (already has ALL permissions) |

### Prompt & Response Archive

Full prompts and responses are stored in a separate table, not in the audit log payload. This keeps audit log rows small (fast scans) while preserving full replay capability.

```sql
CREATE TABLE llm_call_archive (
  audit_event_id    UUID PRIMARY KEY REFERENCES audit_log(id),
  prompt            JSONB NOT NULL,       -- full message array as sent to the LLM API
  response          JSONB NOT NULL,       -- full response object from the LLM API
  tool_definitions  JSONB,                -- tool schemas provided in this call (nullable if none)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

**Transaction atomicity:** The `audit_log` INSERT and `llm_call_archive` INSERT must be in the same database transaction. If either fails, both roll back. This prevents orphaned audit rows that reference a nonexistent archive record. The FK from `llm_call_archive.audit_event_id` to `audit_log.id` points from archive to audit (not the reverse), so when archive rows are purged at retention, no FK violation occurs — the audit_log row outlives the archive row.

**Redaction:** The existing redaction layer processes prompts and responses before archive write. Secrets and PII patterns are stripped per the same rules used for audit log payloads. **If redaction fails** (malformed content, unexpected binary data), the archive write is skipped — never fall back to writing unredacted content. The `audit_log` row for the `llm.call` event is still written (it contains hashes, not raw content). A high-severity error is logged via pino with the event ID and redaction failure reason.

**Config kill-switch:** `audit.llmCallArchive.enabled` in `config/default.yaml` (default `true`). When `false`, `AuditLogger` skips archive writes even if the `llm.call` event carries archive content — operators can kill the store fast if redaction misses something. Provenance hashes on the `llm.call` audit row still write.

**Reasoning:** OpenRouter responses may include the model's reasoning. The archive response records that text, the reasoning-token count, and `reasoningOmitted` (`empty` or `encrypted`) when the token count is non-zero but no readable reasoning came back. `audit.llmCallArchive.includeReasoning` (default `true`) drops the reasoning string from new rows when `false`; token counts and the rest of the archive still write. The text is redacted with the rest of the row and is not encrypted at rest. Null bytes are stripped from prompt, response, and tool definitions before insert so one U+0000 cannot roll back the `llm.call` audit row.

**Retention:** The `llm_call_archive` is large (prompts and responses can be several KB each). Hot retention is `audit.llmCallArchive.hotRetentionDays` (default 90); DreamEngine's decay pass DELETEs older rows, on a schedule that survives restarts (#3049). Cold archive to compressed JSONL on disk remains a later-phase job. The `audit_log` row (with hashes) is retained per the standard audit retention schedule.

**Encryption-at-rest:** Phase 1 stores redacted JSONB in Postgres plaintext (same class as other sensitive tables). Application-level or column encryption for the archive is an explicit follow-up — until then treat the table as a plaintext concentration of conversational content with best-effort redaction.

**Why separate tables:** The audit log is optimized for fast, indexed queries ("show me all actions by agent X on contact Y"). Storing multi-KB prompts inline would bloat the table and slow scans. The archive is optimized for replay ("show me exactly what the LLM saw when it made decision Z"). Different access patterns, different tables.

---

## Source Attribution

*Required by EU AI Act Article 12 (reference databases queried), OWASP LLM08 (vector/embedding weaknesses).*

When an agent's response is informed by data retrieved from the knowledge graph, working memory, or contacts database, the audit record must capture which specific sources were consulted. The existing `memory.query` event type captures that a query happened and how many results were returned — but not which results.

### Enriched Memory Query Payload

Extend `MemoryQueryPayload` with a `resultIds` field:

```typescript
interface MemoryQueryPayload {
  agentId: string;
  conversationId: string;
  queryType: string;
  queryParams: Record<string, unknown>;
  resultCount: number;
  // New: specific results returned by the query (for attribution)
  results: Array<{
    id: string;                   // KG node ID, contact ID, or working memory key
    score?: number;               // cosine similarity score (for vector queries; omitted for exact lookups)
  }>;
}
```

This creates a traceable link from any response back to its data sources. Memory queries and LLM calls are siblings under the same `agent.task` parent (memory is queried to assemble context *before* the LLM call). The chain is: `agent.task` → `memory.query` (with `resultIds`) + `llm.call` → `agent.response`. In tool-use loops, the LLM can also trigger additional memory queries mid-conversation, producing nested `llm.call` → `memory.query` → `llm.call` chains. Either way, given a response you can reconstruct exactly which knowledge graph entities informed it by collecting all `memory.query` events that share the same `agent.task` parent.

### Skill Data Access Logging

Skills that read external data (email-reader, calendar-reader, web-fetcher) should include a `sourcesAccessed` field in their `tool.result` payload:

```typescript
// Convention for skill result data when external sources are consulted
interface ToolResultWithSources {
  success: true;
  data: unknown;
  sourcesAccessed?: Array<{
    type: string;       // 'email' | 'calendar_event' | 'url' | 'file'
    identifier: string; // message ID, event ID, URL, path
  }>;
}
```

This is a convention, not a type enforcement — skills are responsible for populating it. The audit log captures whatever the skill returns. Skills that don't access external sources omit the field. To prevent silent omission, skills whose manifests declare external data sources (via a `dataSources` field in `tool.json`) should be validated at test time: a lint/test checks that their results include `sourcesAccessed` when `success: true`.

---

## Tamper Evidence

*Informs NIST SP 800-92 / SOC 2 CC7.2 integrity controls. Phase 1 is an honesty-scoped foundation — see "What Phase 1 detects" below.*

### Hash Chain

Each hashed audit log entry includes a SHA-256 hash computed over its content and the previous hashed entry's hash, forming a verifiable chain. Chain order is the monotonic `seq` BIGSERIAL column — **not** wall-clock `timestamp`. `timestamp` always stores the factual `event.timestamp` verbatim.

**Computation:**

```
entry_hash = SHA-256(canonical_json({
  id, timestamp, event_type, source_layer, source_id,
  payload, conversation_id, task_id, parent_event_id,
  action, outcome, target_type, target_id,
  initiator_type, initiator_id
}) + previous_entry_hash)
```

- The first hashed entry chains from a fixed public genesis constant: `SHA-256("curia-audit-genesis-v1")`
- `canonical_json` sorts keys alphabetically and uses deterministic formatting (no whitespace) to prevent false positive alerts from JSON key-ordering variations
- `seq` is **not** part of the hashed field set (ordering key only)
- Pre-hardening rows with NULL `entry_hash` are skipped by verify; the chain is defined only over hashed rows
- Head select / verify walk: `ORDER BY seq` (ASC for verify, DESC LIMIT 1 for head)

**What Phase 1 detects (and what it does not):** The public genesis + public SHA-256 algorithm detect **accidental corruption and naive / unsophisticated tampering** (e.g. flipping a column without recomputing hashes). They do **not** stop a knowledgeable insider with DB write access: that actor can disable the append-only trigger, edit a row, and recompute every subsequent `entry_hash` into a chain that verifies clean. Truncation is also invisible today — deleting all hashed rows makes verify pass vacuously; deleting a contiguous recent suffix leaves a shorter but internally consistent chain. Phase 1 therefore must **not** be claimed as SOC 2 CC7.2 / NIST 800-92 "tamper evidence" on its own.

**Next phase (genuine tamper evidence) — not in Phase 1:**
1. **HMAC-SHA256** with a key held outside the DB (vault/KMS), so re-deriving the chain requires stealing the key too
2. **External head-hash anchoring** — periodically publish `(head_hash, count)` to an append-only out-of-band store (object-lock/WORM, transparency log, or signed daily artifact) so truncation and wholesale rewrite are detectable

**Serialization ceiling:** Every bus event's write-ahead path does `pool.connect()` → `BEGIN` → `pg_advisory_xact_lock(global)` → head SELECT → INSERT → COMMIT before subscriber delivery. At ~425 events/day this is fine; the lock is a known global-serialization ceiling if throughput grows by orders of magnitude. **Invariant:** never publish a bus event from inside the audit write transaction — that re-enters `log()` on another pooled client and deadlocks on the same advisory lock. `AuditLogger` asserts this with `AsyncLocalStorage` depth tracking. Chain head is always re-read under the lock; there is no in-memory previous-hash cache.

**Bootstrapping:** On startup, `seedHashChain()` confirms the schema and logs the current head (`ORDER BY seq DESC LIMIT 1`). It does not cache chain state — every write re-reads under the lock. Empty table → genesis.

**Verification:** `pnpm audit:verify` (`scripts/audit-verify.ts`) walks hashed rows `ORDER BY seq ASC`, recomputing hashes and reporting the first broken link (if any). O(n) over the full audit log — periodic runs only. Run locally with `pnpm audit:verify`, or against a deployed instance with `pnpm --prefix /opt/curia tsx --env-file=.env scripts/audit-verify.ts`.

### Merkle Checkpoints (Future)

For efficient single-entry verification without walking the full chain, periodically compute Merkle tree roots over batches of entries (e.g., every 1000 records or every hour). Store roots in a separate `audit_checkpoints` table. This enables O(log n) verification of any individual entry via a Merkle proof.

Merkle checkpoints complement (they do not replace) HMAC + external anchoring for insider-resistant integrity.

---

## Human-in-the-Loop Decision Records

*Required by EU AI Act Article 14, US Treasury AI RMF (2026), emerging HITL audit standards.*

When a human approves, denies, or reviews an agent action, the audit record must capture the full decision context — not just the outcome.

### New Event Type: `human.decision`

```typescript
interface HumanDecisionPayload {
  // What was decided
  decision: 'approve' | 'deny' | 'modify' | 'escalate' | 'timeout';
  // Who decided
  deciderId: string;            // sender ID of the human who made the decision
  deciderChannel: string;       // channel through which the decision was made
  // What they were deciding on
  subjectEventId: string;       // the audit event ID of the action that required human review
  subjectSummary: string;       // human-readable description of what was being decided
  // Decision context
  contextShown: string[];       // list of information items presented to the human
  rationale?: string;           // optional: reason provided by the human
  // Timing
  presentedAt: Date;            // when the decision was presented to the human
  decidedAt: Date;              // when the human responded
  // What would have happened without intervention
  defaultAction: string;        // 'block' | 'allow' | 'queue' — the system's default if no human responded
  // Autonomy context
  autonomyTier?: string;        // which autonomy tier was in effect (e.g., 'unknown_sender', 'elevated_skill')
}
```

This event type is used for:
- Outbound email approval gate (issue #35)
- Unknown sender identify/dismiss/block decisions
- Elevated skill first-use approval
- Any future human-in-the-loop gate

The `presentedAt` / `decidedAt` timestamps capture time-to-decide, which is relevant for both compliance (EU AI Act's "demonstrable human oversight") and UX analysis (are approval gates too frequent? too slow?).

### Decision Timeout Logging

When a human decision times out (configurable per gate), the system logs a `human.decision` event with `decision: 'timeout'` and `decidedAt` equal to the timeout timestamp. The `defaultAction` field records what the system did in the absence of a human response.

---

## Agent Configuration Change Tracking

*Recommended by ISACA (2025) for agent identity governance.*

When agent YAML configurations change (detected at startup by comparing against a stored hash), emit a `config.change` event:

```typescript
interface ConfigChangePayload {
  configType: 'agent' | 'skill' | 'channel' | 'system';
  configId: string;             // agent name, skill name, channel ID, or 'system'
  previousHash: string;         // SHA-256 of the previous config content
  currentHash: string;          // SHA-256 of the new config content
  changedFields: string[];      // top-level keys that differ (e.g., ['system_prompt', 'error_budget'])
}
```

Full before/after config values are stored in the audit log's JSONB `payload` column directly. Agent YAML files are typically a few KB — well within reason for JSONB, and small enough that a separate archive table isn't warranted. The payload includes `previousConfig` and `currentConfig` fields alongside the `ConfigChangePayload` fields above.

**Detection:** At startup, the bootstrap orchestrator hashes each agent/skill/channel config file and compares against the last `config.change` event for that `configId`. If the hash differs, a new event is emitted. On first boot (no prior events for a `configId`), emit a `config.change` event with `previousHash: 'none'` to capture the initial config state.

**Limitation:** This is startup-only detection. Config files modified on disk while the system is running are not detected until the next restart. If hot-reload is added in the future, the config watcher must also emit change events. This is lightweight (SHA-256 of YAML files) and requires no file-watching infrastructure.

**Admin settings are tracked apart from this.** Instance-level settings saved from the console (`operator`, `messaging_route`, `voice_route`, `setup.completed_at`) live in the typed `settings` store, outside the knowledge graph ([ADR-067](../adr/067-typed-key-value-settings-store.md), #2709, migration 132). Every write also appends a `settings_history` row (key, old value, new value, `updated_by`, `changed_at`), and a trigger refuses `UPDATE` and `DELETE` on that table, as on `audit_log`. That table, not a `config.change` event, answers "who changed this setting, and when"; the console's operator page shows it.

---

## Retention Policy

*Required by EU AI Act Article 19 (6-month minimum), SOC 2 (12-month observation period).*

This section supersedes the retention strategy in [spec 08](08-operations.md). The implementation trigger remains as described there (`audit_log` exceeding 1 GB, estimated ~2029), but the tier definitions below establish the target policy for when that trigger fires:

| Tier | Data | Hot (Postgres, indexed) | Warm (Postgres, partitioned) | Cold (compressed JSONL on disk) |
|---|---|---|---|---|
| **Critical** | `audit_log` rows with `action` in (`approve`, `deny`, `authenticate`, `configure`, `escalate`) | 12 months | 12-36 months | 3+ years |
| **Standard** | All other `audit_log` rows | 6 months | 6-18 months | 18 months - 3 years |
| **Bulk** | `llm_call_archive` (prompts/responses) | 90 days | 90 days - 12 months | 12 months - 3 years |

**Implementation:** Postgres declarative partitioning by month on `audit_log.timestamp`. The partition promotion/demotion is a scheduled job (manual for launch, automated later). Cold storage archival writes partitions to compressed JSONL files in the `ceo-deploy` data volume.

**For launch:** No partitioning needed (volume is too low to matter). The retention tiers define the *policy* — implementation triggers when any tier's hot window is exceeded.

---

## CloudEvents Envelope (Future)

*For interoperability with external SIEM/log aggregation systems.*

When Curia's audit events need to be exported to an external system (Datadog, Grafana Loki, Splunk, or a compliance platform), wrap them in the [CloudEvents v1.0](https://cloudevents.io/) envelope format:

```json
{
  "specversion": "1.0",
  "id": "audit-event-uuid",
  "source": "curia://dispatch/coordinator",
  "type": "io.curia.audit.agent.task",
  "time": "2026-03-28T14:30:00Z",
  "subject": "conversation-uuid",
  "datacontenttype": "application/json",
  "data": { }
}
```

The `cloudevents` npm package (v10, CNCF, actively maintained) provides serialization, deserialization, and protocol bindings. This is an export-time transformation — the internal audit log schema remains unchanged.

**For launch:** Not needed. The single-tenant VPS queries Postgres directly. CloudEvents wrapping becomes relevant when an external log aggregator is added to the deployment.

---

## Standards Alignment Summary

This table maps each change in this spec to the standards that require or recommend it:

| Change | NIST AI RMF | EU AI Act | OWASP LLM | SOC 2 | NIST 800-92 |
|---|---|---|---|---|---|
| Structured audit fields (action, outcome, initiator, target) | -- | Art. 12 | -- | CC7.2 | Yes |
| LLM call provenance (model, tokens, cost, provider ID) | AI 600-1 | Art. 12 | LLM10 | -- | -- |
| Prompt/response archive | AI 600-1 | Art. 12 | LLM01, LLM09 | -- | -- |
| Source attribution (resultIds on memory queries) | -- | Art. 12 | LLM08 | -- | -- |
| Hash-chain integrity check (Phase 1: accidental/naive tampering only; HMAC + external anchor required for CC7.2 / 800-92-grade evidence) | -- | -- | -- | Partial* | Partial* |
| HITL decision records | -- | Art. 14 | LLM06 | CC7.2 | -- |
| Agent config change tracking | -- | Art. 19 | LLM03 | CC7.2 | Yes |
| Retention tiers | -- | Art. 19 | -- | 12-month | Yes |
| CloudEvents envelope | -- | -- | -- | -- | -- |

---

## Implementation Sequence

This spec is designed to be implemented incrementally. Each phase is independently valuable.

### Phase A: Structured Fields + LLM Provenance

1. Migration: add `action`, `outcome`, `target_type`, `target_id`, `initiator_type`, `initiator_id` columns to `audit_log`
2. Field extraction logic in `AuditLogger.log()` (the mapping table above)
3. New `llm.call` event type in `events.ts` + emission from `agents/llm/` providers
4. Migration: create `llm_call_archive` table
5. Archive write logic in the agent runtime (after each LLM call)

**Validates:** NIST AI 600-1 model provenance, EU AI Act Article 12, OWASP LLM10, SOC 2 CC7.2 structured logging.

### Phase B: Tamper Evidence + Source Attribution

6. Migration: add `entry_hash` column to `audit_log`
7. Hash chain computation in `AuditLogger.log()` (~30 lines)
8. `pnpm audit:verify` maintenance script (`scripts/audit-verify.ts`)
9. Extend `MemoryQueryPayload` with `results` array (id + optional score)
10. `sourcesAccessed` convention for skill results

**Validates (Phase 1 scope):** accidental/naive chain breakage detection + EU AI Act Article 12 reference data tracking. Full NIST 800-92 / SOC 2 CC7.2 tamper evidence waits on HMAC + external head-hash anchoring (next phase).

### Phase C: HITL Records + Config Tracking

11. New `human.decision` event type + emission from approval gates
12. New `config.change` event type + detection at startup
13. Retention tier definitions in config (policy, not enforcement)

**Validates:** EU AI Act Article 14 human oversight, Article 19 retention, ISACA agent identity governance.

### Phase D: Operational Maturity (Future)

14. Postgres declarative partitioning on `audit_log`
15. Cold storage archival job
16. CloudEvents export adapter
17. Merkle checkpoints

---

## Status

Phase 1 of this spec (#1383) — structured columns, field extraction, hash chain,
`llm_call_archive`, and `pnpm audit:verify` — has shipped. Remaining items below
are later phases and should be filed as GitHub issues (labeled `audit`) as they're
prioritized.

### Shipped — Phase 1 ([#1383](https://github.com/josephfung/curia/issues/1383))

- Migration: structured columns on `audit_log` (`action`, `outcome`, `target_type`, `target_id`, `initiator_type`, `initiator_id`) plus `entry_hash`
- Migration: monotonic `seq` BIGSERIAL for chain/verify order (timestamp stays factual)
- Field extraction logic in `AuditLogger.log()` (spec mapping + `[EXTRACTION_FAILED]` sentinel)
- `llm.call` event emission with provenance fields (already present before #1383; typed non-persisted `archive` field)
- `llm_call_archive` table + redacted atomic write; config kill-switch + hot TTL purge via DreamEngine
- Hash chain on every write (`ORDER BY seq`); advisory-lock serialization; nested-publish deadlock assertion
- Offline verify via `pnpm audit:verify` (`scripts/audit-verify.ts`) — not a `curia` CLI (no CLI harness exists)
- Consumer adoption: `AuditLogRepo`, activity-log, diagnostics audit-query/audit-trace, trust-gate, antfarm interpreter, diagnostics agent prompt
- `resolve-time-window` (#1592) — turns a natural-language time reference ("around 11:44am", "8-9am yesterday", "last 2 hours") into the strict zone-bearing ISO `since`/`until` pair `audit-query` requires, plus a human-readable `interpretation` so a wrong window is visible rather than silently searched. Read-only, `allowed_callers: ["diagnostics"]`. Without it the diagnostics agent could not query a past time window at all — hand-formatted timestamps were rejected and the failure read as "nothing happened".

### Outstanding work — later phases

- **HMAC-SHA256 + external head-hash anchoring** (upgrade Phase 1 chain to genuine tamper evidence)
- Encryption-at-rest for `llm_call_archive`
- Cold archive of purged archive rows to compressed JSONL
- `MemoryQueryPayload` extended with `results` array (id + optional score)
- `sourcesAccessed` convention documented and adopted in existing skills
- `human.decision` event type emitted from approval gates (event type exists; emission coverage may still be incomplete)
- `config.change` event type + startup detection
- Monitoring query: detect `[EXTRACTION_FAILED]` values in structured columns
- Monitoring query: detect `llm.call` audit rows with no corresponding `llm_call_archive` row
- Merkle checkpoints / CloudEvents export / partitioning (Phase D)
