// @vitest-environment happy-dom
// The Messaging step (#2358): an arrow-key pick saves and the page refreshes without taking
// the keyboard focus away, and picks either side of a visit to another step save in order
// (CodeRabbit on #2688).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EmailStep, GoogleWorkspaceStep, MessagingStep, SignInStep, VoiceStep, speechChoice, speechSaveError } from './ChannelSteps.js';
import type { ChecklistTask } from './setup-steps.js';
import type { MessagingRoute, SetupFields } from './setup-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fields = (messagingRoute: MessagingRoute | null): SetupFields => ({ setupFor: 'other', operatorName: null, operatorEmail: null, messagingRoute, voiceRoute: 'app' });

/** One test's mount: its own host and root, so a late render from one test can't reach another. */
interface Page { host: HTMLDivElement; root: Root | null }
const pages: Page[] = [];

function newPage(): Page {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const page = { host, root: null };
  pages.push(page);
  return page;
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function radio(page: Page, title: string): HTMLElement {
  const g = page.host.querySelector('[role="radiogroup"][aria-label="Messaging route"]')!;
  return Array.from(g.querySelectorAll('[role="radio"]')).find((r) => r.textContent?.startsWith(title)) as HTMLElement;
}

async function mount(page: Page, route: MessagingRoute | null, onSaved: () => Promise<void>): Promise<void> {
  await act(async () => { show(page, route, onSaved); });
  await settle();
}

/** Renders the step into the page, inside whatever act is running (the page's refresh runs within a click's). */
function show(page: Page, route: MessagingRoute | null, onSaved: () => Promise<void>): void {
  page.root ??= createRoot(page.host);
  page.root.render(<MessagingStep key="messaging" task={undefined} principal="Dana" fields={fields(route)} contactId={null} onSaved={onSaved} onContinue={() => {}} />);
}

afterEach(() => {
  for (const page of pages.splice(0)) {
    act(() => page.root?.unmount());
    page.host.remove();
  }
  vi.unstubAllGlobals();
});

describe('speech choice', () => {
  it('follows the resolved providers, and checks nothing when neither side resolved', () => {
    expect(speechChoice({ stt: 'deepgram', tts: 'cartesia' })).toBe('cloud');
    expect(speechChoice({ stt: 'local', tts: 'local' })).toBe('local');
    // Nothing saved: a checked radio would look set up while voice still needs a choice.
    expect(speechChoice({ stt: null, tts: null })).toBeNull();
    expect(speechChoice(null)).toBeNull();
  });

  it('names which side of the speech choice failed to save', () => {
    expect(speechSaveError(false)).toMatch(/confirm that speech to text/);
    expect(speechSaveError(true)).toMatch(/confirm that text to speech/);
  });
});

describe('MessagingStep', () => {
  it('keeps the focus on the picked route through the refresh after its save, so the arrows keep working', async () => {
    let stored: MessagingRoute | null = 'app';
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/setup/state' && init?.method === 'PUT') {
        stored = (JSON.parse(String(init.body)) as { messagingRoute: MessagingRoute }).messagingRoute;
        return json(200, { setup: fields(stored) });
      }
      return json(404, { error: 'not in this test' });
    }));
    // The page's refresh: re-render the step with the stored fields, as SetupPage does. Off
    // once the test ends, so a late one doesn't mount into the next test.
    const page = newPage();
    let done = false;
    const refresh = async (): Promise<void> => { if (!done) show(page, stored, refresh); };
    await mount(page, 'app', refresh);
    radio(page, 'Curia app').focus();
    await act(async () => { radio(page, 'Curia app').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await settle();
    expect(stored).toBe('signal');
    expect(document.activeElement).toBe(radio(page, 'Signal'));
    await act(async () => { radio(page, 'Signal').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await settle();
    expect(stored).toBe('sms');
    expect(document.activeElement).toBe(radio(page, 'Text message (SMS)'));
    done = true;
  });

  it('a pick after coming back to the step waits for the slow save from before, and lands last', async () => {
    const saves: MessagingRoute[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/setup/state' && init?.method === 'PUT') {
        const route = (JSON.parse(String(init.body)) as { messagingRoute: MessagingRoute }).messagingRoute;
        if (route === 'signal') await gate;
        saves.push(route);
        return json(200, { setup: fields(route) });
      }
      return json(404, { error: 'not in this test' });
    }));
    const noop = async (): Promise<void> => {};
    const before = newPage();
    await mount(before, 'app', noop);
    await act(async () => { radio(before, 'Signal').click(); });
    // Another step opens (this one unmounts), then this one again; SMS is picked.
    act(() => before.root!.unmount());
    before.root = null;
    const after = newPage();
    await mount(after, 'app', noop);
    await act(async () => { radio(after, 'Text message (SMS)').click(); });
    await settle();
    expect(saves).toEqual([]);
    await act(async () => { release(); });
    await settle();
    expect(saves).toEqual(['signal', 'sms']);
  });
});

