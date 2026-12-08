### Security

- **cross-spawn** — override pinned to ^7.1.2, clearing a CRITICAL Windows command-injection advisory (CVE-2026-137199).
- **minimatch** — override floor raised to 11.0.10, clearing a LOW matcher-cache poisoning advisory (CVE-2026-141514).
- **Prompt-exfiltration markers test** — reads SKILL.md directly instead of stat-then-read, clearing a CodeQL file-system-race alert.
- **Install model-choices test** — sources setup-common.sh by relative path, clearing a CodeQL shell-command alert.
