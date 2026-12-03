# Recipient-aware drafting

Issue #2753. Drafts follow who the recipient is. The office voice guide stays global. Two facts on the contact carry what is particular to that person.

## What the block contains

Built in code from the contact ids the draft targets (ADR-046's injection rung). Fixed items, not every fact:

- title, organisation, role
- `relationship_to_principal` — who they are to the principal
- `how_principal_writes` — greeting, sign-off, length, formality, humour
- KG edges between that contact and the principal
- how much they correspond: the contact row's inbound and outbound counts, plus `sent_sample_count` on the writing note when a fill stored one

The block is capped at 3500 characters. Connections go first, then the least guarded recipients, and one recipient always remains. There is no closeness score and no per-contact setting.

## Where the two keys come from

Both are exact-key facts on the contact's KG node. Sensitivity is confidential. No new edge type and no new table.

`relationship_to_principal` is written from the principal's statements via `extract-facts`, which routes a relationship attribute onto this key. A first draft also copies relationship facts already stored under other keys, and edges to the principal, into this key. The originals stay. Inference does not replace a value the principal stated.

`how_principal_writes` is written two ways:

- The weekly `voice-learn` pass. An edit that shows up for one recipient is written onto that contact, with no proposal. A pattern across recipients is still a guide edit the principal approves.
- The first draft to someone with no note. Before drafting, whichever writing agent is composing, including a delegated draft. One page of mail the principal sent to that contact, across every live mailbox, newest first, about twenty messages. The contact's own mail is not read. One fast-tier call writes the note. Nothing found stores `no prior mail (checked <date>)` so the next draft does not search again. The pass times out (eight seconds for the page, eight for the model). On failure or timeout the draft proceeds with what is already known and the next draft retries. No marker is written for an unreadable mailbox, so a false "no mail" does not stick.

A statement from the principal sets `stated_by_principal`. Inference checks that flag and leaves the fact in place.

## Injection

Turn start, for `coordinator` and `ceo-inbox` only, after resolved entities and before history, on the `recipient_context` budget tier. If it does not fit, the draft proceeds without it. A later tool result that names a new contact id refreshes the block before the next model call. Ids come from the inbound sender (when that sender is not the principal), resolved-entity blocks, and contact UUIDs in the task or a tool result. The principal's id is left out. Delegated drafts get the same block: the specialist's task carries the contact ids, and ceo-inbox is a writing agent.

The preamble tells the model the block is the register source. The coordinator's "query preferred style" step and ceo-inbox's entity-context step stay for triage and standing instructions. The YAML prompts are not grown.

No history and no stated relationship: tone comes from role, title, organisation and the KG. Where doubt remains, professional-warm. Casual only on positive evidence. Writing as the assistant shifts less than writing as the principal. Several recipients: the most guarded one sets the tone. Guardedness is ranked in code from the text of the two facts (a board chair outranks a friend; unknown outranks a friend).

## What must not leak

The block and both keys are drafter context. They are not quoted or paraphrased to a recipient, including Cc. Stage 1 of the outbound filter blocks the heading phrase and either key, except a message only the principal reads. The outbound judge's category (e) covers a paraphrase. A greeting the principal actually uses is not a leak.

## Known limits

Out of scope: the gap between written warmth and actual feeling; a relationship that just changed; what the principal is comfortable admitting; one person in two roles; inferring closeness from the calendar; an explicit trust or closeness field.

`ceo-inbox-sent-observe` keeping a sample of principal-alone unmatched sent mail for the weekly pass is not in this change. Existing instances fill the note as Curia writes to each person.

#2604 ("who's on this" for To and Cc) is not in the repo. This change does not share a module with it. The recipient lookup is `collectRecipientContactIds` and `sampleSentToContact`.

## Checks that are not the release gate

`tests/scenarios/cases/62a`, `62b` and `62c` are `release_gate: false` and are not part of the finesse benchmark. They need a maintainer-approved run: two contacts in the same role with different notes, a role with no history, and a draft that does not quote the block. The finesse v1 baseline is unchanged and was not re-run.
