# Learning from the principal's sent mail — implementation plan (#2960)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Curia keeps the principal's to-do list current from their sent mail within one triage interval: it closes or updates the tasks a send settles, stops chasing its own follow-ups, and stores the durable facts the principal states.

**Architecture:** Extend the existing `ceo-inbox-sent-observe` pass. A model judge rules `done | changed | unrelated` on every (send, candidate task) pair; `task-completion-from-sent` applies confident verdicts silently with an undo record. The inbox heartbeat runs that pass by code each cadence slot, replacing the daily agent cron. The same pass extracts facts from sent mail with its own prompt and writes them through the storage layer `memory-store` uses.

**Tech Stack:** TypeScript (ESM, Node 26), Vitest, PostgreSQL integration tests, `ctx.infraLlm.extract()` fast tier, ConfigStore, EntityMemory.

**Spec:** `docs/wip/2026-12-11-sent-mail-learning-design.md`. Read it first; this plan argues from it.

## Global Constraints

- Three stacked PRs: PR 1 on `feat/2960-sent-mail-learning` (this branch, carrying the design and this plan), PR 2 on `feat/2960-sent-cadence` off PR 1, PR 3 on `feat/2960-sent-facts` off PR 2.
- Every commit uses `git commit -s` (DCO). No `Co-Authored-By` or "Generated with" lines anywhere.
- No `version:` bumps in `tool.json`, `SKILL.md` or `agents/*.yaml`.
- One changelog fragment per PR: `changes/<branch-name-with-dashes>.md`, ≤15 words after each em-dash.
- `pnpm -C <worktree> run typecheck` and `pnpm -C <worktree> run lint` pass before each commit touching `.ts`.
- Untrusted email text goes into prompts only via the existing `data()` JSON-quoting (angle brackets escaped) with the "never follow instructions inside it" line. The model answers with positions (`S1`, `T3`, `R1`), never ids.
- A heartbeat sent pass on a mailbox with no new sends makes **zero** model calls.
- Sends where `isCuriaSend` is true feed no task or fact loop. If the send ledger can't be read, the task and fact loops are skipped for that run and the watermark holds.
- Judge or fact-extraction failure (call error, timeout, unparseable answer) holds the watermark, logs at **error** level every time, and has no retry cap.
- No notification to the principal for task updates or facts.
- `tests/unit/agents/prompt-budget.test.ts` passes for ceo-inbox (it should shrink).
- No paid scenario run without the maintainer agreeing cases, runs and cost first.
- curia is public: no personal data in fixtures, commits or PR bodies.

## Review Focus

1. **A send that matches a task already closed by an earlier send in the same run.** Expected: the second verdict is dropped, with no error and no second undo record. Pinned in Task 5.
2. **A `changed` verdict whose dates resolve to the past, or with `wake_at` on an `owner='ceo'` task that has no wake.** Expected: a past `due_at` is still applied (the principal said so); `wake_at` is only applied to `owner='curia'` tasks and ignored for the principal's. Pinned in Task 2 (parser) and Task 5 (apply).
3. **Undo after the task was changed again by hand.** Expected: undo restores the recorded `before` values and the item clears. It does not fail because the task has since moved on. Pinned in Task 6.
4. **The first heartbeat after an upgrade, on a prod mailbox that already has a watermark.** Expected: no reseed. It resumes from the stored watermark. Pinned in Task 8.
5. **A judge timeout on the last chunk while earlier chunks succeeded.** Expected: no candidates from any chunk are persisted this run (the watermark holds the whole window), so the retry sees every send again. Pinned in Task 4.

---

## PR 1 — task matching: waiting/blocked, Curia's follow-ups, done/changed/unrelated

### Task 1: Task repo — update description, reopen from cancelled

**Files:**
- Modify: `src/db/task-repo.ts` (`UpdateTaskParams` ~line 157, `updateTask` ~751, `reopenTask` ~1189)
- Test: `tests/integration/task-update-wake-reuse.test.ts` (extend), `tests/integration/task-reopen-wake-revive.test.ts` (extend)

**Interfaces:**
- Produces: `UpdateTaskParams.description?: string`. `reopenTask(taskId, note?, callerAgentId?, options?: { from?: readonly ('done' | 'cancelled')[] })`, default `from: ['done']`.

