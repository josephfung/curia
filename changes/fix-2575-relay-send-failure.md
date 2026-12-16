### Fixed

- **Approved relays** — a send the provider refuses is now audited and reported as not sent. (#2575)

### Added

- **`outbound.failed` event** — **public API:** new bus event auditing provider-refused sends; failed unapproved relays reach the digest. (#2575)
