# ADR-075: Keep what Curia reads instead of letting the agent manage its context

Date: 2026-12-12
Status: Accepted

## Context

Issue #2877 first asked to let agents manage their own context, following the FreeHand paper
([arXiv 2612.02442](https://arxiv.org/abs/2612.02442)): show the model a usage meter, let it
fold or pin history, and spill large outputs to files. The goal for Curia is capability, not
compression. Cost and context size are not the problem.

An evaluation on 2026-12-12 looked at 14 days of production audit data and at the paper:

- **Context use is small.** A typical coordinator call uses about 20k estimated tokens; 99%
  use under 44k, against windows of about 1M. The context budget never cut history short.
  The coordinator cost about $2.90 over the 14 days.
- **What limits history is row counts.** Summarizing fired at 20 active rows, kept 10, and
  history loads read at most 50 rows. One long-lived conversation had more than 1,700 rows
  folded into summaries.
- **Big tool results are lost.** Results are cut at 200,000 characters, and 10% or more of
  results from `entity-context`, `doc-read`, `read_sheet_values`, `get_timeline` and
  `scheduler-list` reached the cut. Tool results are never saved to working memory, so a
  later turn fetches the same thing again: one attachment download repeated 78 times in one
  conversation.
- **`doc-write` echoed the whole document** on every write. More than half its results were
  over 200k characters.
- **The paper's self-management barely mattered.** Removing the model's history editing and
  usage footer changed score by about 0. On DeepSeek V4.1 Flash (the coordinator's model), the
  preset harness scored 5.1 points higher than the self-managing one. The paper's large
  saving came from file and search tools, not from a meter, and it tested only single tasks.

## Decision

| Direction | Decision | Why |
|---|---|---|
| Token-based summarization trigger | **Adopt**, to keep more history word for word | Row counts, not tokens, were what limited history. The trigger is absolute tokens (`triggerTokens` 40,000, `keepTokens` 20,000), with `maxActiveRows` 200 as a second trigger and the history read cap. |
| Save large tool outputs to `/scratch` | **Adopt, wider** | Saved outputs let later turns reopen a result instead of fetching it again, and replace the 200k cut with a head plus a pointer to the full text. `doc-read` reads line ranges (`offset`/`limit`) so the rest can be read. |
| Show the agent a context meter | **Reject for now** | No score effect in the paper; context is 2–4% of the window; prod's model is where presets win. |
| Agent-directed fold or pin | **Reject for now** | Same evidence. |
| Automatic backstop | **Keep** | The summarizer stays, in the background. `ContextBudget.allocateHistory` stays the hard guard against the window. |

`doc-write` also stops returning the document body. `doc-read` returns it.

## Consequences

- Long conversations keep far more history verbatim before a pass runs, and passes run less
  often, so the history prefix (and its prompt cache) changes less often.
- A pass may now archive a few large rows rather than a fixed count; the newest row is always
  kept, so a single huge turn stays in history until the next one.
- History loads read up to 200 rows, voice included. `allocateHistory` still trims to the
  window, and a capped read always adds the newest summary.
- Saved outputs live in the document workspace like other scratch documents, with the normal
  scratch time-to-live.
- Configs that still set `workingMemory.summarization.threshold` or `keepWindow` get a boot
  warning; the keys are ignored.

**When to revisit the meter and fold/pin:** a measured loss of recall caused by summarizing,
or a move of the coordinator's tier to a frontier model where self-management might pay off.
