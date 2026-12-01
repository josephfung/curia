// VoicePicker — Curia's spoken voice (#2470, #2834).
//
// The cards come from the server, each with its own play button (voice-preview.tsx), so
// any voice can be heard without choosing it. Two variants:
// - setup: picking a card saves it, as every Setup choice does.
// - settings (Behaviour → Spoken voice): picking only changes the form; Save voice writes
//   it. Also takes a custom voice (another catalog name, or a wav in the models volume;
//   the speech service rejects a path), and a Cartesia voice ID when TTS is Cartesia.
import { useEffect, useRef, useState, type JSX } from 'react';
import { apiFetch } from '../api';
import { CARTESIA_VOICE_HINT, isCartesiaVoiceId } from './cartesia-voice';
import { ChoiceGroup } from './setup/setup-ui';
import { useVoicePreview } from './voice-preview';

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
  const preview = useVoicePreview();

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
      } else if (tts === 'cartesia' && (voicesRes.status === 401 || voicesRes.status === 404)) {
        // The voice routes exist only once this process speaks. Cartesia does not start
        // without a saved voice ID, so a first-time Cartesia install lands here. The
        // unregistered path answers 401 (the bearer hook runs before the catch-all), not
        // 404, so any failed read shows the empty field: the first ID can be saved (#2834).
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

  /** A Cartesia ID saved before Cartesia has booted takes effect only after a restart. */
  function savedNote(): string {
    return inSettings && localVoice === false && catalogue !== 'cartesia'
      ? 'Saved. Restart Curia to use it.'
      : 'Saved. The next call uses this voice.';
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
      setStatus(savedNote());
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
        setStatus(current === voice ? savedNote() : 'Could not save the voice.');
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

  const player = (
    <>
      {preview.element}
      {preview.status && <p className="setup-status" role="status">{preview.status}</p>}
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
    // Preview speaks with the provider this process booted with. Until that is Cartesia
    // (a first voice, or a switch from local), a Cartesia ID cannot be heard yet.
    const speaking = catalogue === 'cartesia';
    return (
      <div className="voice-picker">
        <p className="setup-lede">Cartesia speaks with a voice ID from play.cartesia.ai. A Pocket name such as alba is not one.</p>
        <label className="setup-field voice-field">
          Cartesia voice ID
          <span className="voice-input-row">
            <input value={voiceId} placeholder="a voice ID" onChange={(e) => setVoiceId(e.target.value)} />
            {speaking && preview.button('cartesia', isCartesiaVoiceId(trimmed) ? trimmed : '', 'this voice')}
          </span>
        </label>
        {trimmed.length > 0 && !isCartesiaVoiceId(trimmed) && <p className="setup-status">{CARTESIA_VOICE_HINT}</p>}
        {!speaking && <p className="setup-status">Save the voice ID, then restart Curia to hear it and use it on calls.</p>}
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
          trailing: preview.button(voice.id, voice.id, voice.name),
        }))}
      />
      {player}
      <p className="setup-hint">The samples are Pocket voices. An install on SPEECH_TTS=kokoro speaks in Kokoro's configured voice instead.</p>
      {inSettings && (
        <>
          <details className="voice-custom" open={customOpen} onToggle={(e) => setCustomOpen(e.currentTarget.open)}>
            <summary>Use a custom voice…</summary>
            <label className="setup-field voice-field">
              Voice name
              <span className="setup-hint">Another catalog name, or the name of a wav in the models volume.</span>
              <span className="voice-input-row">
                <input value={custom} placeholder="e.g. my-voice" onChange={(e) => { setCustom(e.target.value); setStatus(''); }} />
                {preview.button('custom', CUSTOM_VOICE.test(customVoice) ? customVoice : '', customVoice || 'this voice')}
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
