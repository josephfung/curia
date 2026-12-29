### Changed

- **Production entry point** — the image runs `src/index.ts` through tsx; `dist/` is no longer shipped. (#3042)

### Fixed

- **Skill error messages** — handlers in production recognize service errors again, such as an unknown mailbox name. (#3042)