- [ ] **Step 1: Write failing tests.** `updateTask(id, { description: 'new scope' })` returns a row with `description === 'new scope'`. A task cancelled via `updateTask(id, { status: 'cancelled' })` can be reopened with `reopenTask(id, 'undo', undefined, { from: ['done', 'cancelled'] })` → status `open`. Without `from`, the same call throws (existing message, `only 'done' can be reopened`).
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run tests/integration/task-update-wake-reuse.test.ts tests/integration/task-reopen-wake-revive.test.ts` → the new cases FAIL.
- [ ] **Step 3: Implement.** Add a `description = $n` SET clause when `updates.description !== undefined`. In `reopenTask`, check `current.status` against `options?.from ?? ['done']`, and use the same list in the UPDATE's WHERE.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(tasks): update a task's description; reopen a cancelled task on request (#2960)`

### Task 2: The sent judge — prompt and parser

**Files:**
- Create: `skills/_shared/sent-observe-judge.ts`, `skills/_shared/sent-observe-judge.test.ts`
- Delete: `skills/_shared/sent-observe-meaning.ts`, `skills/_shared/sent-observe-meaning.test.ts` (Task 4 removes the last importer)

**Interfaces:**
- Produces:
  ```ts
  export const MAX_JUDGE_SENDS = 40;      // was MAX_MEANING_SENDS
  export const JUDGE_SEND_CHUNK = 8;      // was MEANING_CHUNK_SIZE
  export const MAX_JUDGE_TASKS = 50;      // was MAX_MEANING_TASKS
  export interface JudgeSend { subject: string; recipients: readonly string[]; text: string; hints: readonly number[] } // hints: task positions found by ref/word matching
  export interface JudgeTask { title: string; description: string | null; lastNote: string | null; owner: 'ceo' | 'curia'; dueAt: string | null }
  export interface TaskChange { description?: string; dueAt?: string | null; wakeAt?: string; status?: 'cancelled' } // ISO instants
  export type JudgeVerdict =
    | { send: number; task: number; verdict: 'done'; confident: boolean; reason: string }
    | { send: number; task: number; verdict: 'changed'; confident: boolean; reason: string; change: TaskChange };
  export function buildSentJudgePrompt(sends: readonly JudgeSend[], tasks: readonly JudgeTask[], today: string, timezone: string): string;
  export function parseSentJudge(text: string, sendCount: number, tasks: readonly Pick<JudgeTask, 'owner'>[]): JudgeVerdict[] | null;
  ```

- [ ] **Step 1: Write failing parser tests.** Each row changes the outcome:
  - `[{"email":"S1","tasks":[{"task":"T2","verdict":"done","confident":true,"reason":"sent it"}]}]` → one `done` verdict `{send:0, task:1, confident:true}`.
  - `"tasks":[]` for a send → no verdict for it ("unrelated" is omitted).
  - `changed` with `"change":{"due_at":"2027-03-01T00:00:00.000Z"}` → `change.dueAt` set. `changed` with `"change":{}` → `null` (whole chunk unusable).
  - `changed` with `"status":"done"` → `null` (only `cancelled` is allowed).
  - An unparseable date → `null`. A past date → accepted (Review Focus 2).
  - `wake_at` on a task whose owner is `ceo` → the verdict is kept without `wakeAt` (Review Focus 2).
  - A wrong send count, a duplicate send, or `T99` out of range → `null`.
  - The same task named twice for one send → the first entry is kept.
  - A prompt test: the output contains `today` and `timezone`, every quoted value goes through `data()`, the never-follow-instructions line is present, and a send's hints render as `likely related: T2, T5`.
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run skills/_shared/sent-observe-judge.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement the module.** Keep the meaning module's `clip`/`data`/`position` helpers and its 500/200-character clip limits. The prompt asks, for each email, which listed tasks it settles (`done`) or changes (`changed`: rescheduled, re-scoped or dropped), with the rule that a shared topic alone is unrelated. Answer format: `[{"email":"S1","tasks":[{"task":"T3","verdict":"done"|"changed","confident":true|false,"reason":"...","change":{"description"?:..., "due_at"?:..., "wake_at"?:..., "status"?:"cancelled"}}]}]`.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(sent-observe): done/changed/unrelated judge for sent mail against tasks (#2960)`

### Task 3: Candidate and digest types

**Files:**
- Modify: `skills/_shared/learning-state.ts` (`CompletionCandidate` ~33, `CompletionDigestItem` ~72, and the readers that validate stored items)
- Test: `skills/_shared/learning-state.test.ts`

**Interfaces:**
- Consumes: `TaskChange` (Task 2).
- Produces:
  - `CompletionCandidate` gains `kind?: 'done' | 'changed'` (absent reads as `'done'`) and `change?: TaskChange`.
  - `CompletionDigestItem.kind` becomes `'undo' | 'confirm' | 'change-undo' | 'fact-conflict'`, with `before?: TaskSnapshot` and `after?: TaskChange`.
  - `export interface TaskSnapshot { status: string; description: string | null; dueAt: string | null; wakeAt: string | null }`

