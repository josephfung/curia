### Changed

- **Working-memory summarization** — triggers on estimated tokens, keeping about 20k tokens of recent history verbatim. (#2877)
- **`doc-write`** — **public API:** successful results return document metadata without the body. (#2877)

### Added

- **`doc-read` line ranges** — `offset`/`limit` read part of a long document, with `total_lines` and `next_offset`. (#2877)
