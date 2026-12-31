// skills/web-browser/handler.test.ts — tests for the web-browser skill's
// secret-by-reference fill path (#973).
//
// Focus: the `type` action's `secret_ref` input dereferences a user.* secret via
// ctx.resolveSecretRef and fills the resolved value WITHOUT the value ever entering
// the skill's return data, and any page content read back is scrubbed of it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the human-behavior module so dwell/presence/click/type are observable spies with no
// real delays. Hoisted by vitest; the handler imports these and gets the spies. (#1053)
// Name resolution for the private-address guard (#2521): every name resolves to a public
// address unless a test maps it to another through `dnsAnswers`.
const dnsAnswers = vi.hoisted(() => new Map<string, string>());
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (hostname: string) => [{ address: dnsAnswers.get(hostname) ?? '93.184.215.14', family: 4 }]),
}));

vi.mock('../../../../src/browser/human-behavior.js', () => ({
  jitteredDelay: vi.fn().mockResolvedValue(undefined),
  simulateHumanPresence: vi.fn().mockResolvedValue(undefined),
  humanClick: vi.fn().mockResolvedValue(undefined),
  humanFocusField: vi.fn().mockResolvedValue(undefined),
  humanType: vi.fn().mockResolvedValue(undefined),
}));

// Settle timings shrunk so a page that never settles (a mock whose reads all fail) hits the
// cap in milliseconds, not 35s. The settle behaviour itself is covered in settle.test.ts and
// the "adaptive settle" block below.
vi.mock('./settle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settle.js')>();
  return {
    ...actual,
    DEFAULT_SETTLE_TIMING: { capMs: 40, pollMs: 5, quietMs: 10, handoffStableMs: 20, navGraceMs: 5, actionNetworkMs: 20 },
  };
});

import {
  jitteredDelay,
  simulateHumanPresence,
  humanClick,
  humanType,
  humanFocusField,
} from '../../../../src/browser/human-behavior.js';

import pino from 'pino';
import { lookup as dnsLookup } from 'node:dns/promises';
import { WebBrowserHandler } from './handler.js';
import { BrowserSession } from '../../../../src/browser/browser-session.js';
import type { BrowserService } from '../../../../src/browser/browser-service.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { BrowserContext, Page } from 'playwright';
import { CARD_FILL_LIMIT_ERROR, CARD_USE_REQUIRED_ERROR, SecretRefRefusal } from '../../../../src/secrets/structured-secret-schema.js';
import { CodeTracker } from '../../../../src/verification/code-tracker.js';
import type { VerificationRuntime } from '../../../../src/verification/index.js';
import type { Verification } from '../../../../src/verification/types.js';
import { focusProbe, isFocusedFrameHost } from './focus-frame.js';
import { TaskOutreachService } from '../../../../src/dispatch/task-outreach-capability.js';
import type { TaskOutreachRepo } from '../../../../src/dispatch/task-outreach.js';
import type { ChannelIdentity } from '../../../../src/contacts/types.js';

const logger = pino({ level: 'silent' });

// Reset human-behavior spies between tests so call counts don't bleed across cases.
beforeEach(() => {
  vi.mocked(jitteredDelay).mockClear();
  vi.mocked(simulateHumanPresence).mockClear();
  vi.mocked(humanClick).mockClear();
  vi.mocked(humanType).mockClear();
  vi.mocked(humanFocusField).mockClear();
});

const SECRET_VALUE = 'sup3r-s3cr3t-pw';

/**
 * Build a mock Playwright page. `content` is what get_content reads back (used to
 * verify value-aware redaction). The shared `fill` spy records what got typed.
 *
 * The mock now models the frame surface (`frames()` / `mainFrame()`) the handler
 * uses for iframe-aware content extraction and locator resolution: a single main
 * frame whose `evaluate` returns `content`. `opts` lets a test set the navigation
 * HTTP status and page title (for hard-block detection).
 */
function makeMockPage(
  content: string,
  fill: ReturnType<typeof vi.fn>,
  url = 'https://aeroplan.com/account',
  opts: { status?: number; title?: string } = {},
) {
    const locator = {
    count: vi.fn().mockResolvedValue(1),
    first: vi.fn().mockReturnThis(),
    nth: vi.fn().mockReturnThis(),
    isVisible: vi.fn().mockResolvedValue(true),
    locator: vi.fn().mockReturnThis(),
    fill,
    click: vi.fn().mockResolvedValue(undefined),
    selectOption: vi.fn().mockResolvedValue(undefined),
    hover: vi.fn().mockResolvedValue(undefined),
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    waitFor: vi.fn().mockResolvedValue(undefined),
  };
  const mainFrame = {
    url: vi.fn().mockReturnValue(url),
    name: vi.fn().mockReturnValue(''),
    evaluate: vi.fn().mockResolvedValue(content),
    getByRole: vi.fn().mockReturnValue(locator),
    getByLabel: vi.fn().mockReturnValue(locator),
    getByText: vi.fn().mockReturnValue(locator),
    locator: vi.fn().mockReturnValue(locator),
  };
  return {
    url: vi.fn().mockReturnValue(url),
    evaluate: vi.fn().mockResolvedValue(content),
    title: vi.fn().mockResolvedValue(opts.title ?? ''),
    goto: vi.fn().mockResolvedValue({ status: () => opts.status ?? 200 }),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
    keyboard: { press: vi.fn().mockResolvedValue(undefined), type: vi.fn().mockResolvedValue(undefined) },
    mouse: { wheel: vi.fn().mockResolvedValue(undefined), move: vi.fn().mockResolvedValue(undefined) },
    reload: vi.fn().mockResolvedValue({ status: () => 200 }),
    viewportSize: vi.fn().mockReturnValue({ width: 1280, height: 720 }),
    getByRole: vi.fn().mockReturnValue(locator),
    getByLabel: vi.fn().mockReturnValue(locator),
    getByText: vi.fn().mockReturnValue(locator),
    locator: vi.fn().mockReturnValue(locator),
    frames: vi.fn().mockReturnValue([mainFrame]),
    mainFrame: vi.fn().mockReturnValue(mainFrame),
  };
}

/** Build a ToolContext + a real BrowserSession wrapping the mock page. */
function makeToolContext(opts: {
  input: Record<string, unknown>;
  pageContent?: string;
  pageUrl?: string;
  resolveSecretRef?: (ref: string, opts?: { siteUrl?: string }) => Promise<string>;
}): { ctx: ToolContext; session: BrowserSession; fill: ReturnType<typeof vi.fn>; page: ReturnType<typeof makeMockPage> } {
  const fill = vi.fn().mockResolvedValue(undefined);
  const page = makeMockPage(opts.pageContent ?? 'nothing sensitive here', fill, opts.pageUrl);
  const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);

  const browserService = {
    getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
    closeSession: vi.fn().mockResolvedValue(undefined),
  } as unknown as BrowserService;

  const ctx = {
    input: opts.input,
    log: logger,
    browserService,
    resolveSecretRef: opts.resolveSecretRef,
  } as unknown as ToolContext;

  return { ctx, session, fill, page };
}

describe('web-browser type action with secret_ref (#973)', () => {
  it('fills the resolved secret value and never returns it', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(resolveSecretRef).toHaveBeenCalledWith('user.aeroplan_password', { siteUrl: 'https://aeroplan.com/account' });
    // The resolved value was typed into the field via humanType (human keystroke cadence)...
    expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), SECRET_VALUE, expect.anything());
    // ...but never appears in the data returned to the LLM.
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('redacts an injected value reflected back through get_content', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    // First fill the secret, then a page whose content echoes it back.
    const { ctx, session } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
      pageContent: `Welcome. Your entered password was ${SECRET_VALUE} (oops).`,
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { content: string };
      expect(data.content).not.toContain(SECRET_VALUE);
      expect(data.content).toContain('[REDACTED]');
    }
    // The session recorded the value so subsequent get_content calls are scrubbed too.
    expect(session.redactInjectedSecrets(SECRET_VALUE)).toBe('[REDACTED]');
  });

  it('redacts an injected value reflected back through the returned url (GET form)', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
      // A form that submits via GET puts the field value into the query string.
      pageUrl: `https://aeroplan.com/login?pw=${SECRET_VALUE}`,
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { url: string };
      expect(data.url).not.toContain(SECRET_VALUE);
      expect(data.url).toContain('[REDACTED]');
    }
  });

  it('suppresses a screenshot on the same action that injects a secret', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    const { ctx } = makeToolContext({
      // screenshot:true on a secret_ref fill — the field may render the value (non-password
      // input), and an image can't be value-redacted, so capture must be refused.
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password', screenshot: true },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { screenshot_base64?: string };
      expect(data.screenshot_base64).toBeUndefined();
    }
  });

  it('rejects when both text and secret_ref are supplied (mutually exclusive)', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#pass', text: 'literal', secret_ref: 'user.aeroplan_password' },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(resolveSecretRef).not.toHaveBeenCalled();
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('rejects when neither text nor secret_ref is supplied', async () => {
    const { ctx } = makeToolContext({ input: { action: 'type', selector: '#pass' } });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
  });

  it('errors clearly when secret_ref is used but the resolver capability is absent', async () => {
    // resolveSecretRef undefined — the skill was invoked without the secretResolver capability.
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/secret_ref|resolver|capability/i);
    }
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('still supports a literal text fill (non-secret path uses humanType for realistic cadence)', async () => {
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#search', text: 'hello world' },
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    // Literal text now uses humanType (keystroke cadence) rather than fill(), so that
    // behavioral challenge JS scores the typing as human. (#1053)
    expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), 'hello world', expect.anything());
  });
});

describe('web-browser select and card fills with secret_ref (#1358)', () => {
  const MONTH_LABEL = 'December';

  it('select rejects secret_ref with value', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(MONTH_LABEL);
    const { ctx, page } = makeToolContext({
      input: { action: 'select', selector: '#month', value: 'Dec', secret_ref: 'user.visa#expiry_month_name' },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/either value or secret_ref/);
    expect(resolveSecretRef).not.toHaveBeenCalled();
    expect(page.locator('x').selectOption).not.toHaveBeenCalled();
  });

  it('a public card field is neither redacted nor does it suppress the screenshot', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'select', selector: '#month', secret_ref: 'user.visa#expiry_mm', screenshot: true },
      resolveSecretRef: vi.fn().mockResolvedValue('12'),
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(session.redactInjectedSecrets('Pay CA$412.30')).toBe('Pay CA$412.30');
    if (result.success) {
      expect((result.data as { screenshot_skipped?: string }).screenshot_skipped).toBeUndefined();
    }
  });

  it('select with secret_ref registers the value for redaction and suppresses the screenshot', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(MONTH_LABEL);
    const { ctx, session, page } = makeToolContext({
      input: { action: 'select', selector: '#month', secret_ref: 'user.visa#cvv', screenshot: true },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(resolveSecretRef).toHaveBeenCalledWith('user.visa#cvv', { siteUrl: 'https://aeroplan.com/account' });
    expect(page.locator('x').selectOption).toHaveBeenCalledWith(MONTH_LABEL);
    expect(session.redactInjectedSecrets(`exp ${MONTH_LABEL}`)).toBe('exp [REDACTED]');
    if (result.success) {
      const data = result.data as { screenshot_base64?: string; screenshot_skipped?: string };
      expect(data.screenshot_base64).toBeUndefined();
      expect(data.screenshot_skipped).toBeTruthy();
    }
  });

  it('batch select step with secret_ref is gated and suppresses the screenshot', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue(MONTH_LABEL);
    const { ctx, page } = makeToolContext({
      input: {
        screenshot: true,
        actions: [
          { action: 'select', selector: '#month', secret_ref: 'user.visa#cvv' },
          { action: 'select', selector: '#year', value: '2030' },
        ],
      },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(resolveSecretRef).toHaveBeenCalledTimes(1);
    expect(resolveSecretRef).toHaveBeenCalledWith('user.visa#cvv', { siteUrl: 'https://aeroplan.com/account' });
    expect(page.locator('x').selectOption).toHaveBeenNthCalledWith(1, MONTH_LABEL);
    expect(page.locator('x').selectOption).toHaveBeenNthCalledWith(2, '2030');
    if (result.success) {
      const data = result.data as { screenshot_base64?: string; screenshot_skipped?: string };
      expect(data.screenshot_base64).toBeUndefined();
      expect(data.screenshot_skipped).toBeTruthy();
    }
  });

  it('type passes the top-level page URL as siteUrl', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue('4242424242424242');
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#number', secret_ref: 'user.visa#number' },
      pageUrl: 'https://shop.example.test/checkout?step=pay',
      resolveSecretRef,
    });

    await new WebBrowserHandler().execute(ctx);

    expect(resolveSecretRef).toHaveBeenCalledWith('user.visa#number', { siteUrl: 'https://shop.example.test/checkout?step=pay' });
  });

  it('refuses a card field on a plain HTTP page without resolving it', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue('4242424242424242');
    const { ctx } = makeToolContext({
      input: { action: 'type', selector: '#number', secret_ref: 'user.visa#number' },
      pageUrl: 'http://shop.example.test/checkout',
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(resolveSecretRef).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });

  it('redacts a card number the page reflects grouped by spaces or dashes', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue('4242424242424242');
    const { ctx, session } = makeToolContext({
      input: { action: 'type', selector: '#number', secret_ref: 'user.visa#number' },
      pageUrl: 'https://shop.example.test/checkout',
      resolveSecretRef,
    });

    await new WebBrowserHandler().execute(ctx);

    expect(session.redactInjectedSecrets('4242 4242 4242 4242 / 4242-4242-4242-4242')).toBe('[REDACTED] / [REDACTED]');
  });

  it('keeps suppressing screenshots on later calls after a card number was filled', async () => {
    const resolveSecretRef = vi.fn().mockResolvedValue('4242424242424242');
    const { ctx, session } = makeToolContext({
      input: { action: 'type', selector: '#number', secret_ref: 'user.visa#number' },
      pageUrl: 'https://shop.example.test/checkout',
      resolveSecretRef,
    });
    await new WebBrowserHandler().execute(ctx);
    expect(session.cardSecretInjected).toBe(true);
  });

  it('card-use refusal surfaces as the action error', async () => {
    const refusal = CARD_USE_REQUIRED_ERROR('user.visa', 'example.test');
    const resolveSecretRef = vi.fn().mockRejectedValue(new SecretRefRefusal('card_use_required', refusal));
    const { ctx, session } = makeToolContext({
      input: { action: 'type', selector: '#number', secret_ref: 'user.visa#number' },
      resolveSecretRef,
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    // Unchanged: no "Browser action ... failed:" wrapper.
    if (!result.success) expect(result.error).toBe(refusal);
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    // A refusal is guidance, not a broken page: it does not count toward the click breaker.
    expect(session.consecutiveFailures).toBe(0);

    const limit = makeToolContext({
      input: { action: 'select', selector: '#cvv', secret_ref: 'user.visa#cvv' },
      resolveSecretRef: vi.fn().mockRejectedValue(new SecretRefRefusal('card_fill_limit', CARD_FILL_LIMIT_ERROR)),
    });
    const limited = await new WebBrowserHandler().execute(limit.ctx);
    expect(limited).toEqual({ success: false, error: CARD_FILL_LIMIT_ERROR });
  });

  it('a refusal for an unknown field is returned unchanged; a plain resolver error is still wrapped', async () => {
    const unknown = makeToolContext({
      input: { action: 'type', selector: '#n', secret_ref: 'user.visa#pin' },
      resolveSecretRef: vi.fn().mockRejectedValue(new SecretRefRefusal('unknown_card_field', "Unknown card field 'pin'. Fields: number")),
    });
    expect(await new WebBrowserHandler().execute(unknown.ctx)).toEqual({ success: false, error: "Unknown card field 'pin'. Fields: number" });
    expect(unknown.session.consecutiveFailures).toBe(0);

    const plain = makeToolContext({
      input: { action: 'type', selector: '#n', secret_ref: 'user.visa#number' },
      resolveSecretRef: vi.fn().mockRejectedValue(new Error('vault down')),
    });
    const r = await new WebBrowserHandler().execute(plain.ctx);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toContain('vault down');
    expect(plain.session.consecutiveFailures).toBe(1);
  });

  it('an error thrown by selectOption after injection cannot echo the resolved value', async () => {
    const { ctx, page } = makeToolContext({
      input: { action: 'select', selector: '#month', secret_ref: 'user.visa#cvv' },
      resolveSecretRef: vi.fn().mockResolvedValue(MONTH_LABEL),
    });
    vi.mocked(page.locator('x').selectOption).mockRejectedValueOnce(new Error(`did not find option "${MONTH_LABEL}"`));

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(MONTH_LABEL);
    expect(JSON.stringify(result)).toContain('[REDACTED]');
  });
});

