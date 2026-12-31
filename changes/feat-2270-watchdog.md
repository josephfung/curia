### Added
- **Hang watchdog** — Curia restarts itself when its main thread hangs, and emails one notice. (#2270)
- **Health figures** — `/api/health` reports memory, OOM kills and event-loop lag under `resources`. (#2270)
- **`browser.maxSessions`** — caps open browser sessions at 3, closing the least recently used idle one. (#2270)
- **`hang_restart` notification type** — new bus event value for the operator's hang notice. (#2270)

### Changed
- **Console health card** — refreshes every 30 seconds, shows memory, and says when the backend is unresponsive. (#2270)

### Removed
- **`MemorySampler`** — the temporary memory logging added for #1650 is gone. (#2270)
