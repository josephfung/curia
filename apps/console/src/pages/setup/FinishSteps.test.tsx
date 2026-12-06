// @vitest-environment happy-dom
// The last Setup step (#2360): "Not right now" asks first, in words that depend on who Curia
// is set up for (design §3); Start's refusals each say what to do.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Checklist } from './setup-steps.js';
import type { MessagingRoute, SetupFor } from './setup-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, search }: { children: ReactNode; to: string; search?: { channel?: string } }) => (
    <a href={search?.channel ? `${to}?channel=${search.channel}` : to}>{children}</a>
  ),
}));

const { ApplyStep, StartStep } = await import('./FinishSteps.js');

const READY: Checklist = { setupFor: 'self', tasks: [], setupComplete: true, missing: [] };

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function render(setupFor: SetupFor, route: MessagingRoute = 'app'): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<StartStep checklist={{ ...READY, setupFor }} principal="Dana" setupFor={setupFor} route={route} onRefresh={async () => {}} />);
  });
}

async function clickButton(label: string): Promise<void> {
  const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label)!;
  await act(async () => { button.click(); });
  await act(async () => { await (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise((r) => setTimeout(r, 0))); });
}

const SYSTEM = {
  system: { version: '1', nodeVersion: '26', timezone: 'UTC', bootedAt: '2026-11-21T00:00:00.000Z', models: { defaultTier: 'standard', tiers: [] } },
};

