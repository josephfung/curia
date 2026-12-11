# 04 — Channels

## Overview

Each channel is a self-contained adapter that translates between platform-specific formats and the framework's normalized message types. Channels are the only way messages enter and exit the system.

---

## Channel Interface

Every channel implements the formal `Channel` contract in `src/channels/channel.ts`. This replaces the previous duck-typed `ChannelAdapter { id; start; stop; send }` pattern. Notably, there is **no `send()` method** — outbound delivery now flows through the `OutboundGateway`, not through the channel object itself.

```typescript
interface Channel {
  readonly name: string;          // 'email' | 'signal' | 'slack' | 'sms' | 'voice' | 'http' | 'cli' — matches catalog + registry row
  readonly isToggleable: boolean; // false for http and cli (always-on safeguard channels)
  start(): Promise<void>;         // connect/listen
  stop(): Promise<void>;          // graceful, idempotent teardown (process shutdown)
}
```

Each channel:
- Publishes `inbound.message` (normalized) when a platform message arrives
- Has its outbound text responses delivered via the `OutboundGateway` (channels are no longer responsible for `send()`); voice is the exception because `VoiceRuntime` streams TTS audio directly through the active `AudioTransport` (LiveKit or Signal)
- Handles its own connection lifecycle, authentication, and reconnection

### Channel Catalog & Registry

Channels are described by a static catalog (`src/channels/catalog.ts`) and tracked at runtime in a registry table, mirroring the skill/agent registry model (spec 03).

```typescript
interface ChannelDescriptor {
  name: string;
  description: string;
  isToggleable: boolean;
  credentialFields: ChannelCredentialField[];
  requiredSecretKeys: string[];
}

interface ChannelCredentialField {
  key: string;
  label: string;
  secret: boolean;
  envFallback?: string;   // bootstrap env var fallback
}
```

- **Registry table** (`channel_registry`, migration `052_create_channel_registry.sql`): `name` (PK), `enabled`, `is_toggleable`, `installed_at`/`installed_by`, `enabled_at`/`enabled_by`, `updated_at`.
- **Always-on safeguard:** the `http` and `cli` channels have `isToggleable: false` — they always start and cannot be disabled (operator-lockout protection). `email`, `signal`, `slack`, `sms`, and `voice` are toggleable.
- **Vault key convention:** channel credentials are stored under structured vault keys of the form `channel.<name>.<field>` — e.g. the email channel's Nylas API key lives at `channel.email.nylas_api_key`. A `ChannelCredentialField` may also declare an `envFallback` env var used at bootstrap.

---

## Message Types

```typescript
interface InboundMessage {
  id: string;                  // UUID
  conversation_id: string;     // deterministic, reversible channel-scoped key, e.g. "email:<threadId>",
                               // "signal:+1555...", "signal:group=<id>", "cli:local:default". NOT a UUID —
                               // outbound adapters parse it back to recover the reply target. See ADR-025.
  channel_id: string;          // e.g., "email"
  sender_id: string;           // platform-specific user ID
  content: string;             // normalized text content
  attachments?: Attachment[];  // files, images, etc.
  metadata: Record<string, unknown>;  // platform-specific extras
  timestamp: Date;
}

interface OutboundMessage {
  conversation_id: string;
  channel_id: string;
  content: string;
  attachments?: Attachment[];
  metadata: Record<string, unknown>;
}
```

---

## Launch Channels

Channels are not started merely by being configured — like skills and agents, they are tracked in the `channel_registry` with an install/enable lifecycle (restart-based). The `http` and `cli` channels are non-toggleable and always start; `email`, `signal`, `slack`, `sms`, and `voice` must be installed and enabled in the registry (via **Settings → Channels**). Seeding channel credentials alone does not enroll a toggleable channel. Inbound adapters and outbound egress both derive from the same registry gate.

### CLI
Interactive terminal for local dev and testing. Reads from stdin, writes to stdout. Simplest adapter — useful for testing agent logic without external services. **Non-toggleable** (`isToggleable: false`): always starts, cannot be disabled.

