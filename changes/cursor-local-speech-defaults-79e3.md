### Changed

- **Local speech by default** — a new install speaks on the host, and cloud speech is optional. (#2470)

### Fixed

- **Cloud speech** — a Cartesia install can still set its voice, and can switch back to local. (#2470)
- **Setup on a small host** — `pnpm run setup` accepts --allow-small-host, and a full reset keeps cloud. (#2470)
