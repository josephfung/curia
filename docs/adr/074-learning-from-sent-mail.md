# ADR-074: Learning from the principal's sent mail

Date: 2026-12-11
Status: Accepted

## Context

ADR-029 had Curia watch the principal's Sent folder through three loops: voice (how the
principal writes), shadow (what Curia would have drafted, scored against what was sent) and task
completion (a sent reply settles an open task). Task completion was hybrid: confident matches
applied, the rest became questions to the principal. Two gaps remained (#2960):

- A sent email often settles a decision, makes a commitment or changes a plan ("moving the
  review to Thursday"), and none of that reached the knowledge graph or the task list unless the
  principal repeated it to Curia.
- The question flow made the principal maintain the to-do list. The maintainer's call: Curia
  maintains it, and a wrong guess is cheaper to undo than a stream of confirmations is to answer.

The pass also ran as a daily agent cron, which spent a model call every day whether or not
anything had been sent.

## Decision

**Trust model for sent mail.** Sent mail is something the principal wrote or chose to forward,
and read. An injection in it is a misleading email that the principal has already read, which is
a human check of its own. Inbound triage already acts on raw unread mail, including contact
updates, so sent mail is not treated as less trustworthy than inbound mail, and the sent path
carries no defences that only an attacker would need. The safeguards that remain serve other
ends:
- *Accuracy:* quoted history is stripped, the subject is flagged as possibly the other party's,
  the model reads full bodies, and a description shown clipped is never rewritten.
- *Irreversibility:* done or cancel on a task with subtasks is asked about.
- *Correctness:* the send ledger checks (fail closed, six-day age limit), the settled-sends
  record and per-entry leniency.
- *Inputs the principal does not read:* a recipient's display name comes from the sender's From
  header, so a recipient with no contact is matched by address and a name match never redirects
  to a contact. The inbox agent reads inbound mail before the principal does, so it does not pin
  the sent-pass tools.

**Five loops, not three.** Voice, shadow and completion stand. Two are added: plan change (a sent
email moves or drops a dated task) and facts (decisions, commitments and other durable facts the
principal states).

**Confident judge verdicts apply without asking; unconfident ones do nothing.** This replaces
ADR-029's hybrid auto/confirm for task completion. The judge returns a confidence with each
verdict, and an unconfident verdict is dropped, not turned into a question. Asking is the cost
this decision removes, and every applied change records what it did so it can be undone. Two
cases still ask, with a confirm item: the draft-gone check from #2920 (a task waiting on a draft
that has disappeared) and the subtask exception below.

- *Exception: done or cancel on a task with subtasks* becomes a silent confirm item in the
  learning digest. The cascade to subtasks cannot be undone. If the subtask lookup fails, the
  task takes the same route.
- *Undo records, not questions.* An applied change leaves a change-undo item in the digest; the
  principal undoes it through the digest-resolve tool's undo action.

**No notifications for task upkeep or facts.** The digest is where they surface. A ping per
tidied task would bring back the interruption this ADR removes.

**The heartbeat drives the pass, in code.** The daily agent cron is retired. A tick with no new
sends makes zero model calls.

**A mailbox's first pass starts from now.** Mail sent before the feature was enabled is not
back-filled: a first run would judge months of history at once, and old sends would complete
tasks that were long since settled.

**Failures hold the watermark; there is no retry cap.** When the judge or fact extraction fails,
the watermark stays put, an error is logged, and the mailbox's next sent-pass slot retries the
same sends. The maintainer's call: a failure here is an outage or a bug, not an injection, and a
cap would silently skip the sends that happened to be unlucky. The cost is that a send that
always fails stalls its mailbox until fixed, loudly. Each attempt, failed or not, is recorded as
the mailbox's last pass, so retries follow the mailbox's cadence (as the old daily cron did), not
every 15-minute tick; only a backfill still draining runs again on the next tick.

**Holds are for outages and bugs, not ordinary model mistakes.** A model answer is thrown out
whole only when it is structurally broken: not a list, the wrong number of emails, or labels
outside the lists it was shown. Anything else wrong in it (an unsure or unrelated verdict, an
invalid change or date, a malformed fact) drops that one entry, counted in the result, and the
rest stands. Holding for those would stall a mailbox on normal model output, with no cap.

**A send is judged, and read for facts, once.** A per-mailbox record of settled sends is written
once their verdicts or facts are saved, and pruned as the watermark passes them. A held watermark
re-reads the window; without the record, a send whose candidate was already consumed and whose
task was closed would be judged again without its own task (so a related task could take a
confident wrong verdict), and its facts re-extracted. If the record can't be read, the judge and
facts don't run and the watermark holds.

**Sends older than six days are not judged or read for facts.** The send ledger lives in scratch
documents that expire after seven days (`documentWorkspace.scratchTtlDays`); past that, Curia's
own sends would look like the principal's. A long hold or a backfill can reach such sends; they
are counted as skipped and logged at error. Voice and shadow are unaffected.

**Sends past the per-run cap are counted and logged, and the watermark advances.** Holding the
watermark for volume would re-read the same newest sends every tick. A rare heavy hour leaves some sends
unjudged, visibly.

**The send ledger fails closed for the task and fact loops.** If the ledger read that tells
Curia's own sends from the principal's fails, neither loop runs. Treating Curia's own mail as the
principal's would write Curia's words into memory as the principal's decisions.

**A task-completion refusal does not fail the pass.** A refusal (for example, restricted
autonomy blocks the write) is logged at error, queued candidates persist, and the pass reports
success. Failing the pass would re-run the whole judge every tick for a condition that will not
clear on retry.

**Quoted reply text is stripped before the model sees it.** The quoted part of a reply is other
people's text, including forwards. Stripping it keeps instructions inside quoted mail from
reaching a judge whose confident verdicts now apply, and keeps facts about third parties from
being attributed to the principal.

**Facts may create entities.** A sent email about a person or company not yet in the graph
creates the node. The alternative, attaching facts only to existing entities, loses the first
mention, which is when the principal usually says the most.

**Canonical person facts redirect to the contact record, as memory-store does.** That includes
email and phone, under the contact layer's own validation (a primary email must be one of the
contact's verified identities); a refused write keeps the fact in the graph. Principal-locked
fields (such as the principal's timezone) stay in the graph. A recipient with no contact is
matched by address, and a node matched only by name never redirects canonical fields, since a
same-name match can hit another person.

**Fact rules are deliberately not shared with the triage prompt.** Triage reads inbound mail,
where the content is evidence about the sender. Sent mail is evidence about the principal, who
is the speaker. Shared wording would blur whose facts they are and would grow the triage prompt
under its budget (ADR-046). The sent-mail prompt keeps a source comment pointing at the triage
rules so a maintainer changing one sees the other.

## Consequences

- The to-do list tracks what the principal actually did without any prompting, and Curia learns
  decisions and commitments from mail it never saw as a request.
- A confident-but-wrong verdict changes state before anyone looks. Undo and the confirm exception
  for cascading changes bound this; they do not remove it. Injection into the judge is
  mitigated by quote stripping and the confident-only rule, not eliminated.
- A persistent judge or fact failure stalls that mailbox's sent pass, by design. A held run still
  reports success, so it does not count toward the sent-observe failure counter; it shows as an
  error log on every run and, once the hold outlasts a few days, as the `held_since` escalation
  to an error naming how long the watermark has been held. A completion refusal does not stall it.
- A heavy hour past the per-run cap leaves some sends unjudged. Logged, not retried.
- The retired daily cron removes a standing model cost; the pass costs a call only when mail was
  sent.
- Amends ADR-029 (the loop count and the completion flow). The voice and shadow loops, and ADR-071's
  writing-style document, are unchanged.
