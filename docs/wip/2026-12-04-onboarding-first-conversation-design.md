# Onboarding: a first conversation that sets expectations and delegates (#2862) — design

Status: design, agreed with the maintainer 2026-12-04. Builds on
`2026-10-29-onboarding-journey-design.md` (§2.2–2.4), which this revises for the first
conversation only.

## Why

The first alpha box's onboarding worked, but it felt like a form. The principal:

- couldn't tell why they were being asked things, what was going on behind the scenes, or how
  long it would take ("it just started firing questions at me");
- got no wow moment, and never felt Curia had been given anything to do;
- reached an ending that was a request to book a regular check-in, and thought "is that it?";
- later got a Signal message saying the deep-dive drafts were ready, out of context. They had
  said yes to the review in console chat.

A great EA's first meeting sets the agenda, gets to know you, and walks away with work. This
design makes the first conversation do the same.

## Goals

1. **Set expectations in the first message:** what we'll do (some get-to-know-each-other
   questions, then some work delegated straight away), roughly how long it takes, and what
   Curia is doing in the background.
2. **Show progress** as the conversation goes ("two more, then we get to work").
3. **A delegation moment:** before the close, Curia offers two or three concrete tasks drawn from
   what it can see. The principal picks, and the **result arrives inside the conversation**.
4. **Suggest the people who matter** from the principal's calendar and email, rather than only
   asking.
5. **Know where the deep dive is.** It takes about 11 minutes end to end (the one real run:
   11m15s), so the drafts are usually ready before the conversation ends. The close offers to
   review them now or book a time.
6. **A close that lands:** what Curia learned, what it just did, and what's next.

## Non-goals

- Changing the Review, Check-in, Ongoing rhythm or Weekly sessions, apart from receiving the
  topics moved out of the first conversation.
- An unsubscribe capability. The principal liked "review my newsletters and unsubscribe", but
  Curia has no tool for it. It isn't on the first menu, and is filed separately if wanted.
