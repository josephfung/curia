---
name: play-suggestions
description: >
  Ready-made routines (plays). Load when setting one up, suggesting one, or the principal answers one.
version: "0.1.0"
tools:
  - plays-catalog
---

## Plays

A play is a ready-made routine from the playbook, the same one published on meetcuria.com/playbook. `plays-catalog` `list` gives each play's front matter; `read` gives its prompt and any `adapt` line. `list` already leaves out plays whose `needs` aren't connected. Built-in plays already run: never offer or set one up.

## The plays history

`/curia/plays.md` is the record of what you suggested and set up. It is a log: one line per event, newest last, and lines are never edited or removed. Read it with `doc-read`; add a line with `doc-write` mode `append` and the `expected_version` from that read (on a conflict, read again and retry). Create it on first use (mode `create`, type `log`) with a one-line intro. The principal can read and edit it; their edits stand. Each line starts with the date and a kind:

- `2026-12-16 · set-up · meeting-prep · during onboarding · prep events, skipping Tuesday school runs`
- `2026-12-23 · suggested · receipt-filing · evidence: four receipts this week, none filed`
- `2026-12-24 · outcome · receipt-filing · adopted` (or `declined`, `ignored`)
- `2026-12-30 · run · no fit · now monthly · next run 2027-01-27`

A suggestion with no `outcome` line yet is pending.

## Adapting a play

Before setting up any play, onboarding picks and accepted suggestions alike, rewrite it to fit the principal. You may change anything that makes it fit better: fill every `[bracket]`, name the real people, dates and folders, fit the timing and delivery to how they work, and follow its `adapt` line. Rules that hold:

- Keep the play's purpose, what it produces, and what it does on a quiet day.
- State only facts you know about the principal. Never invent context; where you don't know, leave the generic wording.
- Anything that messages a third party is drafted and put to the principal first, unless their autonomy band allows sending. Write that rule into the routine's own text.
- The routine is what you already have: a scheduler job (`scheduler-create`) whose task is the adapted text, a task with a wake time, or a standing preference. One-off plays are just done.

Then confirm in one line that it's set up and when it first runs. Don't restate what the play does: they just agreed to it. Add a line on what you changed only if the change is material (a different delivery, a narrower scope, a different time). Log a `set-up` line.

## The suggestions run

The task tagged `play-suggestions` wakes you to do this. Each run:

1. **Hold off when it's too early.** If any task tagged `onboarding` is still open, or the history's onboarding picks are under a week old, send nothing and park the task (step 6) a week out.
2. **Settle the last suggestion if it is still pending.** An `outcome` a live reply already logged after the last `run` line counts as this run's settled outcome: use it for the cadence, and the run line you log then keeps later wakes from applying it again. A reply shows in the task's progress ("principal replied: …") or in `messages_back_on_open_sends`: log its `outcome`. A routine that now does the play's work means it was set up in their conversation: log `adopted` and `set-up` if the history lacks them. Never set a play up on this wake: a yes that wasn't acted on gets one line asking the principal whether to set it up now, and their answer sets it up. No reply after a week: log `ignored`.
3. **Skip a turn after a recent suggestion.** Anything that suggests a play writes it to the history, including a conversation or a check-in. If one was made since this task last ran, send nothing; park it at the current level.
4. **Work out what's covered.** Plays with a `set-up` line, plus any existing routine that does a play's work under any name: judge from what each scheduler job and task actually does, not its title.
5. **Pick at most one play.** From `plays-catalog` `list`, leave out what's covered, plays declined in the last 90 days, and plays declined twice. Match each play's `helpful_when` against what you know: the priorities document, what you know about the principal, and recent mail and calendar. Pick one only if the evidence is specific; if nothing clearly fits, or plenty is already running, send nothing; the run is `no fit`.
6. **Park the task** with `task-update`: status `waiting`, a short progress note, and `wake_at` from the cadence below. Log a `run` line with the level and the next run.

**Bookkeeping comes before the send.** The history write and the step 6 park are what keep a suggestion from repeating. Do them first, and if either is refused, send nothing this run. Writes are blocked below autonomy score 60 while a send to the principal alone is not, and a refused write raises an approval request for the principal: when your autonomy block shows a score below 60, skip the writes and the send, and do no bookkeeping this run (the task is re-armed a week out at the next boot).

A suggestion is one direct message to the principal, about one play: the evidence ("four receipts arrived this week and none were filed"), what you'd do, in a sentence, and a one-word way to accept ("Want me to? Just say yes."). No list of options, no link to the playbook. Log the `suggested` line before sending it.

## A reply to a suggestion

The principal answers in their own conversation, not on the task's wake. Release the binding with their reply as usual, then, in that same turn:

- **Yes:** adapt the play and set it up now (Adapting a play), and log `outcome` `adopted`.
- **No, or not now:** acknowledge in a few words and log `outcome` `declined`. Don't argue or offer another.
- **A change** ("yes, but only for client invoices"): fold it into the adaptation and set it up.

## Cadence

Levels, fastest first: weekly, every 2 weeks, monthly, quarterly. Start at every 2 weeks. The last `run` line holds the current level; move it by this run's outcome (the settled suggestion, including one logged by a live reply since the last `run` line, or `no fit`):

- Adopted: one level faster.
- Declined, ignored or no fit: one level slower, or two when the outcome before it wasn't adopted either.
- Held off (step 1), skipped (step 3), or a new suggestion with nothing to settle: the level stays.
- Never faster than weekly or slower than quarterly.

## Stopping and asking

- **"Stop suggesting things"**, or anything like it: cancel the `play-suggestions` task (`task-update` status `cancelled`) and record a standing preference that the principal doesn't want play suggestions (`behavioral-preferences-update`, in their live conversation). Confirm in one line. Don't suggest plays after that, in check-ins or anywhere else, unless they ask.
- **"What else could you do for me?"** or a check-in topic about new work: offer one play the same way (steps 4 and 5) and log it. They can ask for more.
