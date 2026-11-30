# Deep dive: history scan and summary (#2362)

The deep dive reads the principal's mail and calendar **once**, turns it into a stored summary,
and every later step (contacts backfill, the three drafts) reads only that summary. This file
documents the scan and each heuristic exactly as implemented; it is reviewed with the code.
Defaults live in `limits.ts`; design background is `docs/wip/2026-11-23-deep-dive-design.md`
§2 and §2a.

| File | What it does |
|---|---|
| `scan.ts` | `scanHistory`: the Nylas I/O. Returns raw messages, sent bodies, events, principal addresses, coverage. |
| `history-summary.ts` | Types and the pure `summarise`; the mail heuristics and `timeSpent`. |
| `history-calendar.ts` | The calendar heuristics (recurring meetings, meeting shape, calendar hours). |
| `voice-sample.ts` | Which sent messages form the voice sample, and how their bodies are cleaned. |
| `summary-util.ts` | Evidence, median, ordering helpers. |
| `calibration*.ts` | The writing-voice calibration with shadow replies (#2802), below. |

## The scan (`scanHistory`)

- **Window:** `WINDOW_DAYS` (90) back from `now`. Mail uses `receivedAfter`/`receivedBefore`
  (Unix seconds); the calendar uses ISO bounds.
- **Only the given mailbox ids.** Ids no longer connected are skipped with a warning and
  mark the scan truncated.
- **Pace:** `PAGE_DELAY_MS` before every call the scan makes except its first, across steps
  and mailboxes; `listAllMessages` paces its own later pages.
- **Order** (the request and message budgets are shared across the whole run):
  1. Each mailbox's calendar: `listCalendars()` (1 request), then the primary calendar
     (`isPrimary`) listed in `CALENDAR_WINDOW_DAYS` (7-day) windows, `expandRecurring: true`,
     `limit` 1,000 per window. 90 days is 13 windows. Each of a
     window's page requests (up to 25) is counted as it goes out, through `listEvents`'
     `beforePage`, and pages after the first wait `PAGE_DELAY_MS`. No primary
     calendar: warn, skip that calendar and mark the scan truncated. A window that hit 1,000
     events or reported `onIncomplete` marks the scan truncated.
  2. Each mailbox's `SENT` folder for the 90-day window via `listAllMessages`, with
     `VOICE_SAMPLE_SIZE` requests held back for the voice bodies.
  3. Each mailbox's older `SENT` mail for the voice sample, as in *Voice sample* below. Same
     request reservation, and the messages count toward `MAX_MESSAGES`. They are not part of
     the 90-day summary.
  4. Up to `VOICE_SAMPLE_SIZE` sent bodies via `getMessage` (1 request each), the messages chosen
     in *Voice sample*. A body that is gone (404) is skipped with a warning.
  5. Each mailbox's received mail via `listAllMessages` with no folder filter — the bulk, so it
     goes last. Everything in the window counts except messages in `SENT`, `DRAFT`, `SPAM` or
     `TRASH`, so archived mail (Gmail mail out of `INBOX`) is received mail too.
- **Listing:** `listAllMessages({ folder?, receivedAfter, receivedBefore, maxScan, pageDelayMs: PAGE_DELAY_MS, onPage })`.
  `maxScan` is what is left of `MAX_MESSAGES`. `onPage` adds each page's requests (retries
  included) to the count, counts rate-limited pages, and returns `false` once the request count
  reaches the step's limit, which stops paging while keeping the messages already read.
- **Caps end a step, not the run.** Reaching `MAX_MESSAGES` or `MAX_REQUESTS` (or a listing
  that reports `truncated`) skips the rest of that step and marks `coverage.truncated`; later
  steps still run if budget remains (so the voice bodies get their reserved requests). The only
  overshoot is the retries inside the final page.
