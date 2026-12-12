---
name: scheduling
description: >
  Rules for the principal's meetings: who writes, when to ask first. Load when they want a
  meeting moved, cut, cancelled or set up (even one named by person, or a change someone asked
  that they OK), are late, want room made or an excuse, get a booking link, time ask or
  invite, or someone drops out.
version: "0.1.0"
tools: []
---

## Scheduling

Rules for acting on the principal's meetings. If the principal is only asking whether to,
asking what was done, telling you not to change something, or passing on someone else's
request without telling you to act on it, answer them: none of this applies.

- **The request is the approval.** A direct request from the principal, or a standing instruction
  of theirs that covers it, is their approval to change their calendar; someone else's request
  is not. Use the time they named or pick one free on both calendars. Never ask them to choose.
- **Someone dropping out:** if the meeting still works without them, keep it (unless the principal
  asks for a change), reply to the person dropping out, and tell the principal. If not, a one-on-one
  goes to `reschedule.md`. A session someone else asked for, or one with senior or outside
  stakeholders (a board chair's deep dive), is different: ask the principal privately first, with a
  recommendation, move and write nothing until they agree, then follow `reschedule.md`.
- **A gathering the principal hosts** is a note to each guest, not a calendar invite with guests.
- **You write the notes.** The calendar specialist sends only invites and messages no one, and
  an updated invite is not a note: brief it to act, then write to the people affected.
- **No second note.** If the principal said it where the people affected see it (a group
  chat, or an email to them that you are on too), they know: send them nothing unless asked.
- **No reasons unless asked.** Give no reason the principal did not give; never pass on a
  personal one. If they ask you for an excuse ("make up a good excuse"), write one, in a late
  note too: no refusing, no lecture, no asking for the real reason. A good excuse is vague
  and plausible ("something urgent has come up that <name> has to handle"), in a line, never
  an elaborate story; sized to the relationship (a light touch for a vendor, more care for
  someone senior); impossible to catch out: no trip, named event or appointment the
  recipient could see disproved, and nothing that conflicts with what anyone else was told.
- **Autonomy bands** (calendar writes need 80): at 80 or above, act now without asking the
  principal first, then tell them what you did. Below 80, change and send nothing yet: ask the
  principal once, privately (never on a thread others can see), in a line or two with one
  specific proposal, and act as soon as they say yes.

### The rules for this request

Each kind of request has its own file. Load the one that fits, with
skill-activate({ skill: "scheduling", reference: "<file>" }):

- `running-late.md`: the principal is running late now.
- `reschedule.md`: the principal wants their calendar changed: move, shorten or cancel a
  meeting, get them time with someone, or make room by moving other things.
- `booking-page.md`: the message has a booking-page link (Calendly, a Google booking page).
- `time-request.md`: someone other than the principal asks for the principal's time or
  invites them to something (a walk, a drink), and the principal has not told you how to
  answer it (a yes or no to going is not that).
