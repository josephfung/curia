### Fixed

- **Local text-to-speech** — Pocket runs on one thread, keeping speech ahead of playback under the CPU cap. (#2831)

### Added

- **Voice starvation warning** — calls log a warning when speech output keeps falling behind playback. (#2831)
