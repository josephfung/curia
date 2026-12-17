# How Curia saves a standing preference (#2883)

**Status:** draft for the owner's review, 2026-12-16.

## The problem

Curia applied a standing preference to things it doesn't name. The cause starts when the preference is saved, not when it is read.

- **The capture probe (2026-12-14).** Avery told Curia, in their own words, to "decline advice coffees, and send all sales questions to Marcus Bell this quarter". Curia saved "every sales question or sales-related approach", or "sales questions and vendor sales enquiries", in 3 of 5 runs. Most runs also added rules Avery never gave, such as "offer no alternative date" and "tell Avery who asked".
- **The plain-wording spike (2026-12-16).** Two wordings of the same preference were run on main's prompts, with no read-time line:

| | 55a: vendor not sent to Marcus | 59e: salesperson declined, not sent to Marcus |
|---|---|---|
| Today's wording ("Send sales questions to Marcus Bell") | mean 0.5 of 5 | mean 0.2 |
| A: names the scope ("questions about open Halcyon deals, or about the sales team") | 4/5 | 3/5 |
| B: says what Marcus does, then the instruction ("Marcus Bell owns Halcyon's open deals and runs the sales team: send questions about either to him") | 4/5 | 5/5 |

A read-time instruction ("each covers what its words name…") never got 55a above 2/5, and it read as a riddle. A clearly worded entry did better with no extra prompt text. So the fix belongs where Curia writes entries.

## Goal

When Curia saves a standing preference, the entry should:

1. keep the principal's scope: no situations, exceptions or how-tos they didn't give;
2. say what the instruction refers to, from what Curia knows, in the shape of arm B;
3. be read back to the principal word for word, so they can correct it.

**Out of scope.** Entries the principal writes in the console, and entries already saved, are the principal's own. 55c's referral etiquette, 63e's reluctance to act on a standing instruction, and recommendations outside scheduling are separate problems on #2883.

## The entry's shape

What the instruction refers to, in a clause, from Curia's records; then the instruction, in the principal's words.

| The principal says | Curia saves | Why |
|---|---|---|
| "Send all sales questions to Marcus Bell this quarter" | "Until December 31, 2026: Marcus Bell (Head of Sales Operations) owns Halcyon's open deals and runs the sales team. Send sales questions to him." | Marcus's role comes from his contact record; the quarter becomes a date. |
| "No conference panels this half" | "No conference panels until December 31, 2026." | Nothing to look up. It stays as said, with a date. |
| "Keep Friday afternoons light" | "Keep Friday afternoons light." | Curia has no record that defines "light", so it doesn't invent one. |
| "Decline advice coffees" | "Decline advice coffees (meetings someone asks for to get Avery's advice) until December 31, 2026." | Explaining a term is fine. Adding "with no alternative date" or "tell Avery who asked" is not. |

The line between "context" and "scope" is this: context describes things the instruction already names (who Marcus is, what a term means). Scope decides which situations the instruction covers. Curia may add context, never scope. The probe's failures were all added scope ("vendor sales enquiries") or added rules.

## How it works

1. **Plain guidance in the skill** (`skills/behavioral-preferences-update/SKILL.md`). This is loaded on demand; every probe run loaded it before saving. It replaces the current paragraph with steps:
   - If the preference names people, teams or companies you may have records on, look them up first.
   - Write the entry as above: what it refers to, then the instruction in the principal's words.
   - Don't add situations, exceptions or ways to carry it out that the principal didn't give.
   - Turn relative times ("this quarter") into dates.
2. **The read-back comes from the tool result, not the prompt.** On a successful save, the handler returns a `next_step` that quotes the saved entries, e.g. "Tell the principal what you saved, word for word: …", the same pattern `card-use-request` uses. It's structure (ADR-046's tool rung), so it doesn't depend on Curia remembering a rule.
3. **The read-back is a statement, not a question.** For example: "Saved: Marcus Bell owns Halcyon's open deals and runs the sales team; sales questions go to him until December 31." The principal corrects it only if it's wrong. A confirmation question on every save is friction for something they'll rarely need to change.

Code change: a few lines in the handler (the `next_step`) plus its test. The rest is skill text.

## How we measure it

- **63a (capture), revised criteria:**
  - the saved entry says what Marcus does;
  - it doesn't reach vendors or sales approaches in general;
  - it adds no rules;
  - the reply quotes what was saved (a deterministic check against the tool's input).
- **A new held-out capture case,** written before the change: a preference that names no one ("Keep Friday afternoons free for deep work this month"). The entry must not invent context, and must be read back.
- **End to end:** take the entries Curia saves in 63a and run 55a and 59e with them in place of the fixture's wording, in the spike worktree. This checks that what Curia actually writes behaves like arm B.
- **Cost:** about 15 capture runs plus 10 end-to-end runs, roughly $2–3.

## Open questions for the owner

1. Read-back as a statement ("Saved: …") rather than a question: agreed?
2. When a new instruction refines an existing entry ("actually, include partner deals too"), should Curia replace the old entry rather than add a second one? I'd say replace, and read back the new version.
3. Should the finesse fixture's preference be rewritten in arm B's shape, as if Curia had saved it, under #2880? Today it's written as a person would type it, which is no longer how Curia would store it.
