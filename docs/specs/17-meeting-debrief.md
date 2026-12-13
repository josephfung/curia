# Spec 17: Meeting Debrief

## Context

After meetings — particularly those involving external participants, but sometimes key internal meetings too — the CEO wants Curia to proactively prompt for takeaways via a chat channel (Signal today, channel-agnostic by design). Based on the CEO's raw notes, Curia then carries out the follow-up actions: drafting emails, booking meetings, tracking commitments, doing research, or anything else within its skill set. The meeting-debrief agent records those actions; the coordinator does them (§6, #2431).

This is Curia's first **proactive agent flow**: a specialist agent that initiates conversations rather than responding to them. It requires a new architectural primitive — **conversation claims** — that enables any agent to own a user-facing conversation thread.

The feature has two distinct phases per meeting:
1. **Debrief prompt** — Curia asks the CEO for takeaways (the trigger)
2. **Follow-up actions** — Curia does whatever the CEO's notes imply (the value): meeting-debrief records each one as a task, and the coordinator acts on it

---

## 1. Meeting-Debrief Agent

**New file:** `agents/meeting-debrief.yaml`

A specialist agent triggered by a scheduler cron job. It owns the debrief lifecycle: detect → judge → prompt → process response → record follow-up actions for the coordinator.

- **Role:** `specialist`
- **Trigger:** Declarative cron in agent YAML config (`0 7,12,16 * * *`)
- **Pinned tools:** `calendar-list-events` (detection only), `entity-context`, `contact-lookup`, `memory-query`, `memory-store`, the `task-*` tools, `bullpen`, `date-resolve`, `config-store`, `context-bridge-clear` and `scheduler-report`; `allow_discovery: false`. It holds no email-draft, send or calendar-write tool (#2431).
- **Persona:** Its messages to the principal go through the coordinator on a Bullpen thread (§5), so they keep the unified persona

### Scheduler integration

```yaml
schedule:
  - cron: "0 7,12,16 * * *"
    task: "Scan upcoming meetings for the rest of the day and pre-schedule debrief tasks"
    expectedDurationSeconds: 120
```

The scheduler publishes an `agent.task` event → meeting-debrief agent wakes up → scans the calendar forward for the rest of the day → schedules a debrief task per qualifying meeting → no-ops if nothing qualifies.

---

## 2. Detection Pipeline

Two-stage pipeline on each detection run (3x/day at `0 7,12,16`):

### Stage 1: Calendar scan (deterministic)

1. Call `calendar-list-events` for events scheduled between now and end-of-day (forward scan, not backward)
2. Only meetings the principal accepted or organised are listed (R108): for meeting-debrief, `calendar-list-events` drops declined, tentative and unanswered invites in code, so they are never judged or prompted. A meeting accepted through one account keeps its other accounts' copies. The debrief's listing also expands recurring series into their occurrences, so each occurrence carries its original start and its own key.
3. Skip events already seen: check `config-store` for a `seen:<meetingKey>` key (set by previous detection runs for both YES and NO judgments; the meeting key is below)
4. Extract attendee context (names, roles, org affiliations via entity context enrichment) and recurrence pattern
5. Pass candidates to Stage 2 with: title, description, duration, attendee list, recurrence pattern, and enriched entity context for known attendees

### Stage 2: LLM judgment (contextual)

For each candidate meeting, the agent's LLM decides: **does this meeting warrant follow-up?**

Context available:
- Meeting title, description, duration, recurrence
- Attendee names, emails, roles, org affiliations (from entity context enrichment)
- KG facts about attendees — including debrief preferences (e.g., "CEO prefers no debrief prompts for meetings with this contact")
- General CEO preferences stored as KG facts on the CEO's entity

Judgment outputs:
- **YES** → schedule a debrief task (see §3) and write `seen:<meetingKey>` to `config-store`
- **NO** → write `seen:<meetingKey>` to `config-store` only; no task created. On a genuine fence, the judgment leans YES.

There is no DEFER outcome. The LLM prompt will include guidance on what typically warrants follow-up (strategic discussions, partner meetings, board-adjacent, crisis comms) and what typically doesn't (personal appointments, routine recurring socials). But these are guidelines, not rules — the LLM makes the final call.

The accepted trade-off of 3x/day scanning: a meeting added *and* occurring entirely inside a scan gap will be missed. Cancellations and reschedules of already-seen meetings are caught at the prompt wake by re-validating the event at that point.

**TODO — Future work: Meeting artifact analysis.** When we know that certain meetings have artifacts (e.g., transcripts for recorded video meetings, note-keeping in a Google Drive folder, or updates to project management software), this agent should first analyze those artifacts to extract draft follow-up items before prompting the CEO. The prompt would then include: "Here's what I extracted from the meeting notes — anything to add or adjust?" This changes the interaction from open-ended to confirmatory, reducing friction. Out of scope for v1.

---

## 3. State Management

**No bespoke state maps.** Debrief work is tracked as platform **tasks**
([spec 19 — Tasks & Backlog](19-tasks-and-backlog.md)), not the former
`pendingDebriefs` / `judgedEvents` / `deferredEvents` maps in scheduler progress.

### Debrief tasks

Each meeting that warrants a debrief is one task:
- `tag = ['debrief-pending']`, `title = "Debrief: <meeting>"`.
- `owner` starts `'curia'` (Curia owes the prompt) and flips to `'ceo'` at the
  prompt wake (the CEO then owes takeaways). This drives the digest's three-way
  grouping: a scheduled-but-unprompted debrief shows under "What I'm working on";
  once prompted it moves to "For you to do".
- `intent_anchor` carries the meeting key and the meeting's scheduled end (an anchor
  written before #2475 carries the calendar `eventId`, which is used as the key).
  It is delivered to the agent on each wake-up (system-prompt injection) but is
  not returned by `task-list`, so it stays out of the CEO's digest.
- The lifecycle is a chain of `wake_at` re-schedules on the one task row:
  `meeting end → deliver prompt` → `+reminderDelay → one reminder` →
  `+TTL → expire (cancel)`. A CEO reply completes the task early and auto-cancels
  the pending wake-up.

Follow-up actions discovered from a CEO reply become **tasks tagged
`debrief-followup`** whose first progress note names the debrief task. They are
not children of the debrief: completing it cancels its open children (#1239),
which cancelled every follow-up seconds after creation (#2953). Work Curia
should do is an open task owned by the coordinator (`target_agent_id:
'coordinator'`, `owner='curia'`, `wake_at` now; see §6); a call only the CEO can
make is an open `owner='ceo'` task; third-party-blocked work is an open
`owner='external'` task.

### Detection cadence

Detection runs **3×/day** (`0 7,12,16`), scanning the rest of the day forward
and scheduling a debrief task per qualifying meeting. Judgment is binary
**YES/NO** (no DEFER); on a genuine fence it leans YES. A not-worthy meeting
creates **no task** — only a `seen:` guard (below). The accepted trade-off is
that a meeting added *and* occurring entirely inside a scan gap is missed;
cancellations/reschedules of known meetings are caught by re-validating the
event at the prompt wake.

### Phase guards via `config-store` (namespace `"debrief"`)

Three keys, all CEO-invisible; the lifecycle phase is derived from them rather
than stored as data:

- `seen:<meetingKey>` — detection dedup; set for every judged event (YES and NO).
- `prompted:<meetingKey>` — set when the prompt is sent (also the layer-2 duplicate
  guard, below). Absent at a wake ⇒ scheduled phase; present ⇒ prompted.
- `reminded:<meetingKey>` — set when the one reminder is sent. With `prompted:`
  present: absent ⇒ reminder phase; present ⇒ expiry phase.

#### The meeting key (#2475)

With several principal mailboxes, one meeting can sit on two of the principal's
calendars (an invite to both accounts, or one calendar shared into the other), each
copy with its own grant-scoped event id. `calendar-list-events` lists such a meeting
once and gives every event a `meetingKey`: `ical-` plus a hash of the event's iCal UID
and its occurrence (the original start of a recurring instance), or the event id when it
has no UID. Title, start, end, organizer, location and link are not in the key (R108), so a
renamed or rescheduled meeting, or a moved instance of a series, keeps its key and is not
judged or prompted twice. The owner accepted the cost: a spoofed invite reusing a real
meeting's UID shares its key, and could at worst suppress that meeting's debrief (ADR-064).
The listing's own collapse of copies stays strict (UID, occurrence, times, title, organizer,
place and link). Every copy of a meeting has the same key, and the
instances of a recurring series have different ones, so a weekly meeting is still
debriefed every week. The guards key on it, so a meeting is judged and debriefed
once, whichever copy a scan sees. The intent anchor carries the key and the copy's
event id; the prompt wake re-validates by finding the event whose `meetingKey` matches,
else whose `id` matches (a task scheduled under the older key, which changed when a
meeting moved, still finds it by id).
A meeting found by id only gets one prompt: if a later scan already set `seen:` for its
new key (and so scheduled its own task), the old task closes as superseded; otherwise the
wake sets that guard, valued with its own task id, before prompting, so no later scan
schedules the meeting again and a re-woken task (a failed post) never supersedes itself.
For one release, Step 2 also skips an event with a legacy `seen:<eventId>` guard, so a
meeting judged just before the upgrade is not judged and prompted twice.

#### Cross-tick idempotency via `config-store`

The `prompted:<meetingKey>` key is the agent's layer-2 "have I prompted for this
meeting?" guard, independent of the task representation: before posting a Bullpen
debrief prompt the agent checks it, and after a successful post it writes the key
(with the thread ID). Even if a future regression resends a wake or re-creates a
task, this guard prevents a duplicate user-facing prompt. It is the same
defense-in-depth that originally fixed the #724 duplicate-prompt incident.

### Durable knowledge → KG facts (only when worth remembering)

- **Debrief preferences:** "CEO prefers no debrief prompts for meetings with
  Christophe" → fact on Christophe's contact KG node. Used by judgment.
- **Meeting outcomes / completed follow-ups:** stored on the relevant contact/org
  entities only when the follow-up produced substantive knowledge.
- **No KG entry** for: meetings skipped by judgment, "nothing needed" replies, or
  task machinery state.

---

## 4. Reply Routing via Context Bridging v2

### The problem

When the meeting-debrief agent sends a prompt via Signal, the CEO's response arrives as an `inbound.message`. The coordinator receives all inbound messages but has no context about which specialist sent the prompt or what kind of reply to expect.

### The solution: Bullpen-through-coordinator + enhanced context bridging

**Architectural principle:** The coordinator is the sole voice for all human-facing communication. Specialist agents never call outbound skills directly. When a specialist needs to send a proactive message, it requests the send via a Bullpen thread mentioning the coordinator.

**Outbound flow (Bullpen-through-coordinator):**
1. Meeting-debrief agent detects a meeting that warrants follow-up
2. Agent posts a Bullpen thread mentioning the coordinator with: the message to send, channel, and context bridge metadata (originating agent, expected reply type, delegation hint, expiry)
3. Coordinator receives via Bullpen task, applies judgment (timing, persona, relevance)
4. Coordinator calls `signal-send` with `context_bridge` parameters
5. Context bridge entry is written atomically with the send

**Inbound flow (delegation via context bridge):**
1. CEO responds on Signal (or any channel)
2. Dispatcher routes to coordinator (always — no routing bypass)
3. Coordinator sees the `[ACTIVE OUTBOUND CONTEXT]` block injected by the dispatcher.
   The debrief prompt is CEO-facing: every active entry appears only on a principal
   inbound (#1848). A non-principal sender's block holds only entries sent to that
   sender (#2261), and debrief prompts are sent to the principal, so no one else sees one.
4. Coordinator judges relevance — if reply relates to an active entry, delegates to the hinted specialist via the existing `delegate` skill
5. Specialist processes and returns result; coordinator relays in its own voice

**Storage:** Dedicated `outbound_context` Postgres table with structured fields (agent_id, expected_reply, delegation_hint, metadata JSONB, expires_at, released flag). See [spec 11 — Outbound Context Bridge](11-entity-context-enrichment.md#outbound-context-bridge) for the schema, lifecycle, and capability surface. The architectural decision is recorded in [ADR-019](../adr/019-delegation-aware-outbound-context.md).

**Lifecycle:**
- **Created** atomically with the outbound send (via `context_bridge` param on send skills)
- **Expires** after configurable TTL (default 48 hours)
- **Released** when the conversation completes: by the platform when the coordinator routes the reply with `delegate` `outbound_entry_id` and meeting-debrief returns (unless it calls `context-bridge-keep-open`), or explicitly by its owner via `context-bridge-release` (#1972)
- **Read** by the dispatcher on every **dispatcher-routed principal** inbound (`liveTurn`) — active entries injected into the coordinator's task (voice uses `VoiceRuntime`'s parallel path)

**Security properties preserved:**
- Coordinator sees and approves all outbound before it's sent
- Coordinator receives all inbound and applies judgment before delegating
- No dispatcher routing bypass — coordinator is always the entry point
- Skill registry enforcement: specialist agents do not have outbound communication skills pinned

**Design spec:** [spec 11 §Outbound Context Bridge](11-entity-context-enrichment.md#outbound-context-bridge) + [ADR-019](../adr/019-delegation-aware-outbound-context.md) (issue #615)

---

## 5. Prompt Delivery

When a meeting passes both detection stages, the agent sends a prompt via the CEO's configured channel.

**Channel-agnostic design:** By default `debrief.channel` is unset and the coordinator sends the prompt by the principal's usual channel (Reaching the principal). An operator can pin it to any reach channel (`signal`, `sms`, `web`, `slack`, `email`). Every send tool, `web-send` included, takes the request's `context_bridge`, so the reply routes back to the debrief whichever channel carries it (#2440).

**What the prompt says.** It names the attendees (enriched from contacts/KG) and asks for
takeaways or follow-ups, open-ended, without assuming what kind of follow-up is needed. How
it sounds and how long it runs come from the office identity block, which meeting-debrief
gets in writes-as mode ([spec 13](13-office-identity.md)). The agent prompt names no tone
and quotes no sample message, because the model copies a sample word for word.

After sending, the agent:
1. Writes the `prompted:<meetingKey>` guard to `config-store` (namespace `"debrief"`) with the Bullpen thread_id and timestamp
2. Flips the debrief task to `owner: "ceo"` and schedules the reminder via `wake_at` (task-update)

> **Note (tasks migration, #839):** The earlier design used `claim-conversation` + scheduler-report task progress here. These are superseded — see the Historical appendix.

---

## 6. Response Processing & Follow-Up Actions

When the CEO responds (routed via context bridge delegation to meeting-debrief), the agent processes the raw notes with full context.

**Context available:**
- The meeting that triggered the prompt (title, attendees, duration)
- Entity-enriched attendee profiles (roles, org affiliations, KG facts, preferences)
- The CEO's raw notes/takeaways

### Debrief records, the coordinator acts (#2431)

No fixed categories or classifier: the agent's LLM reads the notes in context and sorts each part (Step D2):

- something learned ("they're exploring a Q4 pilot") → a KG fact, stored now with `memory-store`;
- something Curia should do (an email or draft, a meeting, a booking, research, anything else) → a **follow-up for the coordinator**;
- a call only the principal can make → an open `owner='ceo'` task, which surfaces in their "For you to do";
- work blocked on a third party → an open `owner='external'` task with `waiting_on_contact_id` (or `waiting_on_text`);
- "Nothing, just a check-in" → no actions; the debrief is closed.

Each follow-up is one `task-create`, tagged `debrief-followup` with the debrief id in its first progress note (not a child of the debrief, see §3), created with `target_agent_id: 'coordinator'`, `owner: 'curia'` and `wake_at` now. `task-create`'s cross-agent ownership (#880) makes the coordinator the task's owner and the receiver of its wakes, while `created_by` keeps meeting-debrief as the creator. The scheduler's 30-second poll wakes the coordinator on it shortly, and the coordinator does the work with its full toolset: delegating a draft to ceo-inbox (so it lands in the principal's mailbox) or a booking to calendar, the browser through discovery, `email-send`. The task's progress note, which a task wake carries (title and notes, not the description), holds the principal's words for the action verbatim, the contact ids and dates meeting-debrief resolved, and when to report: "Tell the principal the outcome" when it holds something they don't know yet (a booking's confirmed time, a reply), otherwise "Tell the principal only if it can't be done". meeting-debrief never does the action itself. Who an email comes from is the principal's standing preference (office identity `behavioralPreferences`), which every agent and the voice runtime already receive.

**Why.** When meeting-debrief executed follow-ups itself, two things went wrong:

1. **Drafts landed where the principal never sees them.** Its `email-draft-save` writes to Curia's own mailbox; the principal's mailbox is reachable only through ceo-inbox's tools, which meeting-debrief (no discovery, no `delegate`) could not reach. Its confirmation still said "check your drafts". `email-draft-save` now names the mailbox in its result (`mailbox: "curia"`) and its description says the principal does not see the draft.
2. **Anything beyond a draft, a calendar event or a KG fact could not be done.** "Book dinner Wednesday and invite them" needs a browser and the calendar specialist. Worse, a task wake runs in the task's source agent when that agent pins the task tools (`resolveContinuationAgent`, `selectHeartbeatCandidates`), so a follow-up meeting-debrief filed for itself woke back into meeting-debrief, which still lacked the tools and closed the task undone.

**Rejected alternatives.** A runtime hand-off field on the delegate result (`agent.response.handoffs`), so the coordinator acts in the reply turn: one message fewer, but a new public event field and runtime plumbing, and it ties the reply turn up for slow work such as a browser booking. A Bullpen post to the coordinator: it works, but the request would live in a thread and a task at once; the task is the work queue.

**What the principal hears.** The reply turn relays meeting-debrief's summary, which says what will happen, never that it is done:

> From your [meeting title] debrief:
> - Noted that Acme is exploring a partnership in Q4
> - The follow-up to Sarah Chen will be in your drafts shortly
> - I'll book a 30-min follow-up Thursday and confirm the time
> - Left you a reminder to call David yourself

The coordinator's wake turn is a scheduled run, so it sends nothing unless its progress note asks: a draft the principal asked for is silent, a booking is one message with the time. `task-complete` cancels a task's pending wakes, so work done early is not repeated; a wake left open after its turn is flagged `needs-disposition` (#1951) and surfaces to the principal rather than failing silently.

The CEO can reply with corrections — the context bridge delegation keeps the thread routed to the meeting-debrief agent.

**Debrief completion:** Once the reply is recorded (or the debrief expires without a response), the agent:
1. Calls `task-complete` on the debrief task with a note of what was set up (auto-cancels any pending reminder/expiry wake); its follow-up tasks stay open for their owners because they are not its children (#2953)
2. Releases the meeting's outbound-context entries (`context-bridge-clear`) so no further reply routes back to the debrief

> **Note (tasks migration, #839):** The earlier design released a conversation claim and updated scheduler-report progress here. These are superseded — see the Historical appendix.

---

## 7. Debrief Status Queries

> **Superseded by tasks migration (#839).** No separate `debrief-status` skill was built. The coordinator handles status queries ("What meetings still need debrief?") by delegating directly to the meeting-debrief agent, which reads its own open tasks via `task-list` (tag: `debrief-pending`). This is consistent with the general specialist-delegation pattern. See the Historical appendix for the original `debrief-status` skill design.

---

## 8. Configuration

Runtime settings are stored in `config-store` under namespace `"debrief"`, key `"config"`. The agent reads them on every run with `action: "retrieve"`. Defaults apply if the key is not found:

```yaml
# config-store namespace "debrief", key "config" (stored as JSON)
channel: signal                 # channel for debrief prompts
reminderDelayMinutes: 120       # minutes after prompt before sending reminder
contextBridgeTtlHours: 48       # TTL for context bridge entries and debrief expiry window
```

The detection cron (`0 7,12,16 * * *`) is declared in the agent YAML `schedule` block, not in config. `internalDomains`, `scanWindowMinutes`, `detectionCron`, and `claimTtlHours` are removed — the forward-scan window is end-of-day and attendee classification uses LLM judgment from KG-enriched context.

**Note — separate issue:** The `research-analyst` agent currently has no `enabled` config option in its YAML. All specialist agents should have an enable/disable toggle. This is a pre-existing gap, not specific to this feature, but worth tracking as a follow-up.

---

## 9. Follow-Up Issues

These are out of scope for this feature but identified during design:

1. **Research analyst multi-turn conversations** — Enable the research-analyst agent to leverage conversation claims for iterative, multi-turn research tasks where the CEO and agent go back and forth. Today it's one-shot delegation only.

2. **Calendar channel as event emitter (Approach C)** — Future enhancement: transform the calendar channel from passive observer to active event source (emitting `calendar.meeting_ended` events). Would make the debrief trigger more responsive and benefit other calendar-driven features. Not needed for initial implementation (polling works fine).

3. **Meeting artifact analysis** — Before prompting the CEO, check for meeting artifacts (transcripts, shared notes, PM tool updates) and pre-populate follow-up suggestions. Changes the interaction from open-ended to confirmatory.

4. **Variable scan window / artifact readiness** — For meetings with transcripts, the agent may need to wait for the transcript to become available (10–30 minutes) before processing. Requires a "wait for artifact" mechanism beyond a simple scan window.

5. **Agent enable/disable config** — All specialist agents (including research-analyst) should have an `enabled: true/false` toggle in their YAML config, checked at startup.

6. **Debrief analytics** — Track which meetings generate the most valuable debriefs, which action types are most common, and whether the LLM judgment accuracy improves over time.

---

## 10. Verification Plan

### Unit tests
- Detection pipeline: mock calendar responses, verify dedup via `seen:<meetingKey>` config-store key, verify YES schedules a task and NO creates only the seen guard
- Conversation claim registry: claim lifecycle (create, check, expire, release), fallback routing, survives simulated restart
- State management: task lifecycle (create, owner flip, follow-up tasks, cancel on reply), config-store phase guard reads/writes
- `debrief-status` skill: reads progress correctly, reports pending and completed

### Integration tests
- End-to-end: scheduler fires → agent detects meeting → sends prompt → claim registered → response routed → actions executed → claim released
- Reminder flow: prompt sent → no response → reminder fires → nudge sent
- Preference learning: CEO says "no debriefs for meetings with X" → stored as KG fact → next meeting with X is skipped by judgment
- Cross-specialist via Bullpen: CEO asks for research → agent posts Bullpen thread mentioning research-analyst → research-analyst processes and replies → agent incorporates results
- Queryability: CEO asks "what meetings still need debrief?" → coordinator calls `debrief-status` → correct results

### Behavior tests
- Scenario cases in `tests/scenarios/` (the 32-series covers debrief detection, reminders and replies)
- Scenario: "A meeting with external attendees just ended. Does the agent prompt for a debrief?"
- Scenario: "CEO provides takeaways. Does the agent record coordinator-owned follow-ups and close the debrief?" (32f), and the coordinator's wakes on them: a draft delegated to ceo-inbox with nothing sent (15b), a booking made through calendar with one message giving the time (15c)
- Scenario: "CEO asks what meetings need debrief. Does the status skill return useful info?"

### Manual testing
- Run with real calendar data and Signal channel
- Verify the prompt message names the attendees and asks for takeaways or follow-ups
- Verify follow-up drafts appear in the principal's mailbox drafts (made by ceo-inbox on the coordinator's wake)
- Verify calendar events are created in the right time slots (by the coordinator, through calendar)
- Verify KG facts are stored correctly for commitments and preferences
- Verify claims survive a server restart

---

## 11. New Files Summary

| File | Purpose |
|---|---|
| `agents/meeting-debrief.yaml` | Agent config: prompt, skills, 3×/day schedule |
| `config-store` namespace `"debrief"`, key `"config"` | Runtime operator settings (channel, reminder delay, TTL) |

**Prerequisite infrastructure (delivered by #615 — context bridging v2; see [spec 11 §Outbound Context Bridge](11-entity-context-enrichment.md#outbound-context-bridge)):**

| File | Purpose |
|---|---|
| `src/db/migrations/042_create_outbound_context.sql` | Dedicated table for context bridge entries |
| `src/dispatch/outbound-context.ts` | `OutboundContextService` + `ScopedOutboundContext`: register, query active, release, cleanup |
| `skills/context-bridge/tools/context-bridge-release/` | Skill to mark entries as released (coordinator-only until #1972; now any agent, for unhinted or owned entries) |
| `src/dispatch/context-bridge-parse.ts` | Shared helper module to normalize `context_bridge` JSON inputs |
| Updates to `skills/messaging/tools/signal-send/`, `skills/email/tools/email-send/`, `skills/email/tools/email-reply/` | Unconditional registration on success; honor optional `context_bridge` param |
| Update to `src/dispatch/dispatcher.ts` | Read path queries `outbound_context` for `[ACTIVE OUTBOUND CONTEXT]` injection |
| Update to `agents/coordinator.yaml` | Delegation-hint guidance for outbound context entries |

---

## Known Deficiencies

- **Integration tests** — end-to-end Bullpen→coordinator→send→reply→delegate flows; not yet implemented.
- **Smoke tests** — LLM judge scenarios for debrief detection and actions; not yet implemented.

**Design notes (2026-05-25):**
- Items 4–13 are implemented as prompt-driven logic in the agent's system prompt, not custom handler code — consistent with the ceo-inbox pattern.
- Item 7 revised: reminders are checked on each cron tick by scanning pendingDebriefs timestamps, not via one-shot scheduler jobs. Simpler, all state stays in scheduler-report context.
- Item 11 revised: no separate `debrief-status` skill. The coordinator delegates status queries to meeting-debrief directly (consistent with specialist delegation pattern). Agent reads its own state via `scheduler-list`.
- Internal/external classification dropped `internalDomains` config — the LLM judges meeting worthiness from attendee context (KG enrichment) rather than rigid domain matching.
- Integration and smoke tests deferred to follow-up — the feature is prompt-driven so the primary verification is manual smoke testing on a live deployment.

**Design notes (2026-06-04 — tasks migration, #839):**
- §3 rewritten: state moves from `pendingDebriefs`/`judgedEvents`/`deferredEvents` maps in scheduler progress to platform tasks (`debrief-pending` tag) with child tasks for follow-up actions. Config-store phase guards (`seen:`, `prompted:`, `reminded:`) replace the old map entries.
- Detection cadence changed from `*/5 * * * *` (reactive, backward scan) to `0 7,12,16 * * *` (3×/day, forward scan to end-of-day).
- Judgment simplified to binary YES/NO; DEFER outcome removed.
- `scanWindowMinutes` config key removed; forward scan window is always end-of-day.
- Item 7 updated: reminder is now the second `wake_at` re-schedule on the debrief task row, not a cron-tick scan of in-memory state.
- Sections 5, 6, 7, 8, 11 updated to reflect current implementation. Superseded content in Historical appendix below.

---

## Appendix: Historical Design (Pre-Tasks Migration)

> The following content describes the original design that was **superseded by the tasks migration (#839, 2026-06-04)**. It is preserved here for context only — the agent YAML and §3 state management section above describe the current authoritative contract.

### Historical §5 — After sending

In the original design, after sending the debrief prompt the agent:
1. Registered a conversation claim for the response thread (via `claim-conversation` skill)
2. Recorded the debrief in `agent_tasks.progress` JSON (status: `awaiting_response`)
3. Created a one-shot reminder job via the scheduler

These steps were replaced by: writing the `prompted:<eventId>` config-store guard + updating the debrief task (`owner: "ceo"`, `wake_at: +reminderDelayMinutes`).

### Historical §6 — Debrief completion

In the original design, debrief completion:
1. Released the conversation claim (`context-bridge-release`)
2. Updated scheduler task progress to `completed`
3. Published an `audit.event`
4. Stored KG facts
5. Stored a completed follow-up summary fact on relevant entities
6. Pruned the entry from progress on the next cycle

These steps were replaced by: `task-complete` on the debrief task (which auto-cancels the pending wake) plus targeted KG fact storage.

### Historical §7 — Debrief Status Skill

The original design called for a `debrief-status` skill (read-only, coordinator-pinned) that read `agent_tasks.progress` JSON for pending debriefs and KG facts for historical debriefs.

**Superseded:** No separate skill was built. The coordinator delegates status queries directly to meeting-debrief, which reads its own open tasks via `task-list`.

### Historical §8 — Configuration

The original config block in `config/default.yaml`:

```yaml
debrief:
  enabled: true
  channel: signal
  detectionCron: "0 7,12,16 * * *"
  reminderDelayMinutes: 120
  claimTtlHours: 48
```

**Superseded:** Runtime settings are now stored in `config-store` (namespace `"debrief"`, key `"config"`). `detectionCron` moved to the agent YAML `schedule` block. `claimTtlHours` renamed to `contextBridgeTtlHours` to match the context bridge TTL semantics.