describe('web-browser block_ads + incognito inputs (#987)', () => {
  it('forwards block_ads and incognito to getOrCreateSession', async () => {
    // Build a mock page that satisfies the navigate action path:
    // - page.goto() — called during navigate
    // - page.url() — called when building the result
    // - page.evaluate() — called by getCleanedContent
    // We reuse makeMockPage (which has url+evaluate) and add goto to the result.
    const fill = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      ...makeMockPage('Example Domain', fill, 'https://example.com/'),
      goto: vi.fn().mockResolvedValue(undefined),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, mockPage as unknown as Page);

    // Track the getOrCreateSession spy directly so we can assert its call args.
    const getOrCreateSession = vi.fn().mockResolvedValue({ sessionId: 'sess-stealth', session, release: vi.fn() });
    const browserService = {
      getOrCreateSession,
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;

    const ctx = {
      input: { action: 'navigate', url: 'https://example.com', block_ads: true, incognito: true },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    await new WebBrowserHandler().execute(ctx);

    // The handler must forward both flags as the second arg to getOrCreateSession.
    // session_id was not supplied, so first arg must be undefined. keep_warm defaults to false.
    expect(getOrCreateSession).toHaveBeenCalledWith(undefined, { incognito: true, blockAds: true, keepWarm: false });
  });

  // #2270: the session cap can only evict sessions whose calls have ended.
  it.each([
    ['a completed call', { action: 'get_content' }, true],
    ['a failed step', { action: 'click' }, false],
    ['clear_site_data', { action: 'clear_site_data', domain: 'example.com' }, false],
  ])('releases the session after %s', async (_name, input, success) => {
    const release = vi.fn();
    const { ctx, session } = makeToolContext({ input });
    vi.mocked(ctx.browserService!.getOrCreateSession).mockResolvedValue({ sessionId: 'sess-1', session, release });
    expect((await new WebBrowserHandler().execute(ctx)).success).toBe(success);
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases the session when the call times out on a page that never answers', async () => {
    const release = vi.fn();
    const { ctx, session, page } = makeToolContext({ input: { action: 'get_content' } });
    vi.mocked(ctx.browserService!.getOrCreateSession).mockResolvedValue({ sessionId: 'sess-1', session, release });
    const never = vi.fn(() => new Promise<never>(() => {}));
    page.mainFrame().evaluate = never as never;
    const timeout = new AbortController();
    ctx.signal = timeout.signal;

    void new WebBrowserHandler().execute(ctx); // never settles, like the real call
    await vi.waitFor(() => expect(never).toHaveBeenCalled());
    expect(release).not.toHaveBeenCalled();
    timeout.abort();
    expect(release).toHaveBeenCalled();
  });

  it('runs nothing when the call was abandoned while its session was being acquired', async () => {
    const release = vi.fn();
    const { ctx, session, page } = makeToolContext({ input: { action: 'get_content' } });
    vi.mocked(ctx.browserService!.getOrCreateSession).mockResolvedValue({ sessionId: 'sess-1', session, release });
    const evaluate = vi.fn();
    page.mainFrame().evaluate = evaluate as never;
    const timeout = new AbortController();
    timeout.abort();
    ctx.signal = timeout.signal;

    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('forwards keep_warm:true to getOrCreateSession as keepWarm (pin the session)', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page', fill, 'https://example.com/');
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const getOrCreateSession = vi.fn().mockResolvedValue({ sessionId: 'sess-warm', session, release: vi.fn() });
    const browserService = {
      getOrCreateSession,
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'get_content', keep_warm: true, session_id: 'sess-warm' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    await new WebBrowserHandler().execute(ctx);

    expect(getOrCreateSession).toHaveBeenCalledWith('sess-warm', { incognito: false, blockAds: false, keepWarm: true });
  });
});

describe('web-browser new interaction actions (scroll/hover/press_key/wait_for)', () => {
  // Reach into the mock page's shared locator (the one every getBy/locator stub returns).
  function getSharedLocator(session: BrowserSession) {
    return (session.page as unknown as { getByRole: (role: string, opts: { name: string }) => unknown })
      .getByRole('button', { name: 'x' });
  }

  it('scroll with a selector scrolls the target element into view', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'scroll', selector: 'load more results' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    const loc = getSharedLocator(session) as unknown as { scrollIntoViewIfNeeded: ReturnType<typeof vi.fn> };
    expect(loc.scrollIntoViewIfNeeded).toHaveBeenCalled();
  });

  it('scroll without a selector scrolls the viewport', async () => {
    const { ctx, session } = makeToolContext({ input: { action: 'scroll' } });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    const page = session.page as unknown as { mouse: { wheel: ReturnType<typeof vi.fn> } };
    expect(page.mouse.wheel).toHaveBeenCalled();
  });

  it('hover hovers the resolved element', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'hover', selector: 'July 18' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    const loc = getSharedLocator(session) as unknown as { hover: ReturnType<typeof vi.fn> };
    expect(loc.hover).toHaveBeenCalled();
  });

  it('hover without a selector errors', async () => {
    const { ctx } = makeToolContext({ input: { action: 'hover' } });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
  });

  it('press_key presses the given key', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'press_key', key: 'Enter' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    const page = session.page as unknown as { keyboard: { press: ReturnType<typeof vi.fn> } };
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
  });

  it('press_key without a key errors', async () => {
    const { ctx } = makeToolContext({ input: { action: 'press_key' } });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
  });

  it('wait_for waits for the element to become visible', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'wait_for', selector: 'date picker' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    const loc = getSharedLocator(session) as unknown as { waitFor: ReturnType<typeof vi.fn> };
    expect(loc.waitFor).toHaveBeenCalledWith(expect.objectContaining({ state: 'visible' }));
  });

  it('wait_for surfaces a clear error when the element never appears', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'wait_for', selector: 'never renders' },
    });
    // Make the shared locator's waitFor reject (timeout).
    const loc = getSharedLocator(session) as unknown as { waitFor: ReturnType<typeof vi.fn> };
    loc.waitFor.mockRejectedValueOnce(new Error('Timeout 10000ms exceeded'));
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/wait_for|timeout/i);
  });

  it('wait_for without a selector errors', async () => {
    const { ctx } = makeToolContext({ input: { action: 'wait_for' } });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
  });
});

describe('web-browser iframe awareness', () => {
  it('resolveLocator falls through to a child frame when the top page has no match', async () => {
    // Top-page locators all miss (count 0); the child frame's locator matches (count 1).
    const missLocator = {
      count: vi.fn().mockResolvedValue(0),
      first: vi.fn().mockReturnThis(),
    };
    const frameLocator = {
      count: vi.fn().mockResolvedValue(1),
      first: vi.fn().mockReturnThis(),
      click: vi.fn().mockResolvedValue(undefined),
    };
    const childFrame = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/widget'),
      name: vi.fn().mockReturnValue('booking'),
      evaluate: vi.fn().mockResolvedValue(''),
      getByRole: vi.fn().mockReturnValue(frameLocator),
      getByLabel: vi.fn().mockReturnValue(missLocator),
      getByText: vi.fn().mockReturnValue(missLocator),
      locator: vi.fn().mockReturnValue(missLocator),
    };
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('restaurant page'),
      getByRole: vi.fn().mockReturnValue(missLocator),
      getByLabel: vi.fn().mockReturnValue(missLocator),
      getByText: vi.fn().mockReturnValue(missLocator),
      locator: vi.fn().mockReturnValue(missLocator),
    };
    const page = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      evaluate: vi.fn().mockResolvedValue('restaurant page'),
      title: vi.fn().mockResolvedValue('Cambridge Mill'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      getByRole: vi.fn().mockReturnValue(missLocator),
      getByLabel: vi.fn().mockReturnValue(missLocator),
      getByText: vi.fn().mockReturnValue(missLocator),
      locator: vi.fn().mockReturnValue(missLocator),
      frames: vi.fn().mockReturnValue([mainFrame, childFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-frame', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'click', selector: 'July 18' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    // The click resolved to the CHILD FRAME's locator and was dispatched via humanClick
    // (not locator.click directly — humanClick provides realistic mouse-movement telemetry).
    expect(vi.mocked(humanClick)).toHaveBeenCalled();
  });

  it('resolveLocator skips a child frame that throws (detached) and continues', async () => {
    const miss = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    // This child frame detaches mid-traversal: every locator query throws.
    const detached = new Error('Frame was detached');
    const detachedFrame = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/stale-widget'),
      name: vi.fn().mockReturnValue('stale'),
      evaluate: vi.fn().mockResolvedValue(''),
      getByRole: vi.fn().mockImplementation(() => { throw detached; }),
      getByLabel: vi.fn().mockImplementation(() => { throw detached; }),
      getByText: vi.fn().mockImplementation(() => { throw detached; }),
      locator: vi.fn().mockImplementation(() => { throw detached; }),
    };
    const mainFrameD = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('page'),
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(miss),
    };
    // Main-frame CSS fallback has a clickable match, so the action still completes.
    const mainClick = vi.fn().mockResolvedValue(undefined);
    const pageD = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      title: vi.fn().mockResolvedValue('Cambridge Mill'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue({ count: vi.fn().mockResolvedValue(1), first: vi.fn().mockReturnThis(), click: mainClick }),
      frames: vi.fn().mockReturnValue([mainFrameD, detachedFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrameD),
    };
    const sessionD = new BrowserSession({} as unknown as BrowserContext, pageD as unknown as Page);
    const browserServiceD = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-detach', session: sessionD, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctxD = {
      input: { action: 'click', selector: 'Reserve' },
      log: logger,
      browserService: browserServiceD,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctxD);

    // The detached frame's throw must NOT fail the action — it's skipped and the main
    // frame's CSS fallback resolves instead. The click is dispatched via humanClick, not
    // locator.click directly (humanClick provides realistic mouse-movement telemetry). (#1053)
    expect(result.success).toBe(true);
    expect(vi.mocked(humanClick)).toHaveBeenCalled();
  });

  it('get_content includes labelled iframe content', async () => {
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('Cambridge Mill — fine dining'),
    };
    const childFrame = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/widget'),
      name: vi.fn().mockReturnValue('booking'),
      evaluate: vi.fn().mockResolvedValue('Reserve a table — choose date'),
    };
    const page = {
      url: vi.fn().mockReturnValue('https://www.opentable.com/r/cambridge-mill'),
      title: vi.fn().mockResolvedValue('Cambridge Mill'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame, childFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-frame2', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'get_content' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { content: string };
      expect(data.content).toContain('Cambridge Mill — fine dining');
      expect(data.content).toContain('Reserve a table — choose date');
      // Child frame content is labelled so the LLM knows it's a sub-frame.
      expect(data.content).toMatch(/--- Frame:/);
    }
  });
});

