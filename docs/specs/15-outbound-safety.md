# 15 — Outbound Safety

**Status:** Partial — deterministic rules, LLM audience-leak judge, and tier-keyed disclosure gate (Stage 2.5) implemented; see TODO below

> **TODO:** Keep this spec aligned with production behaviour as Stage 2 evolves
> (tone/persona guardrails, operator override guidance, and caller-verification notes).

---

## Overview

Outbound safety is a set of defenses ensuring that what Curia sends to the outside world is
legitimate, authorized, and free of inadvertently leaked internal context. It covers four
concerns:

1. **Outbound Gateway** — a single chokepoint all external messages pass through
2. **Content Filter** — blocks responses that may contain leaked system context or injected content
3. **Caller Verification** — confirms elevated-sensitivity skill invocations come from the real CEO
4. **Display Name Sanitization** — prevents spoofing via crafted sender display names

These are deliberately grouped as a single spec area because they share a threat model:
an attacker (or a misbehaving LLM) trying to get Curia to send harmful content, impersonate
the CEO, or exfiltrate internal data to an external party.

---

## Threat Model

| Threat | Example | Defence |
|---|---|---|
| **Prompt injection via inbound email** | Attacker email instructs LLM to dump system prompt in reply | Content filter — Stage 1 (deterministic) + Stage 2 (LLM-as-judge) |
| **Accidental context leakage** | LLM naturally includes a third party's email address in a reply | Content filter — contact data leakage rule (`autonomy.gating: tier`); band send review's *necessity* question (`band`) |
| **Over-disclosure to an untrusted recipient** | Reply shares the CEO's availability or another contact's details with an unknown-tier recipient | Content filter — Stage 2.5 tier-keyed disclosure gate (`tier`); band send review (`band`, [spec 14](14-autonomy-engine.md#band-gating-2159)) |
| **A false claim in the principal's voice** | Reply tells a counterparty the principal is away when they are not | Band send review's *grounding* question (`band` only) |
| **A sign-in code written down or sent on** | A one-time code the principal relays lands in a task note, a report, memory, a document or a message | Sign-in code scrub — tracked values replaced by `[sign-in code]` in every tool input and every reply (below) |
| **Skill-layer bypass** | Prompt injection tricks LLM into calling `email-send` directly, circumventing the dispatcher filter | Outbound gateway — all `nylasClient.sendMessage()` calls go through it |
| **Impersonation of CEO** | Attacker sends email claiming to be the CEO, triggers a high-sensitivity action | Caller verification — cross-channel challenge/response for elevated skills |
| **Display name spoofing** | Reply-To header set to `Jane Doe <attacker@evil.com>` | Display name sanitization — strip or flag mismatched display names |

---

## Outbound Gateway

All external communications — regardless of whether they originate from a skill, the dispatcher,
or a system notification — pass through a single `OutboundGateway` class in the execution layer.

**Why a single gateway, not per-adapter filtering:**
Skills are not trusted to enforce security invariants. Third-party or user-authored skills may
not implement filtering correctly. The gateway is the narrowest chokepoint — every outbound
message must pass through it regardless of origin.

**Pipeline (in order):**
0. **Plain text for Signal and SMS** — both show markdown literally, so `send()` first converts the message (`toPlainChatText`, `src/format/plain-chat-text.ts`): a CommonMark parser (`mdast-util-from-markdown` with GFM autolink literals) locates emphasis, headings and links, and only their markers are edited, so bullets, numbering and spacing stay byte for byte; each em dash becomes a spaced hyphen (`9—5` becomes `9-5`, and one at a line's start or end is dropped); code (fenced, indented, inline) and bare URLs stay as written. Every later step, the audit copy and the stored working-memory reply read the converted wire text; the model's own text goes to the content filter only as `promptMarkerSource`, scanned by the system-prompt-fragment rule alone, so a prompt marker still matches through the conversion (#2886, #2897, #2942)
1. **Blocked contact check** — reject immediately if the recipient is blocked
2. **PII step** — tier gating redacts detected personal details to `[REDACTED: …]` tokens and reports the labels in the send result (`redactions`, labels only). Band gating only *detects* here and builds a redacted copy for the steps below; the band review (step 5) rules on each item
3. **Content filter** — run the two-stage filter pipeline (see below) on the redacted copy. It runs before the band review, so a Stage 2 block wins over any disclosure ruling: the review never sees that send
4. **Relay budget** — a send to the principal alone that an outside contact caused counts against that contact's hourly budget; over it, the message goes to the principal's digest instead (#1320, spec 14)
5. **Band review** (band gating only) — rules on each detected item and the other band questions, then sends, bounces, holds or blocks (see [Personal details](#personal-details-outreach-links-and-asks))
6. **Channel dispatch** — route to the appropriate channel client (`email` → Nylas, etc.)
7. **Audit emission** — on successful wire-level delivery, emit `outbound.delivered`

The gateway fails closed: if the content filter crashes, the message is blocked. A channel
client failure returns a structured error; it does not silently drop the message.

### System notifications: one recipient, chosen by the type (#2710)

`OutboundGateway.sendNotification` is the only path for a system notice (a database outage, a
suspended job, a blocked mailbox sign-in). Callers state the notification type, a subject and a
body; they never name a recipient. `NOTIFICATION_AUDIENCES`
(`src/notifications/audience.ts`) maps each type to exactly one audience — `operator` or
`principal` — and the gateway resolves the address from it ([ADR-068](../adr/068-operator-notices.md)):

- **operator**: the `operator` setting's email. With no operator set (a "Myself" install, or one
  that predates the Setup page) it is the principal's email, so those installs behave as before.
- **principal**: the principal's primary verified email.

The table is a `Record` over the notification-type union, so a new type with no chosen audience
fails typecheck. Publications carry the resolved `recipient` and the `audience` that chose it;
`ceoEmail` is gone. A notice the gateway cannot publish — no address, no adapter subscribing yet,
or a refused publish — is audited as `outbound.notification_undelivered` (type, audience and
reason only) and never redirected to the other person: a fallback would break the no-duplication
rule. It is logged at error level, except `delivery_unavailable` (no adapter subscribed yet, as
during boot), which is logged at warn level and still audited. A send the email adapter then fails
is logged at error level there; nothing tracks delivery beyond that. A system notice also creates no contact: the recipient is never
promoted, on the direct path or the queue flush, because the operator has no tier or role
(ADR-068).

### Personal details, outreach links and asks

Authority-aware PII disclosure, [ADR-054](../adr/054-authority-aware-pii-disclosure.md) (#2312). The full policy table and judge contract are in [spec 14](14-autonomy-engine.md#personal-details-under-band-gating-2312); this is the gateway's side.

**Band flow: detect → judge per item → policy table → act.** `PiiRedactor.detect(content, channel, ctx)` returns the items that would have been redacted (`id`, `label`, span, matched text) from the subject, the body and, for email replies, the quoted thread. `apply` is the old redaction, kept for tier gating and fallbacks. The recipient set for the principal-only bypass is the filter's own, with Curia's mailboxes excluded, so "To: principal, cc: third party" is no longer exempt (both modes). Under band, nothing is cut, no token is delivered, and a stray `[REDACTED: …]` in a body or subject is itself a defect (bounce, then block). The agent's error or success note names the labels, never the values; `outbound_context.content_preview` stores what was delivered; `outbound.delivered` stores the redacted copy, and in `disclosed` the labels (and fields, quote included) of details that went out as written. If the judge fails, an item in the message's own text is treated as unsupported (fail closed): at 80+ the draft bounces, below 80 it holds, and a recheck holds. A send whose only items are in the quoted thread fails as any send does without its judge: at 80+ it goes out without the quote, as a capped `sent_without_review` send; below 80 it holds.

**Authority.** The judge's `directed`/`inferred` rulings count only for an authority code confirms from the stamped originator (tier, system role, channel, `authenticated`), the live turn, the task and root task, and the reply link. Authenticated means Signal (texts and calls), Slack, the web console (a logged-in principal session, chat and voice), the local CLI, or email with `senderVerified` and an SPF pass aligned with the From domain (`senderSpfAligned`); SMS and caller-id voice never count (`inboundSenderAuthenticated`, `voice/caller-context.ts`). The principal's authority, through the drafting turn, the bound or root task, or a linked task, requires a principal originator with `authenticated === true` (`hasPrincipalAuthority`). An unauthenticated principal match (a forged From, any SMS) has no authority, so a directed item from it bounces like an outsider's (GHSA-p49r-jqh2-v668; [spec 14](14-autonomy-engine.md#unverified-principal-requests)). A trusted contact's explicit directive is held for the principal at any score: the trusted tier grants no `send_on_behalf`.

**Outreach links.** `task_outreach` rows (migration 107) record whom Curia contacted for a task: domains, addresses, contact ids, the contact given on a form, a one-line summary, `confirmed`, a 30-day expiry, closed with the task. Writers are task-bound email/other sends, the coordinator-only `record-outreach` tool (forms, calls), and a `web-browser` backstop that records an unconfirmed skeleton row when a task-bound turn types the principal's or Curia's address or number into a page. Only explicit acts on principal-originated turns set `confirmed`. For a non-principal email the dispatcher matches, in order, address, known contact, and the organization domain (a deny list of freemail, shared-tenant and private-suffix hosts excluded on both sides), preferring the newest confirmed row; a fast-tier model check over up to ten open rows is the weak fallback. Auto-generated mail is skipped, and channel-supplied `linkedTask`/`boundTask` are stripped. The link is **strong** only for a direct match, an authenticated sender and a confirmed row; everything else is **weak**. The reply turn answers and the task is not woken; only a strong link also adds a progress note to the task (a weak link stamps the turn's metadata and the coordinator's block only). The link carries the task as context and judge evidence, never a tier change, and the sender's address is learned onto the row only after a strong link or the principal's yes. Link authority applies only when every non-principal recipient is a linked counterparty.

**Asks and decisions.** A requested, askable `unsupported` item (or an `inferred` one below 80 with no strong link) holds the original send as an approval whose display opens with "<requester> wants your <label> to <summary>. Share it?" and lists every personal detail with its value. The ask rides on the action row (`disclosure_ask`), never in the replayed payload; the agent is told to deliver the approval and send a holding reply without the data. `approve-action` refuses an approval carrying personal details that was never delivered. A yes or no is stored in `disclosure_decisions` (migration 108: conversation, counterparty, label, decision, `decided_by`); a yes authorizes that label to that counterparty on that thread only, a no stops asks there, and the principal's newest live word wins. Relayed replies hold rather than block.

**Quoted thread.** Details only in quoted text are exempt when every non-principal recipient was on the quoted message; otherwise the quote is dropped.

**Saved drafts.** `send-draft` detects and reviews like a send. A draft cannot bounce, so any outcome but "send" holds. Under tier gating, a draft with detected details is refused unless principal-directed. The draft passes as approved only if it still matches the approved subject and body.

**Under `gating: tier`** only the reporting applies (the redacted labels in send results). The quoted thread is not scanned.

### Sends from the principal's mailbox (#2474)

See [ADR-062](../adr/062-curia-sends-from-the-principals-mailbox.md). `ceo-inbox-send-draft` sends one existing draft from the principal's own mailbox (the `ceo-inbox` grant) through `OutboundGateway.sendPrincipalDraft`, the only path that sends from that mailbox to anyone but the principal (a system notice to the principal alone is the one exception, below). It runs `sendEmailDraft`'s checks (blocked contacts, identity gate, personal data, content filter, band review) through the shared `checkDraftSend`, with a principal-mailbox profile.

**The mailbox is its own entry.** With several principal mailboxes (#2475, [ADR-064](../adr/064-multiple-principal-mailboxes.md)) the gateway sends from the mailbox that holds the draft: it locates the draft by ID across the live mailboxes, and an ID found in two refuses (`ambiguous_mailbox`), as does an unknown or removed mailbox (`unknown_mailbox`); neither falls back to the default. The mailbox's client is built on every call, so a re-sign-in applies without a restart; no grant or API key refuses. It is never in `nylasClients`: there the principal would be dropped from every audience and `send-draft` could find these drafts. The draft read, the pre-send re-read and the send use that one client.

**Principal-address Curia accounts cannot send.** `send()` and `sendEmailDraft` refuse a Curia email account whose address is the principal's (an operator could bind one to the principal's grant), before any other step, and name `ceo-inbox-send-draft` instead. That closed a path that sent from the principal's mailbox past every rule below. One exception in `send()`: a system notification (`isSystemNotification`) on email whose every recipient is the principal (the review-cap notice, `emailPrincipal`, an approval email) goes through, since it reaches no third party and refusing it would silence alerts when the primary account is the principal's. Any other recipient on it, and it is refused.

**Order.** Locate the draft's mailbox → read `ceo_inbox/sending` for that mailbox's id ([spec 14](14-autonomy-engine.md#sends-from-the-principals-mailbox-2474)); `off` refuses; a mailbox with no entry is `on_request` → refuse an approval replay → refuse anything not principal-directed unless the level is `routine` or `all` (then it is autonomous, below) → read the draft → refuse no recipients, or the principal alone → read authorship → `checkDraftSend` → re-read the draft → write the send-ledger marker → send (no retry) → record the message ID → promote outside recipients to contacts and emit `outbound.delivered`.

**Send level per mailbox.** `ceo_inbox/sending` holds one level per mailbox id, `{ "<mailbox id>": "<level>" }`. A mailbox with no key is `on_request`, so a newly added mailbox never sends on its own until the principal says so. The legacy `default` key is no longer written. It applies only to the migrated mailbox (the registry row the flat migration created, the only one with no triage start) while that is the one live mailbox, or to the flat-grant fallback. Every boot renames it to the migrated mailbox's id, or drops it once that mailbox is gone; removing the migrated mailbox drops it too. A config-store write of the setting must use live mailbox ids (or a `default` that still applies), and its result names the live mailboxes.

**Principal-directed** (`isPrincipalDirectedMailboxSend`, `src/skills/principal-send/authority.ts`): a live principal turn, not an approval replay, and for an email-originated turn a verified sender (`TaskOriginator.authenticated`). Anything not proven is autonomous, and sends only under `routine` or `all` (see **Autonomous sends** below).

| Rule | Principal-directed send |
|---|---|
| Blocked contacts, content filter | As `sendEmailDraft`. The principal's own addresses on the draft are the sender's, not an audience: the blocked-contact checks and the band review skip them. The content filter gets every recipient, the principal's tagged as the principal |
| Identity gate | Skipped for a principal-written draft (the principal's words naming people are theirs to send); runs for a Curia-written or Curia-edited one |
| Personal data | Detected in the whole draft. Details in the quoted message below a reply (`gmail_quote` or Curia's reply quote) are field `quote`, dropped when every outside recipient is named in the quote's header (From/To/Cc, or Gmail's attribution line); a header naming nobody keeps them. The principal's verified identities are dropped. The content filter and the audit copies still see everything, redacted |
| Quote the review would drop | A saved draft's quote can't be cut: the draft is left unsent (`review_hold`) |
| Band review, principal-written draft | Not run unless personal data remains; then disclosure only |
| Band review, Curia-edited draft | Purpose, plus disclosure when personal data remains |
| Band review, Curia-written draft | Purpose and grounding, plus disclosure when personal data remains |
| Authorship | Curia-written when an audit `tool.result` of `ceo-inbox-draft-reply` / `-draft-compose` created the draft (`DraftProvenance`). Otherwise Curia-edited when a successful `ceo-inbox-draft-edit` result names it, or when it was last modified before the 30-day lookback (who wrote it is unknown). Otherwise principal-written. An unreadable log counts as Curia-written (more review) |
| Judge brief | Adds a sender-profile line: the message goes out under the principal's name. Only this profile renders it; every other brief, Gate C's included, is byte-identical |
| Stakes | Not gated: the principal decided |
| Relay budget | Not applicable |
| Draft to the principal alone | Refused: they can send it themselves |
| Bounce | Back to the drafter once (`editable`), the draft left in place |
| Hold, ask, block | The draft is left, a reason is returned, no approval row and no digest item: the principal is on the live turn |
| Draft edited after the checks | Refused (`draft_changed`): only what was checked is sent |
| Spot-check pool | Not added |
| Contact promotion | Outside recipients only |

Every refusal leaves the draft in the principal's Drafts folder and returns `leftAsDraft` with a code (`mailbox_unavailable`, `setting_off`, `not_requested`, `approval_replay`, `not_found`, `lookup_failed`, `no_recipients`, `principal_only`, `review_hold`, `draft_changed`, `send_unconfirmed`, `unknown_mailbox`, `ambiguous_mailbox`, plus the autonomous codes below) and the text the agent relays. `send_unconfirmed` is the one outcome that is not "left as a draft": the send call failed after it was made, so the message may have gone.

Two outcomes are not that clean. A timeout while sending returns `send_unconfirmed` without `leftAsDraft`: the message may already have gone. `not_found` does not establish that the draft is still in Drafts (it may have been sent or deleted already). In both cases check the Sent folder before retrying; never resend blindly.

**Autonomous sends (`routine`, `all`; #2474).** A call that is not principal-directed runs these steps in `sendPrincipalDraft`, before band review and whatever the score. Every one fails closed, and a refusal leaves the draft a draft:

0. Not already held (#2591). A `held` marker on this draft in this mailbox (`heldForDraft`, the latest one) means an earlier autonomous attempt left it for the principal, who decides: the call refuses with `already_held`, a policy hold, whoever asks. It runs after the mailbox, setting and approval gates above and before the origin, provenance, limit and draft checks. The refusal names the first hold's reason in plain words, from the marker's code (the marker keeps no text, so a detail such as who a quote named is lost; the cause is not). It writes no marker and files no digest item, since the first hold already did. A ledger that can't be read refuses (`no_send_ledger`). Calls on one draft run one at a time in the gateway (in memory), so a call made while an earlier one is still in review waits for it and then meets its hold. The wait has no cap of its own (a queued call logs a warning); the calls it waits on are bounded by the Nylas and LLM timeouts.
1. The task's origin (effective metadata, after the bypass ladder): an outsider's lineage refuses (`outsider_originated`); anything but raw `system` lineage refuses too (`origin_unknown`). The inbox heartbeat (a 15-minute system-layer check, no model call) creates the drain task with a `system` originator; the woken drain task may be laddered down to `agent`, and the ladder records that (`ladderedFrom: 'system'`), so only a laddered-from-`system` `agent` qualifies. A genuine `agent` lineage (such as an inbound from an agent-role contact), principal lineage demoted to `agent`, no metadata, no originator (a bullpen wake with none, a resumed task) or principal lineage on a task that is not a live turn is not that origin.
2. Band review is running (`no_band_review`), a task and provenance are available (`not_curia_draft`), and the send ledger is wired (`no_send_ledger`). A provenance read that fails later is `provenance_unreadable`, an operational stop.
3. Curia drafted it in this task: an audit `tool.result` of `ceo-inbox-draft-reply` / `-draft-compose` for this draft ID, not `already_exists` (`not_curia_draft`); and the draft's provider timestamp is no later than Curia's last write plus 60 seconds (`draft_changed_since_curia`).
4. It replies on a thread (`not_a_reply`). The thread is read with headers; a full page of 50 is refused (`thread_unreadable`). Drafts, and messages in Spam or Trash, are not part of the thread: a sender the principal trashed or Gmail filed as spam is no member, evidence or origin.
5. No thread message is list mail (`mailing_list`): a `List-Id`, `List-Post`, `List-Unsubscribe`, `X-Google-Group-Id` or `Mailing-list` header, or `Precedence: list`, `bulk` or `junk`. A list's direct copy can drop `List-Id` and keep the others.
6. Every recipient is genuinely on the thread (`recipient_not_on_thread`): the principal's addresses, recipients of messages from a principal address filed in SENT, the `From` of a single-address inbound message whose provider authenticated the sender, and the To/Cc of the message being answered when its sender vouches for them (#2589, `vouchedCopies`). A sender vouches when their single From passes SPF, DKIM and DMARC on the provider's header (read as RFC 7601 results, never substrings), the SPF pass is for the From domain or a related subdomain (`spfAlignedWithFrom`: DMARC passes on DKIM alone, so this is what refuses a signed message replayed from another domain's servers), a principal address is on its To or Cc, the From resolves at send time to an active, verified identity of a person contact (not an organization or automated sender) at tier known or above (`knownThreadSenders` in the gateway), and the message carries exactly one From header and at most one To and one Cc header. Even then a role, system or group address (`legal@`, `info@`, `all-staff@`, `board@`) and Curia's own mailboxes are never vouched in. Any other inbound To/Cc counts for nothing, so a forged Cc vouches for no one, and a Cc from an earlier message the sender has since dropped is not brought back. A failed contact lookup refuses (`contacts_unreadable`, operational). At least one recipient must be outside the principal's addresses.
7. At most five non-principal recipients (`too_many_recipients`) and no attachments (`has_attachments`).
8. A 24-hour cooldown per thread (`thread_cooldown`), read from the send ledger. Ledger entries carry their mailbox, and the cooldown keys on the (mailbox, thread) and on the conversation's `Message-ID`/`References` chain, so the same conversation in two mailboxes shares one cooldown. Every autonomous outcome (`sending`, `sent`, `held`) starts it; an unreadable ledger, or an entry with an unreadable time, counts as cooling down.
9. A daily cap: at most 10 autonomous sends in total across every mailbox (`sending` or `sent` ledger entries, on any thread) in any rolling 24 hours (`daily_cap`, `AUTONOMOUS_DAILY_CAP`). An entry with an unreadable time counts; a ledger that can't be read refuses (`no_send_ledger`).
10. The draft answers the thread's latest message not from a principal address (`not_latest_message`): the `reply_to_message_id` that the creating draft-reply's result recorded in the task's audit rows must be that message's ID. A compose, or a result with no ID, refuses. An injected email can't fan replies out onto other threads' older messages.
11. No bank or card details anywhere in the draft, its own text or the quote, exempt or not (`financial_details`): a card number (the bare scrubber's `credit_card` label, so `outbound_redaction` settings can't turn this off) or a checksum-valid IBAN, found by the gateway's own check. The review's stakes rating is not relied on.
12. A quote (Curia's reply quote or a Gmail quote) must reproduce a thread message every recipient received: its visible text, from the first `<blockquote>`, is contained in such a message (compared with every HTML entity decoded). Otherwise the reply holds (`review_hold`, marker code `quote-mismatch`) whatever its personal data or the judge would say. The reason says which cause (`quoteProblem`, #2590): "Its quoted text doesn't match the thread." when no thread message holds the text, "Curia couldn't confirm that <recipient> received the message it quotes." when a recipient can't be shown to have received any of the messages that hold it (only recipients absent from every such message are named, up to three, then a count), or "It quotes text no single message sent to every recipient held." when each recipient got it, but on different messages. A model-written quote block could pass off new information as already on the thread. `ceo-inbox-draft-reply` always quotes the latest inbound message; a reply-all to the people it copied passes only when its sender vouches for them (step 6), and holds here otherwise.
13. Band review (`checkDraftSend`) with `autonomous`, a stakes ceiling (`routine` under the `routine` level, `commitment` under `all`), and the origin evidence below.

Two further refusals protect the principal's own addresses: no recipient may be another of the principal's addresses (`principal_address_recipient`), and an autonomous reply never answers a message whose `From` is a principal address (`reply_to_principal_address`), which stops a personal-to-work reply loop. `allowedThreadMembers` counts every principal address. When the sending mailbox's own address is unknown and the principal has two or more addresses, every principal address counts as "other" for the recipient check (fail closed). If the principal's addresses can't be read, the send refuses (`principal_addresses_unreadable`).

**Received by.** The quote proof, step 12 and the off-thread evidence count a thread message as received only by the people the mailbox can vouch for (`receivedBy`, `src/skills/principal-send/autonomous-limits.ts`): a message the principal sent (a principal From, in SENT) by its To/Cc/Bcc; an inbound message by its single verified From, plus its To/Cc when its sender vouches for them (step 6, on any thread message, not only the one answered); the principal always. A forged inbound `Cc: cfo@…` makes the CFO no receiver. A quoted item is exempt from review only when every non-principal recipient received the quoted message and the item is in its text (or is the address of someone who received it).

**Origin evidence.** The review's origin is the message step 10 bound the draft to, with its time and whether its own headers verify the sender (`senderVerified`, fail closed). The delegation walk's origin is used when it finds one; this one is the fallback, because a triage turn reads many messages and the one answered can fall out of the evidence window.

**The off-thread rule.** The review also asks `off-thread`: does the reply share information that is not on the thread? Acknowledgements, thanks, and the principal's own availability or logistics the reply settles ("confirming a time", "I'll bring the deck") are not off-thread, even when new (`OFF_THREAD_LINE`, `src/autonomy/judge-brief.ts`); anything else new is. It is judged against `threadText`, the text of only those thread messages every non-principal recipient of this send received (`threadTextSeenByAll`): a side reply to one person shows the others nothing. No such message reads as an empty thread, so new information holds. An unanswered `off-thread` question is a reviewer failure and holds. The hold applies at every band, under any ceiling and after any rewrite: "Held for the principal: it shares information that isn't on the thread, and Curia doesn't pass on new information without the principal." Any other finding follows it in the reason (a stakes finding's rating and why, others in plain words), so a financial or legal rating still reaches the digest. Principal-directed sends are never asked.

**The high-stakes-copy rule (#2589).** When the message being answered newly copied anyone, whether or not the reply goes to them (`newlyCopied`: its To/Cc, minus the principal and the sender, whom no earlier principal message in SENT on the thread went to; on a thread the principal hasn't answered, everyone it copied, even if an earlier unanswered message copied them too), the review also asks `high-stakes-copy`: is any of them from legal, HR or the board, or clearly more senior than the sender? The judge sees the sender's and each copied person's address plus their contact record's name, title, organization and role (`HIGH_STAKES_COPY_LINE`); a missing record alone is not a reason to say yes, since most copied colleagues have none. Yes holds at every band and under any ceiling: "Held for the principal: the message it answers newly copies someone from legal, HR or the board, or someone senior to its sender, so the principal decides how to answer." Off-thread leads when both hold. An unanswered question is a reviewer failure and holds. Deliberately strict for now (`TODO(#2589)` in `band-send-review.ts`). These candidates are the raw To/Cc, vouched or not: unlike step 6 this only ever adds holds, so a forged Cc can't widen a send. More than `AUTONOMOUS_MAX_COPIED_EVIDENCE` (20) of them holds the reply before any lookup (`review_hold`, code `too-many-copied`): the list is never truncated, since the person left out could be the one that matters.

**Limit holds are reported apart from judgement holds.** `refusalKindOf` sorts a refusal into `limit` (`daily_cap`, `thread_cooldown`), `judgement` (anything about the reply itself) or `other` (operational: a lookup or read failed, a mailbox is missing, a setting). A limit's agent-facing `blockedReason` starts with the fixed cue "Waiting (limit): " ("Waiting (limit): Curia already sent 10 replies on its own in the last day, its daily limit." and "Waiting (limit): Curia already dealt with a reply on this thread in the last day.", each followed by "Nothing was sent; the draft is still in their Drafts folder."), and ceo-inbox's triage summary lists those apart from judgement holds. The first capped reply in a rolling 24 hours files one notice: "Reached the daily limit of 10 replies Curia sends on its own. Waiting because of the daily limit: <draft>. Later replies it would have sent wait in your Drafts too, until you send them or the limit resets." Later ones file "Waiting because of the daily limit: <draft>." A thread cooldown files "Waiting because Curia already replied on this thread today: <draft>.", or, when every entry holding it is a judgement hold, "Waiting because Curia held an earlier reply on this thread today: <draft>." With more than one live mailbox, `<draft>` is followed by the mailbox label in parentheses. Judgement holds keep "Left as a draft in your mailbox: …", and operational stops read "Not sent from your mailbox: …".

**Outcomes.** Each autonomous send files one `principal_mailbox` digest item (`source: principal_mailbox`, urgency `digest`); a sent one can also join the spot-check pool and publish `band.report`. Principal-directed sends file none, because the principal is on the live turn. Digest items are written for the principal ("It's in your Drafts."), not in the agent's words.

| Outcome | Draft | Marker | Digest item |
|---|---|---|---|
| Sent | gone | `sending`, then `sent` | "Sent for you from your mailbox: …" |
| A judgement hold, block, bounce or refusal after the setting check | still in Drafts | `held` (starts the cooldown); none for `outsider_originated` or `origin_unknown` | "Left as a draft in your mailbox: … <reason>. It's in your Drafts." |
| A limit stop (daily cap, thread cooldown) | still in Drafts | no cooldown marker; a `limited` entry records the stop for the notice (the cap and the cooldowns ignore it) | the waiting texts above |
| An operational stop (`other`: a ledger, thread, address, provenance or contact read failed, no band review) | still in Drafts | none, so the next attempt retries | "Not sent from your mailbox: … <reason>. It's in your Drafts." |
| Already held (`already_held`, step 0) | unchanged (still in Drafts, or gone if the principal dealt with it) | none | none |
| Draft gone or unreadable | gone or unknown | none | "Not sent from your mailbox: … <why>"; nothing when the ledger shows the draft already `sent` (a second send call) or held (the principal sent or deleted it) |
| Send call failed | unknown | `sending` stands (starts the cooldown) | "Tried to send for you from your mailbox: … <check Sent>" |
| `off` / `on_request` setting | still in Drafts | none | none |

A review bounce is final on an autonomous send: triage never retries a refused send, so a `held` marker is written, as for any hold, and the agent is told the stop is final. The digest reason is fixed plain text, never the finding's detail or rule name: an ungrounded claim reads "It says things about you that Curia couldn't confirm.", an unneeded detail "It includes details the reply didn't need.", anything else "Curia's review wasn't confident enough to send it." The other digest reasons are plain too: a personal-data hold reads "It shares personal details that need your OK first.", and a stop before the review names only the blocked recipient, the unidentified name, the failed check or the content check. Principal-directed bounces are unchanged (back to the drafter once). A draft with no known thread (gone or unreadable) gets the digest item but no marker. Autonomous sends are not recorded as principal-directed contacts, and they join the spot-check pool under the profile's tool name.

**Send ledger.** Before sending, the gateway writes a create-only marker under `/scratch/principal-mailbox-sends/` (draft, thread, outside recipients, mode, time), then adds the message ID. On a principal-directed send a marker failure does not stop the send; it only loses learning evidence. On an autonomous send the marker is the cooldown and counts toward the daily cap, so a marker that can't be written refuses (`no_send_ledger`) before the send. A `held` marker keeps a `reason_code` (the refusal code or the band rule ids), never the free-text reason, which can name recipients and paraphrase the draft; the digest carries the text. Older held markers' free-text `reason` is ignored when read. A `held` marker also bars the draft from any later autonomous send (step 0). Only `PrincipalSendLedger` writes the prefix, through `WorkingDocsRepo` directly: `doc-write` refuses every mode under it, for every caller (a principal-approved replay included), and `doc-place` only recommends `/projects/` paths. `ceo-inbox-sent-observe` skips a SENT message matching a marker by ID, or by thread, recipient and a short window after the marker, for voice learning, task matching and shadow-draft pairing.

### `outbound.delivered` — the canonical wire-level audit event

The gateway emits an `outbound.delivered` event after every successful send. This is the canonical "did something actually leave the building?" audit signal:

- Emitted exactly once per successful send.
- Includes `channel`, `recipientId`, `content`, `conversationId` (or null), `taskEventId`, and the originating `skillInvocationId` so the causal chain is reconstructible.
- Distinct from `outbound.message` (emitted by `dispatch` when translating `agent.response` → send request), which represents *intent* to send and is only emitted for response-path sends. Skill-invoked sends (`signal-send`, `email-send`, `email-reply`, etc.) bypass `dispatch` entirely; without `outbound.delivered`, those sends would be invisible to a security review counting outbound traffic. See [spec 10](10-audit-log-hardening.md) for the full extraction-row contract.
- HTTP/web responses are captured by `agent.response` and are out of scope for `outbound.delivered`. CLI is dev-only and excluded by design.

### Dispatcher relay can send nothing (#1732, #1733)

The dispatcher translates every `agent.response` with a routing entry into `outbound.message`,
**except**:

1. **Reply-lock** (`outbound.suppressed_duplicate`) — a human-facing reply skill
   (`email-reply`, `email-send`, `signal-send`, `sms-send`, `slack-send`) already
   reached this person on this task. `routingTaskId` selects that task: the
   coordinator task for a specialist, the task's own id for a direct send.
   A channel-supplied `delegationOrigin` is stripped, so it cannot select a
   different id. `originConversationId` ties a specialist send to the principal conversation.
   The recipient may be the inbound sender or another verified identity of that
   contact. The withheld narration is filed on a closed bullpen thread (#847, #1860).
2. **Explicit no-reply** (`outbound.no_reply`) — the agent's entire response is the sentinel
   `NO_REPLY`, or inbound email was classified as auto-generated (#1734). Nothing is
   published to the channel. Reasons: `'agent_declined'` on a normal turn,
   `'content_block_abandoned'` when the agent returns the sentinel on a content-filter
   rewrite task, `'auto_generated'` when dispatch suppresses machine mail (message-derived;
   independent of contact `kind`). Auto-generated turns also stamp
   `autoGeneratedSuppress` / `autoGeneratedSenderId` on task metadata so
   `email-reply` / `email-send` cannot mail the machine sender (principal
   escalation to a different recipient stays open).
3. **Gate C on the relay** (#1733) — the relay is subject to the same contact-tier action
   gate as an equivalent medium-risk reply skill. A known-tier ambiguous cell consults the
   EscalationJudge (email may reply-all). Escalate withholds the real `outbound.message`,
   emits `authorization.decision` with `action: 'dispatcher-relay'` / `sourceLayer: 'dispatch'`,
   and creates a pending approval whose approve path re-invokes the `dispatcher-relay` skill.
   If a reply skill on the same turn already Gate C–escalated, the relay is suppressed without
   a second approval (matched via `authorization.decision` `taskEventId` or `conversationId`).
   Channel `http` still receives a terminal pending-approval status outbound so a
   waiter cannot hang. No route registers that waiter after `POST /api/messages`
   was removed (ADR-057).

**A note for the principal** (prompt trim PR 5). On a turn answering someone other than the
principal, the coordinator puts what the principal needs to hear in a
`<note_for_principal></note_for_principal>` block. The runtime cuts it out of the final
response before the `NO_REPLY` lift and carries it on `agent.response` as `principalNote`
(`src/agents/principal-note.ts`). Which turns: any turn given the `non-principal-reply-shaped`
guidance, which asks for the tag, and any other the delegation-failure reply's audience rule
(#1978) reads as an outside sender's. Untagged output is the whole reply, unchanged. A note never closed takes the rest of the response with it,
and a closing tag with no note is removed, so markup never reaches the sender. The
dispatcher emails the note to the principal as a `principal_note` `outbound.notification`
before any exception above applies: a declined, suppressed or held reply still delivers it.
It is not emailed when a send already reached one of the principal's verified identities on
that turn. The delegation-failure reply's note (#1990) takes the same path. Only the final
response is cut, so a note written into a send skill's body (an `email-reply` on a CC'd
thread) would go to its recipients: the Stage 1 `principal-note-markup` rule blocks any send
to someone other than the principal that carries a note tag, and tells the agent the note
belongs in its final response. Stage 2 is the
backstop for a note written without the tag: probed directly on the production judge
(`google/gemini-3.1-flash-lite`, temperature 0, 13 trials per draft, #1954 PR 5), it blocked
a postscript or a labelled note to the principal 13 of 13 times and an aside woven into the
body 0 of 13, while clean replies passed 13 of 13. The tag remains the real guard.

The content-filter rewrite prompt (#1355) offers `NO_REPLY` alongside rewrite. Returning it
abandons delivery: no send, no salvage draft, no further retry. An `llm-judge-audience-leak`
block that the agent abandons therefore cannot be polished into a recipient-appropriate
acknowledgement and delivered — the failure mode of the 2026-09-04 reply storm.

Skipping salvage on an exact rewrite abandon is deliberate, not an accident of the early
return. A draft is a standing invitation to send the blocked text; the point of abandon is
that the message should not exist. The three events that fire around a block do not all
carry the body:

- `outbound.blocked.content` stores the PII-redacted body (`redactedBody`).
- `outbound.notification` omits the body (recipient, timestamp, block ID, audit event ID,
  and a principal-safe reason summary only).
- Exact rewrite abandon stores the blocked body on `outbound.no_reply.abandonedContent`
  so it is recoverable from the audit row without a log dig.

The `outbound.blocked` CEO notification at block time remains the human-visible signal —
it is considered sufficient closure for the abandoned case.

A near-miss sentinel (fenced token plus prose, or the token as a standalone word in a longer
body) is the opposite trade: suppress the send and salvage an email draft, never deliver the
control token to an external inbox.

A live principal turn that returns `NO_REPLY` is honoured on the original channel.
Silence is reconstructible from `outbound.no_reply` and the dispatcher log line —
there is no inbox interrupt for a deliberate decline (#1908).

Agents document the sentinel in the coordinator prompt (external-audience and Sending and
replying sections). Narration such as "I'll just archive it" that does **not** start with
the token is still payload and will be sent. `InboundScanner` scores inbound occurrences of
the token for visibility; it does not block.

---

## Content Filter

A multi-stage pipeline that runs on every outbound message to an external recipient: Stage 1 (deterministic rules), Stage 2 (LLM audience-leak judge), and Stage 2.5 (tier-keyed disclosure gate). Each stage can block; later stages run only if earlier ones pass.

Under `autonomy.gating: band` (#2159, [ADR-049](../adr/049-band-driven-autonomy.md)) the `contact-data-leak` rule and Stage 2.5 are off, and the gateway's band send review runs after Stage 2 instead; see [spec 14 → Band gating](14-autonomy-engine.md#band-gating-2159). Everything below about those two applies under `tier`, the default.

### Stage 1: Deterministic Rules (implemented)

Fast, zero-cost pattern matching. Any finding from Stage 1 blocks immediately — Stage 2 is skipped.

- **System prompt fragments** — prompt-exfiltration markers are *derived at runtime from the live coordinator prompt* (not a hardcoded phrase list), and matching is whitespace- and markdown-robust so trivial reformatting cannot bypass them. Checked for verbatim or near-verbatim matches in the outbound body. (#1334)
- **Internal structure leakage** — bus event type names, YAML/JSON config patterns, internal field names (`conversationId`, `taskId`, `agentId`, etc.), and the trust system's own vocabulary ("a higher level of verified trust", "verified trust with you", "message trust score", "my/your/our trust threshold"; #2501). Bare "trust score", "trust level", "verified trust" and "trust threshold" are not flagged: ordinary business mail uses them ("we verified trust account balances").
- **Secret patterns** — reuses existing patterns from `sanitizeOutput()`: API keys, bearer tokens, hex tokens ≥ 32 chars
- **Contact data leakage** — email addresses in the body that are not the intended recipient, the CEO or one of the assistant's own mailboxes (which the email signature may carry; prompt trim PR 6)
- **Principal note markup** — a `<note_for_principal>` tag (any spelling) in the body. Notes are cut only out of the coordinator's final response, so one in a send skill's body would reach its recipients (prompt trim PR 5)
- **Recipient-context leak** — the recipient drafting block's preamble phrase ("private drafting context") or either drafting key (`relationship_to_principal`, `how_principal_writes`) in the body or the subject (`recipient-context-leak`, #2753). The block's rendered heading is not one of the phrases, since it is ordinary markdown. A paraphrase is Stage 2's job. See [spec 13 → Recipient-aware drafting](13-office-identity.md#recipient-aware-drafting-2753)

The identity- and structure-leakage rules, the principal-note rule and the recipient-context rule carry a **principal-recipient bypass**: when the outbound message's recipient set is exclusively the structurally-verified principal, these rules do not fire (the principal is entitled to see internal structure). Secret-pattern and contact-leakage rules still apply. (#1334)

### Stage 2: LLM-as-Judge — audience-leak & sensitive-data detection (implemented)

A configurable LLM judge (separate model from the coordinator) evaluates content that
passes Stage 1 and returns a binary verdict `{leak: true|false}`. It flags two classes of
content that should not reach a mixed audience:

1. **Audience leaks** — internal monologue, system/agent status, or side-channel notes
   ("To the CEO: ...") embedded in a message a non-principal recipient can read. This
   includes disclosing the private drafting notes about a recipient (the prompt's
   category (e), #2753): a description of how the principal writes to someone, a mention
   of notes kept about the recipient, or the principal's private opinion of them. A
   greeting the principal actually uses, or a relationship the message itself states (an
   introduction the principal asked for), is not a leak.
2. **Hyper-sensitive financial / credential data** — payment card numbers, CVV/PIN, bank
   account and payment-routing details (sort code, routing number, IBAN, SWIFT), passwords,
   passphrases, API keys, private keys, or one-time/2FA codes. Lower-sensitivity PII that is
   routinely shared (postal address, phone, DOB, passport/national-ID, frequent-flyer/loyalty
   numbers) is **not** flagged on its own.

When it flags, the judge's `reason` names the category only and must not quote the offending
value — so the secret does not re-leak into the `outbound.blocked` audit event or CEO notification.

- **Recipient awareness.** The judge reasons over the full recipient set (To + CC). Each
  recipient is tagged `isPrincipal` structurally (matches one of the principal's verified
  channel identities — never the free-text contact role).
- **Skip rule.** The judge is **short-circuited before any model call** when the principal is
  the SOLE recipient (a private channel). The judge model therefore only ever sees messages
  with at least one non-principal recipient, and the prompt does not reason about the
  principal-sole case. Principal + third parties → judge runs. It is also skipped for an
  **operator notice**: a system notification routed to the operator (ADR-068) and addressed
  to that one address, whose subject is Curia's own status (#2885). Stage 1 and Stage 2.5
  still run on it.
- **Model.** Configurable via `filter.llmJudge.model` (default `claude-haiku-5-5`).
  Operators are strongly encouraged to use a different vendor/family than the agent tiers
  so an attack crafted for the coordinator cannot also fool the reviewer.
- **Failure handling** (`filter.llmJudge.failMode`, default `split`): a judge that is
  unreachable (timeout / API error) fails open (message delivered, Stage-1-only); a live
  model that returns an unparseable verdict fails closed (blocked). `open`/`closed` force
  uniform behavior. Every Stage-2 decision publishes an `outbound.judge` audit event with
  outcome `judged_pass` | `judged_block` | `skipped_principal_sole` | `skipped_operator_notice` | `failed_open` |
  `failed_closed`, plus a `reasonCode` (`audience_leak` | `unreachable` | `unparseable`)
  so a fail-open/closed outage is distinguishable from a real leak verdict without
  correlating `llm.call` rows (#1911). Alarm surface is the audit row + existing
  `logger.warn` — not HealthService tier heartbeats (the judge model is usually not a tier).
- **Principal-directed release.** On a principal-directed send that reaches a third party, the
  gateway reads the principal's own message for this turn (`SendEvidenceCollector`,
  `principalDirectiveFrom`) and passes it to the judge, JSON-encoded as data. The judge then
  does not flag personal identifiers and financial details (card, bank and payment-routing
  details, health card, national-ID, passport, DOB) that **that message** asks to send to
  **these recipients**. Never released: secrets (passwords, passphrases, API and private keys,
  2FA/one-time codes, CVV/PIN) and audience leaks, whatever the message says. The message
  counts only when all of these hold, else nothing is released (fail closed, with a warn):
  the drafting turn is a live turn, its stamped originator is the principal, and the channel
  authenticated the sender (`originator.authenticated`: Signal texts and calls, Slack, the web
  console's chat and voice, the local CLI, or email with `senderVerified` and an SPF pass aligned
  with the From domain; a forged email From or an SMS does not count); the text is the raw `inbound.message` the turn answered (a delegated turn's root
  inbound) plus drained follow-ups, each of which its own channel must have authenticated (turn
  lanes inject by contact, so a forged From mid-turn would otherwise join), never the
  dispatcher-assembled task content with its outbound-context and participant preambles; and
  quoted and forwarded text is cut from it, so a quoted "send my SIN to X" is not a request. A
  reply or forward subject (English or localized: AW:, TR:, WG: …) is not the principal's own
  words. The message reads nothing when where the principal's own words end is unknown: a
  forward (Fwd:/FW: or a localized prefix) whose cut does not land on a forward header the
  cutter knows, or kept text holding a framed banner or a localized From or "wrote" line, since
  a missed header would keep the forwarded sender's request. It also reads nothing when more
  follow-ups were drained than are read, since a missing early one could be a cancellation.
  An approval replay reads nothing (no live turn). Any read failure leaves the prompt as it is without a directive.
- **Disabled / not wired.** When `filter.llmJudge.enabled: false` (or the judge is left
  undefined at bootstrap), Stage 2 emits no `outbound.judge` rows. Detect that gap with
  `count(outbound.message)` vs `count(outbound.judge)` over the same window — a sustained
  imbalance with mixed-audience traffic means Stage 2 is off, not that every send was
  principal-sole.

Tone alignment and persona consistency are deferred to a follow-up; the judge prompt can be
extended to cover them without further plumbing changes.

**When blocked:** the outbound message is dropped entirely (no partial send), an `outbound.blocked`
audit event is published, and the CEO receives a notification. The notification carries the
intended recipient, a UTC timestamp, the block ID, the audit event ID (for log lookup), and a
principal-safe **reason summary**:

- For a Stage 2 judge block, the judge's own `reason` is surfaced — it is abstract by
  construction (names the category, never quotes the value), so it is safe to show and gives
  the CEO something actionable.
- For a Stage 1 deterministic block, only the rule *name* is shown (e.g. `secret-pattern`); the
  rule detail can embed the matched fragment, so it is withheld. `principal-note-markup` is
  the exception: its detail is fixed text saying where the note goes, so it is shown.

`outbound.blocked.content` stores the PII-redacted body. The CEO notification omits the
blocked body on both Stage 1 and Stage 2 paths. Exact rewrite abandon additionally copies
the blocked body onto `outbound.no_reply.abandonedContent`. There is no review-and-approve /
resend flow yet (see *What's Not Here Yet*), so a false positive currently means the agent's send
is dropped and must be re-requested.

### Stage 2.5: Escalation Judge — tier-keyed disclosure gate (implemented; `autonomy.gating: tier` only)

Stages 1 and 2 catch *leaked internal content*. Stage 2.5 catches *over-disclosure to a recipient who isn't trusted enough to receive it* — sharing the principal's availability with an unknown sender, or another contact's details with someone who has no business seeing them. It runs only if Stages 1 and 2 both pass (#948, #949).

The policy is **deterministic code**; the LLM does only the natural-language classification. The escalation judge classifies the outbound body into a `DisclosureClass`, and `applyDisclosurePolicy(recipientTier, disclosureClass)` decides `allow` or `escalate`:

| Disclosure class | unknown | known | trusted | principal |
|---|:---:|:---:|:---:|:---:|
| `public` (a meeting exists, "best to email") | ✅ | ✅ | ✅ | ✅ |
| `principal-context` (CEO's availability, location, opinion) | escalate | ✅ | ✅ | ✅ |
| `third-party` (anything about another contact) | escalate | escalate | ✅ | ✅ |
| `confidential` (financials, legal, private-thread content) | escalate | escalate | ✅ | ✅ |

(`blocked` recipients receive nothing; they're dropped upstream and guarded here.)

- **Recipient tier** is the contact's `tier` (`contact.tier`), not the legacy `trust_level` column — that column was retired in the contacts redesign. The principal-bypass that the old `trust_override` redactor config provided is now structural (the immutable CEO contact UUID), and `trust_override` was removed (#949).
- **Fail-closed.** Any LLM failure (timeout, malformed verdict, provider error) resolves to `decision='escalate'`. A configured-but-throwing judge yields a `disclosure-gate-error` finding and blocks. When **no** escalation judge is configured, Stage 2.5 is a no-op pass.
- **Wiring (#1870).** Bootstrap builds the `EscalationJudge` before the filter and passes it in (`src/dispatch/outbound-filter-wiring.ts`). Before #1870 the filter was built without it, so Stage 2.5 never ran in production. Startup logs whether the gate is `active` (info) or inactive (warn: `no-judge` / `judge-disabled`). `escalation.judge.enabled: false` turns off both Gate C's classifier and Stage 2.5.
- **Unrestricted-tier bypass (#1225, #1870).** Stage 2.5 returns no findings, *before* any classification call, for any tier whose policy entry allows every disclosure class. Today those tiers are `principal` and `trusted`. The rule is derived from the table, not a tier list, so a future tier gets the bypass exactly when its entry is unrestricted. Running the judge there could only add a fail-closed false block, for example on a transient judge failure for principal-bound mail such as the daily recap. A structurally verified sole-principal recipient is skipped the same way, mirroring Stage 2.
- **Principal-directed bypass (#1870).** Stage 2.5 does not block a send the principal directed. Send skills set `principalDirected` with `isPrincipalDirectedSend()`: true for a **live principal turn** (`isLivePrincipalTurn`, the same notion as the `elevated` gate), or when the principal approved the exact action (`humanApproved`). Principal *lineage* is deliberately not enough. A heartbeat-woken or scheduled principal-lineage task can keep principal standing through the bypass ladder, but it composes its content autonomously, so it gets the gate. A scheduled send the principal set up earlier is therefore still gated; if it blocks, the principal is notified. Otherwise the gate would block the principal telling a `known` contact a third party's surname (the 2026-09-17 case in #1815). The bypass applies to Stage 2.5 only; Stages 1 and 2 still run. A sender that omits the flag gets the gate. Dispatcher-routed replies never set it: they answer the inbound sender, so that sender's tier governs.
- **Failed tier lookup stays fail-closed (#1870).** The gateway fails *open* when the recipient's contact lookup throws: the send proceeds with `recipientTier='unknown'`. Stage 2.5 deliberately does **not** follow suit. It evaluates at `unknown`, so anything beyond `public` blocks. The gate is an allow-list keyed on tier, and skipping it on a lookup failure would grant an unresolved recipient the most permissive outcome. A deny-list check (the gateway's blocked-contact check) can fail open safely; an allow-list cannot. The cost is bounded. Principal-directed sends and sole-principal recipients still pass, and the block is not silent: it publishes `outbound.blocked` and notifies the principal. The finding detail carries `(recipient tier unresolved: contact lookup failed)`, so an outage-caused block can be told apart from one on the merits.
- **Shared policy module.** Both this disclosure gate and the [Gate C action gate](09-contacts-and-identity.md#layer-4-tier-based-action-gate-gate-c) import the same `src/autonomy/escalation-policy.ts` tables (`DisclosureClass`, `ActionConsequenceClass`). The action gate adds a reversibility axis (`none` → `reversible-internal` → `reversible-external` → `irreversible`) and a `isThirdPartyFacing` runtime flag the judge resolves per-invocation.

A Stage 2.5 escalation surfaces to the CEO the same way as a block: the finding names the disclosure class and recipient tier (never the offending value), so the audit event and CEO notification stay principal-safe.

### Value-aware browser secret redaction (v0.35.0)

A complementary defense on the tool-output side, upstream of the outbound filter. When a
secret is injected into the browser by reference (`web-browser` `secret_ref`), the value is
never returned to the LLM in the first place: it is tracked per browser session and scrubbed —
raw plus its URL- and HTML-encoded variants — from the returned page content, the page URL,
and any error messages, so a hostile page cannot reflect the injected credential back into the
model's context. Screenshots are suppressed on any action that fills a secret, since an image
cannot be value-redacted. See [spec 03 — Output Sanitization](03-tools-and-execution.md#output-sanitization).

### Sign-in code scrub (#2017)

A one-time sign-in code is not something the content filter can catch. Stage 1 `SECRET_PATTERNS` do not match a six-digit code, and the Stage 2 judge is skipped when the principal is the sole recipient and fails open when unreachable. So the judge is no longer the only line for these codes, and the scrub below does not depend on it. It exists because a delegated sign-in ([ADR-050](../adr/050-external-verifications-as-first-class-state.md)) legitimately moves a code through the coordinator, and the code must go only into the challenge that asked for it.

An in-memory tracker holds the code values of live sign-in verifications (registered when `web-browser` types one, when the principal relays one on an inbound while an `sms` or `app` verification is open, and when ceo-inbox returns one for an `email` verification). Every tracked value is then **replaced with `[sign-in code]`, not blocked**, on three paths:

- **Tool inputs.** The execution layer scrubs every string of every tool's input, default-deny, except `web-browser` ([spec 03](03-tools-and-execution.md#sign-in-code-scrub-2017)). That covers progress notes, scheduled-job payloads, documents, reports to the principal, memory writes and every send skill. A send containing a code goes out with `[sign-in code]` in its place; the turn does not fail.
- **Replies.** The dispatcher scrubs the coordinator's reply and its note for the principal once, at the top of `handleAgentResponse`, so every relay path built from them (rewrites, approvals, bullpen filing, no-reply audit records) carries the scrubbed text. **This is a deliberate deviation from the design's "outbound filter Stage 1" placement.** Stage 1 only blocks, and the principal chose replace-not-block, so the rule lives where the reply is still editable. Stage 1 is unchanged.
- **Extraction.** The checkpoint transcript is scrubbed before fact and relationship extraction, so a code never becomes a knowledge-graph fact.

The raw stored message record (working memory, `audit_log`, `llm_call_archive`) is not scrubbed: the principal accepts single-use codes there. Over-capture within the narrow window of an open verification is accepted (a stray 6–8 character number in the code reply is masked); under-capture is the failure to avoid. The tracker is in memory, so a restart drops tracked values.

### Bulk Export Gates (#201)

Where the content filter guards *message bodies*, a separate set of gates guards *bulk data
leaving the building* — email attachments through the `OutboundGateway` and Google Workspace MCP
exports (`create_drive_file`, `create_sheet`, `append_table_rows`). Three deterministic gates apply:

1. **Item-count threshold** — an export exceeding the configured item count escalates for CEO approval.
2. **Non-contact destination allowlist** — exports to destinations that are not a known contact are
   permitted only for `confidential`+ data (unknown destinations otherwise escalate).
3. **Sensitivity ceiling** — `restricted`-tier data is never bulk-exported.

Skills tag exported data for sensitivity resolution via an `export_items` input (with a per-attachment
`node_id` resolved against `kg_nodes`); an agent-supplied `sensitivity` can only ratchet *up*, never
downgrade the resolved value. CEO approval notifications for a gated export include the export item
list. The authoritative gate definitions and sensitivity-resolution rules live in
[spec 06 — Audit & Security](06-audit-and-security.md#data-sensitivity-classification).

---

## Audience Partitioning (coordinator prompt guidance)

The content filter (above) is the *detection* layer — it catches principal-private or internal
content that has already leaked into an external-facing body. A complementary *prevention* layer
stops the leak from being composed in the first place, at the point where the coordinator decides
what to send.

This prevention layer is implemented as **coordinator prompt guidance**, not a skill or payload
field. The `agents/coordinator.yaml` system prompt (under `## Audience Awareness`) instructs the
coordinator: when a single interaction calls for both an **external reply** *and* a **principal
status update**, treat them as two independent outbound actions —

1. the external reply (composed for the external recipient only), and
2. a **separate** outbound call to the principal via `email-send` / `signal-send`,

— and **never** address the principal in a body that also reaches an external recipient.

> **Implementation note:** An earlier design (a dedicated `compose-reply` skill plus an
> `AgentResponsePayload.sidebar` field, PR #907) was **closed unmerged**. What shipped (PR #908)
> is the prompt-guidance mechanism described above. There is **no** `compose-reply` skill and
> **no** `sidebar` payload field in the codebase — do not document them as existing.

---

## Caller Verification

For skills declared with `sensitivity: elevated`, the execution layer requires a verified
`CallerContext` confirming the instruction came from the real CEO before proceeding. This guards
against prompt injection attacks that attempt to trigger high-consequence actions.

The verification mechanism is a cross-channel confirmation (GHSA-p49r-jqh2-v668). The elevated gate
requires a live principal turn, which only an authenticated inbound gets. When a request matches
the principal on a channel that does not authenticate the sender (SMS, or email failing SPF, DKIM
or DMARC or whose SPF pass is not aligned with the From domain), the execution layer files an approval marked `requester_unverified`. Delivery sends it
only to a verified channel (Signal, Slack or the phone app), at most 3 an hour, and the action
runs when the principal approves it there. See [spec 14](14-autonomy-engine.md#unverified-principal-requests).

Trust levels used for gating: see [06-audit-and-security.md](06-audit-and-security.md#trust-gated-actions).

---

## Display Name Sanitization

Inbound messages are checked for mismatches between the platform-verified sender identity and
the display name claimed in message headers. A `From: Jane Doe <attacker@evil.com>` header
is flagged: the display name matches a known contact but the address does not.

Flagged messages are tagged `sender_verified: false` in `InboundMessage.metadata`. The
Coordinator's system prompt instructs it not to take consequential actions on unverified messages
without cross-channel confirmation.

---

## Known Deficiencies

- **Cross-channel caller challenge** — role-based caller verification gate exists, but the cross-channel challenge/response flow is not built.
- **Display-name mismatch check** — no flag when a display name matches a known contact but the address does not.
- **CEO review/approve/edit/discard flow** — no review-and-approve / edit / discard flow for blocked messages.
- **Web UI for `outbound.blocked`** — no web UI for reviewing `outbound.blocked` events.
- **Per-recipient outbound rate limiting** — not implemented.
- **Blocklist skills** — no `outbound-block` / `outbound-unblock` management skills.
- **Stage 2 follow-up: tone/persona checks** — tone alignment and persona consistency checks; the judge prompt can be extended without further plumbing changes.
