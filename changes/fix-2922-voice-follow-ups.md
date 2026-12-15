### Changed
- **Voice follow-up** — every principal call now gets minutes and a post-call follow-up, not only agenda calls. (#2922)
- **`minutes.ready`** — payload adds `callActions`, what the call's tools did, so follow-ups skip finished work. (#2922)

### Fixed
- **Voice follow-up** — follow-up no longer redoes actions the call already took, like a second reminder. (#2922)
