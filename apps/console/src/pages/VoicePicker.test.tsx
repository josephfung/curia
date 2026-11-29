// @vitest-environment happy-dom
// VoicePicker preview: a refused autoplay keeps its message and frees the blob.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../api', () => ({ apiFetch: mocks.apiFetch }));

import { VoicePicker } from './VoicePicker';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mocks.apiFetch.mockImplementation(async (path: string) => {
    if (path === '/api/speech/voices') {
      return new Response(JSON.stringify({ selected: 'alba', voices: [{ id: 'alba', name: 'Alba', credit: 'x' }, { id: 'marius', name: 'Marius', credit: 'y' }] }));
    }
    if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
    if (path === '/api/speech/preview') return new Response(new Blob(['wav']));
    return new Response('{}', { status: 404 });
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function clickPreview(play: () => Promise<void>): Promise<ReturnType<typeof vi.fn>> {
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:sample', revokeObjectURL: revoke }));
  vi.stubGlobal('Audio', class { onended: (() => void) | null = null; play = play; });
  await act(async () => { root.render(<VoicePicker />); });
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Hear this voice')!;
  await act(async () => { button.click(); });
  return revoke;
}

describe('VoicePicker preview', () => {
  it('keeps the blocked-playback message and frees the sample when autoplay is refused', async () => {
    const revoke = await clickPreview(() => Promise.reject(new Error('NotAllowedError')));
    expect(container.textContent).toContain('The browser blocked playback.');
    expect(revoke).toHaveBeenCalledWith('blob:sample');
  });

  it('clears the status once playback starts', async () => {
    const revoke = await clickPreview(() => Promise.resolve());
    expect(container.textContent).not.toContain('Playing a sample');
    expect(revoke).not.toHaveBeenCalled();
  });

  it('shows a failure, not "Playing a sample…", when the preview request rejects', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ selected: 'alba', voices: [{ id: 'alba', name: 'Alba', credit: 'x' }] }));
      }
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      throw new TypeError('Failed to fetch');
    });
    await clickPreview(() => Promise.resolve());
    expect(container.textContent).toContain('Could not load the sample.');
    expect(container.textContent).not.toContain('Playing a sample');
  });
});

describe('VoicePicker save', () => {
  it('keeps the saved card selected when the save fails', async () => {
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ selected: 'alba', voices: [{ id: 'alba', name: 'Alba', credit: 'x' }, { id: 'marius', name: 'Marius', credit: 'y' }] }));
      }
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (init?.method === 'PUT') return new Response('{}', { status: 500 });
      return new Response('{}', { status: 404 });
    });
    await act(async () => { root.render(<VoicePicker />); });
    const card = (name: string): HTMLElement =>
      [...container.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.startsWith(name)) as HTMLElement;
    await act(async () => { card('Marius').click(); });
    expect(card('Alba').getAttribute('aria-checked')).toBe('true');
    expect(card('Marius').getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('Could not save the voice.');
  });

  it('shows the voice the vault holds when a failed save had written it', async () => {
    let stored = 'alba';
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ selected: stored, voices: [{ id: 'alba', name: 'Alba', credit: 'x' }, { id: 'marius', name: 'Marius', credit: 'y' }] }));
      }
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (init?.method === 'PUT') {
        stored = (JSON.parse(String(init.body)) as { value: string }).value;
        return new Response('{}', { status: 500 }); // written, then the audit failed
      }
      return new Response('{}', { status: 404 });
    });
    await act(async () => { root.render(<VoicePicker />); });
    const card = (name: string): HTMLElement =>
      [...container.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.startsWith(name)) as HTMLElement;
    await act(async () => { card('Marius').click(); });
    expect(card('Marius').getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Saved. The next call uses this voice.');
  });

  it('sends one save at a time', async () => {
    const puts: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ selected: 'alba', voices: [{ id: 'alba', name: 'Alba', credit: 'x' }, { id: 'marius', name: 'Marius', credit: 'y' }, { id: 'jean', name: 'Jean', credit: 'z' }] }));
      }
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (init?.method === 'PUT') {
        puts.push((JSON.parse(String(init.body)) as { value: string }).value);
        await gate;
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    await act(async () => { root.render(<VoicePicker />); });
    const card = (name: string): HTMLElement =>
      [...container.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.startsWith(name)) as HTMLElement;
    await act(async () => { card('Marius').click(); });
    await act(async () => { card('Jean').click(); });
    await act(async () => { release(); });
    expect(puts).toEqual(['marius']);
    expect(card('Marius').getAttribute('aria-checked')).toBe('true');
  });
});

describe('VoicePicker provider', () => {
  it('shows the load error, not the Cartesia field, when the provider cannot be read', async () => {
    mocks.apiFetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    await act(async () => { root.render(<VoicePicker />); });
    expect(container.textContent).toContain('Could not load voices.');
    expect(container.textContent).not.toContain('Cartesia voice ID');
  });

  it('keeps the provider unknown when the selection names none and the voices are missing', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: null, tts: null }));
      return new Response('{}', { status: 404 });
    });
    await act(async () => { root.render(<VoicePicker />); });
    expect(container.textContent).toContain('Could not load voices.');
    expect(container.textContent).not.toContain('Cartesia voice ID');
  });

  it('shows no local cards while the running process still serves the Cartesia catalogue', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ provider: 'cartesia', selected: 'a0e99841-438c-4a64-b679-ae501e7d6091', voices: [{ id: 'a0e99841-438c-4a64-b679-ae501e7d6091', name: 'a0e99841-438c-4a64-b679-ae501e7d6091', credit: '' }] }));
      }
      return new Response('{}', { status: 404 });
    });
    await act(async () => { root.render(<VoicePicker preferLocal />); });
    expect(container.querySelectorAll('[role="radio"]')).toHaveLength(0);
    expect(container.textContent).toContain('once Curia restarts');
  });
});