### Email (via Nylas API)
- **Inbound:** Polls Nylas Messages API at configurable interval (default: 30s). The poll fetches, filters, writes each inbound message ahead, and hands it to a bounded runner, then returns; it does not wait for the agent turn (#2254). One turn runs per thread, in message-date order (Nylas lists newest-first; the adapter sorts ascending before the loop). Further threads wait once `channels.email.max_concurrent_turns` (default 4) turns are already in flight. When `dispatch.turnInjection.enabled` is on ([ADR-053](../adr/053-turn-lanes-and-mid-turn-injection.md); on in the shipped config), the next message on that thread is released once the dispatcher has decided the inbound, so a same-contact follow-up can join the turn still running. With the flag off, the thread stays locked until the turn ends. The cap bounds concurrent turns, not the in-memory queue. `stop()` drops mail still queued (each id logged) and waits up to 5s for turns already running; it does not start another turn after it returns. Shutdown stops every email account together, so that wait is one shared 5s. On `start()`, this account's unacknowledged `inbound.message` rows from the last 24 hours are delivered again, oldest first, before the first poll. A row in that window is left out when a later `inbound.message` for the same account and Nylas message id already exists. A turn that died after it had already replied can be delivered again; that is the same at-least-once behaviour as the re-fetch this replay replaces. Older unacknowledged rows are not replayed. Rows that aged out within the last 7 days are counted in a startup warning; older ones are left to the general unacknowledged-row startup scan. Replayed rows get `metadata.receivedAt` back as a `Date`, as on the live event.
- **Poll high-water mark (resilience):** the adapter persists its `lastSeenTimestamp` high-water mark via `ConfigStore` (namespace `system:email-poll-state`, key `<accountId>.last_seen_at`) so restarts resume where they left off. The mark moves only through messages skipped on purpose — including a write-ahead that has failed three times for a reason other than a database outage — or whose `inbound.message` write-ahead succeeded. A database outage is retried and does not consume that budget. A retryable write-ahead failure rolls the mark back to include that message (same-second neighbours are re-fetched and skipped when this process already wrote them ahead) and stops the batch. Mail dropped because `stop()` raced the poll is left behind the persisted mark and replayed on the next start. This watermark is **code-managed, not LLM-managed**.
- **Poll observability:** a `channel.poll` audit event is emitted once per poll cycle when the fetch and write-ahead finish, not when the agent turn finishes, and not when the adapter has already stopped. `fetched` is the Nylas result length. `processed` counts messages whose write-ahead succeeded. `skipped.deferred` is mail left for a later poll; `skipped.already_staged` is mail this process already wrote ahead. `fetched = processed + sum(skipped)`. A later delivery failure stays in `processed` and is logged on its own. A watchdog emits a `channel.stalled` audit event (at most once per adapter lifecycle) when no successful poll completes within `5 × pollingIntervalMs`. Email health also fails when queued mail or every in-flight slot stays past 15 minutes, and when three polls in a row end because inbound write-ahead failed, even if Nylas polls are still fresh.
- **Outbound:** Sends via Nylas Send API
- **Conversation ID:** derived from Nylas thread ID (`email:<threadId>`)
- **Participant extraction:** From/To/CC addresses are extracted and auto-create contacts
- **Attachments (inbound):** parsed and passed through as `Attachment[]`
- **Attachments (outbound, v0.33):** all five outbound email skills (`email-send`, `email-reply`, `email-draft-save`, `ceo-inbox-draft-compose`, `ceo-inbox-draft-reply`) accept an `attachments` input. Files are read from `file://` URLs backed by `TempFileStore`, validated, and forwarded to Nylas (multipart `FormData` on the CEO-inbox path; `Buffer` content via the Nylas SDK on the Curia-outbound path), capped at 20 MB total / 10 attachments. The `drive-download-file` skill bridges Google Drive → `TempFileStore`, returning a `file://` URL so Drive files can be attached.
- **CEO inbox drafts (v0.35):** the CEO inbox can now find, read, and edit unsent drafts. `ceo-inbox-list` / `ceo-inbox-search` query Nylas's `/drafts` resource (the DRAFTS folder) when scoped with `folder: 'DRAFTS'`; `ceo-inbox-read` accepts a `draft_id` to return a draft's full body; and the new `ceo-inbox-draft-edit` skill updates a draft's recipients/subject/body. Since #2053 draft-edit changes recipients one at a time (`add_to`, `add_cc`, `add_to_addresses`, `add_cc_addresses`, `remove`) rather than replacing the lists, and `ceo-inbox-draft-compose` takes contact IDs (or `principal`) in `to`/`cc`. A raw address for someone who is not a contact goes in `to_addresses`/`cc_addresses` (or draft-edit's `add_*_addresses`) and must appear in the principal's mail or a person's message (ADR-047). Draft results key on `drafts` (not `messages`) so a genuine "none" is distinguishable from a silent zero, and the inbox poll watermark is not applied to drafts.
- **Email accounts (v0.37):** multiple agent-owned mailboxes are managed from the console under **Settings → Channels → Email → Email accounts**. Each account is a row in the `email_accounts` table (migration `064_create_email_accounts.sql`) with its Nylas grant stored in the vault at a per-account key (`channel.email.<name>.nylas_grant_id`). The shared app-level `NYLAS_API_KEY` remains an env-bootstrapped vault secret. The legacy `channel_accounts.email` YAML path and `CEO_PRIMARY_EMAIL` env var are retired. The Nylas application must serve only this Curia install: sign-in cleanup revokes grants Curia created but does not use. A Nylas sandbox application suits a single install: hosted auth runs through Nylas's built-in Google connector, and it allows 5 connected accounts in all (a sign-in past that ends `account_limit`). A production application, with a Google connector built from your own Google Cloud OAuth client, is for more accounts or your own Google app. Readiness reports the `environment` and per-step `checks` (`callbackRegistered`, `googleConnector`) for the console's Nylas panel. Accounts are added by **Connect with Google** (Nylas v3 hosted auth, #2361: the callback `${APP_ORIGIN}/api/mailbox-signin/callback` upserts the row and writes the vault grant; Curia restarts only when the account or grant changes, and a re-auth with the same grant writes nothing), with pasting a grant ID kept as a fallback.
- **Vault credential wiring (v0.37):** at startup `applyChannelVaultSecrets()` overlays channel vault credentials (`channel.<name>.<field>`) onto the runtime config before adapters are constructed, so credentials saved via the Channels console take effect on the next restart without any env-var or YAML change.
- **Sent-mail observation (v0.42, ADR-029):** a scheduled `ceo-inbox-sent-observe` skill polls the CEO's **Sent** folder through the existing `ceo-inbox` Nylas grant (no new credential). Scope is **all sent mail**. Each run is watermarked (`config-store` under the `ceo_inbox` namespace, same high-water pattern as the inbound email poll) and is idempotent on re-run. For each new sent message it (1) correlates to Curia-authored draft snapshots (below) by `thread_id` + recipients + send time and appends `(draft, sent)` pairs to a rolling OKF evidence doc, and (2) correlates to open `owner='ceo'` tasks for completion candidates, queued in `config-store` (`ceo_inbox`, `sent_observe.completion_candidates`) rather than an OKF doc ([spec 19](19-tasks-and-backlog.md)). It emits a `ceo.sent_observed` audit event and advances the watermark. Observe runs as a **separate daily cron** on `agents/ceo-inbox.yaml` with its own Operating Modes task text — never folded into the triage loop (the 15-minute inbox heartbeat).
- **Draft capture for voice learning (v0.42):** the three CEO-inbox draft skills (`ceo-inbox-draft-reply`, `ceo-inbox-draft-compose`, `ceo-inbox-draft-edit`) snapshot what Curia proposed into an OKF scratch doc at `/scratch/voice-learning/<draft_id>.md` (frontmatter: `draft_id`, `thread_id`, recipients, subject, `created_at`, `linked_task_ids[]`, `agent_version`; body = drafted markdown). Capture failure logs and **must not** block draft creation. Matched `(draft, sent)` diffs accumulate in `/scratch/voice-learning/pending-diffs.md` for the weekly `voice-learn` job ([spec 13](13-office-identity.md)). That job makes a single batched LLM extraction pass over the accumulated diffs to propose specific edits to the writing style document (`/shared/principal/writing-style.md`) for CEO approval ([spec 13](13-office-identity.md)). An edit that applies to one recipient is written onto that contact's `how_principal_writes` fact with no proposal. A pattern across recipients is still a guide edit the principal approves (#2753).
- **OKF evidence retention:** raw draft snapshots and pending-diff evidence are scratch-path docs. Folding a pair into the writing style document (or dismissing it) does not delete it: `voice-learn` tracks what it has read with a checkpoint, and the observer drops evidence blocks older than 90 days on each append, with a 90-day `ttl_days` idle backstop (`EVIDENCE_RETENTION_DAYS`) — default scratch TTL applies to unmatched snapshots. Shadow drafts for punted mail follow the same scratch path conventions and never surface or send ([spec 14](14-autonomy-engine.md)).
- **Principal mailboxes (#2475, [ADR-064](../adr/064-multiple-principal-mailboxes.md)):** the principal's own Gmail accounts are a registry (`principal_mailboxes`), managed as a list in the console (Settings → Behaviour → Email & Calendar), separate from Curia's own `email_accounts`. Each mailbox's Nylas grant is a vault secret at `principal.mailbox.<id>.nylas_grant_id`; the address is read from Nylas when the mailbox is added. The grant arrives by **Connect with Google** (hosted auth, #2361; emits `principal_mailbox.connected` only when it creates the first-ever registry row; a reconnect or a second mailbox ends in `mailbox_signin.finished` instead) or by pasting a grant ID. The console's top-level Connect with Google mints an operator link with no address (valid 15 minutes): Google supplies the address, which reconnects the live mailbox that has it or adds a mailbox and links the address to the principal's contact record. Per-mailbox Reconnect links, outage-email links and every link an agent sends are pinned to an address; the callback refuses an unpinned principal link that an agent minted. After the Nylas API key or region is first saved or changed, sign-in reads `restart_required` until Curia restarts once, since the mailbox clients use the boot values; after that, connecting a principal mailbox needs no restart. The one exception is Curia's own mailbox on a boot that had no key (#2888): its sign-in restarts Curia anyway, so it may use the first key at once (`GET /api/registry/nylas/signin?target=curia`). Curia's first mailbox also turns the email channel on before that restart, so the restarted Curia starts it. `PrincipalMailboxes` builds the email and calendar clients per call; an unknown or removed id is an error, never a fallback to the default. A single-mailbox install is migrated at boot from `ceo_nylas_grant_id`; when no address can be found yet, the flat grant is served as a fallback mailbox and the migration is retried on each health-canary tick. Once a registry row and its grant serve the mailbox, boot deletes `ceo_nylas_grant_id` and `ceo_self_email`.
- **Principal mailbox health (#2475):** the daily canary (`health.canary_schedule`) probes every live mailbox (grant lookup, one message, calendar list; 5 s deadline) as `principal_mailbox:<id>`, replacing the single `nylas_calendar` canary. The default mailbox's result still drives the `nylas_calendar` heartbeat. `MailboxOutageNotifier` emails the principal once per outage episode (`principal_mailbox_outage`), naming the mailbox by label only, and suggests removing it if the account is gone. When an operator is set, the same episode also raises `mailbox_outage` for the operator — no reconnect link, no address, and that only the mailbox owner can sign in — so an install with an operator gets two notices and a "Myself" install one ([ADR-068](../adr/068-operator-notices.md)). When sign-in is ready, a grant auth failure carries a single-use reconnect link (valid 7 days); otherwise the email gives the manual steps (reconnect in Nylas, paste the new grant ID); a passing probe ends the episode. The setup catalog's `principal_mailboxes` entry is done when a live mailbox passed its last canary.
- **Triage filing mode (#2699):** ceo-inbox triage normally archives the mail it has dealt with (Cleared, Handled, Drafted); Seen, Urgent and Stuck mail stays in the inbox, marked read. A per-mailbox setting, config-store `ceo_inbox/filing` = `{"<mailbox id>": "archive" | "leave_in_inbox"}` (`src/principal-mailboxes/filing-mode.ts`), lets a principal keep dealt-with mail in the inbox instead. A mailbox with no entry, and a malformed or unreadable value, means `archive`, so installs that never set it are unchanged. config-store refuses a write not keyed by live mailbox ids or holding another value. The setting is enforced in `ceo-inbox-archive`, not the prompt: on a turn of system lineage (the triage drain, and the calendar-consult resume it parks), a `leave_in_inbox` mailbox's message is marked read, its folders untouched, and the result carries `left_in_inbox: true`. Marking it read is what keeps it settled, because triage lists unread inbox mail and would otherwise pick it up again. An archive the principal or another agent asks for always archives. The principal changes the setting in conversation, and onboarding's inbox topic offers it. A prompt-only branch of the triage steps (model-dependent and growing a budgeted prompt) and a hook that skips the archive call before the model sees it (no such hook point) were rejected.
- Nylas abstracts away provider differences (Gmail, Outlook, IMAP) and handles OAuth

### Signal (via signal-cli)
- Uses signal-cli in JSON-RPC mode as a subprocess
- **Conversation ID:** derived from Signal group or 1:1 conversation ID
- Handles: text messages, attachments, reactions
- **Voice notes (#1600):** inbound audio attachments (Signal voice notes / `audio/*`) are downloaded via signal-cli `getAttachment` and transcribed through `SpeechMediaService` into ordinary `inbound.message` content tagged `[transcribed-from-audio]`. 1:1 transcription is gated on known senders; downloads are capped at 5 MB. When neither local speech-to-text nor Deepgram with its key is configured, audio-only messages are ignored (existing text path).
- **Voice calls (#1672):** anyone can place a native Signal voice call to Curia's number and hold a live spoken conversation through the same `VoiceRuntime` the console uses — see the Voice section below. signal-cli owns the RingRTC leg; Curia only speaks JSON-RPC and PCM.
- **Reactions:** inbound reaction envelopes publish `inbound.reaction` (`targetMessageId` = stringified Signal target timestamp; `isRemove` in metadata). Outbound `outbound.delivered.messageId` is the signal-cli send timestamp so principal 👍/👎 can resolve approvals (#1479).
- **Plain text (#2886, #2897, #2942):** Signal shows markdown literally, so the outbound gateway turns a Signal or SMS message into plain text before the redactor, content filter, band review and audit read it (`src/format/plain-chat-text.ts`): a CommonMark parser finds the markdown and only its markers are edited: emphasis and heading markers go, thematic breaks and setext underlines go, a markdown link `[text](url)` becomes `text (url)` (spaces in the url become `%20`), and list bullets, numbering and spacing stay byte for byte. Each em dash becomes a spaced hyphen, what people type in a text message (`9—5` becomes `9-5`; one at a line's start or end is dropped). Code (fenced, indented, inline) and bare URLs pass unchanged. The runtime stores the same plain text in working memory for these channels, so the history the model reads next matches what was sent.
- Secrets: `channel.signal.phone_number` — the canonical namespaced vault key (wired via `applyChannelVaultSecrets`, as above). The legacy flat `signal_phone_number` key was consolidated onto it and backfilled by migration; entering the phone number in the console alone now activates Signal (#1140).

### Slack (via Socket Mode)
- Toggleable channel: principal creates a **workspace-owned** Slack app (import Curia's app manifest), installs it, and vaults `channel.slack.bot_token` + `channel.slack.app_token`. See ADR-033.
- **Inbound:** Socket Mode — DMs (`message.im`), `@mentions` (`app_mention`), and **in-thread replies** in channels/groups Curia is already active in (`message.channels` / `message.groups`). Voice notes (audio files, including audio `file_share`) are downloaded from `files.slack.com` with the bot token and transcribed via `SpeechMediaService` into ordinary `inbound.message` content tagged `[transcribed-from-audio]` (#1600). Non-audio file shares are ignored. Reactions normalize to `inbound.reaction`; principal 👍/👎 on an approval message resolves the pending approval via `targetMessageId` (#1479). Ignores edits, bot messages, and channel traffic outside active threads. Own messages ignored by bot user id from `auth.test` (never by a hardcoded `@curia` string). Bot display name / @handle is set in Slack to match office identity. Inbound text has Slack entities decoded; outbound agent Markdown is converted to mrkdwn.
- **Outbound:** `OutboundGateway` + `slack-send` skill → `chat.postMessage` (mrkdwn). Channel mentions and active-thread replies stay in-thread; proactive 1:1 DMs use a Slack user id `U…` as the channel (Slack opens/uses the IM). Principal checks and Gate C use `U…` via `isPrincipalIdentity('slack', …)`, not conversation ids.
- **Conversation ID:** DM `slack:D<conversationId>` or `slack:D…:<thread_ts>` when threaded; channel thread `slack:C<channelId>:<thread_ts>` (reversible per ADR-025).
- **Trust:** `medium`, `unknown_sender: allow`, `threaded: true` (`config/channel-trust.yaml`). Sender `U…` resolves through the unified contact ledger — principal-linked Slack identities get principal-tier override. Optional `channels.slack.allowed_channel_ids` allowlist for @mentions / thread replies.
- **Identity:** Slack user id (`U…`) as `channel_identifier`, source `slack_participant` (same `contact_channel_identities` table as email/Signal).

### SMS (via Telnyx Messaging)
- Toggleable channel: operator buys a **new** Telnyx **voice+SMS** DID (never port a consumer/TextNow number), points the Messaging Profile webhook at `POST /api/webhooks/telnyx/sms`, and vaults `channel.sms.api_key` + `channel.sms.from_number` + `channel.sms.webhook_public_key`. Default docs path is US long code + **Low-Volume Mixed** 10DLC; a Canadian DID is a viable alternative (outside 10DLC). See ADR-036.
- **Inbound:** signed Telnyx webhook (Ed25519). Invalid signatures → 401. Conversation id `sms:<E.164>` (ADR-025). 1:1 text only in v1 (no MMS/groups). Unknown senders auto-create via `ensureChannelContact` with source `sms_participant` (**not** auto-verified — SMS From is spoofable). STOP and other natural-language opt-out text publish as ordinary inbound for the agent.
- **Outbound:** `OutboundGateway` + `sms-send` skill → Telnyx Messages API. Autonomy, content filter, and blocked-contact apply. Carrier STOP is enforced by Telnyx (error **40300** → clear `blockedReason`); Curia keeps no parallel opt-out ledger — preferences are contact KG facts. Principal Gate C uses a verified **`sms`** channel identity (CRM `phone` remains profile/reach-CEO data). Text is sent plain, as for Signal (#2886).
- **Not an authenticated channel:** an SMS whose number matches the principal carries the principal's identity but not their authority, so it never gets a live turn, and SMS is not an approval channel: approvals are never delivered by SMS (GHSA-p49r-jqh2-v668, [spec 14](14-autonomy-engine.md)).
- **Trust:** `medium`, `unknown_sender: allow`, `threaded: false` (`config/channel-trust.yaml`).
- **Voice:** orthogonal to #1414 Phase 1 LiveKit path; prefer the same Telnyx account/DID as Phase 2 PSTN SIP trunk.

### Voice (console WebRTC via LiveKit; Signal RingRTC calls)
- Toggleable channel: operator runs self-hosted LiveKit, vaults `channel.voice.livekit_url` (browser signaling) + `channel.voice.livekit_api_key` + `channel.voice.livekit_api_secret`. A fresh install selects local speech (`channel.voice.stt_provider` and `channel.voice.tts_provider` are `local`); Deepgram and Cartesia keys are optional. A fresh install with `--allow-small-host` on a host under 8 GB leaves local speech off and uses cloud speech: a Deepgram key, a Cartesia key and a Cartesia voice ID (a UUID in `channel.voice.tts_voice`; the older `cartesia_voice_id` is still read). The spoken voice is `channel.voice.tts_voice`, changed under Behaviour → Spoken voice. Enables Voice in **Settings → Channels**. Switching between local and cloud speech restarts Curia. `channels.voice.model` may override the default fast-tier spoken-turn model. Server-side LiveKit RoomService (room delete on hangup) uses plain YAML `channels.voice.livekit_management_url` (compose default `http://livekit:7880`), not the public signaling URL.
- **Model preflight (#1553):** the resolved spoken-turn model must declare both `streaming` and `tools` in the `ModelRegistry`. A provider exposing `stream()` is necessary but not sufficient — OpenRouter implements `stream()` for every routed model, including ones that neither stream nor tool-call — so voice boot gates on registry capabilities, not on the provider interface.
- **Transports:** `VoiceRuntime` is transport-agnostic behind the `AudioTransport` seam and now has two:
  - **Console (WebRTC/LiveKit):** the console creates a voice session through `POST /api/voice/sessions`, receives a LiveKit room token, and joins over WebRTC. `VoiceRuntime` joins the same room as the agent participant.
  - **Signal calls (#1672):** `SignalCallBridge` subscribes to signal-cli's `callEvent` stream over the existing JSON-RPC socket (`subscribeCallEvents` — without an active subscription signal-cli silently ignores incoming calls) and drives `acceptCall` / `rejectCall` / `hangupCall`. signal-cli answers by spawning one `signal-call-tunnel` process per call; the call's audio surfaces as per-call PulseAudio virtual devices, which `SignalAudioTransport` moves as 48 kHz mono s16le PCM through `parec` / `pacat` against a shared Pulse socket. `callId` is a signed 64-bit value that exceeds `Number.MAX_SAFE_INTEGER`, so it is `bigint` end-to-end. Everything downstream of the transport — STT, TTS, the turn loop, barge-in, the greeting — is reused unchanged.
- **Signal call policy (#1672, #1626):** admission follows `channels.signal.unknown_sender` in `config/channel-trust.yaml` (currently `allow` — known contacts and unresolved strangers are answered). A stranger gets `unknown` tier and `liveTurn: false`, so they still fall outside the elevated-skill and outbound-context gates even though the call is answered. Two conditions always reject: a `blocked`-tier contact, and a caller with no E.164 number (uuid-only, nothing stable to resolve or later create a contact from). Flipping Signal's YAML to `ignore` matches the dispatcher gate: it rejects unresolved numbers **and** resolved contacts still at `tier: 'unknown'` (except `kind: 'automated'`). Callers resolve against the **`signal`** channel key — the same key inbound Signal texts use — so principal standing carries over from the text channel. Exactly one call is active at a time; a second concurrent call is rejected as busy. A hard per-call duration cap (`SIGNAL_VOICE_MAX_CALL_SECONDS`, default 600s) hangs the call up. Config-gated off: `SIGNAL_VOICE_CALLS_ENABLED` requires the Signal channel, the fully configured voice channel, and `SIGNAL_PULSE_SOCKET_PATH`; missing prerequisites log a warning and leave the bridge unstarted.
- **Inbound:** final transcripts from the selected STT (local Parakeet, or Deepgram) publish ordinary `inbound.message` events with `channel_id: "voice"` and conversation id `voice:<sessionId>`. Session lifecycle publishes `voice.session.started` / `voice.session.ended` for audit and operations.
- **Opening greeting (#1596):** on an inbound call, a synthetic cue message triggers Curia to speak first — a short greeting appropriate to the time of day. The greeting has no tools, so it makes no status claim of its own; it may mention a question Curia asked within the last 3 hours that has no reply recorded and no newer message on the same subject, as something asked earlier that may have been answered since (#2921). The cue is hidden from console history and is not used for Curia-initiated outbound calls. The greeting's audio waits until the caller has subscribed to Curia's track, since LiveKit drops audio published before that and would clip the first word; a barge-in releases the wait.
- **Principal priorities (#2363):** on a principal call (a live turn), the runtime reads the priorities document (`/shared/principal/priorities.md`, [ADR-069](../adr/069-principal-priorities-record.md)) once at session start, within the voice history deadline, and adds it to the spoken-turn prompt as a `## Principal priorities` block for the whole call, kept out of the greeting. An empty document adds nothing; a slow or failed read logs a warning and the call goes on without it. Other callers never get it.
- **Cross-channel awareness (#1594):** spoken turns read the active outbound-context bridge, so a call placed right after a send knows what was just sent on another channel.
- **Async off-ramp (#1614):** a heavyweight ask made by voice is not attempted inside the spoken turn. The `async-offramp` tool dispatches it to the async coordinator and the principal is called back when it completes — the voice brain acknowledges and moves on rather than stalling the call. The tool returns once that `agent.task` is durably published (audit write-ahead done); it does not wait for the coordinator to finish (#2265).
- **Spoken replies:** `VoiceTurnRunner` uses `LLMProvider.stream()` and voice's own tool list (`VOICE_TOOL_NAMES` in `src/channels/voice/voice-tools.ts`: delegate, date-resolve, async-offramp, the task and memory tools — not the coordinator's 73-tool pin set, #1968), chunks assistant text into sentences (the first chunk may end at a clause boundary once it has `first_clause_min_words` words, #2831), and sends audio through the selected TTS (local Pocket, or Cartesia) back to the active transport. `VoiceRuntime` owns TTS egress; voice intentionally does **not** use `OutboundGateway`, `outbound-request.ts`, or `principal-rules.ts` for voice audio. If dispatch emits `outbound.message` for `voice`, delivery no-ops.
- **Tool audit (#1968):** voice runs its own loop, not `AgentRuntime`, so the tool bridge publishes the `tool.invoke` / `tool.result` pair a text turn does (`src/channels/voice/voice-tool-audit.ts`): agent `coordinator`, the session id as `taskEventId`, the turn's `inbound.message` as parent. A tool whose invoke cannot be recorded does not run. Barge-in and hang-up abort the in-flight stream; that is a cancellation, so it publishes no `llm.error` (only a timeout or real failure does). Barge-in also releases a turn that is waiting on a tool: the call may finish in the background, and a late result is logged and discarded so it does not reach the model or the transcript (#2265). A released tool can overlap the next turn; its side effects still land and are audited.
- **Shared prompt modules (ADR-038, #1595):** voice and the text coordinator compose the same guardrail modules from `src/agents/prompts/` (the date-resolve guardrail first) rather than maintaining two drifting prompts. Only modules that measurably pay for themselves are composed; the rest stay on hold.
- **Trust:** `high`, `unknown_sender: ignore`, `threaded: false` (`config/channel-trust.yaml`). Console calls are authenticated as the principal by the bootstrap secret; Signal calls carry the caller's own resolved tier as described above rather than inheriting the channel's `high`.
- **Health:** three probes cover distinct failure modes — `signal` (Signal messaging RPC socket), `voice` (LiveKit management `listRooms()`), and `signal_voice` (a **connect** to the shared PulseAudio socket, #1760). See [spec 08](08-operations.md#health--monitoring).
- **Background pause (#2341):** when the installed app is backgrounded, the phone mutes the caller mic and the room stays up. The console shows "Paused while Curia is in the background" while that mute lasts. A desktop OS mute, such as a Bluetooth headset, shows that same line. Returning to the app unmutes the mic and clears the line. The Mute button is separate: the console sets participant attribute `curia.mute=user` before muting, which turns a pause off, so the grace period never applies. An OS mute is the local track's `mute` event (immediate) and, after livekit-client's upstream debounce of about five seconds, `TrackMuted` on the server — and only if the page's timers are still running. A background shorter than that debounce does not pause Curia. While paused, Curia stops speaking, drops audio already queued in the transport, and holds a turn that has not been heard; unmute speaks that turn. A muted mic sends no audio, so the Deepgram stream gets a KeepAlive every four seconds to stay open through the grace period. A turn that already ran a tool is not held. A reply that was already partly spoken is kept as what was heard (the sentences whose audio started), and the rest is not replayed. The server ends the call after about two minutes of pause. If that happens, the console says "Call ended while Curia was in the background" when the room disconnect arrives while the pause is still showing. A participant disconnect still ends the call at once, once LiveKit notices the departure.
- **Scope:** PSTN/SIP remains a deferred transport that should reuse `VoiceRuntime`.

### HTTP

The always-on Fastify adapter. It serves the console, `GET /api/health`, bearer-gated operator routes such as `GET /api/agents/status`, and the session-authenticated console APIs. It is not itself a chat ingress.
- Console chat is `POST /api/chat/messages`, `GET /api/chat/stream`, `GET /api/chat/history`, and `GET /api/chat/conversation`, on the `web` channel. Auth is the session cookie or `x-web-bootstrap-secret`. The sender is the principal, except during Setup, when web chat goes to the setup guide for the operator; `POST /api/chat/messages` then takes an optional `setupStep` (spec 18, #2358).
- The conversation id is server-owned (`web_thread`, one row). A client-supplied id is ignored, so every browser and paired phone shows the same thread. The operator's own message is echoed on the chat SSE stream (`user.message`, `conversation_id`, `client_message_id`); the sender ignores its own echo via that id.
- The stream stays open while the document is visible and reconnects with backoff. It closes when the tab is hidden. Becoming visible again loads the history missed while it was closed. A reply does not close it. A data ping every 30 seconds is how the client notices a half-open socket.
- Proxies must not compress `/api/chat/stream`. The in-repo Caddyfile does not gzip that path. Production excludes `/api/messages/stream*` and `/api/chat/stream*` ([curia-deploy#342](https://github.com/josephfung/curia-deploy/pull/342)). `X-Accel-Buffering: no` is already set on the response. The move from `/api/kg/chat/*` to `/api/chat/*` was #872. [ADR-057](../adr/057-two-http-chat-surfaces.md) removed `/api/messages`.
- The console is an installable PWA: `manifest.webmanifest`, Curia home-screen icons, and a hand-written `/sw.js` (`Cache-Control: no-cache`). The console build stamps a build id into the worker, and the shell cache is `curia-shell-<build id>`. The worker is network-first for documents (a 502, 503, or 504 shows the offline page), cache-first for the precached offline files and for hashed `/assets/` except `text/html`, and never intercepts `/api` or `/auth`. A failed navigation shows "Can't reach your Curia" and says why, in words that fit any device: the device is offline (the page reloads itself when it comes back online), or it is online but can't reach this host. The offline page's CSS and script are separate files. A new build waits for "Curia was updated · Reload", which "Later" hides until the next launch, and the page checks for that update when it becomes visible. The console CSP allows `manifest-src 'self'` and `worker-src 'self'`.
- Phone pairing is `POST /api/pairing/codes` (authenticated; the response includes the code id), `GET /api/pairing/codes/:id`, and `POST /api/pairing/redeem` (the code is the credential). The QR is `https://<origin>/pair#c=<token>`. The token is the URL fragment. A short code is the typed fallback. Each credential works once. Once the session and its audit are recorded, the row's remaining life is capped at two minutes, whichever credential was redeemed. The cap is best effort: if that update fails, the sign-in still succeeds, an error is logged, and the unused credential keeps the original expiry. A failed sign-in releases that credential and leaves the row's current expiry unchanged; it does not restore ten minutes. A second redemption still signs a device in, and the audit event sets `secondCredential`. The desktop polls and shows each redemption with its own device name, and stops once the code is finished. The session lives in the cookie only. The phone origin the operator typed is remembered in `localStorage` (`curia:pairing:origin`). An origin that is HTTP, localhost, a bare IP, a single-label name, or one of `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.intranet`, `.corp`, `.localdomain`, `.localhost`, `.test`, `.example`, `.invalid` — including one trailing dot — is called out before the code is shown and again on the phone. Both warnings link to the curia-docs page "Use Curia on your phone" (`https://docs.meetcuria.com/channels/phone-app`), which is published from the curia-docs repository, not from this one. An installed app with no session opens `/pair`. `/login?key=1` still shows the access-key form, including inside an installed desktop app. The pairing page links there.
- The phone app **invitation link** (#2412, ADR-055 amendment of 2026-11-02) is for the principal, not the person at the desktop. `POST /api/pairing/invitation` mints it and needs a signed-in console session: the access-key header alone gets a 401. `GET` returns the current link's state (`waiting`, `redeemed` with the device name, or `expired`), and `DELETE` stops it. The link has the QR's shape, `https://<origin>/pair#c=<token>`, stored as a hash, and `POST /api/pairing/redeem` tries a token that matches no pairing code as an invitation, under the same rate limit and with the same rejection. It lasts 48 hours and works once. There is no short code and no two-minute cap. Minting a new link supersedes the old one, and a partial unique index keeps one current link. Minting is audited as `operator.session` `invite` (the link is stopped if that audit fails), stopping as `cancel_invite`, and redemption as `pair` with `invitation` set. Redemption records a `paired` push notice that every signed-in device shows except the new phone. The console shows the link only when it is minted. Curia doesn't send it; the operator does.
- Web push uses a VAPID key pair stored once in the vault (`web_push_vapid`). The subject is `APP_ORIGIN` and must be `https`. A subscription belongs to the console session that created it and is deleted with that session; once that session has expired it is neither counted as reachable nor sent to. Delivery writes the shared thread when a browser is watching that thread or a push is accepted (an accepted push that cannot be saved there fails without a fallback, since the phone was already notified), tells open browsers in the same shape as a live reply, and pushes only when none of them is watching. A client with no thread, or one that has not checked in for a minute, is not watching. Server writes do not count as a check-in. 404/410 deletes that subscription and records a notice even when another device was delivered. 403 and other 4xx keep it and do not count toward deletion. A 429 or 5xx is retried twice, about one second then two, before falling back; the whole push phase, attempts included, stays under about twelve seconds. No subscription is a failure, not a fallback. Five consecutive transport failures delete the subscription. `web-send` is principal-only. A dead phone continues on the next configured channel, in the default order, with the same send gates. Standing preferences are not parsed. A chat reply pushes without that fallback and without a second copy. The notification is plain text, cut on a word boundary within 100 characters, or "New message from Curia" when previews are hidden.
- `POST /api/messages` and `GET /api/messages/stream` were removed ([ADR-057](../adr/057-two-http-chat-surfaces.md)). Tests were the only in-repo callers.
- **Non-toggleable** (`isToggleable: false`): always starts, cannot be disabled — disabling HTTP would lock operators out of the registry API itself.

---

## Adding a New Channel

Adding a channel means creating a directory in `src/channels/<name>/` with:
1. A class implementing the `Channel` interface from `src/channels/channel.ts` (`name`, `isToggleable`, `start()`, `stop()`)
2. A `ChannelDescriptor` entry in `src/channels/catalog.ts` (credential fields + required secret keys)
3. Registration in the channel config (`config/default.yaml`)

The channel registers with the bus as `layer: "channel"` and is automatically restricted to channel-safe event types. A new toggleable channel starts **disabled** in the `channel_registry` and must be installed/enabled (restart-based) before it starts; `http`/`cli` are non-toggleable and always run.

---

## Channel Security

- Adapters run with `layer: "channel"` bus permissions — they **cannot** publish agent/execution events
- A compromised adapter can spam `inbound.message` but cannot invoke skills, access memory, or execute tasks directly
- Each adapter handles its own platform authentication (bot tokens, Nylas API keys) via `ctx.secret()` or environment variables
- Rate limiting is enforced at the dispatch layer, not per-adapter (centralized policy)

### Trust Levels

Each channel is assigned a trust level that the dispatch layer tags on every inbound message:

| Channel | Trust Level | Rationale |
|---|---|---|
| **CLI** | `high` | Requires SSH/physical access to the host |
| **Signal** | `high` | Strong identity via phone number + Signal protocol |
| **HTTP** | `medium` | Policy remains for a `channelId` of `http`. The bearer message route that published on it was removed (ADR-057). |
| **Slack** | `medium` | Workspace OAuth / bot token — weaker than Signal (ADR-033) |
| **SMS** | `medium` | Telnyx office DID — spoofable From, not E2E (ADR-036) |
| **Voice** | `high` | Console-authenticated principal session; LiveKit media stays off the bus (ADR-037) |
| **Email** | `low` | From headers are trivially spoofable; relies on SPF/DKIM/DMARC |

Trust levels gate which actions the Coordinator can take based on the originating channel. See [06-audit-and-security.md](06-audit-and-security.md#trust-gated-actions) for policy configuration.

### Sender Allowlists

Superseded by the contact resolver (see [09-contacts-and-identity.md](09-contacts-and-identity.md#unknown-sender-policy)). Unknown senders are no longer gated by a per-channel allowlist; they are handled by the `unknown_sender` policy in `config/channel-trust.yaml`, which is either `allow` (auto-create a `tier='unknown'` contact and route to the coordinator in low-trust mode) or `ignore` (silently drop). The former hold-for-pairing-approval path was removed with the held-messages machinery in #947.

### Email Validation

The email adapter performs additional validation before publishing `inbound.message`:
- SPF, DKIM, and DMARC header validation, recorded as `metadata.senderVerified`
- Whether the SPF pass is aligned with the From domain (organizational domains compared with the public suffix list), recorded as `metadata.senderSpfAligned`. DMARC passes on DKIM alone, so without this a DKIM-signed message replayed from another server would count as authenticated
- Reply-To vs From header consistency check
- Messages failing validation are published with `senderVerified: false` (not blocked — the Coordinator decides how to handle unverified messages)

Email authenticates its sender only when both flags are true (`inboundSenderAuthenticated`, `src/dispatch/outbound-entry-access.ts`). Mail that matches the principal's address without that gets the principal's identity but not their authority: no live turn, any approval it raises goes only to a verified channel, and its reply goes to the sender alone, never reply-all (GHSA-p49r-jqh2-v668, [spec 14](14-autonomy-engine.md)).

### Authenticated channels

Separately from the trust level, a channel either authenticates the sender of each message or does not. Signal and Slack (by protocol), the web console (a signed-in principal session or the bootstrap secret) and the local CLI (shell access to the host) always do. Email does per message, as above. SMS never does: caller IDs are spoofable (ADR-036). Voice decides per session. Only an authenticated message can carry the principal's authority ([spec 14](14-autonomy-engine.md)).

---

## Reconnection & Resilience

Each adapter implements reconnection with exponential backoff:
- On disconnect: retry at 1s, 2s, 4s, 8s, ... up to 5 minutes
- After max retries: publish `channel.disconnected` and stop
- On restart: all configured adapters attempt to connect
- Health endpoint reports adapter status (connected/disconnected/disabled)

**Streaming note:** Voice Phase 1 does not add `streaming: true` to `OutboundMessage`; real-time TTS is owned by `VoiceRuntime` and LiveKit media stays off the bus. Future Signal/PSTN transports should plug into the same runtime instead of routing PCM through `OutboundGateway`.

---

## Known Deficiencies

- **Reply-To vs From header consistency check** — not yet implemented.
- **Reconnection with exponential backoff** — partial; Signal has full backoff, email uses polling (no reconnect path needed), HTTP/CLI not applicable.
- **`channel.disconnected` event emission** — Signal and Slack publish on socket close; SMS/email publish on adapter stop (#1380). Voice / http / cli omit it (not queueable).
- **Health endpoint adapter status** — every adapter now has a probe (`signal`, `email`, `slack`, `sms`, `voice`, `signal_voice`), but their depth varies: `signal`/`voice`/`signal_voice` make a real round-trip, while `slack` reads cached socket state and `sms` only asserts the webhook handler is installed. Inbound SMS reachability in particular is unproven by the liveness path and belongs in a canary (#1762).

Outbound messages for channels that opt into `Channel.supportsOutboundQueue` (Signal, Slack, SMS, email) are queued in Postgres while the transport is unavailable (max 100/channel, 24h TTL) and flushed on `channel.reconnect` (#1380). Voice does not opt in — delayed delivery is not meaningful for duplex audio.