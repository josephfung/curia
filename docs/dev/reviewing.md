# Reviewing Curia changes

The starting point for anyone reviewing a Curia PR: CodeRabbit (through `.coderabbit.yaml`), the agents that review a PR before it opens, and people. It says which standards apply, how to weigh a finding, and how to review each kind of test. It links to the standards rather than repeating them.

## The standards

- **Code conventions:** `CLAUDE.md` covers TypeScript (ESM, no `any`, strict null patterns, CommonJS imports), error handling (`AgentError`, no empty catches, skills return results rather than throw), logging (pino, no `console.log`), the database (parameterized queries, migration numbering), where tests live, and how to add tools, agents and channels.
- **Finding classes that keep coming back:** `docs/dev/review-checklist.md` is the author's self-check, distilled from 644 past review findings. A diff that trips one of its lines has a real finding.
- **Judgment calls:** `docs/dev/principles.md` covers where a behavior fix belongs, what counts as evidence, the single-principal threat model, and what goes to the maintainer.
- **Decisions already made:** the ADRs in `docs/adr/` and the specs in `docs/specs/`. A change that contradicts one is a finding. A finding that would reverse one goes to the maintainer, not into the PR.

## Weighing a finding

A finding costs a fix, a re-review and sometimes a paid test run. Each one has to be worth that. In November 2026, review rounds kept asking for wider heuristics, more test cases and more guard options. Each request was reasonable on its own, but together they grew code and tests that then drew the next round of findings.

### Raise a finding when

- **It has a realistic failure scenario.** Name the concrete inputs or state, and what goes wrong. "Could in theory", "for robustness" and "consider also handling" are not findings.
- **It breaks a send, write or hide path.** That covers who gets a message, which address it goes to, what personal data leaves, whether an approval is needed, and what gets deleted or hidden. These stay strict: flag anything that could send to the wrong person, leak, skip an approval or lose data.
- **It's a correctness bug a test would catch:** a wrong result, a swallowed error, a missing await, an unbounded query, a broken migration.
- **It breaks a standard above**, or trips a line on the checklist.
- **The diff adds a guard that blocks no new access.** An access or read check on data agents can already reach through the knowledge graph, the document workspace or another tool is overbuilt (`principles.md`, "Security and privacy"). Ask for it to be removed, not extended.

### Don't raise

- **Races that need two concurrent actions by the principal.** Curia serves one principal, so these don't happen in practice. Real single-user bugs still count.
- **Defenses against implausible spoofs on everyday paths.** Curia is held to a human assistant's standard. Don't add friction to daily use to stop an attack that needs an unrealistic setup. Send, write and hide paths keep their strictness.
- **Wider coverage for heuristics that fail closed.** Quote and forward detection, trigger patterns and similar code withhold or over-block when they miss, so a miss costs an extra question, not a leak. Ask for wider coverage only if the miss sends something, leaks something or skips an approval. Don't ask for more languages, formats or variants for their own sake.
- **New guards, options or config keys without a failure scenario.** If a guard is warranted, say what simpler change was considered (removing the capability, narrowing an input) and why it doesn't work.
- **Guarantees beyond what the feature is for.** Judge the PR against its description and the issue it closes. Delivery proof for a notification, an audit trail nobody reads, retries or a new outcome state are new capabilities, not fixes. Mention the cost if you think one is worth having, as a follow-up, never as changes requested. On #2714, review rounds added about 1,100 lines to prove one confirmation email was delivered, reaching into the outbound queue, and all of it was cut ("it's an email notification").
- **Behavior that existed before the PR, in code outside the diff,** unless the change makes that code newly reachable. Raise it as a follow-up (a note in the review body, or an issue), not as changes requested.

### Broadly acceptable

None of these is worth a finding when the change is otherwise sound:
- **Pre-existing style or structure** in code the diff doesn't touch.
- **A reasonable design the author chose** over one the reviewer would have picked, when both work.
- **Small duplication**, in tests especially, where sharing the code would hide what each test does.
- **Comments that explain why** rather than what. Long ones are fine when the reason isn't obvious.
- **Wording, formatting and style nitpicks** in docs, comments and test cases, unless the text is wrong or misleads.

