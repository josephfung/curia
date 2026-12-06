# Specialists reaching the principal — design (#2822)

## Problem

A principal-requested scheduled ceo-inbox job lost every per-pass update. Prod numbers
are in #2822: 12 principal-only draft refusals in a week, each followed by reply text
recorded as `scheduler_undelivered`. The run had three ways it might try, and none worked:

| Attempt | What happened |
|---|---|
| `ceo-inbox-draft-compose` to `principal` | Refused, correctly. The refusal said "reply, and the coordinator sends it", but no coordinator reads a scheduled run's reply. |
| Reply text | `recordUnroutedSchedulerReply()` audits it and delivers nothing. |
| `bullpen-post` to the coordinator | Failed: `topic` was required, and ceo-inbox's relay templates never set one. |

## Survey: who can reach the principal today

| Agent | Pins `bullpen` | Scheduled work | Reaches the principal outside a delegated turn |
|---|---|---|---|
| calendar | yes | holds sweep | Bullpen |
| ceo-inbox | yes | triage, sent-observe, voice-learn, principal-made jobs | Bullpen (🚨 Urgent template) |
| meeting-debrief | yes | scans, reminder wakes | Bullpen (debrief prompt template) |
| contacts | no | dedup, grant scans: run record only | not needed |
| research-analyst | no | its own `scheduler-create` jobs | **none** |
| diagnostics, setup-wizard | no | none | not needed |

No specialist has discovery, and none pins a send skill.

## Pattern

The coordinator owns the principal channel (ADR-072). A specialist asks it on the Bullpen:

```
bullpen-post
  participants: ["coordinator"]
  content: "Please send this to the principal: <message>"
```

The coordinator's Bullpen wake already says that a send a thread asks for is a separate
action (`BULLPEN_REPLY_RULE`). The principal's reply routes back to the opener (#1972).

Rejected: pinning `email-send` on specialists, a new wrapper tool, and dispatcher
forwarding of undelivered text. See ADR-072.

## Changes

1. **`bullpen-post`:** `topic` is optional and defaults to the first non-blank line of
   `content`, cut at 80 code points. Content with no text is still refused.
2. **`ceo-inbox-draft-compose`:** on a `scheduler` or `bullpen` turn, the principal-only
   refusal names the Bullpen route. Any other channel keeps the coordinator wording.
3. **Scheduler scope note** (`formatTaskTailBlocks`): a specialist that pins `bullpen`
   gets a short addition naming the call. Not the coordinator, and not a tool-allowlisted turn.
   Such a specialist no longer gets `scheduler-delivery` (`!relaysToPrincipal` in runtime.ts):
   the note carries the `NO_REPLY` ending, the one-post rule and the escalation formats.
   The existing guard now reads "do not use the bullpen to record the run": recording
   the run is still `scheduler-report` (#1828).
4. **research-analyst** pins `bullpen`.
5. **No reply-ownership stamp on a scheduled run's post** (#1917 stamp, `BullpenDispatcher`):
   the stamp matches any running delegation from the woken agent to the sender. If the
   coordinator had a delegation to ceo-inbox running, a scheduled ceo-inbox relay landing
   meanwhile was told "do not send them a confirmation" and its send was refused.
   `bullpen-post`/`bullpen-reply` now put the turn's channel on `agent.discuss`
   (`senderChannelId`), and a `scheduler` post skips the lookup. Matching the stamp to
   the delegated task id was tried and rejected: later rounds of the delegated thread
   come from Bullpen-wake tasks and would lose the stamp.
6. **Docs:** ADR-072, and the "Reaching the principal" section of `CLAUDE.md`.

## Not changed

- No new coordinator prompt text (the coordinator prompt is near its budget).
- The ceo-inbox and meeting-debrief relay templates stay as they are; they already follow the pattern.
- `ceo-inbox-send-draft`'s principal-only refusal: that is an existing draft the principal
  sends themselves, not a message for Curia to deliver.

## Verification

- Unit: `bullpen-post` topic default, the refusal's channel branches, and the scheduler
  note for a specialist with and without `bullpen`, and for the coordinator.
- Prod: the weekly review shows no principal-only draft refusals from scheduler
  conversations with empty `next_calls`, and the job's runs open coordinator threads.
- Scenario: optional, only with the maintainer's agreement on cost (see the PR).
