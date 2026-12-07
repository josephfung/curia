// @vitest-environment happy-dom
// The Messaging step (#2358): an arrow-key pick saves and the page refreshes without taking
// the keyboard focus away, and picks either side of a visit to another step save in order
// (CodeRabbit on #2688).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EmailStep, MessagingStep, SignInStep, VoiceStep, mailboxSignInLine, speechChoice, speechSaveError } from './ChannelSteps.js';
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

const signInTask = (status: 'done' | 'pending'): ChecklistTask => ({
  id: 'mailbox_signin', label: 'Email & calendar', optional: false, status,
  credential_how_to: null, docs_url: null,
});

const READY_SIGNIN = {
  ready: true, region: 'us', callbackUrl: 'https://curia.example/api/mailbox-signin/callback',
  environment: 'sandbox', checks: { callbackRegistered: true, googleConnector: true },
};

function emailChannel(configured: boolean) {
  return {
    name: 'email', state: 'enabled', requiredResolvable: configured,
    credentialFields: [{ key: 'nylas_api_key', label: 'Nylas API key', secret: true, configured }],
  };
}

describe('mailbox sign-in status line (#2909)', () => {
  const none = { kind: 'ready' as const, addresses: [] as string[], count: 0 };

  it('names a connected mailbox and never says the step is done', () => {
    const line = mailboxSignInLine('Dana', true, { kind: 'ready', addresses: ['dana@example.com'], count: 1 });
    expect(line.text).toBe('Connected: dana@example.com');
    expect(line.text).not.toMatch(/\bDone\b/);
    expect(mailboxSignInLine('Dana', true, { kind: 'ready', addresses: ['a@x.com', 'b@y.com'], count: 2 }).text)
      .toBe('Connected: a@x.com, b@y.com');
  });

  it('says a mailbox with no address yet is connected, without inventing an address', () => {
    const line = mailboxSignInLine('Dana', true, { kind: 'ready', addresses: [], count: 1 });
    expect(line.text).toContain('A mailbox is connected');
    expect(line.text).not.toContain('isn’t connected yet');
    expect(line.text).not.toMatch(/\bDone\b/);
  });

  it('with no mailbox, says it is not connected and that Setup does not require one', () => {
    const ready = mailboxSignInLine('Dana', true, none);
    expect(ready.text).toContain('Ready to connect.');
    expect(ready.text).toContain('Dana’s mailbox isn’t connected yet');
    expect(ready.text).toContain('isn’t needed to finish Setup');
    expect(ready.text).not.toMatch(/\bDone\b/);
    expect(ready.kind).toBe('neutral');
    // Sign-in itself is not ready: don't tell the operator they can connect right now.
    const waiting = mailboxSignInLine('your principal', false, none);
    expect(waiting.text.startsWith('Ready to connect.')).toBe(false);
    expect(waiting.text).toContain('Your principal’s mailbox isn’t connected yet');
    expect(waiting.text).not.toMatch(/\bDone\b/);
  });

  it('a failed read is unknown, not "no mailbox"', () => {
    const line = mailboxSignInLine('Dana', true, { kind: 'error' });
    expect(line.kind).toBe('attention');
    expect(line.text).not.toContain('isn’t connected yet');
    expect(line.text).not.toMatch(/\bDone\b/);
  });
});

