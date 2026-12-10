### Changed

- **Escalation judge** — `escalation.judge.enabled: false` is now refused at boot under every config. (spec 14, #2194)

### Removed

- **Tier-based autonomy gating** — Gate C's tier veto, outbound filter Stage 2.5 and `contact-data-leak` are deleted; band gating only. (#2194)
- **`autonomy.gating` and `escalation.judge.timeout_ms`** — retired; configs that still set them boot with the values ignored. (#2194)
