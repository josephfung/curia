// @vitest-environment happy-dom
// Channels → Email drawer (#2475, R79): the principal's mailboxes moved to Settings →
// Behaviour → Email & Calendar, so the drawer holds only Curia's own accounts and a pointer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeField {
  key: string;
  label: string;
  secret: boolean;
  configured: boolean;
  source: string;
  preview?: string;
}

interface FakeChannel {
  name: string;
  description: string;
  state: string;
  isToggleable: boolean;
  credentialFields: FakeField[];
  requiredResolvable: boolean;
  installedAt: null;
  installedBy: null;
  enabledAt: null;
  enabledBy: null;
}

function channel(name: string, description: string, state: string, credentialFields: FakeField[] = []): FakeChannel {
  return {
    name, description, state, isToggleable: true, credentialFields, requiredResolvable: false,
    installedAt: null, installedBy: null, enabledAt: null, enabledBy: null,
  };
}

const defaultChannels = (): FakeChannel[] => [
  channel('email', 'Email via Nylas', 'installed'),
  channel('signal', 'Signal', 'uninstalled'),
];

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  puts: [] as { path: string; value: string }[],
  search: {} as { channel?: string },
  channels: [] as FakeChannel[],
}));

vi.mock('../api.js', () => ({
  apiFetch: vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    mocks.calls.push(`${method} ${path}`);
    if (method === 'PUT' && path.startsWith('/api/vault/secrets/')) {
      mocks.puts.push({ path, value: (JSON.parse(String(init?.body)) as { value: string }).value });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const body = path === '/api/registry/channels'
      ? { channels: mocks.channels }
      : { accounts: [], mailboxes: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }),
}));
vi.mock('../components/Sidebar.js', () => ({ Sidebar: () => null }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearch: () => mocks.search,
}));

const { ChannelsPage } = await import('./ChannelSettings.js');

let root: Root | null = null;
let container: HTMLElement;

async function settle() {
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
}

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ChannelsPage />); });
  await settle();
}

async function openRow(name: string) {
  const row = [...container.querySelectorAll('tbody tr')].find(r => r.querySelector('td')?.textContent === name)!;
  await act(async () => { (row as HTMLElement).click(); });
  await settle();
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.puts.length = 0;
  mocks.search = {};
  mocks.channels = defaultChannels();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
});

describe('Channels → Email drawer', () => {
  it("no longer holds the principal's mailboxes; points to Email & Calendar instead", async () => {
    await mount();
    await openRow('email');
    const drawer = container.querySelector('aside.drawer')!;
    expect(drawer).not.toBeNull();
    expect(mocks.calls).not.toContain('GET /api/registry/principal-mailboxes');
    expect(drawer.textContent).not.toContain('Replace grant');
    const link = [...drawer.querySelectorAll('a')].find(a => a.getAttribute('href') === '/settings/email-calendar')!;
    expect(link.textContent).toBe('Settings → Behaviour → Email & Calendar');
  });

  it('other channels show no pointer', async () => {
    await mount();
    await openRow('signal');
    expect(container.querySelector('aside.drawer a[href="/settings/email-calendar"]')).toBeNull();
  });

  it('?channel=email opens the email drawer', async () => {
    mocks.search = { channel: 'email' };
    await mount();
    expect(container.querySelector('aside.drawer h2')?.textContent).toBe('email');
  });
});

describe('Channels credential rows (#2908)', () => {
  it('shows a saved credential as a row and saves a replacement under the channel vault key', async () => {
    mocks.channels = [
      channel('signal', 'Signal', 'installed', [
        { key: 'phone_number', label: 'Phone number', secret: false, configured: true, source: 'vault', preview: '+14165550100' },
        { key: 'socket_path', label: 'Socket path', secret: false, configured: false, source: 'missing' },
        { key: 'bot_token', label: 'Bot token', secret: true, configured: true, source: 'vault', preview: 'xoxb-LEAK' },
      ]),
    ];
    await mount();
    await openRow('signal');

    const row = (label: string) => [...container.querySelectorAll('.saved-value-field')].find((el) =>
      (el.textContent ?? '').trim().startsWith(label))!;
    expect(row('Phone number').querySelector('input')).toBeNull();
    expect(row('Phone number').textContent).toContain('+14165550100');
    expect(row('Socket path').querySelector('input')).not.toBeNull();
    expect(container.textContent).not.toContain('xoxb-LEAK');

    await act(async () => { [...row('Phone number').querySelectorAll('button')].find((b) => b.textContent === 'Replace')!.click(); });
    const input = row('Phone number').querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '+14165550999');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { [...row('Phone number').querySelectorAll('button')].find((b) => b.textContent === 'Save')!.click(); });
    await settle();
    expect(mocks.puts).toEqual([{
      path: `/api/vault/secrets/${encodeURIComponent('channel.signal.phone_number')}`,
      value: '+14165550999',
    }]);
  });
});
