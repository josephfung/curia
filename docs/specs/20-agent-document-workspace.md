# 20 — Agent Document Workspace (OKF)

**Date:** 2026-07-01
**Status:** Shipped (v0.39)
**Builds on:** [spec 01 — Memory System](01-memory-system.md), [spec 19 — Tasks, Backlog & Resumable Projects](19-tasks-and-backlog.md)

## Overview

Spec 01 gives an agent four **validated** memory surfaces — working memory, Bullpen,
entity memory, and the knowledge graph — each strict, typed, gated, and durable. None of
them is a good home for *freeform working state that grows*: the running notes of a
multi-day audit, an outline being drafted across bursts, a research dossier assembled step
by step. Working memory compacts away; the KG's `extract-*` gates reject untyped prose;
`config-store` is a small key/value store with no delete; and `tasks.progress` must stay
bounded so it can be read on every wake.

The **agent document workspace** is the fifth surface: a mutable, ungated *thinking space*.
It is a filesystem of markdown documents addressed by path, serialized in the **Open
Knowledge Format (OKF)** and stored in Postgres. It is deliberately loose where the other
tiers are strict — freeform, untyped-beyond-a-`type`-tag, mutable, and un-gated — because
its job is to hold work-in-progress, not durable truth. Curated conclusions still graduate
into the KG through the existing gates (§10); for agents' working documents, the workspace is
the scratchpad and the KG is the record. A durable, principal-owned `/shared/` document (a rules
document, the principal's priorities) is itself the record of what it holds, and KG facts are
context for it ([ADR-069](../adr/069-principal-priorities-record.md)).

Tracking epic: #1207 (sub-issues #1208–#1212; #1213 deferred). The as-built design memo was
folded into this spec at the v0.39 release.

---

## 1. Why a new surface — the gap

Each existing tier fails a different requirement of a growing working document:

- **Working memory** is summarized/compacted between bursts — long working text does not
  survive intact.
- **Knowledge graph** gates every write through `extract-facts` / `extract-relationships`;
  freeform prose has nowhere to land and would be rejected.
- **`config-store`** is a small key/value store (bounded values, no delete) — wrong shape
  and wrong lifecycle for documents.
- **`tasks.progress`** is read on every wake and must stay bounded (spec 19 §10), so it
  cannot carry the body of the work — only a pointer to it.

The workspace fills exactly this gap, and only this gap. It is not a general datastore and
not a memory tier the KG's consumers read from.

## 2. The OKF model

Documents are **markdown with a YAML frontmatter header**. The format is decoupled from
storage: agents read and write an OKF-serialized document; the bytes live in Postgres, not
on a filesystem. The serialization helpers live in `src/memory/okf.ts` (`docDirectory`,
`normalizeDocPath`, `splitSections`, `markdownFenceFor`).

- **`type` is the only required frontmatter field.** `title`, `tags`, and `timestamp` are
  conventional; `ttl_days` is meaningful on scratch paths (§9).
- **Path is identity.** A document is addressed by its path (e.g. `/projects/kickoff/brief.md`);
  there is at most one live document per path (§4).
- **Serialization is lossless.** `emitOkfDocument` and `parseOkfDocument` are exact inverses —
  the body is written verbatim, frontmatter through YAML's JSON schema — and
  `tests/integration/okf-roundtrip-conformance.test.ts` enforces it end to end through export
  and import (§12, #1824).

## 3. Path addressing & conventions

Paths are POSIX-like and directories are just prefixes, so `doc-list` on a prefix behaves
like `ls` on a folder.

- **`/projects/<slug>/…`** — durable working documents. Never auto-purged; the home for work
  that must survive across days and feed distillation. `<slug>` is a **readable kebab-case
  name** derived from the work (LLM-chosen, harness-validated) — never a raw task UUID for
  new folders. Legacy `/projects/<task-uuid>/…` paths from before #1819 remain readable.
- **`/scratch/<conversation-id>/…`** — ephemeral. Swept by the nightly purge after a period
  of inactivity (§9). The reserved shape is `/scratch/<conversation-id>/<leaf>`
  (`SCRATCH_CONVERSATION_PATH_RE`, `src/agents/document-workspace.ts`).
- **`/scratch/<conversation segment>/tool-output/…`** — saved tool outputs (#2877,
  ADR-074). The execution layer writes one `tool-output` document per large result, named
  `<UTC yyyymmdd-hhmmss>-<tool>-<random>.md`, with frontmatter `tool`, `saved_at`,
  `task_event_id`, `total_chars`, `total_lines`, `format` (`text` or `yaml`) and `label` (a
  quoted, redacted description built from the call's input, or the tool name). The body is the
  full sanitized output; objects are stored as YAML so multi-line strings keep their lines, and
  lines over 4,000 characters are wrapped (`long_lines_wrapped_at`) so `doc-read` can reach
  every part by line. Saved outputs record no backlinks. The segment is the conversation id
  with characters outside a safe set replaced (`scratchSegmentForConversation`). They follow
  the normal scratch TTL. Each turn of an agent with `doc-read` lists the ten newest saved
  outputs of its conversation ([spec 01](01-memory-system.md)). The workspace is global to
  agents, as for every other document.
- **Reserved leaves.** Every directory has an `index.md` (a navigation catalog) and a
  `log.md` (an append-only change history). These names are reserved — generic
  create/replace will not overwrite them (`RESERVED_LEAF_NAMES`).

### Placement policy (#1819)

**Path is organisational; `task_id` is ownership.** A folder may hold documents from more
than one root task. Completion archival (§10) therefore keys on `task_id` (plus a legacy
UUID path arm), never on a shared slug prefix.

When an agent is about to write a project document, choose in this **default order**:

1. **Extend an existing document** — append / section-edit a live doc that already holds
   the ongoing log, queue, checklist, or brief for this work.
2. **Add to an existing folder** — create a new leaf under an established `/projects/<slug>/`
   that matches the work (e.g. `/projects/social-media/queue.md`).
3. **Create a new folder** — only when the work is a genuinely new body of context. The
   agent picks a kebab-case slug; the harness rejects UUID-shaped or malformed segments.
   If a virgin folder is required and the chosen name is already occupied, allocate
   `<slug>-<8 hex of root task id>` (then `-2`, `-3`, …) via `allocateUniqueProjectSlug`
   (`src/agents/document-placement.ts`). The short id is the last 8 hex digits of the
   root task UUID (dashes stripped) so fixtures that share a leading zero-prefix stay unique.

Discovery before create: call **`doc-place`** (structured recommendation) and/or `doc-list`
on `/projects/`. On task wake the harness injects a **projects catalog** plus a
title-derived *suggested* slug (Hybrid); it does **not** invent `/projects/<task-uuid>/`
as the workspace prefix. Resume resolves the prefix the agent actually used: document
pointer → live docs owned by the root task → legacy UUID directory → else no dedicated
manifest.

## 4. Data model

Two tables, added in **migration 066** (`src/db/migrations/066_create_working_documents.sql`):

- **`working_documents`** — `id`, `path`, `type`, `frontmatter` (JSONB), `body`, `version`,
  `section_versions` (JSONB, per-`##`-section optimistic-concurrency counters), `byte_size`,
  nullable `task_id` (FK → `tasks`, `ON DELETE SET NULL`), `conversation_id`, `agent_id`,
  `created_at`, `updated_at`, and `archived_at`.
- **`working_document_links`** — the backlink index: `source_path`, `target_path`, and
  `link_kind` (`CHECK IN ('markdown', 'wikilink')`).

Uniqueness is enforced only among **live** rows: a partial unique index
`idx_working_documents_path_live ON (path) WHERE archived_at IS NULL` allows a path to be
reused after its previous document is archived. A `text_pattern_ops` prefix index backs
`doc-list`, and the links table carries unique `(source, target, kind)` plus source/target
lookup indexes.

## 5. `WorkingDocsRepo` & the backlink index

`WorkingDocsRepo` (`src/db/working-docs-repo.ts`) is the single read/write path. On each
write it parses frontmatter and re-extracts outgoing links (markdown path links and
`[[wikilinks]]`) into `working_document_links`, so "what links here" is a plain lookup on
`target_path`.

Writes are **optimistically concurrent**: a caller passes an `expected_version` (whole
document) or a section version, and a mismatch returns the current document as data
(`conflict: true`) rather than throwing or silently clobbering. Section-level versioning
(`section_versions`) lets two agents edit different `##` sections of the same document
without a false conflict.

## 6. Skills (#1209)

Five skills, auto-pinned into every workspace-enabled agent (§7):

| Skill | `action_risk` | Version | Behavior |
|---|---|---|---|
| `doc-read` | none | 0.1.0 | Read a document, one `##` section (section-heading match is **case-insensitive**), or a line range of the body with `offset`/`limit`, which returns `total_lines` and `next_offset` (null at the end). A range cannot be combined with `section`. |
| `doc-list` | none | 0.1.0 | List documents under a path prefix — the `index.md` projection of a directory. |
| `doc-search` | none | 0.1.0 | **Case-sensitive substring** grep across bodies (`line.includes(query)`); `path_prefix` defaults to the whole workspace; capped at 50 matches. |
| `doc-place` | none | 0.1.1 | Read-only placement recommendation (`extend` / `add_to_folder` / `create_folder`) from the shared placement module (#1819). |
| `doc-write` | low | 0.5.0 | Create / append / replace / section-edit / section-delete at a path (section-delete removes a `##` section's heading and body, and errors on a missing section); appends a `log.md` entry; returns the written document's metadata without its body; returns `conflict: true` on version mismatch; stamps `task_id` to the **project-root** task when omitted (including append / section-edit on unowned docs); rejects new UUID-named folders **except** when the UUID equals the bound root task id (legacy home, even with no live docs yet) or the folder already has live documents. Shared `log.md` stays unowned. |

`doc-write` carries `action_risk: low` (an internal-state write); the four read / recommend
skills are `action_risk: none`. Placement algorithms live in
`src/agents/document-placement.ts` and are shared by `doc-place`, spill, and harness
injection — not duplicated in prose-only guidance.

**Console-only documents (#2360).** A document whose frontmatter carries `editable_by: console`
is edited only in the console (the documents API). `doc-write` refuses every mode on it unless
the write is a principal-approved re-execution, and no `doc-write` call may add, change or
remove the key, approved or not. The key is matched case-insensitively and any value counts
(fail closed); `src/memory/console-only-docs.ts` holds the reader, and code that relies on a
document being console-owned checks the mark with `isConsoleOnlyMarked`.

**The priorities document (#2362).** `/shared/principal/priorities.md` holds the principal's
current priorities ([ADR-069](../adr/069-principal-priorities-record.md)). The coordinator
declares it in `pinned_context`, which puts it in view every turn and is the coordinator's
permission to write it (ADR-056); a principal voice call reads it once at call start (#2363).
`doc-write` gives it standard frontmatter (`src/memory/priorities-doc.ts`): a create starts with
`title: Priorities`, `as_of` (today), `past` (`/meetings/principal/priorities-past.md`, the durable
home for superseded priorities, outside the `/shared/` guard) and a `format` line (each priority a
`##` section with why it matters; update `as_of` on every change; move superseded ones to `past`,
never delete them). Keys the caller gives win. A `replace` that sends frontmatter keeps the stored
values of those four keys it leaves out. The deep dive drafts its first version ([spec 18](18-onboarding.md#the-deep-dive-2362)).

**The writing style document.** `/shared/principal/writing-style.md` holds how the principal
writes ([ADR-071](../adr/071-retire-executive-profile-for-writing-style-document.md)); see
[spec 13](13-office-identity.md#writing-voice-learning).

A pinned document whose body is blank renders in `pinned_context` as "_Exists, but has no
content yet._", decided from the body rather than the OKF text, which always carries
frontmatter (#2756).

**Publishing to Google Docs (#2758).** A document becomes a formatted Google Doc through
`doc-publish-google` (a standalone tool, `action_risk: low`, reached through discovery rather than
the auto-pin). The document stays the source of truth; the Doc is a formatted copy:

- The body (never the frontmatter) is uploaded as `text/markdown` with the Google Docs mimeType,
  so Google's own Markdown import formats it. Reading a Doc back uses the matching Markdown
  export (`get_doc_as_markdown`), and the text returns to the document through `doc-write`.
- The first publish records the Doc in frontmatter under `google_doc` (`id`, `url`,
  `published_at`, `content_hash`; `src/google/published-doc.ts`). A `doc-write` replace that
  leaves the key out keeps it; `google_doc: null` clears it, so the next publish starts a new Doc.
- A later publish replaces the recorded Doc's whole content. It overwrites only a Doc whose Drive
  `appProperties` bind it to this document, and, unless the caller passes `overwrite`, only when
  a hash of the Doc's own Markdown export still matches the record and no unresolved, undeleted
  comment was modified since the last publish: a new comment, or a reply or edit on an older one,
  both advance the comment's own `modifiedTime`. (The file's `modifiedTime` can't serve for the
  content: measured live, it moves on shares and lags edits, while the export ignores comments and
  shares and changes at once on any text or style edit.) A refusal names a `doc_version` covering the Doc's current content and its open
  comments; after reading the Doc back and folding its changes in, a publish with that
  `doc_version` goes through while neither has changed. Content is read last, just before the
  write; an edit in the second between them is still overwritten, since a Markdown upload takes
  no revision precondition. A recorded Doc that is gone or out of reach is never replaced by a new one
  silently: the record must be cleared first.
- New Docs go to Curia's My Drive, shared with no one. There is no folder input: a folder another
  account owns would give that account the Doc outside the sharing tools.
- Recording the Doc is a write, so publishing passes `doc-write`'s `/shared/` and send-ledger guards.
  A console-only document is published all the same: the only write is the `google_doc` frontmatter
  record, and its body and `editable_by` stay untouched.

## 7. Harness injection & auto-pin

The workspace is exposed the same way the resumable and plan harnesses are: a listed
skill plus tools that load on activation. Pin the **`documents`** skill
(`skills/documents/SKILL.md`) — the pin lists name + description and enables
`documentWorkspaceEnabled`; `doc-*` tools and the SKILL.md body load on `skill-activate`
or code pre-activation ([ADR-070](../adr/070-skills-load-on-demand.md)). There is no
separate document-workspace YAML flag. Agents that historically had
`enable_task_management` now pin both `tasks` and `documents`.

The guidance block teaches the path conventions, retention rules, **placement policy**
(§3), and **manifest-first** discipline: on resume an agent may receive a projects catalog
and (when a dedicated prefix is already resolved) the directory manifest (the `index.md`
projection) at the **tail** of its task message, then pull document bodies and specific
sections via `doc-read` as tool results — keeping working text out of the cached
tools/system prefix so prefix caching survives across providers (the same discipline the
resumable nudge uses).

## 8. Accumulator spill (#1210)

The resumable accumulator (spec 19 §10) is bounded — a 4 KB inline cap
(`RESUMABLE_INLINE_ACCUMULATOR_MAX_BYTES = 4096`) and an 8 KB block cap
(`RESUMABLE_BLOCK_MAX_BYTES = 8192`). On overflow it spills into the workspace under the
**resolved workspace prefix** for the root task (pointer / owned `/projects/` docs / legacy
UUID directory), or — when nothing exists yet — under a uniqueness-allocated suggested
slug from the task title (`allocateUniqueProjectSlug`, #1819). The spill document leaf is
**task-scoped** (`accumulator-<8 hex of root task id>.md`, `type: resumable-accumulator`)
so shared slug folders cannot overwrite another project's accumulator, with `task_id` set
to the root task, and
`progress.resumable` stores a `{ kind: 'document', path, section? }` pointer
(`isDocumentPointer`, `src/db/resumable-progress.ts`) in place of the inline text. This is
the workspace's first production consumer: unbounded working output has a durable home
without bloating the task row.

## 9. Retention — the `/scratch` TTL sweep (#1212)

`/projects/…` documents are durable and never auto-purged. `/scratch/<conversation-id>/…`
documents are swept by the DreamEngine nightly pass (`src/memory/dream-engine.ts`), which
invokes `WorkingDocsRepo.purgeExpiredScratch` (`src/db/working-docs-repo.ts`). There is **no
`expires_at` column** — expiry is derived from
`updated_at` plus the configured TTL, so any write refreshes the clock. A per-document
`ttl_days` in frontmatter overrides the default: `0` opts the document out of the sweep,
`1`–`36500` sets an explicit window, and `ttl_days` on a non-scratch path is ignored.
Defaults and bounds live in `document-workspace.ts` (`DEFAULT_SCRATCH_DOC_TTL_DAYS = 7`,
`MAX_SCRATCH_DOC_TTL_DAYS = 36500`).

## 10. Distillation to the knowledge graph (#1211)

Curated conclusions graduate from the workspace into the KG on a planned parent's
completion, owned by spec 19 §15 (`DeliverableKgPromotionSubscriber`): the **curated
deliverable** — never the per-item worklog — is distilled through the existing
`extract-facts` / `extract-relationships` gates, capped per project, best-effort and
non-fatal, after which the project's workspace documents are archived (`archived_at`). The
workspace is the source; the KG is the durable sink.

Archival (`WorkingDocsRepo.archiveProjectWorkspaceDocs`) matches live rows by
`task_id = <root>` **or** the legacy path prefix `/projects/<root-uuid>/…` only, and
**excludes** reserved directory `log.md` files (shared audit trail — never task-owned).
Shared slug folders are never swept by path — documents written into them must carry
`task_id` (auto-stamped by `doc-write` / spill) so ownership archival can find them (#1819).

## 11. Configuration

```yaml
documentWorkspace:
  scratchTtlDays: 7          # default /scratch inactivity TTL; positive integer ≤ 36500
  consoleEditMaxBytes: 65536 # largest document the console edits in place (§12); 1024–4194304
  kgPromotion:
    enabled: true            # global on/off for deliverable → KG distillation (§10)
    maxFacts: 50             # per-project cap
    maxRelationships: 50     # per-project cap
```

Validated in `src/config.ts`: `scratchTtlDays` must be a positive integer ≤ 36500;
`consoleEditMaxBytes` an integer from 1024 to 4194304; `kgPromotion.maxFacts` /
`maxRelationships` are non-negative integers.

## 12. Console — Memory → Documents (#1213)

The principal's view of the store, peer to the Knowledge Graph in the console, behind the
CEO-only `curia_session` auth. Routes live in `src/channels/http/routes/documents.ts` and go
through `WorkingDocsRepo` only.

- **Browse (#1821).** A path-prefix tree (directories are prefixes — no other grouping),
  live/archived filter, type filter, "recently updated" view, case-insensitive search over
  paths and bodies (paginated, unlike `doc-search`), rendered body with progressive chunking
  for very large documents, frontmatter and metadata, derived scratch expiry (§9), and a
  "linked from" panel from the backlink index. Archived rows are addressed by id.
- **Edit (#1822).** Whole-document editing of the OKF text through `update` with the loaded
  version as `expectedVersion`; a stale save returns the current text and the principal
  decides — never a silent overwrite. Documents over `consoleEditMaxBytes` are read-only in
  the console and edited offline (download, then import). Create (not `index.md`/`log.md`),
  archive (`softDeleteAtVersion`, refused if the document changed since you looked) and
  restore (`restore`, refused when the path is taken).
- **Bookkeeping.** Every console write is audited write-ahead: a `requested`
  `document.console_action` event is recorded before the store is touched, and the change
  is refused if it can't be; a `completed` event follows the write. Interactive writes —
  save, create, archive, restore, and re-uploading one document edited offline — also
  append to the directory's `log.md` and (save, create, re-upload) stamp
  `principal_edited_at` into the frontmatter. **A bundle import is the one exception:** it
  is a faithful restore, so it is audited but adds no `log.md` lines and no stamp, which
  keeps an export → import round trip exact. A missed `log.md` line or completion event
  after a successful write is reported as a warning, not an error, since the change was
  made.
- **Export / import (#1823).** A zip bundle: one OKF file per document at its store path,
  archived rows under `.archived/<id>/`, and `manifest.json` with each document's version.
  Export streams (documents are read as the writer reaches them) and is audited before it
  starts. Import always previews; apply must present the preview's token and does exactly
  what it showed. It only creates and updates — an update needs the live document to be
  the same row (manifest id, or the id fragment in a download's name) at the bundle's
  version — and never archives anything absent from the bundle. Entry names are
  checked before inflation (no absolute, `..`, backslash or control-character paths), only
  `.md` files with valid OKF frontmatter are taken, and entry count and inflated size are
  capped during extraction. Upload routes authenticate before reading the body. See
  **Bookkeeping** above for how bundle and single-document imports differ.

There is no link-graph view: the backlink index is empty in production, and the static
visualizer was dropped. The orphan/stale/contradiction lint sketched in the original design
memo was dropped as WIP noise, and full CRDT/locking remains out of scope — the
optimistic-concurrency model in §5 is the concurrency story.
