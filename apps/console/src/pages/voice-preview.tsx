// Voice previews for Settings → Spoken voice and Setup (#2834).
//
// One button per voice: ▶ Play, then ■ Stop while it loads or plays. No visible player.
// - The six curated voices play a recorded clip (public/voice-samples, "Hello, I'm Curia."),
//   started inside the click, so there is no wait and the speech service need not be up.
// - Any other voice (a custom name, a Cartesia ID) is synthesized by POST /api/speech/preview.
//   The click starts a short silence on the same element, which lets it play the sample
//   when it arrives seconds later. If the browser still refuses, the button asks for a
//   second press, which plays the loaded sample at once.
import { useEffect, useRef, useState, type JSX } from 'react';
import { apiFetch } from '../api';

/** Curated voices with a recorded clip. tests/unit/speech/voice-samples.test.ts keeps these and the files in step. */
export const RECORDED_SAMPLES: ReadonlySet<string> = new Set(['alba', 'eve', 'michael', 'george', 'jane', 'caro_davy']);

export function recordedSampleUrl(voice: string): string {
  return `/voice-samples/${voice}.m4a`;
}

type Phase = 'loading' | 'playing' | 'press';

/** A tenth of a second of silence as a blob: URL (the console CSP allows media from blob:, not data:). */
function silenceUrl(): string {
  const samples = 800;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }));
}

export function useVoicePreview(): {
  element: JSX.Element;
  status: string;
  button: (key: string, voice: string, label: string) => JSX.Element;
} {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState<{ key: string; phase: Phase } | null>(null);
  const [status, setStatus] = useState('');
  // A newer press or a Stop makes any sample still loading stale.
  const requestRef = useRef(0);
  const mountedRef = useRef(true);
  const liveUrlRef = useRef<string | null>(null);
  const silenceRef = useRef<string | null>(null);
  // The buttons rendered this pass, by key and voice. Rebuilt on every render.
  const shownRef = useRef(new Set<string>());
  shownRef.current = new Set<string>();

  useEffect(() => {
    // A sample whose button now shows another voice (or none) is stale: stop it, so it can
    // neither be resumed by a second press nor arrive and play under the new value.
    if (playing && !shownRef.current.has(playing.key)) stop();
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Every late step checks mountedRef, so a sample still loading is dropped. The
      // <audio> itself stops playing when it leaves the document.
      mountedRef.current = false;
      if (liveUrlRef.current) URL.revokeObjectURL(liveUrlRef.current);
      if (silenceRef.current) URL.revokeObjectURL(silenceRef.current);
    };
  }, []);

  async function start(audio: HTMLAudioElement, key: string, label: string, request: number): Promise<void> {
    try {
      await audio.play();
      if (mountedRef.current && request === requestRef.current) setPlaying({ key, phase: 'playing' });
    } catch (err) {
      if (!mountedRef.current || request !== requestRef.current) return;
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setPlaying({ key, phase: 'press' });
        return;
      }
      console.error('[voice-preview] the sample did not start', err);
      setPlaying(null);
      setStatus(`Could not play ${label}${err instanceof DOMException ? ` (${err.name})` : ''}.`);
    }
  }

  function stop(): void {
    requestRef.current++;
    audioRef.current?.pause();
    setPlaying(null);
  }

  async function live(audio: HTMLAudioElement, key: string, voice: string, label: string, request: number): Promise<void> {
    silenceRef.current ??= silenceUrl();
    audio.src = silenceRef.current;
    // Only unlocks the element; start() below reports a refusal of the real sample.
    audio.play().catch(() => undefined);
    try {
      const res = await apiFetch('/api/speech/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice }),
      });
      if (!mountedRef.current || request !== requestRef.current) return;
      if (!res.ok) {
        console.error(`[voice-preview] no sample of ${voice} (${res.status})`);
        audio.pause();
        setPlaying(null);
        setStatus(res.status === 429
          ? 'Too many samples in a minute. Try again shortly.'
          : `Could not make a sample of ${label} (${res.status}).`);
        return;
      }
      const blob = await res.blob();
      if (!mountedRef.current || request !== requestRef.current) return;
      if (liveUrlRef.current) URL.revokeObjectURL(liveUrlRef.current);
      liveUrlRef.current = URL.createObjectURL(blob);
      audio.src = liveUrlRef.current;
      await start(audio, key, label, request);
    } catch (err) {
      if (!mountedRef.current || request !== requestRef.current) return;
      console.error('[voice-preview] could not load the sample', err);
      audio.pause();
      setPlaying(null);
      setStatus('Could not load the sample.');
    }
  }

  function press(key: string, voice: string, label: string): void {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing?.key === key) {
      // A second press on a refused sample is a fresh gesture: play it now.
      if (playing.phase === 'press') void start(audio, key, label, requestRef.current);
      else stop();
      return;
    }
    const request = ++requestRef.current;
    audio.pause();
    setStatus('');
    setPlaying({ key, phase: 'loading' });
    if (RECORDED_SAMPLES.has(voice)) {
      audio.src = recordedSampleUrl(voice);
      void start(audio, key, label, request);
    } else {
      void live(audio, key, voice, label, request);
    }
  }

  function button(key: string, voice: string, label: string): JSX.Element {
    // The voice is part of the identity: editing a field's value is a different preview.
    const id = `${key}:${voice}`;
    if (voice.length > 0) shownRef.current.add(id);
    const phase = playing?.key === id ? playing.phase : null;
    const text = phase === 'press' ? '▶ Press to play' : phase ? '■ Stop' : '▶ Play';
    return (
      <button
        type="button"
        className="btn btn-secondary btn-sm voice-play"
        aria-label={phase === 'press' ? `Hear ${label} now` : phase ? `Stop ${label}` : `Hear ${label}`}
        aria-busy={phase === 'loading' ? true : undefined}
        disabled={voice.length === 0}
        onClick={() => press(id, voice, label)}
      >
        {text}
      </button>
    );
  }

  const element = (
    <audio
      ref={audioRef}
      hidden
      onEnded={() => setPlaying((current) => (current?.phase === 'playing' ? null : current))}
      onError={(e) => {
        // A recorded clip that will not load, or a sample the browser cannot decode.
        if (!playing) return;
        // The unlocking silence is not the sample: its failure is not the preview's.
        if (e.currentTarget.src === silenceRef.current) return;
        const code = e.currentTarget.error?.code;
        console.error('[voice-preview] the sample could not be played', e.currentTarget.error);
        setPlaying(null);
        setStatus(`This browser could not play the sample${code ? ` (media error ${code})` : ''}.`);
      }}
    />
  );

  return { element, status, button };
}
