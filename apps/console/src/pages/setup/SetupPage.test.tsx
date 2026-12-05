// @vitest-environment happy-dom
// The Setup page's checklist load (#2863): Apply's read must say whether the checklist could be
// read, even when another load starts before it settles.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Checklist } from './setup-steps.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
  useSearch: () => ({ step: 'apply' }),
}));

let applySaved: (() => Promise<boolean>) | null = null;
vi.mock('./FinishSteps.js', () => ({
  ApplyStep: (props: { onSaved: () => Promise<boolean> }) => { applySaved = props.onSaved; return <p>apply</p>; },
  StartStep: () => <p>start</p>,
}));

const fetchChecklist = vi.fn<() => Promise<Checklist>>();
vi.mock('./setup-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./setup-api.js')>()),
  fetchChecklist: () => fetchChecklist(),
  fetchSetupFields: async () => (await importOriginal<typeof import('./setup-api.js')>()).EMPTY_SETUP_FIELDS,
  fetchPrincipal: async () => ({ displayName: 'Dana', contactId: 'c1' }),
  startSetup: async () => ({ inSetup: true, setupGuide: true }),
}));

const { default: SetupPage } = await import('./SetupPage.js');

const READY: Checklist = { setupFor: 'self', tasks: [], setupComplete: true, missing: [] };

let root: Root | null = null;
let host: HTMLDivElement | null = null;

type Deferred = { resolve: () => void; reject: () => void };
/** The next fetchChecklist call waits until the returned handle is settled. */
function deferNext(): Deferred {
  const settle: { resolve?: () => void; reject?: () => void } = {};
  fetchChecklist.mockImplementationOnce(() => new Promise<Checklist>((resolve, reject) => {
    settle.resolve = () => resolve(READY);
    settle.reject = () => reject(new Error('boom'));
  }));
  return { resolve: () => settle.resolve!(), reject: () => settle.reject!() };
}

async function mount(): Promise<void> {
  fetchChecklist.mockResolvedValue(READY);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SetupPage />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  applySaved = null;
  fetchChecklist.mockReset();
  vi.restoreAllMocks();
});

describe('SetupPage — a superseded load reports the newest load’s outcome', () => {
  it('both reads fail: the first load resolves false, not true', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    const a = deferNext();
    const first = applySaved!();
    const b = deferNext();
    const second = applySaved!();
    await act(async () => { b.reject(); a.reject(); await Promise.all([first, second]); });
    expect(await first).toBe(false);
    expect(await second).toBe(false);
  });

  it('the newer read succeeds: the first load resolves true', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    const a = deferNext();
    const first = applySaved!();
    const b = deferNext();
    const second = applySaved!();
    await act(async () => { a.reject(); b.resolve(); await Promise.all([first, second]); });
    expect(await first).toBe(true);
    expect(await second).toBe(true);
  });
});
