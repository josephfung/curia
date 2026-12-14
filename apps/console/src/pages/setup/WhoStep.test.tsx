// @vitest-environment happy-dom
// Step 1 refuses the same address for the operator and the principal before anything is saved.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WhoStep } from './WhoStep.js';
import type { PrincipalInfo, SetupFields } from './setup-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const principal = (email: string): PrincipalInfo => ({
  exists: true, contactId: null, displayName: 'Dana Exec', timezone: 'UTC', title: null, pronouns: null, email,
});

async function submit(operatorEmail: string, principalEmail: string): Promise<{ text: string; fetchCalls: number }> {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const fields: SetupFields = { setupFor: 'other', operatorName: 'Sam EA', operatorEmail, messagingRoute: null, voiceRoute: null };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<WhoStep fields={fields} principal={principal(principalEmail)} onSaved={async () => {}} onContinue={() => {}} />);
  });
  await act(async () => {
    host!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  return { text: host.textContent ?? '', fetchCalls: fetchMock.mock.calls.length };
}

describe('WhoStep operator email', () => {
  it('refuses the principal\'s address, whatever its case or spacing, before any save', async () => {
    const result = await submit('  Dana@Example.com ', 'dana@example.com');
    expect(result.text).toContain('must differ');
    expect(result.fetchCalls).toBe(0);
  });

  it('does not refuse two different addresses', async () => {
    const result = await submit('sam@example.com', 'dana@example.com');
    expect(result.text).not.toContain('must differ');
  });
});
