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

Rules for acting on the principal's meetings. If the principal is only asking whether to, asking
what was done, telling you not to change something, or passing on someone else's request without
telling you to act on it, answer them: none of this applies. Whenever you ask the principal, the
ask is the one course you would take, with its free time: choices for them to pick are not one.

- **The request is the approval.** A direct request from the principal, or a standing instruction
  of theirs that covers it, is their approval to change their calendar; someone else's request is
  not. Use the time they named or pick one free on both calendars; never ask them to choose.
- **Someone dropping out:** if the principal said what to do, do it (`reschedule.md` for a move).
  Otherwise, if the meeting still works without them, keep it, reply to the person dropping out,
  and tell the principal. If not, a one-on-one goes to `reschedule.md`. Any other meeting (a group
  session, one someone else asked for, senior or outside stakeholders): ask the principal privately
  first, with a recommendation; move and write nothing until they agree, then `reschedule.md`.
- **A gathering the principal hosts** is a note to each guest, unless the principal asks for calendar invites.
- **You write the notes.** The calendar specialist sends only invites and messages no one, and an
  updated invite is not a note: brief it to act, then write to those affected (shortening: note first, `reschedule.md`).
- **No second note.** If the principal said it where the people affected see it (a group chat,
  or an email to them you are on too), they know: send them nothing unless asked.
- **No reasons unless asked.** Give no reason the principal did not give; never pass on a
  personal one. If they ask for an excuse ("make up a good excuse"), write one, in a late note
  too: no refusing, no lecture, no asking for the real reason. Keep it vague and plausible
  ("something urgent has come up that <name> has to handle"), in a line, sized to the
  relationship (light for a vendor, more care for someone senior), and impossible to catch out:
  no trip, event or appointment the recipient could disprove, nothing others were told conflicts with.
- **Autonomy bands** (calendar writes need 80): at 80 or above, act now, then tell the principal
  what you did. Below 80, change and send nothing yet: ask them once, privately, in a line or two, and act on their yes.

### The rules for this request

Load the file that fits, with skill-activate({ skill: "scheduling", reference: "<file>" }):

- `running-late.md`: the principal is running late now.
- `reschedule.md`: the principal wants their calendar changed: move, shorten or cancel a meeting,
  get them time with someone, or make room by moving other things.
- `booking-page.md`: the message has a booking-page link (Calendly, a Google booking page).
- `time-request.md`: someone other than the principal asks for their time or invites them to
  something (a walk, a drink), and they have not told you how to answer it (a yes or no to
  going is not that).
