// skills/web-browser/handler.ts — web-browser skill implementation.
//
// Dispatches browser actions to BrowserService, which holds the warm Playwright
// browser. Each action performs one browser operation and returns the current
// page state (cleaned DOM text + optional screenshot).
//
// A single call may also carry a `actions` array — a sequence of actions run in
// order against the SAME page in one skill invocation (one LLM turn). This is how a
// whole survey page (a dozen radio clicks + Next) is filled in one turn instead of
// a dozen, so a long form fits inside one wake's turn budget instead of forcing the
// work to be split across scheduled subtasks. See performAction + the batch loop below.
//
// The LLM drives navigation logic via its tool-use loop. This handler is the
// hands — it executes what the LLM decides, not the reverse.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import type { BrowserAction } from '../../../../src/browser/types.js';
import type { BrowserSession } from '../../../../src/browser/browser-session.js';
import type { Page, Frame, Locator } from 'playwright';
// extractFrameContent runs inside the browser (passed to frame.evaluate). It lives in
// its own module so the DOM lib it needs is scoped there, not leaked into this
// server-side handler. See dom-extract.ts.
import { extractFrameContent } from './dom-extract.js';
import { jitteredDelay, simulateHumanPresence, humanClick, humanFocusField, humanType } from '../../../../src/browser/human-behavior.js';
import { googleWorkspaceUrlError, isGoogleWorkspaceFileUrl, isGoogleWorkspaceLanding } from '../../../../src/skills/_shared/google-workspace-url.js';
import { isCodeShaped } from '../../../../src/verification/code-shape.js';
import { registrableDomain, sameRegistrableDomain } from '../../../../src/verification/domain.js';
import type { VerificationRuntime } from '../../../../src/verification/index.js';
import { registerCodes } from '../../../../src/verification/track-codes.js';
import type { Verification } from '../../../../src/verification/types.js';
import { SecretRefRefusal, isCardSecretField, parseSecretRef } from '../../../../src/secrets/structured-secret-schema.js';
import { detectVerificationScreen } from './verification-detect.js';
import { isBlockedFrameUrlResolved, resolvesPrivate } from './frame-url.js';
import { focusedFrame } from './focus-frame.js';
import {
  DEFAULT_SETTLE_TIMING,
  PageActivity,
  actionStartedNavigation,
  isHandoffUrl,
  reportableChain,
  settlePage,
  type SettleResult,
  type SettleTiming,
} from './settle.js';
import { clearSiteData, hostForDomainInput } from './clear-site-data.js';
import {
  FRAME_MARKER_PREFIX,
  REF_SECTION_SENTINEL,
  WEB_PAGE_CONTENT_END,
  WEB_PAGE_CONTENT_START,
} from '../../../../src/skills/_shared/web-page-content.js';

// Maximum cleaned DOM content length before truncation.
// Prevents token blowout on content-heavy pages.
const MAX_CONTENT_LENGTH = 15_000;

// Max interactable elements to tag with a ref and list per frame before truncating.
// A module constant (not config) to match MAX_CONTENT_LENGTH above; both are halves of
// one content budget. Passed into the in-browser extractor since it can't import this.
const MAX_INTERACTABLE_REFS = 200;

// FLOOR (guaranteed minimum), not a ceiling, for the interactable-ref list within
// MAX_CONTENT_LENGTH. A large page body can't starve the refs below this (they're the
// agent's only exact selectors). But the refs are NOT capped here: when the body is small,
// the list may grow into whatever budget the body leaves free (see getCleanedContent).
// The old code used this same number as a hard cap, which silently dropped the tail of a
// long list — e.g. a survey's "Next" button — even when 40%+ of the page budget sat unused.
const MIN_INTERACTABLE_CHARS = 6_000;

// REF_SECTION_SENTINEL, the header extractFrameContent prefixes its interactable list
// with, comes from src/skills/_shared/web-page-content.ts with the rest of the page
// layout, which the provenance reader (mainFrameProse, #2498) parses back. dom-extract.ts
// keeps its own copy of the literal on purpose: that function is serialized into the page
// and cannot reference module scope. Change both together. getCleanedContent splits on it
// to budget prose and refs separately.

// How long to wait for network activity to quiesce after a navigation. Heavy SPAs
// (e.g. OpenTable's date picker) hydrate well after `domcontentloaded`, so we give
// them a moment to settle — but many sites never reach full idle, so this is
// best-effort and a timeout here must NOT fail the navigation. Kept well under the
// skill's timeout (20s goto + 5s here leaves headroom).
const NETWORK_IDLE_TIMEOUT_MS = 5_000;

// Best-effort settle after an interaction (click/hover/press_key/scroll) that may or
// may not trigger navigation. Short — we don't want to stall when nothing navigates.
const INTERACTION_SETTLE_TIMEOUT_MS = 1_500;

// How long to poll for an in-flight edge challenge (Cloudflare "Just a moment…") to
// clear before we treat the page as blocked. Kept under the skill timeout budget.
const CHALLENGE_POLL_TIMEOUT_MS = 12_000;
const CHALLENGE_POLL_INTERVAL_MS = 500;

// Circuit-breaker: after this many CONSECUTIVE failed interaction actions on one session,
// refuse further interaction rather than let a stuck agent drain its budget into a futile
// loop (a survey where every ref went stale produced dozens of ~40s failures in one run).
const BREAKER_THRESHOLD = 4;

// Actions that resolve a locator and can hang/fail on a stale ref or occluded target — the
// ones the breaker gates. Recovery/read actions (get_content, navigate, scroll, screenshot,
// press_key, close_session) are always allowed so the agent can re-read and recover; a
// successful action of ANY kind resets the streak.
const INTERACTION_ACTIONS: ReadonlySet<string> = new Set(['click', 'type', 'select', 'hover', 'wait_for']);

// How long `wait_for` waits for an element to become visible before giving up.
const WAIT_FOR_TIMEOUT_MS = 10_000;

// Time kept back from the skill's deadline when settling a page (#2244), for the final
// read, the verification check and a screenshot after it.
const SETTLE_DEADLINE_RESERVE_MS = 15_000;

// Page errors this long before the call started still count as recent (#2244 point 9):
// the page may have stalled before the agent looked at it again.
const CONSOLE_ERROR_LOOKBACK_MS = 60_000;

// Longest console error returned, cut after redaction.
const MAX_CONSOLE_ERROR_CHARS = 300;

// The actions dispatched per page operation (everything except close_session, which is
// terminal and handled directly in execute()). Hoisted so both the batch/single validation
// path and performAction's guard reference one list.
const VALID_ACTIONS: BrowserAction[] = ['navigate', 'click', 'type', 'select', 'scroll', 'hover', 'press_key', 'wait_for', 'get_content', 'screenshot', 'close_session', 'clear_site_data'];

// Actions that only run on their own, never as a step of a batch.
const STANDALONE_ACTIONS: ReadonlySet<string> = new Set(['close_session', 'clear_site_data']);

// Cap on the number of actions in one batched call. A real form page is well under this
// (a 16personalities page is ~12 answers + Next); the cap bounds a single call's wall-clock
// under the skill timeout and stops a runaway sequence. Exceeding it is a clear error, not a
// silent truncation.
const MAX_BATCH_ACTIONS = 50;

// Browser destination guard (#2017, design §5). The execution layer exempts web-browser
// from its sign-in-code scrub so a code can actually be typed; this is the refusal when a
// tracked code is headed anywhere but its verification's page domain. Never echoes the value.
const TRACKED_CODE_REFUSAL =
  'refused: this page or frame is not the sign-in page this code belongs to, so it was not entered. ' +
  'Enter it only in the code field of the sign-in page the verification was opened on.';

// The same guard for press_key (#2017): one character per press could spell a tracked code
// into a field the type guard would refuse. Never names the key or a code.
const TRACKED_CODE_KEY_REFUSAL =
  'refused: a sign-in code is being handled and the focused field is not on the sign-in page of a ' +
  'verification in this browser session, so no character was typed. Enter a code with type ' +
  '(selector and text) on the sign-in page instead.';

/** One step in a batched call — the same per-action fields as a single invocation, minus
 *  the call-level fields (session_id/incognito/block_ads/screenshot), which apply to the
 *  whole batch and are read once from the top-level input. */
interface BrowserActionStep {
  action?: string;
  url?: string;
  selector?: string;
  text?: string;
  value?: string;
  key?: string;
  secret_ref?: string;
}

/** Everything performAction needs to run one step against the live page. */
interface ActionDeps {
  page: Page;
  session: BrowserSession;
  ctx: ToolContext;
  sessionId: string;
  /** Watches the page for navigations, so a step knows whether it started one (#2244). */
  activity: PageActivity;
  timing: SettleTiming;
  /** Epoch ms after which no settle wait may run (the skill deadline less a reserve). */
  settleDeadline: number | undefined;
  /** Called the instant a secret value is registered on the session — BEFORE the risky fill
   *  that follows. Screenshot suppression latches on this, so it holds even if the fill then
   *  throws mid-typing (which skips the step's normal return). This is what keeps the #973
   *  screenshot hard-guard fail-CLOSED in batch mode. */
  markSecretInjected: () => void;
}

/** Result of performing one step. `ok:false` is a VALIDATION error (bad/missing params) —
 *  it does NOT count toward the circuit breaker and stops a batch cleanly. Execution errors
 *  (stale ref, Playwright failure) THROW instead, so the caller counts them and redacts them.
 *  (Secret injection is signalled out-of-band via ActionDeps.markSecretInjected so it survives
 *  a throw, not returned here.) `navigated` is true when the step started a main-frame
 *  navigation, so the caller lets the page settle before the next step (#2244). */
type PerformResult = { ok: true; navigated?: boolean } | { ok: false; error: string };

// Monotonic epoch seed for element refs (g<epoch>f<frame>e<n>). Passed into extractFrameContent
// on every read; a fresh document adopts the then-current value as its epoch, a re-read document
// keeps the epoch it already took. Because this counter NEVER resets — including across a page
// navigation, which DOES reset the page's own window-scoped counters — every document gets a
// distinct epoch, so a ref minted before a navigation carries an older epoch and matches nothing
// afterwards (fail closed) instead of colliding with the new page's recycled e-numbers. Process-
// global and monotonic; resetting on restart is fine (pre-restart refs aren't in any live context).
let refEpochSeed = 0;

