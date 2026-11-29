### Added

- **Local text-to-speech** — calls speak with Pocket, and the voice picker previews it. (#2470)

### Fixed

- **Spoken voice** — each provider keeps its own voice, so a switch does not break calls. (#2470)
- **Voice picker** — a failed voice list is an error, and it does not claim Alba. (#2470)
- **Pocket speech** — stopping a sentence aborts the request, and the service normalises once. (#2470)
