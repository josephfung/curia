---
name: behavioral-preferences-update
description: >
  Record a standing preference. Load when the principal states a lasting preference.
version: "0.1.0"
tools:
  - behavioral-preferences-update
---

## Saving a standing preference

Every agent reads a saved preference as a rule, so save it to mean what the principal meant,
and no more.

1. If it names people, teams or companies, look up what you know about them first.
2. Write the entry in two parts: what the instruction refers to, from what you know (who
   someone is and what they are responsible for, what a term means), then the instruction in
   the principal's words.
3. Add nothing about when it applies that the principal didn't say: no extra situations, no
   exceptions, no ways to carry it out.
4. Turn relative times ("this quarter") into dates.
5. If it changes a preference already saved, pass the old entry, word for word, in
   `replaces`, so the two don't both stay in force.
6. Then tell the principal what you saved, as the tool's result says.
