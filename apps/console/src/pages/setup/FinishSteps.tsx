// The Finish steps (#2358): Apply & restart, and Start onboarding or Not right now (#2360).
import { useEffect, useRef, useState, type JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { apiFetch } from '../../api.js';
import { Modal } from '../../components/Modal.js';
import { errorMessage } from '../../components/settings/ConfigHistory.js';
import { invitationSummary } from '../devices/invitation-state.js';
import {
  evaluateRestartPoll,
  parseSystemPollResponse,
  RESTART_POLL_INTERVAL_MS,
  RESTART_TIMEOUT_MS,
} from '../system-utils.js';
import type { MessagingRoute, SetupFor } from './setup-api.js';
import { stepsLeft, type Checklist } from './setup-steps.js';
import { StatusLine, StepFooter } from './setup-ui.js';
import {
  helloText,
  invitationMessage,
  notRightNowText,
  RESTART_SLOW,
  ROUTE_LABEL,
  signalText,
  useAssistantFirstName,
  useStartOnboarding,
  type StartFlow,
} from './start-onboarding.js';

type RestartUi =
  | { kind: 'idle' }
  | { kind: 'restarting'; previousBootedAt: string; startedAtMs: number }
  | { kind: 'checking' }
  | { kind: 'unread' }
  | { kind: 'done' }
  | { kind: 'failed'; message: string };

/** One poll that never answers must not hold the loop: it is dropped after this long. */
const POLL_REQUEST_TIMEOUT_MS = 10_000;

/**
 * The proxy in front of Curia answers 502, 503 or 504 while the app itself is down. A restart
 * request that gets one (or no answer at all) most likely reached Curia, which went down before
 * the reply made it back (#2863), so it is watched like any other restart.
 */
export function isGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** The post-restart checklist read is dropped after this long, so Apply never sits on "Checking…". */
const CHECKLIST_READ_TIMEOUT_MS = 15_000;

/** The Apply outcome once the checklist has been read again; a read that fails or stalls is `unread`. */
async function readAfterRestart(onSaved: () => Promise<boolean>, timeoutMs: number = CHECKLIST_READ_TIMEOUT_MS): Promise<RestartUi> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return { kind: (await Promise.race([onSaved(), deadline])) ? 'done' : 'unread' };
  } catch (err) {
    console.error('[ApplyStep] could not read the checklist after the restart:', err);
    return { kind: 'unread' };
  } finally {
    clearTimeout(timer);
  }
}

const NOT_ANSWERING ='Curia isn’t answering right now, so it wasn’t restarted. Try again in a moment.';

/**
 * One restart turns on everything saved, then every step is checked again. Polls
 * GET /api/system until bootedAt changes, as Settings → System → About does. While Curia is
 * down the step says it is restarting and keeps polling, past the usual ceiling too (it then
 * says it's taking longer), so the operator never needs to reload into the proxy's 502 (#2863).
 */
