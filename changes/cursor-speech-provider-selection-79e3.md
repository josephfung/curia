### Changed

- **Speech providers** — STT and TTS can be chosen separately, and cloud keys are required only then. (#2470)

### Fixed

- **Voice greeting** — waits until the caller subscribes, so the first word is not clipped. (#2470)
- **Speech provider names** — Local and CARTESIA count as the providers they name. (#2470)
- **Vault speech keys** — a local side does not mark its cloud key required. (#2470)
- **Bedrock setup** — the Voice task no longer blocks setup when calls cannot run. (#2470)
- **Onboarding** — the spoken-voice topic stays off until the voice picker exists. (#2470)
