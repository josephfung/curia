# Plays

Plays are ready-made prompts that get more out of an executive-assistant agent. Each file
here is one play. They're published on [meetcuria.com/playbook](https://meetcuria.com/playbook),
where people copy a play and paste it to Curia, or to any agent they use.

Curia reads them too. The folder ships in the image, and the `plays-catalog` tool lists and
reads it. Onboarding offers plays tagged `basics`, and Curia suggests one now and then to the
principal (the `play-suggestions` skill). Before running one it adapts the play to the
principal, so a play describes the outcome, not the mechanics.

## File format

One Markdown file per play: `plays/<slug>.md`. The filename (without `.md`) is the play's
URL (`/playbook/<slug>`), so renaming a play's `title` never breaks links. Keep slugs stable.

```markdown
---
title: Morning briefing
category: briefings
when: Weekdays 8am
icon: sunrise
order: 10
summary: The day at a glance, only the meetings worth noticing, anything overdue, approvals waiting
needs: mailbox, calendar
helpful_when: You start the day by piecing it together from your calendar and inbox
---
Every weekday at 8am, send me one short email about today…
```

| Field | Rule |
|---|---|
| `title` | Sentence case, short (aim for 3 words or fewer). |
| `category` | One of `briefings`, `email`, `calendar`, `people`, `travel`, `projects`, `finance`, `research`, `health`. |
| `when` | Free text shown on the card: `Weekdays 8am`, `Fridays`, `Before each meeting`, `When you need it`. |
| `icon` | A [Lucide](https://lucide.dev/icons) icon name in kebab-case (`sunrise`, `plane`, `heart-pulse`). |
| `order` | Integer that sets the order within the category, in steps of 10. |
| `summary` | One line, no full stop, about 100 characters at most. |
| `needs` | What must be connected: `none`, `mailbox`, `calendar` or `mailbox, calendar`. Curia never offers a play whose needs aren't connected, so say what it can't work without, not what helps. |
| `helpful_when` | Optional. One line on who or what situation the play suits ("You get receipts by email and keep an expense sheet"). Shown on the card, and the main thing Curia matches against what it knows about the principal. Generic, like the prompt. |
| `tags` | Optional. Comma-separated, open-ended: add a new tag whenever it helps. Current ones: `basics` (onboarding offers these), `advanced`. |
| `adapt` | Optional. Guidance for Curia when it adapts this play: a freedom it has, or something that must not change. Not shown and not copied. Most plays don't need one. |
| Body | The prompt. This is exactly what **Copy prompt** copies. |

Front matter is flat `key: value` lines: no nesting, lists or multi-line values.

## Built-in plays

Some plays document what Curia already does out of the box, so visitors can see it. Mark
them with `built_in: true` in the front matter. The website shows a "Built in" badge and no
copy button for them.

A built-in's body describes the behaviour instead of giving a prompt: what Curia does and
when, then a few example requests for adjusting it ("To change it, just ask Curia:"). It
has no `[fill-ins]`, and is 30–200 words. Keep it true to the code: when Curia's built-in
behaviour changes, update its play in the same PR. Don't add a copyable play that
duplicates a built-in; Curia would run both.
`tests/unit/plays.test.ts` checks every file.

## Writing a prompt

- Speak to the agent in the first person, from the reader: "Every weekday at 8am, send me…".
- State the schedule or trigger in the first sentence, matching `when`.
- Say what to include, what to skip, and how short the result should be.
- Say what to do on a quiet day (usually: say so in one line, or send nothing).
- Direct the action outright: "send me", "add it to my calendar", "merge the duplicates".
  Don't add "ask me first" wording. Curia's autonomy settings decide what needs approval.
- No tool names, agent names, file paths, specific products ("my calendar", not a brand
  name), or personal details. The repo is public.
- Aim for 80–200 words.
- Put anything the reader must fill in as `[square brackets]`, and keep those few.

## How the website picks them up

The website build clones this folder from `main`. A workflow
(`.github/workflows/playbook-deploy-hook.yml`) rebuilds the site whenever `plays/` changes on
`main`.

Two things are checked only by the website build, not by this repo's test: that each `icon`
is a real Lucide icon, and that each `category` matches the website's list
(`src/playbook/categories.js` in curia-website). If either is wrong, the site build fails and
**the site keeps showing the previous plays**. The workflow still goes green, because it only
requests the rebuild. Check the icon name at lucide.dev, and preview with `CURIA_PLAYS_DIR`
before merging a new icon or category.

To preview edits before pushing, run the website locally against your checkout:

```bash
CURIA_PLAYS_DIR=/path/to/curia/plays npm --prefix /path/to/curia-website run dev
```
