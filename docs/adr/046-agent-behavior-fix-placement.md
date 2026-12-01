# ADR-046: Agent behavior fixes go on the highest rung that works, and the always-on prompt has a budget

Date: 2026-10-06
Status: Accepted

## Context

The coordinator's `system_prompt` was 9KB in April 2026. #957 restructured it in June at about 32KB, and its section layout gave every future addition an obvious home. Each incident fix after that appended a paragraph. By the start of the context diet (#1954) the YAML was 56KB, with 225 commits and +11KB in September alone. Calendar routing was stated nine times and "don't expose internals" about eighteen.

That prompt is sent on every call, alongside about 67KB of local tool definitions and, before #1957, about 200KB of `google-workspace` MCP tools. Its problems were density and distance more than missing rules. About 100 prohibitions overlapped in slightly different words, and guidance on delegate result shapes sat hundreds of lines from where those results appeared.

The cause was the process, not the text. There was no rule for where a fix goes and nothing that pushed back when the always-on prompt grew. A one-off trim would grow back the same way.

The tool definitions were also invisible to monitoring. The `context.budget` event estimated the system prompt and the injected tiers but never the tools, which were the largest fixed component.

Alternatives considered:

- **A periodic trim.** That is what #957 was. Without a rule and a gate it lasts a few months.
- **Prompt-text review only.** Reviewers see a diff of a single paragraph, which always looks reasonable. They do not see the total.
- **A hard cap with no ladder.** A cap alone makes the next fix fail CI with no guidance on where the rule should go instead. People then raise the cap.

## Decision

### The placement rule

For any change to how an agent behaves, use the highest rung that works:

