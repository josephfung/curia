### Changed

- **Recipient-aware drafting** — looked-up contacts get their recipient block before the first send, so sends are rarely held. (#2881)
- **`delegate`** — **public API:** `agent.response` and the delegate result gain optional `lookedUpContactIds` from specialist contact tools. (#2881)
