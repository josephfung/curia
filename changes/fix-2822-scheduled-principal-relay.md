### Fixed

- **Scheduled specialist runs** — reach the principal by asking the coordinator on the Bullpen, instead of losing updates. (#2822)
- **`bullpen-post`** — `topic` is optional, defaulting to the message's opening line. (#2822)
- **Bullpen reply ownership** — a scheduled run's relay is no longer suppressed by an unrelated running delegation. (#2822)

### Changed

- **`agent.discuss`** — **public API:** optional `senderChannelId` names the posting turn's channel. (#2822)

### Added

- **ADR-072** — specialists reach the principal through the coordinator, not pinned send skills. (#2822)
