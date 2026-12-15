### Changed
- **Signal call limits** — the principal's cap is two hours, others' 30 minutes; both warn before hanging up. (#2922)
- **Voice reconnect** — a principal call rung back within five minutes keeps its agenda and shares one recap. (#2922)

### Added
- **`SIGNAL_VOICE_PRINCIPAL_MAX_CALL_SECONDS`** — the principal's per-call cap in seconds; `0` sets none. (#2922)
