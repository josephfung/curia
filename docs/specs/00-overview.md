# Curia Framework — Architecture Overview

**Date:** 2026-03-24
**Status:** Approved

## Spec Index

| # | Document | Scope |
|---|----------|-------|
| 00 | This file | Architecture, layers, bus, message flow, design principles |
| 01 | [Memory System](01-memory-system.md) | Knowledge graph, entity memory, working memory, Bullpen, embeddings |
| 02 | [Agent System](02-agent-system.md) | Agent definition, lifecycle, state, execution modes, LLM providers |
| 03 | [Skills & Execution](03-tools-and-execution.md) | Local skills, MCP, discovery, secrets, permissions, allowed_callers |
| 04 | [Channels](04-channels.md) | Adapter interface, CLI, HTTP, Signal, Email, Slack, SMS, Voice channels, message normalization |
| 05 | [Error Recovery](05-error-recovery.md) | Error budgets, state continuity, pattern detection, failure model |
| 06 | [Audit & Security](06-audit-and-security.md) | Audit log, redaction, tool sanitization, intent drift, security |
| 07 | [Scheduler](07-scheduler.md) | Job model, cron, one-shot, persistent tasks, burst execution, stale-job cleanup |
| 08 | [Operations](08-operations.md) | Config, deployment, health checks, logging, project structure, container security |
| 09 | [Contacts & Identity](09-contacts-and-identity.md) | Contact resolution, identity verification, unknown sender policy, authorization, channel identity linking, canonical attributes |
| 10 | [Audit Log Hardening](10-audit-log-hardening.md) | Structured audit fields, LLM provenance, tamper evidence, source attribution, HITL records |
| 11 | [Entity Context Enrichment](11-entity-context-enrichment.md) | Entity model, KG-backed sender/entity profiles, context assembly, agent self-identity, skill convention, delegation-aware outbound context bridge |
| 12 | [Knowledge Graph Web Explorer](12-knowledge-graph-web-explorer.md) | Knowledge graph browser, relationship visualization, entity memory viewer |
| 13 | [Office Identity](13-office-identity.md) | Persona config, voice settings, runtime identity injection |
| 14 | [Autonomy Engine](14-autonomy-engine.md) | Global score, autonomy bands, skill action_risk, per-task prompt injection, CEO controls |
| 15 | [Outbound Safety](15-outbound-safety.md) | Content filter, display name sanitization, caller verification, LLM-as-judge gateway |
| 16 | Smoke Test Framework (retired) | Removed 2026-11; behavior tests are the scenario suite ([`tests/scenarios/README.md`](../../tests/scenarios/README.md), [`docs/dev/behavior-tests.md`](../dev/behavior-tests.md)) |
| 17 | [Meeting Debrief](17-meeting-debrief.md) | Proactive debrief agent, detection pipeline, follow-up execution via Bullpen-through-coordinator |
| 18 | [Onboarding](18-onboarding.md) | Host bootstrap (`pnpm run setup` / `install.sh`), operator Setup page at `/setup`, `setup-wizard` setup guide, principal onboarding (homework, deep dive, first conversation) |
| 19 | [Tasks, Backlog & Resumable Projects](19-tasks-and-backlog.md) | `tasks` table (promoted from `agent_tasks`), `task-*` tools, `tasks`/`documents` skills, BacklogHeartbeat, digest backlog sections, project decomposition; resumable-execution contract (checkpoint/pause), `plan` primitive, frontier advancement, throughput telemetry, adaptive re-planning, principal-facing escalation |
| 20 | [Agent Document Workspace (OKF)](20-agent-document-workspace.md) | OKF `working_documents` store, `doc-*` skills, backlink index, accumulator spill, `/scratch` TTL sweep, KG distillation |
| 21 | [Ant Farm Visualization](21-antfarm-visualization.md) | Pixel-art office replay of the audit log, `@curia/antfarm` SPA (Phaser + React), event→directive interpreter, timeline/stream/asset routes, scoped CSP |

---

## Context

After auditing four open-source agent frameworks (agentsystems, Daemora, ForgeAI, Edict), all were found to be high-risk for production use — single-maintainer projects with no code review, thin tests, and immature architectures. The decision is to build a minimal custom framework ("Curia") purpose-built for a long-running, VPS-hosted executive assistant system.

---

## Design Principles

1. **Hard security boundaries** — layers are physically prevented from unauthorized actions, not just organizationally separated
2. **Everything is auditable** — every event, decision, and inter-agent exchange is logged and traceable
3. **Memory-first** — sophisticated knowledge graph with temporal awareness, not just conversation logs
4. **Extensible by design** — new channels, skills, and agents added without touching core code
5. **Restart-safe** — all state lives in Postgres, no in-process state that dies with the process
6. **Single-tenant simplicity** — no multi-tenant complexity; deploy multiple VPS instances for multiple users
7. **Errors are recoverable** — agents resume with full context, not from scratch; failures are learning opportunities
8. **Observable by default** — structured logging, health endpoints, and audit trails from day one, not bolted on later