### When to stop

A finding that is fixed is closed. Review rounds in December 2026 kept reopening fixed findings with the next variant of the same case, and each fix drew the next. On #2846 an authentication guard went from one batch to the whole conversation, then toward a schema change. On #2843 a stale-draft check grew over five commits before it was removed as overbuilt. On #2856 a recipient-ranking rule was asked for in a fourth ordering, each needing more recipients in one round. The maintainer stopped every one of these chains.

- **A fix that closes the reported case closes the finding.** Raise a new variant only as a new finding that stands on its own: a realistic failure scenario, on a send, write or hide path or a correctness bug. "The same problem in a different order" is not enough when each variant is less likely than the last.
- **The second escalation goes to the maintainer.** If a fixed finding still looks open after two rounds, say so in the review body and leave it. Don't request changes for it again.
- **Weigh the finding by what the feature is for.** Advisory features shape wording or ranking; they don't decide who gets a message or what is sent. Recipient notes, tone and register hints, and suggestions are examples. A miss there costs some quality, not safety. Accept best effort, and don't ask for guarantees, rare orderings or capacity edge cases.
- **Don't ask one component to copy another's validation.** When a downstream handler refuses an input, an upstream helper that lets the input through (a lookup, a hold, a pre-check) is harmless: the handler still refuses it. Two copies of the same rules drift apart. On #2856 the recipient resolver was asked to mirror `email-reply`'s sender-only refusal; that was reverted.
- **Fit the number of findings to the change.** A small PR gets a few findings, most severe first. Put minor points in the review body, not changes requested. Ten findings on a 50-line change usually means the bar is too low, not the change too weak.

## Reviewing tests

### Every test the diff adds or changes

The fix for both is a stronger assertion or a corrected fixture, not more tests.

- **A test must be able to fail.** Flag a test when you can name a wrong behaviour it would still pass: assertions only behind an `if` or `catch`, a `try` that swallows the failure, `expect(true)`, `.toBeDefined()`, or `.resolves` on a promise that settles whatever the result. A `.resolves` check that fails when the promise rejects is fine. Two dedup tests asserted only inside `if (result !== null)`, so a classifier returning `null` passed both.
- **The fixture must reach the branch under test.** Flag a negative case that an unrelated guard would also reject (a threshold, an age cutoff, a per-agent slot), so it still passes with the code under test removed. A heartbeat test seeded a 10-hour-old blocked task to test the unfinished-blocker guard, but blocked tasks only qualify after 48 hours.

### Unit tests

- **Assert behavior and returned values,** not implementation details. A test that only checks that a call happened is weak (checklist "Test each new branch").
- **Don't pin text the model reads.** Prefer a test of the code or a behavior case over one that pins prompt or description wording (ADR-046).
- **Versions:** assert a version floor, never an exact pin (CLAUDE.md "Versioning skills and agents").
- **Flaky tests:** fix the cause (an unpinned clock, an order assumption), never add retries.
- **Don't ask for** tests of trivial code, for coverage numbers for their own sake, for a test per input permutation when one test shows the rule, for a paired positive case unless the negative case can't fail without it, or for consolidating or moving tests the diff doesn't touch.

### Integration tests

- **Real Postgres, no mocks** of the database.
- **Each test owns its rows:** it cleans up and counts only rows it created, never table-wide totals (checklist "Own your rows").
- **Local failures:** a failure seen only on the shared local database isn't evidence until it repeats on a clean one. CI's fresh database decides.

### Behavior tests (`tests/scenarios/cases/**`)

These run real models and cost money on every run. Review them against `docs/dev/behavior-tests.md`.

**Flag:**
- a critical check that can't fail (one that would pass a wrong run too);
- a stub that contradicts the case's own message;
- a fixed date, or wording that only works on some weekdays;
- a judged behavior whose criteria two graders would read differently, or that a check on tool calls could replace;
- a new harness option added for one case.

**Don't ask for:** more cases, exhaustive edge cases, extra runs, new harness options, or coverage that unit tests already give.

## When the author pushes back

A reasoned pushback that cites this page, the checklist, `docs/dev/principles.md`, an ADR or a maintainer decision settles the thread. Don't raise the same point again in different words.
