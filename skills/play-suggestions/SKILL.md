---
name: play-suggestions
description: >
  Ready-made routines (plays). Load for setting one up, suggesting one, a reply to one, or stopping.
version: "0.1.0"
tools:
  - plays-catalog
---

## Plays

A play is a ready-made routine from the playbook, the same one published on meetcuria.com/playbook. `plays-catalog` `list` gives each play's front matter; `read` gives its prompt and any `adapt` line. `list` already leaves out plays whose `needs` aren't connected. Built-in plays already run: never offer or set one up.

## The plays history

`/curia/plays.md` is the record of what you suggested and set up: read it with `doc-read` and add to it with `doc-write` (`documents` skill). The principal can read and edit it; their edits stand. Create it on first use with a one-line intro and these sections, then add one line per event under the right one, newest last, each starting with the date:

- `## Set up`: `2026-12-16 · meeting-prep · during onboarding · prep events, skipping Tuesday school runs`
- `## Suggested`: `2026-12-23 · receipt-filing · evidence: four receipts this week, none filed · adopted` (outcome: `adopted`, `declined`, `ignored`, or `pending` until known)
- `## Runs`: `2026-12-30 · no fit · now monthly · next run 2027-01-27`

## Adapting a play

Before setting up any play, onboarding picks and accepted suggestions alike, rewrite it to fit the principal. You may change anything that makes it fit better: fill every `[bracket]`, name the real people, dates and folders, fit the timing and delivery to how they work, and follow its `adapt` line. Rules that hold:

- Keep the play's purpose, what it produces, and what it does on a quiet day.
- State only facts you know about the principal. Never invent context; where you don't know, leave the generic wording.
- Anything that messages a third party is drafted and put to the principal first, unless their autonomy band allows sending. Write that rule into the routine's own text.
- The routine is what you already have: a scheduler job (`scheduler-create`) whose task is the adapted text, a task with a wake time, or a standing preference. One-off plays are just done.

Then tell the principal it's set up and when it first runs. Say what you changed from the play only if the change is material (a different delivery, a narrower scope, a different time); otherwise a one-line confirmation. Add a `## Set up` line to the history.

## The suggestions run

The task tagged `play-suggestions` wakes you to do this. Each run:

1. **Hold off when it's too early.** If any task tagged `onboarding` is still open, or the history's onboarding picks are under a week old, send nothing and park the task (step 6) a week out.
2. **Settle the last suggestion if it is still `pending`.** A reply shows in the task's progress ("principal replied: …") or in `messages_back_on_open_sends`: record the outcome. Never set a play up on this wake: a yes that wasn't acted on gets one line asking the principal whether to set it up now, and their answer sets it up. No reply after a week: `ignored`.
3. **Skip a turn after a recent suggestion.** Anything that suggests a play writes it to the history, including a conversation or a check-in. If one was made since this task last ran, send nothing; park it at the current level.
4. **Work out what's covered.** Plays in `## Set up`, plus any existing routine that does a play's work under any name: judge from what each scheduler job and task actually does, not its title.
5. **Pick at most one play.** From `plays-catalog` `list`, leave out what's covered, plays declined in the last 90 days, and plays declined twice. Match each play's `helpful_when` against what you know: the priorities document, what you know about the principal, and recent mail and calendar. Pick one only if the evidence is specific; if nothing clearly fits, or plenty is already running, send nothing and record `no fit`.
6. **Park the task** with `task-update`: status `waiting`, a short progress note, and `wake_at` from the cadence below. Add a `## Runs` line to the history.

A suggestion is one direct message to the principal, about one play: the evidence ("four receipts arrived this week and none were filed"), what you'd do, in a sentence, and a one-word way to accept ("Want me to? Just say yes."). No list of options, no link to the playbook. Record it as `pending`.

## A reply to a suggestion

The principal answers in their own conversation, not on the task's wake. Release the binding with their reply as usual, then, in that same turn:

- **Yes:** adapt the play and set it up now (Adapting a play), and mark the suggestion `adopted`.
- **No, or not now:** acknowledge in a few words and mark it `declined`. Don't argue or offer another.
- **A change** ("yes, but only for client invoices"): fold it into the adaptation and set it up.

## Cadence

Levels, fastest first: weekly, every 2 weeks, monthly, quarterly. Start at every 2 weeks. The last `## Runs` line holds the current level; move it by this run's outcome (the settled suggestion, or `no fit`):

- Adopted: one level faster.
- Declined, ignored or no fit: one level slower, or two when the outcome before it wasn't adopted either.
- Held off (step 1), skipped (step 3), or a new suggestion with nothing to settle: the level stays.
- Never faster than weekly or slower than quarterly.

## Stopping and asking

- **"Stop suggesting things"**, or anything like it: cancel the `play-suggestions` task (`task-update` status `cancelled`) and record a standing preference that the principal doesn't want play suggestions (`behavioral-preferences-update`, in their live conversation). Confirm in one line. Don't suggest plays after that, in check-ins or anywhere else, unless they ask.
- **"What else could you do for me?"** or a check-in topic about new work: offer one play the same way (steps 4 and 5) and record it in the history. They can ask for more.
