// The channel steps (#2358): Email, Messaging, Voice, and the Business Apps steps, Email &
// calendar and Google Workspace (#2683). Both email steps carry the Nylas sign-in panel (#2863).
// On Email & calendar the panel collapses once every check passes, and the line under Connect
// with Google names a connected mailbox or says none is connected yet (#2909).
// Each takes its credentials inline (ChannelForms.tsx) and shows its live check from the Setup
// checklist.
// Messaging and Voice also save the route the operator picks, which their checks read.
import { useEffect, useRef, useState, type JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { ConnectWithGoogle } from '../../components/ConnectWithGoogle.js';
import { EmailAccountsSection } from '../../components/EmailAccountsSection.js';
import { NylasSignInSetupSection } from '../../components/NylasSignInSetupSection.js';
import { GoogleWorkspaceSignIn } from '../../components/GoogleWorkspaceSignIn.js';
import { apiFetch } from '../../api';
import { saveSetupFields, type MessagingRoute, type SetupFields, type VoiceRoute } from './setup-api.js';
import { atSentenceStart, sharedLatestSaver, type ChecklistTask } from './setup-steps.js';
import { ChoiceGroup, StatusLine, StepFooter } from './setup-ui.js';
import { VoicePicker } from '../VoicePicker';
import {
  ChannelCredentialsForm,
  PrincipalIdentityField,
  turnOnChannelIfReady,
  VaultKeysForm,
  type FieldGroupHandle,
  type FieldSpec,
  type VaultFieldSpec,
} from './ChannelForms.js';

export const DOCS_ORIGIN = 'https://docs.meetcuria.com';

interface StepProps {
  task: ChecklistTask | undefined;
  principal: string;
  onSaved: () => Promise<void>;
  onContinue: () => void;
  onHelp?: () => void;
}

/**
 * The step's one button (#2358, owner review): Save and continue saves anything still typed in
 * every field group on the step (each group also has its own Save button, #2683), and moves
 * on only when all of them saved. A failure stays on the step, with the error under its field.
 */
export function useSaveAndContinue(onContinue: () => void) {
  const groups = useRef(new Map<string, FieldGroupHandle>());
  const [saving, setSaving] = useState(false);
  const register = (name: string) => (handle: FieldGroupHandle | null) => {
    if (handle) groups.current.set(name, handle);
    else groups.current.delete(name);
  };
  async function saveAndContinue(): Promise<void> {
    setSaving(true);
    try {
      // A snapshot: a handle re-registered during a flush (its step's state changed) must not be visited twice.
      for (const group of [...groups.current.values()]) {
        if (!(await group.flush())) return;
      }
      onContinue();
    } finally {
      setSaving(false);
    }
  }
  return { register, saveAndContinue, saving };
}

export function SaveAndContinue(props: { save: ReturnType<typeof useSaveAndContinue>; onHelp?: () => void }): JSX.Element {
  return (
    <StepFooter
      primary={props.save.saving ? 'Saving…' : 'Save and continue'}
      primaryDisabled={props.save.saving}
      onPrimary={() => void props.save.saveAndContinue()}
      onHelp={props.onHelp}
    />
  );
}

/** The step's live check and its guide. */
function TaskStatus({ task }: { task: ChecklistTask | undefined }): JSX.Element {
  return (
    <>
      {task?.status === 'done' && <StatusLine kind="ok">{task.detail ?? 'Done.'}</StatusLine>}
      {task && task.status !== 'done' && (
        <StatusLine kind={task.restart_required ? 'attention' : 'neutral'}>
          {task.restart_required ? 'Saved. Turns on when you apply and restart at the end.' : task.detail ?? 'Not set up yet.'}
        </StatusLine>
      )}
      {task?.docs_url && (
        <div className="setup-actions">
          <a className="setup-link" href={`${DOCS_ORIGIN}${task.docs_url}`} target="_blank" rel="noopener noreferrer">Setup guide</a>
        </div>
      )}
    </>
  );
}

// The one key both email steps use. Asked for on each page, so neither step sends the
// operator somewhere Setup doesn't let them go (Settings is behind Setup).
const NYLAS_KEY_FIELD: readonly FieldSpec[] = [{ key: 'nylas_api_key', label: 'Nylas API key', hint: 'from dashboard-v3.nylas.com' }];

/** For the Nylas panel's "Restart Curia" line: a key saved after boot needs Apply & restart. */
const APPLY_LINK = <Link to="/setup" search={{ step: 'apply' }}>Go to Apply &amp; restart</Link>;

export function EmailStep({ task, onSaved, onContinue, onHelp }: StepProps): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const save = useSaveAndContinue(onContinue);
  // The Nylas panel reads the key itself; remount it after a save so it checks again and
  // registers the callback (#2863: Connect with Google stayed off until the later step did).
  const [keyVersion, setKeyVersion] = useState(0);

  // Connect with Google adds Curia's first mailbox and turns the channel on before it restarts
  // Curia (#2888). A mailbox added another way (a pasted grant ID) leaves the channel off, so on
  // arrival turn it on if the key and a mailbox are both there; the step's check then reads
  // restart_required, not "add the key".
  const taskDone = task?.status === 'done';
  useEffect(() => {
    if (taskDone) return;
    let cancelled = false;
    void (async () => {
      try {
        if (await turnOnChannelIfReady('email') && !cancelled) await onSaved();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not turn on email.');
      }
    })();
    return () => { cancelled = true; };
    // Once per arrival; mailboxChanged covers changes made on this step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A mailbox added or connected: the channel turns on once it has both the key and a mailbox.
  async function mailboxChanged(): Promise<void> {
    setError(null);
    try {
      await turnOnChannelIfReady('email');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not turn on email.');
    }
    await onSaved();
  }

  return (
    <div>
      <h2>Curia’s own email</h2>
      <p className="setup-lede">A dedicated mailbox Curia sends and receives from. Add your Nylas API key, then connect Curia’s mailbox.</p>
      <ChannelCredentialsForm
        channel="email"
        fields={NYLAS_KEY_FIELD}
        ref={save.register('key')}
        incompleteNote="Saved. Now connect Curia’s mailbox below."
        onChanged={async () => { setKeyVersion((v) => v + 1); await onSaved(); }}
      />
      <div className="setup-panel">
        {/* Curia's own sign-in may use a key saved on this boot: it restarts Curia itself (#2888). */}
        <NylasSignInSetupSection key={keyVersion} target="curia" keyLocation="in the field above" restartAction={APPLY_LINK} onChanged={() => { void onSaved(); }} />
      </div>
      <div className="setup-section">
        <span className="setup-section-label">Curia’s mailbox</span>
        <span className="setup-hint">Connect a Google account for Curia to send from. Connecting it restarts Curia, which then starts it.</span>
      </div>
      <EmailAccountsSection showHeading={false} onChanged={() => void mailboxChanged()} />
      {error && <p className="setup-status attention" role="alert">{error}</p>}
      <TaskStatus task={task} />
      <SaveAndContinue save={save} onHelp={onHelp} />
    </div>
  );
}

/** What GET /api/registry/principal-mailboxes told this step. A failed read is unknown, not "none". */
type MailboxRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; addresses: string[]; count: number };

function usePrincipalMailboxAddresses(): MailboxRead {
  const [read, setRead] = useState<MailboxRead>({ kind: 'loading' });
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/registry/principal-mailboxes');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as { mailboxes?: unknown };
        if (!Array.isArray(body.mailboxes)) throw new Error('mailbox list was not a list');
        const addresses: string[] = [];
        for (const row of body.mailboxes) {
          if (typeof row !== 'object' || row === null || !('address' in row) || typeof row.address !== 'string') continue;
          const trimmed = row.address.trim();
          if (trimmed !== '') addresses.push(trimmed);
        }
        if (!cancelled) setRead({ kind: 'ready', addresses, count: body.mailboxes.length });
      } catch (err) {
        // The list failed: don't claim a mailbox is missing. Ids and addresses stay out of the log.
        console.error('[SignInStep] could not read principal mailboxes:', err instanceof Error ? err.message : 'unknown error');
        if (!cancelled) setRead({ kind: 'error' });
      }
    })();
    return () => { cancelled = true; };
  }, []);
  return read;
}