export function ApplyStep(props: {
  checklist: Checklist | null;
  /** Re-reads the checklist; false when it could not be read. */
  onSaved: () => Promise<boolean>;
  onContinue: () => void;
  onHelp?: () => void;
  /** Test seams. */
  pollIntervalMs?: number;
  slowAfterMs?: number;
}): JSX.Element {
  const [ui, setUi] = useState<RestartUi>({ kind: 'idle' });
  const [slow, setSlow] = useState(false);
  const posting = useRef(false);
  const waiting = props.checklist?.tasks.filter((t) => !t.optional && t.restart_required) ?? [];
  const { onSaved } = props;
  const pollIntervalMs = props.pollIntervalMs ?? RESTART_POLL_INTERVAL_MS;
  const slowAfterMs = props.slowAfterMs ?? RESTART_TIMEOUT_MS;

  useEffect(() => {
    if (ui.kind !== 'restarting') return;
    const { previousBootedAt, startedAtMs } = ui;
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;

    async function pollOnce(): Promise<void> {
      if (cancelled) return;
      controller = new AbortController();
      const ctrl = controller;
      requestTimer = setTimeout(() => ctrl.abort(), POLL_REQUEST_TIMEOUT_MS);
      let fetched: ReturnType<typeof parseSystemPollResponse> | { kind: 'transport_error' };
      try {
        const res = await apiFetch('/api/system', { signal: ctrl.signal });
        let body: unknown = null;
        try { body = await res.json(); } catch { body = null; }
        fetched = parseSystemPollResponse(res.status, body);
      } catch {
        // The server is down mid-restart (or the request was dropped): expected, keep polling.
        fetched = { kind: 'transport_error' };
      } finally {
        clearTimeout(requestTimer);
      }
      if (cancelled) return;
      const decision = evaluateRestartPoll({ previousBootedAt, startedAtMs, nowMs: Date.now(), timeoutMs: slowAfterMs, fetch: fetched });
      if (decision.kind === 'succeeded') {
        setSlow(false);
        // The restart finished, but the step list is still the pre-restart one: say the checks
        // are running, and show the result only once they have been read again. (The state
        // change below ends this effect, so `cancelled` no longer guards what follows.)
        setUi({ kind: 'checking' });
        setUi(await readAfterRestart(onSaved));
        return;
      }
      if (decision.kind === 'timeout' && fetched.kind === 'http_error' && !isGatewayStatus(fetched.status)) {
        // Past the ceiling, only Curia being down (no answer, or the proxy's gateway error) is
        // worth waiting on. Anything else is a refusal that will not clear by itself.
        setSlow(false);
        setUi({ kind: 'failed', message: `Curia answered with HTTP ${fetched.status} instead of restarting. Try again.` });
        return;
      }
      if (decision.kind === 'timeout' && fetched.kind === 'ok') {
        // Answering with the old start time past the ceiling: the restart never happened
        // (the request was lost on the way). End here so the button works again.
        setSlow(false);
        setUi({ kind: 'failed', message: 'Curia is answering but didn’t restart. Try again.' });
        return;
      }
      // Down past the usual ceiling: say so, and keep waiting. Curia comes back by itself.
      if (decision.kind === 'timeout') setSlow(true);
      pollTimer = setTimeout(() => void pollOnce(), pollIntervalMs);
    }
    void pollOnce();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      clearTimeout(requestTimer);
      controller?.abort();
    };
  }, [ui, onSaved, pollIntervalMs, slowAfterMs]);

  async function restart(): Promise<void> {
    if (posting.current) return;
    posting.current = true;
    try {
      // Read before restarting: only a new bootedAt says Curia is back. Curia down (no answer,
      // or the proxy's gateway error) reads as not answering; any other refusal (an expired
      // session, say) passes the server's own message through.
      let current: Response;
      try {
        current = await apiFetch('/api/system', { signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) });
      } catch (err) {
        console.error('[ApplyStep] could not read the start time before restarting:', err);
        throw new Error(NOT_ANSWERING);
      }
      if (isGatewayStatus(current.status)) throw new Error(NOT_ANSWERING);
      if (!current.ok) throw new Error(await errorMessage(current));
      let body: unknown = null;
      try { body = await current.json(); } catch { body = null; }
      const parsed = parseSystemPollResponse(current.status, body);
      if (parsed.kind !== 'ok') throw new Error('Could not read the server’s start time.');
      const previousBootedAt = parsed.snapshot.bootedAt;
      let res: Response | null = null;
      try {
        // A POST that never answers has an unknown outcome: it starts the watcher too.
        res = await apiFetch('/api/system/restart', { method: 'POST', signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) });
      } catch (err) {
        // No answer: the connection dropped as Curia went down. Watch for it to come back; if
        // it never went down, the poll ends in a failure once the ceiling passes.
        console.error('[ApplyStep] the restart request got no answer; watching for Curia to come back:', err);
      }
      if (res && res.status === 429) throw new Error('Too many restarts in a row. Try again in a few minutes.');
      if (res && !res.ok && !isGatewayStatus(res.status)) throw new Error(await errorMessage(res));
      if (res && !res.ok) console.error(`[ApplyStep] the restart request got HTTP ${res.status} from the proxy; watching for Curia to come back`);
      setSlow(false);
      setUi({ kind: 'restarting', previousBootedAt, startedAtMs: Date.now() });
    } catch (err) {
      setUi({ kind: 'failed', message: err instanceof Error ? err.message : 'Could not restart.' });
    } finally {
      posting.current = false;
    }
  }

  async function recheck(): Promise<void> {
    setUi({ kind: 'checking' });
    setUi(await readAfterRestart(onSaved));
  }

  // Required steps still open after the restart, each with what it's waiting for (#2863). A
  // channel still starting is listed too: the operator checks again rather than meeting a locked Start.
  const stillOpen = ui.kind === 'done' ? (props.checklist?.tasks.filter((t) => !t.optional && t.status !== 'done') ?? []) : [];

  return (
    <div>
      <h2>Apply and restart</h2>
      <p className="setup-lede">Curia restarts once to turn on everything you’ve set up, then checks each step again. It takes about a minute.</p>
      {waiting.length > 0 && ui.kind === 'idle' && (
        <StatusLine kind="attention">Waiting for a restart: {waiting.map((t) => t.label).join(', ')}.</StatusLine>
      )}
      {ui.kind === 'restarting' && (
        <StatusLine kind="neutral">
          {slow
            ? 'Still restarting… this is taking longer than usual. This page carries on by itself; if nothing changes in a few minutes, check that Curia’s container is running.'
            : 'Restarting… this page reconnects by itself.'}
        </StatusLine>
      )}
      {ui.kind === 'checking' && <StatusLine kind="neutral">Restarted. Checking every step again…</StatusLine>}
      {ui.kind === 'unread' && <StatusLine kind="attention">Curia restarted, but the checks couldn’t be read. Check again.</StatusLine>}
      {ui.kind === 'done' && <StatusLine kind="ok">Restarted. Every step was checked again.</StatusLine>}
      {stillOpen.length > 0 && (
        <div className="setup-note">
          Still to do:
          <ul>{stillOpen.map((t) => <li key={t.id}>{t.label}: {t.detail ?? 'Not set up yet.'}</li>)}</ul>
        </div>
      )}
      {ui.kind === 'failed' && <p className="setup-status attention" role="alert">{ui.message}</p>}
      {/* Once the restart lands, the step's job is done: the button moves on. */}
      <StepFooter
        primary={ui.kind === 'done' ? 'Continue' : ui.kind === 'unread' ? 'Check again' : ui.kind === 'restarting' ? 'Restarting…' : ui.kind === 'checking' ? 'Checking…' : 'Apply and restart'}
        primaryDisabled={ui.kind === 'restarting' || ui.kind === 'checking'}
        onPrimary={ui.kind === 'done' ? props.onContinue : ui.kind === 'unread' ? () => void recheck() : () => void restart()}
        onHelp={props.onHelp}
      />
    </div>
  );
}

