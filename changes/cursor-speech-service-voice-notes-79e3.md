### Added

- **Local speech service** — an optional profile transcribes voice notes on the host. (#2470)

### Fixed

- **Speech tests** — CI installs ffmpeg so playlist rejection is actually checked. (#2470)
- **Speech entrypoint** — only the server and the downloader may be executed. (#2470)
- **Speech download** — a second start no longer rewrites models under a running server. (#2470)
- **Speech service** — a model that fails to load is logged and recorded on the voice note. (#2470)
- **Voice notes** — a ten-minute recording is given long enough to finish. (#2470)
