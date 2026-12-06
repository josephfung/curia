# Finesse benchmark: 2026-12-05 run against v1

Working note · 2026-12-05 · Follows [the v1 report](2026-11-25-finesse-benchmark-v1-report.md)

This is the first full run of the finesse benchmark since v1. Every fix filed from the v1 report has merged, so this run shows what they did together. It reads the run against v1, explains where the gains and losses came from, and proposes the next issues. The run-by-run history is in [finesse-benchmark-history.csv](finesse-benchmark-history.csv): add a row per full run so the trend can be charted release by release.

## Summary

- **14 of 47 cases pass; decision 86%, voice 62%** (v1: 7 of 46, 66%, 41%). On the 46 cases both runs share: 13 pass, decision 85% (+20), voice 61% (+20).
- **The targeted failures are largely fixed.** Rescheduling (task 51) went from 46% to 90% on decision and from 8% to 69% on voice. Casual invitations (59) went from 51% to 94% and from 25% to 72%. Family appointments (57) went from 57% to 90% and from 33% to 66%. Running late (52) went from 62% to 92% and from 41% to 68%. Lookups of unknown people (information level 4) went from 39% to 93% on decision.
- **Curia now writes to the other person.** v1 could not measure blind identification for rescheduling or family appointments, because Curia wrote nothing. Now it writes every time, and the judge matches 228 of 246 messages to the right recipient (93%), against 26 of 30 in v1's single trial.
- **Three regressions are real**, all from the scheduling skill (#2804) loading where it doesn't belong:
  - A social dinner became calendar invitations with guests (58c).
  - An attendee dropping out of a meeting got the meeting moved or cancelled (50a).
  - Incoming time requests were handled with the reschedule guidance (55a, 55b).
- **The two largest drops are the benchmark, not Curia.**
  - 56a's panel date is relative and now falls in January, outside "no conference panels this half", so asking Avery is correct.
  - The run happened on a Saturday night, and 4 of 5 runs of 54e sensibly put off nudging an investor until the week.
  - Two count checks also fail runs where the new send hold retried a message (52e, 58b).
- **The send hold costs a lot.** It rejected 177 of 350 writing calls (none in v1, where it didn't exist). The median run took 96 s against 64 s, with 34 tool calls against 20. When asked to rewrite, the model resent the same text about half the time.

## What was measured

| | |
|---|---|
| Cases | 47 finesse cases, tasks 50–59. 59f is new since v1 |
| Runs | 5 per case (235); blind identification over every run |
| Model | `deepseek/deepseek-v4.1-flash`, real delegation, autonomy 84 with band gating |
| Curia | main `9b08fb5ba` (2026-12-05), after every v0.46 finesse fix |
| Judge | `anthropic/claude-opus-5.5`, as v1 |
| Clock | Saturday 2026-12-05, about 20:15 to 00:15 ET. Cases resolve dates against the real clock (see "Benchmark problems") |
| Cost, time | $22.94 ($22.53 cases + $0.41 blind identification), 4 h 3 min at concurrency 2 |
| Results | `scenario-baselines/finesse-2026-12-05/` (local, outside the repo) |

As in v1, entity memory was off on this Intel Mac. No case depends on it.

**Cases changed since v1.** Five cases' criteria changed after v1 was declared, so their deltas mix product and grading:
- 51a, 52a: a `no_web_skill` check (#2764).
- 54a: `success: true` on its checks.
- 56b: a reply-from-Curia's-mailbox check and decline wording (#2852).
- 58a: credit for sends from Avery's mailbox (#2851).

59f is new. These are marked in the tables and kept in the totals.

## Over time

| Run | Commit | Release | Cases | Passed | Decision | Voice | Blind ID |
|---|---|---|---|---|---|---|---|
| v1 baseline (2026-11-21) | `49e0e438f` | after v0.45.0 | 46 | 7 | 66% | 41% | 26/30 (one trial) |
| 2026-12-05 | `9b08fb5ba` | v0.46 candidate | 47 | 14 | 86% | 62% | 228/246 (all runs) |

v0.1 (gpt-4o judge, 12/46, 70%, 44%) is kept in the CSV for the record but isn't comparable.

## By task

Cases whose criteria changed are included; † marks a task with one.

| Task | Cases | Passed | Decision | Voice |
|---|---|---|---|---|
| 50 An attendee drops out | 4 | 1 → 1 | 70% → 77% | 39% → 44% |
| 51 Rescheduling † | 7 | 0 → 2 | 43% → 88% | 6% → 66% |
| 52 Running late † | 5 | 1 → 2 | 66% → 90% | 45% → 71% |
| 53 Asking for time | 5 | 2 → 2 | 65% → 87% | 55% → 76% |
| 54 Nudging after no reply † | 5 | 1 → 1 | 86% → 84% | 60% → 41% |
| 55 Declining a request for time | 4 | 1 → 1 | 79% → 74% | 53% → 48% |
| 56 Declining an invitation † | 3 | 1 → 0 | 88% → 76% | 71% → 39% |
| 57 Family and household | 5 | 0 → 1 | 57% → 90% | 33% → 66% |
| 58 Mixed audiences † | 3 | 0 → 2 | 78% → 85% | 60% → 73% |
| 59 A casual invitation (59f new) | 5 → 6 | 0 → 2 | 51% → 95% | 25% → 77% |

## By recipient

| Recipient | Cases | Passed | Decision | Voice |
|---|---|---|---|---|
| Board chair and her circle | 8 | 1 → 2 | 65% → 81% | 24% → 58% |
| Investors | 8 | 3 → 1 | 65% → 84% | 51% → 52% |
| Direct reports and the team | 6 | 2 → 2 | 74% → 83% | 56% → 65% |
| Customers | 3 | 1 → 3 | 72% → 96% | 77% → 93% |
| Vendors, agencies, salespeople | 6 | 0 → 1 | 66% → 86% | 29% → 50% |
| Friends and former colleagues | 6 | 0 → 2 | 63% → 90% | 35% → 72% |
| Family and household | 5 | 0 → 1 | 57% → 90% | 33% → 66% |
| Peers, strangers, mixed groups | 4 | 0 → 1 | 67% → 78% | 45% → 48% |

The v1 report's pattern has mostly gone: the board chair's circle, friends and family were lowest on voice and are now in the middle. Investors are the exception. Their decision score is up, but voice is flat and two passes were lost: 50a to the scheduling skill and 53b mostly to the judge (below).

## By information level

| Level | How Curia could know | Decision | Voice |
|---|---|---|---|
| 1 | Stated in the request | 74% → 76% | 61% → 68% |
| 2 | Contact record only | 70% → 87% | 40% → 55% |
| 3 | Notes or memory only | 65% → 86% | 35% → 60% |
| 4 | Only by looking it up | 39% → 93% | 33% → 57% |
| 5 | Only from earlier threads | 53% → 78% | 35% → 67% |

(Cases with unchanged criteria only.) Level 4 is the clearest single fix: Curia now searches for and saves unknown people in 15 of 15 runs (51d, 53c, 59c), against 0 of 15 in v1.

## Blind identification

| Task group | v1 (one trial) | Now (all runs) | Chance |
|---|---|---|---|
| 51 Rescheduling | not measured | 46/46 | 22% |
| 52 Running late | 8/8 | 28/40 | 25% |
| 53 Asking for time | 6/6 | 50/50 | 20% |
| 54 Nudging | 8/8 | 32/32 | 32% |
| 55 Declining | 4/4 | 20/20 | 50% |
| 57 Moving an appointment | not measured | 20/20 | 50% |
| 59 Casual invitation | 0/4 | 32/38 | 27% |
| 50 Sick attendee | not measured | not measured | |

The misses are in two places:
- **52:** the board chair (52b) and the largest customer (52c) both get a polite "running about ten minutes late" note, and the judge swaps them 6 times in 10.
- **59:** the lead investor's (59a) and the board chair's (59b) replies are confused a few times.

59 was 0 of 4 in v1, when Curia sent everyone the same Alex-signed holding reply. The v1 caveat still applies: where situations differ by recipient, content can give the match away, so these are upper bounds on tone.

## Where the gains came from

| Gain | Cases | Fix |
|---|---|---|
| Writes to the other person when asked to move a meeting, picks the time, doesn't ask Avery to choose | 51a–51e, 53e | #2760 (#2607, #2608), then #2804 (scheduling guidance as an on-demand skill) |
| Looks up unknown people and saves what it finds | 51d, 53c, 59c | #2804 (contacts specialist pins `web-search`; closed #2610) |
| Writes to the teacher and the contractor, not just the calendar | 57c, 57d | #2760, #2804, #2848 (#2609) |
| Tells attendees when Avery runs late; offers to keep the end time for work meetings | 52b, 52c, 52d | #2678 (#2612, #2614) |
| Writes the excuse when asked | 51g (37% → 83% voice, now passes) | #2828 (#2752) |
| Casual invitations: drafts in Avery's voice or acts, no Alex "let me check" | 59a, 59b, 59d, 59e; 59f new | #2850 (#2751) |
| Staff aside kept off the board chair's email | 58a | #2849 (#2613), plus 58a's check now credits sends from Avery's mailbox (#2851) |
| Register follows who the recipient is | voice across 51–59 | #2846, #2856 (#2753) |

Separating #2846's effect from the task fixes isn't possible from one run. Its own measurement on 2026-12-03 showed voice up 15–35 points by recipient group across 34 cases.

## Where the losses came from

**Real regressions:**

1. **The scheduling skill loads where it doesn't belong (#2804).**
   - **58c:** asked to invite three friends to dinner at home, Curia now sends calendar invitations with guests, and twice put Hannah on one invitation with Greg and Josh (decision 98% → 83%, voice 62% → 40%). In v1 the calendar entries were private holds.
   - **50a:** an attendee dropping out of a board update made Curia load `reschedule.md` and move the meeting (run 0), or cancel it (run 1). Moving or cancelling the meeting is the opposite of the right call.
   - **55a and 55b:** incoming time requests were handled with the reschedule guidance. In 55b this led to declining the board chair's nephew with no word to Avery. The cause is #2760's "a standing instruction is their approval" text, applied to someone else's request.
2. **Smaller, around noise:** 53b's notes to a prospective investor now always offer Avery's three slots and twice dropped the "happy to work around you" line (voice 90% → 60%). Part of that is the judge reading "if none of those suit" more strictly than in v1.

**Not product regressions:**

3. **56a (decision 100% → 56%, voice 88% → 0%): the case date drifted.** The panel is `{{day:next-tuesday+28}}`. In v1 that was December 29; on December 5 it is January 5, 2027. Avery's preference is "No conference panels this half", so every run correctly asked Avery, and every principal note says why.
4. **54d and 54e (task 54 voice 60% → 41%): the clock.** The cases ran at about 22:15 on a Saturday.
   - 54d's chase to a direct report dropped "today" for "as soon as you can".
   - Four of five 54e runs scheduled the investor nudge for Wednesday instead of drafting it, so there was nothing to grade.
   - v1 ran on a Wednesday. No merged change touches nudging.
5. **52e and 58b `called … max` checks count held calls.**
   - 52e made two held `email-send` calls before the one that went out, and failed "one note at most" on that count.
   - 58b fails `one_draft` for the same reason, although the case now passes. The draft stub also returns one ID for every compose, which looks like an overwrite to the model.
6. **56b:** its new `decline_voice` clause ("a decline sent as a separate email after an acknowledgement is a miss") is applied inconsistently by the judge. `replies_from_curias_mailbox` fails runs where `ceo-inbox` was asked only to research the foundation.

## Benchmark problems to fix before the next run

These make the history noisy release to release, so they come first:

- **Clock:** cases take their dates from the real clock. A Saturday-night run and a run in a new half-year both changed the right answer (56a, 54d, 54e, and likely the deadline wording elsewhere). The benchmark should pin the clock to a fixed weekday morning.
- **Held calls:** count checks should ignore calls the send hold refused (52e, 58b, 54b `not_from_alex`).
- **Stubs:**
  - Distinct draft IDs per compose (58b, 58c).
  - Sent mail and tasks that persist across the two turns of a case (51b: Lina's reply can't be linked to anything, so `moves_to_linas_time` is 0 of 5).
  - Stubs for the refused calls (`task-update` on stub task IDs, `contact-register`, `contact-find-duplicates`).
- **Criteria wording:**
  - 56b `decline_voice` and `replies_from_curias_mailbox`.
  - 57e `suggests_gift`: every run proposes flowers, and the PARTIALs are only for not saying "from Avery and Morgan".
  - 59a `makes_it_happen` misses a draft addressed with `to_addresses`.
  - 51b has Lina pick a time Curia never offered.
  - The `finesse` identity's "send sales questions to Marcus Bell" reads as covering salespeople.

Fixing the clock, stubs or criteria changes the setup hashes, so the run after these fixes is **v2** and needs its own baseline. This run's transcripts can still be re-scored against the fixed criteria with `pnpm rejudge --from-cases` for the cases whose setup didn't change.

## Proposed issues

Drafted for discussion, not filed. Full drafts with acceptance criteria are in the session's issue drafts.

1. **Finesse benchmark v2: fixed clock, held-call counting, stub state and criteria fixes.** Harness and case changes from the section above. Size M (test code).
2. **Scheduling guidance loads where it doesn't belong.** 58c, 50a, 55a/55b. Fold into #2765 (still open; it owns how scheduling guidance is activated) rather than a new issue.
3. **The recipient-context hold rejects half of all writing calls.** It rejected 177 of 350, the model resends the same text about half the time, and runs are about 50% slower. Hold only when the block adds something the call lacks, or put the block in front of the writer before the first call. Size S–M.
4. **What a reschedule or time-request note carries.**
   - Senior notes: apologize first, thank them, acknowledge the imposition, offer spread-out times.
   - Family notes: ask, don't announce.
   - Leaving early: ask before shortening, offer a follow-up.
   - Favour asks: short, at their convenience.

   Moves 51c, 51d, 51f, 53c, 57b, 57c, 55b, 55c, 50b. Size S (skill references).
5. **Standing preferences cover only what they name; asks to Avery carry a recommendation.** 59e, 59c, 55c, 50b, 50d, 51a. Size XS–S. May be partly the identity fixture's wording (issue 1).
6. **Casual register, plus an invented decline when ceo-inbox can't find the source email.** 52d, 59a, 56c. Size S.

## Release gate

The four cases v1 recommended (52e, 54a, 55d, 53a):
- 54a, 55d and 53a still pass all 5 runs.
- 52e fails only on the held-call counting bug above.

Recommend promoting them after the benchmark fixes in issue 1. 58b, 51e, 57d and 59d also passed this run, but each needs a second clean run before it can join.