/**
 * The line under Connect with Google. Checklist "done" means Nylas sign-in is ready, not that
 * a mailbox is connected, so this line never says "Done". It names a connected mailbox, or
 * says none is connected yet and that Setup does not require one.
 */
function mailboxSignInLine(principal: string, signInReady: boolean, read: MailboxRead): { kind: 'ok' | 'attention' | 'neutral'; text: string } {
  if (read.kind === 'loading') return { kind: 'neutral', text: 'Checking mailboxes…' };
  if (read.kind === 'error') return { kind: 'attention', text: 'Could not check whether a mailbox is connected.' };
  if (read.addresses.length > 0) return { kind: 'ok', text: `Connected: ${read.addresses.join(', ')}` };
  // A row whose address Nylas hasn't returned (the deferred single-mailbox fallback) is connected.
  if (read.count > 0) return { kind: 'ok', text: 'A mailbox is connected. Its address isn’t available yet.' };
  const missing = `${atSentenceStart(principal)}’s mailbox isn’t connected yet; they can also do it in the first conversation. This isn’t needed to finish Setup.`;
  return { kind: 'neutral', text: signInReady ? `Ready to connect. ${missing}` : missing };
}

export function SignInStep({ task, principal, onSaved, onContinue, onHelp }: StepProps): JSX.Element {
  const save = useSaveAndContinue(onContinue);
  // The Nylas panel reads the key itself; remount it after a save so it checks again.
  const [keyVersion, setKeyVersion] = useState(0);
  const mailboxes = usePrincipalMailboxAddresses();
  // Done on this step means sign-in is ready, not that a mailbox is connected.
  const mailboxLine = mailboxSignInLine(principal, task?.status === 'done', mailboxes);
  return (
    <div>
      <h2>{atSentenceStart(principal)}’s email and calendar</h2>
      <p className="setup-lede">
        Lets {principal} connect their own Google account by signing in, with no grant IDs to copy. It uses the same Nylas key as
        the Email step. A connected mailbox isn’t needed to finish Setup: {principal} can connect it in the first conversation.
      </p>
      <ChannelCredentialsForm
        channel="email"
        fields={NYLAS_KEY_FIELD}
        ref={save.register('key')}
        incompleteNote="Saved. Curia’s own mailbox is connected in the Email step."
        onChanged={async () => { setKeyVersion((v) => v + 1); await onSaved(); }}
      />
      <div className="setup-panel">
        <NylasSignInSetupSection
          key={keyVersion}
          collapseWhenReady
          keyLocation="in the field above"
          restartAction={APPLY_LINK}
          onChanged={() => { void onSaved(); }}
        />
      </div>
      <div className="setup-actions">
        <ConnectWithGoogle target="principal" hideUnlessReady />
      </div>
      <StatusLine kind={mailboxLine.kind}>{mailboxLine.text}</StatusLine>
      {task?.docs_url && (
        <div className="setup-actions">
          <a className="setup-link" href={`${DOCS_ORIGIN}${task.docs_url}`} target="_blank" rel="noopener noreferrer">Setup guide</a>
        </div>
      )}
      <SaveAndContinue save={save} onHelp={onHelp} />
    </div>
  );
}