/** Setup completes; GET /api/system and POST /api/onboarding/start answer as given. */
function stubStart(start: (body: unknown) => { status: number; body: unknown }, system = { status: 200, body: SYSTEM as unknown }): unknown[] {
  const startBodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const json = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    if (path === '/api/setup/complete') return json({ status: 200, body: { inSetup: false } });
    if (path === '/api/system') return json(system);
    if (path === '/api/identity') return json({ status: 200, body: { configured: true, identity: { assistant: { name: 'Sam Curia' } } } });
    if (path === '/api/onboarding/start') {
      const body: unknown = JSON.parse(String(init?.body));
      startBodies.push(body);
      return json(start(body));
    }
    return json({ status: 404, body: { error: 'unexpected' } });
  }));
  return startBodies;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('StartStep — Not right now', () => {
  it('asks first, in the words for someone setting Curia up for themselves', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await render('self');
    await clickButton('Not right now');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Onboarding is where Curia learns how you like to work. It’s required before Curia acts for you. You can start it any time from the dashboard.');
    // Nothing is finished until the confirmation.
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks first, in the words for someone setting Curia up for their principal', async () => {
    vi.stubGlobal('fetch', vi.fn());
    await render('other');
    await clickButton('Not right now');
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'Onboarding is Dana’s first conversation with Curia. It’s required before Curia acts for them. Start it from the dashboard when they’re ready. Curia won’t contact them until you do.',
    );
  });

  it('asks “Skip onboarding for now?” with Go back and Skip onboarding, spaced apart (#2888)', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      return new Response(JSON.stringify({ status: 409 }), { status: 409, headers: { 'content-type': 'application/json' } });
    }));
    await render('other');
    await clickButton('Not right now');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Skip onboarding for now?');
    // Both buttons sit in one actions row, which the stylesheet spaces (.modal-actions gap).
    const actions = dialog.querySelector('.modal-footer .modal-actions')!;
    expect(Array.from(actions.querySelectorAll('button')).map((b) => b.textContent)).toEqual(['Go back', 'Skip onboarding']);
    await clickButton('Skip onboarding');
    expect(calls).toEqual(['/api/setup/complete']);
  });

  it('Go back closes the dialog without finishing Setup', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await render('self');
    await clickButton('Not right now');
    await clickButton('Go back');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('StartStep — Start onboarding', () => {
  it('route_unreachable points at Channels and the principal’s contact, not the Setup page', async () => {
    stubStart(() => ({ status: 409, body: { ok: false, code: 'route_unreachable' } }));
    await render('other', 'signal');
    await clickButton('Start onboarding');
    const alert = host!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(
      'Curia can’t reach Dana on Signal yet. Check that the Signal channel is on in Channels and that Dana’s Signal details are on their contact.',
    );
    expect(Array.from(alert.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual(['/channels?channel=signal', '/contacts']);
  });

  it('confirm_working_principal asks with the signals, then starts once confirmed', async () => {
    const bodies = stubStart((body) => (body as { confirmWorkingPrincipal: boolean }).confirmWorkingPrincipal
      ? { status: 200, body: { ok: true, taskId: 't1', invitation: null, restartScheduled: false } }
      : { status: 409, body: { ok: false, code: 'confirm_working_principal', signals: ['email_triage_enabled'] } });
    await render('other', 'signal');
    await clickButton('Start onboarding');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Email triage is already on.');
    // The same spaced actions row as the skip dialog (#2888).
    expect(Array.from(dialog.querySelectorAll('.modal-footer .modal-actions button')).map((b) => b.textContent)).toEqual(['Cancel', 'Start onboarding']);
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Start onboarding')!;
    await act(async () => { confirm.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(bodies).toEqual([{ confirmWorkingPrincipal: false }, { confirmWorkingPrincipal: true }]);
    // Start only hands the greeting over, so the line says it is on its way, by the chosen name (#2863).
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host!.textContent).toContain('Sam is saying hello on Signal. It can take a few minutes to arrive.');
    expect(host!.textContent).not.toContain('has said hello');
  });

  it('starts even when the server’s start time can’t be read, and says a restart can’t be watched', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubStart(() => ({ status: 200, body: { ok: true, taskId: 't1', invitation: null, restartScheduled: true } }), { status: 500, body: { error: 'boom' } });
    await render('other', 'signal');
    await clickButton('Start onboarding');
    expect(host!.textContent).toContain('Onboarding started.');
    expect(host!.textContent).toContain('Give it a minute');
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it('keeps trying to read the assistant’s name after a 502, even when the restart state never changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let identityReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/api/setup/complete') return json(200, { inSetup: false });
      // Start time unreadable, so the restart stays 'unknown' and never reaches 'back'.
      if (path === '/api/system') return json(500, { error: 'boom' });
      if (path === '/api/identity') {
        identityReads += 1;
        return identityReads === 1 ? json(502, { error: 'bad gateway' }) : json(200, { configured: true, identity: { assistant: { name: 'Sam Curia' } } });
      }
      if (path === '/api/onboarding/start') return json(200, { ok: true, taskId: 't1', invitation: null, restartScheduled: true });
      return json(404, { error: 'unexpected' });
    }));
    await render('other', 'signal');
    await clickButton('Start onboarding');
    expect(host!.textContent).toContain('Curia is saying hello on Signal.');
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(host!.textContent).toContain('Sam is saying hello on Signal.');
    expect(identityReads).toBe(2);
    logged.mockRestore();
  });

  it('still reads the assistant’s name when Curia returns after the listed retries are used up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let identityReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/api/setup/complete') return json(200, { inSetup: false });
      if (path === '/api/system') return json(500, { error: 'boom' });
      if (path === '/api/identity') {
        identityReads += 1;
        // The first six reads (the first try and all five retries) get a 502.
        return identityReads <= 6 ? json(502, { error: 'bad gateway' }) : json(200, { configured: true, identity: { assistant: { name: 'Sam Curia' } } });
      }
      if (path === '/api/onboarding/start') return json(200, { ok: true, taskId: 't1', invitation: null, restartScheduled: true });
      return json(404, { error: 'unexpected' });
    }));
    await render('other', 'signal');
    await clickButton('Start onboarding');
    await act(async () => { await vi.advanceTimersByTimeAsync(61000); });
    expect(identityReads).toBe(6);
    expect(host!.textContent).toContain('Curia is saying hello on Signal.');
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(host!.textContent).toContain('Sam is saying hello on Signal.');
    logged.mockRestore();
  });

  it('started_invitation_unaudited reads as started, with the Devices hint', async () => {
    stubStart(() => ({ status: 500, body: { code: 'started_invitation_unaudited', error: 'x', taskId: 't1', restartScheduled: false } }));
    await render('other', 'app');
    await clickButton('Start onboarding');
    expect(host!.textContent).toContain('Onboarding started.');
    const alert = host!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Create a new invitation link from Devices.');
    expect(alert.querySelector('a')?.getAttribute('href')).toBe('/system/devices');
  });

  it('start_in_progress reads like already_started', async () => {
    stubStart(() => ({ status: 409, body: { ok: false, code: 'start_in_progress' } }));
    await render('other', 'signal');
    await clickButton('Start onboarding');
    expect(host!.textContent).toContain('Onboarding has already started.');
  });
});

