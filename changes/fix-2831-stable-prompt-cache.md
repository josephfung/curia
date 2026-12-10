### Changed

- **LLM provider** — optional `options.toolChoice` and `Message.cacheSegment` fields added. (#2831)

### Fixed

- **Voice prompt cache** — clock, agenda and greeting text no longer re-write the cached system prompt on Anthropic. (#2831)
- **Agent prompt cache** — per-turn system rows are cached separately, keeping the stable prefix cached on Anthropic. (#2831)
