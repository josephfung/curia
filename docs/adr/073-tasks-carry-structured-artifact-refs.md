# ADR-073: Tasks carry structured artifact refs

Date: 2026-12-10
Status: Accepted

## Context

A task that waits on an email draft or thread named it only in prose: in its description or a
progress note. Nothing in code could get from a draft, a sent message or a reply back to the
task (#2920). In production that caused all of these on one day:

- the principal sent a draft the task waited on, and sent-observe did not consider the task
  (its matcher reads title and description only, and the recipient was named in a note);
- ceo-inbox filed a second task for a reply on a thread another task already tracked;
- a stale progress note ("two drafts saved, neither sent") was repeated to the principal as
  current.

ceo-inbox's consult-timeout lookup had the same flaw from the other side: it matched
`source_message_id=` in task descriptions, which `task-list` never returns.

Options considered:

1. **Keep ids in the description and parse them.** No schema change, but every reader depends
   on the model writing the id in the right shape, and `task-list` would have to return
   descriptions (a large, mostly irrelevant payload).
2. **A `task_refs` table**, one row per link. Clean relational queries, but a join on every
   task read and more repo code for a list that is short per task.
3. **A `refs` JSONB column on `tasks`** with a GIN index.

And for how links get written:

- the model passes draft, thread and message ids to the task tools, or
- the tool that creates the artifact records the link from its own result, and the model only
  names the task.

## Decision

`tasks.refs` is a JSONB array of `{ kind: 'thread' | 'draft' | 'message', id, mailbox? }`
(migration 138), with a `jsonb_path_ops` GIN index for containment lookups. Matching uses kind
and id only; `mailbox` is informational. At most 50 refs are kept per task, newest first to
survive.

Refs are written by code from tool results. The ceo-inbox draft tools take an optional
`task_id` and add the draft id and its thread id from the draft they just saved. The model
never copies a draft id. `task-create` and `task-update` take `thread_id` / `message_id` for
the email the agent is handling (triage), which is the one place the model supplies an id, and
it is the id of the message in front of it.

`task-create` with a thread an active task already has returns that task (`existing: true`)
instead of filing another. Only the caller's progress note is added to it. A wake written here would
run under the matched task's stored originator, so `wake_at` and every other input are named in
the result as not applied, along with the task's own `next_wake_at`; `task-update`, which
authorizes a wake, sets it. The heartbeat's inbox drain is never written this way (SEC-L2). `task-list` returns refs, filters by `ref` (`kind:id`), and shows
the age of the last progress note.

## Consequences

- Sent-observe finds a task by the artifact it waits on before falling back to lexical and
  then fast-tier model matching (#2920 PR 2; spec 04). The model step was costed at under
  10 cents a month at its caps; it only ever produces ask-only candidates and never holds the
  watermark.
- A send reports the tasks waiting on it: `ceo-inbox-send-draft` (by draft and thread) and
  `email-reply` (by thread and the message replied to) return the active tasks those refs name
  as `open_tasks`, so the sending agent completes or updates them in the same turn, including
  another agent's task (#2920 PR 3). Best-effort: a failed lookup never fails the send.
- Refs are only as complete as the callers that pass `task_id` / `thread_id`. Tasks created
  before migration 138, or drafts made without a `task_id`, have none; the lexical match
  stays as the fallback.
- Thread dedup can merge two genuinely separate pieces of work on one thread into one task.
  That is the intended trade: one open task per thread, updated rather than duplicated.
- Adding a ref does not move `updated_at`: refs record what a task waits on, not progress.