describe('VoiceStep status', () => {
  it("shows a done voice task's note before any route is picked (Bedrock)", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(404, { error: 'not in this test' })));
    const task: ChecklistTask = {
      id: 'voice', label: 'Voice', optional: false, status: 'done',
      detail: "Voice calls aren't available with Bedrock.", credential_how_to: null, docs_url: null,
    };
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={task} principal="Dana" fields={{ ...fields(null), voiceRoute: null }} contactId={null} onSaved={async () => {}} onContinue={() => {}} />);
    });
    await settle();
    expect(page.host.textContent).toContain("Voice calls aren't available with Bedrock.");
  });
});

describe('VoiceStep local speech', () => {
  it('offers on-server speech only, and saves it on Save and continue before turning voice on', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(200, { stt: null, tts: null });
      if (path.startsWith('/api/vault/secrets/') && init?.method === 'PUT') {
        calls.push(`${path.slice('/api/vault/secrets/'.length)}=${(JSON.parse(String(init.body)) as { value: string }).value}`);
        return json(200, {});
      }
      if (path.startsWith('/api/registry/channels') && init?.method !== 'POST') {
        return json(200, { channels: [{ name: 'voice', state: 'uninstalled', requiredResolvable: true }] });
      }
      if (init?.method === 'POST') { calls.push(path); return json(200, {}); }
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    expect(page.host.querySelector('[aria-label="Where speech runs"]')).toBeNull();
    expect(page.host.textContent).not.toMatch(/Deepgram|Cartesia|cloud/i);
    expect(calls).toEqual([]);
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(calls).toEqual([
      'channel.voice.stt_provider=local',
      'channel.voice.tts_provider=local',
      '/api/registry/channels/voice/install',
      '/api/registry/channels/voice/enable',
    ]);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('a click while the speech probe is still pending waits for it, then saves speech', async () => {
    const calls: string[] = [];
    let release: () => void = () => {};
    const probe = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/health') {
        await probe;
        return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      }
      if (path === '/api/speech/selection') return json(200, { stt: null, tts: null });
      if (path.startsWith('/api/vault/secrets/') && init?.method === 'PUT') {
        calls.push(path.slice('/api/vault/secrets/'.length));
        return json(200, {});
      }
      if (path.startsWith('/api/registry/channels') && init?.method !== 'POST') {
        return json(200, { channels: [{ name: 'voice', state: 'uninstalled', requiredResolvable: true }] });
      }
      if (init?.method === 'POST') { calls.push(path); return json(200, {}); }
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    expect(onContinue).not.toHaveBeenCalled();
    // Poll for the end of the save chain rather than sleeping a fixed time: a slow CI runner
    // took longer than 400ms and saw no saves yet.
    await act(async () => { release(); });
    for (let i = 0; i < 100 && onContinue.mock.calls.length === 0; i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    }
    // Exactly once: the probe settling re-registers the handle mid-flush, which must not save twice.
    expect(calls).toEqual([
      'channel.voice.stt_provider',
      'channel.voice.tts_provider',
      '/api/registry/channels/voice/install',
      '/api/registry/channels/voice/enable',
    ]);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('with no speech on this server, points to Settings and still continues', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      if (path === '/api/health') return json(200, { checks: { speech: 'skipped' } });
      if (path === '/api/speech/selection') return json(200, { stt: null, tts: null });
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    expect(page.host.textContent).toContain('Speech isn’t running on this server');
    expect(page.host.textContent).not.toMatch(/Deepgram|Cartesia/);
    expect(page.host.querySelector('input')).toBeNull();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(calls.some((p) => p.startsWith('/api/vault/') || p.startsWith('/api/registry/channels'))).toBe(false);
  });

  it('leaves an install on cloud speech as it is, and asks for no keys', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(200, { stt: 'deepgram', tts: 'cartesia' });
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    expect(page.host.textContent).toContain('Settings → Channels → Voice');
    expect(page.host.querySelector('input')).toBeNull();
    expect(page.host.querySelector('[aria-label="Spoken voice"]')).toBeNull();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(calls.some((p) => p.startsWith('/api/vault/'))).toBe(false);
  });

  it('keeps saved on-server speech while its container is down, and still turns voice on', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/health') return json(200, { checks: { speech: 'fail' }, details: { speech: { message: 'speech service unreachable' } } });
      if (path === '/api/speech/selection') return json(200, { stt: 'local', tts: 'local' });
      if (path.startsWith('/api/vault/')) { calls.push(path); return json(200, {}); }
      if (path.startsWith('/api/registry/channels') && init?.method !== 'POST') {
        return json(200, { channels: [{ name: 'voice', state: 'uninstalled', requiredResolvable: true }] });
      }
      if (init?.method === 'POST') { calls.push(path); return json(200, {}); }
      return json(404, { error: 'not in this test' });
    }));
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={() => {}} />);
    });
    await settle();
    expect(page.host.textContent).toContain("The speech service isn't reachable yet.");
    expect(page.host.textContent).not.toContain('Speech isn’t running on this server');
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(calls).toEqual(['/api/registry/channels/voice/install', '/api/registry/channels/voice/enable']);
  });

  it('writes no providers when the saved ones cannot be read', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(500, { error: 'vault down' });
      return json(404, { error: 'not in this test' });
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    expect(page.host.textContent).toContain('Could not read the speech settings.');
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(calls.some((p) => p.startsWith('/api/vault/') || p.startsWith('/api/registry/channels'))).toBe(false);
  });

  it('continues when turning voice on fails, and shows why', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(200, { stt: 'local', tts: 'local' });
      if (path.startsWith('/api/registry/channels')) return json(500, { error: 'down' });
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(page.host.textContent).toContain('the voice channel could not be turned on');
  });

  it('does not try to turn voice on before a route is chosen', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(200, { stt: 'local', tts: 'local' });
      return json(404, { error: 'not in this test' });
    }));
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={undefined} principal="Dana" fields={{ ...fields('app'), voiceRoute: null }} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(calls.some((p) => p.startsWith('/api/registry/channels'))).toBe(false);
  });

  it('does not try to turn voice on when the voice task is already done', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      calls.push(path);
      if (path === '/api/health') return json(200, { checks: { speech: 'ok' }, details: { speech: { ready: true } } });
      if (path === '/api/speech/selection') return json(200, { stt: 'local', tts: 'local' });
      return json(404, { error: 'not in this test' });
    }));
    const task: ChecklistTask = {
      id: 'voice', label: 'Voice', optional: false, status: 'done',
      detail: "Voice calls aren't available with Bedrock.", credential_how_to: null, docs_url: null,
    };
    const onContinue = vi.fn();
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<VoiceStep task={task} principal="Dana" fields={fields('app')} contactId={null} onSaved={async () => {}} onContinue={onContinue} />);
    });
    await settle();
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(calls.some((p) => p.startsWith('/api/registry/channels'))).toBe(false);
  });
});

