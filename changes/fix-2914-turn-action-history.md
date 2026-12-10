### Fixed
- **Conversation history** — the next turn sees the tasks, wakes and sends already made, and won't repeat them. (#2914)

### Changed
- **`agent.response`** — new optional `actions` field: the task's code-built action record. (#2914)
- **`delegate`** — results include the specialist's action record as `actions`. (#2914)
