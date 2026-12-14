### Fixed
- **Bullpen wakes** — a mention wake sees only its own thread, so sibling threads stop sending twice. (#2858)
- **`task-create`** — a specialist's task for its delegating agent waits until that turn ends. (#2858)
- **`task-complete`** — completing an already-done task says another turn finished it. (#2858)