- **Transient failures are scoped to a step.** The steps are: each mailbox's calendar, each
  mailbox's Sent listing, each mailbox's older Sent listing (and, when it runs, the oldest-mail
  search), the voice bodies, each mailbox's received listing. `listAllMessages`
  retries 429s and 5xx and doubles its page delay after a 429. The calendar client (Nylas SDK)
  does not retry, so each calendar call gets one retry after a pause that starts at
  2 × `PAGE_DELAY_MS` and doubles, up to 30 s, with every calendar 429 or status-0 error in the
  scan (the SDK's `NylasSdkTimeoutError` counts as status 0; each
  counted in `rateLimited`; a retried listing's pages are counted again). A transient error that outlasts the retries — 429,
  5xx, or status 0 (the fetch itself failed: DNS, a reset, a timeout) — ends only the step it
  happened in: the scan is marked truncated with a warning and the next step runs. A listing
  keeps the pages it read before the failing one (`listAllMessages` returns them with `endedOn`
  when `onPage` is set); a listing whose first page fails reads nothing. Events from earlier
  calendar windows are kept.
- **A total outage fails the run.** When the scan read no message and no event, and at least
  one step ended on a transient error, it throws instead of returning an empty summary. An
  empty mailbox with no errors still succeeds.
- **Deduplication:** a message listed twice (self-sent mail is in both the Sent and the received
  listing) is kept and counted once.
- **Any other error propagates** (auth 401/403, a bad grant): the run fails.
- **Principal addresses:** the scanned mailboxes' non-empty `address` values, plus every sender
  of a `SENT`-folder message (send-as aliases), lower-cased.
- **Coverage:** `messagesRead` is the 90-day mail returned in `messages` (the older voice-sample
  listing is not part of it); `eventsRead` is events deduplicated by id; `requests`,
  `rateLimited` (pages that saw a 429), `errors` (steps ended by a 5xx or a failed fetch) and
  `truncated` as above. One info line logs the coverage and duration.

## The summary (`summarise`)

Pure: no I/O, no clock. `generatedAt` is the window's end, which also stands in for "now". The
input `timezone` is the principal's IANA zone (the caller resolves it with `usableTimezone`, as
inbox triage does); an unusable zone throws. Messages and events are deduplicated by id and
every list is sorted with explicit tie-breakers (code-point string order, never locale), so the
same input — in any order — gives the same summary.

**Evidence** on every item: up to 10 ids, newest first (ties by id).

**Principal addresses** = the given addresses plus every sender of a `SENT`-folder message in
the 90-day `messages`, lower-cased. The voice sample also counts the senders of the older sent bodies. A principal address is never a correspondent, attendee, `timeSpent` key or
hand-off target: self-sent mail, CC to self and alias mailboxes all drop out. A message whose
sender is a principal address is *principal-sent*; any other message is *received*.

### Correspondents

- Received: the sender (`from[0]`) gets `received + 1`. Sent: every distinct non-principal
  address in To and Cc gets `sent + 1`.
- `name`: the first non-empty display name seen (oldest message first); `null` if none.
- `domain`: the part after `@`. `kind`: `classifyEmailSender(email)`.
- `twoWay`: `received ≥ 1` and `sent ≥ 1` and `received + sent ≥ TWO_WAY_MIN_MESSAGES` (3).
- `medianReplyMinutes`: for each received message, the minutes until the next principal-sent
  message in the same `threadId` (to anyone; a message with no `threadId` has no reply time); the median per sender, rounded; `null` when no
  received message was followed by one.
- Sorted by `received + sent` descending, then address. Not capped.

### Unopened

Received messages still in `INBOX` that are `unread` and older than 7 days before the window's
end, grouped by sender domain (unread archived mail was dealt with, so it is not unopened). Sorted by count descending, then domain.

### Handed off

Principal-sent messages whose subject starts `Fwd:`, `Fw:` or `FW:` (any case, optional space
before the colon), to the first non-principal recipient (To, then Cc). Forwards to no one but
the principal are skipped. One item per (thread, recipient), or per message when it has no `threadId`; newest first.

### Calendar

Cancelled events are ignored. *Timed* events have both start and end. *Declined* means a
principal participant's status is `no`. *Attended* = timed and not declined. All-day events
count for nothing except declined/moved.