describe('ApplyStep — the restart (#2863)', () => {
  const booted = (at: string) => new Response(JSON.stringify({ system: { ...SYSTEM.system, bootedAt: at } }), { status: 200, headers: { 'content-type': 'application/json' } });
  const gateway = () => new Response('', { status: 502 });
  const OLD = SYSTEM.system.bootedAt;
  const NEW = '2026-11-21T00:05:00.000Z';

  async function renderApply(checklist: Checklist, opts: { slowAfterMs?: number } = {}): Promise<{ onSaved: ReturnType<typeof vi.fn> }> {
    const onSaved = vi.fn(async () => true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ApplyStep checklist={checklist} onSaved={onSaved} onContinue={() => {}} pollIntervalMs={5} slowAfterMs={opts.slowAfterMs ?? 10_000} />);
    });
    return { onSaved };
  }

  // Fake timers: the polls and the ceiling run on a clock the test moves, not on sleeps.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });

  async function settle(ms: number): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  /** The first GET /api/system is the read before restarting (old start time); the rest are polls. */
  function systemReads(poll: () => Response): () => Response {
    let first = true;
    return () => { if (first) { first = false; return booted(OLD); } return poll(); };
  }

  it('reads a 502 from the restart request as restarting, rides out 502 polls, and resumes by itself', async () => {
    const polls: Response[] = [gateway(), gateway(), booted(NEW)];
    const read = systemReads(() => polls.shift() ?? booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return gateway();
      return read();
    }));
    const { onSaved } = await renderApply({ ...READY, setupComplete: false });
    await clickButton('Apply and restart');
    expect(host!.textContent).toContain('Restarting…');
    expect(host!.textContent).not.toContain('502');
    await settle(60);
    expect(host!.textContent).toContain('Restarted. Every step was checked again.');
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('keeps waiting past the usual ceiling, saying it’s slow, instead of failing', async () => {
    let back = false;
    const read = systemReads(() => (back ? booted(NEW) : gateway()));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    await renderApply({ ...READY, setupComplete: false }, { slowAfterMs: 20 });
    await clickButton('Apply and restart');
    await settle(60);
    expect(host!.textContent).toContain('taking longer than usual');
    expect(host!.querySelector('[role="alert"]')).toBeNull();
    back = true;
    await settle(30);
    expect(host!.textContent).toContain('Restarted. Every step was checked again.');
  });

  it('after the restart, lists each required step still open with its reason', async () => {
    const read = systemReads(() => booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    const tasks = [
      { id: 'voice', label: 'Voice', optional: false, status: 'pending' as const, detail: 'The speech service isn’t reachable.', credential_how_to: null, docs_url: null },
      { id: 'web_research', label: 'Search', optional: true, status: 'pending' as const, detail: 'x', credential_how_to: null, docs_url: null },
    ];
    await renderApply({ setupFor: 'self', tasks, setupComplete: false, missing: ['voice'] });
    await clickButton('Apply and restart');
    await settle(30);
    expect(host!.textContent).toContain('Voice: The speech service isn’t reachable.');
    expect(host!.textContent).not.toContain('Search:');
  });

  it('says the checks are running until onSaved resolves, and lists a channel still starting', async () => {
    const read = systemReads(() => booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    const tasks = [
      { id: 'messaging', label: 'Messaging', optional: false, status: 'pending' as const, restart_required: true as const, detail: 'Signal is saved and starts after the restart.', credential_how_to: null, docs_url: null },
      { id: 'voice', label: 'Voice', optional: false, status: 'pending' as const, detail: 'The speech service isn’t reachable.', credential_how_to: null, docs_url: null },
    ];
    let finish: () => void = () => {};
    const onSaved = vi.fn(() => new Promise<boolean>((resolve) => { finish = () => resolve(true); }));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ApplyStep checklist={{ setupFor: 'self', tasks, setupComplete: false, missing: ['messaging', 'voice'] }} onSaved={onSaved} onContinue={() => {}} pollIntervalMs={5} slowAfterMs={10_000} />);
    });
    await clickButton('Apply and restart');
    await settle(30);
    expect(host!.textContent).toContain('Checking every step again');
    expect(host!.textContent).not.toContain('Every step was checked again.');
    expect(host!.textContent).not.toContain('Still to do');
    expect(Array.from(host!.querySelectorAll('button')).find((b) => b.textContent === 'Checking…')?.disabled).toBe(true);
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
    expect(host!.textContent).toContain('Restarted. Every step was checked again.');
    expect(host!.textContent).toContain('Voice: The speech service isn’t reachable.');
    expect(host!.textContent).toContain('Messaging: Signal is saved and starts after the restart.');
  });

  it('a checklist read that never settles ends in “Check again”, and the retry has the same deadline', async () => {
    const read = systemReads(() => booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    const onSaved = vi.fn(() => new Promise<boolean>(() => {}));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ApplyStep checklist={{ ...READY, setupComplete: false }} onSaved={onSaved} onContinue={() => {}} pollIntervalMs={5} slowAfterMs={10_000} />);
    });
    await clickButton('Apply and restart');
    await settle(30);
    expect(host!.textContent).toContain('Checking…');
    await settle(15_000);
    expect(host!.textContent).toContain('couldn’t be read');
    await clickButton('Check again');
    expect(host!.textContent).toContain('Checking…');
    await settle(15_000);
    expect(host!.textContent).toContain('couldn’t be read');
  });

  it('keeps listing a restart-flagged step that has another blocker, such as a missing number', async () => {
    const read = systemReads(() => booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    const tasks = [
      { id: 'messaging', label: 'Messaging', optional: false, status: 'pending' as const, restart_required: true as const, detail: 'Add Dana’s Signal number.', credential_how_to: null, docs_url: null },
    ];
    await renderApply({ setupFor: 'self', tasks, setupComplete: false, missing: ['messaging'] });
    await clickButton('Apply and restart');
    await settle(30);
    expect(host!.textContent).toContain('Messaging: Add Dana’s Signal number.');
  });

  it('does not say the steps were checked when the checklist could not be read, and checks again on request', async () => {
    const read = systemReads(() => booted(NEW));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
      return read();
    }));
    const onSaved = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ApplyStep checklist={{ ...READY, setupComplete: false }} onSaved={onSaved} onContinue={() => {}} pollIntervalMs={5} slowAfterMs={10_000} />);
    });
    await clickButton('Apply and restart');
    await settle(30);
    expect(host!.textContent).toContain('couldn’t be read');
    expect(host!.textContent).not.toContain('Every step was checked again.');
    await clickButton('Check again');
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(host!.textContent).toContain('Restarted. Every step was checked again.');
  });
});