- Fixing console chat's blank first visit (#2864) or the setup wizard's hello text (#2863).

## Anti-goals

- **Delegation-menu items as tools.** Each item is playbook and skill text that has Curia set up
  a routine (a scheduler job, a standing preference, tasks with wake times) or take an action,
  with tools it already has. A dedicated tool per item is wrong, not just deferred: the menu
  will change as principals react, and tools would freeze it.
- **Sounding like data mining.** Curia "skims" the email and calendar "to learn how you work".
  Never "reading through", "analysing" or "mining".
- **A questionnaire.** No lettered option lists for open questions, and no more than one question
  per message in "How to reach you".
- **Messaging someone else without a yes.** In the delegation moment, and in every routine it
  sets up, anything that would message a third party (a follow-up, a meeting move) is drafted and
  put to the principal first, unless they chose Spot-check. Changes to the principal's own
  calendar that a routine they agreed to makes (prep events, personal-time holds) just happen.
  *Decided 2026-12-04:* this is enforced by instructions only, as routines are today. A routine
  created in a principal turn fires with the principal as originator, so the autonomy gates don't
  apply to it, and this design doesn't change that.
- **Two announcements.** The "drafts are ready" news reaches the principal once, in one place.

## The conversation

The first-conversation section of `config/onboarding/playbook.md`, in order. Topic ids stay
where the topic survives, so existing state and scenarios keep working.

1. **Opening** (`hello`, rewritten). The first message of the conversation, not the greeting
   (which stays as it is: short, on the principal's channel, per the skill's "The greeting").
   It says, in a few lines:
   - "First some get-to-know-each-other questions, then we'll get some work off your plate
     straight away";
   - about how long. The builder sets the figure from the new topic list, about 20 minutes
     expected, and the greeting's "about half an hour" changes to match;
   - what's happening in the background. With a mailbox connected: "I'm skimming your email and
     calendar to learn how you work; I should have some drafts for you before we finish." With
     none: say this starts once they connect, later in the conversation;
   - then "Is now a good time? Type here, or talk by voice?" as today.
2. **About you** (`about-you`). As today, from the research brief, plus **suggested people**
   (below).
3. **Style** (`style`), as today.
4. **Spoken voice** (`spoken-voice`), moved up from later. One line: the voice can be changed
   under Behaviour, Spoken voice, and they can try a call any time.
5. **Independence** (`independence`), as today.
6. **How to reach you** (`reach-you`). **One question per message.** Urgency becomes an open
   question with a few examples in the sentence ("say, someone you're meeting today, or anything
   about money"), with no lettered options.
7. **Connect email and calendar** (`connect-mailbox`), as today. Connecting starts the deep dive
   (it already does). Curia mentions in one line that it'll skim in the background.
8. **What you'll notice in your inbox** (`inbox-expectations`), as today. Triage release stays
   here, so it comes before any delegation-moment action in the mailbox.
9. **Get to work** (`first-look`, rewritten: the delegation moment; below).
10. **People from your email** (new topic, `people-from-email`; `Needs: mailbox`). The second
    pass of suggested people, once the scan's summary is stored (below). Skipped if there's
    nothing to suggest.
11. **Next step** (`next-step`, rewritten as **the close**; below).

**Moved to the Review session:** `drives-imports` and `review-format`. The review-format choice
is asked when the drafts are offered at the close (now or later; together on a call or alone).
`drives-imports` becomes the Review's first topic, in the Review session inside onboarding only.
Standalone deep-dive review tasks, from a later re-run, don't get it. *(Builder-check call.)*

**Signposting.** After each topic's read-back, one short line on where they are ("That's style
done. Two more, then we get to work."). It's in the skill, not repeated in every topic.

## Suggested people

The principal liked being asked who matters. Suggesting names makes it "here's who I see, am I
right?" instead of a blank page.

- **Pass 1, in About you:** if the principal's calendar is connected, Curia looks at the last
  four weeks of meetings with its calendar tools and names the two or three people the principal
  meets most ("I see you meet with Kim and Neil a lot. Should they be on the list?"). This is
  instruction only. Without a calendar, it asks the open question as today.
- **Pass 2, `people-from-email`:** once the deep dive's summary is stored, `onboarding-progress
  status` returns `suggestedPeople`, up to five, derived in code from the stored summary:
  - two-way correspondents (`correspondents[]` with `twoWay`) by volume;
  - frequent attendees of recurring meetings (`recurringMeetings[].attendees`);
  - excluding anyone the principal already confirmed or declined, the principal, and Curia's own
    addresses. *(Builder-check call:)* onboarding state keeps the addresses the principal
    answered, confirmed or declined, in either pass. `onboarding-progress` records them (a new op,
    or fields on `topic_done`: the builder's call). `status` excludes them.

  Curia offers them: "From your email, John comes up a lot. Add him?"
- **Summary not stored yet** when the conversation reaches `people-from-email`: Curia doesn't wait.
  The topic carries over to the start of the Review session, which always follows the summary.
  *(Builder-check call.)*
- **What confirmation does:** a confirmed person is stored as a key person, a contact with their
  relationship (`contact-create` or an update to the backfilled contact), the way About you
  already stores people. Unconfirmed suggestions stay plain contacts and are never called
  important.

## The delegation moment (`first-look`)

Curia offers **two or three** items from the menu below that fit what it actually found and what
is connected, each as one line with a concrete hook ("You've got two meetings overlapping on
Thursday, want me to sort it?"). The principal picks one or more.

**Every pick produces a result in the conversation.** An action is done there and then. A routine
is set up, then **its first run happens in the conversation**, so the principal sees what they'll
get. If a run will take more than a couple of minutes, Curia says so, takes it as a side task
(the skill's existing side-request pattern), and brings the result back into the same
conversation before the close.

The menu lives in the playbook as text, so it can be edited without code:

| Item | Needs | Done now / first run | Then |
|---|---|---|---|
| **Asks I can take off your plate** | mailbox | Read the current inbox for requests made of the principal that Curia could handle (scheduling, intros, sending a document, looking something up); list three to five | Take on the ones they pick, each as its own task |
| **Your safety net** | mailbox (sent mail) | Find things the principal asked for in the last two weeks that haven't arrived (intros, meeting requests, documents); list them | Watch each one: a task with a wake time, and a follow-up when it's still missing, at their autonomy band |
| **Calendar conflicts** | calendar | Find overlaps in the next two weeks; propose a fix for each | Make the fixes they approve. Moving a meeting messages others, so under Ask first it asks |
| **Week-ahead list** | mailbox + calendar | Ask which day and time (e.g. Sunday evening); produce this week's list now | A scheduler job on that day and time |
| **Meeting prep** | calendar | For the next one-off work meeting, create a private "Prep: <meeting>" event over its first 15 minutes with a briefing (below) | A standing routine for new and upcoming meetings |
| **Protect personal time** | calendar | Ask what time they wish they had (a workout, a walk, room between meetings); find slots over the next two weeks; show them | Place recurring holds where the calendar is free; propose moves for the rest, at their autonomy band |
| *(nothing connected)* **Research someone** / **Draft the email you've been putting off** | nothing | Do it | — |

**Meeting prep, as generic text** (from the maintainer's production routine, with the specifics
removed): when a work meeting with someone outside the principal's household is booked or found
on their calendar, create a principal-only event (no attendees; *builder-check call:* not Google's "private"
visibility, which `calendar-create-event` can't set, matching what production does today) overlapping its first 15 minutes,
titled "Prep: <meeting>", with a briefing of under five sentences: who the person is and the
reason for the meeting, researched as needed. Skip health, therapy and family events, and
recurring meetings. The principal can change the exclusions. Whether the routine is a scheduler
job, a standing preference or both is the builder's call, using existing tools. Once #2869
lands, prep events are created with private visibility.

## Deep-dive awareness

The facts, in code; what to say, in the skill.

1. **`onboarding-progress status` returns `deepDive`:** `{ status: not_started | scanning |
   drafting | delivered | failed, startedAt, summaryReady }` from the stored `DeepDiveState`
   (`src/onboarding/deep-dive/state.ts`). Curia uses it to say "about ten more minutes" honestly
   (the skill gives the typical duration; there's no ETA field).
2. **The onboarding turn block** (`formatOnboardingTurnBlock`, `src/onboarding/turn-context.ts`)
   carries the same one-line state on each principal turn while onboarding is open, so a turn in
   the middle of the conversation knows without a tool call.
3. **One announcement, in the right place.** When the drafts are delivered (`handoff.ts`):
   - if the principal is mid-conversation, the news goes **into that conversation**. "Mid-
     conversation" means a principal turn in the last 15 minutes, with that turn's channel and
     conversation recorded. Today `lastPrincipalTurnAt` records only the time; it gains the
     channel and conversation id;
   - if the principal is **on a voice call**, the news waits until the call ends, then goes by
     email as below. A live call is never interrupted.
   - if the first conversation **hasn't started yet** (no principal turn since Start), the news is
     held. The turn block shows the drafts as ready, and Curia raises them at the close. If there
     is still no principal turn 24 hours after delivery, it goes by email. *(Builder-check call.)*
   - otherwise (they've left) it goes **by email**.

   **The email** (*decided 2026-12-04:* email, not the messaging channel, because it can carry the
   links and the explanation). One message to the principal (`email-send` to `principal`) with:
   - the three Doc links;
   - a line on what each document is, and what's needed from them: read it, edit freely, then
     confirm, correct or set aside;
   - that nothing in them is in effect yet;
   - "review together on a call, or alone and then reply?" and "now, or pick a time?"

   This reverses the skill's "Never email the drafts or the links" and design §2.4's "No separate
   email". If Curia can't send email, it falls back to the channel of the last turn, then the
   onboarding route. Inbox triage must not file this email out of the principal's inbox.

   Today the wake runs on the `scheduler` channel, and the model picks a send route from the
   fixed order in "Reaching the principal" (signal first). That is how the Signal message
   happened. How the wake is pointed at the live conversation (a send to it from the wake turn,
   or holding the news for the next turn in that conversation with a timed fallback) is the
   builder's call, provided the rule above holds and it's announced exactly once.
4. **At the close:** with drafts ready, Curia offers "review them now (about ten minutes) or pick
   a time", and asks the review format. Now opens the Review session in the same conversation.
   Later books it as today. With drafts not ready yet, Curia says when to expect them, and that
   it'll tell the principal right here, or by email with the links if they've gone.

The skill's line "Never mention the research" becomes "Don't mention the web homework in the
greeting". The background skim is now mentioned on purpose.

## Voice

A first conversation held by voice follows the same script: opening, order, signposting,
suggested people, the delegation menu and the close. It's carried in the parked agenda's context
(`meeting-agenda-park`). Differences:

- A first run that takes longer than the call comes straight after the call, on the principal's
  messaging channel.
- Deep-dive news during a call waits until it ends, then goes by email (see Deep-dive awareness).
  The review is asynchronous anyway.

## The close (`next-step`)

One message:

1. What Curia learned (style, independence, how to reach them, the people), one line each.
2. What it just did, and the routines it set up with when each runs next.
3. What's next: the drafts (now or a time, as above).

Booking a regular check-in is **not** part of the first conversation. The Review's `next-step`
already asks about cadence.

## What changes where

- `config/onboarding/playbook.md`: the first-conversation section as above; `drives-imports` and
  `review-format` moved to the Review; the menu.
- `skills/onboarding/SKILL.md`: opening, signposting, one question per message in reach-you,
  suggested people (both passes), the delegation moment and first runs, deep-dive awareness, the
  close, the "skimming" wording, the research line.
- `skills/onboarding/tools/onboarding-progress/`: `status` gains `deepDive` and `suggestedPeople`
  (handler, `tool.json` outputs, a `workingDocsRepo` capability for the summary).
- `src/onboarding/turn-context.ts` and onboarding state: the deep-dive line, and the last turn's
  channel and conversation.
- `src/onboarding/deep-dive/handoff.ts` (and the wake path): the announcement rule and the email.
- `meeting-agenda-park` context for a voice first conversation (skill text).
- Seeded playbooks: the playbook is seeded to `/meetings/onboarding/playbook.md`
  (`src/onboarding/playbook.ts`). The builder checks how an existing install picks up the new
  text, and states it in the PR.

## Tests

- **Unit:** `suggestedPeople` derivation (two-way only, exclusions, cap of five, empty before the
  summary); `deepDive` in `status`; the turn block's deep-dive line; the announcement rule (live
  conversation in the last 15 minutes / on a call / not started / gone → email; exactly once).
- **Behaviour (scenarios, `tests/scenarios/cases/48*`):** update the cases whose topics moved,
  and add cases for:
  - the opening: plan, length, background skim;
  - reach-you asking one question per message;
  - the delegation moment producing a first-run result in the conversation;
  - drafts ready mid-conversation being offered in the conversation and nowhere else;
  - drafts ready after the principal left arriving as one email with the links;
  - a Safety-net follow-up being drafted and put to the principal under Ask first.

  Paid runs: targeted cases only, with the maintainer's agreement and a cost estimate first.

## Left to the builder

- The exact copy, within the rules above.
- The duration figure, once the new topic list exists.
- How the ready wake reaches the live conversation (see Deep-dive awareness, point 3).
- Scheduler job versus standing preference for each routine.
- The signposting wording.