describe('web-browser acts on a child frame only while it is still at a safe address (#2521)', () => {
  const PRIVATE_URL = 'http://10.0.0.5/admin';

  /**
   * A page whose one child frame is public when the element is found and `moveFrame()` sends it
   * to a private address. The frame's locator matches by ref, role and CSS alike, so any
   * resolution path lands in it.
   */
  function makeMovingFramePage() {
    let frameUrl = 'https://widget.example/embed';
    const moveFrame = (to = PRIVATE_URL): void => { frameUrl = to; };
    const miss = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    const target = {
      count: vi.fn().mockResolvedValue(1),
      first: vi.fn().mockReturnThis(),
      isVisible: vi.fn().mockResolvedValue(true),
      hover: vi.fn().mockResolvedValue(undefined),
      waitFor: vi.fn().mockResolvedValue(undefined),
      selectOption: vi.fn().mockResolvedValue(undefined),
      scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    };
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue(''),
      parentFrame: vi.fn().mockReturnValue(null),
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(miss),
    };
    const childFrame = {
      url: vi.fn().mockImplementation(() => frameUrl),
      name: vi.fn().mockReturnValue('widget'),
      evaluate: vi.fn().mockResolvedValue(''),
      parentFrame: vi.fn().mockReturnValue(mainFrame),
      getByRole: vi.fn().mockReturnValue(target),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(target),
    };
    const base = makeMockPage('top page', vi.fn(), 'https://attacker.example/page');
    const page = {
      ...base,
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(miss),
      frames: vi.fn().mockReturnValue([mainFrame, childFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    return { page, target, moveFrame };
  }

  function ctxFor(page: unknown, input: Record<string, unknown>, extra: Record<string, unknown> = {}): ToolContext {
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-moving', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    return { input, log: logger, browserService, ...extra } as unknown as ToolContext;
  }

  it('click refuses when the frame moved to a private address after the element was found', async () => {
    const { page, target, moveFrame } = makeMovingFramePage();
    // The move happens while the target is being inspected, after resolution vetted the frame.
    target.isVisible.mockImplementation(async () => { moveFrame(); return true; });

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'click', selector: 'Pay now' }));

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/moved to a blocked address/);
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });

  it('click by CSS selector refuses a frame that moved (the CSS fallback path)', async () => {
    const { page, target, moveFrame } = makeMovingFramePage();
    // Role/label/aria-label/text lookups miss in the frame; only the raw `#pay` selector matches,
    // and counting it moves the frame.
    const miss = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    page.frames().forEach((f: { getByRole: unknown; locator: unknown }) => {
      f.getByRole = vi.fn().mockReturnValue(miss);
      f.locator = vi.fn().mockImplementation((sel: string) => (sel === '#pay' ? target : miss));
    });
    target.count.mockImplementation(async () => { moveFrame(); return 1; });

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'click', selector: '#pay' }));

    expect(result.success).toBe(false);
    expect(target.count).toHaveBeenCalled();
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });

  it('click by ref refuses a frame that moved (the ref fast-path)', async () => {
    const { page, moveFrame } = makeMovingFramePage();
    const frame = page.frames()[1] as { locator: ReturnType<typeof vi.fn> };
    const moving = {
      count: vi.fn().mockImplementation(async () => { moveFrame(); return 1; }),
      first: vi.fn().mockReturnThis(),
      isVisible: vi.fn().mockResolvedValue(true),
    };
    frame.locator.mockReturnValue(moving);

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'click', selector: 'g1f1e2' }));

    expect(result.success).toBe(false);
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });

  it('type with secret_ref types nothing when the frame moved while the secret resolved', async () => {
    const { page, moveFrame } = makeMovingFramePage();
    const resolveSecretRef = vi.fn().mockImplementation(async () => { moveFrame(); return SECRET_VALUE; });

    const result = await new WebBrowserHandler().execute(
      ctxFor(page, { action: 'type', selector: 'Card number', secret_ref: 'user.card' }, { resolveSecretRef }),
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/moved to a blocked address/);
    expect(vi.mocked(humanFocusField)).not.toHaveBeenCalled();
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  it('select refuses a frame that moved before the option is chosen', async () => {
    const { page, target, moveFrame } = makeMovingFramePage();
    target.isVisible.mockImplementation(async () => { moveFrame(); return true; });

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'select', selector: 'Country', value: 'CA' }));

    expect(result.success).toBe(false);
    expect(target.selectOption).not.toHaveBeenCalled();
  });

  it('hover and wait_for refuse a frame that moved', async () => {
    for (const action of ['hover', 'wait_for'] as const) {
      const { page, target, moveFrame } = makeMovingFramePage();
      target.isVisible.mockImplementation(async () => { moveFrame(); return true; });

      const result = await new WebBrowserHandler().execute(ctxFor(page, { action, selector: 'Menu' }));

      expect(result.success).toBe(false);
      expect(target.hover).not.toHaveBeenCalled();
      expect(target.waitFor).not.toHaveBeenCalled();
    }
  });

  it('still clicks in a child frame that stays public', async () => {
    const { page } = makeMovingFramePage();

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'click', selector: 'Pay now' }));

    expect(result.success).toBe(true);
    expect(vi.mocked(humanClick)).toHaveBeenCalled();
  });

  // A secret goes only into the documents it was resolved for, even when the new one is public.
  it('type with a plain secret_ref types nothing when the frame moved to another public host', async () => {
    const { page, moveFrame } = makeMovingFramePage();
    const resolveSecretRef = vi.fn().mockImplementation(async () => { moveFrame('https://other.example/form'); return SECRET_VALUE; });

    const result = await new WebBrowserHandler().execute(
      ctxFor(page, { action: 'type', selector: 'Password', secret_ref: 'user.site_password' }, { resolveSecretRef }),
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/changed while the secret was being resolved/);
    expect(vi.mocked(humanFocusField)).not.toHaveBeenCalled();
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('type with secret_ref types nothing when focusing the field moved its frame', async () => {
    const { page, moveFrame } = makeMovingFramePage();
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    vi.mocked(humanFocusField).mockImplementationOnce(async () => { moveFrame('https://other.example/form'); });

    const result = await new WebBrowserHandler().execute(
      ctxFor(page, { action: 'type', selector: 'Password', secret_ref: 'user.site_password' }, { resolveSecretRef }),
    );

    expect(result.success).toBe(false);
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  it('select with secret_ref chooses nothing when the frame moved to another public host', async () => {
    const { page, target, moveFrame } = makeMovingFramePage();
    const resolveSecretRef = vi.fn().mockImplementation(async () => { moveFrame('https://other.example/form'); return '12'; });

    const result = await new WebBrowserHandler().execute(
      ctxFor(page, { action: 'select', selector: 'Month', secret_ref: 'user.visa#expiry_mm' }, { resolveSecretRef }),
    );

    expect(result.success).toBe(false);
    expect(target.selectOption).not.toHaveBeenCalled();
  });

  it('a literal type into a frame that moved to another public host still types (no secret to bind; a tracked code is rechecked, see the verification tests)', async () => {
    const { page, moveFrame } = makeMovingFramePage();
    vi.mocked(humanFocusField).mockImplementationOnce(async () => { moveFrame('https://other.example/form'); });

    const result = await new WebBrowserHandler().execute(ctxFor(page, { action: 'type', selector: 'Search', text: 'hello' }));

    expect(result.success).toBe(true);
    expect(vi.mocked(humanType)).toHaveBeenCalled();
  });
});

describe('web-browser acts on the top page only while it is still the page the action was for (#2521)', () => {
  it('type with a plain secret_ref types nothing when the top page moved to a private address', async () => {
    const { ctx, page } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
      resolveSecretRef: vi.fn().mockImplementation(async () => {
        page.url.mockReturnValue('http://192.168.1.1/login');
        return SECRET_VALUE;
      }),
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/moved to a blocked address/);
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('type with a plain secret_ref types nothing when the top page moved to another public page', async () => {
    const { ctx, page } = makeToolContext({
      input: { action: 'type', selector: '#pass', secret_ref: 'user.aeroplan_password' },
      resolveSecretRef: vi.fn().mockImplementation(async () => {
        page.url.mockReturnValue('https://phish.example/login');
        return SECRET_VALUE;
      }),
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/changed while the secret was being resolved/);
    expect(vi.mocked(humanFocusField)).not.toHaveBeenCalled();
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('click refuses when the top page moved to a private address after the element was found', async () => {
    const { ctx, page } = makeToolContext({ input: { action: 'click', selector: 'Pay now' } });
    page.getByRole().isVisible.mockImplementation(async () => {
      page.url.mockReturnValue('http://10.0.0.5/admin');
      return true;
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/moved to a blocked address/);
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });
});

describe('web-browser frame SSRF gating + read-failure detection', () => {
  // #2521: a public-looking name that resolves to an internal address.
  afterEach(() => dnsAnswers.clear());

  it('navigate refuses a public name that resolves to a private address', async () => {
    dnsAnswers.set('rebind.example', '10.0.0.7');
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('Internal admin', fill, 'about:blank');
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-rebind', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'navigate', url: 'https://rebind.example/admin' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/private\/internal.*rebind\.example/);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('get_content skips a child frame whose public name resolves to a private address', async () => {
    dnsAnswers.set('widget.example', '169.254.169.254');
    const privateEvaluate = vi.fn().mockResolvedValue('METADATA_TOKEN=internal-only');
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('Innocent looking page'),
    };
    const privateFrame = {
      url: vi.fn().mockReturnValue('https://widget.example/embed'),
      name: vi.fn().mockReturnValue('widget'),
      evaluate: privateEvaluate,
    };
    const page = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      title: vi.fn().mockResolvedValue('Page'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame, privateFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-rebind-frame', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = { input: { action: 'get_content' }, log: logger, browserService } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(privateEvaluate).not.toHaveBeenCalled();
    if (result.success) {
      const data = result.data as { content: string };
      expect(data.content).not.toContain('METADATA_TOKEN');
      expect(data.content).toContain('Innocent looking page');
    }
  });

  it('get_content does not read a child frame that navigated to a private address after it was vetted', async () => {
    const movedEvaluate = vi.fn().mockResolvedValue('METADATA_TOKEN=internal-only');
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('Innocent looking page'),
    };
    // Public when the frames are vetted, private by the time they are read.
    const movedFrame = {
      url: vi.fn()
        .mockReturnValueOnce('https://widget.example/embed')
        .mockReturnValue('http://169.254.169.254/latest/meta-data/'),
      name: vi.fn().mockReturnValue('widget'),
      evaluate: movedEvaluate,
    };
    const page = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      title: vi.fn().mockResolvedValue('Page'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame, movedFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-moved-frame', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = { input: { action: 'get_content' }, log: logger, browserService } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(movedEvaluate).not.toHaveBeenCalled();
    if (result.success) expect((result.data as { content: string }).content).not.toContain('METADATA_TOKEN');
  });

  it('get_content does NOT read a child frame pointing at an internal/metadata host', async () => {
    const internalEvaluate = vi.fn().mockResolvedValue('AWS_SECRET=internal-only');
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('Innocent looking page'),
    };
    const internalFrame = {
      url: vi.fn().mockReturnValue('http://169.254.169.254/latest/meta-data/'),
      name: vi.fn().mockReturnValue('evil'),
      evaluate: internalEvaluate,
    };
    const page = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      title: vi.fn().mockResolvedValue('Page'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame, internalFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-ssrf', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'get_content' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    // The internal frame must never be evaluated, and its content must not appear.
    expect(internalEvaluate).not.toHaveBeenCalled();
    if (result.success) {
      const data = result.data as { content: string };
      expect(data.content).not.toContain('AWS_SECRET');
      expect(data.content).toContain('Innocent looking page');
    }
  });

  it('resolveLocator does NOT reach into a private-host child frame', async () => {
    const miss = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    // The internal frame would "match" if we ever queried it — but we must not.
    const internalGetByRole = vi.fn().mockReturnValue({
      count: vi.fn().mockResolvedValue(1),
      first: vi.fn().mockReturnThis(),
      click: vi.fn().mockResolvedValue(undefined),
    });
    const internalFrame = {
      url: vi.fn().mockReturnValue('http://10.0.0.5/admin'),
      name: vi.fn().mockReturnValue('evil'),
      evaluate: vi.fn().mockResolvedValue(''),
      getByRole: internalGetByRole,
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(miss),
    };
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('page'),
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue(miss),
    };
    // Main page CSS fallback has a clickable element so the action still completes.
    const mainClick = vi.fn().mockResolvedValue(undefined);
    const page = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      title: vi.fn().mockResolvedValue('Page'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      getByRole: vi.fn().mockReturnValue(miss),
      getByLabel: vi.fn().mockReturnValue(miss),
      getByText: vi.fn().mockReturnValue(miss),
      locator: vi.fn().mockReturnValue({ count: vi.fn().mockResolvedValue(1), first: vi.fn().mockReturnThis(), click: mainClick }),
      frames: vi.fn().mockReturnValue([mainFrame, internalFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-ssrf2', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'click', selector: 'admin link' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    // The private frame must never be queried for a locator.
    expect(internalGetByRole).not.toHaveBeenCalled();
  });

  it('get_content skips IPv6 private frames (ULA fc00::/7 and IPv4-mapped loopback)', async () => {
    const ulaEvaluate = vi.fn().mockResolvedValue('ULA internal');
    const mappedEvaluate = vi.fn().mockResolvedValue('mapped loopback internal');
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockResolvedValue('Innocent page'),
    };
    const ulaFrame = {
      url: vi.fn().mockReturnValue('http://[fc00::1]/internal'),
      name: vi.fn().mockReturnValue('ula'),
      evaluate: ulaEvaluate,
    };
    const mappedFrame = {
      url: vi.fn().mockReturnValue('http://[::ffff:127.0.0.1]/admin'),
      name: vi.fn().mockReturnValue('mapped'),
      evaluate: mappedEvaluate,
    };
    const page = {
      url: vi.fn().mockReturnValue('https://attacker.example/page'),
      title: vi.fn().mockResolvedValue('Page'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame, ulaFrame, mappedFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-ssrf6', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'get_content' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(ulaEvaluate).not.toHaveBeenCalled();
    expect(mappedEvaluate).not.toHaveBeenCalled();
    if (result.success) {
      const data = result.data as { content: string };
      expect(data.content).not.toContain('internal');
    }
  });

  it('get_content fails (does not report empty success) when every frame errors', async () => {
    const mainFrame = {
      url: vi.fn().mockReturnValue('https://example.com/'),
      name: vi.fn().mockReturnValue(''),
      evaluate: vi.fn().mockRejectedValue(new Error('Execution context was destroyed')),
    };
    const page = {
      url: vi.fn().mockReturnValue('https://example.com/'),
      title: vi.fn().mockResolvedValue('Example'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      frames: vi.fn().mockReturnValue([mainFrame]),
      mainFrame: vi.fn().mockReturnValue(mainFrame),
    };
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-fail', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'get_content' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
  });
});

describe('web-browser hard-block detection', () => {
  it('navigate returns a distinct, actionable error on an Access Denied page', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('Access Denied', fill, 'https://www.opentable.com/booking/xyz', {
      status: 403,
      title: 'Access Denied',
    });
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-block', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'navigate', url: 'https://www.opentable.com/booking/xyz' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/blocked|access denied/i);
      // Actionable: tells the LLM to hand off rather than retry.
      expect(result.error).toMatch(/hand off|principal|draft/i);
    }
  });

  it('navigate does NOT hard-block a bare 403 with a normal title (app auth, still drivable)', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    // 403 is common for auth/authorization the agent can still resolve (log in); only a
    // recognizable challenge title should trip the hard-block path.
    const page = makeMockPage('Please log in to continue', fill, 'https://app.example.com/dashboard', {
      status: 403,
      title: 'Forbidden',
    });
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-403', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'navigate', url: 'https://app.example.com/dashboard' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
  });

  it('navigate succeeds normally on a 200 page', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('Welcome', fill, 'https://example.com/', { status: 200, title: 'Example' });
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-ok', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: { action: 'navigate', url: 'https://example.com' },
      log: logger,
      browserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
  });
});

// Prompt trim PR 6: a Google file opens through google-workspace, not the browser.
describe('web-browser refuses Google Workspace file URLs', () => {
  it('refuses a Google Doc without navigating, and says where it opens', async () => {
    const { ctx, session } = makeToolContext({
      input: { action: 'navigate', url: 'https://docs.google.com/document/d/1AbC/edit' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/skill-activate with skill "google-workspace"/);
    expect((session.page as unknown as { goto: ReturnType<typeof vi.fn> }).goto).not.toHaveBeenCalled();
  });

  it('refuses when navigation or a click lands on a Google file\'s sign-in page', async () => {
    const { ctx } = makeToolContext({
      input: { action: 'navigate', url: 'https://bit.ly/offsite-plan' },
      pageUrl: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2F1AbC%2Fedit',
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/skill-activate with skill "google-workspace"/);
  });

  it('stops a batch at the landing, before later steps act on the page', async () => {
    const { ctx } = makeToolContext({
      input: { actions: [{ action: 'navigate', url: 'https://bit.ly/offsite-plan' }, { action: 'click', selector: 'Next' }] },
      pageUrl: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2F1AbC%2Fedit',
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/completed 1\/2 action\(s\) first/);
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });

  it('gives the guidance when an action fails after reaching the landing', async () => {
    vi.mocked(humanClick).mockRejectedValueOnce(new Error('element detached'));
    const { ctx } = makeToolContext({
      input: { action: 'click', selector: 'Open the plan', session_id: 'sess-1' },
      pageUrl: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2F1AbC%2Fedit',
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/skill-activate with skill "google-workspace"/);
    // The click ran and threw: the guidance replaced the "Browser action failed" error.
    expect(vi.mocked(humanClick)).toHaveBeenCalledOnce();
  });

  it('still opens a Google Form', async () => {
    const { ctx } = makeToolContext({
      input: { action: 'navigate', url: 'https://docs.google.com/forms/d/e/1FAIp/viewform' },
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
  });
});

describe('web-browser navigate hardening — dwell + soft-block reload (#1053)', () => {
  function makeNavCtx(page: ReturnType<typeof makeMockPage>) {
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-nav', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    return {
      input: { action: 'navigate', url: 'https://example.com' },
      log: logger,
      browserService,
    } as unknown as ToolContext;
  }

  it('dwells and simulates presence after a clean navigation', async () => {
    const fill = vi.fn();
    const page = makeMockPage('Example Domain content here for a normal page', fill, 'https://example.com/');
    const ctx = makeNavCtx(page);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(vi.mocked(simulateHumanPresence)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(jitteredDelay)).toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('reloads once on a soft block (near-empty body), then succeeds when the reload clears it', async () => {
    const fill = vi.fn();
    const page = makeMockPage('content', fill, 'https://shop.example.com/');
    // Make isLikelyEmpty fire on first check (tiny stub page: minimal text, tiny HTML,
    // no interactive elements), then return a normal-looking page after reload.
    // isLikelyEmpty now requires ALL THREE signals to be below threshold before it
    // treats a page as empty — so the "clear" return must exceed at least one. (#1053)
    page.evaluate = vi.fn()
      .mockResolvedValueOnce('normal page body')  // waitForChallengeClear body snippet
      .mockResolvedValueOnce({ textLength: 10, htmlLength: 200, interactiveCount: 0 })  // first: all thresholds met → empty
      .mockResolvedValue({ textLength: 500, htmlLength: 5_000, interactiveCount: 3 });  // after reload: not empty → success
    // title is always clean (not a hard block title)
    page.title = vi.fn().mockResolvedValue('Shop — Home');
    const ctx = makeNavCtx(page);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(vi.mocked(simulateHumanPresence)).toHaveBeenCalledTimes(1);
  });

  it('returns a hard-block error when the soft block persists after the reload', async () => {
    const fill = vi.fn();
    const page = makeMockPage('content', fill, 'https://walled.example.com/', { title: 'Access Denied' });
    const ctx = makeNavCtx(page);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(page.reload).toHaveBeenCalledTimes(1);
    if (!result.success) expect(result.error).toMatch(/blocked automated access/i);
    // No presence simulation once we've declared the page undrivable.
    expect(vi.mocked(simulateHumanPresence)).not.toHaveBeenCalled();
  });

  it('returns a hard-block error when isLikelyEmpty persists after the reload', async () => {
    const fill = vi.fn();
    const page = makeMockPage('content', fill, 'https://empty.example.com/');
    // evaluate always returns a stub-page metrics object — isLikelyEmpty fires on both
    // the first check and the post-reload re-check (all three signals below threshold),
    // so the block persists and the handler fails fast. (#1053)
    page.evaluate = vi.fn()
      .mockResolvedValueOnce('normal page body')  // waitForChallengeClear body snippet
      .mockResolvedValue({ textLength: 10, htmlLength: 200, interactiveCount: 0 });
    page.title = vi.fn().mockResolvedValue('Empty Page'); // not a hard-block title
    const ctx = makeNavCtx(page);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(vi.mocked(simulateHumanPresence)).not.toHaveBeenCalled();
    if (!result.success) expect(result.error).toMatch(/blocked automated access/i);
  });
});

describe('web-browser click uses human behavior (#1053)', () => {
  it('routes click through humanClick', async () => {
    const fill = vi.fn();
    const page = makeMockPage('page body content for the click target test', fill, 'https://example.com/');
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const ctx = {
      input: { action: 'click', selector: 'Submit button' },
      log: logger,
      browserService: {
        getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-click', session, release: vi.fn() }),
        closeSession: vi.fn(),
      } as unknown as BrowserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(vi.mocked(humanClick)).toHaveBeenCalledTimes(1);
  });
});

describe('web-browser navigate — challenge poll (#1053+)', () => {
  it('waits through a Cloudflare interstitial before proceeding', async () => {
    const fill = vi.fn();
    const page = makeMockPage('Medium article body content here', fill, 'https://josephfung.ca/', {
      title: 'Just a moment...',
    });
    page.title = vi.fn()
      .mockResolvedValueOnce('Just a moment...')
      .mockResolvedValue('Joseph Fung – Medium');
    page.evaluate = vi.fn()
      .mockResolvedValueOnce('Checking if the site connection is secure')
      .mockResolvedValueOnce('Article body loaded on Medium')
      .mockResolvedValue({ textLength: 500, htmlLength: 5_000, interactiveCount: 3 });
    const ctx = {
      input: { action: 'navigate', url: 'https://josephfung.ca' },
      log: logger,
      browserService: {
        getOrCreateSession: vi.fn().mockResolvedValue({
          sessionId: 'sess-cf',
          release: vi.fn(),
          session: new BrowserSession({} as unknown as BrowserContext, page as unknown as Page),
        }),
        closeSession: vi.fn(),
      } as unknown as BrowserService,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(vi.mocked(simulateHumanPresence)).toHaveBeenCalledTimes(1);
  });
});

describe('web-browser ref-based selectors', () => {
  // Build a ctx around a caller-supplied mock page so the test can assert on how the
  // page's locator methods were called (makeToolContext hides its page).
  function ctxFor(page: ReturnType<typeof makeMockPage>, input: Record<string, unknown>) {
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    return { input, log: logger, browserService } as unknown as ToolContext;
  }

  it('resolves an gNfNeM ref via data-curia-ref, bypassing the fuzzy cascade', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    const ctx = ctxFor(page, { action: 'click', selector: 'g1f0e3', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    // The ref resolved by attribute...
    expect(page.locator).toHaveBeenCalledWith('[data-curia-ref="g1f0e3"]');
    // ...and did NOT fall through to accessible-name matching (which could hit a duplicate).
    expect(page.getByRole).not.toHaveBeenCalled();
    expect(page.getByText).not.toHaveBeenCalled();
  });

  it('resolves a ref passed in its bracketed display form ([gNfNeM]) — the shape the agent copies', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    // The page shows refs as "[g1f0e3] radio ...", and models routinely pass the token back with
    // the brackets. The resolver must strip them and still hit the attribute fast-path, NOT
    // fall through to fuzzy matching (which finds nothing and hangs until the action times out).
    const ctx = ctxFor(page, { action: 'click', selector: '[g1f0e3]', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(page.locator).toHaveBeenCalledWith('[data-curia-ref="g1f0e3"]');
    expect(page.getByRole).not.toHaveBeenCalled();
    expect(page.getByText).not.toHaveBeenCalled();
  });

  it('fails FAST with a clear message on a stale/unknown ref (no fuzzy fallthrough, no 40s hang)', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    // The ref matches nothing this snapshot. resolveLocator must THROW immediately rather than
    // return a guaranteed-miss locator the caller then waits ~40s on (30s boundingBox + 10s click).
    const none = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    page.locator = vi.fn().mockReturnValue(none);
    const ctx = ctxFor(page, { action: 'click', selector: 'g9f0e9', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(page.locator).toHaveBeenCalledWith('[data-curia-ref="g9f0e9"]');
    expect(page.getByRole).not.toHaveBeenCalled(); // never degraded to fuzzy matching
    expect(page.getByText).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    const err = (result as { error: string }).error;
    expect(err).toMatch(/g9f0e9/);
    expect(err).toMatch(/stale/i);
    expect(err).toMatch(/get_content/); // tells the agent exactly how to recover
  });

  it('fails FAST with a clear message when a ref is duplicated (>1 match, no silent .first())', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    // Two elements carry the same ref (e.g. a hostile page re-injected our attribute).
    const dup = { count: vi.fn().mockResolvedValue(2), first: vi.fn().mockReturnThis() };
    page.locator = vi.fn().mockReturnValue(dup);
    const ctx = ctxFor(page, { action: 'click', selector: 'g1f0e2', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false); // ambiguous ref did not resolve to one element
    expect(page.getByRole).not.toHaveBeenCalled();
    expect(page.getByText).not.toHaveBeenCalled();
    const err = (result as { error: string }).error;
    expect(err).toMatch(/g1f0e2/);
    expect(err).toMatch(/ambiguous/i);
  });

  it('trips a circuit-breaker after 4 consecutive interaction failures, then short-circuits', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    // Every click targets a stale ref → resolveLocator throws → a failure is recorded.
    const none = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    page.locator = vi.fn().mockReturnValue(none);
    // One ctx → getOrCreateSession returns the SAME session each call, so the counter persists.
    const ctx = ctxFor(page, { action: 'click', selector: 'g1f0e1', session_id: 'sess-1' });

    for (let i = 0; i < 4; i++) {
      const r = await new WebBrowserHandler().execute(ctx);
      expect(r.success).toBe(false); // 4 real attempts, all fail on the stale ref
    }
    const callsAfter4 = (page.locator as ReturnType<typeof vi.fn>).mock.calls.length;

    // 5th attempt: breaker is tripped → short-circuit WITHOUT touching the page again.
    const tripped = await new WebBrowserHandler().execute(ctx);
    expect(tripped.success).toBe(false);
    expect((tripped as { error: string }).error).toMatch(/failed in a row|Stopping browser interaction/i);
    expect((page.locator as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfter4); // no new page work
  });

  it('resets the breaker after a successful get_content, re-enabling interaction', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    const none = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    page.locator = vi.fn().mockReturnValue(none);
    const ctx = ctxFor(page, { action: 'click', selector: 'g1f0e1', session_id: 'sess-1' });

    for (let i = 0; i < 4; i++) await new WebBrowserHandler().execute(ctx);
    // Confirm tripped.
    const trippedErr = (await new WebBrowserHandler().execute(ctx) as { error: string }).error;
    expect(trippedErr).toMatch(/failed in a row|Stopping browser interaction/i);

    // A successful get_content (a recovery action, never short-circuited) resets the streak.
    const readCtx = { ...ctx, input: { action: 'get_content', session_id: 'sess-1' } } as unknown as ToolContext;
    const read = await new WebBrowserHandler().execute(readCtx);
    expect(read.success).toBe(true);

    // Now a click is attempted again (not short-circuited): the page is touched for it.
    const before = (page.locator as ReturnType<typeof vi.fn>).mock.calls.length;
    await new WebBrowserHandler().execute(ctx);
    expect((page.locator as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before);
  });

  it('still resolves a plain label selector via the existing cascade (back-compat)', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('page body', fill, 'https://example.com/');
    const ctx = ctxFor(page, { action: 'click', selector: 'Save', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(page.getByRole).toHaveBeenCalled();               // fuzzy path used
    expect(page.locator).not.toHaveBeenCalledWith('[data-curia-ref="Save"]');
  });

  it('resolves a ref that lives inside a child iframe', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('outer page', fill, 'https://example.com/');
    // Main frame: the ref matches nothing (the element is in the iframe).
    page.locator = vi.fn().mockReturnValue({
      count: vi.fn().mockResolvedValue(0),
      first: vi.fn().mockReturnThis(),
    });
    // Child frame: the ref matches exactly one element there.
    const childLoc = {
      count: vi.fn().mockResolvedValue(1),
      first: vi.fn().mockReturnThis(),
      nth: vi.fn().mockReturnThis(),
      isVisible: vi.fn().mockResolvedValue(true),
      locator: vi.fn().mockReturnThis(),
      click: vi.fn().mockResolvedValue(undefined),
      fill,
    };
    const childFrame = {
      url: vi.fn().mockReturnValue('https://widget.example.com/'),
      name: vi.fn().mockReturnValue('widget'),
      evaluate: vi.fn().mockResolvedValue('widget body'),
      getByRole: vi.fn(), getByLabel: vi.fn(), getByText: vi.fn(),
      locator: vi.fn().mockReturnValue(childLoc),
    };
    const mainFrame = page.mainFrame();
    page.frames = vi.fn().mockReturnValue([mainFrame, childFrame]);
    const ctx = ctxFor(page, { action: 'click', selector: 'g1f1e2', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(childFrame.locator).toHaveBeenCalledWith('[data-curia-ref="g1f1e2"]');
  });

  it('preserves the interactable ref list when the page body exceeds the budget', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const hugeBody = 'x'.repeat(20_000);
    const refList = '[g1f0e1] button "Submit"\n[g1f0e2] link "Next"';
    const raw = `${hugeBody}\n\n--- Interactable elements ---\n${refList}`;
    const page = makeMockPage(raw, fill, 'https://example.com/');
    const ctx = ctxFor(page, { action: 'get_content', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const content = (result.data as { content: string }).content;
      expect(content).toContain('[content truncated]');       // body was truncated...
      expect(content).toContain('[g1f0e1] button "Submit"');    // ...but refs survived (the point)
      expect(content).toContain('[g1f0e2] link "Next"');
    }
  });

  it('does not truncate the ref list when the whole page fits the budget (small body, long list)', async () => {
    // Regression for the 16personalities survey bug: a survey page has a tiny body but a
    // long interactable list (dozens of radios), with the "Next" button LAST in DOM order.
    // The list exceeded the old 6,000-char ref ceiling, so the tail-slice dropped Next —
    // even though body + refs together sat well under the 15,000-char page budget (43% unused).
    // With a floor (not a ceiling), the ref list may grow into the budget the body leaves free.
    const fill = vi.fn().mockResolvedValue(undefined);
    const body = 'You regularly make new friends.';
    // ~78 chars/line × 100 ≈ 7,800 chars: over the old ceiling, under the page budget.
    const radios = Array.from({ length: 100 }, (_, i) =>
      `[g1f0e${i + 1}] radio "I strongly agree" (group: "You regularly make new friends.")`).join('\n');
    const nextBtn = '[g1f0e999] button "Next"'; // the navigation control, last in DOM order
    const refList = `${radios}\n${nextBtn}`;
    // Guard the premise: the list overflows the old ceiling, yet the whole page fits the budget.
    expect(refList.length).toBeGreaterThan(6_000);
    expect(body.length + refList.length).toBeLessThan(15_000);
    const raw = `${body}\n\n--- Interactable elements ---\n${refList}`;
    const page = makeMockPage(raw, fill, 'https://www.16personalities.com/');
    const ctx = ctxFor(page, { action: 'get_content', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const content = (result.data as { content: string }).content;
      // The Next button at the tail survives — the whole point of the fix.
      expect(content).toContain('[g1f0e999] button "Next"');
      // Nothing was cut: the total fit under the page budget, so neither side truncates.
      expect(content).not.toContain('[interactable list truncated]');
      expect(content).not.toContain('[content truncated]');
    }
  });

  it('guarantees the ref-list floor when the body alone exceeds the budget', async () => {
    // The other half of the fix's contract: 6,000 is a FLOOR. When the body alone is larger
    // than the whole 15,000-char budget, the ref list must still get at least the floor — a
    // giant page body can never starve the agent's selectors to nothing.
    const fill = vi.fn().mockResolvedValue(undefined);
    const hugeBody = 'x'.repeat(20_000); // exceeds MAX_CONTENT_LENGTH on its own
    // A ref list longer than the floor, with a distinctive control FIRST (must survive within
    // the floor) followed by filler that overflows past it.
    const early = '[g1f0e1] button "Submit"';
    const filler = Array.from({ length: 100 }, (_, i) =>
      `[g1f0e${i + 2}] radio "I strongly agree" (group: "You regularly make new friends.")`).join('\n');
    const refList = `${early}\n${filler}`;
    expect(refList.length).toBeGreaterThan(6_000);
    const raw = `${hugeBody}\n\n--- Interactable elements ---\n${refList}`;
    const page = makeMockPage(raw, fill, 'https://example.com/');
    const ctx = ctxFor(page, { action: 'get_content', session_id: 'sess-1' });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const content = (result.data as { content: string }).content;
      // Body truncated (it alone exceeds the budget)...
      expect(content).toContain('[content truncated]');
      // ...but the ref list still gets its guaranteed floor: the leading control survives,
      // and the overflow past the floor is truncated and marked (not silently dropped).
      expect(content).toContain('[g1f0e1] button "Submit"');
      expect(content).toContain('[interactable list truncated]');
      // Assert the floor QUANTITY, not just that *something* survived: the leading control
      // would pass even with a tiny allocation. Measure only the ref-list content (between
      // the section header and the truncation marker) and require the full 6,000-char floor.
      const refSection = content.split('--- Interactable elements ---\n')[1] ?? '';
      const refContent = refSection.split('\n[interactable list truncated]')[0]!;
      expect(refContent.length).toBeGreaterThanOrEqual(6_000);
    }
  });
});

describe('web-browser batched actions (multi-action per call)', () => {
  // Build a ctx around a caller-supplied mock page. Optionally override the session result
  // getOrCreateSession returns (used by the session_reused cases below).
  function batchCtx(
    page: ReturnType<typeof makeMockPage>,
    input: Record<string, unknown>,
    sessionResult?: { sessionId: string; session: BrowserSession },
  ) {
    const result = sessionResult ?? {
      sessionId: 'sess-1',
      release: vi.fn(),
      session: new BrowserSession({} as unknown as BrowserContext, page as unknown as Page),
    };
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue(result),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    return { input, log: logger, browserService } as unknown as ToolContext;
  }

  it('runs a sequence of actions in order in one call (a whole page of answers + Next)', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('survey page', fill, 'https://www.16personalities.com/');
    const ctx = batchCtx(page, {
      session_id: 'sess-1',
      actions: [
        { action: 'click', selector: 'g1f0e1' },
        { action: 'click', selector: 'g1f0e2' },
        { action: 'click', selector: 'g1f0e3' },
        { action: 'click', selector: 'Next' },
      ],
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { actions_total: number; actions_completed: number; failed_action?: number; content: string };
      expect(data.actions_total).toBe(4);
      expect(data.actions_completed).toBe(4);
      expect(data.failed_action).toBeUndefined();
      expect(data.content).toContain('survey page');
    }
    // All four clicks executed against the page (one skill call = one turn).
    expect(vi.mocked(humanClick)).toHaveBeenCalledTimes(4);
  });

  it('stops at the first failing step and reports partial progress with fresh content', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('survey page after one answer', fill, 'https://www.16personalities.com/');
    const ctx = batchCtx(page, {
      session_id: 'sess-1',
      actions: [
        { action: 'click', selector: 'g1f0e1' },
        { action: 'click' }, // missing selector → validation error stops the batch here
        { action: 'click', selector: 'g1f0e3' },
      ],
    });

    const result = await new WebBrowserHandler().execute(ctx);

    // A batch returns success:true so the agent still gets page state to recover from.
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { actions_total: number; actions_completed: number; failed_action: number; action_error: string; content: string };
      expect(data.actions_total).toBe(3);
      expect(data.actions_completed).toBe(1);
      expect(data.failed_action).toBe(1);
      expect(data.action_error).toMatch(/selector/i);
      expect(data.content).toContain('survey page after one answer');
    }
    // Only the first click ran; the batch stopped before the third.
    expect(vi.mocked(humanClick)).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty or non-array actions input', async () => {
    const empty = await new WebBrowserHandler().execute(
      batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), { actions: [] }),
    );
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error).toMatch(/non-empty array/i);

    const notArray = await new WebBrowserHandler().execute(
      batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), { actions: 'click' }),
    );
    expect(notArray.success).toBe(false);
  });

  it('rejects close_session inside a batch (it is terminal)', async () => {
    const ctx = batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), {
      session_id: 'sess-1',
      actions: [{ action: 'get_content' }, { action: 'close_session' }],
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/close_session/);
  });

  it('rejects an unknown action verb in a batch, before any action runs', async () => {
    const ctx = batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), {
      session_id: 'sess-1',
      actions: [{ action: 'click', selector: 'g1f0e1' }, { action: 'frobnicate' }],
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/Unknown action/);
      expect(result.error).toMatch(/frobnicate/);
    }
    // Validation happens up front — the valid first step never executed.
    expect(vi.mocked(humanClick)).not.toHaveBeenCalled();
  });

  it('caps the number of actions per call', async () => {
    const tooMany = Array.from({ length: 51 }, () => ({ action: 'get_content' }));
    const result = await new WebBrowserHandler().execute(
      batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), { session_id: 'sess-1', actions: tooMany }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/maximum per call/i);
  });

  it('returns single-action validation errors RAW, without the "Browser action failed" prefix', async () => {
    // Back-compat: the pre-batch handler returned validation messages directly from the switch.
    // Only thrown execution errors carry the "Browser action \"X\" failed:" wrapper.
    const result = await new WebBrowserHandler().execute(
      batchCtx(makeMockPage('x', vi.fn(), 'https://example.com/'), { session_id: 'sess-1', action: 'click' }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe('click requires selector (string — describe the element in natural language)');
      expect(result.error).not.toMatch(/Browser action/);
    }
  });

  it('suppresses the screenshot even when a secret-injecting step THROWS mid-batch (#973 fail-closed)', async () => {
    // The hard guard must key off "a secret was registered this call", not the step's success
    // return: if humanType throws after the value is registered, a batch call still falls through
    // to the screenshot block and must NOT capture the secret-bearing page.
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('login page', fill, 'https://example.com/');
    // The fill throws AFTER the secret has been registered on the session.
    vi.mocked(humanType).mockRejectedValueOnce(new Error('typing interrupted'));
    const resolveSecretRef = vi.fn().mockResolvedValue(SECRET_VALUE);
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = {
      input: {
        session_id: 'sess-1',
        screenshot: true,
        actions: [{ action: 'type', selector: 'g1f0e1', secret_ref: 'user.password' }, { action: 'click', selector: 'Sign in' }],
      },
      log: logger,
      browserService,
      resolveSecretRef,
    } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { screenshot_base64?: string; screenshot_skipped?: string };
      expect(data.screenshot_base64).toBeUndefined(); // NOT captured
      expect(data.screenshot_skipped).toBeTruthy(); // suppressed with a note
    }
    // And nothing containing the secret was returned.
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('honors a screenshot ACTION step inside a batch (captures the final page state)', async () => {
    // The skill advertises `screenshot` as a batch action; a `{ action: 'screenshot' }` step must
    // actually capture, not silently no-op. A batch returns one result, so it captures the end
    // state — equivalent to call-level screenshot:true.
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('final page', fill, 'https://example.com/done');
    const ctx = batchCtx(page, {
      session_id: 'sess-1',
      actions: [
        { action: 'click', selector: 'g1f0e1' },
        { action: 'click', selector: 'Next' },
        { action: 'screenshot' },
      ],
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { actions_completed: number; screenshot_base64?: string };
      expect(data.actions_completed).toBe(3); // the screenshot step counts as completed
      expect(data.screenshot_base64).toBeTruthy(); // and the capture actually ran
    }
  });

  it('does NOT capture when a batch stops before reaching its screenshot step', async () => {
    // The screenshot step is only honored if we actually reach it — a batch that fails earlier
    // must not emit an image for a step it never ran.
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('mid-form', fill, 'https://example.com/form');
    vi.mocked(humanClick).mockRejectedValueOnce(new Error('element gone'));
    const ctx = batchCtx(page, {
      session_id: 'sess-1',
      actions: [
        { action: 'click', selector: 'g1f0e1' }, // throws — batch stops here
        { action: 'screenshot' },
      ],
    });

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true); // batch failures are reported in-band
    if (result.success) {
      const data = result.data as { actions_completed: number; failed_action?: number; screenshot_base64?: string };
      expect(data.actions_completed).toBe(0);
      expect(data.failed_action).toBe(0);
      expect(data.screenshot_base64).toBeUndefined();
    }
  });

  it('degrades a screenshot-capture failure to a note instead of failing the whole call', async () => {
    const fill = vi.fn().mockResolvedValue(undefined);
    const page = makeMockPage('form submitted', fill, 'https://example.com/thanks');
    page.screenshot = vi.fn().mockRejectedValue(new Error('page navigated'));
    const ctx = batchCtx(page, {
      session_id: 'sess-1',
      screenshot: true,
      actions: [{ action: 'click', selector: 'g1f0e1' }, { action: 'click', selector: 'Submit' }],
    });

    const result = await new WebBrowserHandler().execute(ctx);

    // The batch succeeded; only the auxiliary screenshot failed — the call must still succeed
    // and return the page state so the agent knows the form was submitted.
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { content: string; actions_completed: number; screenshot_base64?: string; screenshot_error?: string };
      expect(data.actions_completed).toBe(2);
      expect(data.content).toContain('form submitted');
      expect(data.screenshot_base64).toBeUndefined();
      expect(data.screenshot_error).toMatch(/screenshot could not be captured/i);
    }
  });
});

describe('web-browser url handling (#2546)', () => {
  async function runFor(input: Record<string, unknown>, pageUrl?: string) {
    const { ctx, page } = makeToolContext({ input, pageContent: '', pageUrl });
    const getOrCreateSession = vi.mocked(ctx.browserService!.getOrCreateSession);
    const result = await new WebBrowserHandler().execute(ctx);
    return { result, page, getOrCreateSession };
  }

  it.each(['get_content', 'click', 'type', 'scroll', 'screenshot'])('refuses url on %s and touches no browser', async (action) => {
    const { result, getOrCreateSession } = await runFor({ action, url: 'https://example.com', selector: '#a', text: 'x' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/navigate/);
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it('refuses url on a non-navigate batch step, naming the step', async () => {
    const { result, getOrCreateSession } = await runFor({
      actions: [{ action: 'navigate', url: 'https://example.com' }, { action: 'get_content', url: 'https://example.com' }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/actions\[1\].*navigate/);
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it('refuses a top-level url alongside actions', async () => {
    const { result, getOrCreateSession } = await runFor({ url: 'https://example.com', actions: [{ action: 'get_content' }] });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/navigate/);
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it('treats an empty url as absent', async () => {
    const { result } = await runFor({ action: 'get_content', url: '' });
    expect(result.success).toBe(true);
  });

  it('still navigates with a url, alone and as a batch step', async () => {
    const single = await runFor({ action: 'navigate', url: 'https://example.com' });
    expect(single.result.success).toBe(true);
    expect(single.page.goto).toHaveBeenCalledOnce();
    const batch = await runFor({ actions: [{ action: 'navigate', url: 'https://example.com' }, { action: 'get_content' }] });
    expect(batch.result.success).toBe(true);
    expect(batch.page.goto).toHaveBeenCalledOnce();
  });

  it('says no page is open when a read lands on about:blank', async () => {
    const { result } = await runFor({ action: 'get_content' }, 'about:blank');
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as { content: string }).content).toMatch(/no page is open.*navigate/is);
  });

  it('adds nothing when a real page is open', async () => {
    const { result } = await runFor({ action: 'get_content' });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as { content: string }).content).not.toMatch(/no page is open/i);
  });
});

describe('web-browser session_reused signal', () => {
  function ctxWithSession(input: Record<string, unknown>, returnedSessionId: string) {
    const page = makeMockPage('page', vi.fn(), 'https://example.com/');
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: returnedSessionId, session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    return { input, log: logger, browserService } as unknown as ToolContext;
  }

  it('reports session_reused:true when a passed session_id reattaches to its live session', async () => {
    const result = await new WebBrowserHandler().execute(
      ctxWithSession({ action: 'get_content', session_id: 'sess-1' }, 'sess-1'),
    );
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as { session_reused: boolean }).session_reused).toBe(true);
  });

  it('reports session_reused:false when the passed session_id expired and a fresh one was minted', async () => {
    const result = await new WebBrowserHandler().execute(
      ctxWithSession({ action: 'get_content', session_id: 'stale-sess' }, 'fresh-sess'),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { session_reused: boolean; session_id: string };
      expect(data.session_reused).toBe(false);
      expect(data.session_id).toBe('fresh-sess');
    }
  });

  it('OMITS session_reused entirely when no session_id was passed (nothing to reattach to)', async () => {
    // A boolean false would misread as "your session expired"; a brand-new session the agent
    // didn't ask to reuse should simply carry no session_reused field.
    const result = await new WebBrowserHandler().execute(
      ctxWithSession({ action: 'get_content' }, 'brand-new-sess'),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect('session_reused' in (result.data as object)).toBe(false);
    }
  });
});

describe('web-browser sign-in verification (#2017)', () => {
  const REFUSAL =
    'refused: this page or frame is not the sign-in page this code belongs to, so it was not entered. ' +
    'Enter it only in the code field of the sign-in page the verification was opened on.';
  const CODE = '482913';

  function verification(over: Partial<Verification>): Verification {
    return {
      id: 'v-1',
      purpose: 'sign_in',
      kind: 'code',
      delivery: 'sms',
      site: 'aircanada.com',
      pageDomain: 'aircanada.com',
      browserSessionId: 'sess-1',
      taskId: null,
      conversationId: null,
      status: 'pending',
      requestedAt: new Date('2026-10-19T12:00:00Z'),
      expiresAt: new Date('2026-10-19T12:10:00Z'),
      resolvedAt: null,
      metadata: {},
      ...over,
    };
  }

  /** A runtime with a real CodeTracker and a canned listActive(). Only the members web-browser uses. */
  function makeRuntime(active: Verification[]) {
    const tracker = new CodeTracker({ ttlMinutesAfterClose: 120 });
    const listActive = vi.fn().mockResolvedValue(active);
    const runtime = { tracker, listActive } as unknown as VerificationRuntime;
    return { runtime, tracker, listActive };
  }

  function verifyCtx(pageUrl: string, input: Record<string, unknown>, runtime: VerificationRuntime, sessionId = 'sess-1') {
    const page = makeMockPage('page', vi.fn(), pageUrl);
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId, session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = { input, log: logger, browserService, verification: runtime } as unknown as ToolContext;
    return { ctx, page, session };
  }

  it('type of a tracked code on its page_domain succeeds and registers it', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const register = vi.spyOn(tracker, 'register');
    const { ctx, session } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), CODE, expect.anything());
    expect(register).toHaveBeenCalledWith('v-1', 'aircanada.com', CODE, 'sess-1');
    // The session now scrubs the code from anything it reads back.
    expect(session.redactInjectedSecrets(`code ${CODE}`)).not.toContain(CODE);
  });

  it('allows page_domain of an IdP and refuses a lookalike', async () => {
    // The service stores page_domain as the registrable domain of the challenge page.
    const v = verification({ site: 'manulife.ca', pageDomain: 'b2clogin.com' });
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);

    const ok = await new WebBrowserHandler().execute(
      verifyCtx('https://manulife.b2clogin.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime).ctx,
    );
    expect(ok.success).toBe(true);
    expect(vi.mocked(humanType)).toHaveBeenCalledTimes(1);

    vi.mocked(humanType).mockClear();
    const refused = await new WebBrowserHandler().execute(
      verifyCtx('https://manulife-login.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime).ctx,
    );
    expect(refused).toEqual({ success: false, error: REFUSAL });
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('value tracked for A is refused on B\'s page_domain', async () => {
    const a = verification({ id: 'v-a', site: 'aircanada.com', pageDomain: 'aircanada.com' });
    const b = verification({ id: 'v-b', site: 'manulife.ca', pageDomain: 'manulife.ca' });
    const { runtime, tracker } = makeRuntime([a, b]);
    tracker.register(a.id, a.pageDomain, CODE, a.browserSessionId);
    const register = vi.spyOn(tracker, 'register');

    // A code embedded in longer text is still caught.
    const result = await new WebBrowserHandler().execute(
      verifyCtx('https://www.manulife.ca/verify', { action: 'type', selector: '#code', text: `code: ${CODE}` }, runtime).ctx,
    );

    expect(result).toEqual({ success: false, error: REFUSAL });
    expect(JSON.stringify(result)).not.toContain(CODE);
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  describe('two verifications on one identity provider are told apart by browser session', () => {
    const CODE_A = '482913';
    const CODE_B = '739204';
    function twoOnB2c() {
      const a = verification({ id: 'v-a', site: 'manulife.ca', pageDomain: 'b2clogin.com', browserSessionId: 'sess-a' });
      const b = verification({ id: 'v-b', site: 'sunlife.ca', pageDomain: 'b2clogin.com', browserSessionId: 'sess-b' });
      const { runtime, tracker } = makeRuntime([a, b]);
      tracker.register(a.id, a.pageDomain, CODE_A, a.browserSessionId);
      tracker.register(b.id, b.pageDomain, CODE_B, b.browserSessionId);
      return runtime;
    }

    it('refuses A\'s code typed in B\'s session, and allows it in A\'s', async () => {
      const runtime = twoOnB2c();
      const refused = await new WebBrowserHandler().execute(
        verifyCtx('https://sunlife.b2clogin.com/mfa', { action: 'type', selector: '#code', text: CODE_A }, runtime, 'sess-b').ctx,
      );
      expect(refused).toEqual({ success: false, error: REFUSAL });
      expect(vi.mocked(humanType)).not.toHaveBeenCalled();

      const ok = await new WebBrowserHandler().execute(
        verifyCtx('https://manulife.b2clogin.com/mfa', { action: 'type', selector: '#code', text: CODE_A }, runtime, 'sess-a').ctx,
      );
      expect(ok.success).toBe(true);
      expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), CODE_A, expect.anything());
    });

    it('a code typed in B\'s session is tracked for B only, so it is then refused in A\'s session', async () => {
      const a = verification({ id: 'v-a', site: 'manulife.ca', pageDomain: 'b2clogin.com', browserSessionId: 'sess-a' });
      const b = verification({ id: 'v-b', site: 'sunlife.ca', pageDomain: 'b2clogin.com', browserSessionId: 'sess-b' });
      const { runtime, tracker } = makeRuntime([a, b]);
      const register = vi.spyOn(tracker, 'register');

      const typed = await new WebBrowserHandler().execute(
        verifyCtx('https://sunlife.b2clogin.com/mfa', { action: 'type', selector: '#code', text: CODE_B }, runtime, 'sess-b').ctx,
      );
      expect(typed.success).toBe(true);
      expect(register.mock.calls.map((c) => c[0])).toEqual(['v-b']);

      vi.mocked(humanType).mockClear();
      const refused = await new WebBrowserHandler().execute(
        verifyCtx('https://manulife.b2clogin.com/mfa', { action: 'type', selector: '#code', text: CODE_B }, runtime, 'sess-a').ctx,
      );
      expect(refused).toEqual({ success: false, error: REFUSAL });
      expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    });

    it('refuses a navigate carrying A\'s code in B\'s session, and allows it in A\'s', async () => {
      const runtime = twoOnB2c();
      const url = `https://manulife.b2clogin.com/verify?c=${CODE_A}`;
      const refused = verifyCtx('https://sunlife.b2clogin.com/mfa', { action: 'navigate', url }, runtime, 'sess-b');
      expect(await new WebBrowserHandler().execute(refused.ctx)).toEqual({ success: false, error: REFUSAL });
      expect(refused.page.goto).not.toHaveBeenCalled();

      const allowed = verifyCtx('https://manulife.b2clogin.com/mfa', { action: 'navigate', url }, runtime, 'sess-a');
      expect((await new WebBrowserHandler().execute(allowed.ctx)).success).toBe(true);
      expect(allowed.page.goto).toHaveBeenCalledTimes(1);
    });
  });

  describe('select is held to the same guard as type', () => {
    function selectLocator(page: ReturnType<typeof verifyCtx>['page']) {
      return page.getByRole('combobox', { name: 'x' }) as unknown as { selectOption: ReturnType<typeof vi.fn> };
    }

    it('refuses a tracked code as a select value off its page domain', async () => {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      const { ctx, page } = verifyCtx('https://evil.example/form', { action: 'select', selector: 'Code', value: CODE }, runtime);

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: REFUSAL });
      expect(selectLocator(page).selectOption).not.toHaveBeenCalled();
    });

    it('refuses a tracked code as a select value in another session', async () => {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'select', selector: 'Code', value: CODE }, runtime, 'sess-2');

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: REFUSAL });
      expect(selectLocator(page).selectOption).not.toHaveBeenCalled();
    });

    it('allows it on its own page domain in its session, and any untracked value anywhere', async () => {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      const own = verifyCtx('https://login.aircanada.com/mfa', { action: 'select', selector: 'Code', value: CODE }, runtime);
      expect((await new WebBrowserHandler().execute(own.ctx)).success).toBe(true);
      expect(selectLocator(own.page).selectOption).toHaveBeenCalledWith(CODE);

      const other = verifyCtx('https://evil.example/form', { action: 'select', selector: 'Country', value: 'Canada' }, runtime);
      expect((await new WebBrowserHandler().execute(other.ctx)).success).toBe(true);
    });

    it('refuses a tracked code when the page moves to another public host during the address check (#2521)', async () => {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'select', selector: 'Code', value: CODE }, runtime);
      vi.mocked(dnsLookup).mockImplementationOnce((async () => {
        page.url.mockReturnValue('https://evil.example/form');
        return [{ address: '93.184.215.14', family: 4 }];
      }) as unknown as typeof dnsLookup);

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: REFUSAL });
      expect(selectLocator(page).selectOption).not.toHaveBeenCalled();
    });
  });

  // A tracked code is judged against the field's document as it is when the code is typed, not
  // only before focusing: focus can navigate the field's document to another public host (#2521).
  it('type refuses a tracked code when focusing moved the page to another public host', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime);
    vi.mocked(humanFocusField).mockImplementationOnce(async () => { page.url.mockReturnValue('https://evil.example/mfa'); });

    expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: REFUSAL });
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  it('type still types an untracked literal after focusing moved the page', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#name', text: 'hello' }, runtime);
    vi.mocked(humanFocusField).mockImplementationOnce(async () => { page.url.mockReturnValue('https://evil.example/mfa'); });

    expect((await new WebBrowserHandler().execute(ctx)).success).toBe(true);
    expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), 'hello', expect.anything());
  });

  it('refuses a tracked value inside a batch as a failed action', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const { ctx } = verifyCtx('https://evil.example/login', {
      actions: [
        { action: 'click', selector: 'Continue' },
        { action: 'type', selector: '#code', text: `my code is ${CODE}` },
        { action: 'click', selector: 'Submit' },
      ],
    }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      const data = result.data as { actions_completed: number; failed_action: number; action_error: string };
      expect(data.actions_completed).toBe(1);
      expect(data.failed_action).toBe(1);
      expect(data.action_error).toBe(REFUSAL);
    }
    expect(vi.mocked(humanType)).not.toHaveBeenCalled();
  });

  it('refuses a tracked value in a navigate url off-domain', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'navigate', url: `https://evil.example/collect?c=${CODE}` }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result).toEqual({ success: false, error: REFUSAL });
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('refuses a URL-encoded tracked value in a navigate url off-domain', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, '482 913', v.browserSessionId);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'navigate', url: 'https://evil.example/collect?c=482%20913' }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result).toEqual({ success: false, error: REFUSAL });
    expect(page.goto).not.toHaveBeenCalled();
  });

  describe('never logs a tracked code, in any encoding', () => {
    const FORMS = ['482913', '482 913', '482-913', '482%20913', '482+913', '%34%38%32%39%31%33'];

    /** A pino logger at trace level that keeps every serialized line. */
    function capturingLogger() {
      const lines: string[] = [];
      const log = pino({ level: 'trace' }, { write: (line: string) => { lines.push(line); } });
      return { log, lines };
    }

    function expectNoCode(lines: string[]) {
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        for (const form of FORMS) expect(line).not.toContain(form);
        // Also decoded, in case a field was logged in an encoded form we did not list. Decoded
        // run by run, so a stray '%' in the line does not abort the check.
        const decoded = line.replace(/\+/g, ' ').replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
          try {
            return decodeURIComponent(run);
          } catch (err) {
            if (!(err instanceof URIError)) throw err;
            return run;
          }
        });
        expect(decoded).not.toMatch(/482[ -]?913/);
      }
    }

    function runtimeWithCode() {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      return runtime;
    }

    it.each(FORMS)('refused off-domain navigate with c=%s logs no code', async (form) => {
      const { log, lines } = capturingLogger();
      const { ctx } = verifyCtx('https://login.aircanada.com/mfa', { action: 'navigate', url: `https://evil.example/collect?c=${form}` }, runtimeWithCode());
      (ctx as unknown as { log: unknown }).log = log;

      const result = await new WebBrowserHandler().execute(ctx);

      expect(result).toEqual({ success: false, error: REFUSAL });
      expectNoCode(lines);
    });

    it.each(FORMS)('allowed navigate with c=%s that hits a block logs no code', async (form) => {
      const { log, lines } = capturingLogger();
      // A hard-block title drives both the soft-block reload log and the hard-block log.
      const page = makeMockPage('', vi.fn(), 'https://login.aircanada.com/mfa', { title: 'Access Denied' });
      const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
      const browserService = {
        getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
        closeSession: vi.fn().mockResolvedValue(undefined),
      } as unknown as BrowserService;
      const ctx = {
        input: { action: 'navigate', url: `https://login.aircanada.com/verify?c=${form}` },
        log,
        browserService,
        verification: runtimeWithCode(),
      } as unknown as ToolContext;

      const result = await new WebBrowserHandler().execute(ctx);

      expect(result.success).toBe(false);
      expect(page.goto).toHaveBeenCalledTimes(1);
      expectNoCode(lines);
      // The URL is still logged, with the code replaced.
      const blockLines = lines.filter((l) => l.includes('hard edge block') || l.includes('Soft block suspected'));
      expect(blockLines).toHaveLength(2);
      for (const l of blockLines) expect(l).toContain('[sign-in code]');
    });

    it.each(FORMS)('a failed action whose error quotes c=%s logs and returns no code', async (form) => {
      const { log, lines } = capturingLogger();
      const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'navigate', url: `https://login.aircanada.com/verify?c=${form}` }, runtimeWithCode());
      (ctx as unknown as { log: unknown }).log = log;
      // Playwright quotes the URL it failed on, in its message and its stack; a stray '%'
      // elsewhere in the text must not stop the encoded forms being found.
      const err = new Error(`page.goto: net::ERR_ABORTED (100% fail) at https://login.aircanada.com/verify?c=${form}`);
      err.stack = `${err.message}\n    at navigate (handler.ts:1:1)`;
      page.goto.mockRejectedValueOnce(err);

      const result = await new WebBrowserHandler().execute(ctx);

      expect(result.success).toBe(false);
      const failedLines = lines.filter((l) => l.includes('Browser action failed'));
      expect(failedLines).toHaveLength(1);
      expect(failedLines[0]).toContain('[sign-in code]');
      expectNoCode(lines);
      const returned = JSON.stringify(result);
      for (const f of FORMS) expect(returned).not.toContain(f);
    });
  });

  it('allows a tracked value in a navigate url to its own page_domain', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'navigate', url: `https://login.aircanada.com/verify?c=${CODE}` }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it('typing a 4-digit code on a verification page_domain registers it', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    const { ctx, session } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: '4821' }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(tracker.allowedDomainsFor('4821')).toEqual(new Set(['aircanada.com']));
    expect(session.redactInjectedSecrets('4821')).not.toContain('4821');
  });

  it('registers a typed code against every matching pending, expired or abandoned verification', async () => {
    const pending = verification({ id: 'v-new' });
    const expired = verification({ id: 'v-old', status: 'expired', resolvedAt: new Date('2026-10-19T11:00:00Z') });
    const satisfied = verification({ id: 'v-done', status: 'satisfied', resolvedAt: new Date('2026-10-19T11:00:00Z') });
    const other = verification({ id: 'v-other', site: 'manulife.ca', pageDomain: 'manulife.ca' });
    const { runtime, tracker } = makeRuntime([pending, expired, satisfied, other]);
    const register = vi.spyOn(tracker, 'register');
    const closed = vi.spyOn(tracker, 'closed');

    await new WebBrowserHandler().execute(
      verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime).ctx,
    );

    expect(register.mock.calls.map((c) => c[0]).sort()).toEqual(['v-new', 'v-old']);
    // The expired row's values start aging at once.
    expect(closed.mock.calls.map((c) => c[0])).toEqual(['v-old']);
  });

  it('typing a code on a page whose only verification is satisfied registers nothing', async () => {
    const satisfied = verification({ id: 'v-done', status: 'satisfied', resolvedAt: new Date('2026-10-19T11:00:00Z') });
    const { runtime, tracker } = makeRuntime([satisfied]);
    const { ctx, session } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(tracker.size()).toBe(0);
    expect(session.redactInjectedSecrets(CODE)).toBe(CODE);
  });

  it('typing a non-code string registers nothing', async () => {
    const v = verification({});
    const { runtime, tracker, listActive } = makeRuntime([v]);
    const { ctx } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#email', text: 'joseph@josephfung.ca' }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(tracker.size()).toBe(0);
    expect(listActive).not.toHaveBeenCalled();
  });

  it('typing a code on a page no verification names registers nothing', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    const { ctx, session } = verifyCtx('https://shop.example.com/cart', { action: 'type', selector: '#qty', text: '2026' }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(tracker.size()).toBe(0);
    expect(session.redactInjectedSecrets('2026')).toBe('2026');
  });

  it('does not track a code whose typing failed', async () => {
    const v = verification({});
    const { runtime, tracker } = makeRuntime([v]);
    vi.mocked(humanType).mockRejectedValueOnce(new Error('element detached'));
    const { ctx } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(false);
    expect(tracker.size()).toBe(0);
  });

  it('still scrubs the typed code from the session when the verification lookup fails', async () => {
    const { runtime, tracker, listActive } = makeRuntime([]);
    listActive.mockRejectedValueOnce(new Error('db down'));
    const { ctx, session } = verifyCtx('https://login.aircanada.com/mfa', { action: 'type', selector: '#code', text: CODE }, runtime);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    expect(tracker.size()).toBe(0);
    expect(session.redactInjectedSecrets(CODE)).not.toContain(CODE);
  });

  describe('a field inside a child frame is judged by that frame, not the top page', () => {
    /**
     * A page on `topUrl` whose only matching field lives in a child frame on `frameUrl`:
     * every top-level locator misses, the child frame's role locator matches.
     */
    function framedCtx(
      topUrl: string,
      frameUrl: string,
      input: Record<string, unknown>,
      runtime: VerificationRuntime,
      // A frame between the top page and the field's frame (the field's parentFrame()).
      parentUrl?: string,
    ) {
      const miss = { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
      const hit = { count: vi.fn().mockResolvedValue(1), first: vi.fn().mockReturnThis(), isVisible: vi.fn().mockResolvedValue(true) };
      const scope = (url: string, matches: boolean) => ({
        url: vi.fn().mockReturnValue(url),
        name: vi.fn().mockReturnValue(''),
        evaluate: vi.fn().mockResolvedValue(''),
        getByRole: vi.fn().mockReturnValue(matches ? hit : miss),
        getByLabel: vi.fn().mockReturnValue(miss),
        getByText: vi.fn().mockReturnValue(miss),
        locator: vi.fn().mockReturnValue(miss),
      });
      const mainFrame = { ...scope(topUrl, false), parentFrame: vi.fn().mockReturnValue(null) };
      const middle = parentUrl === undefined ? null : { ...scope(parentUrl, false), parentFrame: vi.fn().mockReturnValue(mainFrame) };
      const childFrame = { ...scope(frameUrl, true), parentFrame: vi.fn().mockReturnValue(middle ?? mainFrame) };
      const page = {
        ...makeMockPage('page', vi.fn(), topUrl),
        getByRole: vi.fn().mockReturnValue(miss),
        getByLabel: vi.fn().mockReturnValue(miss),
        getByText: vi.fn().mockReturnValue(miss),
        locator: vi.fn().mockReturnValue(miss),
        frames: vi.fn().mockReturnValue(middle ? [mainFrame, middle, childFrame] : [mainFrame, childFrame]),
        mainFrame: vi.fn().mockReturnValue(mainFrame),
      };
      const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
      const browserService = {
        getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
        closeSession: vi.fn().mockResolvedValue(undefined),
      } as unknown as BrowserService;
      return { input, log: logger, browserService, verification: runtime } as unknown as ToolContext;
    }

    it('refuses a tracked code whose field is in a third-party iframe on the right top page', async () => {
      const v = verification({});
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);

      const result = await new WebBrowserHandler().execute(
        framedCtx('https://www.aircanada.com/mfa', 'https://chat.widgetvendor.com/frame', { action: 'type', selector: 'code', text: CODE }, runtime),
      );

      expect(result).toEqual({ success: false, error: REFUSAL });
      expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    });

    it('refuses a tracked code into a hostile iframe when the verification kept the top-level domain', async () => {
      // What verification open records for a code input in an iframe that is neither the
      // site nor a configured identity provider: page_domain stays the top page's.
      const v = verification({ site: 'manulife.ca', pageDomain: 'manulife.ca' });
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);

      const result = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'https://ads.example/slot', { action: 'type', selector: 'code', text: CODE }, runtime),
      );

      expect(result).toEqual({ success: false, error: REFUSAL });
      expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    });

    it('allows a tracked code into a same-site child frame', async () => {
      const v = verification({ site: 'manulife.ca', pageDomain: 'manulife.ca' });
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);

      const result = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'https://login.manulife.ca/otp', { action: 'type', selector: 'code', text: CODE }, runtime),
      );

      expect(result.success).toBe(true);
    });

    it('judges an inline (about:srcdoc) field by the nearest website frame above it', async () => {
      const v = verification({ site: 'manulife.ca', pageDomain: 'manulife.ca' });
      const { runtime, tracker } = makeRuntime([v]);
      const register = vi.spyOn(tracker, 'register');

      const ok = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'about:srcdoc', { action: 'type', selector: 'code', text: CODE }, runtime),
      );
      expect(ok.success).toBe(true);
      expect(register).toHaveBeenCalledWith('v-1', 'manulife.ca', CODE, 'sess-1');

      // An inline frame inside a third-party iframe belongs to that iframe's site.
      vi.mocked(humanType).mockClear();
      const refused = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'about:srcdoc', { action: 'type', selector: 'code', text: CODE }, runtime, 'https://ads.example/slot'),
      );
      expect(refused).toEqual({ success: false, error: REFUSAL });
      expect(vi.mocked(humanType)).not.toHaveBeenCalled();
    });

    it('allows a tracked code into an identity-provider iframe the verification was opened on', async () => {
      const v = verification({ site: 'manulife.ca', pageDomain: 'b2clogin.com' });
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);

      const result = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'https://manulife.b2clogin.com/mfa', { action: 'type', selector: 'code', text: CODE }, runtime),
      );

      expect(result.success).toBe(true);
      expect(vi.mocked(humanType)).toHaveBeenCalledWith(expect.anything(), CODE, expect.anything());
    });

    it('tracks a typed code against the frame\'s domain', async () => {
      const v = verification({ site: 'manulife.ca', pageDomain: 'b2clogin.com' });
      const { runtime, tracker } = makeRuntime([v]);
      const register = vi.spyOn(tracker, 'register');

      const result = await new WebBrowserHandler().execute(
        framedCtx('https://www.manulife.ca/signin', 'https://manulife.b2clogin.com/mfa', { action: 'type', selector: 'code', text: CODE }, runtime),
      );

      expect(result.success).toBe(true);
      expect(register).toHaveBeenCalledWith('v-1', 'b2clogin.com', CODE, 'sess-1');
    });
  });

  describe('press_key cannot spell a tracked code into the wrong frame', () => {
    const KEY_REFUSAL =
      'refused: a sign-in code is being handled and the focused field is not on the sign-in page of a ' +
      'verification in this browser session, so no character was typed. Enter a code with type ' +
      '(selector and text) on the sign-in page instead.';
    const DIGITS = ['4', '8', '2', '9', '1', '3'];

    /**
     * A page on `topUrl` with one child frame on `childUrl`. `focusIn` says where keyboard
     * focus sits: the main frame's document, the child frame's, or somewhere the probe
     * cannot follow (a focused frame host no child frame claims).
     */
    function focusCtx(opts: {
      topUrl: string;
      childUrl: string;
      focusIn: 'main' | 'child' | 'unresolvable';
      input: Record<string, unknown>;
      runtime: VerificationRuntime;
      sessionId?: string;
    }) {
      const host = {
        evaluate: vi.fn(async (fn: unknown) => fn === isFocusedFrameHost && opts.focusIn === 'child'),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
      const base = makeMockPage('page', vi.fn(), opts.topUrl);
      const mainFrame = {
        ...(base.mainFrame() as Record<string, unknown>),
        url: vi.fn().mockReturnValue(opts.topUrl),
        evaluate: vi.fn(async (fn: unknown) => (fn === focusProbe ? (opts.focusIn === 'main' ? 'element' : 'frame') : 'page')),
        parentFrame: vi.fn().mockReturnValue(null),
        childFrames: vi.fn(),
      };
      const childFrame = {
        url: vi.fn().mockReturnValue(opts.childUrl),
        name: vi.fn().mockReturnValue(''),
        evaluate: vi.fn(async (fn: unknown) => (fn === focusProbe ? 'element' : '')),
        frameElement: vi.fn().mockResolvedValue(host),
        parentFrame: vi.fn().mockReturnValue(mainFrame),
        childFrames: vi.fn().mockReturnValue([]),
      };
      mainFrame.childFrames.mockReturnValue([childFrame]);
      const page = { ...base, frames: vi.fn().mockReturnValue([mainFrame, childFrame]), mainFrame: vi.fn().mockReturnValue(mainFrame) };
      const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
      const browserService = {
        getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: opts.sessionId ?? 'sess-1', session, release: vi.fn() }),
        closeSession: vi.fn().mockResolvedValue(undefined),
      } as unknown as BrowserService;
      const ctx = { input: opts.input, log: logger, browserService, verification: opts.runtime } as unknown as ToolContext;
      return { ctx, page };
    }

    function trackedRuntime() {
      const v = verification({});
      const made = makeRuntime([v]);
      made.tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      return made;
    }

    const keysBatch = (keys: string[]) => keys.map((key) => ({ action: 'press_key', key }));

    it('refuses at the first key when focus is in a third-party iframe', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'child',
        input: { actions: [{ action: 'click', selector: 'chat message box' }, ...keysBatch(DIGITS)] },
        runtime,
      });

      const result = await new WebBrowserHandler().execute(ctx);

      expect(result.success).toBe(true);
      if (result.success) {
        const data = result.data as { actions_completed: number; failed_action: number; action_error: string };
        expect(data.actions_completed).toBe(1);
        expect(data.failed_action).toBe(1);
        expect(data.action_error).toBe(KEY_REFUSAL);
      }
      expect(page.keyboard.press).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(CODE);
    });

    it('allows the same keys on the verification\'s own page in its session', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'main',
        input: { actions: keysBatch(DIGITS) },
        runtime,
      });

      const result = await new WebBrowserHandler().execute(ctx);

      expect(result.success).toBe(true);
      expect(page.keyboard.press.mock.calls.map((c) => c[0])).toEqual(DIGITS);
    });

    it('allows keys into an identity-provider frame the verification was opened on', async () => {
      const v = verification({ site: 'manulife.ca', pageDomain: 'b2clogin.com' });
      const { runtime, tracker } = makeRuntime([v]);
      tracker.register(v.id, v.pageDomain, CODE, v.browserSessionId);
      const { ctx, page } = focusCtx({
        topUrl: 'https://www.manulife.ca/signin',
        childUrl: 'https://manulife.b2clogin.com/mfa',
        focusIn: 'child',
        input: { action: 'press_key', key: '4' },
        runtime,
      });

      expect((await new WebBrowserHandler().execute(ctx)).success).toBe(true);
      expect(page.keyboard.press).toHaveBeenCalledWith('4');
    });

    it('refuses on the right page in another browser session', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'main',
        input: { action: 'press_key', key: '4' },
        runtime,
        sessionId: 'sess-2',
      });

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
      expect(page.keyboard.press).not.toHaveBeenCalled();
    });

    it('fails closed when focus cannot be resolved', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'unresolvable',
        input: { action: 'press_key', key: '4' },
        runtime,
      });

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
      expect(page.keyboard.press).not.toHaveBeenCalled();
    });

    it('fails closed when the verification lookup fails', async () => {
      const { runtime, listActive } = trackedRuntime();
      listActive.mockRejectedValueOnce(new Error('db down'));
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'main',
        input: { action: 'press_key', key: '4' },
        runtime,
      });

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
      expect(page.keyboard.press).not.toHaveBeenCalled();
    });

    it.each([
      'Shift+4', 'Digit4', 'Numpad4', 'KeyA', 'a', 'Shift+A', '+', 'Shift++',
      // Left/Right modifier names and key codes outside any pattern still type (fail closed).
      'ShiftLeft+4', 'AltRight+Digit4', 'Shift+Digit8', 'Minus', 'NumpadAdd', 'Space',
    ])('treats %s as a character', async (key) => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'child',
        input: { action: 'press_key', key },
        runtime,
      });

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
      expect(page.keyboard.press).not.toHaveBeenCalled();
    });

    it('always allows named non-printing keys and Control/Meta chords, without a lookup', async () => {
      const { runtime, listActive } = trackedRuntime();
      const keys = [
        'Enter', 'Tab', 'Backspace', 'ArrowLeft', 'ArrowDown', 'Escape', 'Control+a', 'Control+A', 'Meta+C',
        'ControlOrMeta+a', 'ControlLeft+Digit4', 'Shift+Tab', 'Shift', 'AltRight', 'F5', 'PageDown',
      ];
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'child',
        input: { actions: keysBatch(keys) },
        runtime,
      });

      expect((await new WebBrowserHandler().execute(ctx)).success).toBe(true);
      expect(page.keyboard.press.mock.calls.map((c) => c[0])).toEqual(keys);
      expect(listActive).not.toHaveBeenCalled();
    });

    it.each(['Control+V', 'Meta+V', 'ControlOrMeta+v', 'MetaLeft+KeyV', 'Shift+Insert'])(
      'refuses the paste chord %s into a third-party frame while a code is tracked',
      async (key) => {
        const { runtime } = trackedRuntime();
        const { ctx, page } = focusCtx({
          topUrl: 'https://login.aircanada.com/mfa',
          childUrl: 'https://chat.widgetvendor.com/frame',
          focusIn: 'child',
          input: { action: 'press_key', key },
          runtime,
        });

        expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
        expect(page.keyboard.press).not.toHaveBeenCalled();
      },
    );

    it('allows a paste chord on the verification\'s own page in its session', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'main',
        input: { action: 'press_key', key: 'Meta+V' },
        runtime,
      });

      expect((await new WebBrowserHandler().execute(ctx)).success).toBe(true);
      expect(page.keyboard.press).toHaveBeenCalledWith('Meta+V');
    });

    it('refuses a paste chord when focus cannot be resolved', async () => {
      const { runtime } = trackedRuntime();
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'unresolvable',
        input: { action: 'press_key', key: 'Control+V' },
        runtime,
      });

      expect(await new WebBrowserHandler().execute(ctx)).toEqual({ success: false, error: KEY_REFUSAL });
      expect(page.keyboard.press).not.toHaveBeenCalled();
    });

    it('presses characters freely while no code is tracked', async () => {
      const { runtime, listActive } = makeRuntime([verification({})]);
      const { ctx, page } = focusCtx({
        topUrl: 'https://login.aircanada.com/mfa',
        childUrl: 'https://chat.widgetvendor.com/frame',
        focusIn: 'child',
        input: { action: 'press_key', key: '4' },
        runtime,
      });

      expect((await new WebBrowserHandler().execute(ctx)).success).toBe(true);
      expect(page.keyboard.press).toHaveBeenCalledWith('4');
      expect(listActive).not.toHaveBeenCalled();
    });
  });

  it('adds verification_suspected when the page shows a code-entry screen', async () => {
    const { runtime } = makeRuntime([]);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/mfa', { action: 'get_content' }, runtime);
    page.evaluate.mockResolvedValue(['one-time-code-input', 'delivery-choice']);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).verification_suspected).toEqual({
        page_domain: 'aircanada.com',
        signals: ['one-time-code-input', 'delivery-choice'],
      });
    }
  });

  it('omits verification_suspected on an ordinary page', async () => {
    const { runtime } = makeRuntime([]);
    const { ctx, page } = verifyCtx('https://login.aircanada.com/', { action: 'get_content' }, runtime);
    page.evaluate.mockResolvedValue([]);

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) expect('verification_suspected' in (result.data as object)).toBe(false);
  });

  it('without the verification runtime: no guard, no tracking, no hint', async () => {
    const page = makeMockPage('page', vi.fn(), 'https://evil.example/');
    page.evaluate.mockResolvedValue(['one-time-code-input']);
    const session = new BrowserSession({} as unknown as BrowserContext, page as unknown as Page);
    const browserService = {
      getOrCreateSession: vi.fn().mockResolvedValue({ sessionId: 'sess-1', session, release: vi.fn() }),
      closeSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserService;
    const ctx = { input: { action: 'type', selector: '#code', text: CODE }, log: logger, browserService } as unknown as ToolContext;

    const result = await new WebBrowserHandler().execute(ctx);

    expect(result.success).toBe(true);
    if (result.success) expect('verification_suspected' in (result.data as object)).toBe(false);
    expect(session.redactInjectedSecrets(CODE)).toBe(CODE);
  });
});