1. **Enforce it in code.** Block, validate, or reshape the action in the skill handler, execution layer or dispatcher. The refusal message tells the model what to do next. Example: the coordinator's calendar discovery ban became `allowed_callers` plus the reserved-bundle check (#1958).
2. **Inject it with its trigger.** Put the guidance where the condition shows up: the tool result (`next_step`), the injected block's header, the scheduled job's payload, or only on that channel's turns (`turnGuidance`, #1959). It costs nothing when the trigger is absent and sits next to the trigger when present. The trigger must be something code can read reliably: structure (who sent it, the channel, CC, headers) or system state, or a format a machine or Curia defines (a URL, a mail forward header, the spot-check reply). Recognising what a person wants from their free text is not a rung-2 trigger (amended by #2765, below).
3. **Put it in the tool description,** for "how to call X correctly." This improves locality but does not shrink total context, and a `tool.json` description is shared by every agent that pins the tool (#958). MCP tool descriptions come from the upstream server and cannot be edited here.
4. **An on-demand skill** (ADR-070): its description is always listed and its body loads on activation, by the model (`skill-activate`) or by code. This is where guidance goes when knowing it applies means reading intent in free text: the description carries the when-to-load, and the model reads the request better than a pattern does. A procedure too long for a body still goes in `references/` or a document (`doc-read`).
5. **The always-on system prompt.** Only for rules that apply on every turn: identity and voice, audience, the routing decision, honest reporting, proactive surfacing.

Before adding a rule to rung 5, delete or rewrite any existing statement of it. A rule should be stated once.

### Intent-dependent guidance (amendment, #2765)

Wording triggers (regular expressions over the principal's message) were used for rung 2 and did not hold: each one grew by English edge cases (negation, reported speech, quoting), the scenarios that tested them shared an author with the patterns, and in prod they almost never fired (#2765). So:

- **Rung 2 triggers on structure and state only.** Regular expressions stay for formats a machine or Curia defines, never for human intent.
- **Intent-dependent guidance goes in an on-demand skill (rung 4).** The skill's description says when to load it, in the principal's terms.
- **The skill's description does the routing, not other tools.** A skill with no tools gives the model no reason to load it, and a rule needed before a skill loads cannot live only in its body (#2764, case 60a). So the description names every kind of request the skill covers, in the principal's terms, and says when it is not needed. Do not add a pointer to another tool's description (such as `delegate`'s): every new skill would copy the pattern.
- **One skill per domain, one reference file per kind of request.** A skill covering several kinds of request keeps its body to the shared rules plus a list of its `references/` files and when each applies; the model loads the one that fits. In the #2804 A/B, loading the whole six-part scheduling skill weakened the specific rules (5 critical checks fell 2+ runs in 5); body plus one file restored them. A new rule in a domain goes in that skill's reference file, not a new skill: overlapping descriptions are what degrades selection, and the coordinator already lists about 20 skills.
- **No code map from triggers to skills or reference files.** Code may pre-activate a skill from a structural trigger (`by: trigger`) when the skill is a single unit, but choosing a reference file per trigger key needs a table the model does not: loading the scheduling skill itself, it picked the right file in 24 of 25 runs (#2765).

### The budget

`tests/unit/agents/prompt-budget.test.ts` fails CI when an opted-in agent exceeds any of its budgets, and its failure message points here:

- **Always-on prompt:** the YAML `system_prompt` only, estimated at 4 characters per token. Pinned SKILL.md bodies are no longer always-on (ADR-070); they load on activation. The code-owned runtime blocks (identity, security, roster, autonomy, time, contact details, turn budget) are not counted.
- **Skill list:** the `## Skills` block of listed skill names and descriptions (ADR-070). Measured as its own budget row in `prompt-budget.test.ts`.
- **Specialist roster** (coordinator only): the `## Available Specialists` block. Each line is an agent's YAML `delegate_when`, or its `description` when it has none, so routing text moved out of the prompt is held to a budget too.
- **Local tool definitions:** the JSON bytes of every local tool definition the agent is sent (tool pins plus discovery tools such as `skill-activate`). MCP tools are excluded; their size is governed by the server's `--tools` allowlist (#1957).

Both are measured through `assembleAgent()`, the same assembly production boots with, over the real `agents/` and `skills/` directories. The coordinator is enforced first, with budgets set from its numbers after #1958, #1959 and #1960 plus about 3% headroom. Another agent opts in by adding a row to the test's `AGENT_BUDGETS`.

Raising a budget is allowed, but the PR must say why the addition could not go on a higher rung. Lowering it after a trim is encouraged, so the gain cannot quietly grow back.

### Tool definitions in `context.budget`

The runtime charges the tool definitions sent with the first round of a call as their own required tier, `tool_definitions`. It appears in `audit_log` with the other tiers. Like the system prompt, it is always included. It is charged after `sender_context`, so it can never push out the sender's authorization block, and it reduces the budget left for bullpen, resolved entities and history.

### Tests for prompt text

When adding a rule, prefer a behavioral check: a scenario case (`tests/scenarios/`), a smoke case, or a unit test of the code or injection that carries it. A test that slices the prompt by heading pins where the text is, not what the agent does. When a rule moves up the ladder, move its test with it to assert the new mechanism (the refusal, the injected block, the tool description), rather than keeping the old test to hold the text in place.

## Consequences

- A behavior fix now starts with "which rung?" Most fixes land in code or in a trigger-time injection, which are testable without an LLM and cost nothing on turns that do not need them.
- Growing the coordinator's always-on prompt or its local tools by more than the headroom fails CI. The author either places the rule higher, removes something, or raises the budget with a stated reason in review.
- The always-on prompt is still above the epic's target of about 4k tokens for the YAML alone (#1954). The budget holds today's line; reaching the target is a separate trim, after which the budget should be lowered.
- Text moved into injected blocks and tool results is no longer in `system_prompt`, so it is not covered by the outbound prompt-exfiltration markers unless it is added to `src/agents/prompts/trigger-guidance-sources.ts`. Any new trigger guidance must be registered there.
- Moving rules into `tool.json` descriptions makes the tool-definition budget the one that grows. It is enforced for the same reason.
- `context.budget` totals now include tool definitions. Utilization figures rise accordingly, and on small-context models less history fits than before. That reflects what the provider actually receives.
- Since #2765, `turnGuidance` keys may carry no text and load nothing (the scheduling keys, apart from the below-80 line on running-late, make-room and reschedule): they stay for the planned intent check's comparison (#2798, not yet built) until the wording triggers are deleted. Skill bodies and reference files are covered by the exfiltration markers through the skill walk (#2764), not `trigger-guidance-sources.ts`.
- The same pattern exists in `ceo-inbox`, `calendar`, `meeting-debrief` and instance-custom agents. They can opt into the budget once the placement rule has been applied to them.
