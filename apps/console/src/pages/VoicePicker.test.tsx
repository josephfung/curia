// @vitest-environment happy-dom
// VoicePicker (#2834): any card can be heard without choosing it (a recorded clip for the
// curated voices, a live sample otherwise); Settings saves only on Save voice; Setup saves
// on the pick, one save at a time.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../api', () => ({ apiFetch: mocks.apiFetch }));

import { VoicePicker } from './VoicePicker';

// Alba has a recorded clip; Marius and Jean stand for voices that are synthesized live.
const CARDS = [{ id: 'alba', name: 'Alba', credit: 'x' }, { id: 'marius', name: 'Marius', credit: 'y' }, { id: 'jean', name: 'Jean', credit: 'z' }];
const CARTESIA_ID = 'a0e99841-438c-4a64-b679-ae501e7d6091';

let container: HTMLDivElement;
let root: Root;
let puts: string[];
let previews: string[];
let played: string[];

/** A local install holding `stored`; PUTs to the voice answer `putStatus`. */
function serve(stored: string, putStatus = 200): void {
  mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/speech/voices') return new Response(JSON.stringify({ provider: 'local', selected: stored, voices: CARDS }));
    if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
    if (path === '/api/speech/preview') {
      previews.push((JSON.parse(String(init?.body)) as { voice: string }).voice);
      return new Response(new Blob(['wav']));
    }
    if (init?.method === 'PUT') {
      puts.push((JSON.parse(String(init.body)) as { value: string }).value);
      return new Response('{}', { status: putStatus });
    }
    return new Response('{}', { status: 404 });
  });
}

const card = (name: string): HTMLElement =>
  [...container.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.startsWith(name)) as HTMLElement;
const button = (label: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label || b.textContent === label)!;

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** The audio element's source, shortened to what the tests compare. */
function sourceOf(audio: HTMLMediaElement): string {
  const src = audio.getAttribute('src') ?? '';
  return src.startsWith('/voice-samples/') ? src.slice('/voice-samples/'.length) : src;
}
const audio = (): HTMLAudioElement => container.querySelector('audio')!;

async function render(variant: 'setup' | 'settings'): Promise<void> {
  await act(async () => { root.render(<VoicePicker variant={variant} />); });
}

beforeEach(() => {
  puts = [];
  previews = [];
  played = [];
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    played.push(sourceOf(this));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    // The first blob is always the unlocking silence; samples follow.
    createObjectURL: (blob: Blob) => (blob.type === 'audio/wav' && blob.size < 2000 ? 'blob:silence' : `blob:sample-${++n}`),
    revokeObjectURL: vi.fn(),
  }));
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

