// VoicePicker — Curia's spoken voice (#2470, #2834).
//
// The cards come from the server, each with its own play button, so any voice can be
// heard without choosing it. Two variants:
// - setup: picking a card saves it, as every Setup choice does.
// - settings (Behaviour → Spoken voice): picking only changes the form; Save voice writes
//   it. Also takes a custom voice (another catalog name, or a wav in the models volume;
//   the speech service rejects a path), and a Cartesia voice ID when TTS is Cartesia.
import { useEffect, useRef, useState, type JSX } from 'react';
import { apiFetch } from '../api';
import { CARTESIA_VOICE_HINT, isCartesiaVoiceId } from './cartesia-voice';
import { ChoiceGroup } from './setup/setup-ui';

interface VoiceCard {
  id: string;
  name: string;
  credit: string;
}

interface VoicesResponse {
  provider?: string;
  selected: string;
  voices: VoiceCard[];
}

const CUSTOM_VOICE = /^[A-Za-z0-9_-]{1,64}$/;

/** A tenth of a second of silence. Played inside the click, it lets the same player start
 *  the real sample once synthesis finishes, which can be seconds later (Safari, Chrome). */
const SILENCE = (() => {
  const samples = 800;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples * 2, true);
  let binary = '';
  for (const byte of new Uint8Array(view.buffer)) binary += String.fromCharCode(byte);
  return `data:audio/wav;base64,${btoa(binary)}`;
})();

/** A fetched sample: the player shows it, and the browser plays it on the owner's press if autoplay is refused. */
interface Sample {
  voice: string;
  label: string;
  url: string;
}

