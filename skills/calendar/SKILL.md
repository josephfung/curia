---
name: calendar
description: >
  Principal calendar: list calendars/events, create/update/delete, free/busy, conflicts,
  RSVPs, and tentative holds. Load for any scheduling work.
version: "0.1.2"
tools:
  - calendar-list-calendars
  - calendar-register
  - calendar-list-events
  - calendar-create-event
  - calendar-update-event
  - calendar-delete-event
  - calendar-respond-to-invite
  - calendar-find-free-time
  - calendar-check-conflicts
  - calendar-create-hold
  - calendar-holds-sweep
---

Set `visibility` to `private` when an event's title or description is only for the principal: a meeting-prep briefing, personal time, or a health appointment. Anyone who can see the calendar then gets "busy" with no title or details. Leave `visibility` unset for everything else, so the calendar's own default applies.
