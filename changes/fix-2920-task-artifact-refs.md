### Added

- **Task artifact refs** — tasks record the email drafts, threads and messages they wait on (ADR-073). (#2920)

### Fixed

- **`task-create`** — a task for an email thread already tracked returns the open task instead of duplicating. (#2920)
- **`task-list`** — shows each last progress note's age, so stale notes aren't repeated as current. (#2920)
- **ceo-inbox consult timeouts** — found by message ref; the description match never worked. (#2920)