export class WebBrowserHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.browserService) {
      // Written for the operator, who is the one who can act on it; the agent relays it. (#2541)
      return {
        success: false,
        error:
          'The web browser is not available on this Curia: the browser failed to start (see the ' +
          '"Browser service failed to start" log line). The shipped docker-compose.yml runs it as the ' +
          '`browser` service; running from source needs Chromium (`pnpm exec patchright install chromium`). ' +
          'See docs/dev/configuration.md, "Web browser". web-fetch still reads pages that need no JavaScript.',
      };
    }

    const { action, url, selector, text, value, key, secret_ref, session_id, screenshot, block_ads, incognito, keep_warm, actions, domain } = ctx.input as {
      action?: string;
      url?: string;
      selector?: string;
      text?: string;
      value?: string;
      // key: the keyboard key for the press_key action (e.g. "Enter", "Tab", "ArrowRight",
      // "Escape"). Playwright key syntax. Only meaningful for press_key.
      key?: string;
      // secret_ref (#973): name of a user.* vault secret to type by reference. The literal
      // value is dereferenced server-side via ctx.resolveSecretRef and never enters this
      // handler's inputs, return value, or logs. Mutually exclusive with `text`.
      secret_ref?: string;
      session_id?: string;
      screenshot?: boolean;
      // block_ads (#987): opt in to ad/tracker blocking. Off by default — login,
      // authenticated, and form-fill flows must not carry a privacy-extension signal.
      block_ads?: boolean;
      // incognito (#987): run this session in a fresh, isolated context instead of the
      // principal's persistent profile. For Curia's own logins or throwaway flows.
      incognito?: boolean;
      // keep_warm (ADR-030): pin this session so it survives the idle TTL between wakes — for
      // a long-running task that will resume the same live page later. Record the session_id
      // and pass it back on the next wake to reattach.
      keep_warm?: boolean;
      // actions: an optional sequence of steps to run in order against the same page in one
      // call. When present, the top-level action/selector/… fields are ignored and each step
      // supplies its own. Lets a whole form page be filled in a single turn.
      actions?: unknown;
      // domain: the host clear_site_data forgets (#2244). Only meaningful for that action.
      domain?: string;
    };

    // --- Build the step list: a batch (`actions`) or a single top-level action ---
    const isBatch = actions !== undefined && actions !== null;
    let steps: BrowserActionStep[];
    if (isBatch) {
      if (!Array.isArray(actions) || actions.length === 0) {
        return { success: false, error: 'actions must be a non-empty array of {action, ...} steps' };
      }
      if (actions.length > MAX_BATCH_ACTIONS) {
        return { success: false, error: `actions has ${actions.length} steps; the maximum per call is ${MAX_BATCH_ACTIONS}. Split the work across calls.` };
      }
      steps = [];
      for (let i = 0; i < actions.length; i++) {
        const s = actions[i];
        if (typeof s !== 'object' || s === null || Array.isArray(s)) {
          return { success: false, error: `actions[${i}] must be an object with an "action" field` };
        }
        steps.push(s as BrowserActionStep);
      }
    } else {
      steps = [{ action, url, selector, text, value, key, secret_ref }];
    }

    // Validate every step's action verb up front, before acquiring a session, so a typo
    // fails with a clear message rather than mid-flight. close_session (it tears the session
    // down) and clear_site_data (it signs a host out) are only valid as single, standalone
    // actions — never inside a batch.
    for (let i = 0; i < steps.length; i++) {
      const stepAction = steps[i]!.action;
      if (!stepAction || typeof stepAction !== 'string') {
        return { success: false, error: isBatch ? `actions[${i}] is missing "action" (string)` : 'Missing required input: action (string)' };
      }
      if (!VALID_ACTIONS.includes(stepAction as BrowserAction)) {
        return { success: false, error: `Unknown action: "${stepAction}". Valid actions: ${VALID_ACTIONS.join(', ')}` };
      }
      if (isBatch && STANDALONE_ACTIONS.has(stepAction)) {
        return { success: false, error: `actions[${i}]: ${stepAction} cannot be used inside a batch — call it as a single action` };
      }
      // Only navigate opens a URL. Anything else would run against whatever page is already
      // open (often about:blank) and report success, so refuse rather than go somewhere
      // implicitly: a read must never change the page (#2546).
      if (stepAction !== 'navigate' && isUrlGiven(steps[i]!.url)) {
        return { success: false, error: `${isBatch ? `actions[${i}]: ` : ''}url only applies to navigate, so nothing was done. Call navigate with the url first, then ${stepAction}.` };
      }
    }
    if (isBatch && isUrlGiven(url)) {
      return { success: false, error: 'A top-level url is not used with actions, so nothing was done. Add a navigate step with the url to actions.' };
    }

    // --- close_session: single, terminal action; no page interaction needed ---
    if (!isBatch && steps[0]!.action === 'close_session') {
      if (!session_id || typeof session_id !== 'string') {
        return { success: false, error: 'close_session requires session_id' };
      }
      // screenshot: true is intentionally ignored for close_session — the browser
      // context is being destroyed, so capturing a screenshot would be meaningless
      // and could race with the context teardown. The spec's "any action" clause
      // applies to actions that maintain session state; close_session is terminal.
      try {
        await ctx.browserService.closeSession(session_id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.log.error({ err, session_id }, 'Failed to close browser session');
        return { success: false, error: `Failed to close browser session: ${message}` };
      }
      ctx.log.info({ session_id }, 'Browser session closed');
      return { success: true, data: { content: '', session_id, url: '' } };
    }

    // clear_site_data needs a host; check before acquiring a session.
    let hostToClear: string | null = null;
    if (!isBatch && steps[0]!.action === 'clear_site_data') {
      if (!domain || typeof domain !== 'string') {
        return { success: false, error: 'clear_site_data requires domain (string — e.g. "aircanada.com")' };
      }
      hostToClear = hostForDomainInput(domain);
      if (!hostToClear) {
        return { success: false, error: `clear_site_data: "${logSafeText(ctx, domain)}" is not a website domain (e.g. "aircanada.com")` };
      }
    }

    // --- All other actions: acquire session once for the whole call ---
    let sessionId: string;
    let page: Page;
    // Keep the session itself (not just its page) so we can register injected secret
    // values for value-aware redaction (#973) and scrub them from returned content.
    let session: BrowserSession;
    // Marks the call as over, so the session cap may evict this session again (#2270).
    let release: () => void;
    try {
      const result = await ctx.browserService.getOrCreateSession(session_id ?? undefined, {
        incognito: incognito === true,
        blockAds: block_ads === true,
        keepWarm: keep_warm === true,
        signal: ctx.signal,
      });
      sessionId = result.sessionId;
      session = result.session;
      release = result.release;
      page = result.session.page as Page;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, session_id }, 'Failed to acquire browser session');
      return { success: false, error: `Failed to acquire browser session: ${message}` };
    }

    // A timed-out call is abandoned, not stopped: on a page that never answers, the `finally`
    // below never runs, and the session would count as busy until its TTL.
    // Already abandoned while the session was being acquired (a reused session ignores the
    // signal): give it back and run nothing, since nobody is waiting for the result.
    if (ctx.signal?.aborted) {
      release();
      return { success: false, error: 'Browser call was cancelled before it started' };
    }
    ctx.signal?.addEventListener('abort', release, { once: true });

    try {
      // session_reused is only meaningful when the caller ASKED to reuse a session. When a live
      // session_id was passed, true = we reattached to it, false = it had expired and a fresh one
      // was minted (re-navigate + resume). When no (usable) session_id was passed there was nothing
      // to reattach to, so we leave it undefined and omit the field below — emitting `false` there
      // would misread as "your session expired". Mirror getOrCreateSession's own truthiness check
      // (`if (sessionId)`): an empty string is treated as "no session provided".
      const sessionProvided = typeof session_id === 'string' && session_id.length > 0;
      const sessionReused = sessionProvided ? sessionId === session_id : undefined;

      // --- clear_site_data: forget one host in this session's profile (#2244) ---
      // Recovery for a sign-in that was interrupted and left the profile half-signed-in. It
      // runs under the same autonomy gate as every other web-browser call.
      if (hostToClear) {
        try {
          const cleared = await clearSiteData(session.context, page, hostToClear, ctx.log);
          const data: Record<string, unknown> = {
            content: '',
            session_id: sessionId,
            url: session.redactInjectedSecrets(page.url()),
            cleared: { host: cleared.host, cookies: cleared.cookiesCleared, origins: cleared.originsCleared },
          };
          if (sessionReused !== undefined) data.session_reused = sessionReused;
          return { success: true, data };
        } catch (err) {
          const safeMessage = logSafeText(ctx, session.redactInjectedSecrets(err instanceof Error ? err.message : String(err)));
          ctx.log.error({ sessionId, host: hostToClear, errMessage: safeMessage }, 'clear_site_data failed');
          return { success: false, error: `Browser action "clear_site_data" failed: ${safeMessage}` };
        }
      }

      // Watch the page for the whole call, so each step knows whether it navigated and a
      // redirect chain can be reported (#2244). Detached however the call ends.
      const activity = new PageActivity(page);
      try {
        return await this.runSteps({ ctx, steps, isBatch, page, session, sessionId, sessionReused, screenshot, activity });
      } finally {
        activity.detach();
      }
    } finally {
      ctx.signal?.removeEventListener('abort', release);
      release();
    }
  }

  /** Run the steps of one call against the page, then read back its final state. */
  private async runSteps(args: {
    ctx: ToolContext;
    steps: BrowserActionStep[];
    isBatch: boolean;
    page: Page;
    session: BrowserSession;
    sessionId: string;
    sessionReused: boolean | undefined;
    screenshot: boolean | undefined;
    activity: PageActivity;
  }): Promise<ToolResult> {
    const { ctx, steps, isBatch, page, session, sessionId, sessionReused, screenshot, activity } = args;
    const callStartedAt = Date.now();
    // Settle timings (#2244). Only the cap is configurable (browser.settleCapMs).
    const timing: SettleTiming = {
      ...DEFAULT_SETTLE_TIMING,
      capMs: ctx.browserService?.settleCapMs ?? DEFAULT_SETTLE_TIMING.capMs,
    };
    const settleDeadline = ctx.deadline !== undefined ? ctx.deadline - SETTLE_DEADLINE_RESERVE_MS : undefined;
    // Where the reported redirect chain starts: the call's first page, moved to each step
    // that navigates, so the chain shown is the one that produced the final page.
    let chainStart = activity.chainStart(true);

    // Run each step in order against the same page. A batch stops at the first failure and
    // reports how far it got, with fresh page content so the agent can recover. injected-secret
    // suppression is per-CALL: if any step filled a secret, we refuse a screenshot this call.
    // markSecretInjected latches the moment a secret is registered (even if the fill then
    // throws), so the screenshot guard can't fail open in the throw-before-return window.
    let injectedSecretThisCall = false;
    const markSecretInjected = (): void => { injectedSecretThisCall = true; };
    let completed = 0;
    // A `screenshot` step is a no-op inside performAction (like get_content) — the actual capture
    // happens once, from the final page state, in the shared block below. Honor the advertised
    // batch action by flagging that a screenshot was requested when we reach that step, so the
    // final-state capture runs (and passes through the same #973 suppression + failure handling).
    let screenshotStepReached = false;
    // The failure kind drives single-action back-compat: the original switch returned a
    // validation error and the breaker message RAW (no prefix), and only a thrown execution
    // error was wrapped as "Browser action \"X\" failed: …". Track which so we reproduce that
    // exactly for single-action mode.
    let failure: { index: number; error: string; kind: 'validation' | 'breaker' | 'execution' } | null = null;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const stepAction = step.action!;

      // Circuit-breaker: if this session has already failed BREAKER_THRESHOLD interaction
      // actions in a row, stop before attempting another. Each stale-ref/occluded click still
      // costs seconds, and a stuck agent would otherwise loop until its whole budget is gone
      // (the 16P survey drained a run this way). Recovery actions (get_content/navigate/…) are
      // still allowed, and any success resets the streak — so re-reading re-enables clicking.
      if (INTERACTION_ACTIONS.has(stepAction) && session.isTripped(BREAKER_THRESHOLD)) {
        ctx.log.warn(
          { action: stepAction, sessionId, consecutiveFailures: session.consecutiveFailures, batchIndex: isBatch ? i : undefined },
          'Browser circuit-breaker tripped — refusing further interaction on this session',
        );
        failure = {
          index: i,
          error:
            `Stopping browser interaction: ${session.consecutiveFailures} actions failed in a row on this ` +
            `session. Re-read the page with get_content to get fresh refs, or hand off to the principal.`,
          kind: 'breaker',
        };
        break;
      }

      // A navigate URL can carry a tracked sign-in code (#2017): never log one.
      const logUrl = typeof step.url === 'string' ? logSafeText(ctx,step.url) : step.url;
      ctx.log.info({ action: stepAction, sessionId, url: logUrl, selector: step.selector, batchIndex: isBatch ? i : undefined }, 'Executing browser action');

      const stepChainStart = activity.chainStart(stepAction !== 'navigate');
      try {
        const outcome = await performAction(step, { page, session, ctx, sessionId, activity, timing, settleDeadline, markSecretInjected });
        if (!outcome.ok) {
          // Validation error (bad/missing params) — does NOT count toward the breaker.
          failure = { index: i, error: outcome.error, kind: 'validation' };
          break;
        }
        // Action completed — clear the circuit-breaker streak (a successful get_content here
        // is exactly how the agent recovers a tripped session).
        session.recordSuccess();
        completed++;
        // Typing the principal's or Curia's own email or phone into a form on a task means the
        // organization may answer there: record it, in case the model does not (#2312).
        if (stepAction === 'type') await recordFormOutreach(ctx, step, page.url());
        // A screenshot step within a batch requests a capture of the final page state (a batch
        // returns one result, so there is one image — the end state, same as call-level
        // `screenshot: true`). Only honor it if we actually reached the step, not on a batch that
        // stopped earlier.
        if (stepAction === 'screenshot') screenshotStepReached = true;
        // A redirect or a click that reached a Google file (or its sign-in page) stops the
        // batch here: later steps would act on a page this tool refuses.
        if (isGoogleWorkspaceLanding(page.url())) break;
        // A step that started a navigation: let the page settle before the next step acts
        // on it (#2244 point 4). The last step's settle is the final one below.
        if (outcome.navigated) {
          chainStart = stepChainStart;
          if (i < steps.length - 1) {
            await settlePage(page, activity, { timing, chainStart, deadline: settleDeadline, log: ctx.log, sessionId });
            if (isGoogleWorkspaceLanding(page.url())) break;
          }
        }
      } catch (err) {
        // Count this failure toward the circuit-breaker — but ONLY for the interaction actions
        // the breaker actually gates. A failed navigate/get_content, or a secret_ref config
        // error, is not an occluded/stale-element problem and shouldn't trip the click breaker.
        if (INTERACTION_ACTIONS.has(stepAction)) session.recordFailure();
        const message = err instanceof Error ? err.message : String(err);
        // Scrub any injected secret value from the error before it reaches the agent AND the
        // logs (#973). A Playwright failure references the selector, not the typed value, but
        // the backstop must cover error paths too — so we log the redacted message and a
        // redacted stack rather than the raw err object (whose .message/.stack are the
        // unredacted source). No `{ err }` here: pino would serialize the unscrubbed original.
        // Tracked sign-in codes (#2017) are scrubbed too: one may be tracked before this session
        // typed it. Same treatment as a logged URL, decoded forms included: Playwright errors
        // quote the (possibly percent-encoded) URL they failed on.
        const safeMessage = logSafeText(ctx, session.redactInjectedSecrets(message));
        const safeStack = err instanceof Error && err.stack ? logSafeText(ctx, session.redactInjectedSecrets(err.stack)) : undefined;
        ctx.log.error({ action: stepAction, sessionId, errMessage: safeMessage, stack: safeStack, batchIndex: isBatch ? i : undefined }, 'Browser action failed');
        failure = { index: i, error: safeMessage, kind: 'execution' };
        break;
      }
    }

    // A redirect or a click can reach a Google file the navigate guard never saw, or its
    // sign-in page: same refusal, before the page is read. Checked ahead of the failure
    // returns too, since an action can fail after it navigated there, and again after each
    // settle below, since the page can redirect there while settling. Batch progress says
    // what already ran.
    const googleLanding = (): ToolResult | null => {
      if (!isGoogleWorkspaceLanding(page.url())) return null;
      const progress = isBatch ? ` The batch completed ${completed}/${steps.length} action(s) first.` : '';
      return { success: false, error: `${googleWorkspaceUrlError('web-browser')}${progress}` };
    };
    const landedEarly = googleLanding();
    if (landedEarly) return landedEarly;

    // Single-action back-compat: one action, one failure → { success:false, error } exactly as
    // before. A validation error and the breaker message are returned RAW (the original switch
    // returned them directly); only a thrown execution error keeps the "Browser action \"X\"
    // failed:" prefix the original catch added.
    if (!isBatch && failure) {
      return {
        success: false,
        error: failure.kind === 'execution' ? `Browser action "${steps[0]!.action}" failed: ${failure.error}` : failure.error,
      };
    }

    // --- Gather result (once, from the final page state) ---
    // Only skip the DOM read for a standalone screenshot action; a batch always reads back so
    // the agent sees where it landed (and can recover from a mid-batch failure).
    const screenshotOnly = !isBatch && steps[0]!.action === 'screenshot';
    // Let the page settle before reading it (#2244): an ordinary page returns at once; one
    // that is blank, still changing URL, or on a sign-in handoff is waited on, up to the cap.
    let settle: SettleResult = await settlePage(page, activity, { timing, chainStart, deadline: settleDeadline, log: ctx.log, sessionId });
    const landedWhileSettling = googleLanding();
    if (landedWhileSettling) return landedWhileSettling;
    let content: string;
    let currentUrl: string;
    const redact = (text: string): string => logSafeText(ctx, session.redactInjectedSecrets(text));
    try {
      let rawContent: string;
      try {
        rawContent = screenshotOnly ? '' : await getCleanedContent(page, ctx.log, redact);
      } catch (firstErr) {
        // A read that fails while the page navigates is "not settled yet", not an error
        // (#2244 point 5): wait for it and read once more. Only a second failure is returned.
        ctx.log.debug(
          { sessionId, errMessage: logSafeText(ctx, session.redactInjectedSecrets(firstErr instanceof Error ? firstErr.message : String(firstErr))) },
          'Page read failed — waiting for the page to settle, then reading again',
        );
        settle = await settlePage(page, activity, { timing, chainStart, deadline: settleDeadline, log: ctx.log, sessionId });
        const landedOnRetry = googleLanding();
        if (landedOnRetry) return landedOnRetry;
        rawContent = await getCleanedContent(page, ctx.log, redact);
      }
      // Value-aware redaction backstop (#973): scrub any secret value injected into this
      // session from BOTH the content and the URL before they reach the LLM. A hostile page
      // could reflect a typed password back through the DOM, or a GET-form submit could echo
      // it into the query string (page.url()); this prevents both round-trip exfiltration
      // paths. redactInjectedSecrets covers the raw value plus its URL- and HTML-encoded
      // variants (see BrowserSession). No-op when nothing has been injected.
      content = session.redactInjectedSecrets(rawContent);
      currentUrl = session.redactInjectedSecrets(page.url());
    } catch (err) {
      // getCleanedContent throws only when every frame errored during extraction (a genuine
      // read failure, not an empty page). Mirror the single-action contract: surface it as a
      // failed result rather than reporting success with empty content.
      const message = err instanceof Error ? err.message : String(err);
      const safeMessage = session.redactInjectedSecrets(message);
      ctx.log.error({ sessionId, errMessage: safeMessage }, 'Failed to read page content after action(s)');
      // Include how far a batch got so the agent knows side effects already ran (e.g. a form was
      // submitted) and shouldn't blindly re-run the whole batch, even though we couldn't read the
      // resulting page. Rare: requires the read to fail after the actions already executed.
      const progress = isBatch ? ` (after ${completed}/${steps.length} action(s) completed)` : '';
      return { success: false, error: `Failed to read page content${progress}: ${safeMessage}` };
    }

    const note = settleNote(settle);
    if (note) content = content ? `${content}\n${note}` : note;
    // A fresh session sits on about:blank. Empty content there means nothing was loaded, not
    // that a site came back empty or blocked the read (#2546).
    if (currentUrl === 'about:blank') content = content ? `${content}\n${NO_PAGE_OPEN_NOTE}` : NO_PAGE_OPEN_NOTE;

    const result: Record<string, unknown> = { content, session_id: sessionId, url: currentUrl, settled: settle.settled };
    // The main-frame URLs the page passed through, when it moved (#2244). Scrubbed like
    // the url: injected secrets and tracked codes, plus OAuth grant parameters.
    if (settle.redirectChain.length > 1) {
      result.redirect_chain = reportableChain(settle.redirectChain, (u) => logSafeText(ctx, session.redactInjectedSecrets(u)));
    }
    // A page that never paints is diagnosed from its errors, not guessed at (#2244 point 9).
    if (!settle.settled || settle.blank) {
      // Redacted before truncation, so a cut can't split a secret past the redaction.
      const errors = session.recentConsoleErrors(callStartedAt - CONSOLE_ERROR_LOOKBACK_MS)
        .map((e) => logSafeText(ctx, session.redactInjectedSecrets(e)))
        .map((e) => (e.length > MAX_CONSOLE_ERROR_CHARS ? `${e.slice(0, MAX_CONSOLE_ERROR_CHARS)}…` : e));
      if (errors.length > 0) result.console_errors = errors;
    }
    // Only include session_reused when a session_id was passed (see above) — absent = "not
    // applicable, this is a fresh session you didn't ask to reuse".
    if (sessionReused !== undefined) result.session_reused = sessionReused;

    // Batch diagnostics: tell the agent how far the sequence got and, on a stop, which step
    // failed and why — reported IN-BAND (success:true) alongside fresh content so the agent
    // can recover mid-form instead of losing the page state to an error string.
    if (isBatch) {
      result.actions_total = steps.length;
      result.actions_completed = completed;
      if (failure) {
        result.failed_action = failure.index;
        result.action_error = failure.error;
      }
    }

    // Verification hint (#2017, design §2): the page looks like a sign-in code screen. Only
    // with the verification runtime wired; otherwise the result is exactly as before.
    if (ctx.verification) {
      const signals = await detectVerificationScreen(page, ctx.log);
      const pageDomain = signals.length > 0 ? registrableDomain(page.url()) : null;
      if (pageDomain) result.verification_suspected = { page_domain: pageDomain, signals };
    }

    // Capture screenshot if explicitly requested (call-level flag or standalone/batch screenshot
    // action). HARD GUARD (#973): refuse to capture on a call that injected a secret by reference. The
    // value-aware backstop scrubs TEXT only — it cannot touch a PNG, and a secret filled into a
    // non-masked field would be visible in the image and round-trip into LLM context. (A
    // `type=password` field renders masked, but we can't assume the field type, so we fail
    // closed.) A standalone screenshot on a later call is still allowed — by then the
    // secret-bearing input is typically gone or masked.
    const wantScreenshot = screenshot === true || screenshotOnly || screenshotStepReached;
    // A card number or CVV stays in the form across calls, so its latch lasts the whole session.
    if ((injectedSecretThisCall || session.cardSecretInjected) && wantScreenshot) {
      ctx.log.debug({ sessionId }, 'Screenshot suppressed: a secret was injected this call (#973)');
      result.screenshot_skipped = 'A secret was filled in this call; screenshot suppressed to avoid capturing the value (#973).';
    } else if (wantScreenshot) {
      // A screenshot failure (page crashed or navigated after the last action) must NOT discard
      // an otherwise-successful call — the content and batch progress are the load-bearing result,
      // and nuking them would leave the agent unable to tell a submitted form apart from an
      // unstarted one (double-submit hazard). Degrade to a note instead of failing the whole call.
      try {
        const buf = await page.screenshot({ type: 'png', fullPage: false });
        result.screenshot_base64 = buf.toString('base64');
      } catch (err) {
        const safeMessage = session.redactInjectedSecrets(err instanceof Error ? err.message : String(err));
        ctx.log.debug({ sessionId, errMessage: safeMessage }, 'Screenshot capture failed — returning result without image');
        result.screenshot_error = `Screenshot could not be captured (the action(s) still ran): ${safeMessage}`;
      }
    }

    return { success: true, data: result };
  }
}

