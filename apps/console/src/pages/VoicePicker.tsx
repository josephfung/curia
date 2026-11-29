// VoicePicker — six cards, alba already chosen (#2470).
//
// The cards come from the server. A preview plays the fixed sentence for the
// selected card. The override is only on the Personality page: another catalog
// name, or a wav in the models volume. The speech service rejects a path.
import { useEffect, useRef, useState, type JSX } from 'react';
import { apiFetch } from '../api';
import { ChoiceGroup } from './setup/setup-ui';

interface VoiceCard {
  id: string;
  name: string;
  credit: string;
}

interface VoicesResponse {
  selected: string;
  voices: VoiceCard[];
}

export function VoicePicker(props: { allowOverride?: boolean }): JSX.Element {
  const [voices, setVoices] = useState<VoiceCard[]>([]);
  const [selected, setSelected] = useState('');
  const [override, setOverride] = useState('');
  const [status, setStatus] = useState('');
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  // One save at a time: replies can arrive out of order, and the card must match the last write.
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    void apiFetch('/api/speech/voices').then(async (res) => {
      if (!res.ok) { setLoad('failed'); return; }
      const body = await res.json() as VoicesResponse;
      setVoices(body.voices);
      setSelected(typeof body.selected === 'string' ? body.selected : '');
      setLoad('ready');
    }).catch(() => {
      setLoad('failed');
    });
  }, []);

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

  /** The card moves only once the vault has the voice, so it never shows one that wasn't saved. */
  async function writeVoice(voice: string): Promise<void> {
    let saved = false;
    try {
      const res = await apiFetch('/api/vault/secrets/channel.voice.tts_voice', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: voice }),
      });
      saved = res.ok;
    } catch {
      saved = false;
    }
    if (saved) {
      setSelected(voice);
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
        setSelected(current);
        setStatus(current === voice ? 'Saved. The next call uses this voice.' : 'Could not save the voice.');
        return;
      }
    } catch {
      // Fall through: the saved voice is unknown.
    }
    setSelected('');
    setStatus('Could not confirm the voice. Reload the page to see the saved one.');
  }

  async function preview(voice: string): Promise<void> {
    setStatus('Playing a sample…');
    let sample: Blob;
    try {
      const res = await apiFetch('/api/speech/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice }),
      });
      if (!res.ok) {
        setStatus('The sample is not ready yet.');
        return;
      }
      sample = await res.blob();
    } catch {
      setStatus('Could not load the sample.');
      return;
    }
    const url = URL.createObjectURL(sample);
    const audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    try {
      await audio.play();
      setStatus('');
    } catch {
      // Autoplay refused: onended never fires, so free the blob here.
      URL.revokeObjectURL(url);
      setStatus('The browser blocked playback.');
    }
  }

  if (load !== 'ready') {
    return (
      <div className="voice-picker">
        <h3>Voice</h3>
        <p className="setup-lede">{load === 'failed' ? 'Could not load voices.' : 'Loading voices…'}</p>
      </div>
    );
  }

  const named = voices.find((voice) => voice.id === selected);

  return (
    <div className="voice-picker">
      <h3>Voice</h3>
      <p className="setup-lede">
        {named ? `${named.name} is already selected. A change applies to the next call.` : 'Choose a voice. A change applies to the next call.'}
      </p>
      <ChoiceGroup
        label="Spoken voice"
        value={selected}
        disabled={saving}
        onChange={(voice) => { void save(voice); }}
        options={voices.map((voice) => ({ value: voice.id, title: voice.name, description: voice.credit }))}
      />
      <button type="button" className="btn" onClick={() => { void preview(selected); }}>Hear this voice</button>
      {props.allowOverride && (
        <label className="voice-override">
          Another voice
          <input
            value={override}
            placeholder="a catalog name, or a wav in the models volume"
            onChange={(e) => setOverride(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={saving || !/^[A-Za-z0-9_-]{1,64}$/.test(override)}
            onClick={() => { void save(override); }}
          >
            Use this name
          </button>
        </label>
      )}
      {status && <p className="setup-status">{status}</p>}
    </div>
  );
}
