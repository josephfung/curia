### Changed

- **`voice-learn`** — proposes specific guide edits (before → after, with evidence); runs with no edits notify nobody. (#2801)
- **`resolve-learning-digest`** — `approve_voice` applies only the proposal's edits and reports stale ones instead. (#2801)
- **`list-learning-digest`** — **public API:** returns `voice_edits` (edit list) instead of `voice_guide`. (#2801)