const SIGN_IN_TASK: ChecklistTask = {
  id: 'mailbox_signin', label: 'Email & calendar', optional: false, status: 'done',
  credential_how_to: null, docs_url: null,
};

const READY_SIGNIN = {
  ready: true, region: 'us', callbackUrl: 'https://curia.example/api/mailbox-signin/callback',
  environment: 'sandbox', checks: { callbackRegistered: true, googleConnector: true },
};

/** The step's two mailbox outcomes (#2909). The panel's own tests own collapse and a failed check. */
describe('SignInStep — email and calendar (#2909)', () => {
  function stub(mailboxes: Array<{ address: string }>) {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const url = String(path);
      if (url.startsWith('/api/registry/nylas/signin')) return json(200, READY_SIGNIN);
      if (url === '/api/registry/principal-mailboxes') {
        return json(200, {
          mailboxes: mailboxes.map((m, i) => ({ id: `mb${i}`, label: 'Work', address: m.address, isDefault: i === 0 })),
          can_add_mailboxes: true,
        });
      }
      if (url === '/api/registry/channels') {
        return json(200, { channels: [{
          name: 'email', state: 'enabled', requiredResolvable: true,
          credentialFields: [{ key: 'nylas_api_key', label: 'Nylas API key', secret: true, configured: true }],
        }] });
      }
      return json(404, { error: 'not in this test' });
    }));
  }

  async function render(onContinue: () => void = () => {}): Promise<Page> {
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(
        <SignInStep task={SIGN_IN_TASK} principal="Dana" onSaved={async () => {}} onContinue={onContinue} />,
      );
    });
    for (let i = 0; i < 5; i++) await settle();
    return page;
  }

  it('with no mailbox, says it is not connected, and Setup can still finish', async () => {
    stub([]);
    const onContinue = vi.fn();
    const page = await render(onContinue);
    // Wiring: this step asks the panel to collapse once sign-in is ready.
    expect(page.host.textContent).toContain('Nylas is set up');
    expect(page.host.textContent).not.toContain('api.us.nylas.com');
    const status = page.host.querySelector('.setup-status');
    expect(status?.textContent).toContain('Ready to connect.');
    expect(status?.textContent).toContain('Dana’s mailbox isn’t connected yet');
    expect(status?.textContent).toContain('isn’t needed to finish Setup');
    expect(status?.textContent).not.toMatch(/\bDone\b/);
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    for (let i = 0; i < 5; i++) await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('names the mailbox that is connected', async () => {
    stub([{ address: 'dana@example.com' }]);
    const page = await render();
    const status = page.host.querySelector('.setup-status');
    expect(status?.textContent).toContain('Connected: dana@example.com');
    expect(status?.textContent).not.toContain('isn’t connected yet');
    expect(page.host.textContent).not.toMatch(/\bDone\b/);
  });
});