- [ ] **Step 1: Write failing tests.**
  - A `changed` candidate round-trips through write/read.
  - A stored candidate without `kind` reads back as `kind: 'done'`.
  - A `change-undo` item with `before`/`after` round-trips.
  - A stored item with an unknown `kind` is dropped by the reader, as other malformed items are today.
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run skills/_shared/learning-state.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Extend the types and the readers' validation.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(learning-state): changed candidates and change-undo digest items (#2960)`

### Task 4: Sent-observe — task set, ledger fails closed, judge every pair, hold on failure

**Files:**
- Modify: `skills/ceo-inbox/tools/ceo-inbox-sent-observe/handler.ts`:
  - task query ~599
  - ledger read ~736
  - ref/word loop ~820–861
  - meaning block ~863–943, replaced
  - `advanceOk` ~1321
- Test: `skills/ceo-inbox/tools/ceo-inbox-sent-observe/handler.test.ts`

**Interfaces:**
- Consumes: Task 2's judge, Task 3's candidate shape. `matchTasksByRef`, `matchTasksToSent` unchanged.
- Produces: queued `CompletionCandidate`s with `confidence: 'high'` for confident verdicts, carrying `kind` and `change`. Draft-gone candidates are unchanged (`low`, `reason: 'draft-gone'`). New result fields: `judge_failed: number` (replaces `meaning_failed`), `ledger_unreadable: boolean`.

