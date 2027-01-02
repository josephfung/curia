# 08 — Operations

## Configuration

### Layered YAML Config

```
config/
  default.yaml        # base config (checked into git)
  local.yaml          # local overrides (gitignored)
  production.yaml     # production overrides (gitignored or in ceo-deploy)
```

Config is merged in order: `default.yaml` ← `local.yaml` or `production.yaml` (based on `NODE_ENV`). Later files override earlier ones.

### Secret References

Secrets are never stored in config files. Application secrets resolve from the **encrypted
vault** (vault-first; see [spec 03 — Secrets Access](03-tools-and-execution.md#secrets-access)
and ADR-020/021). Only four bootstrap values live in `.env`, because they are needed to reach
and unlock the vault itself: `DATABASE_URL`, `SECRET_ENCRYPTION_KEY`, `DB_USER`, `DB_PASSWORD`.
(Alongside these, `.env` also holds non-secret operational config such as `HTTP_PORT`,
`POSTGRES_PORT`, `NYLAS_POLL_INTERVAL_MS`, `TIMEZONE`, the Google OAuth client settings,
the embedding endpoint (`EMBEDDING_BASE_URL` / `EMBEDDING_MODEL`; leave both unset for the
bundled in-process model, ADR-065), the LiveKit and Compose-profile settings the installer
writes, and `CURIA_ASSISTANT_NAME`, a preset first name the Setup page proposes instead of an
LLM suggestion (#2888).
The principal's email is not env config — it lives in the contacts store, resolved via
`system_role = 'principal'`, since #1049.)

Config files may still reference an env var via interpolation where the value is genuinely an
environment value rather than a secret:

```yaml
channels:
  signal:
    phone_number: ${SIGNAL_PHONE_NUMBER}
```

> **Note:** A value like `signal_phone_number` is a *secret* and is read from the vault at
> runtime. The env-var form is a bootstrap fallback / seeding affordance, not the primary
> resolution path.

**Seeding the vault:** `pnpm run setup` seeds the vault automatically after migrations on a fresh
install. To add or update a single secret later, supply it as a transient env var and run the
seeder: `VAR=value pnpm run seed-vault` (e.g. `NYLAS_API_KEY=nyk_... pnpm run seed-vault`).
`setup.sh` runs the seeder with `SEED_VAULT_VERIFY=1`, which aborts the install if a required
secret did not land. To rotate the encryption key, re-encrypt every row with
`SECRET_ENCRYPTION_KEY_OLD=<b64> SECRET_ENCRYPTION_KEY_NEW=<b64> DATABASE_URL=<url> pnpm exec tsx scripts/rotate-secret-key.ts`.

### Config Validation

The merged config is validated against a TypeScript-derived JSON Schema at startup. Missing required fields, unknown properties, and type mismatches produce clear error messages and prevent startup.

---

## Onboarding (New Instance Setup)

Setting up a new Curia deployment requires configuring channels, skills, and their secrets (API keys, OAuth tokens, Nylas credentials).

There is no `curia setup` CLI; an earlier draft of this spec described one. A new install is
set up in two phases, specified in [spec 18 — Onboarding](18-onboarding.md):

- **Setup** (the operator): `install.sh` (or `pnpm run setup` from source) brings up the stack,
  then the console's Setup page (`/setup`) takes the principal, Curia's identity, channels and
  business apps, stores credentials in the vault, and ends at Start onboarding. The
  `setup-status` skill and `GET /api/setup/checklist` report what is left.
- **Onboarding** (the principal): Curia invites the principal to a first conversation.

---

## Deployment

### Local Development

```bash
docker compose up
```

Starts Postgres (with pgvector) + the framework. Config from `default.yaml` + `local.yaml`. Hot-reload in dev mode (restart on file change via `tsx --watch`).

### Self-Host (Published Images)

Each Curia release is published as signed, multi-arch container images to the GitHub Container
Registry, so operators can run a released Curia with no source checkout and no Node/pnpm/openssl
toolchain on the host — Docker (with the Compose plugin) and `curl` are the only requirements.

**Published images** (`.github/workflows/docker-publish.yml`):

- `ghcr.io/josephfung/curia` — the app image (built from `Dockerfile`).
- `ghcr.io/josephfung/curia-postgres` — Postgres 16 with pgvector + pgAudit and the
  init SQL baked in (built from `docker/postgres.Dockerfile`), so the hardened DB is
  source-free and unified with dev/prod.
- `ghcr.io/josephfung/curia-browser` — Chromium for the `web-browser` skill
  (`docker/browser.Dockerfile`), tagged like the app image so its Chromium matches the app's
  Patchright driver.
- `ghcr.io/josephfung/curia-speech` — the local speech service (`docker/speech/Dockerfile`:
  streaming and batch speech-to-text, Pocket or Kokoro text-to-speech; CPU-only PyTorch), tagged like
  the app image. A push to `main` that does not touch `docker/speech/` skips it.

All four images are built for `linux/amd64` + `linux/arm64` and signed with **cosign**
(keyless, via GitHub OIDC — no long-lived signing key). Each platform builds on a
runner of its own architecture and is pushed untagged; the tags are written once every
platform of the image is in, so a tag never names an image missing one. Tagging:

- **Push to `main`** → `:edge` on every image (for dogfood use).
- **Release published** → the app, browser and speech images get `vX.Y.Z`, `vX.Y`, and `latest`; the DB image gets
  `pg16` and `latest` (versioned by Postgres major, not app semver).
- **Manual dispatch** with a `tag` input → that release's source is rebuilt and pushed
  under its semver tags **only**. `edge`, `latest`, and `pg16` are floating "newest"
  pointers, and a re-publish names an arbitrary older tag, so a dispatch never moves
  them — doing so shipped old code past migrations that had already run (#1715). A
  dispatch with **no** `tag`, launched from `main`, behaves exactly like a push to
  `main`; from any other branch it is refused (see *Re-publishing a release by hand*
  below).
- The tag being built is resolved once (in the `resolve` job) and validated against
  strict semver before checkout, and every downstream tag decision keys off that rather
  than off `github.ref`, which on a dispatch names the launch branch and not the built
  source (mirrors `release.yml`).
- `metadata-action` runs with **`flavor: latest=false`**, so `latest` is only ever
  written by the `type=raw` rule above. Its default is `latest=auto`, under which any
  non-prerelease semver it resolves adds `latest` regardless of that rule's `enable=`.
  Combined with the explicit `value=` added in #1715, that silently moved `latest` onto
  a dispatched re-publish of an old release — found by an actual dispatch, since every
  expression in the workflow was correct and the offending default was not in the file
  at all (#1718).

**Re-publishing a release by hand.** There are two ways to name the tag, and they are
equivalent — `resolve` normalises both to one publish target (#1718):

1. Leave "Use workflow from" on `main` and type the tag into the `tag` input.
2. Select the tag itself in the "Use workflow from" dropdown and leave `tag` empty.

**Prefer (1).** The dropdown also chooses which *version of the workflow file* runs, so
(2) re-publishes an old release using that release's copy of `docker-publish.yml`,
missing every fix landed since — the wrong direction on an incident-response path.

`resolve` refuses anything outside those two shapes, rather than publishing on a guess:

- both boxes filled with **different** tags — ambiguous;
- a `tag` input dispatched from a **branch other than `main`** — it would publish a real
  release image while running that branch's unreviewed copy of the workflow, and the
  branch most likely to be selected is one editing that very file;
- a **bare dispatch from a branch other than `main`** — `edge` may only ever mean main and
  no tag was named, so the run has nothing it could publish. This was previously a green
  run that skipped both images with a notice, which is a publish workflow reporting
  success having published nothing (#1718).

A rejection fails `resolve` and leaves `build` *skipped*, so no publish-failure issue is
filed — an operator mis-click is a typo, not an incident.

Concurrency groups keep a release in its own namespace. A release publishes `latest` and
`pg16`; a re-publish of that same tag deliberately does not. With `cancel-in-progress`,
sharing a group would let an impatient re-publish cancel the release build still in
flight and strand the floating pointers on the previous version, with no alert —
`notify-failure` excludes cancellation. Only a run publishing a superset may cancel one
publishing a subset.

**`install.sh` — the supported self-host path** (`install.sh`, download-then-run; it uses
interactive `read` prompts, so `curl … | bash` does not work). The script:

1. Verifies prereqs (Docker daemon, Compose plugin, `curl`) — no Node/pnpm/openssl.
2. Fetches the compose bundle next to itself, skipping files already present:
   `docker-compose.yml`, `docker-compose.tls.yml`, `.env.example`, `deploy/Caddyfile`,
   and `scripts/setup-common.sh` (shared helpers). A `setup-common.sh` left by an older
   release, missing helpers this installer needs, is replaced (#2357). Local speech needs
   8 GB of Docker memory: a fresh install on a smaller host stops before writing anything,
   unless run with `--allow-small-host` (`CURIA_ALLOW_SMALL_HOST=1`), which installs with
   local speech off and cloud speech to configure in Setup (#2470).
3. Creates `.env` from the example and **generates secrets** for placeholder values
   (`DB_PASSWORD`, `SECRET_ENCRYPTION_KEY`; an existing real DB password or encryption
   key is preserved, never rotated). The example's `your-db-password` counts as a
   placeholder unless this project's Postgres volume already exists, initialised with
   it (#2357). `api_token` and the web-app bootstrap secret are
   generated too but passed only as transient env vars — never written to `.env`.
4. Asks which **model provider** to use: Anthropic (the default), OpenRouter or AWS
   Bedrock (#2749). Prompts for its credentials (format-validated, 3 retries; passed
   transiently) and, for OpenRouter or Bedrock, the tier and judge models, which it
   writes to `config/local.yaml` (mounted into the container). Bedrock's region goes
   in `.env`, and a Bedrock install leaves voice off. Vault-seed checks the provider's
   keys landed (`SEED_VAULT_REQUIRE`).
5. Prompts for **deployment topology** ("How will people reach Curia?"): the principal's
   domain with HTTPS set up by the installer (Caddy + Let's Encrypt; the recommended
   default), the domain behind HTTPS the operator already runs (Curia on `:3000`; the
   installer asks for the public address and sets `APP_ORIGIN`), or just this computer
   (HTTP on `:3000`, no phone app). The HTTPS choice requires a `DOMAIN` and sets
   `COMPOSE_FILE=docker-compose.yml:docker-compose.tls.yml` durably in `.env` so the
   overlay is applied on every subsequent `docker compose`; it and the local choice bind
   `:3000` to loopback (`HTTP_BIND=127.0.0.1`). Then, except on Bedrock, it turns
   **voice** on (#2357): the `voice` profile, a shipped LiveKit config with generated
   keys (`LIVEKIT_COMMAND`, `LIVEKIT_KEYS`), and the Voice channel's URL and keys seeded
   into the vault to match. A public install refuses LiveKit's `--dev` credentials. The
   `speech` profile is turned on with any provider, unless the small-host override
   turned it off, and both speech providers are then seeded as local.
6. Starts Postgres, then runs **migrations and vault-seed *inside* the pulled image**
   via `docker compose run --rm curia ./node_modules/.bin/tsx …` (tsx invoked directly —
   the runtime image deliberately ships no corepack/pnpm). Vault-seed runs with
   `SEED_VAULT_VERIFY=1`, so a partial seed fails loudly instead of booting a
   half-configured instance.
7. Brings the full stack up, waits for `/api/health`, writes a `SETUP_COMPLETE` marker
   to `.env`, and **prints a summary box** with the bootstrap secret the operator uses
   to sign in.

Re-running against a completed install (detected via the `SETUP_COMPLETE` marker) takes a
non-rotating upgrade path: no secrets are regenerated, migrations re-apply idempotently,
and vault-seed runs verify-only.

The **optional Caddy TLS overlay** (`docker-compose.tls.yml`) adds a `caddy:2-alpine`
service that terminates HTTPS with automatic Let's Encrypt certificates, reading `DOMAIN`
from `.env` and the `deploy/Caddyfile`. TLS matters because Curia auth (bootstrap secret,
API token, session cookies) must not cross the wire in cleartext on a public host.

### Runtime

- Config merges `default.yaml` + `production.yaml` + env vars from `.env`, selected by `NODE_ENV`.
- **Node 26 (Active LTS).** Both the Dockerfile build and runtime stages use `node:26-slim` (digest-pinned). Node no longer bundles corepack, so each stage installs it from a hash-pinned registry tarball. The runtime stage deletes the bundled npm — corepack/pnpm handle installs and tsx runs the app.
- **Non-root execution** — the image runs as a dedicated `curia` user, not root. The Dockerfile creates the user in the build stage and pre-creates any directories the process needs at runtime (e.g., `/tmp/.google_workspace_mcp`).
- MCP servers run as separate containers where needed.
- HTTPS is terminated by the Caddy TLS overlay (see *Self-Host* above).

### Docker Compose Structure

`docker-compose.yml` references the **published GHCR images by default** (no `build:`), so an
operator pulls rather than builds. Developers restore local source builds by layering
`docker-compose.dev.yml` (which re-adds `build:` for both services); `pnpm run setup` does this
automatically.

```yaml
services:
  postgres:
    # Published pgvector + pgAudit image (init SQL baked in)
    image: ghcr.io/josephfung/curia-postgres:${CURIA_POSTGRES_TAG:-pg16}
    volumes:
      - pgdata:/var/lib/postgresql/data
    environment:
      POSTGRES_DB: curia
      POSTGRES_USER: ${DB_USER}
      POSTGRES_PASSWORD: ${DB_PASSWORD}
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${DB_USER}"]
      interval: 5s

  curia:
    # Published app image (developers override with docker-compose.dev.yml → build: .)
    image: ghcr.io/josephfung/curia:${CURIA_IMAGE_TAG:-latest}
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://${DB_USER}:${DB_PASSWORD}@postgres:5432/curia
      NODE_ENV: ${NODE_ENV:-development}
    env_file: .env
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:3000/api/health"]
      interval: 30s

volumes:
  pgdata:
```

The optional `docker-compose.tls.yml` overlay adds a `caddy` service for automatic HTTPS
(see *Self-Host* above), selected durably via `COMPOSE_FILE` in `.env`.

The base compose also includes an independent `livekit` service for the Voice
channel behind the Compose `voice` profile (`docker compose --profile voice up`).
Plain `docker compose up` does not start it. Curia does not depend on it at
container startup; `install.sh` adds the profile to `COMPOSE_PROFILES` in `.env` on a
fresh install (see *Self-Host* above), and an upgrade leaves it as it was.

The rest of the shipped file, abridged above:

- **`speech` profile** — `speech-models` downloads the local speech models into a volume
  on first start, then exits; `speech` serves them on port 8701 on an `internal` network
  only Curia joins (no egress, no published port), read-only and with all capabilities
  dropped. Curia reaches it at `SPEECH_SERVICE_URL`. A fresh install turns the profile on;
  an upgrade leaves local speech off until the operator adds it.
- **`browser`** — Chromium for `web-browser`, on its own network with Curia only, with no
  `env_file` (page code never sees Curia's secrets) and no route to Postgres.
- **`config/local.yaml`** is bind-mounted read-only into the `curia` container (#2749). The
  installers create it and write the chosen provider's models into it; it must exist, or
  the container does not start.

---

## Health & Monitoring

### Health Endpoint

`GET /api/health` (unauthenticated, rate-limited to 60 req/min) returns a three-state status with per-check detail:

```json
{
  "status": "ok",
  "uptime_s": 3812,
  "started_at": "2026-11-20T14:02:11.204Z",
  "checks": {
    "db": "ok",
    "bus": "ok",
    "signal": "ok",
    "email": "ok",
    "browser": "skipped",
    "mcp": { "google_workspace": "ok" },
    "nylas_calendar": "ok",
    "slack": "skipped",
    "sms": "skipped",
    "voice": "skipped",
    "signal_voice": "skipped",
    "scheduler": "ok",
    "principal_mailbox_triage": "ok",
    "knowledge_graph": "ok",
    "speech": "skipped"
  }
}
```

An optional top-level `details` object carries machine-readable reasons beside `checks`. `knowledge_graph` and `speech` use it. `details.speech` carries the local speech service's download phase and progress. `checks.knowledge_graph` is `fail` when entity memory is off, and `details.knowledge_graph` says why (`reembed_in_progress`, `model_mismatch`, `bundled_weights_missing`, `weights_changed` and others). Two reasons accompany an `ok` check: `weights_shifted` and `drift_unchecked`. Both fields are additive ([ADR-065](../adr/065-bundled-in-process-embedding-model.md)). The console renders the `knowledge_graph` pill but not the reason text. The full reason list is in [../dev/health-monitoring.md](../dev/health-monitoring.md#knowledge_graph-reasons).

A top-level `resources` object reports memory (used, limit, OOM kills) and event-loop lag as figures only; they never change `status` (#2270).

`status` is one of:
- `ok` (HTTP 200) — all enabled checks pass.
- `degraded` (HTTP 200) — a *non-critical* service is down (everything except `db` and `bus`). A dead Signal socket should not page as a full outage when email still works.
- `down` (HTTP 503) — a *critical* service is unreachable (`db` or `bus`); Curia cannot function.

**Probes assert a response, not an object's existence (#1762).** Holding a reference to a service proves nothing about a process running elsewhere. `browser` does a bounded `cookies()` round-trip against Chrome (a synchronous `isConnected()` reads cached transport state, so a wedged-but-connected renderer would still report true); `signal_voice` **connects** to the shared PulseAudio socket rather than stat'ing it — during curia-deploy#221 a dead daemon left a socket inode behind and `/api/health` reported everything green for hours while Signal calls carried no audio (#1760). `mcp` liveness uses `ping()`, not `listTools()`: the latter recompiled the MCP SDK's Ajv validators on every 30s healthcheck and leaked ~145 MB/hr into an OOM restart loop (#1663). The remaining shallow probes are called out in [spec 04's Known Deficiencies](04-channels.md#known-deficiencies).

A `skipped` check means its underlying service is not configured (e.g. Signal disabled) and never affects the overall status. Docker HEALTHCHECK and Caddy upstream health both use this endpoint.

A daily credential **canary** job complements the endpoint: it validates each enabled LLM tier, credential, and external dependency, then pings configured heartbeat URLs on success (a missed ping pages the monitoring service). The LLM tier canaries read the most recent recorded call outcome rather than making a billed probe. See [../dev/health-monitoring.md](../dev/health-monitoring.md) for the full check list, status semantics, and uptime-monitor setup.

### Hang Watchdog

Every monitor above runs on the main event loop and freezes with it, and Docker's restart policy ignores an `unhealthy` container. So a worker thread (`src/monitoring/hang-watchdog.ts`, #2270) watches a counter the main thread bumps each second, and after `watchdog.hangThresholdMs` (default 60s) without movement it writes a hang record and sends the process `SIGKILL`. Failing to write the record, or taking over 2s to, does not stop the kill. Time the watchdog itself was not running (a suspended host, a paused container) does not count.

Recovery needs a supervisor. In the image, PID 1 is `tsx` with Curia as its child, and `tsx` exits when its child is killed, so `restart: unless-stopped` applies; `tests/docker/test-hang-watchdog.sh` checks that in CI. The next boot finds the record and sends the operator one `hang_restart` notice. The watchdog looks only at the counter, never at health status. Operator guide: [../dev/health-monitoring.md](../dev/health-monitoring.md#automatic-restart-after-a-hang).

### Operator Notices

Technical alerts go to the **operator**, the person who set Curia up, not to the executive ([ADR-068](../adr/068-operator-notices.md), #2710). When the operator sets Curia up for someone else, Setup's first step links their name and email to a contact and stores the reference in the `operator` setting (the settings store, [ADR-067](../adr/067-typed-key-value-settings-store.md)); an install that still holds the old name-and-email value is linked once at boot. The console's Settings → System → Operator page shows, changes or clears it with an explicit Save, and lists its change history. The operator can message Curia: the coordinator knows them and can bring in diagnostics, and replies to them alone get the principal's private-audience treatment (ADR-068's 2026-12-12 amendment). Each notification type has one audience, fixed in `NOTIFICATION_AUDIENCES` (`src/notifications/audience.ts`): suspended and recovered scheduled jobs, a database outage, a restart after a hang, mailbox outages, blocked mailbox sign-ins and the onboarding failure notices (a deep dive that failed, a greeting nobody answered, and others) go to the operator; the principal's own mailbox outage also tells the principal, with the reconnect link. With no operator set, operator notices go to the principal. Notices are one-way email through `OutboundGateway.sendNotification()`, bypassing the LLM; they carry ids, counts and error classes, not principal content, and create no contact. An operator notice skips the audience-leak judge (`skipped_operator_notice`), which had blocked them for describing Curia's own status (#2885). A notice with no address, one the bus refuses, or one no adapter can deliver yet is logged (at `error`; `warn` when no adapter is up) and audited as `outbound.notification_undelivered` ([spec 06](06-audit-and-security.md#notable-audit-events)). A notice that is published but then blocked or fails at the email adapter is logged at `error` only, with no audit row.

### Structured Logging

All logging via pino (structured JSON):

```json
{
  "level": 30,
  "time": 1711300000000,
  "msg": "Agent task completed",
  "agent": "expense-tracker",
  "task_id": "abc-123",
  "duration_ms": 1250,
  "tokens": { "input": 1500, "output": 300 },
  "cost_usd": 0.003
}
```

**Log levels:**
- `error` — failures requiring attention
- `warn` — degraded but operational (channel reconnecting, budget nearing limit)
- `info` — lifecycle events (task started, task completed, channel connected)
- `debug` — detailed execution (LLM calls, skill invocations) — disabled in production by default

**No `console.log`** in backend code (`src/`, `tests/`). Enforced by the `no-console` lint rule.

The browser apps under `apps/` are exempt: pino is a Node logger with no browser equivalent
to mandate, so `no-console` is deliberately not set on their `eslint.config.js` block.

### Container Logs

Each service writes to stdout and stderr, which Docker keeps on the host, outside every volume.
Every service in `docker-compose.yml` and `docker-compose.tls.yml` uses the `json-file` driver with
`max-size: 10m` and `max-file: 5`, so a service holds at most 50 MB (#2692).
`tests/unit/deploy/compose-logging.test.ts` fails if a service ships without the limit.

**Logs do not survive a recreate, by design.** A restart or a crash loop keeps the container and its
logs; an upgrade or a config change recreates it and drops them. The history to investigate from is
`audit_log`. Two ways to keep container logs longer were rejected:

- **A log volume** stores a second copy of personal data at rest, for little gain over `audit_log`.
- **A collector sidecar** does the same and adds a component to run.

**pgAudit** logs writes and DDL to the postgres container's log (`pgaudit.log=write,ddl`, session
logging only) with `pgaudit.log_parameter=off`. Statement text with `$1` placeholders shows which
role wrote to which table. With parameters on, it copied the plaintext LLM call archive and other
content into the host log, outside the backups and the archive's 90-day purge, and made up about 98%
of the log's volume. Tampering with `audit_log` is caught by its hash chain and immutable trigger, not
pgAudit; [spec 10](10-audit-log-hardening.md) says what those do and do not detect.

### Text Index Repair

Postgres sorts text with the operating system's rules and stores that order in btree indexes. A
postgres image on a newer Debian release can change the rules, and lookups through an old index
then miss rows. At boot, before migrations, `src/db/collation-repair.ts` compares the collation
version recorded for the database with the system's (#3054). When they differ, it rebuilds every
index sorted by the default collation, then records the new version. `install.sh` runs the same
repair before its migrations, through `scripts/repair-collation.ts`.

The new version is recorded only after every rebuild succeeds, so an interrupted or failed repair
runs again on the next boot. A failure does not stop Curia: the log names the index, and the
`db_collation` health check fails until the repair succeeds. A unique index that holds duplicates
needs an operator to remove them first.

`docker/postgres.Dockerfile` names the Debian release in its base image tag, so a routine digest
bump cannot change the sort rules.

### Graceful Shutdown

On SIGTERM/SIGINT:
1. Stop accepting new inbound messages
2. Wait for in-flight agent tasks to complete (up to 30s timeout)
3. Disconnect channel adapters
4. Close database connections
5. Exit

This ensures Docker stop and process managers don't lose in-flight work.

The HTTP server's close waits for open requests, and a server-sent-events stream never ends by itself, so the HTTP adapter first ends every open console chat and Ant Farm stream (`closeAllStreams`, #2358). An open console tab, or one that has stopped reading, no longer holds up a restart; the browser's `EventSource` reconnects to the new process.

### System Page & Operator Restart

The console's **Settings → System → About** page (`/system/about`; #1765 made System its own page, and #2341 gave it a sub-nav with About, Devices and Retention) is the read-only
environment snapshot plus the one operator write the console offers.

- **`GET /api/system`** returns a non-secret boot snapshot: app version, Node runtime version,
  timezone, `bootedAt` (which powers the uptime display), and the capability-tier → model
  routing map (ADR-014). It deliberately excludes API keys, the database URL, and vault
  contents.
- **`POST /api/system/restart`** triggers the *same* graceful-shutdown path SIGTERM takes
  (above) and returns `202 { restarting: true }`. Docker's `restart: unless-stopped` brings the
  process back — **no Docker socket is mounted**, so this is a process restart, not container
  orchestration.
- **Auth** is session-cookie / bootstrap-secret only. `/api/system` sits on the bearer-bypass
  list, so `assertSecret` is the gate.
- **Cooldown: 3 restarts per 5 minutes.** An in-process Fastify rate limiter is not enough,
  because the thing being rate-limited destroys the process holding the counter. The durable
  half counts `system.restart` rows in `audit_log` within the window, so the cooldown survives
  the restart it is limiting. If that count cannot be read, or the audit event cannot be
  published, the process is **not** restarted — the restart is refused rather than performed
  unrecorded.
- **`system.restart`** is written to `audit_log` before the shutdown is scheduled, so an
  operator-initiated restart is always distinguishable from a crash or a deploy.
- The console's post-restart poll of `GET /api/system` has a 90s ceiling, so a process that
  never comes back surfaces as a failure instead of spinning forever.

### Web Console Chat API

As of v0.35.0, `POST /api/kg/chat/messages` acknowledges with `202 { conversationId }` immediately after publishing the inbound message, rather than blocking on a synchronous wait for the agent's reply. The reply and intermediate progress events stream back over the existing `GET /api/kg/chat/stream` SSE endpoint. This removes the old 120s synchronous wait, so long agent tasks (browser automation, multi-agent delegation chains, research) no longer hit a gateway timeout. Rate-limited chat requests return `429`.

The console chat routes later moved off `/api/kg/chat/*` to `/api/chat/*` (#872, unreleased as of this writing). Ack-and-stream behaviour is unchanged; only the paths differ. One-release 308 aliases keep stale console tabs working across that cut.

---

## CI Security Scanning

Automated security scanning runs on every pull request and on a weekly schedule:

- **Trivy** — filesystem scan (npm dependencies and leaked secrets) runs on every PR and push to main. Docker image scan runs on a weekly schedule only (building the image on every PR is too slow). Results are uploaded as SARIF to GitHub's Security tab.
- **Semgrep CE** — pattern-based SAST for JavaScript/TypeScript. Initial triage suppressed 28 false positives; ongoing results appear in the Security tab.
- **CodeQL** — weekly JS/TS semantic analysis.
- **Gitleaks** — blocks merge if hardcoded secrets are detected in the diff.
- **OpenSSF Scorecard** — `.github/workflows/scorecard.yml` runs weekly and on push. It publishes SARIF to GitHub's Security tab and to securityscorecards.dev, and the score is surfaced via an OpenSSF badge in the README.
- **SBOM + DAST** — `sbom.yml` generates a dependency SBOM, and `dast.yml` runs an OWASP ZAP passive scan against the booted HTTP API. Together with the on-demand Docker image scan, a fresh CodeQL pass, and Scorecard, these form the pre-release security gate run against `main` before cutting a release (`docker-publish.yml` also emits provenance + an SBOM per published image).

### Supply-Chain Hardening

- **SHA-pinned GitHub Actions** — every action in every workflow is pinned to a full 40-character commit SHA (not a floating tag). Dependabot keeps these pins current.
- **Least-privilege `GITHUB_TOKEN`** — token permissions are scoped at the job level rather than granted broadly at the workflow level.
- **SHA-pinned Docker base images** — base images in the Dockerfile are pinned by SHA-256 digest, and the `docker` ecosystem is enabled in Dependabot so digest bumps are proposed automatically.
- **Grouped Dependabot PRs** — npm minor and patch bumps arrive as one production PR and one dev PR a week (majors stay separate, and `patchright` keeps its own PR), after a 7-day cooldown that security updates skip. The main ruleset makes each PR rebase and pass CI before merge, so one group costs one CI cycle.
- **Hash-locked workspace-mcp** — the Google Workspace MCP server's Python dependencies are a `uv` lockfile with hashes (`scripts/workspace-mcp/`), installed with every hash checked. Dependabot flags CVE fixes, which are recompiled by hand with `uv` (`docs/dev/google-drive.md`), and `workspace-mcp-lock.yml` builds the image on any PR that changes the lock (#2657).

### Branch Protection

The `main` branch requires:
- Pull request review before merge
- Status checks to pass (CI, security scans)

CI (`ci.yml`) runs typecheck, build-and-lint and the test suite as parallel jobs, the tests split into three shards; a final `ci` job is the one required check. The paid behavior gate (the scenario suite's release gate, [docs/dev/behavior-tests.md](../dev/behavior-tests.md)) is not a PR check: `behavior-gate.yml` runs it on `main` every Sunday and on demand, with its own capped OpenRouter key and every external tool stubbed.

---

## Data Retention

A single-user CEO assistant generates ~425 audit log events/day (~850 KB). At this rate, the audit log reaches ~310 MB/year and ~1.5 GB after 5 years. All other tables combined add ~50 MB/year. On a 40 GB VPS disk, this is negligible.

**Strategy:**

- **Years 1-2:** No retention action needed. Let everything grow.
- **When `audit_log` exceeds 1 GB (~3 years):** Partition by month using Postgres declarative partitioning. Archive partitions older than 12 months to compressed JSONL files on disk. Archived data is still queryable via `COPY` or re-import — just not indexed for fast lookup.
- **`working_memory`:** Self-cleaning via TTL expiry. No retention concern.
- **`bullpen_threads` / `bullpen_messages`:** Low volume (~15 MB/year). Keep indefinitely — historical inter-agent discussions have reference value.
- **`kg_nodes` / `kg_edges`:** High-value data that only grows more useful over time. Never auto-delete. The temporal metadata (`confidence`, `decay_class`) handles staleness at the query layer, not the storage layer.
- **`scheduled_jobs`:** Recurring jobs update in place. Completed one-shot jobs can be cleaned up after 90 days (low priority, minimal space).

This is a conscious decision to defer retention infrastructure. The trigger to revisit is `audit_log` exceeding 1 GB, which won't happen before 2029 at current usage patterns.

---

## Database Migrations

Using `node-pg-migrate` with plain SQL migration files in `src/db/migrations/`, numbered
sequentially with a three-digit prefix (`NNN_<description>.sql`). Run `ls src/db/migrations/`
for the authoritative, current list rather than relying on a snapshot here — the set grows
with every schema change (recent examples: `048_add_contact_canonical_attributes.sql`,
`049_promote_agent_tasks_to_tasks.sql`).

> **Prefix uniqueness is load-bearing.** `node-pg-migrate` sorts alphabetically within a
> prefix, so a database that applied two same-numbered files in the other order fails
> `checkOrder` on startup. `tests/unit/db/migration-prefixes.test.ts` fails CI on a duplicate.
> See the migration-numbering note in [CLAUDE.md](../../CLAUDE.md).

Migrations run automatically on startup (before the bus starts accepting events). Failed migrations prevent startup with a clear error.

---

## Project Structure

```
curia/
├── src/
│   ├── bus/                    # Message bus, event types, layer permissions
│   │   ├── bus.ts
│   │   ├── events.ts           # typed event definitions (discriminated union)
│   │   └── permissions.ts      # layer → event authorization map
│   ├── channels/               # Channel adapters
│   │   ├── calendar/
│   │   ├── cli/
│   │   ├── email/
│   │   ├── http/               # HTTP API + console/antfarm routes
│   │   ├── signal/
│   │   ├── slack/
│   │   ├── sms/
│   │   └── voice/              # VoiceRuntime + livekit/ and signal/ transports
│   ├── dispatch/               # Routing, policy enforcement
│   │   ├── router.ts
│   │   └── policy.ts
│   ├── agents/                 # Agent runtime, loader, LLM providers
│   │   ├── runtime.ts          # agent execution engine
│   │   ├── loader.ts           # YAML + handler loading, validation
│   │   ├── context.ts          # context assembly + budget management
│   │   ├── recovery.ts         # error recovery, pattern detection
│   │   └── llm/
│   │       ├── provider.ts     # common interface
│   │       ├── anthropic.ts
│   │       ├── openrouter.ts   # OpenRouter API (Gemini Flash, DeepSeek, GPT-4o)
│   │       ├── model-registry.ts # ModelRegistry — centralized model metadata
│   │       └── ollama.ts
│   ├── execution/              # Skill invocation, MCP client, permission validation
│   │   ├── executor.ts
│   │   ├── mcp-client.ts
│   │   ├── sanitizer.ts       # output sanitization
│   │   └── secrets.ts          # ctx.secret() implementation
│   ├── memory/                 # All memory subsystems
│   │   ├── knowledge-graph.ts
│   │   ├── entity-memory.ts
│   │   ├── working-memory.ts
│   │   ├── bullpen.ts
│   │   ├── embeddings.ts       # pgvector integration
│   │   └── validation.ts       # dedup, contradiction, rate limit gates
│   ├── scheduler/
│   │   └── scheduler.ts
│   ├── audit/
│   │   ├── logger.ts           # write-ahead audit subscriber
│   │   └── redaction.ts        # payload redaction
│   ├── contacts/               # Unified contact ledger, resolution, dedup
│   ├── entity-context/         # Entity context enrichment (spec 11)
│   ├── health/                 # /api/health checks + daily canary
│   ├── registry/               # Tool/skill/agent registry repos + bundle cascade
│   ├── speech/                 # STT/TTS providers (local speech service, Deepgram, Cartesia), voice-note media
│   ├── onboarding/             # Onboarding program and deep dive (spec 18)
│   ├── settings/               # Typed admin settings store (ADR-067)
│   ├── notifications/          # Operator/principal notice routing (ADR-068)
│   ├── db/
│   │   ├── connection.ts
│   │   └── migrations/
│   └── index.ts                # bootstrap & startup orchestrator
├── apps/
│   ├── console/                # React web console
│   └── antfarm/                # Ant Farm audit-log replay UI (spec 21)
├── agents/                     # Agent config files (YAML + optional handlers)
├── skills/                     # Local skill bundles and their tools
├── config/                     # Layered YAML config
├── tests/
│   ├── unit/
│   ├── integration/
│   └── scenarios/              # Paid behavior suite; its release gate is the behavior gate
├── docker/                     # Postgres, browser and speech image sources
├── docker-compose.yml
├── Dockerfile
├── package.json
└── tsconfig.json
```

### Key Files

- `src/index.ts` — Bootstrap orchestrator. Initializes all services in dependency order: DB → migrations → bus → audit → memory → scheduler → execution → agents → channels → dispatch. This is the single place where everything is wired together.
- `src/bus/events.ts` — The event type registry. All event types as a TypeScript discriminated union. This file is the source of truth for what flows through the system.
- `src/bus/permissions.ts` — The layer-to-event authorization map. Defines the hard security boundary.