describe('ApplyStep — when the restart never happens (#2863)', () => {
  const booted = (at: string) => new Response(JSON.stringify({ system: { ...SYSTEM.system, bootedAt: at } }), { status: 200, headers: { 'content-type': 'application/json' } });

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });

  async function renderApply(slowAfterMs: number): Promise<void> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ApplyStep checklist={{ ...READY, setupComplete: false }} onSaved={async () => true} onContinue={() => {}} pollIntervalMs={5} slowAfterMs={slowAfterMs} />);
    });
  }

  it('fails once the ceiling passes while Curia answers with the old start time, so the button works again', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (path: string) => (path === '/api/system/restart' ? new Response('', { status: 502 }) : booted(SYSTEM.system.bootedAt))));
    await renderApply(20);
    await clickButton('Apply and restart');
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('Curia is answering but didn’t restart. Try again.');
    const button = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent === 'Apply and restart');
    expect(button?.disabled).toBe(false);
    logged.mockRestore();
  });

  it('past the ceiling, a non-gateway HTTP error ends the wait with its status instead of polling forever', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/system/restart') return new Response('', { status: 502 });
      return reads++ === 0 ? booted(SYSTEM.system.bootedAt) : new Response('{}', { status: 500 });
    }));
    await renderApply(20);
    await clickButton('Apply and restart');
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain('HTTP 500');
    logged.mockRestore();
  });

  it('passes a refusal other than a gateway error through, instead of “not answering”', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Session expired' }), { status: 401, headers: { 'content-type': 'application/json' } })));
    await renderApply(10_000);
    await clickButton('Apply and restart');
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('Session expired');
  });
});
