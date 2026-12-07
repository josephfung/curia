// @vitest-environment happy-dom
// The saved-row field (#2908): a secret never shows its preview, and a long non-secret keeps
// only its last few characters in the row.
import { describe, it, expect, afterEach } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SavedValueField, savedPreviewText } from './SavedValueField.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function render(node: ReactNode): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('savedPreviewText', () => {
  it('keeps a short value and shortens a long one to its last few characters', () => {
    expect(savedPreviewText('+14165550100')).toEqual({ text: '+14165550100' });
    const path = '/var/run/signal-cli/very/long/socket-path.sock';
    const shown = savedPreviewText(path);
    expect(shown.text).toBe(`…${path.slice(-8)}`);
    expect(shown.title).toBe(path);
    expect(shown.text).not.toContain('/var/run');
  });
});

describe('SavedValueField preview', () => {
  it('drops a preview on a secret and shows one on a non-secret', async () => {
    await render(
      <>
        <SavedValueField label="API key" saved secret preview="KEY_LEAK" value="" onChange={() => {}} />
        <SavedValueField label="Number" saved secret={false} preview="+14165550100" value="" onChange={() => {}} />
      </>,
    );
    expect(document.body.textContent).not.toContain('KEY_LEAK');
    expect(document.body.textContent).toContain('+14165550100');
    expect(document.querySelectorAll('input')).toHaveLength(0);
  });
});