describe('SignInStep — email and calendar (#2909)', () => {
  function stub(opts: { ready?: boolean; mailboxes?: Array<{ address: string }>; keyConfigured?: boolean; failMailboxes?: boolean }) {
    const ready = opts.ready !== false;
    const mailboxes = opts.mailboxes ?? [];
    const keyConfigured = opts.keyConfigured !== false;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const url = String(path);
      if (url.startsWith('/api/registry/nylas/signin')) {
        return json(200, ready ? READY_SIGNIN : {
          ready: false, reason: 'no_google_connector', detail: 'Create the Google connector.', region: 'us',
          callbackUrl: 'https://curia.example/api/mailbox-signin/callback', environment: 'production',
          googleRedirectUri: 'https://api.us.nylas.com/v3/connect/callback',
          checks: { callbackRegistered: true, googleConnector: false },
        });
      }
      if (url === '/api/registry/principal-mailboxes') {
        if (opts.failMailboxes) return json(500, { error: 'nope' });
        return json(200, {
          mailboxes: mailboxes.map((m, i) => ({ id: `mb${i}`, label: 'Work', address: m.address, isDefault: i === 0 })),
          can_add_mailboxes: true,
        });
      }
      if (url === '/api/registry/channels') return json(200, { channels: [emailChannel(keyConfigured)] });
      return json(404, { error: 'not in this test' });
    }));
  }

  async function render(opts: { status?: 'done' | 'pending'; onContinue?: () => void } = {}): Promise<Page> {
    const page = newPage();
    page.root = createRoot(page.host);
    await act(async () => {
      page.root!.render(
        <SignInStep task={signInTask(opts.status ?? 'done')} principal="Dana" onSaved={async () => {}} onContinue={opts.onContinue ?? (() => {})} />,
      );
    });
    for (let i = 0; i < 5; i++) await settle();
    return page;
  }

  it('collapses the Nylas panel when every check passes, and the link opens it', async () => {
    stub({ mailboxes: [] });
    const page = await render();
    expect(page.host.textContent).toContain('Nylas is set up');
    expect(page.host.textContent).not.toContain('api.us.nylas.com');
    const open = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Change Nylas settings');
    expect(open).toBeDefined();
    await act(async () => { open!.click(); });
    await settle();
    expect(page.host.textContent).toContain('api.us.nylas.com');
    expect(page.host.textContent).toContain('Built in (Nylas sandbox)');
  });

  it('shows the full panel when a Nylas check fails, without a click', async () => {
    stub({ ready: false });
    const page = await render({ status: 'pending' });
    expect(Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Change Nylas settings')).toBeUndefined();
    expect(page.host.textContent).toContain('Create the Google connector (step 3).');
    expect(page.host.querySelector('#nylas-google-client-id')).not.toBeNull();
    expect(page.host.textContent).not.toMatch(/\bDone\b/);
    expect(page.host.textContent).not.toContain('Ready to connect.');
  });

  it('with no mailbox, says it is not connected and Setup can still finish', async () => {
    stub({ mailboxes: [], keyConfigured: true });
    const onContinue = vi.fn();
    const page = await render({ onContinue });
    const status = page.host.querySelector('.setup-status');
    expect(status?.textContent).toContain('Ready to connect.');
    expect(status?.textContent).toContain('Dana’s mailbox isn’t connected yet');
    expect(status?.textContent).toContain('isn’t needed to finish Setup');
    expect(status?.textContent).not.toMatch(/\bDone\b/);
    expect(status?.textContent).not.toContain('✓');
    const next = Array.from(page.host.querySelectorAll('button')).find((b) => b.textContent === 'Save and continue')!;
    await act(async () => { next.click(); });
    for (let i = 0; i < 5; i++) await settle();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('names the mailbox that is connected', async () => {
    stub({ mailboxes: [{ address: 'dana@example.com' }] });
    const page = await render();
    const status = page.host.querySelector('.setup-status');
    expect(status?.textContent).toContain('Connected: dana@example.com');
    expect(status?.textContent).not.toContain('isn’t connected yet');
    expect(page.host.textContent).not.toMatch(/\bDone\b/);
  });

  it('does not call a mailbox missing when its address is still unknown or the list fails', async () => {
    stub({ mailboxes: [{ address: '  ' }] });
    const unknown = await render();
    expect(unknown.host.textContent).toContain('A mailbox is connected. Its address isn’t available yet.');
    expect(unknown.host.textContent).not.toContain('isn’t connected yet');

    stub({ failMailboxes: true });
    const failed = await render();
    expect(failed.host.textContent).toContain('Could not check whether a mailbox is connected.');
    expect(failed.host.textContent).not.toContain('isn’t connected yet');
    expect(failed.host.textContent).not.toMatch(/\bDone\b/);
  });

  it('still offers the Nylas key when it has not been saved', async () => {
    stub({ ready: false, keyConfigured: false });
    const page = await render({ status: 'pending' });
    const input = page.host.querySelector('input[type="password"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input!.disabled).toBe(false);
    expect(input!.placeholder).not.toMatch(/Saved/);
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
