// @vitest-environment happy-dom
// Connect with Google (#2361): retry after a failed readiness read, follow the setup panel,
// and never navigate after the view is gone.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  respond: (_path: string, _init?: RequestInit): Response | Promise<Response> => new Response('{}', { status: 200 }),
}));
vi.mock('../api.js', () => ({
  apiFetch: vi.fn(async (path: string, init?: RequestInit) => mocks.respond(path, init)),
}));

const { ConnectWithGoogle, SIGNIN_READINESS_EVENT, SIGNIN_RETURN_KEY } = await import('./ConnectWithGoogle.js');

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let root: Root | null = null;
let container: HTMLElement;
const assign = vi.fn();

async function settle(ms = 20) { await act(async () => { await new Promise(r => setTimeout(r, ms)); }); }
async function mount(target: 'principal' | 'curia' = 'principal') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ConnectWithGoogle target={target} />); });
  await settle();
}
const btn = (text: string) => [...container.querySelectorAll('button')].find(b => b.textContent === text) as HTMLButtonElement | undefined;

beforeEach(() => {
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { origin: 'https://curia.example.com', href: 'https://curia.example.com/', pathname: '/setup', search: '?step=email', assign } });
});
afterEach(() => { if (root) act(() => root!.unmount()); root = null; container?.remove(); });

describe('ConnectWithGoogle', () => {
  it('offers Check again after a failed readiness read and enables the button once ready (A4)', async () => {
    mocks.respond = () => json({ error: 'down' }, 503);
    await mount();
    expect(btn('Connect with Google')!.disabled).toBe(true);
    mocks.respond = () => json({ ready: true });
    await act(async () => { btn('Check again')!.click(); });
    await settle();
    expect(btn('Connect with Google')!.disabled).toBe(false);
    expect(btn('Check again')).toBeUndefined();
  });

  it('follows the Nylas setup panel when it announces a new result (A6)', async () => {
    mocks.respond = () => json({ ready: false, detail: 'Create the Google connector first.' });
    await mount();
    expect(btn('Connect with Google')!.disabled).toBe(true);
    await act(async () => { window.dispatchEvent(new CustomEvent(SIGNIN_READINESS_EVENT, { detail: { ready: true } })); });
    expect(btn('Connect with Google')!.disabled).toBe(false);
  });

  it('asks readiness for its own target, and checks again itself on an announcement for the other one (#2888)', async () => {
    const asked: string[] = [];
    // A key saved on this boot: ready for Curia's own mailbox, not yet for the principal's.
    mocks.respond = (path) => {
      asked.push(path);
      return json(path.endsWith('target=curia') ? { ready: true } : { ready: false, detail: 'Restart Curia to finish setting up sign-in.' });
    };
    await mount('curia');
    expect(asked).toEqual(['/api/registry/nylas/signin?target=curia']);
    expect(btn('Connect with Google')!.disabled).toBe(false);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SIGNIN_READINESS_EVENT, { detail: { ready: false, detail: 'Restart Curia to finish setting up sign-in.', target: 'principal' } }));
    });
    await settle();
    expect(asked).toEqual(['/api/registry/nylas/signin?target=curia', '/api/registry/nylas/signin?target=curia']);
    expect(btn('Connect with Google')!.disabled).toBe(false);
  });

  it('notes the page it started from before navigating, for the done page’s way back (#2863)', async () => {
    window.sessionStorage.clear();
    mocks.respond = (path) => (path.startsWith('/api/registry/nylas/signin?')
      ? json({ ready: true })
      : json({ url: 'https://curia.example.com/api/mailbox-signin/start/abc' }));
    await mount();
    await act(async () => { btn('Connect with Google')!.click(); });
    await settle();
    expect(assign).toHaveBeenCalledWith('https://curia.example.com/api/mailbox-signin/start/abc');
    expect(window.sessionStorage.getItem(SIGNIN_RETURN_KEY)).toBe('/setup?step=email');
  });

  it('does not navigate when the view unmounts while the link request is pending (A5)', async () => {
    let release: (r: Response) => void = () => {};
    mocks.respond = (path) => (path.startsWith('/api/registry/nylas/signin?')
      ? json({ ready: true })
      : new Promise<Response>(r => { release = r; }));
    await mount();
    await act(async () => { btn('Connect with Google')!.click(); });
    act(() => root!.unmount()); root = null;
    await act(async () => { release(json({ url: 'https://curia.example.com/api/mailbox-signin/start/abc' })); });
    await settle();
    expect(assign).not.toHaveBeenCalled();
  });
});
