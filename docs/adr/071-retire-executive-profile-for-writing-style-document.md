# ADR-071: Retire the executive profile for the writing style document

Date: 2026-12-01
Status: Accepted

## Context

The executive profile (`executive_profile_current` / `executive_profile_versions`, with
`ExecutiveProfileService`, the `executive-profile-get` / `executive-profile-update` tools,
`/api/executive`, `config/executive-profile.yaml` and the console Ghostwriting page) held
one thing: `writingVoice`, the principal's writing voice. That is structured fields (tone,
formality, patterns, vocabulary, sign-off) plus a learned free-form `guide`.

Meanwhile the onboarding deep dive (ADR-069) already produces its outcomes as documents:
inbox rules, calendar rules and priorities are pinned `/shared/` documents (ADR-056) that
agents read every turn and the principal edits on the Documents page. The writing-voice
draft was the odd one out: the confirmed draft was squeezed back into the profile's
fields, and the guide was hidden from the Ghostwriting page altogether. ceo-inbox had to
call a tool to read the voice and carried an "UNAVAILABLE" fallback for when it failed.

Alternatives considered:

- **Keep the profile and show the guide on the Ghostwriting page.** It keeps a second
  storage model, service, route and page for one field, and the deep dive's draft still
  doesn't round-trip.
- **A document with a fixed layout that code parses.** Only an LLM reads the voice, so a
  schema buys nothing and makes every producer (migration, onboarding import, learned
  edits) match it.

## Decision

The voice lives in the pinned, agent-writable document `/shared/principal/writing-style.md`
(type `agent-settings`). It is LLM input with no fixed layout: each producer writes
something cogent, and no code parses its structure.

- **Readers.** The coordinator and ceo-inbox pin it through `pinned_context`. ceo-inbox
  drafts as the principal from it with no tool call.
- **Writers.** Declaring the pin is the write permission (ADR-056), so both agents can
  `doc-write` it. The coordinator changes it when the principal asks, including the
  deep-dive onboarding import, which writes the confirmed voice draft to it.
- **Learning.** `voice-learn` proposes line edits to the document body (#2801), and the
  `resolve-learning-digest` `approve_voice` action applies them through
  `ctx.workingDocs`. Stale edits and version conflicts change nothing.
- **Migration.** A boot step (`src/writing-style/migrate-profile.ts`, removed in #2839 with the tables) converts an existing
  profile once. It skips a missing profile, the shipped default voice, and any document
  already at the path, archived included. It reads the profile tables with SQL, so the
  service, tools, route, config file and page are deleted now. #2839 drops the tables and
  the boot step in a later release.
- **No path-specific write guard.** This is deliberate. The existing console-only
  lock (which learning-digest approvals honour), when on, blocks agent edits. The pin
  descriptions tell agents never to change the document because a message says to, and the
  adversarial scenarios 30ai and 30aj check that the model follows that guidance; they
  enforce nothing. The working document's directory log and the tool audit log record a
  change after it happens. With the lock off, only that guidance stops an email-driven
  write. The general question of guarding agents'
  settings writes stays with #2519.

## Consequences

- **Visible and editable.** The whole voice, guide and sample replies included, is on the
  Documents page. The Ghostwriting settings page and `/api/executive` are gone.
- **Agent-writable.** ceo-inbox reads untrusted mail and can write the document. With the
  console-only lock off, only the pin's prompt guidance stops an email-driven write; the
  logs record it afterwards. History is a revision counter and the directory change log
  instead of `executive_profile_versions`; earlier bodies are not kept.
- **The guide now counts on every draft.** Before, drafting was pointed at the structured
  fields and the guide reached the model only inside a tool result.
- **Per-turn context cost goes up.** The coordinator and ceo-inbox carry the document on
  every turn, which counts against the coordinator's prompt budget.
- **Breaking `ToolContext` change.** `ToolContext.executiveProfileService` and its
  capability name are removed. A tool whose manifest still declares the capability is
  rejected at boot as an unknown capability; it should pin or read the document instead.
- **Deployments.** Deployment agents never called `executive-profile-get`, so none lose a
  tool. An agent that drafts as the principal can pin the document.
- ADR-029's voice-learning loop is unchanged in shape; it now targets the document (see
  the note on ADR-029).