const GOOGLE_FIELDS: readonly VaultFieldSpec[] = [
  { key: 'curia_google_email', label: 'Curia’s Google address', placeholder: 'curia@example.com', plain: true, email: true },
  { key: 'google_oauth_client_id', label: 'OAuth client ID', hint: 'from Google Cloud', plain: true },
  { key: 'google_oauth_client_secret', label: 'OAuth client secret' },
];

/**
 * Curia's own Google account for Docs, Sheets and Drive (#2683). Required: the deep dive in the
 * principal's first conversation delivers its drafts as Google Docs. Done means signed in and
 * Google still accepting the token, so the step's own sign-in line is its status.
 */
export function GoogleWorkspaceStep({ task, principal, onSaved, onContinue, onHelp }: StepProps): JSX.Element {
  const save = useSaveAndContinue(onContinue);
  // Bumped when a field saves, so the sign-in panel checks again.
  const [fieldsVersion, setFieldsVersion] = useState(0);
  // Every field filled in, typed or saved: Sign in as Curia saves what is typed, then starts.
  const [filled, setFilled] = useState(false);
  const fieldsRef = useRef<FieldGroupHandle | null>(null);
  const registerFields = save.register('google');
  const done = task?.status === 'done';
  // Curia's mailbox address, offered for the address field (#2911). Curia's sign-in callback refuses
  // and revokes a sign-in as a different account, so the operator corrects an address that isn't
  // Curia's Google account (a mailbox that isn't Google, or an alias) before signing in.
  const [prefill, setPrefill] = useState<{ key: string; value: string; note: string }>();
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/registry/email-accounts');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { accounts } = await res.json() as { accounts: Array<{ selfEmail: string; enabled: boolean; hasGrant: boolean }> };
        // A cleared grant can leave a row enabled: only a connected mailbox is Curia's address.
        // With two connected mailboxes the Workspace identity is ambiguous: a wrong default would
        // make the sign-in revoke the intended account's grant, so offer nothing.
        const connected = accounts.filter((a) => a.enabled && a.hasGrant);
        const email = connected.length === 1 ? connected[0]!.selfEmail : undefined;
        if (!cancelled && email) setPrefill({ key: 'curia_google_email', value: email, note: 'From Curia’s mailbox' });
      } catch (err) {
        console.error('[GoogleWorkspaceStep] could not read Curia’s mailbox', err);
      }
    })();
    return () => { cancelled = true; };
  }, []);
  return (
    <div>
      <h2>Google Workspace</h2>
      <p className="setup-lede">
        Lets Curia work in Google Docs, Sheets and Drive from its own Google account, and share files with {principal}.
        In the first conversation Curia delivers its drafts to {principal} as Google Docs, so this step is needed to finish Setup.
      </p>
      <VaultKeysForm
        ref={(handle) => { registerFields(handle); fieldsRef.current = handle; }}
        fields={GOOGLE_FIELDS}
        prefill={prefill}
        onChanged={async () => { setFieldsVersion((v) => v + 1); await onSaved(); }}
        onFilledChange={setFilled}
      />
      <div className="setup-note">
        You can reuse the Google Cloud project and Web application OAuth client from {principal}’s email &amp; calendar.
        Enable the Drive, Docs and Sheets APIs there. Google shows a client secret only once, so on that client
        choose <b>Add secret</b> and paste the new one here; keep the old secret, which Nylas still uses.
      </div>
      <GoogleWorkspaceSignIn
        refreshKey={fieldsVersion}
        fieldsFilled={filled}
        beforeSignIn={() => fieldsRef.current?.flush() ?? Promise.resolve(true)}
        // The checklist caches nothing the panel doesn't: when they disagree, re-read it.
        onStatus={(state) => { if ((state === 'signed_in') !== done) void onSaved(); }}
      />
      {task?.docs_url && (
        <div className="setup-actions">
          <a className="setup-link" href={`${DOCS_ORIGIN}${task.docs_url}`} target="_blank" rel="noopener noreferrer">Guide: Google Cloud setup</a>
        </div>
      )}
      <SaveAndContinue save={save} onHelp={onHelp} />
    </div>
  );
}

