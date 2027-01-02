# Configuration Reference

Curia is configured through two complementary mechanisms:

- **`.env`** — bootstrap values and environment-specific config (database URL, encryption key, port). Never committed to version control. **Application secrets do not live here** — they resolve from the encrypted vault. See [Secrets](#secrets) below.
- **`config/default.yaml`** — tuning knobs and feature flags that are safe to commit. Defaults are set here; `.env` overrides nothing in this file — the two are independent.

Changes to `default.yaml` take effect on restart. Changes to `.env` also require a restart.

---

## `config/default.yaml` — full reference

### `model_routing`

Maps each capability tier to a model (ADR-014). The provider follows from the model registry.

```yaml
model_routing:
  tiers:
    fast:
      model: claude-haiku-5-5
    standard:
      model: claude-sonnet-4-6
      # reasoning:            # Optional (ADR-048). Unset = the model's own default.
      #   effort: low         # none | low | medium | high | max
    powerful:
      model: claude-opus-4-6
  default_tier: standard
```

`reasoning.effort` applies to agent turns on that tier; the judges, infra skills, scoring, summarization and voice set their own. Boot fails if the tier's model does not list the effort in the model registry. Each model lists these efforts:

- DeepSeek V4.1 Flash takes `low`, `high` and `max`.
- Haiku 5.5, Sonnet 5.5, Sonnet 4.6 and Opus 4.6 take `none` through `max`.
- Opus 5.5 takes `low` through `max`, because it cannot turn thinking off.
- Haiku 4.5 takes no effort setting.

Unset means the provider's default, so Haiku 5.5 thinks adaptively at `medium`. On the Anthropic models, an effort turns on adaptive thinking with summarized display. `none` turns thinking off, on the models that accept it. On Sonnet 5.5, `none` turns off thinking before the first response. Anthropic documents short thinking between tool calls, though none appeared in 16 live requests on 2026-10-21. Curia gives a Sonnet 5.5 call with tools at `none` the 16,384-token output cap as a precaution.

#### Installing with OpenRouter or AWS Bedrock

The installers ask which model provider to use (#2749). For OpenRouter or Bedrock they write the tier and judge models into `config/local.yaml`, from the list in `INSTALL_MODEL_CHOICES` (`scripts/setup-common.sh`); `tests/unit/setup/install-model-choices.test.ts` checks every model on it against the registry and the thinking-off rule below. What differs from an Anthropic install:

- **Reasoning effort.** The installer sets none, so each model runs at its default. Setting `reasoning.effort` on a tier fails boot for the Claude models through OpenRouter, GPT-4o and the Bedrock models, which have no effort entry; Bedrock never turns thinking on.
- **Prompt caching.** Curia marks cache checkpoints only on Anthropic's own API. Claude through OpenRouter is therefore uncached and costs more per turn than the same model through Anthropic. GPT-4o, Gemini and DeepSeek cache on their own, and Bedrock reports the cache tokens a model reports.
- **Pricing.** Cost estimates use the registry's rates. OpenRouter's are its published list prices, and the endpoint it routes to can charge differently. Bedrock's mirror Anthropic's and are billed through AWS Marketplace.
- **Voice.** It runs on the fast tier unless `channels.voice.model` is set, and needs streaming, which Bedrock lacks, so a Bedrock install leaves voice off.
- **Fast tier on Gemini.** `google/gemini-3.1-flash-lite` rejects the `checkpoint` tool's union-type schema, which stalls the contacts agent's jobs; GPT-4o is the recommended OpenRouter fast tier for that reason.

Boot refuses a model that cannot turn thinking off as the fast-tier model, either judge's model or, when the voice channel starts, `channels.voice.model`, and the error names the key. Opus 5.5, DeepSeek V4.1 Flash and the reasoning models with no measurement (DeepSeek V4 Pro, GLM 5.3 Flash, Qwen 3.8 Flash) are refused there (see `src/agents/llm/small-cap-models.ts`).

### `channels`

Controls which channel adapters activate at startup.

```yaml
channels:
  cli:
    enabled: true             # Set to false to disable the terminal CLI entirely
  max_message_bytes: 102400   # 100KB — inbound messages larger than this are rejected before routing
  slack:
    allowed_channel_ids: []   # Optional allowlist of Slack channel ids (C…) for @mentions.
                              # Empty = all channels the bot is in. DMs are never filtered by this list.
  voice:
    model: ""                 # Optional concrete model for voice turns. Empty = the fast tier.
    livekit_management_url: "http://livekit:7880"  # server→LiveKit RoomService (DeleteRoom / admin).
                              # Distinct from the browser signaling URL (wss://…) set in Settings → Channels → Voice.
```

The credential-bearing channels — **email, Signal, Slack, SMS, and Voice** — are **not** activated here. They are governed by the channel registry (install/enable lifecycle): enable them via **Settings → Channels** in the console once their credentials are in the vault. The keys above are only *tuning* knobs for channels that are already enabled. Per-channel **trust, unknown-sender policy, and threading** live in `config/channel-trust.yaml` (see [Channel trust and policy](#channel-trust-and-policy)). See [setup.md](setup.md) for enablement details.

---

### `browser`

Controls browser sessions used by the `web-browser` skill. As of v0.35.0 these `browser.*` settings actually take effect at startup — they were previously read through a dead cast and silently ignored.

```yaml
browser:
  sessionTtlMs: 600000    # How long a session stays alive after its last action (ms). Default: 10 minutes.
  sweepIntervalMs: 120000 # How often the session cleanup sweep runs (ms). Default: 2 minutes.
  profileDir: ""          # In-process only. Persistent profile directory. Empty → ${HOME}/.curia/browser-profile.
  channel: ""             # In-process only. "chrome" for real Chrome (must be installed), empty for Patchright's Chromium.
  proxy: ""               # In-process only. Egress proxy; with the browser container, set BROWSER_PROXY instead.
  locale: "en-US"         # In-process only. Browser locale (BCP 47), part of fingerprint hardening.
  languages: []           # In-process only. Ordered navigator.languages / Accept-Language, e.g. [en-CA, en-US, en].
  settleCapMs: 35000      # Longest web-browser waits for a page to finish redirecting before reading it (ms). Max 90000.
  maxSessions: 3          # Most browser sessions open at once.
```

#### Web browser

Chrome runs in one of two places:

- **The browser container** (the shipped `docker-compose.yml`). The `browser` service runs the `ghcr.io/josephfung/curia-browser` image: Patchright's Chromium, Xvfb and a window manager. Curia attaches to it over the DevTools protocol at `BROWSER_CDP_URL` (`http://browser:9222`). This is the default for a Docker install, and needs no setup.
- **In-process**, when `BROWSER_CDP_URL` is unset: Curia launches Chrome itself. Running from source uses this (install Chromium with `pnpm exec patchright install chromium`), as do images built on the core image, which has no browser of its own. It needs Xvfb on Linux and the seccomp profile below in a container.

The container keeps page code away from Curia: it gets none of Curia's environment (no `env_file`), and it joins only the `browser` network, which Curia shares and Postgres does not, so it has no route to the database. It runs as a non-root user with no capabilities, `no-new-privileges`, a read-only root filesystem and Chrome's sandbox on under [`docker/seccomp-chrome.json`](../../docker/seccomp-chrome.json). The relaxed seccomp profile applies to this container only; the `curia` container stays on Docker's default. DevTools has no authentication, so its port is never published, and the container answers it only from its own network, refusing the network's gateway: that is how processes on the Docker host itself, and routed LAN clients, would arrive. On the shipped compose file, that leaves Curia. Root on the host can still reach it.

The image is published from the same commit and under the same tag as the core image (`CURIA_IMAGE_TAG`), so its Chromium is the build Curia's Patchright expects. Keep the two tags equal. Sign-ins live in the `browser_profile` volume and survive restarts and recreates.

Curia boots whether or not the container is up. Until it answers, health reports `browser: fail`, the setup wizard lists the browser as pending, and `web-browser` calls return an error naming the container. Curia reconnects on its own, backing off from 1s to 30s, after the container starts, restarts or Chrome crashes (the container exits with Chrome, and `restart: unless-stopped` brings it back). Check it with `docker compose ps browser` and `docker compose logs browser`.

With the container, `profileDir`, `channel`, `locale` and `languages` above do not apply: the container sets them. Configure it in `.env` (Compose passes these through; the container reads nothing else from `.env`):

| Variable | Default | |
|---|---|---|
| `TIMEZONE` | `America/Toronto` | Also the browser's timezone. |
| `BROWSER_LOCALE` | `en-US` | BCP 47 locale. |
| `BROWSER_LANGUAGES` | | Comma-separated `navigator.languages` after the locale, e.g. `en-US,en`. |
| `BROWSER_PROXY` | | Upstream proxy: `http://host:port`, `https://host:port` or `socks5://host:port`. No credentials, so use a proxy that admits this host without them. A value with credentials or in another shape stops the container. |

**Where the browser can send requests.** Every request Chrome makes, navigation and page JavaScript (`fetch`, form posts, subresources, WebSockets) alike, goes through an egress proxy inside the container ([`src/browser/egress-proxy.ts`](../../src/browser/egress-proxy.ts), on loopback). It resolves each host once, refuses it when any address is private, loopback, link-local, carrier-grade NAT, unique-local or multicast, and connects to the address it checked, so a public name pointed at an internal address is refused and DNS rebinding between check and connect does not apply. That covers Curia (`curia:3000`), Postgres, the Docker host, cloud metadata and the container's own DevTools port. When `BROWSER_PROXY` is set, the egress proxy sends traffic through it, handing it the checked address rather than the name, so names are resolved by the container, not the upstream. Refusals appear in `docker compose logs browser` as `egress-proxy: refused …`. Curia's HTTP server also refuses any request from the browser container's address, in case code gets past Chrome.

`browser.proxy` cannot be applied to the container (Curia does not launch its Chrome), so Curia refuses to start the browser service when both are set, rather than letting the browser egress directly.

**What works.** Ordinary sites, sign-ins and forms work. Bot-protected sites may still block Patchright's Chromium, especially from a datacenter IP: tested from a residential IP, Cloudflare's challenge page, BrowserScan's bot check, Indeed and Zillow passed, but the same sites can refuse a cloud server's IP. A residential egress (`BROWSER_PROXY`) helps more than anything in the browser. With `BROWSER_LOCALE=en-CA`, `Intl` reports `en-GB`: this Chromium ships no `en-CA` UI locale.

**Bring your own browser image.** Real Google Chrome is not in the default image because its Linux build has no arm64. A deployment can build its own image `FROM ghcr.io/josephfung/curia-browser`: the entrypoint launches whatever `/ms-playwright/chrome` points at, so installing Chrome and relinking that path is enough.

#### Chrome's sandbox

Chrome always runs its own sandbox: renderer processes, which run page code, get their own user and PID namespaces, a network namespace and a seccomp-BPF filter. A page that exploits a renderer bug then still needs a second bug to reach the rest of the container. Two things the sandbox does not cover:

- **The network.** A compromised renderer can still ask Chrome's network service to load a page from an internal address, so the sandbox is not an egress firewall. The browser container's egress proxy (above) is. In-process, the web-browser skill refuses to navigate to, read or act in a frame whose host resolves to a private address, but page JavaScript is not checked: restrict what the host can reach at the network level (Docker network rules, host firewall), or move to the container.
- **Inherited environment values.** Chrome is started with its parent's environment, and a native renderer exploit can read what the renderer process inherited. In-process, that is Curia's `process.env`; the browser container is given only the variables in the table above.

There is no setting to turn it off. Without the sandbox the same exploit would run with everything the browser's process has, and an off switch is the first thing anyone tries when the sandbox fails to start.

The sandbox needs to create user namespaces. Docker's default seccomp profile blocks that, so a container that runs Chrome needs the profile in [`docker/seccomp-chrome.json`](../../docker/seccomp-chrome.json). The shipped `docker-compose.yml` sets it on the `browser` service, and `install.sh` downloads it to `docker/seccomp-chrome.json` beside the compose file. An in-process deployment sets it on the container that runs Curia:

```yaml
services:
  curia:
    security_opt:
      - no-new-privileges:true
      - seccomp=./docker/seccomp-chrome.json
```

Compose reads the file itself and resolves a relative path against the project directory (the compose file's folder unless `--project-directory` says otherwise). A missing file stops the container from starting. The profile is Docker's default ([moby/profiles](https://github.com/moby/profiles/blob/6fe7deb1b9fb7c0397a4593480d7d22b9ee8caef/seccomp/default.json) at `6fe7deb`) with two changes: `clone` and `unshare` are allowed with namespace flags (Docker's default otherwise allows them only with `CAP_SYS_ADMIN`), and `chroot` is allowed without `CAP_SYS_CHROOT` in the container's capability set, so the sandbox still starts under `cap_drop: [ALL]`. The kernel still checks the capability inside Chrome's own user namespace. The grant covers the whole container, not just Chrome: everything in it can also create user, mount and other namespaces, which widens the kernel attack surface. That is why the browser container exists: in it, the grant reaches only Chrome and its helpers, not Curia's Node process. The container still runs without that capability and with `no-new-privileges`. Chrome's setuid sandbox is not an option, because `no-new-privileges` stops it from gaining root.

**Run Chrome as a non-root user.** Chrome refuses to start its sandbox as root, and no seccomp profile changes the process UID. The browser image runs as uid 1001. In-process, run Curia as a non-root user with write access to the browser profile directory (`profileDir`).

**Upgrading an existing deployment:** an install whose `docker-compose.yml` predates the `browser` service keeps its file (`install.sh` never overwrites it), so add the `browser` service, the `browser` network and the `browser_profile` volume from the release's compose file, set `BROWSER_CDP_URL` on `curia`, attach `curia` to the new network by listing both `default` and `browser` under its `networks:` (declaring the network does not join it, and `default` keeps the Postgres connection), and download `seccomp-chrome.json` to `docker/` (or re-run `install.sh`, which fetches it once `docker-compose.yml` refers to it). `install.sh` prints a note on any run where the install's compose config has no `browser` service but the release's file does. In-process deployments need the profile in place *before* they pull a release with the sandbox: a Chrome container still on Docker's default profile cannot start the sandbox, and the `web-browser` skill stays unavailable until it is.

On Ubuntu 23.10 and later, the host also restricts unprivileged user namespaces through AppArmor (`kernel.apparmor_restrict_unprivileged_userns`). Docker's `docker-default` AppArmor profile allows them (checked on Ubuntu 24.04 with Docker 29), so containers need no AppArmor change. Running from source on such a host, Ubuntu's AppArmor profile for Google Chrome (`/opt/google/chrome/chrome`) allows them, but Playwright's bundled Chromium has no profile, so use `channel: chrome` there.

If Chrome cannot set up its sandbox, the browser fails to start with an error that names the profile, and the `web-browser` skill is unavailable until the host allows the sandbox. `chrome://sandbox` in the running browser lists both layers.

`settleCapMs` bounds the adaptive settle (#2244): an ordinary page is read at once, and the wait runs only while a page is blank, still changing URL, or on a sign-in handoff. Air Canada's sign-in chain takes up to ~28s. It must be a positive integer of at most 90000, so one wait stays inside the skill's 120s timeout.

`maxSessions` bounds abandoned sessions, which otherwise each hold a tab until they expire (#2270). At the cap, a new session closes the least recently used idle one; a `keep_warm` session goes only when no other is idle, and one with a call in progress is never closed. If every session has a call in progress, the tool returns an error. The cap is approximate: a closed session stops counting before its tab is gone. A positive integer, validated at startup.

Raise `sessionTtlMs` if skills that open browser sessions are timing out mid-task. Lower it to free resources faster on memory-constrained deployments. `sessionTtlMs` and `sweepIntervalMs` are validated at startup (a non-positive value is a hard failure); `profileDir`, `channel`, and `locale` must be strings, and `languages` a list of language tags.

`locale` and `languages` are applied natively as Chrome's `--lang` / `--accept-lang` flags and the browser's `LANG`, not Playwright emulation, so `navigator.languages` and the `Accept-Language` header carry the same full list. `locale` is always first in that list. Set them to match the principal's country and the egress IP.

> **`block_ads` is not a config knob.** Ad-blocking is a per-call input on the `web-browser` skill (`block_ads`, off by default), not a global `browser.*` setting. Keep it **off** for auth / login / form-fill flows — the blocker is fingerprinted as a privacy extension and triggers bot detection.

---

### `agents`

Points to agent YAML config files. Currently only the coordinator is configurable here.

```yaml
agents:
  coordinator:
    config_path: agents/coordinator.yaml
```

You generally don't need to change this unless you're testing a different coordinator config in place.

---

### `dispatch`

Controls the conversation checkpoint pipeline and turn lanes.

```yaml
dispatch:
  conversationCheckpointDebounceMs: 600000  # Default: 10 minutes
  turnInjection:
    enabled: true                 # Shipped value. false, or omitting the key, keeps concurrent turns.
    maxInjectionsPerTurn: 5       # Same-contact follow-ups drained into one turn.
    extraRoundsPerInjection: 2    # Added to that turn's round budget per drained follow-up.
    laneWaitTimeoutMs: 1200000    # 20 minutes, then the waiter runs anyway.
```

`conversationCheckpointDebounceMs` is the quiet period before relationship extraction and other memory tasks run. Lower it to extract sooner. Raise it on slow or cost-sensitive deployments to batch more activity first.

`turnInjection` holds one coordinator turn per human-channel conversation and drains a same-contact follow-up into it ([ADR-053](../adr/053-turn-lanes-and-mid-turn-injection.md), [spec 02](../specs/02-agent-system.md)). The shipped config sets `enabled` true. That rests on the passing case 26 run: `deepseek/deepseek-v4.1-flash`, judge `openai/gpt-4o`, every drain at `round:1`, critical checks at 100%. Omitting `enabled`, or setting it to `false`, keeps concurrent turns and skips injection. The other three fields keep the values above when omitted. A waiter that reaches `laneWaitTimeoutMs` logs an error and runs anyway, without taking the lane.

---

### `conversationActiveSkills`

Controls how long a skill an agent activated stays loaded across later messages in the same conversation ([ADR-070](../adr/070-skills-load-on-demand.md), #2764).

```yaml
conversationActiveSkills:
  idleTtlHours: 24   # Drop a skill unused for this long. 0 carries nothing.
  cap: 8             # At most this many per conversation and agent, most recently used first.
```

"Used" means activated again or any of its member tools called. An absent, negative or non-numeric `idleTtlHours` falls back to 24; a `cap` that is not a positive number falls back to 8.

---

### `workingMemory`

Controls rolling context summarization (spec §01-memory-system.md). Agents that run long conversations will eventually exceed their LLM's context window. Summarization prevents this by condensing old turns into a compact narrative and archiving the originals.

```yaml
workingMemory:
  summarization:
    triggerTokens: 40000  # Estimated tokens of active history that trigger a pass. Default: 40000.
    keepTokens: 20000     # Estimated tokens of newest history kept word for word. Default: 20000.
    maxActiveRows: 200    # Row count that also triggers a pass; also the history read cap. Default: 200.
```

**How it works:** After each turn is written to working memory, Curia estimates the tokens of the conversation's active (non-archived) rows, counting content and action lines. If they exceed `triggerTokens`, or there are more than `maxActiveRows` rows, a background pass keeps the newest rows that fit in `keepTokens` (at most half of `maxActiveRows`, and always the newest row) and sends the older ones to the LLM to condense into a summary. The originals are marked `archived = true` in Postgres (retained for audit) and replaced in active context by a synthetic system turn containing the summary. Subsequent LLM calls see: summary turn → kept rows → new user message. History loads read up to `maxActiveRows` rows, and the context budget still trims them to the model's window (ADR-075).

**Tuning guidance:**
- `triggerTokens` is an absolute count, not a share of the window. Keep it well below the smallest context window of the models that read history.
- `keepTokens` controls how much recent history stays verbatim after a pass. It must be less than `triggerTokens`; Curia validates this at startup and exits with an error if violated.
- `maxActiveRows` must be at least 2. It makes a long run of short messages compact too, and bounds history queries.
- The row-count keys `threshold` and `keepWindow` were removed in #2877. A config that still sets them logs a boot warning and they are ignored.

**Disabling:** Remove the `workingMemory` block entirely (or omit `summarization`). Summarization is opt-in by presence of the config block.

---

### `documentWorkspace`

Controls the agent document workspace — the OKF-serialized working-document store injected into task-management agents ([spec 20 — Agent Document Workspace](../specs/20-agent-document-workspace.md)). Two independent knobs: how long ephemeral scratch documents live, and whether completed project deliverables are distilled into the knowledge graph.

```yaml
documentWorkspace:
  scratchTtlDays: 7          # Default /scratch inactivity TTL. Positive integer ≤ 36500.
  kgPromotion:
    enabled: true            # Distil a completed plan's deliverable into the KG.
    maxFacts: 50             # Per-project cap on promoted facts.
    maxRelationships: 50     # Per-project cap on promoted relationships.
```

- **`scratchTtlDays`** — days of inactivity (measured from a document's `updated_at`) before the nightly DreamEngine pass purges a `/scratch/<conversation-id>/…` document. `/projects/…` documents are durable and never auto-purged. A per-document `ttl_days` in frontmatter overrides this (`0` opts out; `1`–`36500` sets an explicit window). Validated at startup as a positive integer ≤ 36500.
- **`kgPromotion.enabled`** — when a planned parent completes, distil its curated deliverable into the knowledge graph through the `extract-*` gates ([spec 19 — Tasks, Backlog & Resumable Projects](../specs/19-tasks-and-backlog.md) §15). Set `false` to disable globally. `maxFacts` / `maxRelationships` cap how much a single project can promote (non-negative integers).

---

### `skillOutput`

Controls truncation of skill results before they're included in LLM context.

```yaml
skillOutput:
  maxLength: 200000      # Default: 200,000 characters (~50k tokens at 4 chars/token)
  saveThreshold: 8000    # Default: results this long or longer are saved in full (#2877)
  inlineMaxLength: 40000 # Default: most characters of a saved result returned inline
```

For an agent that can call `doc-read`, a result of at least `saveThreshold` characters is saved in full to `/scratch/<conversation>/tool-output/`. Above `inlineMaxLength` the agent gets the first part plus the saved path, and reads the rest with `doc-read` `offset`/`limit` — nothing is lost. `saveThreshold` must not exceed `inlineMaxLength`, and `maxLength` still caps what is returned inline. `inlineMaxLength` is the one setting that depends on the model: a weaker model may do better with more inline.

Results that are not saved (elevated tools, document reads, agents without `doc-read`, or a save that failed) are clipped to `maxLength` with a truncation note appended. Raise the limit if skills are cutting off important results. Lower it on installations with tight context budgets or many concurrent agents.

---

### `delegate`

Controls how long the coordinator waits for a delegated specialist's reply before timing out.

```yaml
delegate:
  defaultTimeoutMs: 450000   # 450 seconds — pooled p99 before 2026-09-20, rounded up
  lateDelivery:
    enabled: true
    ttlMinutes: 60            # how long to keep waiting for the abandoned specialist
    sweepIntervalMinutes: 5   # restart recovery from audit_log + expiry of dead handles
    maxResultChars: 8000      # cap on the result text copied into the review task note
```

Sized to the pooled p99 (444s) of 1,550 delegate runs before 2026-09-20, the clean baseline confirmed after the provider regression (#1873, #1857). Override in `config/local.yaml` to match the deployment's model latency profile. The value is validated at startup; non-numeric or non-positive values cause a hard startup failure. A value below 450000 logs a startup warning: specialists with no duration hint will time out healthy runs.

This is the **fallback**, used when the runtime resolves no expected duration for the delegation. The runtime resolves the wait window in priority order: a scheduled task's `expectedDurationSeconds`, then the target agent's `expected_duration_seconds` (both plus bounded headroom), then this default. The coordinator LLM is not a source — `timeout_ms` is not in the `delegate` input schema, and the runtime discards any value the model emits (#1797).

Startup logs at info the name of every registered specialist that omits `expected_duration_seconds`. That line is an inventory: those agents inherit the floor on purpose. Core agents whose clean-baseline p99 sits near or above the old 240s wait declare one: `calendar` 300, `ceo-inbox` 240, `research-analyst` 240, `meeting-debrief` 210. `writing-scout` (480) and `social-media` (320) live in the deployment repo and need the same field there. The computed wait is clamped at 895s; runs past that ceiling are late-delivery-only ([ADR-044](../adr/044-delegate-wait-clamp-ceiling.md)).

`lateDelivery` (#1799) covers that case: a timed-out wait does not stop the specialist, so a handle keeps its eventual result from being orphaned — the result is correlated back to the delegation, recorded on the escalation review task (truncated to `maxResultChars`), and audited. Curia stops waiting for the result after `ttlMinutes`; every `sweepIntervalMinutes` a sweep expires dead handles and, after a restart, recovers open ones from `audit_log`.

---

### `watchdog`

Restarts Curia when its main thread hangs (#2270). See [Automatic restart after a hang](health-monitoring.md#automatic-restart-after-a-hang) for what it does and the restart policy it needs.

```yaml
watchdog:
  enabled: true
  hangThresholdMs: 60000   # how long the main thread may stand still before the process is killed
```

`hangThresholdMs` must be an integer of at least 10000: lower would kill a process that is only busy. Set `enabled: false` in `config/local.yaml` when you debug with breakpoints or take a heap snapshot, which blocks the main thread until it is written. Both are validated at startup.

---

### `scheduler`

Runtime defaults for the scheduler watchdog and recovery logic.

```yaml
scheduler:
  defaultExpectedDurationSeconds: 600   # 10 minutes
  maxInFlight: 8                        # concurrent agent runs the scheduler may start
```

`defaultExpectedDurationSeconds` is used by the watchdog to compute a recovery timeout (`LEAST(expected × 7.5, expected + 3600)`) for scheduled jobs that don't declare an explicit `expectedDurationSeconds`. Raise this if you run long-running scheduled jobs without explicit duration hints. Validated at startup.

`maxInFlight` caps how many scheduled agent runs execute at once. Each poll claims at most this many due jobs and returns without waiting for the agent; further due jobs stay pending until a slot frees on a later tick. Default 8, which is headroom above the observed production peak of 6, so that peak still runs. A hung run releases its slot when the watchdog recovery timeout elapses; the agent keeps going. Validated at startup as a positive integer.

---

### `autonomy.gating` (retired)

Retired in #2194. The autonomy score decides when Curia asks first (band gating, #2159, [ADR-049](../adr/049-band-driven-autonomy.md)); the contact-tier policy it selected is gone. A config that still sets `autonomy.gating` boots with the value ignored and a warning in the boot log. It is safe to remove.

Band gating needs the escalation judge: config load refuses `escalation.judge.enabled: false`. The judge's brief has its own timeout, `escalation.judge.review_timeout_ms` (default 15000, between 250 and 2147483647). `escalation.judge.timeout_ms`, which timed the contact-tier classifiers, is retired the same way: accepted and ignored. See [spec 14](../specs/14-autonomy-engine.md#band-gating-2159).

### `autonomy.approval_expiry`

How often the approval sweep runs.

```yaml
autonomy:
  approval_expiry:
    sweep_interval_minutes: 15
```

The sweep is a system interval, not a scheduled agent job, so it uses no agent turn and no LLM call (#2013). Each tick does two things:

1. It delivers, once, any pending approval no agent delivered within 15 minutes. It uses email first, then each of the principal's other channels in turn. At the default interval that is 15–30 minutes after the approval was raised.
2. It marks stale `pending_approval` rows expired and queues a digest item for each (#2159).

The first tick runs a minute after startup and then every interval, so frequent restarts never starve it. The value is validated at startup as a positive integer within the Node.js timer limit.

### `autonomy.report_fallback`

The weekly summary for installs whose digest jobs don't report queued items.

```yaml
autonomy:
  report_fallback:
    max_age_days: 7
    check_interval_hours: 24
```

Notes, block notices and approval mentions go to the principal's digest queue (`principal.report`, #2159). Digest jobs read the queue with `list-principal-reports` and acknowledge it with `ack-principal-reports`. Once the oldest unacknowledged item is older than `max_age_days`, this check emails a numbered summary itself. It acknowledges only after the send succeeds. Both values must be positive integers.

---

### `verification`

Delegated sign-in with external verification (a code the site sends the principal; [ADR-050](../adr/050-external-verifications-as-first-class-state.md)). Every field is optional; the defaults are shown.

```yaml
verification:
  askChannelOrder: [signal, sms, slack, email]  # where to ask the principal for an SMS/app code: first enabled channel with a verified principal identity
  defaultExpiryMinutes: 10        # a pending verification is treated as expired after this (a hint, not a cliff)
  recentWindowMinutes: 120        # a closed verification still counts as recent, and still tracks codes, for this long
  codeTtlMinutesAfterClose: 120   # a tracked code value is scrubbed this long after its verification closes
  emailWaitSeconds: 180           # how long ceo-inbox waits for an emailed code before the coordinator asks the principal
  identityProviderDomains: [b2clogin.com, ciamlogin.com, microsoftonline.com, okta.com, auth0.com, onelogin.com, pingidentity.com, pingone.com, duosecurity.com]
```

`askChannelOrder` takes `signal`, `sms`, `slack` and `email`, and the configured order alone decides where to ask. The channel the errand arrived on plays no part, because the principal often hands things over by email or voice to be done later. The four numbers must be positive integers. A bad value fails at startup.

`identityProviderDomains` decides which embedded frame may receive a sign-in code. When the sign-in page's own frame has no code input, a child frame that holds one becomes the verification's page domain only if it is on the top page's own domain (never the site the model names) or one of these providers, and only if it is the sole such frame. Otherwise the top page stays the destination, and a code typed into any other frame is refused. Each entry must be a bare registrable domain (`okta.com`, not `https://login.okta.com`). Setting the list replaces the default, so repeat the defaults when you add a provider.

---

### `debrief`

Configures the meeting-debrief specialist agent (see [spec 17](../specs/17-meeting-debrief.md)). The agent itself is defined in `agents/meeting-debrief.yaml`; this block controls the prompt-channel and reply-correlation knobs.

```yaml
debrief:
  channel: signal               # channel for debrief prompts (signal | email)
  reminderDelayMinutes: 120     # minutes before a reminder is sent for unanswered debriefs
  contextBridgeTtlHours: 48     # TTL for context-bridge entries that link replies back to the debrief agent
```

`contextBridgeTtlHours` is passed through to the outbound-context registration when the agent sends a debrief prompt — it overrides the global `contextBridge.explicitExpiryHours` default below.

---

### `contextBridge`

Controls TTL (time-to-live) for outbound context entries — the records that let the coordinator link incoming replies to messages it previously sent.

```yaml
contextBridge:
  defaultExpiryHours: 6     # TTL for auto-registered entries on channels with no per-channel default. Default: 6.
  explicitExpiryHours: 24   # TTL for entries with explicit context_bridge delegation metadata. Default: 24.
  channelDefaultExpiryHours: # Per-channel auto-registration TTL, keyed by channel id.
    email: 72                # Built-in default for email. Default: {email: 72}.
```

Every outbound message (Signal, email, Slack, SMS) *attempts* to register a context entry so that if the recipient replies, the coordinator knows what they're replying to. Registration is **best-effort**: it happens after delivery, and a failure is logged and swallowed rather than failing a send that already went out — so an entry can be missing entirely, not just expired. Entries registered without explicit `context_bridge` metadata get the auto-registration TTL. Entries with delegation hints and expected-reply metadata get the longer `explicitExpiryHours` TTL, floored at the channel default.

At the shipped defaults that makes the two tiers differ per channel, which matters when reading a `context_bridge` description:

| Channel | Bare send, or a malformed `context_bridge` | With a **valid** `context_bridge` (no `expires_in_hours`) |
|---|---|---|
| `email` | 72h | 72h (`max(24, 72)`) |
| `signal`, `slack`, `sms` | 6h | 24h (`max(24, 6)`) |

`parseContextBridge` drops malformed metadata (bad JSON, a missing or blank `agent_id`, a non-object payload) and returns `null`, so the send falls through to auto-registration — it logs a warning but does not fail the send. On the chat channels that silently costs ~18h of window, so the distinction is load-bearing wherever the tiers are quoted to an agent.

A system-injected task-wake binding (168h) is floored the same way: if a channel's default is longer than 168h, the binding is raised to it, so the system's own binding cannot expire before a bare entry on that channel. An agent's explicit `expires_in_hours` is never floored — a deliberately short window is a legitimate choice.

**The auto-registration TTL is per channel**, because reply rhythms differ by channel. A channel listed in `channelDefaultExpiryHours` uses its own value; every other channel uses `defaultExpiryHours`. Email ships at 72h: its replies run on business days, so a 6h window expired before a correspondent who answered the next morning could land — their reply then arrived as an unrecognised cold inbound (#1816). Synchronous chat channels keep the 6h window.

Note the asymmetry: raising `defaultExpiryHours` does **not** change a channel that has its own entry. To change email, set `channelDefaultExpiryHours.email`.

An explicit `context_bridge` entry never expires sooner than a bare one on the same channel — `explicitExpiryHours` is raised to the channel default when that is longer. When a caller passes `expires_in_hours` inside the `context_bridge` JSON param, that wins outright for that individual entry, including when it is shorter than the channel default.

**Observability.** The resolved policy — `defaultExpiryHours`, `explicitExpiryHours`, and the merged per-channel map — is logged once at startup at `info` (`Outbound context TTL policy resolved`). That line is the one to check when an override appears to have had no effect: a mistyped channel id is accepted as written, so an inert `emial: 96` shows up in the map next to a still-72 `email`.

Per-registration, the resolved window and the rule that chose it are logged at `debug` (`ttlSource`: `agent`, `task-wake`, `explicit-tier`, or `channel-default`). Prod runs at `LOG_LEVEL=info`, so **these per-send lines do not appear by default** — raise the level to see them.

Expired entries are cleaned up automatically by the background scheduler. Agents can also release entries manually via the `context-bridge-release` skill — an unhinted entry or one they own (#1972).

**Tuning guidance:**
- Add a channel to `channelDefaultExpiryHours` if its recipients commonly reply later than `defaultExpiryHours` allows.
- Lower a value if the `[ACTIVE OUTBOUND CONTEXT]` block is accumulating too many stale entries and causing noise.
- `explicitExpiryHours` should be higher than `defaultExpiryHours` because explicit entries carry delegation metadata that's expensive to re-derive.

---

### `security`

Extra prompt injection detection patterns applied to every inbound message, in addition to the built-in defaults.

```yaml
security:
  extra_injection_patterns:
    - regex: "forget everything above"
      label: "forget everything above"
    - regex: "new\\s+persona"
      label: "new persona"
```

Each entry needs:
- `regex` — a JavaScript regex string (case-insensitive matching is applied automatically)
- `label` — a human-readable name that appears in the audit log when the pattern fires

Built-in defaults already cover the most common injection attempts (`ignore previous instructions`, `you are now`, `act as`, etc.). Add entries here for patterns specific to your deployment or user base.

> **⚠️ ReDoS warning:** Avoid patterns with unbounded nested quantifiers like `(a+)+` or `(.+)+`. These can cause catastrophic backtracking on adversarial input and freeze the Node.js event loop. Prefer simple bounded patterns. These patterns run on every inbound message in the main process.

Changes take effect on restart.

---

### `filter.identityGate`

```yaml
filter:
  identityGate: enforce   # enforce (default) | shadow | off
```

The identity gate (#1818) checks a non-principal send for an unconfirmed-name hedge, or an unresolved name next to an invitation or attendance cue. `enforce` blocks the send, `shadow` logs the block and sends anyway, `off` skips the check. The rest of `filter` configures the outbound LLM judge (`filter.llmJudge`).

---

### `audit.llmCallArchive`

```yaml
audit:
  llmCallArchive:
    enabled: true            # kill-switch for new archive writes
    hotRetentionDays: 90     # older rows are deleted by the nightly decay pass
    includeReasoning: true   # false keeps the reasoning token count, drops the text
```

The decay pass runs every `dreaming.decay.intervalMs` (24 hours by default), counted from the last pass that succeeded. That time is kept in the `settings` table, so restarts don't reset it: a pass that came due while Curia was down runs about a minute after startup, and one that isn't due yet waits out the time left. A pass that fails, or whose purges fail, is not recorded and is retried an hour later. The autonomy scoring pass (`dreaming.autonomy_scoring.intervalMs`) keeps its schedule the same way, but counts from when a pass started: it makes billed LLM calls, so a failed one waits for the next interval.

`llm_call_archive` stores redacted full prompts and responses keyed to `llm.call` rows (spec 10, #1383). Reasoning text can be most of a row, so `includeReasoning: false` (#2042) shrinks the archive without turning it off.

---

### Embedding source

Entity memory (the knowledge graph) needs an embedding model. Which one is used is decided
at boot by `resolveEmbedding()` in `src/memory/embedding.ts`, from two `.env` variables and
what the graph already holds ([ADR-065](../adr/065-bundled-in-process-embedding-model.md)):

1. **`EMBEDDING_BASE_URL` set:** that OpenAI-compatible `/embeddings` server, with
   `EMBEDDING_MODEL`'s profile and the vault's `embedding_api_key` when the server checks a
   key. `EMBEDDING_MODEL` is required. OpenAI is configured this way like any other server:
   `EMBEDDING_BASE_URL=https://api.openai.com/v1`, `EMBEDDING_MODEL=text-embedding-3-small`.
2. **No base URL:** the bundled `all-MiniLM-L6-v2`, run in-process from
   `EMBEDDING_MODEL_DIR` (default `models/embedding/all-MiniLM-L6-v2`, relative to the
   working directory; `/app/models/...` in the image). No key, no network call. Exceptions:
   - The graph holds another model's vectors (or an unfinished `pnpm reembed:kg` run targets
     one) and `EMBEDDING_MODEL` doesn't name `all-MiniLM-L6-v2`: Curia does not switch.
     Entity memory stays off, and the log names the two ways out: configure that model's
     server (step 1, no re-embed needed) or switch to the bundled model.
   - `EMBEDDING_MODEL=all-MiniLM-L6-v2` is the switch signal toward the bundled model: the
     boot gate then holds entity memory off until `pnpm reembed:kg` has run.
   - Any other `EMBEDDING_MODEL` without a base URL leaves entity memory off.

**Weights.** The image carries the pinned weights (`models/embedding/manifest.json`), fetched
and checksum-verified at build time. A source checkout fetches them once with
`pnpm fetch:embedder` (into the gitignored `models/embedding/`). Missing weights keep entity
memory off with a reason naming that command; nothing is downloaded at runtime. The stamp on
each stored vector carries a short hash of the weight file actually loaded
(`all-MiniLM-L6-v2#weights:afdb6f1a0e45` for the shipped file), so other weights under the
same name read as a model change.

**Switching models.** Change the variables (and the key, if the server needs one), stop
Curia, run `pnpm reembed:kg`, start Curia. `--dry-run` reports what would change.
`pnpm reembed:kg --force` re-embeds every row even when its stamp already matches: the
recovery when an endpoint starts serving other weights under the same model name.

**Health.** `/api/health` reports `checks.knowledge_graph` (`ok`, `fail` when entity memory
is off, `skipped` in setup mode) and the reason code in `details.knowledge_graph`. For an
endpoint source, boot re-embeds 5 stored labels and compares them with their stored vectors;
a shift reports `weights_shifted`, a change keeps entity memory off with `weights_changed`
until `pnpm reembed:kg --force`. See [health-monitoring.md](health-monitoring.md#knowledge_graph-reasons).

### `embedding.profiles`

A profile tells Curia how to use one embedding model: the vector width to store, a text
prefix for each purpose, and the three similarity thresholds (ADR-051). The endpoint
itself is set in `.env` (`EMBEDDING_BASE_URL`, `EMBEDDING_MODEL`), so embedding
configuration spans both files.

`text-embedding-3-small`, `Qwen3-Embedding-4B` and the bundled `all-MiniLM-L6-v2` are built
in (`src/memory/embedding-profiles.ts`). The bundled profile is 384 wide, with thresholds
0.95 (fact dedup), 0.92 (auto-resolve) and 0.61 (ambiguity floor), calibrated in ADR-065.
An override with `base: all-MiniLM-L6-v2` may retune its thresholds; it keeps the base's
width and pooling, so the stamp doesn't change. Add a profile in `config/local.yaml`, keyed
by the exact `EMBEDDING_MODEL` value:

```yaml
embedding:
  profiles:
    # The same model under another server's id: `base` copies a built-in profile,
    # and any field given beside it overrides that field.
    "qwen3-embedding:4b":
      base: Qwen3-Embedding-4B
    # A model with no built-in profile gives dimensions and all three thresholds.
    # Placeholder values: calibrate your own with `pnpm embedding-eval`.
    my-embedding-model:
      dimensions: 1024
      prefixes: { query: "", document: "", similarity: "" }
      thresholds: { fact_dedup: 0.92, fuzzy_resolve: 0.90, fuzzy_ambiguity_floor: 0.75 }
```

| Key | Description |
|---|---|
| `dimensions` | Width stored in `kg_nodes.embedding`, at most 2,000 (pgvector's HNSW limit). A longer vector from the server is truncated and renormalised. Truncation is only valid for a Matryoshka-trained model, and Curia logs a warning once after each start, the first time it truncates. |
| `prefixes.query` / `.document` / `.similarity` | Text put before a search query, a stored node label, and a label matched against stored labels. Each defaults to empty. |
| `thresholds.fact_dedup` | Cosine score at or above which a new fact merges into an existing one. |
| `thresholds.fuzzy_resolve` | Score at or above which a name resolves to an existing entity. |
| `thresholds.fuzzy_ambiguity_floor` | Score at or above which an entity is offered as an ambiguous candidate. Must be below `fuzzy_resolve`. |

A malformed profile fails boot with the key named. Thresholds copied from another model
can merge distinct people and facts; calibrate them with `pnpm embedding-eval` (see
`scripts/embedding-eval.ts`). A model change on an install that already holds vectors
leaves entity memory off until `pnpm reembed:kg` has run with Curia stopped. A change to
`prefixes.document` counts as a model change, because stored vectors keep the prefix they
were embedded with.

## Skill, agent, and channel registry

Tools, skills, agents, and channels are not enabled simply by existing on disk — they are tracked in registry tables (`tool_registry`, `skill_registry` for bundles, `agent_registry`, `channel_registry`) with an explicit **install → enable** lifecycle.

- **Disabled by default.** A newly added tool, skill, or agent is registered at startup but starts **disabled**. It must be enabled before it can be loaded. Exceptions: the core set in `config/registry-defaults.yaml`, and member tools of an enabled bundle.
- **Bundle expansion (#1974).** Listing a tool in an enabled bundle's SKILL.md `tools:` enrolls it on the next boot, so `registry-defaults.yaml` `tools:` lists standalone tools only. A member gated by `install.requires_secrets` enrolls on the first boot after its keys exist. A member can't be uninstalled while its bundle is enabled — the next boot would re-enroll it — so disable it instead. See the [ADR-022](../adr/022-skill-agent-registry.md) amendment. Toggleable channels (`email`, `signal`, `slack`, `sms`, `voice`) follow the same rule: seeding credentials does **not** install or enable them — use **Settings → Channels** (install, then enable, then restart).
- **Restart-based enforcement.** Enabled items are loaded/registered at startup; disabled items are skipped. Changing enable state takes effect on the next restart.
- **Secret gating (`install.requires_secrets`).** A skill manifest may declare `install: { requires_secrets: [...] }` — vault secret keys that must already exist before the registry will install or enable the skill. `RegistryService` rejects install/enable until every declared key is present in the vault. No shipped tool uses it today. `install.optional_secrets` declares keys a tool improves with but doesn't need: never a gate, but settable in the console (`web-search` declares `tavily_api_key` this way, #2445).
- **Always-on channels.** The `http` and `cli` channels have `isToggleable: false` — they always start and cannot be disabled, an operator-lockout safeguard. `email`, `signal`, `slack`, `sms`, and `voice` are toggleable and require explicit install→enable; outbound egress is gated on the same registry state as inbound adapters.

Lifecycle is driven via the registry HTTP API (or the admin UI):

```
GET    /api/registry/tools
GET    /api/registry/skills
GET    /api/registry/agents
POST   /api/registry/:kind/:name/install
POST   /api/registry/:kind/:name/enable
POST   /api/registry/:kind/:name/install-enable
POST   /api/registry/:kind/:name/disable
DELETE /api/registry/:kind/:name
```

### Channel credential vault keys

Channel credentials follow a structured vault-key convention so each channel's secrets are namespaced:

```
channel.<name>.<field>
```

For example, the email channel's Nylas API key is stored under `channel.email.nylas_api_key`. The catalog (`src/channels/catalog.ts`) declares each channel's `credentialFields` and `requiredSecretKeys`; a `ChannelCredentialField` may also name an `envFallback` for bootstrap. See [Channels spec](../specs/04-channels.md) for the full catalog/registry model.

---

## Channel trust and policy

`config/channel-trust.yaml` sets each channel's **security posture** — separate from the vault (credentials) and the registry (enablement). Every channel gets a block with three keys:

```yaml
channels:
  slack:
    trust: medium          # high | medium | low — caps the sensitivity of actions this channel can drive
    unknown_sender: allow  # allow | ignore — what to do with messages from unrecognized senders
    threaded: true         # true = native threads; false = enable context bridging
```

| Key | Values | Meaning |
|---|---|---|
| `trust` | `high`, `medium`, `low` | Caps the max sensitivity of actions a message on this channel can drive. Combined with the sender's contact tier and injection-risk score into the message trust score. Defaults to `low` when unset. |
| `unknown_sender` | `allow`, `ignore` | `allow` routes messages from unrecognized senders to the coordinator in low-trust mode (auto-created as a `tier=unknown` contact); `ignore` silently drops them. |
| `threaded` | `true`, `false` | `true` when the platform has native threads (email, Slack). `false` enables context bridging for channels without a thread reference (Signal, SMS, CLI, HTTP). Voice is a live call, so bridging does not apply. |

Current defaults: CLI, Signal, and Voice are `high`; HTTP, Slack, and SMS are `medium`; email is `low`. HTTP and Voice use `unknown_sender: ignore`; the rest `allow`. (`web` — the authenticated console — is `high`.)

---

## `config/local.yaml` — deployment overrides

`config/local.yaml` is an optional file that, when present, is deep-merged on
top of `default.yaml` at startup. It exists so deployment-specific config can
live in a deployment repo (e.g. `curia-deploy`) rather than in the `curia`
repo itself. Overlay agent prompts and tool descriptions in that repo should
say "the principal", not a job title — see
[Principal vocabulary](adding-an-agent.md#principal-vocabulary).

**`config/local.yaml` is gitignored** — it is never committed to the `curia`
repo. Your deployment tooling writes it to the server at deploy time.

The image never contains it (`.dockerignore` excludes it, #2749). `docker-compose.yml`
bind-mounts `./config/local.yaml` read-only into the `curia` container, and
Compose refuses to start the container when the file is missing, rather than
mount an empty directory there. Both installers create the file. For an
OpenRouter or AWS Bedrock install they write the chosen tier and judge models
into it, between `# >>> models chosen at install` and `# <<< models chosen at
install` lines (#2749). A rerun that chooses OpenRouter or Bedrock again
updates only the five `model:` values in that block, so a key you merged into it
(such as `filter.llmJudge.failMode`) stays. A rerun that chooses Anthropic removes
the whole block, keys you merged into it included: put those back outside the
markers afterwards. After editing the file, run `docker compose restart curia`.

From a source checkout, the same mount applies the repository's
`config/local.yaml` to the container. A value you set there for host-side
`pnpm dev` (such as `channels.voice.livekit_management_url:
http://localhost:7880`) then applies inside the container too, where it is wrong.
A checkout set up before #2749 has no `config/local.yaml`, so `docker compose
up` fails with "bind source path does not exist". Run `pnpm run setup` (any
option creates it) or `touch config/local.yaml`.

### Merge semantics

- **Objects** are merged recursively. A key in `local.yaml` that is a YAML
  mapping is merged into the corresponding mapping in `default.yaml` — only
  the keys you specify are overridden.
- **Scalars and arrays** in `local.yaml` replace the corresponding value in
  `default.yaml`. Arrays are not concatenated — the local value wins wholesale.
- A key present only in `local.yaml` is added. A key present only in
  `default.yaml` is preserved unchanged.

### Email accounts

Email accounts are managed in the console, not in YAML. Go to **Settings → Channels → Email → Email accounts** to add, edit, or remove agent-owned mailboxes. Each account stores its Nylas grant in the vault at `channel.email.<name>.nylas_grant_id`. `NYLAS_API_KEY` remains the shared app-level key and is still seeded via the vault in the usual way. Changes take effect on restart.

The legacy `channel_accounts.email` YAML path (previously configured in `config/local.yaml`) is retired as of #1101. Remove any `channel_accounts:` block from `local.yaml` if upgrading — it will be ignored on startup.

### Error handling

| Situation | Behaviour |
|---|---|
| `local.yaml` absent | Silently ignored — `default.yaml` is used alone |
| `local.yaml` present but empty | Treated as no override |
| `local.yaml` has a YAML syntax error | Hard startup failure with `Failed to load config/local.yaml: ...` |
| `local.yaml` root is not a mapping | Hard startup failure: `config/local.yaml must contain a YAML mapping at the root` |
| Merged value fails validation | Hard startup failure — same messages as a bad `default.yaml` value |

---

## `config/skills.yaml` — MCP servers

MCP servers extend Curia with external tools (Google Drive, GitHub, etc.)
without writing any TypeScript. At startup, Curia connects to each configured
server, discovers its tools via `tools/list`, and registers them in the skill
registry alongside local skills.

Core ships the file with one server, `google-workspace` (stdio, the
`workspace-mcp` launcher restricted to Drive, Docs and Sheets, #1957).
Deployment overlays replace the file wholesale, so they must carry that entry
too. An absent file means no MCP servers are configured.

```yaml
servers:
  - name: gdrive
    transport: stdio          # "stdio" spawns a local process; "sse" connects to a hosted endpoint over StreamableHTTP
    command: npx
    args: ["-y", "@modelcontextprotocol/server-gdrive"]
    action_risk: low          # required — none | low | medium | high | critical
    sensitivity: normal       # optional — "normal" (default) or "elevated" (CEO-only)
    timeout_ms: 30000         # optional — per-invocation timeout in ms (default: 30000)
    description: "Google Drive files. Load when a request involves a Drive file."
                              # optional — the skill's line in skill lists and discovery (#2764);
                              # omitted means a generic "MCP server …" line. Say when to load it.
    # env:                    # optional — extra env vars for the spawned process only
    #   SOME_VAR: value       # vars already in .env are inherited automatically
    # secrets:                # optional — declare vault keys this server needs
    #   - key: my_api_key     # vault key name (stored encrypted, injected at spawn time)
    #     label: "My API Key"
    #     masked: true        # true → shown as ••••• in the console credential form
```

Connection failures at startup are non-fatal but logged at `error` level — a
missing MCP server won't take Curia down. The failed server's tools will be
unavailable until restart. Search logs for `ERROR Failed to connect to MCP server`
to diagnose.

Each server's tools project as one skill named after the server (ADR-032).
Agents reach it with `skill-activate` (e.g. skill `google-workspace`) rather
than a pin: a pin puts every tool definition on every call (#2024).
`tests/unit/agents/prompt-budget.test.ts` forbids MCP pins on the coordinator
and the budgeted specialists (`allowMcpPins: false`). Tool names come from the
server's `tools/list` response — check the startup logs to confirm.

See [google-drive.md](google-drive.md) for a full walkthrough of the Google
Drive integration (service account setup, folder sharing, credential wiring).

---

## Secrets

Secrets resolve from the **encrypted vault only** — there is no env-var fallback (see
[ADR-021](../adr/021-vault-only-secret-resolution.md)). Only four bootstrap values stay
in `.env`, because they are needed to reach and unlock the vault itself:

- `DB_USER`, `DB_PASSWORD`, `DATABASE_URL` — connect to the Postgres instance that hosts
  the vault.
- `SECRET_ENCRYPTION_KEY` — decrypts the vault.

Every other secret (Anthropic, OpenAI, OpenRouter, AWS Bedrock, API token, web-app bootstrap secret,
Nylas API key, Tavily) lives only in the vault.

**Seeding:**

- **Fresh install** — `pnpm run setup` seeds the vault automatically after migrations,
  so the app never boots against an empty vault.
- **Add or update one secret later** — supply it as a transient env var and scope the
  run to it: `SEED_VAULT_ONLY=var_name VAR_NAME=value pnpm run seed-vault`. The seeder
  loads `.env` too, so without `SEED_VAULT_ONLY` it re-upserts every other secret `.env`
  holds. It upserts present values; absent ones are skipped, never cleared. The Nylas API
  key is the exception to the naming rule: its vault name is `channel.email.nylas_api_key`
  and its env var `NYLAS_API_KEY`.

**Viewing, changing and removing secrets (console):** **Memory → Secrets** lists every
declared secret — each tool's `requires_secrets` and `optional_secrets`, channel
credentials, MCP server keys and per-account email grants — with
whether it is set, whether it is required, and what declares it. Values are never shown. From
there you can **Set**, **Replace** or **Remove** a secret; an optional tool secret also has a
**Remove** button in the tool's drawer under **Settings → Tools**. Removing a secret an enabled
tool, MCP server, channel or email account requires asks for confirmation first and names what will stop
working: tool secrets on their next call, and channel credentials, MCP keys and email account grants after the
next restart (they are read at boot). The principal's own mailboxes are not on this page: their grants are
managed under **Settings → Behaviour → Email & Calendar** (the retired flat keys show here only while a
deferred migration still serves them, and a grant served that way is read on its next call). Removal deletes the vault row only; an
environment fallback (`TAVILY_API_KEY`, a channel's `envFallback`) keeps supplying the value,
and the page marks such a row **from environment**. The same operations are `PUT` and
`DELETE /api/vault/secrets/:name`. `PUT` accepts only declared names; `DELETE` also removes
personal (`user.*`) and orphaned keys already in the vault, and a `DELETE` of a declared key that
is not set returns `removed: false`. Both refuse platform keys (the ones Curia reads at boot) with
403. A delete an enabled component requires returns 409 unless `?force=true`. Personal secrets are
created with `POST /api/vault/user-secrets` (named from the sign-in site or a label; `/preview`
shows the name first) and edited with `PATCH /api/vault/user-secrets/:name`.
Every set, delete and sign-in detail edit (`details`) is audit-logged as a two-stage `secret.changed` event
(`requested`, then `completed`; a write that throws gets no outcome row, since it may have
committed; a forced delete also records `force` and what it affected), with the actor (console
session or bootstrap secret), by key name, never by value.

**Missing secrets:** a missing *required* secret fails closed. Most fail at their consumer
(e.g. a provider key, which fails the boot with the tier, model and provider named). `api_token` is special-cased with an explicit boot guard that
refuses to start, because its HTTP-auth consumer fails *open* (no token configured = auth
disabled) — an absent token would otherwise silently expose the API. `setup.sh` also runs
`seed-vault` with `SEED_VAULT_VERIFY=1`, which confirms the required rows (`api_token`,
`web_app_bootstrap_secret`) landed and aborts the install if any are missing.
A missing *optional* secret (OpenAI, OpenRouter, AWS Bedrock, Signal) disables its feature via the
existing `if (config.x)` guards rather than failing the boot.

### Saved cards

A credit card is a structured secret ([ADR-027](../adr/027-structured-secret-subfield-addressing.md)). The number and CVV are encrypted in the vault; brand, last four, expiry, cardholder name and billing postal code are stored as plain public fields, so the console and agents can show them without decrypting anything.

Add a card from the Secrets page (**Create → Card**), or have an agent send a capture link with `secret-capture-request`. Curia asks the principal before every checkout; a card field resolves only under that per-checkout grant ([ADR-060](../adr/060-card-use-needs-per-checkout-confirmation.md)).

### Running tiers on AWS Bedrock

Bedrock is an additive provider (ADR-041). Nothing changes for a deployment without AWS
credentials. The installers set it up when you choose AWS Bedrock as the model provider (#2749).
By hand: seed the two vault secrets, set `AWS_REGION` in `.env`, and map a
tier in **`config/local.yaml`** — not `default.yaml`, which would change the default for
every deployment:

```yaml
# config/local.yaml
model_routing:
  tiers:
    standard:
      model: global.anthropic.claude-sonnet-4-6
```

Model ids are Bedrock **inference-profile** ids: the `bedrock-runtime` endpoint rejects a
bare model id for these models. `global.` may route outside your region; `us.` / `eu.` keep
requests inside that geography (data residency). Registered today: Claude Sonnet 4.6
(`<prefix>.anthropic.claude-sonnet-4-6`) and Claude Haiku 4.5
(`<prefix>.anthropic.claude-haiku-4-5-20251001-v1:0`) for `global`, `us` and `eu`. A tier
mapped to a Bedrock model with no Bedrock credentials fails the boot validation.

Before routing the coordinator's tiers to a Bedrock model, run
`pnpm run smoke:bedrock-tools -- --model <profile id>`. It sends a production-shaped load
(10K+ token prompt, 40+ tools) several times and fails unless every run makes a real tool
call, because some models narrate the call as text under that load and nothing else notices.
It needs the AWS vault secrets and a reachable database.

Limits: the Bedrock provider has no `stream()`, so the model behind the voice channel
(`channels.voice.model`, or the `fast` tier when unset) must not be a Bedrock model. It emits no
prompt-cache checkpoints. The IAM user needs `bedrock:InvokeModel` on the chosen profile, and
Anthropic models are billed through AWS Marketplace, which can need an extra subscription
permission on first use.

---

## Environment variables (`.env`)

Environment variables control bootstrap values and deployment-specific config that must
not be committed. Application secrets are **not** set here — they live in the vault (see
[Secrets](#secrets) above). A full list with descriptions lives in `.env.example` at the
repo root.

The **Stored in** column shows where each value lives: `.env` for the bootstrap and
non-secret config that must be on the host before the vault opens, or **vault** for
secrets that resolve from the encrypted store ([ADR-021](../adr/021-vault-only-secret-resolution.md)).
Vault secrets are listed by their env-var name because that's the name you pass when
seeding (`VAR=value pnpm run seed-vault`); they are read from the vault at runtime, not
from `.env`.

| Variable | Required | Stored in | Description |
|---|---|---|---|
| `SECRET_ENCRYPTION_KEY` | Yes | `.env` | AES-256-GCM key for the secrets vault. Generate with `openssl rand -base64 32`. Changing this without running `scripts/rotate-secret-key.ts` makes stored secrets unreadable. |
| `DATABASE_URL` | Yes | `.env` | Postgres connection string (also reads the vault that hosts the secrets) |
| `DB_USER` / `DB_PASSWORD` | Yes | `.env` | Postgres credentials |
| `TIMEZONE` | Yes | `.env` | IANA timezone (e.g. `America/Toronto`) |
| `CURIA_ASSISTANT_NAME` | Optional | `.env` | The assistant's first name for a provisioned install. Setup's "Curia's name" step proposes it instead of an LLM-suggested name. One word, letters only; otherwise it is logged and ignored. |
| `ANTHROPIC_API_KEY` | Yes¹ | vault | Powers the agents on the default tiers. ¹ No provider is mandatory: boot requires a credential only for each provider a tier is actually mapped to, and fails naming the tier, model and provider if one is missing. |
| `API_TOKEN` | Yes | vault | Authenticates HTTP API requests |
| `WEB_APP_BOOTSTRAP_SECRET` | Yes | vault | Web app login secret |
| `OPENAI_API_KEY` | Optional | vault | Used by `image-generate`. Never read for embeddings: OpenAI embeddings take their key from `embedding_api_key`. See [Embedding source](#embedding-source). |
| `EMBEDDING_BASE_URL` | Optional | `.env` | Base URL of an OpenAI-compatible `/embeddings` server (llama.cpp, Ollama, vLLM, OpenAI at `https://api.openai.com/v1`), e.g. `http://localhost:8080/v1`. Unset means the bundled in-process model (ADR-065). |
| `EMBEDDING_MODEL` | With `EMBEDDING_BASE_URL` | `.env` | Model name sent to the embedding server, and the key of its profile. Required when `EMBEDDING_BASE_URL` is set: without it entity memory stays off. With no base URL, leave it unset (the bundled model) or set `all-MiniLM-L6-v2` to switch a graph holding another model's vectors to the bundled model. A model with no profile leaves entity memory off; see [`embedding.profiles`](#embeddingprofiles). |
| `EMBEDDING_API_KEY` | Optional | vault | Vault key `embedding_api_key`. Sent as a Bearer token to `EMBEDDING_BASE_URL` when the server checks one, OpenAI included. |
| `EMBEDDING_MODEL_DIR` | Optional | `.env` | Directory holding the bundled model's files. Default `models/embedding/all-MiniLM-L6-v2`, relative to the working directory (`pnpm fetch:embedder` fills it). Must be readable at boot; nothing is fetched. |
| `OPENROUTER_API_KEY` | Optional | vault | Enables multi-model routing via OpenRouter (Gemini Flash, DeepSeek V3, GPT-4o). When set, tiers can map to OpenRouter-hosted models. |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | Optional | vault | Vault keys `aws_access_key_id` / `aws_secret_access_key`. With `AWS_REGION`, registers the Bedrock provider so tiers can map to Bedrock-hosted Claude models. A partial set logs a warning and leaves Bedrock off. |
| `AWS_REGION` | Optional | `.env` | Bedrock region (e.g. `ca-central-1`). Required for Bedrock to register. |
| `AWS_BEDROCK_TIMEOUT` | Optional | `.env` | Per-call Bedrock timeout in seconds (default `120`). |
| `NYLAS_API_KEY` | Tier 2 | vault | Shared Nylas app key for the email channel. Per-account grants are managed in the console (Settings → Channels → Email) and stored in the vault at `channel.email.<name>.nylas_grant_id`. |
| `NYLAS_REGION` | Optional | `.env` | Fallback for the Nylas data-center region, `us` (default) or `eu`; selects the Nylas API host. The vault setting `channel.email.nylas_region` (set by the console's email sign-in setup) wins over it. Any other value is logged and ignored. |
| `SIGNAL_PHONE_NUMBER` | Tier 3 | vault | Enables Signal channel |
| `TAVILY_API_KEY` | Optional | vault | Raises `web-search` limits; without it search runs keyless (#2445). Provision `tavily_api_key` via the console (Settings → Tools → web) or the setup assistant's link; the env var is a fallback only and should be unset in production. |
| `SIGNAL_VOICE_CALLS_ENABLED` | Optional | `.env` | Enables inbound Signal voice calls (default `false`). Requires the Signal channel, the fully configured Voice channel (LiveKit plus speech-to-text and text-to-speech, cloud or local), `SIGNAL_PULSE_SOCKET_PATH`, and deploy-side infrastructure (signal-cli ≥ 0.14.7, `signal-call-tunnel`, PulseAudio in the signal-cli container). Missing prerequisites log a warning at boot and leave the bridge unstarted. See [voice-setup.md](voice-setup.md#signal-calls-experimental). |
| `SIGNAL_PULSE_SOCKET_PATH` | Optional | `.env` | Path to the PulseAudio socket shared out of the signal-cli container (production compose: `/var/run/pulse-shared/native`). Required for Signal voice calls; also what the `signal_voice` health probe connects to. |
| `SIGNAL_VOICE_MAX_CALL_SECONDS` | Optional | `.env` | Per-call duration cap in seconds for anyone but the principal (default `1800`). The caller hears a warning about two minutes before it hangs up. |
| `SIGNAL_VOICE_PRINCIPAL_MAX_CALL_SECONDS` | Optional | `.env` | The principal's per-call cap in seconds (default `7200`; `0` for none). It is long rather than unlimited because the bridge takes one call at a time, so a line left open would refuse later calls. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Optional | `.env` | Path to service account JSON for Google Drive |
| `CURIA_TEMPFILE_DIR` | Optional | `.env` | Base directory under which the `file-parse` skill resolves `temp_file_url` inputs. The skill rejects paths that escape this directory. Defaults to the OS temp dir when unset. |

See [setup.md](setup.md) for a step-by-step walkthrough of setting these up.

---

## Rotating the secrets vault key

`SECRET_ENCRYPTION_KEY` encrypts all stored secrets. To rotate it:

1. Generate a new key: `openssl rand -base64 32`
2. Re-encrypt existing rows (single transaction, safe to rerun):
   ```bash
   SECRET_ENCRYPTION_KEY_OLD="$CURRENT_KEY" \
   SECRET_ENCRYPTION_KEY_NEW="$NEW_KEY" \
   DATABASE_URL="$DATABASE_URL" \
   pnpm exec tsx scripts/rotate-secret-key.ts
   ```
3. Set `SECRET_ENCRYPTION_KEY` to the new value in `.env`.
4. Restart the app.

If the process is interrupted, the transaction rolls back — the old key still
decrypts everything. Rerun to retry.
