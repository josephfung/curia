### Fixed
- **Calendar holds** — booking any offered slot now releases every hold from that offer. (#2871)
- **`calendar-update-event`** — refuses to add attendees to a hold; booking goes through `calendar-create-event`. (#2871)
- **`calendar-holds-sweep`** — releases offers booked elsewhere and sees holds up to 60 days out. (#2871)
- **Scheduling consults** — a confirmed sender-proposed time is booked, inviting whoever the meeting is for. (#2871)
- **Meeting debrief** — skips tentative Curia holds. (#2871)

### Changed
- **`calendar-create-hold`** — holds carry a readable description; no holds over 60 days out. (#2871)