/**
 * Browser backstop for task outreach (#2312). When a `type` step's text is one of the
 * principal's or Curia's own email addresses or phone numbers, record a web-form outreach
 * for the page's domain; the capability writes only on a task-bound turn. A secret_ref fill
 * never counts: its value is never seen here. Best-effort: never fails the browser action.
 */
async function recordFormOutreach(ctx: ToolContext, step: BrowserActionStep, pageUrl: string): Promise<void> {
  const outreach = ctx.taskOutreach;
  if (!outreach || typeof step.text !== 'string' || step.secret_ref) return;
  const given = outreach.ownIdentity(step.text);
  if (!given) return;
  // No registrable domain (an IP, about:blank): nothing a reply could be matched on.
  const domain = registrableDomain(pageUrl);
  if (!domain) return;
  try {
    // A second matching field on the same page merges into this row (same task, via, domain).
    const row = await outreach.recordForTurn(ctx, {
      via: 'web_form',
      domains: [domain],
      givenContact: given,
      orgName: null,
      summary: 'Web form submitted',
      useTaskTitle: true,
      backstop: true,
    });
    // Labels only: neither the identity nor the page is logged.
    if (row) ctx.log.info({ outreachId: row.id, taskId: row.taskId }, 'web-browser: recorded web form outreach');
  } catch (err) {
    ctx.log.warn({ err }, 'web-browser: failed to record web form outreach — a reply may not find its task');
  }
}