interface RouteStepProps extends StepProps {
  fields: SetupFields;
  /** The principal's contact, for their id on Signal, SMS or Slack. */
  contactId: string | null;
}

const MESSAGING_CHOICES: Array<{ id: MessagingRoute; title: string; desc: (p: string) => string; tag?: string }> = [
  { id: 'app', title: 'Curia app', desc: (p) => `Installs on ${p}’s phone from a link. No phone number needed.`, tag: 'Recommended' },
  { id: 'signal', title: 'Signal', desc: () => 'For someone who already uses Signal. Needs a number for Curia.' },
  { id: 'sms', title: 'Text message (SMS)', desc: () => 'Works on any phone. Needs a Telnyx number.' },
  { id: 'slack', title: 'Slack', desc: () => 'For someone who lives in Slack. Needs Curia’s Slack app in their workspace.' },
];

// Each route's credentials, in the words of the Setup page (the catalog's labels are the
// Settings page's). Keys are src/channels/catalog.ts's.
const ROUTE_FIELDS: Record<Exclude<MessagingRoute, 'app'>, readonly FieldSpec[]> = {
  signal: [
    { key: 'phone_number', label: 'Curia’s Signal number', placeholder: '+14165550142', phone: true },
    { key: 'socket_path', label: 'Signal server socket', hint: 'where signal-cli listens', placeholder: '/var/run/signal-cli/socket' },
  ],
  sms: [
    { key: 'api_key', label: 'Telnyx API key' },
    { key: 'from_number', label: 'Curia’s number', placeholder: '+14165550188', phone: true },
    { key: 'webhook_public_key', label: 'Telnyx webhook public key' },
  ],
  slack: [
    { key: 'bot_token', label: 'Slack bot token', placeholder: 'xoxb-…' },
    { key: 'app_token', label: 'Slack app-level token', placeholder: 'xapp-…' },
  ],
};

