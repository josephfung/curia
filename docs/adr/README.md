# Architecture Decision Records

This directory contains Architecture Decision Records (ADRs) for the Curia project.

ADRs document the reasoning behind key technical decisions — who made them, why, and what trade-offs were accepted. They prevent relitigating settled decisions and give future contributors context that isn't visible in the code.

## Format

Each ADR follows the [Nygard format](https://adr.github.io/):

- **Context** — what problem or question prompted the decision
- **Decision** — what was chosen and why
- **Consequences** — what becomes easier or harder as a result

## Status values

- **Proposed** — under consideration; not yet in force
- **Accepted** — in force; the current approach
- **Deprecated** — no longer relevant but kept for historical record
- **Superseded by ADR-NNN** — replaced by a later decision

## Index

| ADR | Title | Status |
|-----|-------|--------|
| [001](001-postgres-over-sqlite.md) | Postgres over SQLite | Accepted |
| [002](002-message-bus-over-direct-calls.md) | Message bus over direct calls | Accepted |
| [003](003-yaml-agent-config-with-typescript-escape-hatch.md) | YAML agent config with TypeScript escape hatch | Accepted |
| [004](004-pgvector-over-dedicated-vector-db.md) | pgvector over dedicated vector DB | Accepted |
| [005](005-node-pg-migrate-over-knex.md) | node-pg-migrate over Knex for migrations | Accepted |
| [006](006-custom-framework-over-existing-agents.md) | Build custom framework over adopting existing agent frameworks | Accepted |
| [007](007-anthropic-primary-llm-provider-agnostic-interface.md) | Anthropic as primary LLM with provider-agnostic interface | Accepted |
| [008](008-openai-embeddings-for-knowledge-graph.md) | OpenAI text-embedding-3-small for knowledge graph embeddings | Superseded by ADR-051 |
| [009](009-nylas-for-email.md) | Nylas as email integration layer | Accepted |
| [010](010-signal-over-telegram.md) | Signal as high-trust messaging channel, rejecting Telegram | Accepted |
| [011](011-score-based-autonomy-engine.md) | Score-based autonomy engine over capability-based permissions | Accepted |
| [012](012-llm-as-judge-evaluation.md) | LLM-as-judge for outbound safety and smoke test evaluation | Accepted |
| [013](013-signal-cli-daemon-mode.md) | signal-cli daemon socket mode for Signal integration | Accepted |
| [014](014-capability-tier-model-routing.md) | Capability-tier model routing over per-agent model declarations | Accepted |
| [015](015-llm-as-judge-intent-drift.md) | LLM-as-judge for intent drift detection | Accepted |
| [016](016-mcp-sdk-dependency.md) | Official MCP SDK over hand-rolled transport; registry-transparent skill integration | Accepted |
| [017](017-ceo-authorized-action-pattern.md) | CEO-authorized action pattern: task-origin check + `humanApproved` flag over per-action gateway methods; amended 2026-11-06: a connected voice call is a live principal turn through a revocable live-turn grant, and its async continuation asks for confirmation (#2495) | Accepted |
| [018](018-curia-initiated-approval-requests.md) | Curia-initiated approval requests via unified `autonomy_action_log` state machine | Accepted |
| [019](019-delegation-aware-outbound-context.md) | Delegation-aware outbound context via a dedicated registry (replaces v1 context-memo) | Accepted |
| [020](020-secrets-vault.md) | Application-layer AES-256-GCM secrets vault in PostgreSQL — structural typing, per-invocation pre-warm cache, env-var fallback for incremental migration | Accepted |
| [021](021-vault-only-secret-resolution.md) | Vault-only secret resolution — remove the env fallback; only the four vault-bootstrap values stay in `.env`, everything else seeds via `seed-vault` | Accepted |
| [022](022-skill-agent-registry.md) | DB-gated skill/agent registry — install/enable lifecycle with startup reconciliation and restart-based enforcement | Accepted |
| [023](023-bullpen-consult-and-resume.md) | Async bullpen consult-and-resume convention — tap/park/resume over existing bullpen primitives, no new event types | Accepted |
| [024](024-plan-rows-direct.md) | Plan primitive writes child rows directly (rows-direct) — not coordinator-proposed trees | Accepted |
| [025](025-conversation-id-reversible-text-key.md) | `conversation_id` is a reversible TEXT key, not a UUID v5 — reject the #16 migration, reconcile specs to reality | Accepted |
| [027](027-structured-secret-subfield-addressing.md) | Structured secrets with schema-tagged sub-field addressing — `secret_ref#field` projections gated to a registered schema, shipping `credit_card` first | Accepted |
| [028](028-shared-unbound-agent-memory.md) | Shared, unbound agent memory — remove the inert `memory.scopes` field; govern access by capability gating + sensitivity tiers + provenance, not per-agent scopes | Accepted |
| [029](029-passive-email-observation-and-counterfactual-competence.md) | Passive email observation — reuse existing stores, no new memory types; counterfactual (shadow) drafts are judged and recorded but no longer feed the Phase 3 score (#2191) | Accepted |
| [030](030-per-task-warm-browser-session.md) | Opt-in, per-task warm browser session (`keep_warm`) — reject a global canonical session (collision); profile-level warmth stays always-on | Accepted |
| [031](031-tools-vs-skills-vocabulary.md) | Tools vs skills vocabulary — atom rename to **tool**; free **skill** for collections (Phase 1 of #1436) | Accepted |
| [032](032-polymorphic-pins-and-mcp-as-skill.md) | Polymorphic capability pins (skill \| tool \| future MCP) + MCP servers project skills into `SkillRegistry` — prerequisites for #1494 | Accepted |
| [033](033-slack-channel-socket-mode.md) | Slack via Socket Mode — workspace-owned app, DMs + @mentions + in-thread continuation, sender-identity trust, `inbound.reaction` | Accepted |
| [034](034-channel-contributed-principal-carveout-registry.md) | Channel-contributed principal carve-out registry — principal-only send opt-in without scattering fail-closed logic (Gate C until #2194) | Accepted |
| [035](035-channel-owned-outbound-recipient-projection.md) | Channel-owned outbound recipient projection — request variants + `extractRecipients` so the gateway needs no per-channel projection edit | Accepted |
| [036](036-telnyx-sms-channel.md) | Telnyx SMS on a dedicated office DID — medium trust, new-DID-only, carrier STOP (no app ledger), voice Phase 2 SIP note | Accepted |
| [037](037-voice-channel-livekit-duplex.md) | Duplex voice via self-hosted LiveKit cascade (console WebRTC); STT/TTS provider seams; Phase 2 Signal/PSTN deferred | Accepted |
| [038](038-voice-brain-shared-hardening.md) | Voice brain parity via shared-hardening prompt modules — reject full coordinator consolidation; text may use `stream()` (#1563) | Accepted |
| [039](039-decisions-in-the-ledger-not-the-knowledge-graph.md) | Operational decisions live in the relational ledger, not the KG — dedup exclusions move to `contact_dedup_exclusions` (#1625) | Accepted |
| [040](040-contact-anchored-kg-node-identity.md) | Contact-anchored KG node identity — a contact's node is keyed on the contact, not its label; unanchored nodes stay label-keyed (#1694) | Accepted |
| [041](041-aws-bedrock-llm-provider.md) | AWS Bedrock as a third `LLMProvider` via the Converse API; opt-in, tiers mapped in `local.yaml` (#1766, from #1349) | Proposed |
| [042](042-email-sender-attribution-from-the-audit-log.md) | Recover email sender attribution from the audit log rather than accepting the pre-090 recall gap (#1887) | Accepted |
| [043](043-bullpen-pending-window.md) | Bullpen pending-thread injection looks back seven days, in minutes end to end (#1899) | Accepted |
| [044](044-delegate-wait-clamp-ceiling.md) | Delegate wait clamp stays at 895s; runs past it are late-delivery-only (#1857) | Accepted |
| [045](045-delegated-specialist-trust.md) | Delegated specialist trust is decided upstream; requester identity is not a permission input (#1859) | Accepted |
| [046](046-agent-behavior-fix-placement.md) | Agent behavior fixes go on the highest rung that works (code → trigger injection → tool description → on-demand skill → always-on prompt); CI budgets the always-on prompt, skill list, and local tool definitions (#1961, ADR-070) | Accepted |
| [047](047-send-skills-address-recipients-by-reference.md) | Send skills address recipients by contact reference or the `principal` alias, with no raw-address path (cold outreach creates a contact first); agent-entered addresses are `agent_stated`, verified after a duplicate check; a `#label` hint selects a secondary address; a near-miss principal check is rejected; an `email-reply` verifies its recipient only when mail authentication passed, the address is not Curia's, and no likely duplicate exists (#2033, #2041, #2047, #2071) | Accepted |
| [048](048-reasoning-policy.md) | Reasoning policy — reasoning passes back within a tool loop on every provider; one provider-neutral `reasoning.effort` per tier (unset = provider default) covers OpenRouter and Anthropic adaptive thinking; non-agent call sites state `none`; stale Anthropic thinking is dropped after a prefix change; agent calls send no temperature; `llm.call` records reasoning tokens, effort and upstream endpoint (#2044; amended 2026-10-20 and 2026-10-21) | Accepted |
| [049](049-band-driven-autonomy.md) | The autonomy band decides when Curia asks first; contact tier only flags an outsider steering Curia, judged per send with the drafting turn's evidence; integrity rules stay deterministic (#2159); tier gating removed (#2194) | Accepted |
| [050](050-external-verifications-as-first-class-state.md) | External verifications are first-class state — a `verifications` record per site, per-turn injection over always-on prompt, tracked sign-in codes replaced by `[sign-in code]` in every tool input except `web-browser`, in-memory single-process tracker (#2017) | Accepted |
| [051](051-knowledge-graph-embeddings-from-a-configurable-endpoint.md) | Knowledge graph embeddings come from any OpenAI-compatible endpoint, with a per-model profile (width, prefixes, thresholds), vectors stamped with their model, a boot gate and `pnpm reembed:kg` (#2023; amended by ADR-065) | Accepted |
| [052](052-knowledge-graph-node-merge.md) | Knowledge-graph node merge — previewed, plan-token-gated, single-transaction console merge; the survivor's type is the result type; the absorbed node is archived as a tombstone; contacts fold by survivor type; contact merges re-point calendars, grants and task/message references (#2233) | Accepted |
| [053](053-turn-lanes-and-mid-turn-injection.md) | Turn lanes and mid-turn injection — one coordinator turn at a time per human conversation; only a live follow-up from that turn's resolved contact may join it; synthetic wakes wait (#2018; amended 2026-10-26; cross-conversation awareness amended 2026-11-14, #2588) | Accepted |
| [054](054-authority-aware-pii-disclosure.md) | Authority-aware PII disclosure — the band judge rules on each personal detail, code computes who authorized it, no cut-and-send, outreach links and asks instead of refusals (#2312) | Accepted |
| [055](055-phone-app-as-an-installable-pwa.md) | Phone app as an installable PWA — HTTPS-only with a stated fallback; QR-paired per-device sessions with 90-day sliding expiry; one server-owned web thread; web push as a principal-only `web` channel that agents choose, with code enforcing availability and dead-subscription fallback (#2341) | Accepted |
| [056](056-pinned-context.md) | Agents declare the documents and settings they work from (`pinned_context`) — `/shared/` documents and single config keys injected fresh every turn; declaring a `/shared/` path is the permission to write it; `/shared/` is durable by prefix (#2338) | Accepted |
| [057](057-two-http-chat-surfaces.md) | Retire bearer `/api/messages` and `/api/messages/stream`; console chat on `/api/chat` is the only message ingress. The HTTP adapter, `API_TOKEN`, and catalog entry stay (#999) | Accepted |
| [058](058-time-saved-human-time-default.md) | Time saved estimates a person's time; named tools keep their anchors, and every undescribed call shares one default derived from a 60-day census (#2349) | Accepted |
| [059](059-learned-activity-describers.md) | Tools with no describer get one learned per agent by a fast-tier model and stored in `activity_describers`; display only, never autonomy (#2455) | Accepted |
| [060](060-card-use-needs-per-checkout-confirmation.md) | Card use needs a per-checkout confirmation — card fields resolve only under a grant written by the approval-only `card-use-confirm` replay (#1358) | Accepted |
| [061](061-browser-in-its-own-container.md) | The web browser runs in its own container, driven by Patchright — Curia attaches over CDP; in-process launch stays for source runs (#2541) | Accepted |
| [062](062-curia-sends-from-the-principals-mailbox.md) | Curia sends from the principal's mailbox through the outbound gateway — one tool and gateway entry point, a per-mailbox `ceo_inbox/sending` setting (default `on_request`), holds stay drafts with no approvals, code limits on autonomous sends; supersedes ADR-047's "Curia cannot send these drafts" (#2474) | Accepted |
| [063](063-only-the-principal-commissions-work.md) | Only the principal commissions work — a fast-tier judgment classifies each outsider-started turn where it starts; commissioned work the principal didn't ask for runs in courtesy mode (no follow-on work, lower round cap); a daily per-sender request count; no sponsor data type (#2569) | Proposed |
| [064](064-multiple-principal-mailboxes.md) | Multiple principal mailboxes are a registry — an unknown id is an error, never a fallback to the default; the account follows the object, evidence-based choice for new mail and meetings; ids are never reused; per-mailbox health canary alerts once per outage (#2475) | Accepted |
| [065](065-bundled-in-process-embedding-model.md) | A bundled in-process embedding model (all-MiniLM-L6-v2, onnxruntime-node) is the default — no base URL means bundled; installs holding another model's vectors keep it; the implicit OpenAI default is deprecated (#2628); weights-hashed stamp, identifier guard, `knowledge_graph` health check, endpoint drift check; amends ADR-051 (#2023) | Accepted |
| [066](066-local-speech-providers.md) | Local speech providers (amends ADR-037): a separate speech service; two-pass STT (FastConformer streaming interims, Silero VAD endpointing, Parakeet finals and voice notes); Pocket TTS (default voice alba, six curated voices) behind a spoken-form normaliser; minimum host 4 vCPU / 8 GB; Deepgram and Cartesia optional (#2469) | Proposed |
| [067](067-typed-key-value-settings-store.md) | A typed key-value `settings` store with append-only history replaces `setup_state`; `setup_for` and the Setup phase are derived; out of the knowledge graph, no agent access (#2709) | Accepted |
| [068](068-operator-notices.md) | Operator notices go to whoever set Curia up — one audience per notification type in a central table; one-way email, no contact or tier, no principal content, no fallback to the principal; the confirmation notice is owed until Curia can email, and a system notice records no contact (#2710). Amended 2026-12-12: the operator is a contact Curia talks with, gets diagnostics, and replies to them alone are private | Accepted |
| [069](069-principal-priorities-record.md) | The principal's priorities are two documents — current ones in `/shared/principal/priorities.md`, pinned by the coordinator and the record (KG facts are context), past ones in an unpinned document its `past:` field names; spec 20's "the KG is the record" revised for durable `/shared/` documents; the deep dive's summary and drafts stay in Curia (console-edited, Google Docs shared with the principal only) and each confirmed draft is written by its owner; a write-only pin rejected (#2362) | Accepted |
| [070](070-skills-load-on-demand.md) | Skills load on demand — skill pins list name + description; body and member tools load on activation; append-only delivery; `skill_loading` switch removed; updates ADR-031/032 Tier 0 and ADR-046's budget (#2764) | Accepted |
| [071](071-retire-executive-profile-for-writing-style-document.md) | Retire the executive profile — the principal's voice lives in the pinned, agent-writable `/shared/principal/writing-style.md`; boot migration converts profiles; `ToolContext.executiveProfileService` removed; supersedes ADR-029 in part (#2838) | Accepted |
| [072](072-specialists-reach-the-principal-through-the-coordinator.md) | Specialists reach the principal through the coordinator — a `bullpen-post` asking it to send, not a pinned send skill; scheduled runs and refusals name that route (#2822) | Accepted |
| [073](073-tasks-carry-structured-artifact-refs.md) | Tasks carry structured artifact refs — a `refs` JSONB column of drafts, threads and messages, written by code from tool results; one open task per email thread (#2920) | Accepted |
| [074](074-learning-from-sent-mail.md) | Learning from the principal's sent mail — ADR-029's three loops become five (plan change, facts added); confident judge verdicts apply without asking, unconfident do nothing; the heartbeat runs the pass in code and the daily cron is retired; failures hold the watermark; canonical person facts redirect to the contact record (email/phone included), name-only matches never do; amends ADR-029 (#2960) | Accepted |
| [075](075-keep-what-curia-reads.md) | Keep what Curia reads — token-based summarization trigger and saved tool outputs; no context meter or agent fold/pin (#2877) | Accepted |

## Adding new ADRs

1. Copy `template.md` to `NNN-short-title.md` (zero-pad to three digits)
2. Fill in Context, Decision, and Consequences
3. Add a row to the index above
4. If the ADR supersedes an earlier one, update the earlier ADR's status
