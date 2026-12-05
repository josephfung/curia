### Changed

- **Default email signature** — now ends the assistant's name with 🤖, so recipients see it's an assistant. (#2863)
- **Onboarding greeting** — introduces the assistant by the first name chosen in Setup. (#2863)

### Fixed

- **Setup: Email step** — registers the Nylas sign-in callback itself, so Connect with Google works there. (#2863)
- **Mailbox sign-in done page** — a console sign-in links back to its page instead of "close this window". (#2863)
- **Setup: Apply & restart** — shows "restarting" through proxy errors and slow boots, then resumes by itself. (#2863)
- **Setup step list** — an open step shows why it isn't done yet. (#2863)
- **Setup: Start onboarding** — says the hello is on its way, by the assistant's first name. (#2863)