const IDENTITY_LABEL: Record<Exclude<MessagingRoute, 'app'>, { noun: string; placeholder: string }> = {
  signal: { noun: 'Signal number', placeholder: '+14165550100' },
  sms: { noun: 'mobile number', placeholder: '+14165550100' },
  slack: { noun: 'Slack member ID', placeholder: 'U0123ABCD' },
};

/**
 * The route saved one pick at a time, newest last (createLatestSaver). While a pick is
 * unsaved the screen shows it; otherwise it follows what is stored, so a failed save shows
 * the stored route again. The step stays mounted across refreshes, so keyboard focus holds.
 * The save queue outlives the step (`sharedLatestSaver` under `key`), so picks made either
 * side of a visit to another step still save in order.
 */
function useRoute<T extends string>(key: string, storedRoute: T | null, save: (next: T) => Promise<void>, onSaved: () => Promise<void>) {
  const [route, setRoute] = useState<T | null>(storedRoute);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(0);
  const stored = useRef(storedRoute);
  stored.current = storedRoute;
  // The latest save, not the first render's: Messaging's reads the current voice route.
  const latestSave = useRef(save);
  latestSave.current = save;
  const saver = sharedLatestSaver(key, (next: T) => latestSave.current(next));
  useEffect(() => {
    if (pending.current === 0) setRoute(storedRoute);
  }, [storedRoute]);

  async function pick(next: T): Promise<void> {
    setRoute(next);
    setError(null);
    pending.current++;
    let failed = false;
    try {
      await saver(next);
    } catch (err) {
      failed = true;
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      pending.current--;
    }
    if (pending.current > 0) return;
    // Re-read the checklist and the stored route. After a failure the screen shows what is
    // stored, even when that didn't change (so the effect above wouldn't fire).
    await onSaved();
    if (failed) setRoute(stored.current);
  }
  return { route, error, pick };
}