describe('Email step — Nylas sign-in (#2863)', () => {
  it('registers the sign-in callback itself, so Connect with Google works without the later step', async () => {
    let registered = false;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/api/registry/nylas/signin?target=curia') {
        return json(200, registered
          ? { ready: true, region: 'us', callbackUrl: 'https://curia.example/api/mailbox-signin/callback', environment: 'sandbox' }
          : { ready: false, reason: 'callback_unregistered', detail: 'Register the sign-in callback URL with Nylas.', region: 'us',
            callbackUrl: 'https://curia.example/api/mailbox-signin/callback', environment: 'sandbox', checks: { callbackRegistered: false } });
      }
      if (path === '/api/registry/nylas/callback') { registered = true; return json(200, { ok: true }); }
      return json(200, {});
    }));
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<EmailStep task={undefined} principal="Dana" onSaved={async () => {}} onContinue={() => {}} />);
    });
    for (let i = 0; i < 5; i++) await settle();
    expect(calls).toContain('POST /api/registry/nylas/callback');
    expect(page.host.textContent).toContain('Ready.');
    const connect = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Connect with Google');
    expect(connect?.disabled).toBe(false);
  });

  it("a key saved on this boot turns Connect with Google on for Curia's mailbox, with no restart first (#2888)", async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      // The server: ready for Curia's own sign-in, a restart away for the principal's.
      if (path === '/api/registry/nylas/signin?target=curia') {
        return json(200, { ready: true, region: 'us', callbackUrl: 'https://curia.example/api/mailbox-signin/callback', environment: 'sandbox' });
      }
      if (path.startsWith('/api/registry/nylas/signin?')) {
        return json(200, { ready: false, reason: 'restart_required', detail: 'Restart Curia to finish setting up sign-in.', region: 'us' });
      }
      return json(200, {});
    }));
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(<EmailStep task={undefined} principal="Dana" onSaved={async () => {}} onContinue={() => {}} />);
    });
    for (let i = 0; i < 5; i++) await settle();
    expect(calls.filter((c) => c.startsWith('GET /api/registry/nylas/signin?')).every((c) => c.endsWith('target=curia'))).toBe(true);
    expect(page.host.textContent).not.toContain('Restart Curia');
    const connect = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Connect with Google');
    expect(connect?.disabled).toBe(false);
  });
});

