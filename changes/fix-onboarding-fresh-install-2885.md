### Fixed

- **Onboarding** — starting onboarding enables the calendar agent, so calendar requests work after the mailbox connects. (#2885)
- **`delegate`** — a switched-off specialist is named as such, so the coordinator reports the real reason. (#2885)
- **`doc-publish-google`** — publishes console-only documents, recording only the Doc link, so deep-dive drafts become Google Docs. (#2885)
- **Setup** — the Google Workspace check calls Drive and names a disabled Drive API. (#2885)
- **Operator notices** — no longer blocked by the audience-leak judge for describing Curia's own status. (#2885)
- **Onboarding** — connecting the mailbox from the conversation gives one acknowledgement, not two. (#2885)
- **Deep-dive backfill** — two-way correspondents start `known` with message counts, and the knowledge graph gains their links. (#2885)

### Security

- **Deep-dive scan** — only Sent-folder mail counts as the principal's, so a spoofed From earns no `known` tier. (#2885)
