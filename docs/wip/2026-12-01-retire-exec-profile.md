# Retire the executive profile (#2838) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the executive profile's code, tools, route, config and console page, now that #2837 moved every reader and writer to `/shared/principal/writing-style.md`.

**Architecture:** This is mostly deletion. `voice-guide-edits.ts` moves to `src/writing-style/` first, so that `src/executive/` can be deleted whole. Then the work goes outward: the tool bundle, then the service and its wiring, then the console page, scenario stubs and docs. The tables and the #2837 boot migration stay; #2839 drops them.

**Tech Stack:** TypeScript ESM, Fastify routes, React console (TanStack Router), Vitest, YAML scenario cases.

**Spec:** `docs/wip/2026-12-01-writing-style-doc-design.md` ("Retired", "curia-deploy", "PR plan" item 2) and issue #2838's scope and acceptance criteria.

## Global Constraints

- **Branch.** It is stacked on `feat/2836-writing-style` (PR #2841). Don't rebase onto main.
- **Kept:**
  - `src/writing-style/migrate-profile.ts` and its direct SQL read of `executive_profile_current`. They stay until #2839, along with the tables and migration `029_executive_profile.sql`.
  - `SHIPPED_DEFAULT_VOICE` in `migrate-profile.ts`. Its comment calls it a snapshot of `config/executive-profile.yaml`; reword that so it doesn't point to a deleted file. The values stay.
- **Acceptance grep.** `grep -rnE "executiveProfileService|ExecutiveProfileService|executive-profile-get|executive-profile-update|/api/executive|executive-profile\.yaml"` must return nothing. It runs over `src skills agents config apps tests .zap` (excluding `node_modules` and `tests/scenarios/results`), and over `docs/specs` and `docs/dev`. Two exceptions:
  - `migrate-profile.ts`, whose comments may name the old table and tool for context, and `src/db/migrations/135_drop_executive_profile_skill.sql`, which names the two tools to delete their registry rows;
  - historical prose in `CHANGELOG.md`, older ADRs, and `docs/wip/`.
- **`/settings/ghostwriting`.** The route and the Settings nav item "Ghostwriting" are removed. The document is reached from the Documents page; add no replacement nav item.
- **Versions.** No version bumps in `tool.json`, `SKILL.md` or agent YAML.
- **Scenarios.** Never run `pnpm scenarios`. Cases are edited, not run.
- **Repo rules (CLAUDE.md).**
  - ESM with `.js` relative import extensions.
  - No `any`.
  - No empty catch.
  - Comment the why.
  - Unit tests mirror `src/` under `tests/unit/`.
- **Commands.**
  - Run pnpm with `pnpm -C /Users/josephfung/Projects/office-of-the-ceo/worktrees/curia-retire-exec-profile …`, never with `--prefix`.
  - Never chain with `&&`. Use `git -C <path>`.
- **Commits.** Use `git commit -s`, conventional style, with NO Co-Authored-By and no Claude or "Generated with" lines.
- **Main checkout.** Never touch `/Users/josephfung/Projects/office-of-the-ceo/repos/`.

## Review Focus

1. **Boot with no profile service.** `src/index.ts` must still run the #2837 migration, which takes `pool`, not the service, and boot cleanly with the service gone. That includes `stop()` on shutdown.
2. **The HTTP adapter.** It registered the executive routes only when the service existed. Removing them must leave the identity and autonomy route registration that sits beside it untouched.
3. **The loader's capability list.** Removing `executiveProfileService` must not leave any manifest declaring it, because the loader would reject that manifest at startup. Check every `tool.json`.
4. **Scenario harness reachability.** A stub or `not_called` check naming a tool that no longer exists may fail the harness's reach check (`tests/unit/scenarios/cases.test.ts`, stub-coverage). Remove those stubs and checks; don't rename them.
5. **The console build.** The Settings nav list and the router must compile without the page, and no other page may import from it.

---

### Task 1: Move voice-guide-edits to src/writing-style

**Files:**
- Move: `src/executive/voice-guide-edits.ts` → `src/writing-style/voice-guide-edits.ts`. Use `git mv`.
- Move: `tests/unit/executive/voice-guide-edits.test.ts` → `tests/unit/writing-style/voice-guide-edits.test.ts`.
- Modify the importers: `src/onboarding/deep-dive/{calibration-draft,calibration,calibration-prompts,calibration-loop}.ts`, `skills/_shared/{voice-learn-logic,learning-digest,learning-state}.ts`, `skills/learning-digest/tools/resolve-learning-digest/handler.ts`, `skills/learning-jobs/tools/voice-learn/handler.ts`, and any test that imports it. Find them with grep for `executive/voice-guide-edits`.

- [ ] **Step 1:** `git mv` both files. Fix the moved test's import path.
- [ ] **Step 2:** Update every importer. `grep -rn "executive/voice-guide-edits" src skills tests` should return nothing.
- [ ] **Step 3:** Run `pnpm -C $WT run typecheck` and `pnpm -C $WT exec vitest run tests/unit/writing-style tests/unit/onboarding skills/learning-digest skills/learning-jobs`. Expect a pass.
- [ ] **Step 4:** Commit: `refactor(writing-style): move voice-guide-edits out of src/executive (#2838)`.

### Task 2: Remove the executive-profile tool bundle

**Files:**
- Delete: `skills/executive-profile/` (SKILL.md, `executive-profile-get`, `executive-profile-update`, with their handler tests). Also delete `tests/unit/skills/executive-profile-get.test.ts` and `tests/unit/skills/executive-profile-update.test.ts`.
- Modify:
  - `config/registry-defaults.yaml:43`: remove the entry. Reword the `:54` comment so it doesn't name the bundle, or keep it if it is historical context.
  - `agents/coordinator.yaml:155`: remove `executive-profile` from `pinned_skills`. Reword the `:208` comment.
  - `src/activity/describers.ts:603` and `:718`: remove both entries.
  - `src/autonomy/approval-trigger.ts:168`: remove the verb row.
  - `skills/behavioral-preferences-update/tools/behavioral-preferences-update/handler.ts:6`: reword the comment.
- Tests that reference the tools or bundle and need updating:
  - `tests/unit/activity/projection.test.ts`
  - `tests/unit/autonomy/approval-trigger.test.ts`
  - `tests/unit/agents/{resolved-pins-regression,setup-guide-tools,coordinator-calendar-routing}.test.ts`
  - `tests/unit/skills/execution.policy.test.ts`
  - `tests/unit/db/task-repo.seed.test.ts`: there `'executive-profile'` is only sample data, so swap in another real skill name such as `'documents'`.

- [ ] **Step 1:** Delete the bundle and its tests. Remove the registry-defaults and coordinator entries.
- [ ] **Step 2:** Remove the describer and approval-trigger rows, and update the tests listed above so they don't reference the removed tools. Where a test used a removed tool only as an example, swap in another tool with the same property; don't delete the test case.
- [ ] **Step 3:** Run `pnpm -C $WT run typecheck` and `pnpm -C $WT exec vitest run tests/unit/agents tests/unit/activity tests/unit/autonomy tests/unit/skills tests/unit/db/task-repo.seed.test.ts`. Expect a pass. Watch in particular `prompt-budget.test.ts` (the coordinator's skill list gets shorter) and `pinned-context.test.ts`.
- [ ] **Step 4:** Commit: `feat(executive-profile)!: remove the executive-profile tools and bundle (#2838)`.

### Task 3: Remove the service, route, capability and config

**Files:**
- Delete:
  - `src/executive/service.ts`, `types.ts` and `voice-summary.ts`. After Task 1, `src/executive/` is then empty, so remove the directory.
  - `src/channels/http/routes/executive.ts`
  - `config/executive-profile.yaml`
  - `tests/unit/executive/service.test.ts`, plus any other test that only exercises deleted code. Check `tests/unit/executive/`, `tests/integration/` and `tests/unit/channels/http/` for executive route tests.
- Modify:
  - `src/index.ts`:
    - remove the import (`:227`), the construction and initialize block (`:581-593`), the `executiveProfileService` passed to the HTTP adapter (`:4625`) and the `stop()` block (`:4758`);
    - check the ExecutionLayer options (`:3515`) for an `executiveProfileService` key;
    - reword the `:2118` comment, since no service seeds a default any more.
  - `src/skills/execution.ts:440`, `:527`, `:613` and `:691`: remove the field, the option and the context pass-through.
  - `src/skills/loader.ts:46`: remove `'executiveProfileService'` from the capability list.
  - `src/skills/types.ts:67` and `:279-281`: remove the ToolContext field and its doc mention.
  - `src/channels/http/http-adapter.ts:46`, `:81`, `:148` and `:555-557`: remove the import, the config field and the route registration. Keep the comment at `:575` accurate.
  - `src/channels/http/auth.ts:64`: remove `'/api/executive'`.
  - `.zap/plan.yaml:56-57`: remove both URLs.
  - `src/writing-style/migrate-profile.ts:10` and `:27`: reword the comments so they don't point to deleted files. Behaviour is unchanged.
  - `src/onboarding/deep-dive/limits.ts:50-54`: resolve the `TODO(#2838)`. Drop the test pin to `MAX_GUIDE_CHARS`, or rewrite it if the constant is still used. Find that test by grepping `MAX_GUIDE_CHARS`.
  - `src/scheduler/inbox-heartbeat.ts:523`: reword the comment so it doesn't name the removed tool.

- [ ] **Step 1:** Grep every `tool.json` for `executiveProfileService`. Expect none after Task 2; if any remains, stop and report it.
- [ ] **Step 2:** Make the deletions and edits above.
- [ ] **Step 3:** Run `pnpm -C $WT run typecheck`, `pnpm -C $WT run lint`, and `pnpm -C $WT exec vitest run tests/unit` (the speech-service-python failure is local and known). Then run `pnpm -C $WT exec tsup src/index.ts --format esm --no-dts` and `pnpm -C $WT run check:dist-imports`. Expect all to pass.
- [ ] **Step 4:** Commit: `feat(executive-profile)!: remove the executive profile service, route and config (#2838)`.

### Task 4: Remove the Ghostwriting console page

**Files:**
- Delete: `apps/console/src/pages/GhostwritingSettingsPage.tsx`.
- Modify:
  - `apps/console/src/router.tsx:23`, `:131-135` and `:391`: remove the lazy import, the route and its entry in the route tree.
  - `apps/console/src/pages/SettingsPage.tsx:288`: remove the `ghostwriting` nav item. If an `activeSection` union type lists `'ghostwriting'`, remove it there too.
  - `apps/console/src/pages/PersonalitySettingsPage.tsx:22-23` and `:100`: reword the comments so they don't name the removed page.
  - Any console test that references the page or route. Grep `apps/console` for `ghostwriting` and `api/executive`.

- [ ] **Step 1:** Make the edits. `grep -rni "ghostwrit\|api/executive" apps/console/src` should return nothing.
- [ ] **Step 2:** Run `pnpm -C $WT run typecheck` (it covers apps/console) and the console package's tests, `pnpm -C $WT/apps/console exec vitest run` if it has them. Expect a pass.
- [ ] **Step 3:** Commit: `feat(console)!: remove the Ghostwriting settings page (#2838)`.

### Task 5: Scenario stubs and cases

**Files:**
- Modify:
  - `tests/scenarios/stubs/defaults.yaml:57-…`: remove the `executive-profile-get` stub and its comment.
  - `tests/scenarios/stubs/voice-profile.yaml`: delete it if no case uses the `voice-profile` stub set any more (grep the cases for `voice-profile`). If one still does, convert that case to seed the document with `seed.pinned.docs`, the way #2837 did for 10, 18, 30g and 40e, then delete the stub file.
  - `tests/scenarios/README.md`: remove or reword its mentions of the voice-profile stub set and `executive-profile-get`.
  - `tests/scenarios/cases/48j,48k,48l,48m-*.yaml`: remove the `executive-profile-update` stubs and the `voice_not_to_profile` (`not_called: [executive-profile-update]`) checks. The tool no longer exists, so the check proves nothing. Keep the writing-style checks.
  - Cases 10, 18, 30g and 40e: remove any leftover comment that names `executive-profile-get` as current behaviour. A short historical note in the header may stay only if it doesn't name the tool; the acceptance grep covers `tests/`.
  - `tests/unit/scenarios/cases.test.ts` and `tests/scenarios/stub-coverage.json`: update only what the unit tests require.

- [ ] **Step 1:** Make the edits.
- [ ] **Step 2:** Run `pnpm -C $WT exec vitest run tests/unit/scenarios`. Expect a pass. NEVER run `pnpm scenarios`.
- [ ] **Step 3:** Commit: `test(scenarios): drop the executive-profile stubs and checks (#2838)`.

### Task 6: Docs, ADR, changelog and acceptance

**Files:**
- Create: `docs/adr/071-retire-executive-profile-for-writing-style-document.md`, from `docs/adr/template.md`.
  - **Context:** the profile held only `writingVoice`, and onboarding produced a document.
  - **Decision:** the voice lives in the pinned, agent-writable `/shared/principal/writing-style.md`, which is LLM input with no fixed layout. A boot migration converts existing profiles, and #2839 drops the tables.
  - **Consequences:**
    - the voice is visible and editable on the Documents page;
    - it's guarded by the directory and audit logs and the adversarial cases, with no path-specific guard;
    - the coordinator's per-turn context cost goes up;
    - `ToolContext.executiveProfileService` is a breaking ToolContext change.
  - Add a row in `docs/adr/README.md`.
- Modify:
  - `docs/adr/029-passive-email-observation-and-counterfactual-competence.md`: add a "Superseded in part by ADR-071" note at the top. The voice-guide parts now target the document.
  - **Spec 13** (`docs/specs/13-office-identity.md`): rewrite the executive-profile sections to describe the document. Drop the incorrect `compileWritingVoiceBlock` claim, and the claim that deployment agents (essay, social) call `executive-profile-get`; they don't.
  - **Specs 18, 19 and 04:** grep them case-insensitively for "executive profile" and the tool names, and update each mention.
  - `docs/dev/adding-a-tool.md`: remove the `executiveProfileService` capability mention.
  - `docs/adr/017` and `018` mention the profile historically; leave them.
- Create: `changes/feat-2838-retire-exec-profile.md`:

```markdown
### Removed

- **Executive profile** — tools, service, `/api/executive` route and config removed; the writing style document replaces them. (#2838)
- **Ghostwriting settings page** — removed; edit the writing style document on the Documents page. (#2838)

### Changed

- **`ToolContext.executiveProfileService`** — removed (breaking for skills declaring that capability). (#2838)
```

- [ ] **Step 1:** Write the ADR and its README row, the ADR-029 note, the spec and dev-doc edits, and the fragment. Check that each fragment bullet is 15 words or fewer after the em dash.
- [ ] **Step 2:** Run the acceptance grep from the Global Constraints. Expect only the allowed exceptions.
- [ ] **Step 3:** Run, and expect all to pass:
  - `pnpm -C $WT run typecheck`
  - `pnpm -C $WT run lint`
  - `pnpm -C $WT exec vitest run tests/unit/changelog-fragments.test.ts`
  - `pnpm -C $WT test`, where the known speech-service-python failure is local only
- [ ] **Step 4:** Commit: `docs: ADR-071 and specs for retiring the executive profile (#2838)`.
