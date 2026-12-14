# Operator conversations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Curia recognizes the operator as a contact, talks with them through the coordinator, gives them full diagnostics, and does not hold or block replies addressed to them alone.

**Architecture:** The `operator` setting becomes a reference to a contact. The dispatcher stamps an `operator` flag on the task originator (never from the message); the runtime renders an operator sender fact that carries the guidance, so the coordinator prompt does not grow. The outbound gateway tags recipients that are the operator's verified identities and treats "principal and/or operator only" like "principal alone" for the content filter, the judge, band review and PII redaction.

**Tech Stack:** TypeScript (ESM, Node 26), Postgres, Vitest, pino.

**Spec:** `docs/wip/2026-12-12-operator-conversations-design.md`

## Global Constraints

- Never bump `version` in `tool.json`, `SKILL.md` or `agents/*.yaml` (curia CLAUDE.md).
- Commit with `git commit -s`; no AI attribution lines.
- Run `pnpm -C <worktree> run typecheck` before every commit touching `.ts`; tests with `pnpm -C <worktree> exec vitest run <files>`.
- Tests and fixtures use synthetic people only (public repo).
- The coordinator's always-on prompt and roster must not grow: `tests/unit/agents/prompt-budget.test.ts` (prompt ~79 tokens, roster ~2 tokens of headroom). Do not raise a budget.
- No paid scenario runs without the maintainer's agreement and a cost estimate.
- Changelog: one fragment, `changes/docs-operator-conversations.md` (rename to match the branch if it changes).
- `principalIsSoleRecipient` keeps its meaning everywhere. The new widening is a separate flag, used only where Task 5 names it. The autonomy "send to the principal alone" exemption and the principal send carve-outs (ADR-034/035) are not widened.

## Design rulings made while planning

- **ADR-063's turn classifier does not exist yet** (#2569 is unbuilt). Design section 4 becomes a note for #2569: its classifier input must include the operator fact. No task here.
- **Band review and PII redaction also treat the operator-alone audience like the principal alone.** Band review runs on every send not addressed to the principal alone (`outbound-gateway.ts` ~L1983), so it would hold or bounce diagnostics ("unneeded disclosures"), and the redactor would strip addresses from them. This widens design section 8 and replaces section 5's "no operator-specific exemption". **Needs the maintainer's confirmation** before Task 5.
- **The coordinator rule lives in the operator sender fact**, not the coordinator prompt (ADR-046: injection with its trigger), because the prompt has ~79 tokens of headroom.
- **Diagnostics is enabled once, when an operator is linked** (not on every boot), so a later deliberate disable sticks. The boot link runs before `reconcileRegistries`, so the agent and its bundle's tools load on that boot. A link from Setup or the console takes effect at the next restart (Setup's Nylas step restarts anyway).

## Review Focus

1. A channel or a crafted message supplies `metadata.originator.operator = true` → the dispatcher's stamp overwrites it; the flag only ever comes from the setting (Task 4 test).
2. The operator is in a Signal group or an email thread with a third party → full filter, judge and band review (Task 5 test).
3. The operator is cleared or changed in the console while the dispatcher cache holds the old contact → the next message from the old contact is not flagged (Task 1 test).
4. A legacy `{ name, email }` setting whose boot link fails → notices still go to the legacy email; no operator flag yet (Task 1 and Task 3 tests).
5. The operator contact gains an unverified or inactive identity → recipient tagging counts only verified, active identities (Task 5 test).

---

### Task 1: Operator setting shape and lookup

**Files:**
- Modify: `src/settings/registry.ts:22-25,75-95` (type, `parseOperator`)
- Modify: `src/notifications/operator-setting.ts` (replace `createOperatorEmailLookup`)
- Test: `tests/unit/settings/store.test.ts`, `tests/unit/notifications/operator-setting.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // registry.ts
  export interface LinkedOperator { contactId: string }
  export interface LegacyOperator { name: string; email: string } // until the boot link rewrites it
  export type OperatorSetting = LinkedOperator | LegacyOperator;
  export function isLinkedOperator(s: OperatorSetting): s is LinkedOperator;
  // operator-setting.ts
  export interface OperatorLookup {
    contactId(): Promise<string | undefined>;  // cached; DB read only until first success; read failure → undefined + warn (fail closed)
    email(): Promise<string | undefined>;      // never throws; linked → contact's primary verified active email identity; legacy → setting email; failure → last known
    remember(setting: OperatorSetting | null): void; // console/Setup write hook; resets both caches
  }
  export function createOperatorLookup(
    db: SettingsQueryable,
    contacts: Pick<ContactService, 'getIdentitiesForContact'>,
    logger: Pick<Logger, 'warn' | 'error'>,
  ): OperatorLookup;
  ```

