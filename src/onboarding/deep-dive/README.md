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
| `history-calendar.ts` | The calendar heuristics (recurring meetings, meeting shape, calendar hours, one-off meetings). |
| `history-workstreams.ts` | What the principal is working on: the threads they wrote in or started (#2887). |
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

Pure: no I/O, no clock. The summary is `version` 2 since #2887 added `workstreams` and hand-off
subjects; a stored version 1 summary is still read (the Priorities draft then gets no
workstreams). `generatedAt` is the window's end, which also stands in for "now". The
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
`subject` is the latest forward's subject, clipped to `SUBJECT_MAX_CHARS` (120).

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

### Workstreams (#2887)

The Priorities draft's material: what the principal writes about, starts and meets on. The scan
already lists every message's subject and snippet, so this costs no extra Nylas request. Every
list is capped and every text clipped (whitespace collapsed, a cut marked `…`), so the prompt's
size does not grow with the mailbox. Subjects lose their leading `Re:`/`Fwd:` prefixes. The
Priorities prompt narrows the summary further: the top 10 `timeSpent` rows per grouping, with one-way
senders and organisations dropped, and without meeting shape.

- **`engagedThreads`:** threads (by `threadId`; a message without one is its own thread) where the
  principal sent at least one message in the window. Per thread: the latest message's subject
  (120 characters), the other people on it (senders of received mail, recipients of the
  principal's), by display name and domain, at most 5, automated addresses left out, the
  principal-sent and received counts, the first and last message times, who wrote the last
  message, and the latest received and latest principal-sent snippets (200 characters each).
  A thread whose other people are all automated, or that has no one but the principal, is
  dropped. Sorted by principal-sent count, then total messages, then the latest message, then
  thread id; the top `ENGAGED_THREADS_TOP` (80) are kept, and `engagedThreadsTotal` is the count
  before the cap.
- **`startedThreads`:** threads whose first message in the window is the principal's, neither a
  reply (`Re:`) nor a forward, with someone else on it: subject, recipient domains, time.
  Newest first, `STARTED_THREADS_TOP` (30).
- **`oneOffMeetings`:** attended timed events the principal organised or accepted, with at least
  one other non-declining attendee, that are not an occurrence of a series in
  `recurringMeetings`: title (120 characters), attendee domains (at most 10), hours, start time.
  Newest first, `ONE_OFF_MEETINGS_TOP` (40). Solo blocks (no one else) are not meetings.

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

`pickPreAiVoiceSample` (`voice-sample.ts`) is that choice. The scan fetches bodies for the messages it picks (in the fallback, the older picks plus the fill). Bodies are converted
with the repo's `htmlToPlainText` (link URLs kept, block tags on their own lines), then quoted history is cut (at the first `On … wrote:`,
`-----Original Message-----`, `---------- Forwarded message`, or an Outlook `From:` line
followed by `Sent:`/`Date:`; lines starting with `>` are dropped), then capped at 2,000
characters. An empty result is skipped.

The older listings count against `MAX_MESSAGES` and `MAX_REQUESTS`. They stop at
`MAX_REQUESTS - VOICE_SAMPLE_SIZE`, so the body fetches keep their reserved requests. Hitting
a cap marks `coverage.truncated`.

## Writing-voice calibration (#2802)

A deep-dive stage after the first hand-off (#2887: working rules and Priorities do not wait for
it; `run.ts` `voiceStage` and `calibrateStage`, logic in `calibration.ts`). The writing voice is
drafted, kept in memory while its guide (the lines under `## Guide`) is tested on emails the
principal actually answered and refined, then stored and handed off on its own, so the principal
never sees or edits a guide still under test, and reviews a tested guide once. Nothing writes the
profile: the Review imports the guide as before.

**Once per run.** The run state's `calibration` record is set `running` before anything is spent. A
resumed run drafts the voice again (it was never stored); if it finds the record still `running`
it marks it `failed` and stores the new draft as written, and if it finds it finished it stores
the new draft as written too, so a calibration is never paid for twice. **A calibration failure
never fails the deep dive.**

**Sample** (`calibration-gather.ts`, `calibration-sample.ts`). A paced Nylas read of the
principal's `Re:` replies from before `VOICE_PRE_AI_CUTOFF`, ordered by `pickPreAiVoiceSample`.
When nothing predates the cutoff, it reads forward from the voice sample's oldest mail instead. For
each reply, its thread gives the email it answered, which must come from a person. Replies are
classed by a text heuristic (decline, scheduling, acknowledgement, substantive, other). Fewer than
`CALIBRATION_MIN_SUBSTANTIVE` (15) substantive and other replies in the pool skips the run before
any model call (#2887: a guide learned from "Thanks!" and "Tuesday at 2 works" teaches little).
Then 50 are taken one type at a time, with acknowledgements and scheduling replies capped at
`CALIBRATION_SHORT_TYPE_CAP` (5) each. Fewer than 30 skips the run before any model call. In
either case a read cut short by Nylas errors or caps is recorded `failed` instead. 15 cases,
evenly spaced, are held back for the whole run and never reach the edits call.

**Rounds** (`calibration-loop.ts`), at most 3:

1. Shadow replies to the 35 learning cases with the current guide, on the **standard** tier with
   its reasoning setting, given the voice as the writing-voice draft with the guide under test in
   place (`styleForShadow`): the text the Review import would write to the writing style document.
2. One **powerful**-tier edits call over (draft, sent) pairs, returning #2801 edits applied with
   `applyVoiceGuideEdits`. The answered emails are left out, so an outsider's text cannot steer the
   rules.
3. Shadow replies to the held-back cases with the candidate guide (the current guide's come from the
   round that kept it).
4. One blind **powerful**-tier judgement per held-back case; the candidate alternates between A and B.
5. The round is kept only when the candidate wins at least `CALIBRATION_KEEP_MARGIN` (4) more
   judgements than it loses (#2887: 9–6 of 15 is noise), with at least two thirds judged.
   Otherwise the loop stops, so a second round runs only after a clear win.

It also stops on no usable edits, edits that only undo kept ones, too few learning drafts, or more
than `CALIBRATION_MAX_FAILED_CALLS` failed calls (kept rounds stay kept). Worst case: 213 calls.

**Result.** After a kept round the draft's guide is replaced and a `## How Curia tested this guide`
section (the held-back score and up to 3 escaped side-by-sides) goes before `## Check with you`.
The draft (calibrated or as written) is stored only if the run was not superseded. Otherwise the
record is `unchanged`, or `failed` when failures stopped the loop. Every call publishes `llm.call` (agent
`system:onboarding-voice-calibration`); the outcome, calls, requests and spend go in the
`calibration` record and one `voice calibration: finished` log line, and the spend joins the run's
`spendUsd`.

**Accepted gap.** A process exit after the calibration is recorded and before its draft is stored
loses the calibrated guide: the resume stores a new draft as written.
