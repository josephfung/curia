### Added

- **Operator conversations** — the operator can message Curia for status and diagnostics without principal approval.

### Changed

- **Operator setting** — now references the operator's contact; existing installs are linked at boot.
- **Diagnostics agent** — answers the operator as well as the principal; enabled when an operator is linked.
- **Outbound checks** — replies to the operator alone are treated like replies to the principal alone.
- **`outbound.judge` audit outcome** — new `skipped_operator_sole` value for operator-only replies.
