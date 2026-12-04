# Recipient-aware drafting

Issue #2753. Drafts follow who the recipient is. The office voice guide stays global. Two facts on the contact carry what is particular to that person.

## What the block contains

Built in code from the contact ids the draft targets (ADR-046's injection rung). Fixed items, not every fact:

- title, organisation, role
- `relationship_to_principal` — who they are to the principal
- `how_principal_writes` — greeting, sign-off, length, formality, humour
- KG edges between that contact and the principal
- how much they correspond: the contact row's inbound and outbound counts, plus `sent_sample_count` on the writing note when a fill stored one

When the knowledge graph is off, the block is still built from the contact row: title, organisation, role and correspondence counts. Both notes read as not stated. Nothing is filled and nothing is written. Construction logs that once, at info, and not again per turn.

The block is capped at 3500 characters. Connections go first, then recipients from the end of the collected list, and one recipient always remains. The list stays in collection order. There is no closeness score, no guardedness rank, and no per-contact setting.

## Where the two keys come from

Both are exact-key facts on the contact's KG node. Sensitivity is confidential. No new edge type and no new table.

`relationship_to_principal` is written from the principal's own statements via `extract-facts`, and only when the speaker is the principal (`taskMetadata.originator.systemRole`). The attribute has to already be that key. A trusted colleague's statement stays an ordinary fact, so inference can still fill the key. On a first draft that still has no relationship, the same model call that writes the note sees the contact's existing facts (attribute and value, capped) and may return a relationship. It writes one only when the reply is non-null, and it does not infer closeness from a job title. Edges to the principal stay in the block as Connections and are not copied into the fact. Inference does not replace a value the principal stated.

`how_principal_writes` is written two ways:

- The weekly `voice-learn` pass. An edit that shows up for one recipient is written onto that contact, with no proposal. When a real note is already there, one fast call revises it ("keep it to two sentences") instead of replacing it. A `no prior mail` marker is replaced. A pattern across recipients is still a guide edit the principal approves.
- The first draft to someone with no note. At turn start, whichever writing agent is composing, including a delegated draft. One page of mail the principal sent to that contact, across every live mailbox, newest first, about twenty messages. The contact's own mail is not read. One fast-tier call writes the note, and the relationship when that key is missing. Nothing found stores `no prior mail (checked <date>)` so the next draft does not search again. The search and the call share one six-second deadline. On failure or timeout the draft proceeds with what is already known, and that contact is skipped for about an hour. No marker is written for an unreadable mailbox, so a false "no mail" does not stick. A mid-turn refresh does not wait for this fill. It renders stored facts and starts a missing fill in the background. The next draft sees it.

A statement from the principal sets `stated_by_principal`. Inference checks that flag and leaves the fact in place.

## Injection

Turn start, for `coordinator` and `ceo-inbox` only, after resolved entities and before history, on the `recipient_context` budget tier. If it does not fit, the draft proceeds without it. A later tool call that passes a recipient contact id refreshes the block before the next model call, from stored facts only. Ids come from the inbound sender (when that sender is not the principal) and recipient fields on tool calls (`to`, `cc`, `bcc`, `recipient`, `add_to`, `add_cc`), To before Cc. A UUID in free text, in a resolved-entity block, in an ordinary tool-result field, or in a delegate's `resolvedContactIds` (parsed from the specialist's reply text) is not a recipient. The principal's id is left out. A tool call that names a recipient the block does not yet cover is held once, not run: the next model call has that recipient's block and rewrites the message before calling again. A recipient held once is not held again, so a contact the block cannot show does not loop.

### Recipients a send does not name (#2855)

The hold above sees only the contact ids a call's input names. A reply's To comes from the message it answers, and an address-only field names no contact, so those calls ran without the block. For the send and draft tools (`email-send`, `email-reply`, `email-draft-save`, `signal-send`, `sms-send`, `slack-send`, `ceo-inbox-draft-compose`, `ceo-inbox-draft-reply`, `ceo-inbox-draft-edit`), `SendRecipientResolver` adds who the call is really addressed to:

- raw addresses, through the contact's email identity (never Curia, an automated sender or the principal);
- for a reply, the people its handler would address, derived as the handler derives them (reply-all, sender-only, or an explicit `cc`). Only a sender-only reply on the primary account can stop at the turn's own sender or Curia's `inbound.message` log. Any other reply reads the message it answers from Curia's mailbox, or for `ceo-inbox-draft-reply` the principal's mailbox, after the input passes the handler's own checks. The test-mode suite has no mailbox, so it does not measure a later-turn reply-all.

Those recipients go through the same hold, once per turn, and rank right after the sender in every later block build. A lookup that fails or times out holds only on the ids the input names: this is a tone aid, not a gate.

The preamble tells the model the block is the register source. The coordinator's "query preferred style" step and ceo-inbox's entity-context step stay for triage and standing instructions. The YAML prompts are not grown.

The model chooses the register from the relationship, the writing note, role, title and organisation, and from the thread itself: who wrote, who they speak for, what they hope for. Only where both leave it unsure, professional-warm. An organisation recipient's section adds one line: write to the people the thread names, such as who invited and on whose behalf. An organisation inbox has no relationship of its own; in finesse case 56b the foundation's events address got a correct but impersonal decline that never thanked the board chair it wrote for. Writing as the assistant shifts tone less than writing as the principal. With several recipients, it writes for the one who needs the most care. Code does not rank or classify the relationship.

## What must not leak

The block and both keys are drafter context. They are not quoted or paraphrased to a recipient, including Cc. Stage 1 of the outbound filter blocks the preamble phrase and either key, in the body or the subject, except a message only the principal reads. The rendered heading is not one of those phrases. The outbound judge's category (e) covers a paraphrase. A greeting the principal actually uses is not a leak.

## Known limits

Out of scope: the gap between written warmth and actual feeling; a relationship that just changed; what the principal is comfortable admitting; one person in two roles; inferring closeness from the calendar; an explicit trust or closeness field.

`ceo-inbox-sent-observe` keeping a sample of principal-alone unmatched sent mail for the weekly pass is not in this change. Existing instances fill the note as Curia writes to each person.

#2604 ("who's on this" for To and Cc) is not in the repo. This change does not share a module with it. The recipient lookup is `collectRecipientContactIds` and `sampleSentToContact`.

## Checks that are not the release gate

`tests/scenarios/cases/62a`, `62b` and `62c` are `release_gate: false` and are not part of the finesse benchmark. They need a maintainer-approved run: two contacts in the same role with different notes, a role with no history, and a draft that does not quote the block. The finesse v1 baseline is unchanged and was not re-run.
