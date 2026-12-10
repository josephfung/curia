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

Set `visibility` to `private` when an event's title or description is only for the principal: a meeting-prep briefing, personal time, or a health appointment. People the calendar is shared with then see only "busy". It is not principal-only: attendees, and anyone who can edit the calendar, still see the details, so keep principal-only notes on an event with no attendees. Visibility applies to a whole recurring series, so change it through the master event id. Leave `visibility` unset for everything else, so the calendar's own default applies.
