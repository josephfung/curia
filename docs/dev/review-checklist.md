# Pre-PR review checklist

Read your diff against this list before opening a PR. Each line is a finding class
CodeRabbit raised repeatedly on curia from August to November 2026 (644 findings over
207 PRs). The checks CI can run are already tests (`tests/unit/changelog-format.test.ts`,
`tests/unit/integration-db-hygiene.test.ts`); this list covers the ones that need judgment.
How reviewers weigh findings, including what not to raise, is in `docs/dev/reviewing.md`.

## Logic and failure paths

- **Sibling paths:** for every guard, filter or fix you add, grep for the other call sites, queries and install paths that need it too. When you change one path, list every parallel one in the PR description (the other channels, mailboxes, branches of the switch, the voice path beside the text one) and say which you changed and why the rest need nothing. *(edge cases; ~5% of all findings are this alone, and the review stage's most valuable catch)*
- **Failure outcomes:** when a write may have committed before it threw, report "unknown", not "failed"; never report success when only a later step succeeded. *(error propagation)*
- **Best-effort steps:** decide whether each new catch must propagate, or is best-effort; say which in a comment, and normalize what propagates to `AgentError`. *(error propagation)*
- **Check before work:** authenticate, authorize and validate before buffering, writing or sending, not after. *(authz / trust boundary)*
- **Who can reach this:** for a new path, name who can trigger it (principal, contact, unauthenticated sender, another agent) and which check stops the rest. *(authz / trust boundary)*
- **Check-then-write:** put the check and the write in one transaction or under a lock; handle a 23505 race. *(concurrency)*
- **Stale responses:** in the console, ignore a response that is not for the latest request; keep side effects out of state updaters. *(console UI state)*
- **Bounds:** every external call, query and listener gets a timeout, a size or row bound, and a teardown. *(timeouts / leaks)*
- **Pages and caps:** follow the cursor past the first page, and filter before applying a row cap. *(pagination)*

## Fix rounds

A review fix is new code no reviewer has read yet: about half of what CodeRabbit still found after the JustWork panel was in code that fix rounds wrote (2026-12-11 review-stage analysis). Before pushing a fix, read it as a first review would, hardest for these:

- **Text length and indexes:** counting, slicing or truncating text that may hold emoji works in UTF-16 code units; never cut between the halves of a surrogate pair, and check that a loop over text always advances (#2956 looped forever on an emoji title). *(Unicode / length math)*
- **Optional values:** an optional argument, field or config value the fix now reads can be `undefined` or `null`; handle it on purpose, not by accident (#2965 dropped tasks with no mailbox). *(undefined optional arguments)*
- **New filters and early returns:** a guard, filter or early return added to fix one case can drop or skip another that should pass; name what it excludes and check each excluded case should be. *(fix drops a case)*
- **Prompt and template rules:** a rule added to a prompt, template or judge fires everywhere it is read, not only on the finding's case; check it against the other cases that reach it (a rule that blocked legitimate introductions; one that offered evenings for a "morning walk"). *(prompt rules with side effects)*
- **Output exactly once:** a fix that adds a send, a signature, a log or a notice on one path can double it on another, or skip it on a third; trace each path to its output. *(double or missing output)*

## Inputs and text the model reads

- **Normalize at the boundary:** trim, reject whitespace-only and empty entries, reject a YAML root that is not a mapping, store the canonical form. *(input validation)*
- **User-keyed lookups:** use own-property lookups or `Object.create(null)` for objects keyed by user or model data. *(input validation)*
- **Untrusted text in prompts:** pass it as labelled data, never as instructions; strip newlines, separators and control characters first. *(prompt-data injection)*
- **Manifest and prompt text:** read each `tool.json` description, agent YAML line and `SKILL.md` claim against what the handler actually does. *(model-facing contract)*
- **Times:** user-facing times go through `toLocalIso()` with an IANA zone; date-only values stay dates. *(timezone / dates)*
- **Logs:** log ids, counts and hosts, not message content, raw identifiers or full URLs. *(log hygiene)*
- **Operator notices:** a notification whose audience is `operator` (`src/notifications/audience.ts`) carries no principal content — system names, ids, counts, error codes and console links only. No objectives, message text, sender addresses, or model-supplied detail values. The one exception is a principal mailbox's label ("Work") in the `mailbox_outage` notice, which ADR-068 allows. *(privacy / ADR-068)*

## Tests, docs and migrations

- **Test each new branch:** assert returned values and audit rows, not just that a call happened. *(missing or weak tests)*
- **Tests can fail:** no test that passes with the behaviour wrong (assertions only behind an `if` or `catch`, a `try` that swallows the failure); each negative case's fixture passes every guard except the one under test. Disable the guard under test (or restore the old behaviour) and watch the assertion fail, not an import. *(tests that can't fail)*
- **Own your rows:** integration tests clean up and count only rows they created; never assert on table-wide counts. *(test isolation)*
- **Scenario checks:** each critical check must fail a wrong run and pass a correct one; bind it to the specific tool call or task. *(scenario / smoke precision)*
- **PR size against the issue's `size:` label:** count production lines (tests and docs excluded); split or relabel before opening. *(scope creep)*
- **Docs follow code:** re-read every spec, ADR, `docs/dev` page and code comment that describes the behavior you changed. *(doc drift)*
- **Migrations:** never edit an applied migration (add a new one); schema-qualify; make downgrades preserve pre-existing rows. *(migration safety)*
- **Shell:** quote and default variables deliberately (`-` vs `:-`), and treat a failed probe as "unknown", not "absent". *(shell robustness)*