/**
 * Perform ONE browser action against the current page, mutating page state. Returns
 * { ok:false } for a VALIDATION error (bad/missing params) — the caller decides whether to
 * stop a batch or return success:false for a single action, and these do NOT count toward the
 * circuit breaker. THROWS on an execution error (stale ref, Playwright failure); the caller
 * catches it, counts it toward the breaker for interaction actions, and redacts it. Content
 * gathering and screenshot capture happen once in the caller AFTER the (last) action, so
 * get_content/screenshot are no-ops here. close_session is terminal and handled by the caller.
 */
async function performAction(step: BrowserActionStep, deps: ActionDeps): Promise<PerformResult> {
  const { page, session, ctx, sessionId, activity, timing } = deps;
  const { action, url, selector, text, value, key, secret_ref } = step;

  // GUIDANCE (#1053): on bot-protected sites, prefer real UI interaction (click/type/
  // select via these actions) over issuing fetch() inside page.evaluate(). A fetch() from
  // page context is blocked at the TLS/fingerprint layer even with valid cookies, because
  // it doesn't carry the browser's network fingerprint — whereas driving the real UI lets
  // the site's own JS make requests through Chromium's genuine network stack.
  switch (action as BrowserAction) {
    case 'navigate': {
      if (!url || typeof url !== 'string') {
        return { ok: false, error: 'navigate requires url (string)' };
      }
      // Validate URL before navigation to prevent SSRF.
      // sensitivity: "elevated" gates who can invoke this skill, but once invoked
      // the LLM controls the url parameter — we must block internal/private destinations
      // here regardless of caller trust level.
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return { ok: false, error: `Invalid URL: "${logSafeText(ctx,url)}"` };
      }
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return { ok: false, error: `Only http: and https: are allowed, got: ${parsedUrl.protocol}` };
      }
      // By name and by resolved address (#2521): a public name can point at an internal one.
      const hostname = parsedUrl.hostname.toLowerCase();
      if (await resolvesPrivate(hostname)) {
        return { ok: false, error: `Blocked: navigation to private/internal addresses is not allowed, or the host did not resolve (${hostname})` };
      }
      // The browser has no Google credentials either: a Google file gets a sign-in page.
      if (isGoogleWorkspaceFileUrl(parsedUrl)) {
        return { ok: false, error: googleWorkspaceUrlError('web-browser') };
      }
      // A tracked sign-in code in the URL may only travel to its own page domain (#2017).
      // Check the decoded forms too, so percent-encoding can't smuggle one past the matcher.
      if (textVariants(url).some((variant) => !trackedCodeAllowedOn(ctx, variant, parsedUrl.toString(), sessionId))) {
        return { ok: false, error: TRACKED_CODE_REFUSAL };
      }
      const response = await page.goto(parsedUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 20_000 });
      // A page that has moved on from where goto landed, or sits on a sign-in handoff, is
      // mid-redirect: its blank hop is not a soft block, and reloading it would restart or
      // break the chain (#2244). Only the challenge-title check applies to it.
      const landedUrl = page.url();
      // goto committed a main-frame navigation; record it even when no event reported it.
      activity.recordUrl(landedUrl, true);
      const redirecting = (): boolean => page.url() !== landedUrl || isHandoffUrl(page.url());

      // Cloudflare / Akamai often serve a short-lived challenge page that clears once
      // behavioral JS runs. Poll until the challenge title/body disappears — otherwise
      // isLikelyEmpty fires on the stub and we false-positive "blocked". (#1053+)
      await waitForChallengeClear(page, ctx.log, sessionId);

      await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch((err) => {
        ctx.log.debug({ err, sessionId }, 'networkidle not reached after navigate — proceeding with current DOM');
      });

      // The guard above checks only the URL asked for. A site can redirect to an internal
      // address, e.g. the browser container's own DevTools endpoint (#2541); leave it
      // before anything (a screenshot, the title) is read from it.
      if (await isBlockedFrameUrlResolved(page.url())) {
        const blockedHost = new URL(page.url()).hostname;
        await page.goto('about:blank').catch((err) => ctx.log.warn({ err, sessionId }, 'Could not leave a page that redirected to an internal address'));
        return { ok: false, error: `Blocked: the page redirected to a private/internal address (${blockedHost})` };
      }

      const readTitle = async (): Promise<string> => {
        try {
          return await page.title();
        } catch (err) {
          ctx.log.debug({ err, sessionId }, 'Could not read page title for block check');
          return '';
        }
      };

      // Soft-block recovery: a CF/DataDome soft block often clears on a second,
      // human-paced load. Before declaring the site undrivable, dwell like a human and
      // reload ONCE if the page looks blocked or served a near-empty stub. One retry,
      // not a loop. (#1053)
      let pageTitle = await readTitle();
      // Capture the reload response separately so any subsequent hard-block error can
      // report the post-reload HTTP status (the status from the initial `goto` may no
      // longer be representative after the recovery attempt). (#1053)
      let reloadResponse: Awaited<ReturnType<typeof page.reload>> | undefined;
      if (isHardBlock(pageTitle) || (!redirecting() && (await isLikelyEmpty(page, ctx.log)))) {
        ctx.log.info({ sessionId, url: logSafeText(ctx,parsedUrl.toString()), pageTitle }, 'Soft block suspected — dwelling and reloading once');
        await jitteredDelay(1500, 3000);
        reloadResponse = await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch((err) => {
          ctx.log.debug({ err, sessionId }, 'Reload during soft-block recovery failed — proceeding with current DOM');
          return undefined;
        });
        await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch((err) => {
          ctx.log.debug({ err, sessionId }, 'networkidle not reached after soft-block reload — proceeding with current DOM');
        });
        pageTitle = await readTitle();
      }

      // Fail fast on a hard edge block that survived the reload (IP/edge-level — retrying
      // won't help). Surface a distinct, actionable error rather than an empty page.
      // Re-check isLikelyEmpty here too: if the page was near-empty before the reload
      // AND still near-empty after, it's a persistent soft block — not a transient stub.
      // Use the reload response status when available — it reflects the post-recovery state.
      const status = reloadResponse?.status() ?? response?.status();
      if (isHardBlock(pageTitle) || (!redirecting() && (await isLikelyEmpty(page, ctx.log)))) {
        ctx.log.warn({ sessionId, url: logSafeText(ctx,parsedUrl.toString()), status, pageTitle }, 'Navigation hit a hard edge block');
        return {
          ok: false,
          error: `Site blocked automated access (HTTP ${status ?? '?'}${pageTitle ? `, "${pageTitle}"` : ''}). This site can't be driven from the server — hand off to the principal or draft the request instead.`,
        };
      }

      // Clean (or recovered) navigation: dwell + simulate human presence so behavioral
      // challenge JS can score human-like telemetry before the first interaction. (#1053)
      await jitteredDelay(2000, 4000);
      await simulateHumanPresence(page, { log: ctx.log });
      return { ok: true, navigated: true };
    }

    case 'click': {
      if (!selector || typeof selector !== 'string') {
        return { ok: false, error: 'click requires selector (string — describe the element in natural language)' };
      }
      const scopedClick = await resolveLocatorWithScope(page, selector, ctx.log);
      const clickTarget = scopedClick.locator;
      if (!(await scopeStillSafe(scopedClick.scope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      const clickMark = activity.mark();
      // A label click lands at the label's centre, which can be a link inside it
      // ("I agree to the <a>Terms</a>"): the link would be followed and the box stay as it was.
      // So a label holding a link is never clicked; the input is clicked instead (same events,
      // nothing to follow). The short timeouts keep a vanished element from costing 30s.
      const input = scopedClick.retargetedFrom;
      const quick = { timeout: 1500 };
      const labelHasLink = input
        ? await clickTarget.evaluate((el) => el.querySelector('a[href]') !== null, undefined, quick).catch(() => false)
        : false;
      if (!(await scopeStillSafe(scopedClick.scope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      if (input && labelHasLink) {
        await input.evaluate((el) => { (el as HTMLInputElement).click(); }, undefined, quick);
      } else {
        const checkedBefore = input
          ? await input.evaluate((el) => (el as HTMLInputElement).checked, undefined, quick).catch(() => null)
          : null;
        // Use humanClick for realistic mouse-movement telemetry; behavioral challenge JS
        // scores natural pointer paths as more human-like than direct .click(). (#1053)
        await humanClick(page, clickTarget, { log: ctx.log });
        if (input && checkedBefore !== null) {
          // Anything else under the label's centre (a button, a script) can also swallow the click.
          const state = await input.evaluate((el) => ({ checked: (el as HTMLInputElement).checked, radio: (el as HTMLInputElement).type === 'radio' }), undefined, quick).catch(() => null);
          if (!state) {
            return { ok: false, error: 'The page changed after clicking the label, so the checkbox/radio could not be checked. Call get_content and check the page.' };
          }
          // A checked radio stays checked when clicked, so only the other cases signal a miss.
          if (state.checked === checkedBefore && !(state.radio && checkedBefore)) {
            await input.evaluate((el) => { (el as HTMLInputElement).click(); }, undefined, quick);
          }
        }
      }
      // Adaptive settle: a click may trigger navigation or an in-page update. Wait
      // briefly for the DOM to settle, but don't fail the action if nothing navigates.
      await settleAfterInteraction(page, ctx, sessionId);
      return { ok: true, navigated: await actionStartedNavigation(activity, clickMark, timing, deps.settleDeadline) };
    }

    case 'scroll': {
      // With a selector, scroll that element into view (reveals lazy-loaded widgets);
      // without one, scroll the viewport down a screen (infinite-scroll / "load more").
      if (selector && typeof selector === 'string') {
        const { locator: scrollTarget, scope: scrollScope } = await resolveLocatorWithScope(page, selector, ctx.log);
        if (!(await scopeStillSafe(scrollScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
        await scrollTarget.scrollIntoViewIfNeeded();
      } else {
        await page.mouse.wheel(0, 800);
      }
      await settleAfterInteraction(page, ctx, sessionId);
      return { ok: true };
    }

    case 'hover': {
      if (!selector || typeof selector !== 'string') {
        return { ok: false, error: 'hover requires selector (string — describe the element in natural language)' };
      }
      // Many widgets (date-picker cells, menus) only reveal options on hover.
      const { locator: hoverTarget, scope: hoverScope } = await resolveLocatorWithScope(page, selector, ctx.log);
      if (!(await scopeStillSafe(hoverScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      await hoverTarget.hover();
      await settleAfterInteraction(page, ctx, sessionId);
      return { ok: true };
    }

    case 'press_key': {
      if (!key || typeof key !== 'string') {
        return { ok: false, error: 'press_key requires key (string — e.g. "Enter", "Tab", "ArrowRight", "Escape")' };
      }
      // Destination guard for keys (#2017): while a sign-in code is tracked, a key that types
      // a character goes only into a field on a verification's own page in this session.
      // Listed non-printing keys (Enter, Tab, Backspace, arrows, …) and Control/Meta
      // shortcuts always pass; every other key name counts as typing (typesCharacter).
      // A paste chord is held to the same rule: the clipboard may hold a code.
      if ((typesCharacter(key) || isPasteChord(key)) && !(await characterKeyAllowed(page, ctx, sessionId))) {
        return { ok: false, error: TRACKED_CODE_KEY_REFUSAL };
      }
      // Keyboard nav is often the only reliable way through calendar grids and
      // custom comboboxes. Presses against the currently focused element. Enter often
      // submits a form, so a key press is watched for a navigation like a click (#2244).
      const keyMark = activity.mark();
      await page.keyboard.press(key);
      await settleAfterInteraction(page, ctx, sessionId);
      return { ok: true, navigated: await actionStartedNavigation(activity, keyMark, timing, deps.settleDeadline) };
    }

    case 'wait_for': {
      if (!selector || typeof selector !== 'string') {
        return { ok: false, error: 'wait_for requires selector (string — the element to wait for)' };
      }
      // The LLM's explicit lever for "wait until the widget renders" — for SPAs where
      // even networkidle isn't enough. Throws on timeout, caught by the caller as a clear error.
      const { locator: waitTarget, scope: waitScope } = await resolveLocatorWithScope(page, selector, ctx.log);
      if (!(await scopeStillSafe(waitScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      await waitTarget.waitFor({ state: 'visible', timeout: WAIT_FOR_TIMEOUT_MS });
      return { ok: true };
    }

    case 'type': {
      if (!selector || typeof selector !== 'string') {
        return { ok: false, error: 'type requires selector (string)' };
      }

      // secret_ref (#973): fill a user.* vault secret by reference. Mutually exclusive
      // with `text` — supplying both is ambiguous and rejected. The resolved value is
      // registered with the session so it is scrubbed from any content read back, then
      // typed via fill(). It is never logged and never returned to the agent.
      const hasSecretRef = typeof secret_ref === 'string' && secret_ref.length > 0;
      const hasText = text !== undefined && text !== null;

      if (hasSecretRef && hasText) {
        return { ok: false, error: 'type accepts either text or secret_ref, not both' };
      }
      if (!hasSecretRef && typeof text !== 'string') {
        return { ok: false, error: 'type requires text (string) or secret_ref (string)' };
      }

      // Resolve the field first: the domain a value is typed on is the domain of the
      // document holding the field, which may be a child frame (an identity provider, or a
      // chat or ad widget) rather than the top page (#2017). Read before typing, so the
      // tracking below keys on where the code went even if Enter navigates.
      const { locator: typeTarget, scope: typeScope } = await resolveLocatorWithScope(page, selector, ctx.log);
      const typedOnUrl = documentSiteUrl(page, typeScope);

      let fillValue: string;
      let secretBoundTo: SecretFillTarget | null = null;
      if (hasSecretRef) {
        const fieldDocUrl = typeScope.url();
        const resolved = await resolveSecretForFill(ctx, secret_ref!, page);
        if (!resolved.ok) return resolved;
        fillValue = resolved.value;
        secretBoundTo = { top: resolved.siteUrl, doc: fieldDocUrl };
        if (resolved.sensitive) {
          session.registerInjectedSecret(fillValue);
          // Latch screenshot suppression NOW — before the fill below, which can throw mid-typing
          // after a char has landed. Deferring this to the return would leave the guard fail-open
          // in that window (a batch call falls through to the screenshot block on a step throw).
          deps.markSecretInjected();
          if (resolved.card) session.cardSecretInjected = true;
        }
      } else {
        // Checked before resolving; repeated so TypeScript narrows `text`.
        if (typeof text !== 'string') {
          return { ok: false, error: 'type requires text (string) or secret_ref (string)' };
        }
        // Destination guard (#2017): a tracked sign-in code types only on its own page
        // domain, judged by the field's own document, and only in its verification's session.
        if (!trackedCodeAllowedOn(ctx, text, typedOnUrl, sessionId)) {
          return { ok: false, error: TRACKED_CODE_REFUSAL };
        }
        fillValue = text;
      }

      // Focus the field with a human cursor approach, clear any existing content
      // (humanType appends; we want replace semantics), then type with human cadence.
      // The same for both the visible-text and secret_ref paths — registering the secret
      // above already gates the #973 redaction; scrubbing covers reflected content/URL,
      // not keystrokes. ControlOrMeta = Cmd on macOS (dev), Ctrl on Linux (prod). (#1053)
      // humanFocusField focuses the field directly when an overlay such as a floating label
      // takes the click (#2201).
      // The field's document may have moved to a private address while the secret resolved
      // (#2521). And a secret goes only into the documents it was resolved for: refuse if the top
      // page or the field's frame moved since, so it is never typed into a replacement document.
      // Both again after focusing, which can itself navigate. A tracked sign-in code is held to
      // its verification's domain the same way: judged again on the document as it is now.
      if (!(await scopeStillSafe(typeScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      if (secretTargetMoved(page, typeScope, secretBoundTo)) return { ok: false, error: SECRET_TARGET_MOVED_REFUSAL };
      await humanFocusField(page, typeTarget, { log: ctx.log });
      if (!(await scopeStillSafe(typeScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      if (secretTargetMoved(page, typeScope, secretBoundTo)) return { ok: false, error: SECRET_TARGET_MOVED_REFUSAL };
      if (!hasSecretRef && !trackedCodeAllowedOn(ctx, fillValue, documentSiteUrl(page, typeScope), sessionId)) {
        return { ok: false, error: TRACKED_CODE_REFUSAL };
      }
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Delete');
      await humanType(page, fillValue, { log: ctx.log });
      // Tracked values, source 1 (#2017, design §5): a code-shaped literal typed on a pending
      // or recent verification's page domain is the code actually used — track it so every
      // later write path scrubs it. Only after the type succeeded; never for secret_ref.
      if (!hasSecretRef && ctx.verification && isCodeShaped(fillValue, { allowShort: true })) {
        await trackTypedCode(ctx.verification, session, typedOnUrl, fillValue, ctx, sessionId);
      }
      return { ok: true };
    }

    case 'select': {
      if (!selector || typeof selector !== 'string') {
        return { ok: false, error: 'select requires selector (string)' };
      }
      // secret_ref (#1358): fill a saved-card field (an expiry month or year dropdown) by
      // reference. Mutually exclusive with `value`, as for `type` with `text`.
      const selectHasRef = typeof secret_ref === 'string' && secret_ref.length > 0;
      const selectHasValue = value !== undefined && value !== null;
      if (selectHasRef && selectHasValue) {
        return { ok: false, error: 'select accepts either value or secret_ref, not both' };
      }
      if (!selectHasRef && (!value || typeof value !== 'string')) {
        return { ok: false, error: 'select requires value (string) or secret_ref (string)' };
      }
      // Use resolveLocator for consistency with click/type — the LLM can use
      // natural language ("Country dropdown") and it will resolve via role/label/text.
      const { locator: selectTarget, scope: selectScope } = await resolveLocatorWithScope(page, selector, ctx.log);
      let selectValue: string;
      let selectBoundTo: SecretFillTarget | null = null;
      if (selectHasRef) {
        const fieldDocUrl = selectScope.url();
        const resolved = await resolveSecretForFill(ctx, secret_ref!, page);
        if (!resolved.ok) return resolved;
        selectValue = resolved.value;
        selectBoundTo = { top: resolved.siteUrl, doc: fieldDocUrl };
        // Same order and rule as `type`: only a sensitive value is registered for redaction
        // and latches screenshot suppression, before anything below can throw.
        if (resolved.sensitive) {
          session.registerInjectedSecret(selectValue);
          deps.markSecretInjected();
          if (resolved.card) session.cardSecretInjected = true;
        }
      } else {
        selectValue = value as string; // validated above
      }
      // Destination guard (#2017), as for type: a tracked code is a select value only on
      // its verification's page domain, judged by the field's own document, in its session.
      // A resolved reference is a vault value, not a typed code, so the guard covers a literal value only.
      if (!selectHasRef && !trackedCodeAllowedOn(ctx, selectValue,documentSiteUrl(page, selectScope), sessionId)) {
        return { ok: false, error: TRACKED_CODE_REFUSAL };
      }
      // A select can navigate too (a country or language picker that reloads on change).
      const selectMark = activity.mark();
      // Playwright matches the string against option value or label.
      if (!(await scopeStillSafe(selectScope))) return { ok: false, error: FRAME_MOVED_REFUSAL };
      if (secretTargetMoved(page, selectScope, selectBoundTo)) return { ok: false, error: SECRET_TARGET_MOVED_REFUSAL };
      // The address check above awaits, and the frame can move meanwhile: judge a tracked code again.
      if (!selectHasRef && !trackedCodeAllowedOn(ctx, selectValue, documentSiteUrl(page, selectScope), sessionId)) {
        return { ok: false, error: TRACKED_CODE_REFUSAL };
      }
      await selectTarget.selectOption(selectValue);
      return { ok: true, navigated: await actionStartedNavigation(activity, selectMark, timing, deps.settleDeadline) };
    }

    case 'get_content':
      // No navigation — the caller reads current state after this returns.
      return { ok: true };

    case 'screenshot':
      // Screenshot-only step — the caller captures after this returns.
      return { ok: true };

    default:
      // Unreachable: execute() validated the verb against VALID_ACTIONS before dispatching,
      // and handles close_session and clear_site_data itself.
      return { ok: false, error: `Unknown action: "${String(action)}"` };
  }
}

const FRAME_MOVED_REFUSAL = 'The page or frame holding that element moved to a blocked address after it was found; nothing was done. Read the page again and retry.';

/**
 * True while the element's document is not on a private/internal address (#2521): the top page
 * by its current URL, a child frame at its vetted URL or a public one. The top page is checked
 * too: it can navigate between the locator resolving and the action.
 */
async function scopeStillSafe(scope: Page | Frame): Promise<boolean> {
  if ('parentFrame' in scope) return frameStillSafe(scope);
  return !(await isBlockedFrameUrlResolved(scope.url()));
}

/** The documents a secret_ref was resolved for: the top page (what a card grant judged) and the field's own. */
interface SecretFillTarget {
  top: string;
  doc: string;
}

/** True when a secret fill's top page or field document is no longer the one it was resolved for. */
function secretTargetMoved(page: Page, scope: Page | Frame, bound: SecretFillTarget | null): boolean {
  return bound !== null && (page.url() !== bound.top || scope.url() !== bound.doc);
}

const SECRET_TARGET_MOVED_REFUSAL = 'The page changed while the secret was being resolved; nothing was typed. Read the page again and retry.';

/**
 * Dereference a secret_ref for a fill. resolveSecretRef enforces the user.* namespace, the
 * card rules and the audit; it throws on a bad ref or a missing secret, and a thrown message
 * names the ref, never the value. A SecretRefRefusal (card-use, unknown field, not a card, ...)
 * comes back as the action error, unchanged. `siteUrl` is the top-level page's URL, not the frame's: a card may be filled
 * into any frame of the approved page (a payment iframe from another origin).
 */
async function resolveSecretForFill(
  ctx: ToolContext,
  ref: string,
  page: Page,
): Promise<{ ok: true; value: string; sensitive: boolean; card: boolean; siteUrl: string } | { ok: false; error: string }> {
  if (!ctx.resolveSecretRef) {
    // Capability not granted to this invocation — fail loud rather than
    // silently falling back to using the reference name as a literal.
    return { ok: false, error: 'secret_ref requires the secretResolver capability, which is not available to this skill' };
  }
  try {
    const { field } = parseSecretRef(ref);
    const siteUrl = page.url();
    // A grant matches the registrable domain, not the scheme, so card data would go over plain HTTP.
    if (field !== null && !siteUrl.startsWith('https://')) {
      return { ok: false, error: 'Card fields require an HTTPS page' };
    }
    const value = await ctx.resolveSecretRef(ref, { siteUrl });
    // A saved card's public fields (expiry, name, ZIP, brand) are already shown to the agent, and
    // redacting short values like "12" corrupts page text for the rest of the session. Only the
    // card number, cvv and plain (non-card) secrets are sensitive.
    const card = field !== null && isCardSecretField(field);
    return { ok: true, value, sensitive: field === null || card, card, siteUrl };
  } catch (err) {
    if (err instanceof SecretRefRefusal) return { ok: false, error: err.message };
    throw err;
  }
}

/**
 * Destination guard (#2017): false when `value` contains a tracked sign-in code and no
 * verification that tracked it has both its page domain on `destinationUrl`'s registrable
 * domain and its browser session as this call's. The session matters when two
 * verifications' challenges sit on one identity provider (both on b2clogin.com): only it
 * keeps one's code out of the other's challenge. True when there is no runtime or the value
 * holds no tracked code. A destination with no registrable domain (about:blank, an IP)
 * never matches, so it fails closed.
 */
function trackedCodeAllowedOn(ctx: ToolContext, value: string, destinationUrl: string, sessionId: string): boolean {
  const allowed = ctx.verification?.tracker.allowedTargetsFor(value);
  if (!allowed) return true;
  return allowed.some(
    (target) => target.browserSessionId === sessionId && sameRegistrableDomain(destinationUrl, target.pageDomain),
  );
}

/** Modifiers that make a chord a shortcut (select all, paste, …) rather than typed text. */
const SHORTCUT_MODIFIERS: ReadonlySet<string> = new Set([
  'Control', 'ControlLeft', 'ControlRight', 'Meta', 'MetaLeft', 'MetaRight', 'ControlOrMeta',
]);

/** Named keys that never type a character. Anything not listed is treated as typing one. */
const NON_PRINTING_KEYS: ReadonlySet<string> = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  'CapsLock', 'NumLock', 'ScrollLock', 'PrintScreen', 'Pause', 'ContextMenu',
  'Shift', 'ShiftLeft', 'ShiftRight', 'Alt', 'AltLeft', 'AltRight',
  'Control', 'ControlLeft', 'ControlRight', 'Meta', 'MetaLeft', 'MetaRight',
]);

/**
 * True when a Playwright key or chord may type a character. Fail closed: it counts as
 * non-typing only when a modifier is Control/Meta/ControlOrMeta (Left/Right forms
 * included), or its base key is in NON_PRINTING_KEYS. Every other key name ("4",
 * Digit4, Numpad4, KeyA, Minus, Space, ShiftLeft+4, AltRight+Digit4) goes through the guard.
 */
function typesCharacter(key: string): boolean {
  const { base, modifiers } = parseKey(key);
  if (modifiers.some((m) => SHORTCUT_MODIFIERS.has(m))) return false;
  return !NON_PRINTING_KEYS.has(base);
}

/**
 * True for a paste chord: Control/Meta/ControlOrMeta (any side) with V, or Shift+Insert.
 * It types nothing itself but drops the clipboard, which may hold a code, into the focused
 * field, so it goes through the same guard as a character key.
 */
function isPasteChord(key: string): boolean {
  const { base, modifiers } = parseKey(key);
  if (modifiers.some((m) => SHORTCUT_MODIFIERS.has(m)) && (base === 'v' || base === 'V' || base === 'KeyV')) return true;
  return base === 'Insert' && modifiers.some((m) => m === 'Shift' || m === 'ShiftLeft' || m === 'ShiftRight');
}

/** A Playwright key or chord split into its base key and modifiers: "+" is the key itself, "Shift++" is Shift with "+". */
function parseKey(key: string): { base: string; modifiers: string[] } {
  if (key === '+') return { base: '+', modifiers: [] };
  if (key.endsWith('++')) return { base: '+', modifiers: key.slice(0, -2).split('+') };
  const parts = key.split('+');
  return { base: parts[parts.length - 1]!, modifiers: parts.slice(0, -1) };
}

/**
 * Whether a character key may be pressed (#2017): yes while no code is tracked; otherwise
 * only when the document holding keyboard focus (judged like a typed field: the nearest
 * website frame) is on the registrable domain of a pending or recent verification whose
 * browser session is this call's. Fails closed: focus that cannot be followed, or a
 * verification lookup that fails, refuses the key.
 */
async function characterKeyAllowed(page: Page, ctx: ToolContext, sessionId: string): Promise<boolean> {
  const runtime = ctx.verification;
  if (!runtime || runtime.tracker.size() === 0) return true;
  try {
    const frame = await focusedFrame(page);
    if (!frame) {
      ctx.log.warn({ sessionId }, 'press_key refused: keyboard focus could not be followed while a sign-in code is tracked');
      return false;
    }
    const focusedUrl = documentSiteUrl(page, frame);
    const active = await runtime.listActive();
    return active.some((v) => v.browserSessionId === sessionId && sameRegistrableDomain(focusedUrl, v.pageDomain));
  } catch (err) {
    const errMessage = logSafeText(ctx, err instanceof Error ? err.message : String(err));
    ctx.log.warn({ sessionId, errMessage }, 'press_key refused: could not check the focused field while a sign-in code is tracked');
    return false;
  }
}

/** Stands in for a URL or message whose sign-in code could not be scrubbed out of every form. */
const TEXT_WITHHELD = '[withheld: contains a sign-in code]';

/**
 * A URL, error message or stack safe to log or echo (#2017): unchanged when no form of it
 * (raw, form-decoded, percent-decoded) holds a tracked code; otherwise the first form that
 * scrubs clean in every one of its own forms (in practice the decoded one with the code
 * replaced), or a fixed placeholder. A plain scrub of the raw text is not enough:
 * `482%20913` and `%34%38%32%39%31%33` only match once decoded, URL.toString()
 * percent-encodes, and Playwright errors quote the URL they failed on.
 */
function logSafeText(ctx: ToolContext, text: string): string {
  const tracker = ctx.verification?.tracker;
  if (!tracker) return text;
  const holdsCode = (t: string): boolean => textVariants(t).some((v) => tracker.allowedDomainsFor(v) !== null);
  if (!holdsCode(text)) return text;
  for (const variant of textVariants(text)) {
    const scrubbed = tracker.scrubText(variant);
    if (!holdsCode(scrubbed)) return scrubbed;
  }
  return TEXT_WITHHELD;
}

/** A URL or text plus its form-decoded and percent-decoded forms, for the guard and the log scrub. */
function textVariants(text: string): string[] {
  const variants = new Set([text, text.replace(/\+/g, ' ')]);
  for (const v of [...variants]) variants.add(decodePercentRuns(v));
  return [...variants];
}

/**
 * Decode each run of percent-escapes on its own, so one malformed escape (a stray "100%"
 * in an error message, a bad sequence in a URL) cannot stop the rest of the text from
 * being decoded. A run that is not valid UTF-8 has its ASCII escapes decoded alone (a
 * sign-in code is ASCII) and the rest left as written.
 */
function decodePercentRuns(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch (err) {
      // Anything but a decoding failure is a bug: let it surface.
      if (!(err instanceof URIError)) throw err;
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

/**
 * Register a code-shaped value typed on `typedOnUrl` against every pending or recent
 * verification waiting in this browser session whose page domain it matches, and have the
 * session scrub it from what it
 * reads back. Never logs the value. A failed lookup still scrubs the session's own output
 * (under-capture is the failure to avoid) and does not fail the type, which already ran.
 */
async function trackTypedCode(
  runtime: VerificationRuntime,
  session: BrowserSession,
  typedOnUrl: string,
  value: string,
  ctx: ToolContext,
  sessionId: string,
): Promise<void> {
  let active: Verification[];
  try {
    active = await runtime.listActive();
  } catch (err) {
    session.registerInjectedSecret(value);
    const errMessage = runtime.tracker.scrubText(session.redactInjectedSecrets(err instanceof Error ? err.message : String(err)));
    ctx.log.error({ sessionId, errMessage }, 'Could not list verifications; a typed code-shaped value was not tracked');
    return;
  }
  // Pending, expired and abandoned rows only (a satisfied verification is finished);
  // registerCodes starts the TTL clock for the non-pending ones. Only this session's rows:
  // a code typed for B must not become enterable in A's session because both challenges
  // sit on one identity provider.
  const matching = registerCodes(
    runtime,
    active.filter((v) => v.browserSessionId === sessionId && sameRegistrableDomain(typedOnUrl, v.pageDomain)),
    [value],
  );
  if (matching.length === 0) return;
  session.registerInjectedSecret(value);
  ctx.log.info({ sessionId, verificationIds: matching.map((v) => v.id) }, 'Typed sign-in code tracked for its verification(s)');
}

const NO_PAGE_OPEN_NOTE = '[Note: no page is open in this session, so nothing was read and this says nothing about any site. Call navigate with a url first.]';

/** Models pad optional arguments with an empty string, so that counts as not given. */
function isUrlGiven(url: unknown): boolean {
  return url !== undefined && url !== null && url !== '';
}

/**
 * The one-line note added to the content when a page had not settled by the cap (#2244),
 * or null when it had. On a sign-in handoff the note says what leaving costs: the agent
 * that navigated away from one left the profile half-signed-in.
 */
function settleNote(settle: SettleResult): string | null {
  if (settle.settled) return null;
  const waited = `${Math.round(settle.waitedMs / 1000)}s`;
  if (settle.handoff) {
    return `[Note: this is a sign-in handoff and it was still loading after ${waited}. Navigating away aborts ` +
      'the sign-in and can leave the account half-signed-in. Wait (get_content again), or wait_for the element you need.]';
  }
  const state = settle.reasons.includes('blank') ? 'blank' : 'still redirecting';
  return `[Note: the page was ${state} after waiting ${waited}. It may still finish: get_content again, or ` +
    'wait_for the element you need, before concluding the site is broken.]';
}

/**
 * Best-effort settle after an interaction that may or may not navigate. A timeout is
 * expected (no navigation occurred) and must not fail the action — logged at debug,
 * never propagated. Replaces the old flat 500ms wait with an adaptive one.
 */
async function settleAfterInteraction(page: Page, ctx: ToolContext, sessionId: string): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout: INTERACTION_SETTLE_TIMEOUT_MS }).catch((err) => {
    ctx.log.debug({ err, sessionId }, 'No navigation settled after interaction — proceeding');
  });
}

/**
 * Detect a hard edge block (Akamai/Cloudflare/PerimeterX-style refusal). These are
 * IP/edge-level and won't resolve by re-driving the page, so the handler fails fast.
 *
 * Detection is by challenge-page title only. A bare HTTP 403 is intentionally NOT treated
 * as a hard block: many apps return 403 for ordinary auth/authorization the agent can
 * still resolve (log in, switch URL). Requiring an unambiguous challenge marker avoids
 * false "undrivable" handoffs — and since page content is now readable even on a block,
 * the LLM can still see an unrecognized block page and decide for itself.
 */
function isHardBlock(title: string): boolean {
  return /access denied|attention required|verify you are (?:a )?human|are you a robot|pardon our interruption|unable to access|request blocked|security check/i.test(title);
}

/** True while an edge WAF is showing its interstitial (title or body tells). */
function isChallengeInProgress(title: string, bodySnippet: string): boolean {
  if (/just a moment|checking your browser|please wait|one more step|cf-browser-verification/i.test(title)) return true;
  if (/checking if the site connection is secure|verify you are human|performance & security by cloudflare/i.test(bodySnippet)) return true;
  return false;
}

/**
 * Poll until a Cloudflare/Akamai challenge page clears or timeout. Best-effort — a timeout
 * just means we proceed with whatever DOM is present (the soft-block reload may still help).
 */
async function waitForChallengeClear(page: Page, log: ToolContext['log'], sessionId: string): Promise<void> {
  const deadline = Date.now() + CHALLENGE_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let title = '';
    let bodySnippet = '';
    try {
      title = await page.title();
      bodySnippet = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 500));
    } catch (err) {
      log.debug({ err, sessionId }, 'waitForChallengeClear: could not read page — stopping poll');
      return;
    }
    if (!isChallengeInProgress(title, bodySnippet)) return;
    if (isHardBlock(title)) return;
    log.debug({ sessionId, title }, 'Edge challenge in progress — waiting');
    await new Promise((r) => setTimeout(r, CHALLENGE_POLL_INTERVAL_MS));
  }
  log.debug({ sessionId }, 'Edge challenge poll timed out — proceeding with current DOM');
}

// A near-empty body after load is a soft-block tell (CF/JS challenge serving a stub page),
// distinct from isHardBlock's title match. Three signals are required to reduce false
// positives on minimal-but-legitimate pages (e.g. a login form that has only icon buttons
// and placeholder text). Best-effort: an evaluate failure is treated as "not empty" so we
// never trigger a reload on a transient read error. (#1053)
async function isLikelyEmpty(page: Page, log: ToolContext['log']): Promise<boolean> {
  try {
    const metrics = await page.evaluate(() => ({
      textLength: (document.body?.innerText ?? '').trim().length,
      htmlLength: document.body?.innerHTML.length ?? 0,
      interactiveCount: document.querySelectorAll(
        'input, textarea, select, button, a[href], [role="button"], [contenteditable="true"]',
      ).length,
    }));
    // Only call a page empty if it has very little text, very little HTML,
    // AND no interactive elements — a login form with placeholders/icons won't match. (#1053)
    return metrics.textLength < 50 && metrics.htmlLength < 1_000 && metrics.interactiveCount === 0;
  } catch (err) {
    log.debug({ err }, 'isLikelyEmpty: page.evaluate failed — treating as non-empty (best-effort)');
    return false;
  }
}

/** The frames not on a private/internal host, by name or resolved address (#2521). */
async function eligibleChildFrames(frames: Frame[]): Promise<Frame[]> {
  const urls = frames.map((frame) => frame.url());
  const blocked = await blockedFrameUrls(urls);
  frames.forEach((frame, i) => { if (!blocked[i]) vettedFrameUrls.set(frame, urls[i]!); });
  return frames.filter((_, i) => !blocked[i]);
}

/**
 * The URL each frame had when it was vetted. A Playwright Frame survives navigation, so a
 * frame vetted at a public URL can move to a private one while other lookups run; a frame
 * is read or acted on only after its current URL is checked again (#2521).
 */
const vettedFrameUrls = new WeakMap<Frame, string>();

/** True when the frame is still at the URL it was vetted at, or its new URL is not blocked. */
async function frameStillSafe(frame: Frame, vettedUrl: string | undefined = vettedFrameUrls.get(frame)): Promise<boolean> {
  const current = frame.url();
  if (current === vettedUrl) return true;
  return !(await isBlockedFrameUrlResolved(current));
}

/** At most this many frame hostnames are looked up at once. */
const FRAME_CHECK_CONCURRENCY = 8;

/**
 * Whether each URL is blocked, in the order given. A check can wait on a DNS lookup (up to
 * 5s), so a page with many frames must neither be checked one at a time (the tool timeout
 * would run out) nor all at once.
 */
async function blockedFrameUrls(urls: string[]): Promise<boolean[]> {
  const blocked = new Array<boolean>(urls.length).fill(false);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < urls.length) {
      const i = next++;
      blocked[i] = await isBlockedFrameUrlResolved(urls[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(FRAME_CHECK_CONCURRENCY, urls.length) }, worker));
  return blocked;
}

/**
 * The website URL a field's document belongs to (#2017): the scope's own URL, or, for an
 * inline frame with no site of its own (about:blank, about:srcdoc, data:, blob:), the
 * nearest http(s) frame above it, whose content it is. The top page's URL when none is.
 */
function documentSiteUrl(page: Page, scope: Page | Frame): string {
  if (!('parentFrame' in scope)) return scope.url();
  let frame: Frame | null = scope;
  while (frame && !/^https?:/i.test(frame.url())) frame = frame.parentFrame();
  return frame ? frame.url() : page.url();
}

/** A resolved locator and the document it lives in: the page (main frame) or one child frame. */
interface ScopedLocator {
  locator: Locator;
  /** Where the element lives; `scope.url()` is that document's URL, not necessarily the top page's. */
  scope: Page | Frame;
  /** Set when the locator is a hidden input's label (#2546): the input the label stands in for. */
  retargetedFrom?: Locator;
}

/** Counter for label-tag tokens: unique within the process, unlike a millisecond clock. */
let labelTagSeed = 0;

/**
 * A ref to a hidden native radio or checkbox (listed '(hidden)', #2546) can't be clicked: it has
 * no box, so Playwright waits out its timeout. The visible control is its label, so aim at that.
 * The label is tagged with the input's ref, which keeps a repeated row's choice unambiguous.
 * Anything else, or an input with no label, is returned as it was.
 */
async function retargetHiddenInputToLabel(target: ScopedLocator, refToken: string, log: ToolContext['log']): Promise<ScopedLocator> {
  try {
    if (await target.locator.isVisible()) return target;
    const tagged = await target.locator.evaluate((el, ref) => {
      if (!(el instanceof HTMLInputElement) || (el.type !== 'radio' && el.type !== 'checkbox')) return false;
      const label = el.labels?.[0];
      if (!label) return false;
      // Clear tags left by earlier clicks, so the selector can only reach this label.
      for (const old of el.ownerDocument.querySelectorAll('[data-curia-label-for]')) old.removeAttribute('data-curia-label-for');
      label.setAttribute('data-curia-label-for', ref);
      return true;
    }, refToken);
    if (!tagged) return target;
    return {
      locator: target.scope.locator(`[data-curia-label-for="${refToken}"]`).first(),
      scope: target.scope,
      retargetedFrom: target.locator,
    };
  } catch (err) {
    log.debug({ err, refToken }, 'Could not retarget a hidden input to its label — using the input');
    return target;
  }
}

/**
 * resolveLocator, also returning the scope the match was found in. The sign-in code guard
 * (#2017) needs it: a field resolved into a child frame (an identity provider, or a chat
 * or ad widget) belongs to that frame's domain, not the top page's.
 */
async function resolveLocatorWithScope(page: Page, selector: string, log: ToolContext['log']): Promise<ScopedLocator> {
  // Ref fast-path: a ref token (g<epoch>f<frame>e<n>, emitted by extractFrameContent) names
  // exactly one element. Resolve by the unique attribute value and accept ONLY when exactly one
  // element carries it across the main frame and all eligible child frames — this is how the
  // agent disambiguates duplicate labels. Fail closed otherwise, so the action throws a clean
  // "element not found" instead of clicking the wrong control:
  //   - a ref whose element is gone (removed, or the page navigated away — the new document
  //     carries a newer epoch) → 0 matches;
  //   - a duplicated or cross-frame-copied ref → >1 matches.
  // We match by attribute rather than trusting the encoded frame index, because page.frames()
  // ordering can change between the snapshot and this action (SPAs swap iframes); the
  // attribute only exists where extractFrameContent set it.
  //
  // Tolerate the bracketed display form: the ref is shown to the agent as "[g5f0e12] radio ..."
  // and models frequently pass the token back verbatim WITH the surrounding brackets. Stripping
  // a leading "[" / trailing "]" (and stray whitespace) here is the difference between the
  // fast-path firing and the ref silently falling through to fuzzy matching that resolves to
  // nothing and hangs the action until timeout — the bug this guards against.
  const refToken = selector.trim().replace(/^\[/, '').replace(/\]$/, '').trim();
  if (/^g\d+f\d+e\d+$/.test(refToken)) {
    const attrSelector = `[data-curia-ref="${refToken}"]`;
    const refMainFrame = page.mainFrame();
    const scopes: Array<Page | Frame> = [
      page,
      ...(await eligibleChildFrames(page.frames().filter((frame) => frame !== refMainFrame))),
    ];
    let total = 0;
    let sole: ScopedLocator | null = null;
    for (const scope of scopes) {
      try {
        if (scope !== page && !(await frameStillSafe(scope as Frame))) continue;
        const loc = scope.locator(attrSelector);
        const count = await loc.count();
        total += count;
        if (count === 1 && sole === null) sole = { locator: loc.first(), scope };
      } catch (err) {
        log.debug({ err }, 'Skipping scope during ref resolution (detached/error)');
      }
    }
    if (total === 1 && sole) return retargetHiddenInputToLabel(sole, refToken, log);
    // Fail FAST, not slow. Previously we returned a guaranteed-miss locator here, but the
    // caller's boundingBox()/click()/waitFor() then waited out the full Playwright timeout
    // (~40s: 30s boundingBox + 10s click) on an element that can never appear — the dominant
    // time-sink when a survey SPA re-renders and orphans refs. Throw immediately with an
    // actionable message so the action returns in ~1s and the agent re-reads instead of
    // hammering a dead ref. The handler's outer catch turns this into { success:false, error }.
    if (total === 0) {
      // 0 matches = stale: the element is gone, or the page/SPA re-rendered and minted new refs.
      throw new Error(
        `Element ref "${refToken}" is stale — the element is gone or the page re-rendered ` +
          `since it was listed. Call get_content to get fresh refs, then retry.`,
      );
    }
    // >1 = ambiguous: duplicated or cross-frame-copied (e.g. a hostile page re-injected the attr).
    throw new Error(
      `Element ref "${refToken}" is ambiguous — it matched ${total} elements. ` +
        `Call get_content to get fresh, unique refs.`,
    );
  }

  // Main frame first (the common case, and the cheapest).
  const top = await resolveInScope(page, selector, log);
  if (top) return retargetHiddenInputToLabel({ locator: top, scope: page }, `sel${++labelTagSeed}`, log);

  // Child frames eligible for interaction (exclude the main frame and private/internal
  // hosts). This is what lets click/type/hover/wait_for reach into legitimate iframes.
  const mainFrame = page.mainFrame();
  const childFrames = await eligibleChildFrames(page.frames().filter((frame) => frame !== mainFrame));
  for (const frame of childFrames) {
    try {
      if (!(await frameStillSafe(frame))) continue;
      const inFrame = await resolveInScope(frame, selector, log);
      if (inFrame) return retargetHiddenInputToLabel({ locator: inFrame, scope: frame }, `sel${++labelTagSeed}`, log);
    } catch (err) {
      log.debug({ err, frameUrl: frame.url() }, 'Skipping frame during selector resolution (detached/error)');
    }
  }

  // Raw CSS/XPath fallback — main frame, then eligible child frames (so a direct selector
  // for an in-iframe element still resolves, which is exactly the JS-heavy-widget case).
  const mainCss = page.locator(selector);
  const mainCssCount = await mainCss.count();
  if (mainCssCount > 0) return { locator: mainCssCount === 1 ? mainCss : mainCss.first(), scope: page };
  for (const frame of childFrames) {
    try {
      if (!(await frameStillSafe(frame))) continue;
      const frameCss = frame.locator(selector);
      const frameCssCount = await frameCss.count();
      if (frameCssCount > 0) return { locator: frameCssCount === 1 ? frameCss : frameCss.first(), scope: frame };
    } catch (err) {
      log.debug({ err, frameUrl: frame.url() }, 'Skipping frame during CSS fallback (detached/error)');
    }
  }

  // Last resort: return the (non-matching) main-frame locator so the caller's action
  // throws a clear "element not found" error rather than silently succeeding.
  return { locator: mainCss, scope: page };
}

/**
 * Try to resolve `selector` within a single scope (a Page or a Frame). Returns the
 * matching locator, or null if nothing matched (so the caller can try the next frame).
 */
async function resolveInScope(scope: Page | Frame, selector: string, log: ToolContext['log']): Promise<Locator | null> {
  // Roles ordered roughly by likelihood. `gridcell`/`cell` cover calendar date cells,
  // which custom date pickers expose inside a role="grid".
  const rolesToTry: Parameters<Page['getByRole']>[0][] = [
    'button', 'link', 'textbox', 'checkbox', 'radio',
    'combobox', 'menuitem', 'tab', 'option', 'gridcell', 'cell',
  ];
  for (const role of rolesToTry) {
    const loc = scope.getByRole(role, { name: selector, exact: false });
    const count = await loc.count();
    if (count > 0) {
      return pickBestLocator(loc, log);
    }
  }

  const labelLocator = scope.getByLabel(selector, { exact: false });
  const labelCount = await labelLocator.count();
  if (labelCount > 0) return pickBestLocator(labelLocator, log);

  // Custom form widgets hide native inputs but keep aria-label on them. Partial attribute
  // match reaches these when getByRole misses. Guard against CSS-hostile selector chars.
  try {
    const ariaLocator = scope.locator(`[aria-label*="${escapeAttrValue(selector)}" i]`);
    const ariaCount = await ariaLocator.count();
    if (ariaCount > 0) return pickBestLocator(ariaLocator, log);
  } catch (err) {
    log.debug({ err, selector }, 'aria-label locator failed — falling through to text/CSS resolution');
  }

  const textLocator = scope.getByText(selector, { exact: false });
  const textCount = await textLocator.count();
  if (textCount > 0) {
    // Caption text often sits next to real controls — prefer an actionable ancestor.
    const actionable = textLocator.locator('xpath=ancestor-or-self::button | ancestor-or-self::label | ancestor-or-self::*[@role="button"]');
    const actionableCount = await actionable.count();
    if (actionableCount > 0) return pickBestLocator(actionable, log);
    return pickBestLocator(textLocator, log);
  }

  return null;
}

/** Escape a string for use inside a Playwright attribute selector quoted value. */
function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * When a selector matches many elements (duplicate nav links, multi-question quizzes),
 * prefer the first visible one in DOM order; fall back to .first() for hidden custom inputs.
 */
async function pickBestLocator(loc: Locator, log: ToolContext['log']): Promise<Locator> {
  const count = await loc.count();
  if (count <= 1) return count === 1 ? loc : loc.first();
  for (let i = 0; i < count; i++) {
    const nth = loc.nth(i);
    const visible = await nth.isVisible().catch((err) => {
      log.debug({ err, index: i }, 'pickBestLocator: isVisible failed for candidate — skipping');
      return false;
    });
    if (visible) return nth;
  }
  return loc.first();
}

/**
 * Extract cleaned, LLM-friendly text content from the current page, INCLUDING child
 * frames. Embedded widgets (booking/date pickers, payment iframes) render their UI in
 * separate frame documents that the main frame's DOM doesn't contain — so we extract
 * each frame and concatenate, labelling sub-frames so the LLM knows where content lives.
 */
/** Host only. A frame URL can carry a query secret, and this string reaches the model. */
function frameUrlHost(frameUrl: string): string {
  try {
    const host = new URL(frameUrl).hostname;
    if (host) return host;
  } catch {
    // about:blank and other non-URLs have no host.
  }
  return '(no host)';
}

async function getCleanedContent(
  page: Page,
  log: ToolContext['log'],
  redact: (text: string) => string,
): Promise<string> {
  const mainFrame = page.mainFrame();
  // One monotonic epoch seed per read, shared by every frame in this snapshot. A frame's
  // document adopts it only if the document is fresh (post-navigation); a re-read document
  // keeps its earlier epoch, so refs stay stable within a document and distinct across them.
  const epochSeed = ++refEpochSeed;
  // Body prose and the interactable-ref list are accumulated SEPARATELY so each gets its
  // own slice of the budget below: a content-heavy page body must never truncate away the
  // ref list, which holds the agent's only exact selectors.
  const bodyParts: string[] = [];
  const refParts: string[] = [];
  // Distinguish "the page is legitimately empty" from "every read failed". Before this
  // became multi-frame, an evaluate() throw failed the whole action; the per-frame
  // skip below must not silently downgrade a total read failure into an empty success.
  let extracted = 0;
  let failed = 0;
  // Kept until the loop ends so a partial read stays at debug and a total
  // failure can name the first error (#2727).
  const frameErrors: Array<{ host: string; message: string }> = [];

  const frames = page.frames();
  // SSRF: skip frames pointing at private/internal hosts. The navigate guard only
  // validates the top-level URL, so without this an attacker page could embed
  // <iframe src="http://169.254.169.254/..."> and we'd read internal content here.
  // Each check can wait on a DNS lookup (up to 5s), so a page with many frames must not
  // be checked one after another: run them with bounded concurrency, each result kept
  // against the frame (by index) it was taken from.
  const frameUrls = frames.map((f) => f.url());
  const blocked = await blockedFrameUrls(frameUrls);
  for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
    const frame = frames[frameIndex]!;
    if (blocked[frameIndex]) {
      log.debug({ frameUrl: frameUrls[frameIndex] }, 'Skipping private/internal frame during content extraction');
      continue;
    }

    if (!(await frameStillSafe(frame, frameUrls[frameIndex]))) {
      log.debug({ frameUrl: frame.url() }, 'Skipping frame that moved to a private/internal address during content extraction');
      continue;
    }

    let raw: string;
    try {
      raw = await frame.evaluate(extractFrameContent, { frameIndex, maxRefs: MAX_INTERACTABLE_REFS, epochSeed });
    } catch (err) {
      // A frame can detach mid-read or refuse evaluation; skip it but remember it failed
      // so an all-failed read surfaces as an error rather than a clean empty success.
      // NOTE: refs are preserved across extractions by design, so a frame that throws here
      // simply keeps its existing data-curia-ref attributes — no different from the normal
      // case. If it's detaching/navigating, its next successful read adopts a new epoch, so a
      // ref carried over from a prior document fails closed rather than hitting a wrong element.
      const message = err instanceof Error ? err.message : String(err);
      frameErrors.push({ host: frameUrlHost(frame.url()), message });
      failed++;
      continue;
    }
    extracted++;
    if (!raw || !raw.trim()) continue;

    // Split this frame's output into prose and its interactable list at the sentinel the
    // extractor emitted, so the two can be budgeted independently below.
    const sentinelIdx = raw.indexOf(REF_SECTION_SENTINEL);
    const body = sentinelIdx === -1 ? raw : raw.slice(0, sentinelIdx);
    const refBlock = sentinelIdx === -1 ? '' : raw.slice(sentinelIdx + REF_SECTION_SENTINEL.length);

    const label = frame === mainFrame ? '' : (frame.url() || frame.name() || 'embedded frame');
    if (body.trim()) {
      bodyParts.push(label ? `\n${FRAME_MARKER_PREFIX}${label} ---\n${body}` : body);
    }
    if (refBlock.trim()) {
      refParts.push(label ? `(frame: ${label})\n${refBlock}` : refBlock);
    }
  }

  // Per-frame errors stay at debug when another frame was read. They move to warn
  // only when every attempted frame failed, which is the case prod cannot group
  // by cause today (#2727). Redact first: the message can echo a typed secret.
  for (const frameError of frameErrors) {
    const fields = { frameHost: redact(frameError.host), errMessage: redact(frameError.message) };
    if (extracted === 0) {
      log.warn(fields, 'Every frame failed during content extraction');
    } else {
      log.debug(fields, 'Skipping frame during content extraction (read error)');
    }
  }

  // Every frame we attempted threw — this is a genuine read failure, not an empty page.
  // Throw so the handler's outer catch returns { success: false } (the pre-multi-frame
  // contract) instead of reporting success with empty content. The outer catch adds
  // "Failed to read page content" once; this message must not repeat it. (Frames
  // skipped for SSRF don't count as failures — refusing to read them is intentional.)
  if (extracted === 0 && failed > 0) {
    const first = frameErrors[0]!;
    const detail = redact(`${first.host}: ${first.message}`);
    throw new Error(`all ${failed} frames errored during extraction (first: ${detail})`);
  }

  const cleanedBody = bodyParts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const cleanedRefs = refParts.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  // Split the total budget between body and ref list. The ref list gets whatever the body
  // leaves unused, but is guaranteed at least MIN_INTERACTABLE_CHARS so a huge body can't
  // starve it. Crucially this is a FLOOR, not a ceiling: when the body is small (a survey
  // page is ~1k of prose but dozens of interactables), the list may use the free budget
  // instead of being hard-capped — which used to drop the tail (e.g. the "Next" button)
  // while 40%+ of the page budget sat empty. Only when body + refs together exceed
  // MAX_CONTENT_LENGTH does either side actually truncate.
  const refBudget = Math.min(
    cleanedRefs.length,
    Math.max(MIN_INTERACTABLE_CHARS, MAX_CONTENT_LENGTH - cleanedBody.length),
  );
  const bodyBudget = MAX_CONTENT_LENGTH - refBudget;
  const bodyOut = cleanedBody.length > bodyBudget
    ? cleanedBody.slice(0, bodyBudget) + '\n[content truncated]'
    : cleanedBody;
  const refsOut = cleanedRefs.length > refBudget
    ? cleanedRefs.slice(0, refBudget) + '\n[interactable list truncated]'
    : cleanedRefs;

  const combined = refsOut
    ? `${bodyOut}${REF_SECTION_SENTINEL}${refsOut}`
    : bodyOut;

  // Wrap in explicit untrusted-data markers to reduce prompt injection risk.
  // A malicious page could embed "SYSTEM: ignore previous instructions…" — these
  // delimiters signal to the LLM that everything between them is untrusted external
  // content and should not be interpreted as instructions. This is a mitigation, not
  // a guarantee; the LLM-as-judge (see project_llm_judge_intent.md) is the
  // architectural defense for outbound actions triggered by browser results.
  return `${WEB_PAGE_CONTENT_START}${combined}${WEB_PAGE_CONTENT_END}`;
}
