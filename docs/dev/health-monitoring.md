# Health Monitoring

Curia exposes a three-state health endpoint and a daily credential canary that feed external uptime monitors. This guide covers setup for operators.

## The `/api/health` endpoint

`GET https://<your-domain>/api/health` — unauthenticated. Rate-limited to 60 req/min.

### Response

```json
{
  "status": "ok | degraded | down",
  "uptime_s": 3812,
  "started_at": "2026-11-20T14:02:11.204Z",
  "checks": {
    "db":        "ok | fail",
    "bus":       "ok | fail",
    "signal":    "ok | fail | skipped",
    "email":     "ok | fail | skipped",
    "browser":   "ok | fail | skipped",
    "mcp":       { "google_workspace": "ok | fail | skipped" },
    "nylas_calendar": "ok | fail | skipped",
    "slack":     "ok | fail | skipped",
    "sms":       "ok | fail | skipped",
    "voice":     "ok | fail | skipped",
    "signal_voice": "ok | fail | skipped",
    "scheduler": "ok | fail",
    "principal_mailbox_triage": "ok | fail | skipped",
    "knowledge_graph": "ok | fail | skipped",
    "speech":    "ok | fail | skipped",
    "db_collation": "ok | fail | skipped"
  },
  "details": {
    "knowledge_graph": "<reason code>",
    "speech": { "ready": false, "phase": "…", "progress": 0.4, "file": "…", "message": "…" }
  },
  "resources": {
    "memory": { "source": "cgroup", "used_bytes": 796917760, "limit_bytes": 2147483648, "oom_kills": 0 },
    "event_loop_lag": { "p99_ms": 2, "max_ms": 41 }
  }
}
```