describe('Google Workspace address', () => {
  const NOTE = 'From Curia’s mailbox';

  function stub(opts: { email?: string | null; second?: string; saved?: boolean; statusFails?: boolean; mailbox?: Promise<void>; holdPut?: Promise<void> }): string[] {
    const puts: string[] = [];
    const configured = new Set(opts.saved ? ['curia_google_email'] : []);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (path === '/api/vault/status') return opts.statusFails ? json(500, { error: 'down' }) : json(200, { configured_keys: [...configured] });
      if (path === '/api/registry/email-accounts') {
        await opts.mailbox;
        // A disabled mailbox and an enabled one with no grant first: the first connected one is offered.
        const accounts = opts.email ? [
          { selfEmail: 'old@example.com', enabled: false, hasGrant: true },
          { selfEmail: 'cleared@example.com', enabled: true, hasGrant: false },
          { selfEmail: opts.email, enabled: true, hasGrant: true },
          ...(opts.second ? [{ selfEmail: opts.second, enabled: true, hasGrant: true }] : []),
        ] : [];
        return json(200, { accounts });
      }
      if (path === '/api/google-workspace/status') {
        return json(200, { state: 'not_signed_in', callbackUrl: 'https://curia.example.com/api/google-workspace/callback' });
      }
      if (method === 'PUT' && path.startsWith('/api/vault/secrets/')) {
        await opts.holdPut;
        puts.push((JSON.parse(String(init?.body)) as { value: string }).value);
        configured.add(decodeURIComponent(path.split('/').pop()!));
        return json(200, { ok: true });
      }
      return json(404, { error: `${method} ${path}` });
    }));
    return puts;
  }

  async function mount(): Promise<Page> {
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(
        <GoogleWorkspaceStep task={undefined} principal="Dana" onSaved={async () => {}} onContinue={() => {}} />,
      );
    });
    for (let i = 0; i < 6; i++) await settle();
    return page;
  }

  // SavedValueField labels its input by id (#2908), not by nesting it.
  function fieldInput(page: Page, labelStart: string): HTMLInputElement | null {
    const label = Array.from(page.host.querySelectorAll('label')).find((l) => l.textContent?.startsWith(labelStart));
    const input = label?.htmlFor ? page.host.ownerDocument.getElementById(label.htmlFor) : null;
    return input instanceof HTMLInputElement ? input : null;
  }

  function emailInput(page: Page): HTMLInputElement {
    const input = fieldInput(page, 'Curia’s Google address');
    if (!input) throw new Error('address input not found');
    return input;
  }

  function saveButton(page: Page): HTMLButtonElement {
    const button = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save');
    if (!button) throw new Error('Save button not found');
    return button as HTMLButtonElement;
  }

  function type(input: HTMLInputElement, value: string): void {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('offers the mailbox address and saves it only when the operator saves', async () => {
    const puts = stub({ email: 'curia@example.com' });
    const page = await mount();
    expect(emailInput(page).value).toBe('curia@example.com');
    expect(page.host.textContent).toContain(NOTE);
    expect(puts).toEqual([]);
    await act(async () => { saveButton(page).click(); });
    for (let i = 0; i < 4; i++) await settle();
    expect(puts).toEqual(['curia@example.com']);
  });

  it('offers nothing when two mailboxes are connected', async () => {
    stub({ email: 'curia@example.com', second: 'other@example.com' });
    const page = await mount();
    expect(emailInput(page).value).toBe('');
    expect(page.host.textContent).not.toContain(NOTE);
  });

  it('saves an edited address instead of the offered one', async () => {
    const puts = stub({ email: 'curia@example.com' });
    const page = await mount();
    type(emailInput(page), 'other@example.com');
    await settle();
    expect(page.host.textContent).not.toContain(NOTE);
    await act(async () => { saveButton(page).click(); });
    for (let i = 0; i < 4; i++) await settle();
    expect(puts).toEqual(['other@example.com']);
  });

  it('leaves the field empty when no mailbox is connected', async () => {
    const puts = stub({ email: null });
    const page = await mount();
    expect(emailInput(page).value).toBe('');
    expect(page.host.textContent).not.toContain(NOTE);
    expect(puts).toEqual([]);
  });

  it('offers nothing when the saved keys cannot be read', async () => {
    const puts = stub({ email: 'curia@example.com', statusFails: true });
    const page = await mount();
    expect(emailInput(page).value).toBe('');
    expect(page.host.textContent).not.toContain(NOTE);
    expect(puts).toEqual([]);
  });

  it('keeps a late suggestion out of a save already in progress', async () => {
    let releaseMailbox!: () => void;
    let releasePut!: () => void;
    const puts = stub({
      email: 'curia@example.com',
      mailbox: new Promise<void>((r) => { releaseMailbox = r; }),
      holdPut: new Promise<void>((r) => { releasePut = r; }),
    });
    const page = await mount();
    const clientId = fieldInput(page, 'OAuth client ID');
    if (!clientId) throw new Error('client ID input not found');
    type(clientId, 'client-id-1');
    await act(async () => { saveButton(page).click(); });
    releaseMailbox();
    for (let i = 0; i < 4; i++) await settle();
    releasePut();
    for (let i = 0; i < 6; i++) await settle();
    expect(puts).toEqual(['client-id-1']);
    // After the save the operator can see it; it is offered, not saved.
    expect(emailInput(page).value).toBe('curia@example.com');
  });

  it('keeps a late suggestion out of a queued retry after the first save failed', async () => {
    let releaseMailbox!: () => void;
    let releasePut!: () => void;
    const mailbox = new Promise<void>((r) => { releaseMailbox = r; });
    const holdPut = new Promise<void>((r) => { releasePut = r; });
    const puts = stub({ email: 'curia@example.com', mailbox, holdPut });
    const stubbed = globalThis.fetch;
    let putCalls = 0;
    let releaseRetry!: () => void;
    const holdRetry = new Promise<void>((r) => { releaseRetry = r; });
    // The first PUT fails once released; the queued retry then waits until released, so the
    // suggestion can arrive while it is in flight.
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && path.startsWith('/api/vault/secrets/')) {
        const call = putCalls++;
        if (call === 0) {
          await holdPut;
          return json(500, { error: 'down' });
        }
        if (call === 1) await holdRetry;
      }
      return stubbed(path, init);
    }));
    const page = await mount();
    const clientId = fieldInput(page, 'OAuth client ID');
    if (!clientId) throw new Error('client ID input not found');
    type(clientId, 'client-id-1');
    const form = clientId.closest('form')!;
    // Two flushes overlap, as Save then Save and continue would.
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await act(async () => { releasePut(); });
    // The first save has failed and the retry is pending: the suggestion arrives now.
    for (let i = 0; i < 4; i++) await settle();
    releaseMailbox();
    for (let i = 0; i < 4; i++) await settle();
    expect(emailInput(page).value).toBe('');
    releaseRetry();
    for (let i = 0; i < 8; i++) await settle();
    expect(puts).toEqual(['client-id-1']);
    expect(emailInput(page).value).toBe('curia@example.com');
  });

  it('does not replace an address that is already saved', async () => {
    const puts = stub({ email: 'office@example.com', saved: true });
    const page = await mount();
    // A saved address shows as a saved row with Replace, not an input holding the suggestion.
    expect(fieldInput(page, 'Curia’s Google address')).toBeNull();
    expect(page.host.querySelector('[aria-label="Replace Curia’s Google address"]')).not.toBeNull();
    expect(page.host.textContent).not.toContain('office@example.com');
    expect(puts).toEqual([]);
  });
});