- **Recurring meetings:** timed events grouped by `masterEventId`, or by their own id when
  they carry `recurrence` (a master). A group with ≥ 3 distinct start times in the window
  counts, but only when the principal organised the series (`organizerEmail`) or accepted
  (`yes`) at least one occurrence: an unanswered or declined invite is an outsider's, and its
  attendees and title must not reach the backfill or the drafts. `cadence` from the median gap between consecutive starts: ≤ 1.5 days `daily`,
  5.5–8.5 `weekly`, 12.5–15.5 `biweekly`, 26–35 `monthly`, else `every N days`.
  `minutesPerOccurrence` = median duration. `title` = the latest occurrence's title.
  `attendees` = non-principal, non-declining participants across occurrences, sorted. Ordered
  by total attended minutes, descending, then series id.
- **`medianMinutes`:** median length of attended events (0 when none).
- **`bufferMinutesMedian`:** attended events grouped by principal-local start date; the gap
  from each event's start back to the latest end so far that day (overlap = 0); gaps over 120
  minutes are not buffers. Median, 0 when none.
- **`keptClearBlocks`:** principal-local Monday–Friday, 08:00–18:00, in 30-minute slots, over
  the dates whose whole 08:00–18:00 lies inside the window. A slot is busy on a date when an
  attended event with `busy !== false` overlaps it. A slot is kept clear for a weekday when it
  is free on ≥ 75% of that weekday's dates. Consecutive clear slots merge; blocks under 60
  minutes are dropped. `weekday` is ISO (1 = Monday). Not computed (empty) when the calendar
  has fewer attended busy events than weeks in the window — a near-empty calendar would
  otherwise call every weekday kept clear.
- **`declinedOrMoved`:** events (not cancelled) the principal declined, or whose
  `originalStartTime` differs from `startTime`.
- **`meetingShape.evidence`:** declined/moved event ids first, then attended ones, newest first
  within each, 10 at most.

### Time spent

Three groupings, each sorted by `calendarHours` descending, then `messages`, then key, and
capped at 25 rows:

- **person** (`classifyEmailSender` = `person`): `calendarHours` = attended hours of events the
  address attended (not declining); `messages` = its `received + sent`.
- **organization**, key = domain, excluding automated addresses and personal-webmail or shared
  domains (`isNonOrgDomain`): `calendarHours` = attended hours of events with anyone from that
  domain (once per event); `messages` = distinct messages with anyone from that domain.
- **series**, key = series id (see `recurringMeetings` for its title): attended hours of each
  recurring series; `messages` = 0.

Person and organization hours count only events the principal organised or accepted, as for
recurring series: an unanswered invite's attendees are an outsider's to choose. Hours are
rounded to two decimals.

### Voice sample

The sample is the principal's own sent mail from before AI writing tools were widespread.
`VOICE_PRE_AI_CUTOFF` is 30 Nov 2022, 00:00:00 UTC (ChatGPT's public release). A message
counts as before the cutoff only when its date is strictly earlier.

The scan lists each mailbox's Sent folder with `receivedBefore` just under the cutoff and no
lower bound. Nylas returns newest first, so the first pages are the most recent pre-cutoff
mail. The listing stops once `VOICE_SAMPLE_SIZE` eligible messages are in hand, or a cap is
hit. Those messages are kept for the sample only: correspondents, unopened, handed-off,
calendar and time spent still come from the last `WINDOW_DAYS`.

From that pre-cutoff mail: skip forwards and mail to no one but the principal; newest first,
one message per distinct first recipient, then the rest newest first, up to
`VOICE_SAMPLE_SIZE` (60). Pre-cutoff mail that is all forwards or self-only does not fall
through to later mail.

When the pre-cutoff listing finishes empty, the sample is the oldest sent mail available
instead (the least likely to have been written with an AI tool). The scan looks between the
cutoff and the 90-day window — Nylas is newest-first, so it probes for the earliest date,
then reads forward from it, oldest mailbox first. `pickPreAiVoiceSample` picks from that older mail, and the scan
then fills any remaining slots from the 90-day sent mail, oldest first, with `pickVoiceCandidates`. The same skip and spread rules apply, oldest first. A
pre-cutoff listing that stopped on a cap does not prove the mailbox has no older mail, so
this fallback does not run; the 90-day sent mail is used and the scan is truncated.

`pickPreAiVoiceSample` (`voice-sample.ts`) is that choice. The scan fetches bodies for the messages it picks (in the fallback, the older picks plus the fill). Bodies are HTML-stripped
with the repo's `htmlToPlainText`, then quoted history is cut (at the first `On … wrote:`,
`-----Original Message-----`, `---------- Forwarded message`, or an Outlook `From:` line
followed by `Sent:`/`Date:`; lines starting with `>` are dropped), then capped at 2,000
characters. An empty result is skipped.