---

## Architecture: Message Bus Pattern

All communication flows through a central in-process message bus backed by Postgres for persistence. There are five layers: four domain layers (Channel, Dispatch, Agent, Execution) with hard security boundaries, plus a System layer for trusted cross-cutting infrastructure. Each layer is a separate module that subscribes to and publishes typed messages. The bus enforces which event types each layer can publish.

![Curia Architecture — 5 layers with event types](../assets/architecture-detailed.png)

### Bus Security Enforcement

The bus validates publisher authorization at registration time. A module registered as `layer: "channel"` can only publish event types in the channel allowlist (`inbound.message`, `inbound.event`). Attempting to publish `tool.invoke` throws an error. This is the hard security boundary — it's architectural, not policy.

The exception is the **System layer**, which has full publish and subscribe access to all event types. This is reserved for trusted infrastructure components (audit logger, memory engine, scheduler) that need cross-cutting access to operate.

### Event Routing (complete message flow)

Full round-trip for an inbound message:
1. Channel adapter publishes `inbound.message`
2. Dispatch layer (subscribed to `inbound.message`) evaluates policy, publishes `agent.task`
3. Agent (subscribed to `agent.task`) calls LLM, may publish `tool.invoke`
4. Execution layer (subscribed to `tool.invoke`) runs skill, publishes `tool.result`
5. Agent (subscribed to `tool.result`) incorporates result, publishes `agent.response`
6. Dispatch layer (subscribed to `agent.response`) translates to `outbound.message`, or publishes `outbound.no_reply` when the agent returns the `NO_REPLY` sentinel (#1732)
7. Channel adapter (subscribed to `outbound.message`) sends via platform API

Bullpen flow: Agent publishes `agent.discuss` → target agent (subscribed to `agent.discuss`) responds in the same thread.

### Bus Delivery Guarantees

**Write-ahead audit logging.** The audit logger writes events to Postgres *before* delivering to other subscribers. If the process crashes after audit write but before subscriber delivery, the event is logged but unprocessed — on restart, the system can replay unacknowledged events from the audit log. This gives at-least-once delivery for all events and exactly-once audit recording.

**Subscriber wait.** `publish()` resolves after every subscriber has been attempted. `publishDetached()` resolves once the write-ahead hook has succeeded and delivers subscribers in the background; a write-ahead failure rejects either call before any subscriber runs. Voice `async-offramp` uses the detached form so a spoken turn is not held for the coordinator's whole task (#2265).

For launch, the replay mechanism is manual (operator can query unprocessed events). Automatic replay on startup is a future enhancement.

### Event Type Registry

All event types are defined as a TypeScript discriminated union — no `any` payloads, no string-typed event names without compile-time checking. Each event carries: `id` (UUID), `timestamp`, `type` (discriminant), `source_layer`, `source_id`, `parent_event_id?`, and a typed `payload`.

---

## Tech Stack

- **Runtime:** Node.js 26+ with TypeScript (ESM)
- **Database:** PostgreSQL 16+ with pgvector extension
- **LLM SDKs:** @anthropic-ai/sdk, openai (embeddings + OpenRouter provider); `ollama` planned for a future local-model provider (not yet implemented — see spec 02)
- **MCP:** @modelcontextprotocol/sdk (client)
- **Local inference:** onnxruntime-node and @huggingface/tokenizers (the bundled embedding model, ADR-065)
- **HTTP:** Fastify (for HTTP API channel + dashboard endpoints)
- **Testing:** Vitest
- **Runtime entry:** `tsx src/index.ts` in dev and in the image, with no backend bundle (#3042); tsup builds a bundle only for CI's import check
- **Config:** YAML (js-yaml) with env var interpolation
- **Logging:** pino (structured JSON)
- **Migrations:** node-pg-migrate (plain SQL migrations, no ORM coupling)
- **Speech:** by default an on-host speech service (the `speech` compose profile, `curia-speech` image) for streaming speech-to-text and Pocket text-to-speech; Deepgram and Cartesia are optional cloud alternatives, chosen separately for each direction (ADR-066)
- **Embeddings:** by default the bundled all-MiniLM-L6-v2 (int8 ONNX, 384-d), run in-process via onnxruntime-node (ADR-065); any OpenAI-compatible `/embeddings` endpoint works via `EMBEDDING_BASE_URL` (ADR-051); width and thresholds from a per-model profile (ADR-051); pgvector HNSW index

---

## What Is NOT In Scope (Launch)

- Multi-tenancy
- Memory decay engine (schema supports it, logic deferred)
- PSTN/SIP telephony (voice ships as console WebRTC and Signal calls — see spec 04)
- Skill marketplace (skill/agent *versioning* has since shipped — see the `version` field convention in [CLAUDE.md](../../CLAUDE.md))
- Automatic event replay on startup (manual query for now)