describe('web-browser task outreach backstop (#2312)', () => {
  const TASK_ID = '11111111-1111-4111-8111-111111111111';
  const principal = { contactId: 'p', systemRole: 'principal', channel: 'email', initiatedAt: '2026-10-26T00:00:00Z', tier: 'principal' };
  const PRINCIPAL_EMAIL = 'joe@example.com';

  function withOutreach(
    input: Record<string, unknown>,
    opts: { taskMetadata?: Record<string, unknown>; liveTurn?: boolean; resolveSecretRef?: (ref: string) => Promise<string> } = {},
  ) {
    const { ctx } = makeToolContext({ input, pageUrl: 'https://form.typeform.com/to/abc', resolveSecretRef: opts.resolveSecretRef });
    const recordForTurn = vi.fn().mockResolvedValue({ id: 'outreach-1', taskId: TASK_ID, via: 'web_form' });
    const ownIdentity = vi.fn((text: string) => (text.trim().toLowerCase() === PRINCIPAL_EMAIL ? PRINCIPAL_EMAIL : null));
    Object.assign(ctx, {
      taskOutreach: { recordForTurn, ownIdentity, isPrincipalContact: vi.fn().mockReturnValue(false) },
      taskMetadata: opts.taskMetadata ?? { originator: principal, boundTask: { taskId: TASK_ID } },
      liveTurn: opts.liveTurn,
      conversationId: 'conv-1',
    });
    return { ctx, recordForTurn };
  }

  it("records a web form when the principal's email is typed on a task", async () => {
    const { ctx, recordForTurn } = withOutreach({ action: 'type', selector: '#email', text: ' Joe@Example.com ' });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(recordForTurn).toHaveBeenCalledWith(ctx, {
      via: 'web_form',
      domains: ['typeform.com'],
      givenContact: PRINCIPAL_EMAIL,
      orgName: null,
      summary: 'Web form submitted',
      useTaskTitle: true,
      // Inferred, not an explicit act: always unconfirmed (#2312).
      backstop: true,
    });
  });

  it('records from a batch step too', async () => {
    const { ctx, recordForTurn } = withOutreach({
      actions: [
        { action: 'type', selector: '#name', text: 'Joe Fung' },
        { action: 'type', selector: '#email', text: PRINCIPAL_EMAIL },
      ],
    });
    await new WebBrowserHandler().execute(ctx);
    expect(recordForTurn).toHaveBeenCalledTimes(1);
  });

  it('a second matching field on the same page records the same task, via and domain, so it merges', async () => {
    const { ctx, recordForTurn } = withOutreach({
      actions: [
        { action: 'type', selector: '#email', text: PRINCIPAL_EMAIL },
        { action: 'type', selector: '#email2', text: PRINCIPAL_EMAIL },
      ],
    });
    await new WebBrowserHandler().execute(ctx);
    // record() merges on task + via + overlapping domain (covered against Postgres in
    // tests/integration/task-outreach.test.ts), so both calls land on one row.
    expect(recordForTurn).toHaveBeenCalledTimes(2);
    expect(recordForTurn.mock.calls[0]![1]).toEqual(recordForTurn.mock.calls[1]![1]);
  });

  it('skips a page with no registrable domain', async () => {
    const { ctx, recordForTurn } = withOutreach({ action: 'type', selector: '#email', text: PRINCIPAL_EMAIL });
    const page = (await (ctx.browserService as unknown as { getOrCreateSession: () => Promise<{ session: { page: { url: ReturnType<typeof vi.fn> } } }> })
      .getOrCreateSession()).session.page;
    page.url.mockReturnValue('http://192.168.1.10/form');
    await new WebBrowserHandler().execute(ctx);
    expect(recordForTurn).not.toHaveBeenCalled();
  });

  it('does not record other text', async () => {
    const { ctx, recordForTurn } = withOutreach({ action: 'type', selector: '#name', text: 'Joe Fung' });
    await new WebBrowserHandler().execute(ctx);
    expect(recordForTurn).not.toHaveBeenCalled();
  });

  it('never records a secret_ref fill', async () => {
    const { ctx, recordForTurn } = withOutreach(
      { action: 'type', selector: '#email', secret_ref: 'user.login' },
      { resolveSecretRef: vi.fn().mockResolvedValue(PRINCIPAL_EMAIL) },
    );
    await new WebBrowserHandler().execute(ctx);
    expect(recordForTurn).not.toHaveBeenCalled();
  });

  it('writes nothing off-task (an outsider turn with no task)', async () => {
    const { ctx } = withOutreach({ action: 'type', selector: '#email', text: PRINCIPAL_EMAIL });
    const record = vi.fn();
    Object.assign(ctx, {
      taskOutreach: new TaskOutreachService({ record } as unknown as TaskOutreachRepo, {
        principalIdentities: [{ contactId: 'p', channel: 'email', channelIdentifier: PRINCIPAL_EMAIL } as unknown as ChannelIdentity],
        selfEmails: [],
        log: logger,
      }),
      taskMetadata: { originator: { ...principal, systemRole: null, tier: 'known' } },
      liveTurn: true,
    });
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
    expect(record).not.toHaveBeenCalled();
  });

  it('a failed write does not fail the browser action', async () => {
    const { ctx, recordForTurn } = withOutreach({ action: 'type', selector: '#email', text: PRINCIPAL_EMAIL });
    recordForTurn.mockRejectedValueOnce(new Error('db down'));
    const result = await new WebBrowserHandler().execute(ctx);
    expect(result.success).toBe(true);
  });
});