export function MessagingStep({ task, principal, fields, contactId, onSaved, onContinue, onHelp }: RouteStepProps): JSX.Element {
  const { route, error, pick } = useRoute<MessagingRoute>('messaging-route', fields.messagingRoute, async (next) => {
    // Voice follows messaging until the operator picks it: Signal for Signal, else the app.
    await saveSetupFields({
      messagingRoute: next,
      ...(fields.voiceRoute === null ? { voiceRoute: next === 'signal' ? 'signal' : 'app' } : {}),
    });
  }, onSaved);
  const save = useSaveAndContinue(onContinue);

  return (
    <div>
      <h2>How should Curia message {principal}?</h2>
      <p className="setup-lede">Pick the one {principal} will use day to day. You can add more later.</p>
      <ChoiceGroup
        label="Messaging route"
        value={route}
        onChange={(next) => void pick(next)}
        options={MESSAGING_CHOICES.map((c) => ({ value: c.id, title: c.title, description: c.desc(principal), tag: c.tag }))}
      />
      {error && <p className="setup-status attention" role="alert">{error}</p>}
      {route === 'app' && (
        <div className="setup-note">Nothing else to set up here. {atSentenceStart(principal)} installs the app from the link you’ll send when you start onboarding.</div>
      )}
      {route && route !== 'app' && (
        <>
          <ChannelCredentialsForm key={route} ref={save.register('credentials')} channel={route} fields={ROUTE_FIELDS[route]} onChanged={onSaved} />
          <PrincipalIdentityField
            key={`id-${route}`}
            ref={save.register('principal-id')}
            contactId={contactId}
            channel={route}
            label={`${atSentenceStart(principal)}’s ${IDENTITY_LABEL[route].noun}`}
            placeholder={IDENTITY_LABEL[route].placeholder}
            onChanged={onSaved}
          />
          <p className="setup-hint">Nothing is sent to {principal}.</p>
        </>
      )}
      {route && <TaskStatus task={task} />}
      <SaveAndContinue save={save} onHelp={onHelp} />
    </div>
  );
}

type SpeechChoice = 'local' | 'cloud';

interface SpeechHealthView {
  check: 'loading' | 'ok' | 'fail' | 'skipped';
  progress: number | null;
  downloading: boolean;
  message: string;
}

interface StoredSpeech {
  stt: string | null;
  tts: string | null;
}

/** What /api/speech/selection resolved. Nothing stored and no cloud key is null: on-server
 *  speech is saved on Save and continue, so a default the vault doesn't hold never looks set up. */
export function speechChoice(stored: StoredSpeech | null): SpeechChoice | null {
  if (!stored) return null;
  if (stored.stt === 'local' && stored.tts === 'local') return 'local';
  if (stored.stt === 'deepgram' || stored.tts === 'cartesia') return 'cloud';
  return null;
}

/** A provider pair save that stopped partway; `wroteSpeechToText` says which side landed. */
class SpeechPairError extends Error {
  constructor(readonly wroteSpeechToText: boolean) {
    super('speech providers were not saved');
  }
}