/** Before starting on an install that already looks in use: what was seen, and a confirm. */
export function WorkingPrincipalDialog(props: {
  signals: string[];
  principal: string;
  onConfirm: () => void;
  onCancel: () => void;
}): JSX.Element {
  return (
    <Modal
      title="Start onboarding anyway?"
      onClose={props.onCancel}
      footer={(
        <div className="modal-actions">
          <button type="button" className="btn" data-autofocus onClick={props.onCancel}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={props.onConfirm}>Start onboarding</button>
        </div>
      )}
    >
      <p>Curia already looks in use:</p>
      <ul>{props.signals.map((s) => <li key={s}>{signalText(s, props.principal)}</li>)}</ul>
      <p>Starting onboarding holds Email triage until {props.principal} hears what to expect.</p>
    </Modal>
  );
}

/**
 * Why Start failed. Refused as unreachable on Signal, SMS or Slack, it links the places to fix it:
 * Setup is over by then, so the Setup page's Messaging step is gone.
 */
export function StartFailure(props: {
  flow: Extract<StartFlow, { kind: 'failed' }>;
  principal: string;
  className: string;
}): JSX.Element {
  const { flow, principal } = props;
  const route = flow.unreachable;
  if (!route || route === 'app') return <p className={props.className} role="alert">{flow.message}</p>;
  const label = ROUTE_LABEL[route];
  return (
    <p className={props.className} role="alert">
      Curia can’t reach {principal} on {label} yet. Check that the {label} channel is on
      in <Link to="/channels" search={{ channel: route }}>Channels</Link> and that {principal}’s {label} details
      are on their <Link to="/contacts">contact</Link>.
    </p>
  );
}