- [ ] **Step 1: Failing tests.** In `store.test.ts`, operator parse: `{ contactId: '<uuid>' }` → ok; `{ name: 'Avery Park', email: 'AVERY@EXAMPLE.COM ' }` → ok with lowercased trimmed email (legacy, unchanged behavior); `{ contactId: 'nope' }` → error (must be a UUID); `{ contactId, email }` → error (mixed shapes). In `operator-setting.test.ts`: `contactId()` returns the linked id and does not query again on the second call; returns `undefined` for a legacy setting; returns `undefined` and warns when the first read throws; after `remember(null)` returns `undefined` without a query; after `remember({ contactId: B })` returns `B`. `email()` returns the verified active email identity of the linked contact (ignores unverified and inactive ones), returns the legacy email for a legacy setting, and returns the last known address when the read throws.
- [ ] **Step 2: Run** `pnpm -C . exec vitest run tests/unit/settings/store.test.ts tests/unit/notifications/operator-setting.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the types, `parseOperator` (accepts exactly one shape), `isLinkedOperator`, and `createOperatorLookup`. Update the three `index.ts` call sites (~L1027 creation, ~L2402 `operatorEmail: lookup.email`, ~L3048 `hasOperator`) and every `remember` caller; `createOperatorLookup` needs `contactService`, so create it after ~L847.
- [ ] **Step 4: Run** the same tests plus `pnpm -C . run typecheck`. Expected: PASS. Fix every type error the union causes (Task 3 owns the routes' behavior; here only make them compile, treating a legacy value as before).
- [ ] **Step 5: Commit** `feat(operator): operator setting references a contact`.

### Task 2: Link helper and diagnostics enablement

**Files:**
- Create: `src/contacts/operator-contact.ts`
- Test: `tests/unit/contacts/operator-contact.test.ts`

**Interfaces:**
- Consumes: `ContactService` methods `resolveByChannelIdentity`, `createContact`, `linkIdentity`, `verifyIdentity`, `setTier`, `getIdentitiesForContact`.
- Produces:
  ```ts
  export type LinkOperatorResult =
    | { ok: true; contactId: string; created: boolean }
    | { ok: false; reason: 'is_principal' | 'blocked'; message: string };
  export async function linkOperatorContact(
    deps: { contacts: Pick<ContactService, 'resolveByChannelIdentity' | 'createContact' | 'linkIdentity' | 'verifyIdentity' | 'setTier' | 'getIdentitiesForContact'>; logger: Logger },
    input: { name: string; email: string },
  ): Promise<LinkOperatorResult>;
  export const OPERATOR_DIAGNOSTICS_ENTRIES: ReadonlyArray<{ kind: 'agent' | 'skill'; name: 'diagnostics' }>;
  export async function enableOperatorDiagnostics(
    enable: (kind: 'agent' | 'skill', name: string) => Promise<unknown>,
    logger: Logger,
  ): Promise<void>; // enables both entries; logs and continues on a per-entry failure
  ```

- [ ] **Step 1: Failing tests**, one per match case: no contact → creates (kind `person`, tier `known`, `source: 'operator_setup'`) and links a verified email identity, `created: true`; principal's contact (`systemRole: 'principal'`) → `{ ok: false, reason: 'is_principal', message: 'That address is the principal's. Choose "Myself" instead.' }`; tier `blocked` → `reason: 'blocked'`; tier `unknown` → `setTier(id, 'known')`; unverified identity → `verifyIdentity(identityId)`; tier `trusted` → no `setTier` call. `enableOperatorDiagnostics` calls `enable('agent','diagnostics')` and `enable('skill','diagnostics')`, and a rejection on the first still attempts the second and logs at `error`.
- [ ] **Step 2: Run** `pnpm -C . exec vitest run tests/unit/contacts/operator-contact.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `resolveByChannelIdentity('email', email)` does not return identity ids; use `getIdentitiesForContact` to find the email identity to verify. If `'operator_setup'` is not a valid contact `source`, use the closest existing value and say so in the commit body.
- [ ] **Step 4: Run** tests + typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(operator): link the operator to a contact`.

### Task 3: Wire Setup, console, boot link, merge and delete guard

**Files:**
- Modify: `src/setup/setup-settings.ts` (`readSetupState`, `updateSetupState`), `src/channels/http/routes/setup.ts:~545-570`
- Modify: `src/channels/http/routes/operator.ts` (GET/PUT/history)
- Modify: `src/channels/http/routes/contacts.ts:~422-430` (DELETE)
- Create: `src/contacts/operator-boot-link.ts`, `src/contacts/operator-merge-subscriber.ts`
- Modify: `src/index.ts` (boot link before `reconcileRegistries` ~L1653; subscriber; route options)
- Test: `tests/unit/setup/setup-settings.test.ts`, `tests/unit/channels/http/operator-routes.test.ts`, `tests/unit/channels/http/contacts-routes*.test.ts` (extend the existing DELETE test file), `tests/unit/contacts/operator-boot-link.test.ts`, `tests/unit/contacts/operator-merge-subscriber.test.ts`

**Interfaces:**
- Consumes: Task 1 `OperatorLookup`, `isLinkedOperator`; Task 2 `linkOperatorContact`, `enableOperatorDiagnostics`.
- Produces:
  ```ts
  export async function linkLegacyOperatorAtBoot(deps: {
    pool: SettingsPool; contacts: /* Task 2 deps */; lookup: OperatorLookup;
    enable: (kind: 'agent' | 'skill', name: string) => Promise<unknown>; logger: Logger;
  }): Promise<'linked' | 'nothing_to_do' | 'refused'>;
  export function subscribeOperatorMerge(bus: EventBus, deps: { pool: SettingsPool; lookup: OperatorLookup; logger: Logger }): void;
  ```

- [ ] **Step 1: Failing tests.**
  - Operator routes: `GET /api/operator` for a linked setting returns `{ operator: { name: <contact displayName>, email: <verified email> } }` (response shape unchanged); `PUT` with name+email calls the linker, stores `{ contactId }`, calls `lookup.remember({ contactId })` and the diagnostics enabler; a linker refusal returns 400 with the linker's message and writes nothing; `clear` clears the setting and does not touch the contact; history renders a legacy value as name/email and a linked value as the contact's name, or `Removed contact` when it no longer exists.
  - Setup: `updateSetupState` with operator name+email links through an injected linker and writes `{ contactId }` in the same `writeSettings` call; `readSetupState` derives `operatorName`/`operatorEmail` from the linked contact; a refusal surfaces as `InvalidSettingError` (the route's existing 400 path).
  - Boot link: legacy setting → links, rewrites to `{ contactId }`, enables diagnostics, returns `linked`; linked or absent setting → `nothing_to_do`, no writes; linker refusal → `refused`, setting unchanged, logs at `error`.
  - Merge subscriber: `contact.merged` with `secondaryContactId` = operator → setting becomes `{ contactId: primaryContactId }` and `lookup.remember` is called; any other merge → no write.
  - Contacts DELETE: the operator's contact id → 409 `{ error: 'This contact is the operator. Change the operator first (Settings → System → Operator).' }` and no delete; another id → 204 as today.
- [ ] **Step 2: Run** the five test files. Expected: FAIL.
- [ ] **Step 3: Implement.** In `index.ts`, call `linkLegacyOperatorAtBoot` in a try/catch (log `error`, "retries on the next boot") just before `reconcileRegistries`, with `enable` built on `agentRegistryRepo.installAndEnable` / `skillRegistryRepo.installAndEnable` falling back to `.enable` when the row exists, so the bundle's member tools enroll in that boot's reconcile. Runtime links (routes) use `registryService.installAndEnable`. Subscribe the merge handler on layer `system` (first `contact.merged` subscriber; permissions already allow it).
- [ ] **Step 4: Run** the tests + `tests/unit/setup/checklist.test.ts` + typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(operator): link the operator in Setup, console and at boot`.

### Task 4: Operator flag on the originator, sender facts and audit

**Files:**
- Modify: `src/contacts/types.ts:237` (`TaskOriginator`), `src/contacts/stamp-originator.ts`, `src/dispatch/dispatcher.ts:~1090-1100`
- Modify: `src/agents/prompts/sender-line.ts`, `src/agents/runtime.ts:~1899-1905,1957-1969`, `src/agents/prompts/late-wake-sender.ts:~90-101`
- Modify: `src/agents/delegated-task-context.ts` (`RequesterContextEvidence`, `requesterContextEvidence`, `renderDelegatedTaskContext`, the harness identity), `src/bus/events.ts:2177` (payload)
- Test: `tests/unit/contacts/stamp-originator.test.ts`, `tests/unit/agents/prompts/sender-line.test.ts`, `tests/unit/agents/delegated-task-context.test.ts`, the dispatcher originator test that already covers `authenticated`

**Interfaces:**
- Consumes: Task 1 `OperatorLookup.contactId()`.
- Produces: `TaskOriginator.operator?: true` (absent otherwise); `StampOriginatorInput.isOperator: boolean`;
  ```ts
  export const OPERATOR_LINE = "This sender is the operator: the person who set Curia up for the principal and runs it. They may ask about your own status and behavior, including diagnostics. For anything else, treat them as the contact they are.";
  export const UNAUTHENTICATED_OPERATOR_LINE = "This message matches the operator's address, but its channel did not prove they sent it. Don't share diagnostics or internal state on this turn.";
  // renderSenderFacts input gains: operator?: 'authenticated' | 'unauthenticated'
  // RequesterContextEvidence and DelegationRequesterContextPayload gain: isOperator: boolean
  ```

- [ ] **Step 1: Failing tests.** Stamp: `isOperator: true` → `originator.operator === true`; `false` → no `operator` key; a message whose metadata already carries `originator: { operator: true }` from the channel ends with no `operator` key when the sender is not the operator (Review Focus 1). Dispatcher: sender contact id equals `lookup.contactId()` → stamped; lookup returns `undefined` → not stamped. Sender facts: `operator: 'authenticated'` appends `OPERATOR_LINE`; `'unauthenticated'` appends `UNAUTHENTICATED_OPERATOR_LINE`; absent → neither. Late-wake: an operator originator with `authenticated !== true` gets the unauthenticated line. Delegation: evidence and the emitted payload carry `isOperator: true` for an operator originator, and `renderDelegatedTaskContext` states the requester is the operator.
- [ ] **Step 2: Run** those files. Expected: FAIL.
- [ ] **Step 3: Implement.** The runtime derives `operator` from `originator.operator` and `originator.authenticated`. The dispatcher reads the lookup once per inbound turn (cached, Task 1).
- [ ] **Step 4: Run** the tests + `tests/unit/agents/prompt-budget.test.ts` + typecheck. Expected: PASS (the sender fact is per-turn injection, not always-on prompt).
- [ ] **Step 5: Commit** `feat(operator): Curia knows when it is talking with the operator`.

### Task 5: Outbound — operator-alone audience treated like the principal alone

Do not start until the maintainer confirms the band-review and redaction ruling above.

**Files:**
- Modify: `src/skills/outbound-gateway.ts` (`buildFilterRecipients` ~L4252, `finalizeRecipientSet` ~L4290, send path ~L1982-2118, ~L4077, ~L4807), `src/contacts/principal-recipient.ts:52`
- Modify: `src/dispatch/outbound-filter.ts` (`FilterCheckInput`, `check()` ~L253, judge input ~L530), `src/dispatch/outbound-judge.ts` (`JudgeInput`, `review` ~L118, `publishDecision` ~L262, header comment L16), `src/dispatch/pii-redactor.ts:90,132`
- Modify: `src/bus/events.ts:1713` (`OutboundJudgeOutcome`), `src/audit/field-extraction.ts:~283`
- Modify: `src/index.ts` (operator identities array for the gateway)
- Test: `tests/unit/dispatch/outbound-filter.test.ts`, `tests/unit/dispatch/outbound-judge.test.ts`, `tests/unit/bus/events.test.ts`, the gateway test that covers `principalIsSoleRecipient`, `tests/unit/contacts/principal-recipient.test.ts`

**Interfaces:**
- Consumes: Task 1 lookup (operator contact id) and `ContactService.getIdentitiesForContact`.
- Produces:
  ```ts
  // principal-recipient.ts
  export function computePrivilegedSoleAudience(recipients: readonly { isPrincipal: boolean; isOperator: boolean }[]): boolean; // length > 0 && every(r => r.isPrincipal || r.isOperator)
  // FilterRecipient gains isOperator: boolean; FilterCheckInput and JudgeInput gain privilegedSoleAudience?: boolean
  // OutboundJudgeOutcome gains 'skipped_operator_sole'
  ```
  The gateway gets `operatorIdentities: ReadonlyArray<{ channel: string; identifier: string }>`, a shared array refreshed at boot, on operator change (`remember`) and on identity changes, mirroring how the principal's verified identities array is refreshed in `index.ts`. Only verified, active identities go in it.

- [ ] **Step 1: Failing tests.** Filter: content with a bus event name (`outbound.blocked`) and trust vocabulary, `privilegedSoleAudience: true` → passes stage 1; same content to a known third party → blocked (`internal-structure`); a secret pattern with `privilegedSoleAudience: true` → still blocked. Judge: `privilegedSoleAudience: true`, `principalIsSoleRecipient: false` → no LLM call, outcome `skipped_operator_sole`; principal-sole still records `skipped_principal_sole`. Gateway: recipients = operator's verified Signal identity → `privilegedSoleAudience: true`, band review does not run, redactor treats it as private; operator plus a third party → false, band review runs (Review Focus 2); an operator identity that is unverified or inactive is not tagged (Review Focus 5); principal + operator → true, while `principalIsSoleRecipient` stays false (the autonomy exemption is unchanged). Field extraction maps `skipped_operator_sole` to success.
- [ ] **Step 2: Run** those files. Expected: FAIL.
- [ ] **Step 3: Implement.** Compute `privilegedSoleAudience` beside `principalIsSoleRecipient` in `finalizeRecipientSet`. Use it for: the four stage-1 bypasses (pass `principalIsSoleRecipient || privilegedSoleAudience` into `applyPrincipalBypass`), the judge skip, `bandReviewRuns`, and the redactor's private-audience check. Leave every other `principalIsSoleRecipient` use alone.
- [ ] **Step 4: Run** the tests + typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(operator): replies to the operator alone skip internal-content checks`.

### Task 6: Diagnostics agent serves the operator

**Files:**
- Modify: `agents/diagnostics.yaml` (L4-19 description and `delegate_when`, L29, L36, L150-156 audience section)
- Test: `tests/unit/agents/prompt-budget.test.ts` (run only)

- [ ] **Step 1:** Rewrite `description` and `delegate_when` to "the principal or the operator" with no net token growth (the roster has ~2 tokens of headroom): e.g. `delegate_when` starts "The principal or operator asks what happened…" and drops the closing "Its findings are for the principal only." sentence (the audience rule lives in the agent's own prompt). Rewrite "Audience — principal only" as "Audience — the principal or the operator": address only the requester named in the delegated context when it is the principal or the operator; still decline third parties and never phrase findings for forwarding. Update L29 and L36 to match. Do not change `version`.
- [ ] **Step 2: Run** `pnpm -C . exec vitest run tests/unit/agents/prompt-budget.test.ts` and `pnpm -C . report:budget --agent coordinator`. Expected: PASS, roster at or under its budget.
- [ ] **Step 3: Commit** `feat(diagnostics): answer the operator as well as the principal`.

### Task 7: Docs, ADR amendment, changelog

**Files:**
- Modify: `docs/adr/068-operator-notices.md` (Amended line + a section), `docs/adr/README.md` row 068, `docs/specs/08-operations.md` (operator paragraph ~L331), `docs/specs/09-contacts-and-identity.md`, `docs/specs/15-outbound-safety.md` (judge outcomes list ~L342, the private-audience rule), `docs/wip/2026-12-12-operator-conversations-design.md` (sections 4, 5, 8 per the rulings)
- Create: `changes/docs-operator-conversations.md`

- [ ] **Step 1:** Amend ADR-068: the operator is a contact referenced by the setting; Curia talks with them through the coordinator; they get diagnostics; replies to the operator alone are treated like replies to the principal alone by the content filter, judge, band review and redactor; secrets still block; they hold no approval rights and no tier of their own; notices stay one-way. Note #2569 must give its classifier the operator fact.
- [ ] **Step 2:** Changelog fragment, each bullet ≤ 15 words after the dash, e.g. under Added: `- **Operator conversations** — the operator can message Curia for status and diagnostics without principal approval.` and under Changed: `- **Operator setting** — now references a contact; existing installs are linked at boot.`
- [ ] **Step 3: Run** `pnpm -C . exec vitest run tests/unit/changelog-fragments.test.ts`. Expected: PASS.
- [ ] **Step 4: Commit** `docs(operator): amend ADR-068 and specs for operator conversations`.