The older listings count against `MAX_MESSAGES` and `MAX_REQUESTS`. They stop at
`MAX_REQUESTS - VOICE_SAMPLE_SIZE`, so the body fetches keep their reserved requests. Hitting
a cap marks `coverage.truncated`.

## Writing-voice calibration (#2802)

The voice draft describes how the principal writes; the calibration tests that description
before the principal sees it. It writes shadow replies to emails the principal actually answered,
compares them with what they sent, and refines the draft's guide, so the principal reviews a tested
guide once, in the Review, and is not asked to review it again afterwards.

**When.** A deep-dive stage between drafting and the hand-off (`run.ts` `calibrateStage`, logic in
`calibration.ts`). It works on the writing-voice draft's guide: the lines under `## Guide`, a
heading the drafting prompt fixes. A draft without that section, or with an empty one, is skipped.

**Once per run.** The run state's `calibration` record is set `running` before anything is spent.
A resumed run (the watcher or boot, after a crash) that finds it still `running` marks it `failed`
and hands off the draft as written: an interrupted calibration is never paid for twice. A finished
record (`calibrated`, `unchanged`, `skipped`, `failed`) is skipped on resume. A forced re-run of
the deep dive is a new run and calibrates its new draft. The stage touches `updatedAt` while it
runs, as the scan does, so it never looks stalled. **A calibration failure never fails the deep
dive:** the draft goes to the Review as it was written.

**Sample** (`calibration-gather.ts`, `calibration-sample.ts`). The run reads the stored history
summary (principal addresses, voice-sample ids) and makes its own paced Nylas read.

- **Pre-cutoff replies.** Each mailbox's Sent folder strictly before `VOICE_PRE_AI_CUTOFF` is
  listed newest first, until 2 × `CALIBRATION_POOL_SIZE` replies or `CALIBRATION_MAX_LISTED`
  messages.
- **Oldest-mail fallback.** It runs only when those listings finish with nothing before the
  cutoff. A listing that ended early runs no fallback, as in the scan. It lists Sent mail forward
  from the earliest date among the first voice-sample messages in 30-day spans, up to
  `CALIBRATION_FALLBACK_SPAN_DAYS`, until enough replies are listed.
- **Replies.** A reply has a `Re:` subject and a thread. Replies are ordered by
  `pickPreAiVoiceSample`: newest pre-cutoff first, else oldest first, distinct first recipients
  first, forwards and self-only mail skipped.
- **The email each reply answers.** Read in that order. The thread up to the reply
  (`listMessages` with `threadId`, 1 request) gives the latest message from someone else. Its
  sender must be a person (`classifyEmailSender`). Then both bodies are fetched (2 requests), with
  quoted history cut and capped as for the voice sample (`voiceBody`). This stops at
  `CALIBRATION_POOL_SIZE` cases.
- **Reply types.** Each reply is classed by a heuristic on its text, first match wins: decline,
  scheduling, acknowledgement (≤ 25 words), substantive (≥ 120 words), other.
- **The sample.** `CALIBRATION_SAMPLE_SIZE` (50) cases are taken one type at a time in turn,
  keeping the picker's order within each type.
- **Too few.** Fewer than `CALIBRATION_HOLDOUT_SIZE` + `CALIBRATION_MIN_LEARN` (30) cases skips
  the run with a logged reason, before any model call; the draft is handed off as written. When the read was
  cut short (Nylas errors or caps), the run is recorded `failed` instead: the shortfall says nothing
  about the mailbox.
- **Budget.** `CALIBRATION_MAX_REQUESTS`. The listings stop early enough to leave 3 requests per
  pooled case. A 404 skips a case. Transient Nylas failures skip a case, and 5 of them end the
  read. Any other error (auth) fails the run before it spends on models.

