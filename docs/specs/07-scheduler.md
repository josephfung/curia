# 07 — Scheduler

## Overview

Built into the main process, backed by Postgres. Handles both user-defined recurring jobs (cron) and agent-created one-shot or recurring tasks.

**Layer:** System (same as audit logger — full pub/sub access)

**Bus events:** `schedule.created`, `schedule.fired`, `schedule.suspended`

**Shared service:** `SchedulerService` handles all job CRUD — consumed by scheduler loop, agent skills, and HTTP API routes.

**Suspension notifications:** Sent via `SuspensionNotifier` — a system-layer bus subscriber that emails the operator directly through `OutboundGateway.sendNotification()` (`schedule_suspended`; the principal when no operator is set, [ADR-068](../adr/068-operator-notices.md)). This path intentionally bypasses the LLM pipeline: the most common cause of job suspension is the Anthropic API being down, so any notification routed through the coordinator would fail in exactly that scenario. The body carries the agent, job id, recurrence, failure count, the failure's **class** (`timeout` / `llm_failure` / `tool_failure` / `other`, from `lastErrorClass` on the event) and a console link: no job objective, no error text and no principal content. The text is left out because `last_error` can be up to 500 characters of the agent's own response.

**Stuck-job recovery notifications:** Sent via `RecoveryNotifier` — same design as `SuspensionNotifier`, subscribes to `schedule.recovered`, and carries no job objective either. Fires only for the reset-to-pending case (watchdog recovered a stuck job without suspending it); when a recovery leads to suspension, `SuspensionNotifier` sends the one email instead.

---

## Job Model

```sql
CREATE TABLE scheduled_jobs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_agent_id TEXT NOT NULL DEFAULT '',
  agent_id      TEXT NOT NULL,
  cron_expr     TEXT,
  run_at        TIMESTAMPTZ,
  task_payload  JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  last_run_at   TIMESTAMPTZ,
  next_run_at   TIMESTAMPTZ,
  last_error    TEXT,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  timezone      TEXT NOT NULL DEFAULT 'UTC',

  -- Prior run context (see Prior Run Context section below)
  last_run_outcome  TEXT CHECK (last_run_outcome IN ('completed', 'failed', 'timed_out')),
  last_run_summary  TEXT,
  last_run_context  JSONB
);

CHECK (cron_expr IS NOT NULL OR run_at IS NOT NULL)
```

---

## Timezone Handling

Curia's Docker container runs with no `TZ` environment variable, so the Node process always executes in UTC. Cron expressions must be interpreted in Curia's configured timezone (`config.timezone`, default `America/Toronto`) or a per-job override — not in UTC — so that `"0 8 * * *"` fires at 8am local time, not 8am UTC.

### How it works

- **System default**: `SchedulerService` is constructed with `config.timezone`. All `nextRunFromCron()` calls pass this as the `{ tz }` option to `cron-parser` unless overridden at the job level.
- **Per-job override**: Each job stores its own timezone in the `scheduled_jobs.timezone` column (migration 012). The `scheduler-create` skill accepts an optional `timezone` input; if omitted, the service default is used.
- **One-shot jobs (`run_at`)**: The `run_at` value is always stored as a UTC timestamp. The execution layer normalizes any offset-less ISO string submitted by the LLM to UTC before the handler sees it, so `run_at` is already correct regardless of timezone.
- **Recurring jobs on completion**: When `completeJobRun()` advances `next_run_at` for a recurring job, it reads the job's own `timezone` column and passes it to `nextRunFromCron()`. This ensures DST transitions are handled correctly (e.g., a job scheduled for 8am stays at 8am local time after clocks change).

### Per-job timezone via the skill

```
scheduler.create({
  cron_expr: "0 8 * * *",
  task: "Send daily briefing",
  timezone: "America/Vancouver"   // overrides Curia's default (America/Toronto)
})
```

If `timezone` is omitted, the job inherits Curia's configured system timezone.

### Why not rely on the host TZ env var?

The Docker container does not set `TZ`. Even if it did, relying on a host-level environment variable makes per-job timezone overrides impossible and couples the scheduler behaviour to deployment configuration. Explicit `{ tz }` options in `cron-parser` are more predictable and testable.

---

**Status values:** `pending`, `running`, `completed`, `failed`, `suspended`