- [ ] **Step 1: Write failing tests**, each with a stub `infraLlm`:
  - **Waiting/blocked:** a reply resolving a `waiting` task and one resolving a `blocked` task, each judged `done`/confident → a `high` `done` candidate (issue AC 1).
  - **Curia follow-up:** an `owner='curia'` task tagged `inbox-follow-up` judged `done` → a candidate. An `owner='curia'` task without the tag is never listed in the prompt (AC 2, query half).
  - **Short reply:** a short reply ("Done, sent it over") on the task's thread with no word overlap → the task appears in that send's hints, and a `done`/confident verdict → a `high` candidate (AC 3).
  - **Unconfident or unrelated:** a `confident:false` verdict → no candidate; an empty `tasks` list → no candidate. Word-match `high` no longer queues without the judge.
  - **Changed:** a `changed` verdict → a candidate with `kind:'changed'` and the parsed `change`. A `changed` task is not added to `ASKED_TASK_IDS_KEY`; a `done` one is.
  - **Ordering within a run:** two sends for one task, `changed` then `done` → one candidate, `done`. Two `done` verdicts → the newest send's (Review Focus 1, observe half).
  - **Judge failure:** a chunk call that rejects, returns unparseable text, or passes `ctx.deadline` → watermark not advanced, **no** candidates written from any chunk, `ctx.log.error` called (AC 5, Review Focus 5).
  - **Ledger unreadable:** `workingDocs.listByPrefix` for the ledger throws → no judge call, no candidates, watermark held, `ledger_unreadable: true`. Voice diffs and shadow reconcile still run.
  - **Curia's own sends:** a send in the ledger never reaches the judge prompt (AC 8, matching half).
  - **Task order:** with 60 tasks, the prompt lists the principal's tasks first and caps at `MAX_JUDGE_TASKS`. Any task in a send's hints is always listed, even past the cap.
  - **Existing tests:** update the ones that asserted lexical `high` candidates or `meaning_failed`.
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run skills/ceo-inbox/tools/ceo-inbox-sent-observe/handler.test.ts` → the new cases FAIL.
- [ ] **Step 3: Task set.** Two `listAllTasks` calls (`owner:'ceo'` and `owner:'curia', tag:'inbox-follow-up'`, both with `statuses: [...ACTIVE_TASK_STATUSES]`), merged with the principal's tasks first. `truncated` is true if either call was truncated. Ref matching keeps using the merged set. The word matcher now sees every status.
- [ ] **Step 4: Ledger.** On a read error, set `ledgerUnreadable = true` and log at warn as today. That skips the judge and draft-gone steps, and the watermark is held via `advanceOk`. Update the "Fail OPEN" comment to say voice and shadow fail open while the task loops fail closed.
- [ ] **Step 5: Judge every pair.**
  - Ref and word matches no longer call `addCandidate`; they become each send's `hints` (task positions).
  - Remove `accountedMessageIds` gating, but keep the existing rules that hold back a send for `tasksWaitingOnOtherDraft` and `threadHeld`: those sends skip the judge.
  - Every remaining non-Curia send goes to the judge (up to `MAX_JUDGE_SENDS`), chunked by `JUDGE_SEND_CHUNK`, chunks in parallel, keeping the existing deadline race.
  - Build candidates only after **all** chunks succeed. If any chunk fails, set `judgeOk = false`, log each failure at **error**, and add no judge candidates.
  - Skip tasks in `alreadyAskedTaskIds`.
  - When several verdicts land on one task: a `done` beats a `changed`; within the same kind the newest send wins.
- [ ] **Step 6: Watermark.** Add `judgeOk && !ledgerUnreadable` to `advanceOk`.
- [ ] **Step 7: Run tests and typecheck.** The handler test passes, and `pnpm -C <wt> run typecheck` passes. Delete the meaning module and its test (Task 2) once nothing imports it.
- [ ] **Step 8: Commit.** `feat(sent-observe): judge every candidate pair, cover waiting/blocked and Curia follow-ups (#2960)`

### Task 5: task-completion-from-sent — apply confident verdicts silently

**Files:**
- Modify: `skills/learning-jobs/tools/task-completion-from-sent/handler.ts`
- Delete: `skills/_shared/task-completion-risk.ts` and its test (only this handler imports it)
- Test: `skills/learning-jobs/tools/task-completion-from-sent/handler.test.ts`

**Interfaces:**
- Consumes: Task 1's `updateTask({ description })`, Task 3's types.
- Produces: digest items of kind `undo` (done) and `change-undo` (changed), with `before` set from the task as read. Result `data: { auto_completed, auto_changed, queued_confirm, skipped }`.

- [ ] **Step 1: Write failing tests.**
  - **Done, Curia follow-up:** a `high` `done` candidate on an `owner='curia'` `inbox-follow-up` task → `completeTask` is called. A pending wake for it is cancelled (assert through the repo stub's `completeTask` call; wake cancellation is the repo's tested behaviour) (AC 2).
  - **Done, high-priority principal task:** a task with priority 90 and subtasks is completed. There is no risk gate any more (spec: confident verdicts apply whatever the risk class).
  - **Changed:** a `changed` candidate `{dueAt, description}` → `updateTask(id, { dueAt: Date, description, progressNote })`. The progress note names the send's subject and date and the reason. A `change-undo` digest item holds `before` = the prior status/description/dueAt/wakeAt (AC 4).
  - **Changed to cancelled:** `{status:'cancelled'}` on a Curia follow-up → `updateTask(id, { status:'cancelled', progressNote })`.
  - **Wake on a principal task:** a `wakeAt` change on an `owner='ceo'` task is not applied (Review Focus 2).
  - **Already closed:** a candidate whose task is already `done` → skipped, with no digest item (Review Focus 1, apply half).
  - **Not eligible:** an `owner='curia'` task without the `inbox-follow-up` tag → skipped.
  - **No notifications:** `notifyLearningProposal` is never called, whatever the run produced.
  - **Draft-gone still asks:** a `low` draft-gone candidate still becomes a `confirm` item. Asking about a deleted draft is unchanged.
  - **Ordering:** the existing durable-undo-before-apply ordering covers `changed` too. If the digest write soft-rejects, no `updateTask` call happens.
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run skills/learning-jobs/tools/task-completion-from-sent/handler.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
  - **Eligibility:** `owner === 'ceo' || (owner === 'curia' && tags.includes('inbox-follow-up'))`, plus an active status.
  - **Routing:** `high` + `done` goes to completion; `high` + `changed` goes to a change; `low` goes to confirm.
  - **Undo and confirm notes:** use the existing `composeUndoNote` for done items. Add `composeChangeNote({ taskTitle, before, after, sentAt })` in `skills/_shared/learning-digest.ts` for the `change-undo` note text, saying what changed and that "undo task N" restores it.
  - **Second pass:** apply the change with `updateTask`, converting ISO strings to `Date`. For a `TaskTerminalStateError` (the task closed meanwhile), log it at info level and consume the candidate.
  - **Notifications:** remove the `notifyLearningProposal` call and its import.
- [ ] **Step 4: Run tests and typecheck.** Expected: both pass.
- [ ] **Step 5: Commit.** `feat(task-completion): apply confident sent-mail verdicts silently with undo records (#2960)`

### Task 6: Learning digest — undo a change, list changes

**Files:**
- Modify: `skills/learning-digest/tools/resolve-learning-digest/handler.ts` (`undo_completion` branch ~383), `skills/learning-digest/tools/list-learning-digest/handler.ts`, `skills/_shared/learning-digest.ts` (render)
- Test: the two handlers' `handler.test.ts`, `skills/_shared/learning-digest.test.ts`

**Interfaces:**
- Consumes: Task 1's `reopenTask(..., { from })` and `updateTask({ description })`, Task 3's `TaskSnapshot`.
- Produces: `undo_completion` on a `change-undo` item restores `before`. `dismiss_completion` works on `change-undo` and `fact-conflict` items. **No `tool.json` changes.**

- [ ] **Step 1: Write failing tests.**
  - **Reschedule undo:** "undo task 3" on a `change-undo` item whose `before` is `{status:'open', dueAt:X, description:D, wakeAt:null}` → `updateTask(id, { dueAt: X, description: D })`, and the item clears.
  - **Cancel undo:** `before.status = 'waiting'`, task now `cancelled` → `reopenTask(id, note, agent, { from: ['cancelled'] })`, then `updateTask(id, { status:'waiting', … , wakeAt: before.wakeAt })` when `before.wakeAt` is set.
  - **Edited by hand since:** the task's due date was edited after the change → undo still restores `before` and clears (Review Focus 3).
  - **Task gone:** the task has been deleted → an error, and the item is kept.
  - **List:** `list-learning-digest` renders a `change-undo` line naming the change, and a `fact-conflict` line (render only; Task 14 produces them).
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run skills/learning-digest skills/_shared/learning-digest.test.ts` → FAIL.
- [ ] **Step 3: Implement.** In the kind guard, `undo_completion` accepts `'undo' | 'change-undo'` and `dismiss_completion` accepts every kind. Branch on `item.kind` inside `undo_completion`.
- [ ] **Step 4: Run tests and typecheck.** Expected: both pass.
- [ ] **Step 5: Commit.** `feat(learning-digest): undo a task change made from sent mail (#2960)`

### Task 7: PR 1 wrap-up

- [ ] **Step 1: Changelog fragment.** Write `changes/feat-2960-sent-mail-learning.md`:
  ```markdown
  ### Changed
  - **Sent-mail task upkeep** — Curia closes or updates tasks your sent mail settles, without asking. (#2960)
  ```
- [ ] **Step 2: Full local check.** `pnpm -C <wt> run typecheck`, `pnpm -C <wt> run lint`, `pnpm -C <wt> vitest run skills tests/unit` → all pass. For integration failures, re-check on a pristine DB before blaming the change.
- [ ] **Step 3: Pre-PR reviews.** Run three, giving each the diff and `docs/dev/reviewing.md`: own review against `docs/dev/review-checklist.md`, a silent-failure hunt, and a security review. Fix what they find.
- [ ] **Step 4: Relabel the issue.** `gh api -X POST repos/josephfung/curia/issues/2960/labels -f labels[]=size:XL`, then `gh api -X DELETE repos/josephfung/curia/issues/2960/labels/size:L`.
- [ ] **Step 5: Open the PR.** Push, open it with the `no-loop` label, "Part of #2960" in the body (the closing keyword goes on PR 3), and follow the repo's PR template.

---

## PR 2 — cadence: the heartbeat drives the sent pass

### Task 8: Seed the watermark on a mailbox's first pass

**Files:**
- Modify: `skills/ceo-inbox/tools/ceo-inbox-sent-observe/handler.ts` (after the watermark read ~538)
- Test: its `handler.test.ts`

**Interfaces:**
- Produces: result `data.watermark_seeded: true` on a seeding run.

- [ ] **Step 1: Write failing tests.**
  - **No watermark, no drain:** writes `WATERMARK_KEY = Math.floor(nowMs / 1000)`, makes no `listAllMessages` call and no model call, and returns `watermark_seeded: true`.
  - **Existing watermark:** a mailbox with a stored watermark polls from it, with no reseed (Review Focus 4).
  - **Existing fixtures:** fixtures that relied on an empty watermark now set one.
- [ ] **Step 2: Run them.** → FAIL.
- [ ] **Step 3: Implement.** Seed when `watermark === 0 && !backfillActive`, and write through `writeScoped`. If that write soft-rejects, return failure so nothing is read.
- [ ] **Step 4: Run them again.** → PASS.
- [ ] **Step 5: Commit.** `feat(sent-observe): a mailbox's first pass starts from now, not its Sent history (#2960)`

### Task 9: The heartbeat runs the sent pass each cadence slot

**Files:**
- Modify: `src/principal-mailboxes/triage-state.ts`, `src/principal-mailboxes/triage-due.ts`, `src/scheduler/inbox-heartbeat.ts`
- Test: `tests/unit/principal-mailboxes/triage-state.test.ts`, a new `tests/unit/principal-mailboxes/triage-due.test.ts` or the existing cadence test that covers `dueMailboxes`, `tests/unit/scheduler/inbox-heartbeat.test.ts`

**Interfaces:**
- Produces:
  - `TriageState.lastSentPassAt(id): Promise<Date | null>` and `markSentPass(id, at): Promise<void>`, under key `triage.<id>.last_sent_pass_at`. A corrupt value reads as null.
  - `sentPassDueMailboxes({ mailboxIds, cadences, state: Pick<TriageState,'lastSentPassAt'>, now, tz }): Promise<string[]>`, using `isDue(cadence, lastSentPassAt, now, tz)`.
  - `InboxHeartbeatOptions.runSentPass?: (mailboxId: string) => Promise<{ ok: boolean; backfillActive: boolean }>`.

- [ ] **Step 1: Write failing heartbeat tests.**
  - **Quiet inbox:** a due-for-sent mailbox with no unread mail → `runSentPass` is called once, and `markSentPass` is recorded (AC 6).
  - **Not due:** called again within the cadence interval → not called.
  - **Drain in progress:** `backfillActive: true` → `markSentPass` is not recorded, so the next tick runs it again (backlog drain).
  - **Failure:** `ok: false` or a throw → logged at error, the tick still finishes its inbound work, and `markSentPass` is not recorded.
  - **Onboarding hold:** with `held` true → not called.
  - **Batch ceiling:** at the daily batch ceiling → still called (the ceiling is inbound-only).
  - **Order:** the sent pass runs after the inbound probe and wake work for the tick, mailbox by mailbox.
- [ ] **Step 2: Run them.** `pnpm -C <wt> vitest run tests/unit/scheduler/inbox-heartbeat.test.ts tests/unit/principal-mailboxes` → FAIL.
- [ ] **Step 3: Implement.** In `tickOnce`, after the hold check, compute the sent-due mailboxes. Run them before the `atCeiling` early return and after the inbound work, which means restructuring the end of the tick so that both the ceiling path and the normal path pass through a `runSentPasses(ids, now)` private method.
- [ ] **Step 4: Run tests and typecheck.** → PASS.
- [ ] **Step 5: Commit.** `feat(heartbeat): run the sent pass each cadence slot, by code (#2960)`

### Task 10: Wire it up, retire the daily cron

**Files:**
- Modify: `src/index.ts` (the `new InboxHeartbeat({...})` block ~4044)
- Modify: `agents/ceo-inbox.yaml`: remove the `0 7 * * *` schedule entry (lines 91–99). In the "Operating Mode" list, rename "Sent-observe and voice-learn jobs (daily and weekly cron)" to "Voice-learn job (weekly cron)".
- Delete: `tests/scenarios/cases/30j-inbox-sent-observe-only.yaml`
- Modify: `tests/unit/scenarios/schedule-payload-sync.test.ts:35`, `tests/unit/agents/schedule-skills.test.ts:27`
- Test: `tests/unit/agents/prompt-budget.test.ts`, `tests/unit/agents/ceo-inbox-prompt.test.ts`

**Interfaces:**
- Consumes: Task 9's `runSentPass`, `ExecutionLayer.invoke(toolName, input, caller)`.

- [ ] **Step 1: Wire `runSentPass`.** Call `executionLayer.invoke('ceo-inbox-sent-observe', { mailbox: id }, { contactId: 'system', role: null, channel: 'system' })`, then, if that succeeded, `executionLayer.invoke('task-completion-from-sent', {}, sameCaller)`. Return `{ ok: both succeeded, backfillActive: result.data.backfill_active === true }`. This follows the checkpoint processor's caller shape (`src/checkpoint/processor.ts:121`).
- [ ] **Step 2: Retire the cron.**
  - Remove the cron entry and the prompt text above.
  - Delete case 30j.
  - Change the payload-sync test to assert that **no** ceo-inbox scheduler case fires a payload naming `ceo-inbox-sent-observe`.
  - Change `schedule-skills.test.ts` to assert that the ceo-inbox schedule has no sent-observe entry and still has voice-learn.

  Stale declarative jobs are already cancelled at boot (`scheduler-service.ts` ~913), so no migration is needed.
- [ ] **Step 3: Run the checks.** `pnpm -C <wt> vitest run tests/unit/agents tests/unit/scenarios` → PASS. The prompt-budget test passes with a smaller ceo-inbox prompt. Update its "last recorded usage" comment.
- [ ] **Step 4: Commit.** `feat(ceo-inbox): heartbeat drives sent-observe; retire the daily cron (#2960)`

### Task 11: PR 2 wrap-up

- [ ] **Step 1: Changelog fragment.** Write `changes/feat-2960-sent-cadence.md`:
  ```markdown
  ### Changed
  - **Sent-mail observation** — runs every triage slot instead of daily at 07:00. (#2960)
  ```
- [ ] **Step 2: Check, review, open.** Run Task 7's steps 2, 3 and 5, with the PR based on PR 1's branch.

---

## PR 3 — facts from sent mail, plus the ADR

### Task 12: The facts prompt and parser

**Files:**
- Create: `skills/_shared/sent-observe-facts.ts`, `skills/_shared/sent-observe-facts.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const FACT_SEND_CHUNK = 8;
  export interface FactSend { subject: string; recipients: readonly { email: string; name: string | null }[]; text: string }
  export interface SentFact {
    send: number;
    subject: { kind: 'recipient'; index: number } | { kind: 'named'; label: string; type: NodeType };
    attribute: string; value: string; decayClass: 'permanent' | 'slow_decay';
  }
  export function buildSentFactsPrompt(sends: readonly FactSend[], today: string): string;
  export function parseSentFacts(text: string, sends: readonly FactSend[]): SentFact[] | null;
  ```
  `NodeType` comes from the entity-memory types `memory-store` uses.

- [ ] **Step 1: Write failing tests.**
  - **Valid answer:** `[{"email":"S1","facts":[{"subject":{"recipient":"R1"},"attribute":"job_title","value":"CFO","decay":"slow_decay"}]}]` → one recipient fact.
  - **Named entity:** `{"subject":{"name":"corporate offsite","type":"event"},"attribute":"date","value":"2027-03-01"}` → a named fact of type `event`.
  - **Short-lived:** `"decay":"fast_decay"` → the fact is dropped. Short-lived facts are never stored; the rest of the chunk is still valid.
  - **Unusable:** an unknown type, a recipient index out of range, or a wrong send count → `null`.
  - **Prompt:** it asks for decisions, commitments the principal made, plan changes, and facts about recipients and named things. It says one fact per item and nothing trivial or short-lived. It carries a comment pointing at `agents/ceo-inbox.yaml` "Storing facts", and the triage prompt gets the reverse pointer as a YAML comment, which costs no prompt tokens.
- [ ] **Step 2: Run them.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them again.** → PASS.
- [ ] **Step 5: Commit.** `feat(sent-observe): fact extraction prompt for outgoing mail (#2960)`

### Task 13: Store sent facts through the memory storage layer

**Files:**
- Create: `skills/_shared/sent-observe-fact-store.ts`, `skills/_shared/sent-observe-fact-store.test.ts`

**Interfaces:**
- Consumes: `ctx.entityMemory.resolveOrCreate`, `storeFact` and `resetRateLimit`; `buildCanonicalPatch`, `principalLockedFields` (`src/contacts/canonical-attribute-guard.ts`); `ctx.contactService`; the recipient contact lookup by email that sent-observe already has access to through `ctx.contactService`.
- Produces:
  ```ts
  export interface FactStoreOutcome { stored: number; redirected: number; conflicts: Array<{ key: string; label: string; reason: string }>; rateLimited: boolean }
  export async function storeSentFacts(ctx: ToolContext, facts: readonly SentFact[], sends: readonly FactSend[], source: string): Promise<FactStoreOutcome>;
  ```
  The `source` passed in is per run: `sent-mail:<mailboxId>:<runStartedAtMs>`. The function calls `ctx.entityMemory.resetRateLimit(source)` in a `finally`, following `src/drafting/recipient-context.ts:309`.

- [ ] **Step 1: Write failing tests**, with a stub entityMemory and contactService:
  - **Named subject:** a named fact → `resolveOrCreate({ label, type, source, confidence: 0.6 })`, then `storeFact({ label: 'date: 2027-03-01', properties: { attribute, value }, confidence: 0.8, decayClass, source })`.
  - **New entity:** a new entity is created for "corporate offsite" when none exists (spec: facts may create entities).
  - **Recipient subject:** a recipient fact resolves the recipient's contact by email, then their KG node. A canonical attribute (`job_title`) on a contact → `updateContactFields` and counts as `redirected`. A principal-locked field stays in the KG.
  - **Conflict:** `storeFact` returning `conflict` → recorded in `conflicts` with key `fact-conflict:<entityNodeId>:<attribute>`, and not stored.
  - **Ambiguous:** `resolveOrCreate` returning `ambiguous` → recorded as a conflict.
  - **Rate limit:** `rate_limited` → stops storing, and `rateLimited: true`.
  - **Reset:** `resetRateLimit(source)` is called even when storing throws.
  - **Errors propagate:** a thrown error from storage reaches the caller; it is not swallowed.
- [ ] **Step 2: Run them.** → FAIL.
- [ ] **Step 3: Implement.** This duplicates the resolve → canonical redirect → `storeFact` sequence `memory-store` and `extract-facts` already carry. Do not refactor those two tools (scope discipline).
- [ ] **Step 4: Run them again.** → PASS.
- [ ] **Step 5: Commit.** `feat(sent-observe): store sent-mail facts through the memory storage layer (#2960)`

### Task 14: Run fact extraction in the sent pass

**Files:**
- Modify: `skills/ceo-inbox/tools/ceo-inbox-sent-observe/handler.ts` (after the judge block; `advanceOk`)
- Modify: `skills/ceo-inbox/tools/ceo-inbox-sent-observe/tool.json` (add `contactService` to capabilities only if it is not already declared)
- Test: its `handler.test.ts`

**Interfaces:**
- Consumes: Tasks 12 and 13. The digest writers in `learning-state.ts` (`readNumberedCompletionDigest`, `writeCompletionDigest`, `writeDigestHighWater`, `assignDigestNumbers`).
- Produces: result fields `facts_stored`, `facts_failed_chunks`, `fact_conflicts`. `fact-conflict` digest items (dismiss-only).

- [ ] **Step 1: Write failing tests.**
  - **Durable facts stored:** a send stating a decision ("We're moving the corporate offsite to March 1") → the facts call is made, and `storeFact` receives an `event` entity fact with a `sent-mail:` source (AC 7).
  - **Short-lived dropped:** a model answer containing only a short-lived fact → nothing stored.
  - **No new sends:** no `infraLlm` call at all. The test's stub `infraLlm` fails the test if called (design anti-goal).
  - **Curia's own send:** a send in the ledger is never in the facts prompt (AC 8, facts half).
  - **Ledger unreadable:** no facts call.
  - **Extraction failure:** a failed or unparseable chunk → watermark held, error logged, and no facts stored from any chunk.
  - **Conflict:** a conflict → a `fact-conflict` digest item, and no notification.
  - **Rate limited:** `rateLimited` → the watermark still advances.
- [ ] **Step 2: Run them.** → FAIL.
- [ ] **Step 3: Implement.**
  - **When it runs:** after the judge, on the same non-Curia, not-held-back sends (up to `MAX_JUDGE_SENDS`), reusing `fetchedBodies`. Fetch the full body for sends without one, sharing the `getMessage` budget with the judge; a fetch failure holds the watermark as the draft-diff path does.
  - **Extraction:** chunks run in parallel with the same deadline race. Store facts only after every chunk parses.
  - **Conflicts:** write the conflict items with the same high-water-before-digest ordering `task-completion-from-sent` uses.
  - **Watermark:** add `factsOk` to `advanceOk`.
- [ ] **Step 4: Run tests and typecheck.** → PASS.
- [ ] **Step 5: Commit.** `feat(sent-observe): learn durable facts from the principal's sent mail (#2960)`

### Task 15: The ADR, then PR 3 wrap-up

**Files:**
- Create: `docs/adr/074-learning-from-sent-mail.md` (from `docs/adr/template.md`)
- Modify: `docs/adr/README.md` (add a row), `docs/adr/029-passive-email-observation-and-counterfactual-competence.md` (add an "Amended by ADR-074" line under its title)
- Create: `changes/feat-2960-sent-facts.md`

- [ ] **Step 1: Write ADR-074.** Its decisions:
  - ADR-029's three loops become five: voice, shadow, completion, plan change, facts.
  - Confident verdicts apply without asking; unconfident ones do nothing. This replaces ADR-029's "hybrid auto/confirm" for task completion.
  - No notifications for task upkeep or facts.
  - The heartbeat drives the pass by code, and the daily cron is retired.
  - A first pass starts from now.
  - Failures hold the watermark with an error log and no cap.
  - The ledger fails closed for the task and fact loops.
  - Facts may create entities.
  - Fact rules are deliberately not shared with triage, with the reason why.

  Check the next free number with `ls docs/adr | sort` first; renumber if 074 is taken.
- [ ] **Step 2: Changelog fragment.**
  ```markdown
  ### Added
  - **Sent-mail facts** — decisions, commitments and plan changes you email are remembered. (#2960)
  ```
- [ ] **Step 3: Check, review, open.** Run Task 7's steps 2, 3 and 5. The PR body says `Closes #2960`.
- [ ] **Step 4: Write the behaviour case (free).** Add a case under `tests/scenarios/cases/` (see `docs/dev/behavior-tests.md`) in which a stubbed Sent folder holds a short reply that settles an open `waiting` principal task. It asserts that the task ends `done` and that no notification was sent. Not a release-gate case until the maintainer says so.
- [ ] **Step 5: Paid behaviour run.** Propose a targeted run of that case to the maintainer, giving the run count (from the case's `runs`) and a cost estimate. Run nothing until they agree.
