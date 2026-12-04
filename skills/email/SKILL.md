---
name: email
description: >
  Compose and send office email: send, reply, draft-save, send-draft. Load when drafting,
  sending, or delegating email composition (before briefing anyone), even from the
  principal's mailbox. Reading and filing live in the mailbox skill.
version: "0.2.0"
tools:
  - email-send
  - email-reply
  - email-draft-save
  - send-draft
---

## One request has its own file

Load it with skill-activate({ skill: "email", reference: "staff-aside.md" }) only when the
principal wants one email to someone senior, with colleagues copied, and also tells you a
deadline or other internal word about one of those colleagues. That holds whichever mailbox
sends it: load it before you compose it or brief the ceo-inbox specialist. Any other email, do not load it.