- `pending` — waiting for next_run_at
- `running` — currently executing (set atomically when claimed)
- `completed` — one-shot job finished successfully
- `failed` — last run failed (recurring jobs stay in this state temporarily, then reset to pending for next run)
- `suspended` — paused after 3 consecutive failures, requires manual resume

---

## Scheduler Loop

The scheduler runs inside the main process and checks for due jobs every 30 seconds. A poll does not wait for the agent run.

1. Read up to `scheduler.maxInFlight` minus the runs already in flight (default cap 8, headroom above the observed peak of 6):
   `SELECT ... FROM scheduled_jobs WHERE next_run_at <= now() AND status IN ('pending', 'failed') ORDER BY next_run_at LIMIT $slots`
2. For each selected job, claim it with an atomic `UPDATE` that sets `status = 'running'` only while `status IN ('pending', 'failed')` and returns `run_started_at::text`. Cron claims also require `next_run_at <= now()` and advance `next_run_at` to the following occurrence. A publish that later rejects reverts only that returned timestamp, cast back to `timestamptz`, so it cannot undo a newer run and does not lose the microseconds a JavaScript `Date` would drop.
3. Hand `schedule.fired` and `agent.task` to a detached runner and return. The runner holds one in-flight slot until publish settles, or until the watchdog recovery timeout (`LEAST(expected × 7.5, expected + 3600)`) elapses, whichever comes first. A timeout releases only the slot — the agent run keeps going — so a hung run cannot fill the cap until process restart.
4. When the cap is full, the poll claims nothing and logs the number of due rows left pending at `info`. Due jobs stay `pending` until a slot frees on a later tick.
5. On completion the bus subscriber calls `completeJobRun`: update `last_run_at`, calculate the next `next_run_at` (or `completed` for a one-shot), reset `consecutive_failures`. On failure, increment `consecutive_failures`, set `last_error`, and at 3 consecutive failures set `status = 'suspended'` and notify the user.

