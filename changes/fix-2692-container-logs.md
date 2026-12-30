### Changed

- **Container logs** — rotate by default, keeping at most 10 MB × 5 files per service. (#2692)

### Security

- **pgAudit** — no longer logs parameter values, which copied plaintext content into host logs. (#2692)