export function VoicePicker(props: { variant: 'setup' | 'settings' }): JSX.Element {
  const inSettings = props.variant === 'settings';
  const [voices, setVoices] = useState<VoiceCard[]>([]);
  // What the vault holds, and (settings only) what the form shows before Save.
  const [saved, setSaved] = useState('');
  const [choice, setChoice] = useState('');
  const [custom, setCustom] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const [voiceId, setVoiceId] = useState('');
  const [status, setStatus] = useState('');
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  // null until we know. Cards that write Pocket names stay hidden until then.
  const [localVoice, setLocalVoice] = useState<boolean | null>(null);
  // The provider the running process booted with; its catalogue is that provider's voices.
  const [catalogue, setCatalogue] = useState<string | null>(null);
  // One save at a time: replies can arrive out of order, and the card must match the last write.
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [sample, setSample] = useState<Sample | null>(null);
  const [sampleStatus, setSampleStatus] = useState('');
  const [fetchingSample, setFetchingSample] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  // A sample that arrives after the picker closed must not play over the next page.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const fetchingRef = useRef(false);

  useEffect(() => {
    void Promise.all([
      apiFetch('/api/speech/selection'),
      apiFetch('/api/speech/voices'),
    ]).then(async ([selectionRes, voicesRes]) => {
      let tts: string | null = null;
      if (selectionRes.ok) {
        const body = await selectionRes.json() as { tts?: unknown };
        tts = typeof body.tts === 'string' ? body.tts : null;
      } else {
        console.error(`[VoicePicker] could not read the speech providers (${selectionRes.status})`);
      }
      let boot: string | null = null;
      if (voicesRes.ok) {
        const body = await voicesRes.json() as VoicesResponse;
        setVoices(body.voices);
        const chosen = typeof body.selected === 'string' ? body.selected : '';
        setSaved(chosen);
        setChoice(chosen);
        // A saved voice that is no card is a custom one: show it in the custom field.
        if (chosen && !isCartesiaVoiceId(chosen) && !body.voices.some((voice) => voice.id === chosen)) {
          setCustom(chosen);
          setCustomOpen(true);
        }
        // A process that booted local reports alba. That is not a Cartesia id.
        setVoiceId(isCartesiaVoiceId(chosen) ? chosen : '');
        boot = typeof body.provider === 'string' ? body.provider : null;
        setCatalogue(boot);
        setLoad('ready');
      } else {
        console.error(`[VoicePicker] could not load voices (${voicesRes.status})`);
        setLoad('failed');
      }
      // Setup offers on-server speech only. Elsewhere the saved provider wins: a Cartesia
      // install must not be offered alba. Neither read named a provider: it is unknown, so
      // show the load error, not Cartesia's field.
      if (!inSettings) {
        setLocalVoice(true);
        return;
      }
      const known = tts !== null || boot !== null;
      setLocalVoice(known ? tts === 'local' || (tts === null && boot === 'local') : null);
    }).catch((err: unknown) => {
      console.error('[VoicePicker] could not load voices', err);
      setLoad('failed');
      setLocalVoice(inSettings ? null : true);
    });
  }, [inSettings]);

  // Free the sample's blob when it is replaced, and when the page closes.
  useEffect(() => () => { if (sample) URL.revokeObjectURL(sample.url); }, [sample]);

  async function save(voice: string): Promise<void> {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await writeVoice(voice);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  /** The saved voice moves only once the vault has it, so it never shows one that wasn't saved. */
  async function writeVoice(voice: string): Promise<void> {
    let ok = false;
    try {
      const res = await apiFetch('/api/vault/secrets/channel.voice.tts_voice', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: voice }),
      });
      ok = res.ok;
      if (!ok) console.error(`[VoicePicker] could not save the voice (${res.status})`);
    } catch (err) {
      console.error('[VoicePicker] could not save the voice', err);
      ok = false;
    }
    if (ok) {
      commit(voice);
      setChoice(voice);
      setStatus('Saved. The next call uses this voice.');
      return;
    }
    // A failed reply is not proof nothing was written (the vault audits after the write),
    // so show what the vault holds now.
    try {
      const res = await apiFetch('/api/speech/voices');
      if (res.ok) {
        const body = await res.json() as VoicesResponse;
        const current = typeof body.selected === 'string' ? body.selected : '';
        commit(current);
        if (current === voice) setChoice(voice);
        setStatus(current === voice ? 'Saved. The next call uses this voice.' : 'Could not save the voice.');
        return;
      }
      console.error(`[VoicePicker] could not re-read the saved voice (${res.status})`);
    } catch (err) {
      console.error('[VoicePicker] could not re-read the saved voice', err);
    }
    commit('');
    setStatus('Could not confirm the voice. Reload the page to see the saved one.');
  }

  /** Record what the vault holds. In setup the card is the saved voice; in settings the form keeps the owner's pick. */
  function commit(voice: string): void {
    setSaved(voice);
    if (!inSettings) setChoice(voice);
  }

  async function preview(voice: string, label: string): Promise<void> {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    const audio = audioRef.current;
    if (audio) {
      audio.src = SILENCE;
      // Only unlocks the player; the sample's own play() below reports any refusal.
      audio.play().catch(() => undefined);
    }
    setFetchingSample(true);
    setSampleStatus(`Loading a sample of ${label}…`);
    try {
      const res = await apiFetch('/api/speech/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice }),
      });
      if (!res.ok) {
        // The player now holds the unlocking silence, not the last sample: hide it.
        setSample(null);
        setSampleStatus(res.status === 429
          ? 'Too many samples in a minute. Try again shortly.'
          : `Could not make a sample of ${label} (${res.status}).`);
        return;
      }
      const blob = await res.blob();
      if (!mountedRef.current) return;
      const url = URL.createObjectURL(blob);
      setSample({ voice, label, url });
      setSampleStatus('');
      if (!audio) return;
      audio.src = url;
      try {
        await audio.play();
      } catch (err) {
        // The player stays on screen, so its own play button still works.
        console.error('[VoicePicker] the browser did not start the sample', err);
        setSampleStatus(err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Press play on the player to hear it.'
          : `Could not play the sample${err instanceof DOMException ? ` (${err.name})` : ''}.`);
      }
    } catch (err) {
      console.error('[VoicePicker] could not load the sample', err);
      setSample(null);
      setSampleStatus('Could not load the sample.');
    } finally {
      fetchingRef.current = false;
      if (mountedRef.current) setFetchingSample(false);
    }
  }

  function playButton(voice: string, label: string): JSX.Element {
    return (
      <button
        type="button"
        className="btn btn-secondary btn-sm voice-play"
        aria-label={`Hear ${label}`}
        // aria-disabled, not disabled, while a sample loads: a disabled button drops the focus.
        disabled={voice.length === 0}
        aria-disabled={fetchingSample ? true : undefined}
        onClick={() => { void preview(voice, label); }}
      >
        ▶ Play
      </button>
    );
  }

  const player = (
    <>
      {/* Always mounted, so a click can unlock it before the sample exists. */}
      <div className="voice-sample" hidden={!sample}>
        {sample && <span>{sample.label}</span>}
        <audio
          ref={audioRef}
          controls
          onError={(e) => {
            const code = e.currentTarget.error?.code;
            console.error('[VoicePicker] the sample did not play', e.currentTarget.error);
            setSampleStatus(`This browser could not play the sample${code ? ` (media error ${code})` : ''}.`);
          }}
        />
      </div>
      {sampleStatus && <p className="setup-status" role="status">{sampleStatus}</p>}
    </>
  );

  const heading = inSettings ? null : <h3>Curia’s voice</h3>;
  const notice = (text: string): JSX.Element => (
    <div className="voice-picker">
      {heading}
      <p className="setup-status" role="status">{text}</p>
    </div>
  );

  if (localVoice === null) return notice(load === 'failed' ? 'Could not load voices.' : 'Loading voices…');
  // Unread, the saved voice would show as an empty field: say so instead.
  if (load === 'failed') return notice('Could not load voices.');

  if (localVoice !== true) {
    const trimmed = voiceId.trim();
    return (
      <div className="voice-picker">
        <p className="setup-lede">Cartesia speaks with a voice ID from play.cartesia.ai. A Pocket name such as alba is not one.</p>
        <label className="setup-field voice-field">
          Cartesia voice ID
          <span className="voice-input-row">
            <input value={voiceId} placeholder="a voice ID" onChange={(e) => setVoiceId(e.target.value)} />
            {playButton(isCartesiaVoiceId(trimmed) ? trimmed : '', 'this voice')}
          </span>
        </label>
        {trimmed.length > 0 && !isCartesiaVoiceId(trimmed) && <p className="setup-status">{CARTESIA_VOICE_HINT}</p>}
        {player}
        <SaveRow
          disabled={saving || !isCartesiaVoiceId(trimmed) || trimmed === saved}
          status={status}
          onSave={() => { void save(trimmed); }}
        />
      </div>
    );
  }

  // Local speech was chosen, but this process still runs Cartesia: its catalogue is not Pocket's.
  if (catalogue === 'cartesia') {
    return notice('On-server voices appear once Curia restarts with speech on this server. Alba is used until you choose another.');
  }

  const customVoice = customOpen ? custom.trim() : '';
  const pending = customVoice || choice;
  const named = voices.find((voice) => voice.id === saved);

  return (
    <div className="voice-picker">
      {heading}
      {!inSettings && (
        <p className="setup-lede">
          {named ? `${named.name} is already selected. A change applies to the next call.` : 'Choose a voice. A change applies to the next call.'}
        </p>
      )}
      <ChoiceGroup
        label="Spoken voice"
        value={customVoice ? null : choice}
        disabled={saving}
        onChange={(voice) => {
          if (inSettings) {
            setChoice(voice);
            setCustom('');
            setStatus('');
          } else {
            void save(voice);
          }
        }}
        options={voices.map((voice) => ({
          value: voice.id,
          title: voice.name,
          description: voice.credit,
          trailing: playButton(voice.id, voice.name),
        }))}
      />
      {player}
      {inSettings && (
        <>
          <details className="voice-custom" open={customOpen} onToggle={(e) => setCustomOpen(e.currentTarget.open)}>
            <summary>Use a custom voice…</summary>
            <label className="setup-field voice-field">
              Voice name
              <span className="setup-hint">Another catalog name, or the name of a wav in the models volume.</span>
              <span className="voice-input-row">
                <input value={custom} placeholder="e.g. my-voice" onChange={(e) => { setCustom(e.target.value); setStatus(''); }} />
                {playButton(CUSTOM_VOICE.test(customVoice) ? customVoice : '', customVoice || 'this voice')}
              </span>
            </label>
            {customVoice.length > 0 && !CUSTOM_VOICE.test(customVoice) && (
              <p className="setup-status">Letters, numbers, - and _ only, up to 64.</p>
            )}
          </details>
          <SaveRow
            disabled={saving || pending === saved || pending.length === 0 || (customVoice.length > 0 && !CUSTOM_VOICE.test(customVoice))}
            status={status}
            onSave={() => { void save(pending); }}
          />
        </>
      )}
      {!inSettings && status && <p className="setup-status">{status}</p>}
    </div>
  );
}

function SaveRow(props: { disabled: boolean; status: string; onSave: () => void }): JSX.Element {
  return (
    <div className="autonomy-save-row">
      <button type="button" className="btn btn-primary" disabled={props.disabled} onClick={props.onSave}>Save voice</button>
      {props.status && <span className="autonomy-save-status" role="status">{props.status}</span>}
    </div>
  );
}