describe('VoicePicker preview', () => {
  it("plays a curated voice's recorded clip inside the click, without choosing, saving or synthesizing", async () => {
    serve('marius');
    await render('settings');
    await act(async () => { button('Hear Alba').click(); });
    expect(played).toEqual(['alba.m4a']);
    expect(previews).toEqual([]);
    expect(puts).toEqual([]);
    expect(card('Marius').getAttribute('aria-checked')).toBe('true');
    expect(audio().hasAttribute('controls')).toBe(false);
    // ■ Stop while it plays; Stop pauses it; the end puts ▶ back.
    expect(button('Stop Alba').textContent).toBe('■ Stop');
    await act(async () => { button('Stop Alba').click(); });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(button('Hear Alba').textContent).toBe('▶ Play');
    await act(async () => { button('Hear Alba').click(); });
    await act(async () => { audio().dispatchEvent(new Event('ended')); });
    expect(button('Hear Alba').textContent).toBe('▶ Play');
  });

  it('synthesizes any other voice, unlocking the element with silence inside the click', async () => {
    serve('alba');
    await render('settings');
    await act(async () => { button('Hear Marius').click(); });
    expect(previews).toEqual(['marius']);
    expect(played).toEqual(['blob:silence', 'blob:sample-1']);
  });

  it('asks for a second press when the browser still refuses, and plays on it', async () => {
    serve('alba');
    let refuse = true;
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(function (this: HTMLMediaElement) {
      played.push(sourceOf(this));
      return sourceOf(this) === 'blob:sample-1' && refuse ? Promise.reject(new DOMException('blocked', 'NotAllowedError')) : Promise.resolve();
    });
    await render('settings');
    await act(async () => { button('Hear Marius').click(); });
    expect(button('Hear Marius now').textContent).toBe('▶ Press to play');
    refuse = false;
    await act(async () => { button('Hear Marius now').click(); });
    expect(played).toEqual(['blob:silence', 'blob:sample-1', 'blob:sample-1']);
    expect(previews).toEqual(['marius']);
    expect(button('Stop Marius').textContent).toBe('■ Stop');
  });

  it('frees the previous live sample when another is played', async () => {
    serve('alba');
    await render('settings');
    await act(async () => { button('Hear Marius').click(); });
    await act(async () => { button('Hear Jean').click(); });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:sample-1');
    expect(sourceOf(audio())).toBe('blob:sample-2');
  });

  it('drops a live sample that arrives after another voice was pressed', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    serve('alba');
    const served = mocks.apiFetch.getMockImplementation()!;
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/preview') await gate;
      return served(path, init);
    });
    await render('settings');
    await act(async () => { button('Hear Marius').click(); });
    await act(async () => { button('Hear Alba').click(); });
    await act(async () => { release(); });
    expect(played).toEqual(['blob:silence', 'alba.m4a']);
    expect(sourceOf(audio())).toBe('alba.m4a');
  });

  it('does not play a sample that arrives after the page closed', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    serve('alba');
    const served = mocks.apiFetch.getMockImplementation()!;
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/preview') await gate;
      return served(path, init);
    });
    await render('settings');
    await act(async () => { button('Hear Marius').click(); });
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => { release(); });
    expect(played).toEqual(['blob:silence']);
  });

  it('says why when a sample cannot be fetched or played', async () => {
    serve('alba');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await render('settings');
    await act(async () => { button('Hear Alba').click(); });
    await act(async () => {
      Object.defineProperty(audio(), 'error', { value: { code: 4 }, configurable: true });
      audio().dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toContain('could not play the sample (media error 4)');
    expect(button('Hear Alba').textContent).toBe('▶ Play');

    mocks.apiFetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    await act(async () => { button('Hear Jean').click(); });
    expect(container.textContent).toContain('Could not load the sample.');
  });
});

describe('VoicePicker settings save', () => {
  it('writes nothing on a pick; Save voice writes it, and is off while the pick is the saved voice', async () => {
    serve('alba');
    await render('settings');
    expect(button('Save voice').disabled).toBe(true);
    await act(async () => { card('Marius').click(); });
    expect(puts).toEqual([]);
    expect(card('Marius').getAttribute('aria-checked')).toBe('true');
    expect(button('Save voice').disabled).toBe(false);
    await act(async () => { button('Save voice').click(); });
    expect(puts).toEqual(['marius']);
    expect(container.textContent).toContain('Saved. The next call uses this voice.');
    expect(button('Save voice').disabled).toBe(true);
  });

  it('shows a saved custom voice in the custom field, and saves a typed one', async () => {
    serve('my-voice');
    await render('settings');
    const input = container.querySelector<HTMLInputElement>('.voice-custom input')!;
    expect(input.value).toBe('my-voice');
    expect(container.querySelector('[role="radio"][aria-checked="true"]')).toBeNull();
    await type(input, 'other_voice');
    await act(async () => { button('Save voice').click(); });
    expect(puts).toEqual(['other_voice']);
  });

  it('after saving a custom voice, closing its section leaves nothing to save', async () => {
    serve('alba');
    await render('settings');
    await act(async () => { container.querySelector('summary')!.click(); });
    await type(container.querySelector<HTMLInputElement>('.voice-custom input')!, 'my-voice');
    await act(async () => { button('Save voice').click(); });
    expect(puts).toEqual(['my-voice']);
    await act(async () => { container.querySelector('summary')!.click(); });
    expect(container.querySelector('[role="radio"][aria-checked="true"]')).toBeNull();
    expect(button('Save voice').disabled).toBe(true);
  });
});

