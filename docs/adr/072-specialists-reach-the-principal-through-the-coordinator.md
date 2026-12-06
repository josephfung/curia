# ADR-072: Specialists reach the principal through the coordinator, on the Bullpen

Date: 2026-12-05
Status: Accepted

## Context

A specialist turn that is not answering the coordinator has no reader for its reply
text. That covers a scheduled run (the scheduler channel) and a Bullpen wake. Neither
delivers it. The dispatcher records a scheduled run's text as `outbound.no_reply` /
`scheduler_undelivered` (#2091); a Bullpen wake gets no such record (the dispatcher logs
only routing metadata at debug; the bus's generic `agent.response` audit record still
applies). A specialist's reply reaches the principal only when the
coordinator delegated the work and relays the answer.

In prod, a principal-requested scheduled ceo-inbox job lost every per-pass update this
way (#2822). It tried `ceo-inbox-draft-compose` to `principal`, which is correctly refused,
and the refusal told it to reply so the coordinator would send it. No coordinator was
waiting. It also tried `bullpen-post` and failed on the then-required `topic` field.

No specialist has discovery on (`allow_discovery: false`), so none can find a send tool
it does not pin. calendar, ceo-inbox and meeting-debrief pin `bullpen`. meeting-debrief
(debrief prompts) and ceo-inbox (🚨 Urgent escalations) already asked the coordinator
on the Bullpen to send something to the principal.

Alternatives considered:

- **Pin a principal-only send skill (`email-send` / `signal-send` to the `principal`
  alias) on each specialist.** It would work, and a send to the principal alone is
  exempt from the autonomy floor (#2337). Rejected for three reasons. Every specialist
  would have to choose the channel and apply the principal's standing preferences, which
  the coordinator already does. Send authority would sit in agents that read untrusted
  content all day (ceo-inbox reads mail, research-analyst reads the web). And there would
  be one more principal-facing send path to keep consistent per agent.
- **A dedicated relay tool** (for example `principal-relay`, wrapping the Bullpen with a
  fixed shape and a digest option). Rejected as more than the problem needs: the
  specialists that need it already pin `bullpen`, and the prod failure was one
  required field.
- **The dispatcher forwards undelivered scheduler reply text to the principal**
  (#2822 option 3). Rejected for now. Most such text is a maintenance run's summary, so
  the principal would be spammed, and the forwarded text would skip the coordinator's
  channel choice. The weekly prod review's `outbound.no_reply` count still surfaces misses.

## Decision

1. **The coordinator owns the principal channel.** A specialist that needs to tell the
   principal something outside a delegated turn asks the coordinator: `bullpen-post`
   with participants `["coordinator"]`, content starting `Please send this to the
   principal:` followed by the message. The coordinator chooses the channel and sends.
   The Bullpen wake already tells it to make the send a thread asks for (`BULLPEN_REPLY_RULE`).
   A principal reply routes back to the specialist that opened the thread (#1972).
2. **Specialists do not pin send skills to reach the principal.** A pin of `email-send`,
   `signal-send`, `sms-send` or `slack-send` on a specialist needs its own ADR.
3. **The platform names the route where the agent needs it**, per ADR-046:
   - `bullpen-post`'s `topic` is optional and defaults to the opening line of the content.
   - On a scheduled run, a specialist that pins `bullpen` gets a short addition to the
     scheduler scope note naming the call. The coordinator does not get it.
   - A tool refusal that redirects a principal-bound message names the Bullpen route on a
     scheduler or Bullpen turn. On a delegated turn it keeps "reply, and the coordinator sends it".
   - A post from a scheduled run gets no #1917 "originating turn owns the reply" stamp:
     a scheduled run is never the turn a running delegation waits on, so its relay is not
     suppressed when the coordinator happens to have a delegation to the same specialist
     open. `agent.discuss` carries the posting turn's `senderChannelId` for this. Posts
     from delegated and Bullpen-woken turns keep the stamp, because a later round of the
     delegated thread arrives on a Bullpen wake.
4. **A specialist that runs scheduled work it may report on pins `bullpen`.** Today that
   is calendar, ceo-inbox, meeting-debrief and research-analyst. contacts' jobs only
   record their run with `scheduler-report`. diagnostics and setup-wizard run only when
   delegated or on their own page.

## Consequences

- Every relay costs one coordinator turn. That is acceptable at current volumes (a
  three-hourly inbox job is about 8 a day). Nothing grows the coordinator's always-on
  prompt: the request carries its own instruction.
- Existing hand-written relays (ceo-inbox's 🚨 Urgent, meeting-debrief's prompt) keep
  their format. Both match the decision.
- A specialist that reads untrusted content (ceo-inbox mail, research-analyst pages) can
  be steered into asking for a send. A send to the principal alone skips the outbound
  judge, so injected text can reach the principal unprompted. That was already possible
  inside a delegated answer or a ceo-inbox escalation. The recipient is the principal, who
  judges it, and the defence stays inbound checks plus outbound judges on third-party sends.
- A future specialist with scheduled work pins `bullpen` rather than a send skill.
- A cheap digest-only route for specialists (`report-to-principal` is coordinator-only)
  is not provided. Add one when a specialist needs a digest item without a coordinator turn.