/**
 * What Start did: the invitation link with wording to send (the app route), or what Curia sent
 * (the others), and, when Start restarts Curia, the wait for it to come back.
 */
export function OnboardingStarted(props: {
  flow: Extract<StartFlow, { kind: 'started' }>;
  route: MessagingRoute | null;
  setupFor: SetupFor;
  principal: string;
  continueLabel: string;
  onContinue: () => void;
}): JSX.Element {
  const { flow, principal, setupFor } = props;
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const invitation = flow.invitation;
  const self = setupFor === 'self';
  const message = invitation ? invitationMessage(invitation.url, setupFor, principal) : null;
  const assistantName = useAssistantFirstName(!invitation && props.route !== null && props.route !== 'app', flow.restart);
  const hello = invitation ? null : helloText(props.route, assistantName);

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (err) {
      console.error('[onboarding] copy failed:', err);
      setCopyError('Could not copy it. Select it and copy it by hand.');
    }
  }

  return (
    <div className="onboarding-started">
      <StatusLine kind="ok">Onboarding started.</StatusLine>
      {invitation && message && (
        <>
          <p>
            {self
              ? 'This invitation is for you: open it on your phone to install Curia and sign in. Curia says hello once you’re in. The link is valid for 48 hours.'
              : `Send ${principal} this invitation, in a text or a message. It installs Curia on their phone, and Curia says hello once they’re in. The link is valid for 48 hours.`}
          </p>
          <div className="pair-code">
            <input
              className="invite-link"
              aria-label="Invitation link"
              readOnly
              value={invitation.url}
              onFocus={(event) => event.currentTarget.select()}
            />
            {!self && <p className="onboarding-message">{message}</p>}
            <div className="invite-actions">
              <button type="button" className="btn btn-primary" onClick={() => { void copy(self ? invitation.url : message); }}>
                {copied ? 'Copied ✓' : self ? 'Copy link' : 'Copy message'}
              </button>
            </div>
            <p className="device-meta">
              {invitationSummary({ id: '', state: 'waiting', expiresAt: invitation.expiresAt, redeemedAt: null, deviceName: null })}.
              {' '}This is the only time the link is shown. If you lose it, create a new one from Devices.
            </p>
          </div>
          {copyError && <p className="setup-status attention" role="alert">{copyError}</p>}
        </>
      )}
      {hello && <p>{hello}</p>}
      {flow.invitationStopped && (
        <p className="setup-status attention" role="alert">
          The invitation link couldn’t be recorded, so it was stopped. Create a new invitation link from <Link to="/system/devices">Devices</Link>.
        </p>
      )}
      {flow.restart === 'waiting' && <StatusLine kind="neutral">Curia is restarting to switch on Email triage, held for now… this page reconnects by itself.</StatusLine>}
      {flow.restart === 'back' && <StatusLine kind="ok">Curia restarted.</StatusLine>}
      {flow.restart === 'slow' && <p className="setup-status attention" role="alert">{RESTART_SLOW}</p>}
      {flow.restart === 'unknown' && <StatusLine kind="neutral">Curia is restarting to switch on Email triage, held for now. Give it a minute; if the console doesn’t respond, reload the page.</StatusLine>}
      <div className="setup-foot">
        <button type="button" className="btn btn-primary" disabled={flow.restart === 'waiting'} onClick={props.onContinue}>
          {props.continueLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * Locked until every required step is done. Both choices finish Setup (POST /api/setup/complete):
 * Start onboarding then starts it (POST /api/onboarding/start, which rotates the web thread);
 * Not right now asks first, and leaves it for the dashboard alert. A full page load follows.
 */
export function StartStep(props: {
  checklist: Checklist | null;
  principal: string;
  setupFor: SetupFor;
  route: MessagingRoute | null;
  onRefresh: () => Promise<void>;
  onHelp?: () => void;
}): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState<'start' | 'later' | null>(null);
  const [notNow, setNotNow] = useState(false);
  const ready = props.checklist?.setupComplete === true;
  const left = stepsLeft(props.checklist);
  const { flow, start, cancel } = useStartOnboarding({ principal: props.principal, route: props.route, onSetupIncomplete: props.onRefresh });
  const busy = finishing !== null || flow.kind === 'working';

  /** POST /api/setup/complete. True when Setup is over; otherwise the step says why. */
  async function finishSetup(choice: 'start' | 'later'): Promise<boolean> {
    setFinishing(choice);
    setError(null);
    try {
      const res = await apiFetch('/api/setup/complete', { method: 'POST' });
      if (res.status === 409) {
        // A live check changed since the page loaded: re-read the checklist, so the step
        // list and the note show what is missing now, and the buttons lock again.
        setError('Something stopped passing since this page loaded. The steps below show what’s left.');
        await props.onRefresh();
        return false;
      }
      if (!res.ok) throw new Error(await errorMessage(res));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not finish Setup.');
      return false;
    } finally {
      setFinishing(null);
    }
  }

  async function startOnboarding(): Promise<void> {
    if (await finishSetup('start')) await start(false);
  }

  async function notRightNow(): Promise<void> {
    setNotNow(false);
    if (await finishSetup('later')) window.location.assign('/');
  }

  if (flow.kind === 'started') {
    return (
      <div>
        <h2>Start onboarding</h2>
        <OnboardingStarted
          flow={flow}
          route={props.route}
          setupFor={props.setupFor}
          principal={props.principal}
          continueLabel="Open the console"
          onContinue={() => window.location.assign('/')}
        />
      </div>
    );
  }

  return (
    <div>
      <h2>Start onboarding</h2>
      <p className="setup-lede">
        Onboarding is {props.setupFor === 'self' ? 'your' : `${props.principal}’s`} first conversation with Curia. Start it now, or later from the dashboard. Either way, this ends Setup.
      </p>
      {!ready && left.length > 0 && (
        <div className="setup-note">Finish {left.map((s) => s.name.toLowerCase()).join(', ')} first.</div>
      )}
      {flow.kind === 'already_started' && <StatusLine kind="ok">Onboarding has already started.</StatusLine>}
      {error && <p className="setup-status attention" role="alert">{error}</p>}
      {flow.kind === 'failed' && <StartFailure flow={flow} principal={props.principal} className="setup-status attention" />}
      {flow.kind === 'confirm' && (
        <WorkingPrincipalDialog
          signals={flow.signals}
          principal={props.principal}
          onConfirm={() => void start(true)}
          onCancel={cancel}
        />
      )}
      {notNow && (
        <Modal
          title="Skip onboarding for now?"
          onClose={() => setNotNow(false)}
          footer={(
            <div className="modal-actions">
              <button type="button" className="btn" data-autofocus onClick={() => setNotNow(false)}>Go back</button>
              <button type="button" className="btn btn-primary" onClick={() => void notRightNow()}>Skip onboarding</button>
            </div>
          )}
        >
          <p>{notRightNowText(props.setupFor, props.principal)}</p>
        </Modal>
      )}
      {flow.kind === 'already_started' ? (
        <StepFooter primary="Open the console" onPrimary={() => window.location.assign('/')} onHelp={props.onHelp} />
      ) : (
        <StepFooter
          primary={busy && finishing !== 'later' ? 'Starting…' : 'Start onboarding'}
          primaryDisabled={!ready || busy}
          onPrimary={() => void startOnboarding()}
          secondary={finishing === 'later' ? 'Finishing…' : 'Not right now'}
          secondaryDisabled={!ready || busy}
          onSecondary={() => setNotNow(true)}
          onHelp={props.onHelp}
        />
      )}
    </div>
  );
}