describe('VoicePicker setup save', () => {
  it('keeps the saved card selected when the save fails', async () => {
    serve('alba', 500);
    await render('setup');
    await act(async () => { card('Marius').click(); });
    expect(card('Alba').getAttribute('aria-checked')).toBe('true');
    expect(card('Marius').getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('Could not save the voice.');
  });

  it('shows the voice the vault holds when a failed save had written it', async () => {
    let stored = 'alba';
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/voices') return new Response(JSON.stringify({ selected: stored, voices: CARDS }));
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (init?.method === 'PUT') {
        stored = (JSON.parse(String(init.body)) as { value: string }).value;
        return new Response('{}', { status: 500 }); // written, then the audit failed
      }
      return new Response('{}', { status: 404 });
    });
    await render('setup');
    await act(async () => { card('Marius').click(); });
    expect(card('Marius').getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Saved. The next call uses this voice.');
  });

  it('sends one save at a time', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/voices') return new Response(JSON.stringify({ selected: 'alba', voices: CARDS }));
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (init?.method === 'PUT') {
        puts.push((JSON.parse(String(init.body)) as { value: string }).value);
        await gate;
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    await render('setup');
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
    await render('settings');
    expect(container.textContent).toContain('Could not load voices.');
    expect(container.textContent).not.toContain('Cartesia voice ID');
  });

  it('keeps the provider unknown when the selection names none and the voices are missing', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: null, tts: null }));
      return new Response('{}', { status: 404 });
    });
    await render('settings');
    expect(container.textContent).toContain('Could not load voices.');
    expect(container.textContent).not.toContain('Cartesia voice ID');
  });

  it('on Cartesia, says the voices did not load rather than showing an empty voice ID', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'deepgram', tts: 'cartesia' }));
      return new Response('{}', { status: 500 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await render('settings');
    expect(container.textContent).toContain('Could not load voices.');
    expect(container.querySelector('input')).toBeNull();
  });

  it('on a first Cartesia voice (no voice routes yet), still takes and saves the ID, with a restart note', async () => {
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'deepgram', tts: 'cartesia' }));
      if (init?.method === 'PUT') {
        puts.push((JSON.parse(String(init.body)) as { value: string }).value);
        return new Response('{}');
      }
      // Production answers 401 here: the unregistered /api path hits the bearer-auth hook.
      return new Response('{}', { status: 401 });
    });
    await render('settings');
    expect(container.textContent).not.toContain('Could not load voices.');
    expect(container.textContent).toContain('restart Curia to hear it');
    expect(container.querySelector('button[aria-label="Hear this voice"]')).toBeNull();
    await type(container.querySelector<HTMLInputElement>('input')!, CARTESIA_ID);
    await act(async () => { button('Save voice').click(); });
    expect(puts).toEqual([CARTESIA_ID]);
    expect(container.textContent).toContain('Saved. Restart Curia to use it.');
    expect(container.textContent).not.toContain('The next call uses this voice');
  });

  it('after a switch to Cartesia, offers no preview until Curia restarts on it', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'cartesia' }));
      if (path === '/api/speech/voices') return new Response(JSON.stringify({ provider: 'local', selected: 'alba', voices: CARDS }));
      return new Response('{}', { status: 404 });
    });
    await render('settings');
    expect(container.textContent).toContain('Cartesia voice ID');
    expect(container.querySelector('button[aria-label="Hear this voice"]')).toBeNull();
    expect(container.textContent).toContain('restart Curia to hear it');
  });

  it('on Cartesia, takes a voice ID with the same play and Save voice', async () => {
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'deepgram', tts: 'cartesia' }));
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ provider: 'cartesia', selected: CARTESIA_ID, voices: [{ id: CARTESIA_ID, name: CARTESIA_ID, credit: 'Cartesia' }] }));
      }
      if (path === '/api/speech/preview') {
        previews.push((JSON.parse(String(init?.body)) as { voice: string }).voice);
        return new Response(new Blob(['wav']));
      }
      if (init?.method === 'PUT') {
        puts.push((JSON.parse(String(init.body)) as { value: string }).value);
        return new Response('{}');
      }
      return new Response('{}', { status: 404 });
    });
    await render('settings');
    expect(container.querySelectorAll('[role="radio"]')).toHaveLength(0);
    expect(button('Save voice').disabled).toBe(true); // unchanged
    const other = 'b7d50908-b17c-442d-ad8d-810c63997ed9';
    await type(container.querySelector<HTMLInputElement>('input')!, ` ${other} `);
    await act(async () => { button('Hear this voice').click(); });
    expect(previews).toEqual([other]);
    await act(async () => { button('Save voice').click(); });
    expect(puts).toEqual([other]);
  });

  it('in Setup, shows no local cards while the running process still serves the Cartesia catalogue', async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/speech/selection') return new Response(JSON.stringify({ stt: 'local', tts: 'local' }));
      if (path === '/api/speech/voices') {
        return new Response(JSON.stringify({ provider: 'cartesia', selected: CARTESIA_ID, voices: [{ id: CARTESIA_ID, name: CARTESIA_ID, credit: '' }] }));
      }
      return new Response('{}', { status: 404 });
    });
    await render('setup');
    expect(container.querySelectorAll('[role="radio"]')).toHaveLength(0);
    expect(container.textContent).toContain('once Curia restarts');
  });
});
