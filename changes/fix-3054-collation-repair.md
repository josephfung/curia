### Added

- **`db_collation` health check** — fails while text indexes don't match the system's sort rules. (#3054)

### Fixed

- **Postgres upgrades** — Curia rebuilds text indexes at boot when a new image changes sort order. (#3054)