async function putLocalSpeech(): Promise<void> {
  let wroteSpeechToText = false;
  for (const key of ['stt_provider', 'tts_provider']) {
    let ok = false;
    try {
      const res = await apiFetch(`/api/vault/secrets/channel.voice.${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'local' }),
      });
      ok = res.ok;
    } catch (err) {
      console.error(`[VoiceStep] could not save ${key}`, err);
      ok = false;
    }
    if (!ok) throw new SpeechPairError(wroteSpeechToText);
    wroteSpeechToText = true;
  }
}

/** How long Save and continue waits for the provider read and the speech probe. */
const SPEECH_READ_WAIT_MS = 15000;

/** One queue shared by every visit of the step, so two pairs never interleave. */
const saveLocalSpeech = sharedLatestSaver<void>('voice-speech', putLocalSpeech);

/** Which write failed. */
export function speechSaveError(wroteSpeechToText: boolean): string {
  if (!wroteSpeechToText) return 'Could not confirm that speech to text was saved. Try Save and continue again.';
  return 'Speech to text was saved. Could not confirm that text to speech was. Try Save and continue again.';
}

function useSpeechHealth(): SpeechHealthView {
  const [view, setView] = useState<SpeechHealthView>({ check: 'loading', progress: null, downloading: false, message: '' });
  useEffect(() => {
    let stop = false;
    async function tick(): Promise<void> {
      try {
        const res = await apiFetch('/api/health');
        if (!res.ok || stop) return;
        const body = await res.json() as {
          checks?: Record<string, string>;
          details?: { speech?: { progress?: number; phase?: string; message?: string; ready?: boolean } };
        };
        const check = body.checks?.speech;
        const detail = body.details?.speech;
        const known = check === 'ok' || check === 'fail' || check === 'skipped' ? check : 'skipped';
        const message = typeof detail?.message === 'string' ? detail.message : '';
        if (!stop) {
          setView({
            check: known,
            progress: typeof detail?.progress === 'number' ? detail.progress : null,
            downloading: detail?.phase === 'downloading' || detail?.phase === 'download'
              || message.toLowerCase().includes('download'),
            message,
          });
        }
      } catch {
        // Keep the last reading. The step retries on the next tick.
      }
    }
    void tick();
    const id = setInterval(() => { void tick(); }, 3000);
    return () => { stop = true; clearInterval(id); };
  }, []);
  return view;
}

/** The saved providers; 'failed' when they could not be read. A failed read is not
 *  "nothing saved": Setup must not write on-server speech over a cloud install. */
function useStoredSpeech(): StoredSpeech | 'failed' | null {
  const [stored, setStored] = useState<StoredSpeech | 'failed' | null>(null);
  useEffect(() => {
    let stop = false;
    void apiFetch('/api/speech/selection').then(async (res) => {
      if (stop) return;
      if (!res.ok) {
        console.error(`[VoiceStep] could not read the speech providers (${res.status})`);
        setStored('failed');
        return;
      }
      const body = await res.json() as { stt?: unknown; tts?: unknown };
      if (stop) return;
      setStored({
        stt: typeof body.stt === 'string' ? body.stt : null,
        tts: typeof body.tts === 'string' ? body.tts : null,
      });
    }).catch((err: unknown) => {
      console.error('[VoiceStep] could not read the speech providers', err);
      if (!stop) setStored('failed');
    });
    return () => { stop = true; };
  }, []);
  return stored;
}

export function VoiceStep({ task, principal, fields, contactId, onSaved, onContinue, onHelp }: RouteStepProps): JSX.Element {
  const { route, error, pick } = useRoute<VoiceRoute>('voice-route', fields.voiceRoute, async (next) => {
    await saveSetupFields({ voiceRoute: next });
  }, onSaved);
  const save = useSaveAndContinue(onContinue);
  const health = useSpeechHealth();
  const stored = useStoredSpeech();
  // Unreachable (or not probed) is not "here but starting". A cloud boot still
  // probes, so a running container stays selectable.
  const reachable = health.check === 'ok' || (health.check === 'fail' && health.message !== 'speech service unreachable');
  const known = stored !== null && stored !== 'failed';
  const speech = known ? speechChoice(stored) : null;
  // Setup offers on-server speech only (#2834). An install on cloud speech keeps it; its
  // keys and voice are changed under Settings, never here. Nothing is offered (or written)
  // until the saved providers have been read. Saved on-server speech stays offered while
  // its container is briefly down, so Save and continue still turns voice on.
  const local = known && (speech === 'local' || (speech === null && reachable));
  const [speechError, setSpeechError] = useState('');

  // Save and continue saves on-server speech when the vault doesn't hold it yet, then turns
  // the voice channel on (local speech has no credential form to do it). Turning voice on
  // never blocks the step (a Bedrock install's voice task is done without calls).
  async function turnOnLocalSpeech(): Promise<boolean> {
    if (speech !== 'local') {
      try {
        await saveLocalSpeech();
      } catch (err) {
        console.error('[VoiceStep] could not save on-server speech', err);
        setSpeechError(speechSaveError(err instanceof SpeechPairError && err.wroteSpeechToText));
        return false;
      }
      setSpeechError('');
      await onSaved();
    }
    try {
      if (await turnOnChannelIfReady('voice')) await onSaved();
    } catch (err) {
      console.error('[VoiceStep] could not turn on the voice channel', err);
      setSpeechError('Speech was saved, but the voice channel could not be turned on. Turn it on under Settings → Channels.');
    }
    return true;
  }
  const registerLocal = save.register('voice-local');
  // Only with a route, while the voice task is not done: a done task (voice running, or
  // Bedrock with no calls) has nothing to turn on.
  const voiceDone = task?.status === 'done';
  // Still reading the providers, or probing a fresh install: whether to save is not known yet.
  const undecided = stored === null || (known && speech === null && health.check === 'loading');
  const latest = useRef({ undecided, local, turnOn: turnOnLocalSpeech });
  latest.current = { undecided, local, turnOn: turnOnLocalSpeech };
  useEffect(() => {
    if ((!local && !undecided) || !route || voiceDone) return;
    // An early click waits for the reads to settle, then does what a late one does.
    const handle: FieldGroupHandle = {
      flush: async () => {
        for (let waited = 0; latest.current.undecided && waited < SPEECH_READ_WAIT_MS; waited += 100) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (latest.current.undecided) {
          setSpeechError('Still checking speech on this server. Try Save and continue again, or reload the page if it keeps happening.');
          return false;
        }
        return latest.current.local ? latest.current.turnOn() : true;
      },
    };
    registerLocal(handle);
    return () => registerLocal(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- registered once per state; the handle reads current state
  }, [local, undecided, speech, route, voiceDone]);

  return (
    <div>
      <h2>How will {principal} talk to Curia?</h2>
      <p className="setup-lede">Voice is required, so {principal} can choose a call or chat for any session.</p>
      <ChoiceGroup<VoiceRoute | 'phone'>
        label="Voice route"
        value={route}
        onChange={(next) => { if (next !== 'phone') void pick(next); }}
        options={[
          { value: 'app', title: 'In the Curia app', description: `${atSentenceStart(principal)} taps to call from the phone app or the console.`,
            tag: fields.messagingRoute === 'app' ? 'Matches messaging' : undefined },
          { value: 'signal', title: 'Signal call', description: `${atSentenceStart(principal)} calls Curia’s Signal number.`,
            tag: fields.messagingRoute === 'signal' ? 'Matches messaging' : undefined },
          // Telnyx phone calls are out of scope for #2358; shown so the gap is visible, not explained.
          { value: 'phone', title: 'Phone', description: 'Call Curia on a dedicated phone line (coming soon).', disabled: true },
        ]}
      />
      {error && <p className="setup-status attention" role="alert">{error}</p>}
      {route && speech === 'cloud' && (
        <div className="setup-note">Speech on this install is set up under Settings → Channels → Voice, and Curia’s voice under Settings → Behaviour → Spoken voice.</div>
      )}
      {route && stored === 'failed' && (
        <p className="setup-status attention" role="alert">Could not read the speech settings. Reload the page to try again.</p>
      )}
      {route && undecided && (
        <p className="setup-status">Checking speech on this server…</p>
      )}
      {route && speechError && <p className="setup-status attention" role="alert">{speechError}</p>}
      {route && known && speech === null && health.check !== 'loading' && !reachable && (
        <div className="setup-note">
          Speech isn’t running on this server, so calls can’t be set up here yet. Continue for now; voice is set up
          later under Settings → Channels → Voice (docs/dev/voice-setup.md).
        </div>
      )}
      {route && local && (
        <>
          {health.downloading && (
            <p className="setup-status">
              Speech models are downloading{health.progress != null ? ` (${Math.round(health.progress * 100)}%)` : ''}. This step keeps checking.
            </p>
          )}
          {health.check === 'fail' && !health.downloading && (
            <p className="setup-status">The speech service isn't reachable yet. This step keeps checking.</p>
          )}
          <VoicePicker variant="setup" />
        </>
      )}
      {/* A Signal call needs the Signal channel itself; Messaging collects it when that is
          Signal too, so ask here only when it isn't. */}
      {route === 'signal' && fields.messagingRoute !== 'signal' && (
        <ChannelCredentialsForm ref={save.register('signal')} channel="signal" fields={ROUTE_FIELDS.signal} onChanged={onSaved} />
      )}
      {route === 'signal' && fields.messagingRoute !== 'signal' && (
        <PrincipalIdentityField
          contactId={contactId}
          channel="signal"
          ref={save.register('principal-signal')}
          label={`${atSentenceStart(principal)}’s Signal number`}
          placeholder="+14165550100"
          onChanged={onSaved}
        />
      )}
      {/* A Bedrock install's voice task is done with a note before any route is picked. */}
      {(route || task?.status === 'done') && <TaskStatus task={task} />}
      <SaveAndContinue save={save} onHelp={onHelp} />
    </div>
  );
}