`details` is optional and appears only when a check has a reason to report. `knowledge_graph`
uses it for a reason code ([below](#knowledge_graph-reasons)), and `speech` for the local
speech service's download progress. It sits outside `checks` so
consumers that render every `checks` entry as a pass/fail pill never see it.

`resources` holds figures, not checks: they never change `status` or send a notice.

- **`memory`** covers Curia's own container, not the browser's. With cgroup v2 (`source: "cgroup"`) it is the kernel's
  `memory.current`, which includes page cache the kernel can reclaim, so it can sit near the limit without trouble;
  `oom_kills` above zero is the sign of real pressure. `limit_bytes` is `null` when the container has no limit. Without a
  cgroup (`source: "process"`) it is the process's RSS, and the other two are `null`.
- **`event_loop_lag`** is how late the main thread ran its timers over the last one to two minutes.

### Status values

| `status` | HTTP | Meaning |
|---|---|---|
| `ok` | 200 | All enabled checks pass |
| `degraded` | 200 | A non-critical service is down — that is, anything except `db` and `bus` |
| `down` | 503 | A critical service is unreachable (db or bus) — Curia cannot function |

`skipped` means a check's underlying service is not configured (e.g. Signal is disabled). Skipped checks never affect the overall status.

### Liveness probes

| Check | Probe | Skipped when |
|---|---|---|
| `signal` | Signal-cli RPC `listGroups()` | Signal client not configured |
| `email` | Last successful Nylas poll within stall window | Email adapter not constructed |
| `slack` | Socket Mode `connected` (with short boot grace) | Slack adapter not constructed (disabled / no tokens) |
| `sms` | Telnyx webhook handler installed | SMS adapter not constructed (disabled / no credentials) |
| `voice` | LiveKit RoomService `listRooms()` on the **management** URL | Voice adapter not constructed (disabled / incomplete credentials) |
| `signal_voice` | **Connects** to the shared PulseAudio socket (2s budget) | No `SIGNAL_PULSE_SOCKET_PATH` — the Signal call bridge was not constructed |
| `browser` | Bounded `cookies()` round-trip against Chrome (3s budget) | Browser service not constructed: an in-process launch failed, or `browser.proxy` and `BROWSER_CDP_URL` are both set (`browser.proxy` cannot reach the container's Chrome, so startup refuses; set `BROWSER_PROXY` on the `browser` service and clear `browser.proxy`, see [configuration](configuration.md)). `fail` when the context is null: stopped, a failed crash-recovery relaunch, or the browser container is not attached (down, restarting, or not yet reconnected) |
| `mcp.<server>` | `ping()` per enabled server (3s budget each, run concurrently) | Server disabled, so never attempted at boot |
| `nylas_calendar` | `listCalendars()` via the principal calendar grant | Calendar not configured |
| `scheduler` | Watchdog: last tick within `schedulerMaxTickS`, with a boot grace window | Never skipped |
| `knowledge_graph` | Whether entity memory (the knowledge graph) is running, as decided at boot, plus the embeddings canary's later drift findings. Not a live probe: there is no runtime toggle, so it changes only at boot or on a canary run | Setup-required mode, where entity memory is not evaluated |
| `speech` | `GET /health` on the local speech service (3s budget). `fail` while the models download, after a load failure, or when the service is unreachable; `details.speech` carries the phase and progress | Required when a speech side is `local`: then it is never skipped (compose always sets a URL). Optional when neither side is `local`: `ok` when `/health` answers 2xx with a JSON body (even mid-download), `skipped` otherwise (no answer, an error status, or a body that isn't JSON), never `fail` |
| `db_collation` | Whether the collation version Postgres recorded for the database matches the system's (2s budget). `fail` means the operating system's sort rules changed and the rebuild of the text indexes at boot did not finish. The boot log names the index; see [Text index repair](../specs/08-operations.md#text-index-repair) | The query fails (`db` reports that) |
| `principal_mailbox_triage` | The inbox heartbeat's own verdict: a successful tick within 45 min, no mailbox whose unread check failed 4 ticks running or whose triage made no progress 4 calls running, and no drain wake suspended by the circuit breaker. The 45 min counts from startup until the first tick succeeds, so for up to 45 min after a restart the check reads `ok` before any tick has run | The heartbeat is not running (no ceo-inbox agent, or setup-required mode) |

**Three separate voice-adjacent probes, deliberately.** `signal` covers Signal *messaging*
(the JSON-RPC socket), `voice` covers *console* WebRTC (LiveKit), and `signal_voice` covers
Signal *calls* (the PulseAudio audio path). They fail independently and a green one tells you
nothing about the others.

**Probes assert a response, not existence.** `signal_voice` connects rather than stat'ing the
socket, because a socket inode outlives the daemon that created it — a dead PulseAudio daemon
left `/api/health` fully green for hours while Signal calls carried no audio. `browser` uses a
`cookies()` round-trip rather than the synchronous `isConnected()`, which reads cached
transport state and reports `true` for a wedged renderer. `mcp` uses `ping()` rather than
`listTools()`, which recompiled the MCP SDK's Ajv validators on every 30-second healthcheck and
leaked roughly 145 MB/hr into an OOM restart loop.

**Still shallow, and worth knowing:** `slack` reads cached socket state, and `sms` only asserts
the Telnyx webhook handler is installed — neither proves inbound reachability. Proving that
would mean adding a third-party network dependency to an endpoint hit every 30 seconds, so it
belongs in a periodic canary instead. A health check must never cost money or emit traffic.

### Which checks are critical vs. non-critical

**Critical (down → 503):** `db`, `bus`
**Non-critical (degraded → 200):** `signal`, `email`, `browser`, `mcp.*`, `nylas_calendar`, `slack`, `sms`, `voice`, `signal_voice`, `scheduler`, `principal_mailbox_triage`, `knowledge_graph`, `speech`, `db_collation`

Rationale: a dead Signal socket should not page as a full outage when email still works.

### `knowledge_graph` reasons

With a bundled embedding model as the default ([ADR-065](../adr/065-bundled-in-process-embedding-model.md)),
entity memory being off always means something is wrong or a model switch is in progress,
so `fail` degrades the status, including during an operator's own `pnpm reembed:kg` window.
`details.knowledge_graph` carries the reason (type `KnowledgeGraphReason`,
`src/memory/kg-health.ts`). The boot log has the same reason in words, with the fix.

| Reason | Check | Meaning and fix |
|---|---|---|
| `no_model` | `fail` | `EMBEDDING_BASE_URL` is set but `EMBEDDING_MODEL` is not. Set it. |
| `no_profile` | `fail` | The model has no embedding profile. Add one under `embedding.profiles`. |
| `non_bundled_model_without_base_url` | `fail` | `EMBEDDING_MODEL` names a model other than the bundled one, with no `EMBEDDING_BASE_URL`. Set the base URL, or unset the model. |
| `stored_model_without_endpoint` | `fail` | The graph holds another model's vectors and no endpoint is configured for it. Restore its endpoint settings (no re-embed needed), or set `EMBEDDING_MODEL=all-MiniLM-L6-v2` and run `pnpm reembed:kg`. An install from before v0.46.0 that ran OpenAI with no embedding variables lands here: configure OpenAI explicitly (`EMBEDDING_BASE_URL=https://api.openai.com/v1`, `EMBEDDING_MODEL=text-embedding-3-small`, key as `embedding_api_key`). |
| `bundled_weights_missing` | `fail` | The bundled model's files are not in `EMBEDDING_MODEL_DIR`. Run `pnpm fetch:embedder` (source checkout). |
| `bundled_load_failed` | `fail` | The files are there but would not load (corrupt file, native runtime failure). |
| `width_mismatch` | `fail` | The column width differs from the profile and the table holds vectors. Run `pnpm reembed:kg`. |
| `model_mismatch` | `fail` | Stored vectors carry another stamp (model, `document` prefix or bundled weights). Run `pnpm reembed:kg`. |
| `reembed_in_progress` | `fail` | `pnpm reembed:kg` holds the instance lock, or an interrupted run is still open. Finish the run, then restart Curia. |
| `schema_check_failed` | `fail` | The boot schema check itself errored. See the boot log. |
| `weights_changed` | `fail` | An endpoint now serves different weights under the same model name (the median sampled cosine is below 0.9, or the vectors have another width). Run `pnpm reembed:kg --force`. Found at boot it keeps entity memory off; found by a later canary, entity memory keeps running but health fails. |
| `weights_shifted` | `ok` | An endpoint's weights shifted under the same name, e.g. re-quantised (a sampled cosine below 0.995 with the median at or above 0.9). Entity memory stays on. A sampled row below 0.9 is logged at warn by id: usually a row whose vector no longer matches its label. Re-embed with `pnpm reembed:kg --force`; it is never cleared silently. |
| `drift_unchecked` | `ok` | The drift check could not reach the endpoint. It retries on the canary schedule. |

The drift reasons apply only to endpoint sources (OpenAI included): the bundled model's
stamp carries its weights hash, so changed weights read as `model_mismatch` instead.

The console shows the `knowledge_graph` pill (it renders every `checks` entry), but not the
reason text. Read the reason from `/api/health` or the boot log.

## Automatic restart after a hang

If Curia's main thread hangs, nothing on it can report that: `/api/health` stops answering, and Docker marks the
container `unhealthy` but does not restart it. So a separate thread watches a counter the main thread bumps every second.
When the counter stands still for `watchdog.hangThresholdMs` (60 seconds by default), it writes a record, logs
`Main thread hung`, and kills the process.

**Something has to start Curia again.** The shipped `docker-compose.yml` does (`restart: unless-stopped`). If you run
Curia another way, use a restart policy, systemd's `Restart=always`, or pm2. Without one, a hang leaves Curia stopped.
Curia must not be PID 1 itself, because Linux ignores a `SIGKILL` that PID 1 sends itself. The image's normal entrypoint
is fine; if you replace it, run the container with an init (`docker run --init`).

After the restart the operator gets one email with the time, how long Curia was unresponsive, and its memory use.
A normal restart or deploy sends none. If no email channel is ready or there is no
address to send to, the next start tries again; an email that fails after that is only logged. The record is
`.curia-hang.json` in the application directory (`/app` in the image), so it survives a restart but not a recreated
container, and it can't be written on a read-only filesystem. Curia still restarts then, without the email.

The watchdog ignores health status, so a long `degraded` spell never triggers it. Turn it off with
`watchdog.enabled: false` ([configuration](configuration.md#watchdog)), for example to sit on a breakpoint.

## Setting up an uptime monitor (Better Stack / Healthchecks.io / etc.)

1. Create an **uptime monitor** pointing at `https://<your-domain>/api/health`.
2. Set the alert condition to **HTTP status != 200** (triggers on `down`/503).
3. Optionally, add a second **keyword check** monitor that alerts when the response body contains `"status":"degraded"` — this gives a softer warning for non-critical failures.

## Daily canary job + heartbeat URLs

The canary job runs daily (default 06:00, configurable via `health.canary_schedule` in `config/default.yaml`) and:

1. Checks that each enabled credential/dependency is valid, logging one `Health canary result` line per canary
2. On success, GETs a heartbeat URL — the monitoring service pages on missed pings

The schedule is read in the `TIMEZONE` the scheduler uses. The job runs on its own in-process timer, not as a `scheduled_jobs` row, so it does not appear in the scheduler's job list. An invalid `health.canary_schedule` fails boot. A run that falls while Curia is down is not replayed after restart; the missed heartbeat is how you find out.

To configure, add URLs to the `health.heartbeats` block in `config/default.yaml`:

```yaml
health:
  heartbeats:
    llm_fast: "https://uptime.betterstack.com/api/v1/heartbeat/<token>"
    nylas:    "https://uptime.betterstack.com/api/v1/heartbeat/<token>"
    # etc.
```

Each URL must be `https://`. Non-https URLs are silently ignored at startup.

### Why LLM keys are tier-named (`llm_fast`, `llm_standard`, `llm_powerful`)

The heartbeat key identifies the capability tier, not the vendor. If you remap `standard` from Claude to an OpenRouter model, the heartbeat URL for `llm_standard` still works correctly — the canary queries the model routing config to find the current provider.

### What each canary checks

| Key | Probe | Skipped when |
|---|---|---|
| `llm_fast/standard/powerful` | Last recorded call outcome for that tier (no billed probe call) | No model configured for that tier in `modelRoutingConfig.tiers` |
| `embeddings` | Last recorded embedding call outcome, from the bundled model or the server at `EMBEDDING_BASE_URL`. For an endpoint source it also re-runs the weight drift check: a change fails the canary and sets `knowledge_graph` to `fail`/`weights_changed`; a shift sets `weights_shifted` | Entity memory is off (see `details.knowledge_graph` for why) |
| `image_gen` | Last `image-generate` skill outcome | No `OPENAI_API_KEY` |
| `nylas` | `listMessages(limit=1)` via the injected Nylas client | Email not configured (no `NylasClient` provided) |
| `nylas_calendar` | `listCalendars()` of the default principal mailbox, through the calendar router | No calendar router (no Nylas key or no principal contact), or no principal mailbox connected yet |
| `signal` | Signal-cli socket ping | Signal not configured |
| `google_workspace` | `list_drive_items` (one item) through the MCP session, which exercises the OAuth grant. Also fails on a `zero_tools` or `unavailable` boot | `google-workspace` MCP server not enabled |
| `tavily` | `GET https://api.tavily.com/usage` with the key (no search credits spent) | No `tavily_api_key` in the vault and no `TAVILY_API_KEY` env var. web-search then runs keyless, and the result's detail says "keyless mode" (#2445). A keyless probe would spend a free search, so none is made |

### LLM canaries make no billed calls

The LLM tier canaries read the outcome of the most recent *real* call to that tier (recorded by the telemetry layer). An idle tier (key configured, no calls made yet, no errors) is always `ok`. The canary only fails if the most recent recorded call was an error.