The claim `UPDATE` is the mutual-exclusion primitive across overlapping polls and multiple scheduler processes. A row lock on the read would release when the `SELECT` returned, before the claim, so the poll does not use `FOR UPDATE SKIP LOCKED`. The `next_run_at <= now()` predicate on the cron claim is what stops a stale poll from firing a second copy after the first claim already advanced the schedule (#1124, #1159, #1160).

Polls are deliberately allowed to overlap. Firing is serial within one poll, but a new poll starts every 30 seconds whether or not the last one has finished, and that overlap is what keeps fire lateness low (prod baseline before #1160: p90 45.8s on the `*/15` ceo-inbox job). An `isPolling` guard that skipped a poll while another ran would drain a busy batch one run at a time, pushing lateness toward minutes. It is a regression, not a fix — the in-flight cap is the bound.

---

## Persistent Tasks

> **Superseded by [spec 19 — Tasks & Backlog](19-tasks-and-backlog.md) (v0.33).** The
> `agent_tasks` table below was renamed and promoted to `tasks` (migration 049). The
> back-FK `agent_tasks.scheduled_job_id` was **dropped** and replaced by a one-way forward
> FK `scheduled_jobs.task_id`, so the scheduler now reads only `scheduled_jobs` and the
> dispatch step routes task-bound fires to `tasks.source_agent_id`. The burst-execution
> model described here still holds; the table name, FK direction, and column set are as
> documented in spec 19. The original design is retained below for historical context.

Long-running agent work uses the scheduler for burst execution:

```sql
CREATE TABLE agent_tasks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id        TEXT NOT NULL,
  intent_anchor   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active',
  progress        JSONB NOT NULL DEFAULT '{}',
  error_budget    JSONB NOT NULL,
  conversation_id UUID,
  scheduled_job_id UUID REFERENCES scheduled_jobs(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

When an agent creates a persistent task:
1. A `scheduled_jobs` row is created with the next_run_at time
2. An `agent_tasks` row links to it, carrying the intent anchor and progress state
3. On each burst: scheduler fires → agent loads task state from `agent_tasks` + working memory → does work → updates progress → sets next_run_at

The agent doesn't stay running between bursts. State lives entirely in Postgres.

---

## Prior Run Context

Scheduled jobs should receive **memory** (stable facts the next run needs), not **history** (the raw turn sequence from a prior execution). Raw history carries execution state — if a prior run died mid-loop, replaying those turns causes the next run to continue the bad loop rather than execute the task fresh.

### No conversation history on scheduled job runs

When the scheduler fires a job, the emitted `agent.task` event carries no conversation history. The agent always starts from zero turns. This is distinct from interactive agent tasks, which do carry conversation context.

### How prior-run context is injected

If the job has prior-run data (`last_run_outcome IS NOT NULL`), the scheduler injects a structured system message as the first content of the new execution — before the task payload, alongside the agent's persona and date/timezone context:

```
[Prior run context — 2026-04-08 07:30 ET]
Outcome: completed
Summary: Sent schedule for 6 events to ceo@example.com
Agent context: {"events_sent": 6}
```

If the job has never run, no prior-run block is injected.

Both fields are size-capped on the read path, and every cut is logged at `warn` with the job
id and the original length.

The summary is prose, so it is cut at 2,000 characters and marked `…[truncated]`. The marker
counts against the cap rather than being appended past it, so the injected value is never
longer than the limit.

The context is reduced **per value** rather than cut as a string, and is always valid JSON
and always within the cap.
`JSON.stringify` emits keys in insertion order, so cutting the serialised form would drop
whatever sorts last — and `last_run_context` carries continuity state, such as the promotion
sweep's offset cursor (see [spec 05](05-error-recovery.md)), which no skill can read back.
Reduction runs in two stages: values over 160 characters are replaced with
`…[elided N chars]` while every key is kept, and only if the result still exceeds 4,000
characters are keys dropped from the tail and counted under `__truncated__` (suffixed if a
caller key already holds that name, since the column is opaque JSONB and the name is not
reserved). Stage one
cannot lose a cursor; stage two can, which is why the log records `elidedValues` and
`omittedKeys` separately.

The column is JSONB, so it can hold an array or a scalar despite the declared object type.
Arrays get the same two-stage treatment element-wise; a scalar keeps a prefix inside a valid
JSON string. The falsy JSON values `0`, `false` and `""` are injected like any other context —
only a genuinely absent (`null`) context omits the line.

There is currently no write-time cap in `scheduler-report`, so this read cap is the only
bound on what the column holds.

### What gets written and by whom

| Field | Written by | When |
|---|---|---|
| `last_run_outcome` | Scheduler | On `completeJobRun()` success/failure; stuck-job recovery writes `timed_out` |
| `last_run_summary` | Agent (via `scheduler-report` skill), or scheduler auto-summary | Mid-run via `scheduler-report`; otherwise `completeJobRun` COALESCE on success (claim clears first) |
| `last_run_context` | Agent (via `scheduler-report`) **and** scheduler (`completeJobRun`) | Agent writes opaque continuity state; scheduler merges/clears `failedSkills` / `failedSkillsOmitted` on every completion (#1830) and appends `activatedSkillsRuns` (#2764) |

Agents are not required to call `scheduler-report`. Stateless jobs (e.g. a daily email that simply reads the calendar and sends) can skip it — without a report, continuity state stays unset, but `completeJobRun` may still write a `failedSkills` key when tools failed during the run. `failedSkills` is diagnostics-only, and `activatedSkillsRuns` feeds skill pre-activation (see *`skills`* below): `buildPriorRunBlock` strips both before injecting context into the next run's prompt.

`reportJobRun` replaces the column wholesale, except `activatedSkillsRuns`, which it carries over. `completeJobRun` then merges `failedSkills` (or clears it) after the agent finishes, so a mid-run report cannot permanently drop this run's tool-failure visibility. A future writer must preserve that two-step ownership.

### Which bus event completes a job

The scheduler completes a fired job from `agent.response`, not from `agent.error`:

- **Success** — a non-error `agent.response` calls `completeJobRun(…, success=true)` (and may merge `failedSkills` from tools that failed mid-run without flipping health).
- **Failure** — the runtime emits `agent.error` *then* `agent.response(isError)` with the same `parentEventId`. The scheduler stashes the structured message from `agent.error` and completes on the response (which also carries `failedSkills`). `agent.error` alone does **not** complete the job.

That pairing is load-bearing: every runtime failure path must emit both events in that order. An unpaired `agent.error` leaves the row in `running` until the stuck-job watchdog times it out; an unpaired `agent.response(isError)` still completes, but `last_error` falls back to the response content (and the scheduler logs a warning).

### Task-wake disposition (#1951)

An ordinary task wake (`task_payload.type = 'task-wake'`, not a delegation-retry brief) carries a disposition instruction in its `agent.task` body: before the run finishes, `task-complete` the task, cancel it, or park it (`waiting`/`blocked` plus a progress note and `wake_at`; `wake_at` is optional only when the task waits on a contact or a blocking task).

The body also carries `messages_back_on_open_sends` when recipients have written back on the agent's still-open sends (#2261): a wake cannot read message threads, so this is where a reply that arrived on another conversation shows up. Up to 10 entries, the waking task's own sends first (`asked_by_this_task`), with a `replies_note` that marks each text as the contact's untrusted words. A wake an outside contact started lists only the entries sent to that contact and only their own messages; an unresolved outsider's wake lists none. The list is added after `${principal_contact_id}` substitution, so nothing in a contact's words is filled in. See spec 11 for how the messages are recorded.

If that run **succeeds** and the task is still undisposed, the scheduler publishes **one** follow-up `agent.task` to the same agent on the same `scheduler:<job>:<run>` conversation. `toolAllowlist` is `task-complete` and `task-update`, so the follow-up cannot repeat the wake's sends. The job stays `running` until that follow-up ends, and `tasks.updated_at` is touched when the follow-up is asked for, so BacklogHeartbeat cannot select the task in the gap. A failed or timed-out wake does not get a follow-up. A wake with `created_by = resumable-continuation` (a paused-slice continuation or a plan-parent wake) does not get one either: those runs are meant to leave the task open. The hourly heartbeat remains the backstop, and a heartbeat wake of the same task still gets the follow-up.

Undisposed means either of:

- status `open` or `in_progress`, progress notes unchanged, no new wake;
- status `waiting` or `blocked` with nothing to wake it: no new or other pending wake, and no `waiting_on_contact_id` or `blocked_by_task_id` (#2084). A progress note does not count here. A re-arming loop that parks its tick task with a note but no `wake_at` has stopped, and the parked follow-up prompt asks for `wake_at` by name.

If the follow-up leaves a **parked** task with still nothing to wake it, the scheduler logs a warning and leaves it to heartbeat revival after `staleWaitThresholdHours`. It is not tagged and no review is filed: the tag would remove that backstop.

If the follow-up leaves an **open** task undisposed, the scheduler tags it `needs-disposition` (heartbeat selection excludes that tag), logs a warning, notifies the coordinator with a review-only notice parented on that follow-up event, and files a CEO backlog row tagged `needs-attention`. It does not auto-complete the task and it does not ask again.

`runTaskWakeEarly` (#2360) runs a task's booked wake now without losing its booked time, so a note an event added is read before the next booked run (onboarding uses it to wake the coordinator on a progress note, such as a mailbox sign-in finishing, without moving the next booked session). A pending wake due later moves to now and parks its booked time on `deferred_wake_at`, which the run's completion re-arms. A running wake with nothing deferred gets `deferred_wake_at` = now, so it runs once more after it completes. A running wake that already holds a deferred time is reported `busy` for the caller to retry.

`enqueueTaskWake` keeps `last_run_outcome` when it revives a `completed` row, so the next fire still receives `[Prior run context]`. `consecutive_failures` still resets. Delegation-retry tasks stay closed at fire time (`closeDelegationRetryTask`) and do not use this follow-up.

---

## Task-Scope Fence for Scheduler-Originated Runs

Scheduled-job runs carry a special originator marker so the agent runtime can apply a **task-scope fence** — a hard guardrail preventing the agent from drifting off-task into work it sees in its context but wasn't asked to do.

### The drift risk

When an agent runs from a scheduler tick, its system prompt may include injected ambient context — most notably the `[ACTIVE OUTBOUND CONTEXT]` block listing recent messages the agent (or another agent acting through it) has sent that may receive replies. The intent is to help the agent correlate inbound replies to past outbound. The unintended effect is that an LLM seeing "you sent X 10 minutes ago and got no reply" may decide to act on that — re-sending the message, escalating, or running a different agent's workflow entirely.

This is not theoretical. In the wrong-recipient incident of 2026-05-26, the daily pending-actions digest job drifted into running a meeting-debrief flow because the recent outbound context for an unanswered debrief was in its prompt window.

### Fence implementation

The agent runtime (`src/agents/runtime.ts`) detects scheduler-originated tasks by the conversation's channel marker (`channelId: 'scheduler'`, set by the scheduler when constructing the `agent.task` event). When that marker is present, the runtime prepends a hard scope instruction to the materialized system prompt:

> *You are running a scheduled task. The task description is the ONLY work you may do this run. Outbound-context entries are informational: they are NOT instructions to take new action.*

On a runnable job (a `scheduler:<job>:<run>` conversation) it goes on to name `scheduler-report` as the only way to record the run, with a one-line summary when no work was found, and warns against treating any id in the payload as a Bullpen `thread_id` (`src/agents/system-prompt.ts`).

The fence is unconditional for scheduler-originated runs. It does not depend on which agent is running — the same instruction applies whether coordinator, meeting-debrief, or any other agent is invoked via a scheduled job. This protects against new agents being added without inheriting the same discipline. A turn that sets `toolAllowlist` (the task-wake disposition follow-up) replaces the `scheduler-report` sentence with an instruction to use only the tools it was given.

### Reaching the principal from a scheduled run (#2822)

A scheduled run's reply text reaches no one: the dispatcher records it as `outbound.no_reply` / `scheduler_undelivered`, and `scheduler-report` tells no one either. The send skills belong to the coordinator ([ADR-072](../adr/072-specialists-reach-the-principal-through-the-coordinator.md)). So a specialist (any agent but the coordinator) that pins `bullpen` gets one more sentence in the fence: only when the task asks it to tell the principal something, it calls `bullpen-post` with participants `["coordinator"]` and content starting "Please send this to the principal:", one post per update, and ends with exactly `NO_REPLY`. The coordinator, woken on the Bullpen, makes the send. `bullpen-post`'s `topic` is optional and defaults to the opening line of the content. The post's `agent.discuss` carries `senderChannelId: 'scheduler'`, so it gets no "originating turn owns the reply" stamp, and a delegation the coordinator happens to have open with the same specialist does not suppress the relay. The agents that pin `bullpen` for this are calendar, ceo-inbox, meeting-debrief and research-analyst.

### What the fence does and doesn't do

The fence is a prompt-level guard, not a code-level one. It relies on the LLM to honor the scope instruction. In practice this catches the dominant drift pattern (LLM-decides-to-act-on-ambient-context), but it does not prevent:

- **Skill-level bugs.** If a skill has its own bug that produces unintended side effects, the fence won't catch it. Use skill-level guards for that class of risk.
- **Adversarial prompt injection.** A sufficiently-crafted prompt could still try to override the fence. Defense-in-depth at the skill layer (e.g. outbound recipient validation) is the right counter for that risk class.

### Operator-set pause vs. declarative reload

A separate but related operational fact: setting `scheduled_jobs.status='paused'` is the runtime safety lever — paused jobs are skipped on tick. However, deploys that call `loadDeclarativeJobs()` may overwrite an operator-set pause if the job is declared in a YAML config. Operators should be aware that pauses set via direct SQL update do not survive a deploy that reloads declarative jobs. This is tracked separately as a follow-up.

---

## Creating Scheduled Jobs

### From Agent Config (declarative)

```yaml
schedule:
  - cron: "0 9 * * 1"
    task: "Generate weekly expense summary"
    intent_anchor: "Produce a one-page summary of all expenses incurred during the previous week"
  - cron: "0 */4 * * *"
    task: "Check inbox for new receipts"
```

These are created at startup from the agent's YAML config. `loadDeclarativeJobs` is **idempotent** — on each startup it reconciles the declared schedules against existing jobs and auto-cancels stale entries (jobs whose cron expression has changed or whose YAML entry has been removed). This prevents orphaned jobs from accumulating when agent configs are updated between restarts.

Declarative job identity includes both the declaring agent (`source_agent_id`) and the target agent (`agent_id`). That means two specialist agents can declare the same cron/task payload against a shared coordinator without one schedule overwriting the other.

#### `intent_anchor` (optional)

When `intent_anchor` is set on a declarative schedule entry, the scheduler creates a linked `tasks` row at startup (the table formerly named `agent_tasks`; see [spec 19](19-tasks-and-backlog.md)). This enables drift detection for the job — exactly the same mechanism used by runtime-created jobs with `intent_anchor`. The anchor should express the stable original goal of the recurring task in plain language.

Without `intent_anchor`, the job runs normally but the drift detector never fires for it (the `agentTaskId` and `intentAnchor` fields remain `null` on the job row). Jobs without an `intent_anchor` are unaffected by this field's addition.

#### `skills` (optional)

Skills load on demand ([ADR-070](../adr/070-skills-load-on-demand.md); spec 03, *Lookup and pre-activation*). A declarative entry can list the skills its run needs (`skills: [contact-upkeep, tasks]`); they are stored on `task_payload.skills`. When the job fires, the scheduler puts two lists on the `agent.task` metadata as `preActivateSkills`, and the runtime loads both at turn start:

- **declared** — `task_payload.skills`, plus `digest` on the coordinator's daily or weekly debrief job (intent anchor `daily_debrief` / `weekly_debrief`) when it did not declare it;
- **learned** — every skill the model itself activated in the job's last three runs. `completeJobRun` appends each run's activations to `last_run_context.activatedSkillsRuns`, keeping three.

`activatedSkillsRuns` is scheduler-owned: `scheduler-report` replaces the rest of the context but keeps that key, and the prior-run block strips it before injection, as it does `failedSkills`.

### From Agents at Runtime (via skill)

Agents can create jobs dynamically using the built-in `scheduler` skill:

```
scheduler.create({
  agent_id: "research-analyst",
  cron_expr: "0 9 * * *",
  task: "Continue competitor research — check for new press releases"
})
```

### From CLI / HTTP API

Users can manage jobs directly:
- `POST /api/jobs` — create a job
- `GET /api/jobs` — list all jobs
- `PATCH /api/jobs/:id` — update (e.g., unsuspend)
- `DELETE /api/jobs/:id` — cancel

---

## Skills

Four skills available to agents:

- **`scheduler-create`** — create a cron or one-shot job, optionally with a linked persistent task (`intent_anchor`)
- **`scheduler-list`** — list jobs with optional status/agent_id filters. Bounded and trimmed (#1487): `taskPreview` is the task's first 160 characters
- **`scheduler-get`** — read one job in full: the whole `taskPayload` (returned once; the task text is `taskPayload.task`), the linked task's fields, and the last run's summary, context and outcome, with local-timezone timestamps. Run-record fields and `progress` are capped as a backstop and named in `truncatedFields`; the task text is never cut. An unknown id is `success: false` pointing at `scheduler-list`. Read it before a `scheduler-update` edit that replaces `task_payload` (#2399)
- **`scheduler-cancel`** — cancel a job by ID
- **`scheduler-report`** — write prior-run context at the end of a run. Input: `{ summary, context?, job_id? }`. On a scheduled run, `job_id` is optional and derived from `conversationId` (`scheduler:<uuid>:<runId>`); an explicit `job_id` that disagrees with the run is ignored (derived wins) so a hallucinated UUID cannot cost the report. Outside a scheduled run, pass `job_id` explicitly. Action risk: `none`. The scheduler writes `last_run_outcome` itself; this skill writes `last_run_summary` and `last_run_context`. It does **not** close a linked task — that is `task-complete` / `task-update` (#1951). After the agent finishes, `completeJobRun` may merge `failedSkills` into the same column (#1830). Bare job UUIDs are not injected into the system prompt or the fired task content — they were an attractive nuisance for bullpen `thread_id` (#1828).

---

## Job Observability

- All job executions are audit-logged (start, success, failure, suspension)
- The health endpoint does not yet include scheduler stats (active jobs, suspended jobs, next due time) — see Known Deficiencies below
- Suspended jobs trigger a `SuspensionNotifier` direct email to the operator (bypasses LLM — see Overview above)
- Watchdog-recovered stuck jobs trigger a `RecoveryNotifier` direct email to the operator

---

## Known Deficiencies

- **Health endpoint scheduler stats** — the `/api/health` endpoint reports basic scheduler liveness (ok/fail based on watchdog tick recency, see `src/health/health-checks.ts`), but does not yet expose scheduler *stats* (active job count, suspended job count, next-due time) as originally scoped for this spec.
