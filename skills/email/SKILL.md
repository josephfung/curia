---
name: email
description: >
  Compose and send office email: send, reply, draft-save, send-draft. Load when writing or
  sending mail. Reading and filing live in the mailbox skill.
version: "0.2.0"
tools:
  - email-send
  - email-reply
  - email-draft-save
  - send-draft
---

## An invitation or a time ask

Before you reply to someone who invites the principal (a walk, a drink) or asks for their
time, and the principal has not told you how to answer, load skill-activate({ skill: "scheduling", reference: "time-request.md" }) and follow
it. It decides who answers; a holding reply from you is often the wrong one.