**Split.** `CALIBRATION_HOLDOUT_SIZE` (15) cases, evenly spaced through the sample, are held back.
The rest are the learning set. The split is fixed for the run, and held-back cases never reach
the edits call.

**Rounds** (`calibration-loop.ts`), at most `CALIBRATION_MAX_ROUNDS` (3):

1. **Learning drafts.** Shadow replies to the learning set with the current guide.
   - Model: the **standard** tier with the tier's reasoning setting, as the ceo-inbox agent's
     triage turn resolves it.
   - Voice: given as `executive-profile-get` returns it, the summary (`writingVoiceSummary`) plus
     the profile object, with the guide under test in place of the profile's: the voice triage
     will see once the Review imports the guide.
   - It is one call per email, not a full agent turn.
2. **Edits.** One **powerful**-tier call over (draft, sent) for the learning set; the email each
   answers is left out, as in voice-learn, so an outsider's text cannot steer the proposed rules. It
   returns edits in the #2801 shape (`parseVoiceGuideEdits`). Edits that change nothing, or quote
   text the guide does not hold, are dropped, as voice-learn drops them.
   - Each round's edits are composed onto the edits already kept (`composeEdits`: A→B then B→C is
     A→C), all against the start guide.
   - The candidate guide is the start guide with that list applied (`applyVoiceGuideEdits`), so
     what is scored is exactly the guide that goes into the draft.
3. **Held-back drafts.** Shadow replies to the held-back set with the candidate guide. The current
   guide's held-back drafts come from the round that kept it; round 1 writes them.
4. **Blind judgement.** One **powerful**-tier judgement per held-back case: which of drafts A and
   B is closer to what the principal sent. The candidate is A when (case index + round) is even.
5. **Keep or stop.** The round is kept only when the candidate wins more judgements than it
   loses, with at least two thirds of the held-back set judged. Otherwise the loop stops.

The loop also stops when there are no usable edits, when a round only reverts kept edits, or when
fewer than two thirds of the learning drafts were written. A run whose failed
model calls (errors, empty or unreadable replies) pass `CALIBRATION_MAX_FAILED_CALLS` stops too.
Rounds already kept are kept. Calls run 4 at a time.

**Result.**

- **Pairs.** Every shadow reply is stored with what was sent at `CALIBRATION_PAIRS_PATH`
  (console-only), in the voice-learn diff format (`formatDiffBlock`). Draft ids name the round and
  role.
- **A kept round.** The draft's guide lines are replaced with the calibrated guide (the start guide
  with the kept edits applied), and a `## How Curia tested this guide` section is added before
  `## Check with you`: how many replies were used, the last kept round's held-back score, and up
  to `CALIBRATION_EXAMPLES` side-by-sides (what the principal sent, Curia's draft with this guide),
  the ones the judge preferred first. The examples are escaped (`literal`), so mail text cannot
  render as links, formatting or headings. The rest of the draft is unchanged. The calibrated draft
  replaces the written one only while that is unchanged and the run is still this one.
- **Nothing writes the profile.** The Review imports the guide as before, on the principal's
  confirmation; the tested section is background, not part of the guide.
- **No kept round.** `unchanged`, and the draft is handed off as written; `failed` when failures
  stopped the loop (too many failed calls, a failed edits call, too few learning drafts).
- **Spend.** Every call publishes `llm.call` (agent `system:onboarding-voice-calibration`). The
  outcome, rounds, calls, failed calls, spend and requests are stored in the run state's
  `calibration` record, the spend is added to the run's `spendUsd`, and one line logs them,
  `voice calibration: finished`.

**Accepted gaps.** A superseded run that finishes its calibration still writes the pairs doc (a
record nothing reads), and a process exit between storing the calibrated draft and recording it
leaves the record `failed: interrupted` while the draft holds the calibrated guide.

**Trial runs.** `pnpm voice-calibration-trial` runs this calibration once against an instance's
database and mailbox, read-only, and writes the result to a local directory (see the script's
header for the flags and cost).

**Worst case.** 3 × (35 learning drafts + 1 edits call + 15 held-back drafts + 15 judgements),
plus 15 round-1 baseline drafts: 213 calls.
