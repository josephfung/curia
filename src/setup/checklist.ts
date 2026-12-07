// checklist.ts — the Setup checklist, computed once for the console's Setup page and the
// setup agent's setup-status tool (#2358). The catalog itself stays in
// skills/setup/tools/setup-status/catalog.yaml; this module parses it and runs each
// task's live check against the dependencies the caller wires in.

import { readFile } from 'node:fs/promises';
import * as yaml from 'js-yaml';
import type { Logger } from '../logger.js';
import type { SpeechProbe } from '../health/health-checks.js';
import type { EmailChannelStatus, PrincipalMailboxReadiness } from '../skills/types.js';
import type { NylasSignInReadiness } from '../nylas/signin-readiness.js';
import type { WorkspaceSignInStatus } from '../google/workspace-signin.js';
import type { LiveKitProbeResult } from './livekit-probe.js';
import type { MessagingRoute, SetupState, VoiceRoute } from './setup-settings.js';

// ── Catalog ────────────────────────────────────────────────────────────────

export type CompletionCheck =
  // Step 1: who Setup is for, and the principal's name, email and timezone.
  | { type: 'principal_basics' }
  // Step 2: Curia's name and signature saved from the console.
  | { type: 'office_identity_configured' }
  | { type: 'email_channel_ready' }
  // Step 4: the chosen messaging route works (credentials, channel running, the principal's id).
  | { type: 'messaging_route_ready' }
  // Step 5: the chosen voice route works.
  | { type: 'voice_route_ready' }
  // Mailbox sign-in through Nylas is usable: key, https origin, callback and Google connector (#2361).
  | { type: 'nylas_signin_ready' }
  // Curia is signed in to Google Workspace, Google still accepts the saved token (#2683), and
  // Drive answers a call made with it (#2885).
  | { type: 'google_workspace_signed_in' }
  // At least one live principal mailbox whose last health canary passed (#2475).
  | { type: 'principal_mailbox_ready' }
  | { type: 'browser_ready' }
  | { type: 'vault_secrets_all'; keys: string[] }
  | { type: 'always_available' };

const CHECK_TYPES: ReadonlySet<string> = new Set([
  'principal_basics', 'office_identity_configured', 'email_channel_ready', 'messaging_route_ready',
  'voice_route_ready', 'nylas_signin_ready', 'google_workspace_signed_in', 'principal_mailbox_ready', 'browser_ready',
  'vault_secrets_all', 'always_available',
]);

/** A credential that improves a task that already works without it (#2445). */
export interface OptionalUpgrade {
  keys: string[];
  value_prop: string;
  credential_how_to: string;
}

export interface CatalogTask {
  id: string;
  label: string;
  value_prop: string;
  tier: string;
  handoff: 'in-chat' | 'console';
  handoff_path?: string;
  /** Optional extras never block setup_complete. Everything else is required. */
  optional?: boolean;
  completion_check: CompletionCheck;
  optional_upgrade?: OptionalUpgrade;
  credential_how_to: string | null;
  docs_url: string | null;
}

/**
 * catalog.yaml's tasks. Throws on a bad structure or an unknown check type: a typo there
 * would otherwise leave a required step pending forever with nothing saying why.
 */
export function parseCatalog(raw: string): CatalogTask[] {
  // js-yaml v5: yaml.load() is safe by default (arbitrary-type tags were removed in v5).
  const parsed = yaml.load(raw) as unknown;
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { tasks?: unknown }).tasks)
  ) {
    throw new Error(
      `setup catalog parsed to an unexpected structure — expected { tasks: [...] }. Got: ${JSON.stringify(parsed)?.slice(0, 200)}`,
    );
  }
  const tasks = (parsed as { tasks: CatalogTask[] }).tasks;
  const seen = new Set<string>();
  for (const task of tasks) {
    const check = task.completion_check as { type?: unknown } | undefined;
    if (!check || !CHECK_TYPES.has(String(check.type))) {
      throw new Error(`setup catalog task ${task.id} has an unknown completion_check type '${String(check?.type)}'`);
    }
    // An empty key list would read done without checking anything.
    const keys = (check as { keys?: unknown }).keys;
    if (check.type === 'vault_secrets_all' && !(Array.isArray(keys) && keys.length > 0 && keys.every((k) => typeof k === 'string' && k !== ''))) {
      throw new Error(`setup catalog task ${task.id} needs a non-empty list of vault keys`);
    }
    if (seen.has(task.id)) throw new Error(`setup catalog has a duplicate task id '${task.id}'`);
    seen.add(task.id);
  }
  return tasks;
}

export async function loadCatalog(path: string): Promise<CatalogTask[]> {
  return parseCatalog(await readFile(path, 'utf-8'));
}

// ── Live checks ────────────────────────────────────────────────────────────

/** A channel adapter's state this boot, from the registry row and the boot snapshot. */
export type ChannelRunStatus = 'running' | 'restart_required' | 'not_configured';

export type RouteChannel = 'signal' | 'sms' | 'slack' | 'voice';

export interface SetupCheckDeps {
  state: () => Promise<SetupState>;
  /** The principal contact's step-1 fields, or null when there is no principal yet. */
  principal: () => Promise<{ displayName: string; primaryEmail: string | null; timezone: string | null } | null>;
  identityConfigured: () => Promise<boolean>;
  emailChannelStatus: () => Promise<EmailChannelStatus>;
  nylasSignInReadiness: () => Promise<NylasSignInReadiness>;
  /** The live Google Workspace sign-in check; throws when Google cannot be asked. */
  googleWorkspaceSignIn: () => Promise<WorkspaceSignInStatus>;
  principalMailboxReady: () => Promise<PrincipalMailboxReadiness>;
  channelStatus: (channel: RouteChannel) => Promise<ChannelRunStatus>;
  /** The principal has a verified identity on this channel (Signal number, mobile, Slack member id). */
  principalHasIdentity: (channel: 'signal' | 'sms' | 'slack') => Promise<boolean>;
  /** Null when the phone app can be installed and push works; otherwise the reason it cannot. */
  phoneAppBlocker: () => string | null;
  /**
   * Signal calls (#1672), set in the deployment, not the console: `disabled` when
   * SIGNAL_VOICE_CALLS_ENABLED is off, `not_wired` when it is on but no call bridge started
   * this boot (no SIGNAL_PULSE_SOCKET_PATH, or Signal or voice not set up), `ready` otherwise.
   */
  signalCalls: () => 'ready' | 'disabled' | 'not_wired';
  /** Vault first, then the upper-cased env var, as tools resolve secrets. */
  secretPresent: (name: string) => Promise<boolean>;
  browserReady: () => boolean;
  /** Asks LiveKit itself, with the saved keys, whether it answers. */
  livekitProbe: () => Promise<LiveKitProbeResult>;
  /**
   * Whether this install can place a voice call. Bedrock's LLM does not stream,
   * so calls cannot run; the Voice task then does not block setup.
   */
  voiceCalls: () => 'available' | 'bedrock';
  /**
   * The speech providers this boot selected, and the speech service when a side
   * is local. Cloud keys are read live, so a key saved on this page counts.
   */
  speechProviders: () => Promise<{
    stt: 'local' | 'deepgram' | null;
    tts: 'local' | 'cartesia' | null;
    service: SpeechProbe | null;
    deepgramKey: boolean;
    cartesiaKey: boolean;
    voiceKey: boolean;
  }>;
  logger: Logger;
}

export interface SetupChecklistTask {
  id: string;
  label: string;
  value_prop: string;
  tier: string;
  handoff: 'in-chat' | 'console';
  handoff_path?: string;
  optional: boolean;
  status: 'done' | 'pending';
  /** On every pending task: one line for the step's form, what is missing or awaited. */
  detail?: string;
  /** Saved, but takes effect only after a restart. */
  restart_required?: true;
  /** vault_secrets_all tasks: the keys, and that done means saved, not running (#2409). */
  vault_keys?: string[];
  done_means?: 'credentials_saved';
  optional_upgrade?: { vault_keys: string[]; configured: boolean; value_prop: string; credential_how_to: string };
  credential_how_to: string | null;
  docs_url: string | null;
}

export interface SetupChecklist {
  /** Who Setup is for (step 1), so the setup guide knows whom it is talking to. */
  setupFor: SetupState['setupFor'];
  tasks: SetupChecklistTask[];
  /** Every required task is done. Unlocks Start onboarding; does not start it. */
  setupComplete: boolean;
  /** Ids of required tasks not yet done, in catalog order. */
  missing: string[];
}

interface CheckResult {
  done: boolean;
  detail?: string;
  restartRequired?: boolean;
}

const ROUTE_LABEL: Record<MessagingRoute, string> = {
  app: 'the Curia app',
  signal: 'Signal',
  sms: 'text message',
  slack: 'Slack',
};

/** Run one check. A failing dependency reads as pending with a logged warning, never throws. */
async function guarded(deps: SetupCheckDeps, id: string, fn: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await fn();
  } catch (err) {
    // A TypeError or ReferenceError is a bug, not an outage: it would read "try again" forever.
    const bug = err instanceof TypeError || err instanceof ReferenceError;
    deps.logger[bug ? 'error' : 'warn']({ errName: err instanceof Error ? err.name : typeof err, err, taskId: id }, 'setup checklist: check failed — reporting pending');
    return { done: false, detail: 'Could not check this right now. Try again in a moment.' };
  }
}

function channelResult(status: ChannelRunStatus, what: string): CheckResult | null {
  if (status === 'running') return null;
  if (status === 'restart_required') return { done: false, restartRequired: true, detail: `${what} is saved and starts after the restart.` };
  return { done: false, detail: `${what} isn't set up yet.` };
}

async function checkMessaging(deps: SetupCheckDeps, route: MessagingRoute | null): Promise<CheckResult> {
  if (!route) return { done: false, detail: 'Choose how Curia will message the principal.' };
  if (route === 'app') {
    const blocker = deps.phoneAppBlocker();
    return blocker ? { done: false, detail: blocker } : { done: true };
  }
  const channel = await deps.channelStatus(route);
  const notRunning = channelResult(channel, ROUTE_LABEL[route]);
  if (!(await deps.principalHasIdentity(route))) {
    const what = route === 'slack' ? "the principal's Slack member ID" : route === 'sms' ? "the principal's mobile number" : "the principal's Signal number";
    return { done: false, restartRequired: notRunning?.restartRequired, detail: `Add ${what}.` };
  }
  return notRunning ?? { done: true };
}

async function checkVoice(deps: SetupCheckDeps, route: VoiceRoute | null): Promise<CheckResult> {
  // Bedrock cannot stream a call (bedrock.ts). Saying so, and not blocking, is
  // the only way a Bedrock install reaches setup_complete: LiveKit is never
  // seeded there, so the probe below would otherwise stay on no_keys.
  if (deps.voiceCalls() === 'bedrock') {
    return { done: true, detail: "Voice calls aren't available with Bedrock." };
  }
  if (!route) return { done: false, detail: 'Choose how the principal will talk to Curia.' };
  // A started channel and saved keys do not mean LiveKit is up (#2357).
  const livekit = await deps.livekitProbe();
  if (livekit === 'no_keys') {
    return { done: false, detail: "LiveKit's keys aren't saved. They come with Curia's install; re-run the installer or enter them under Settings → Channels → Voice." };
  }
  if (livekit === 'unreachable') return { done: false, detail: "LiveKit isn't running. On the server, run: docker compose up -d livekit" };
  if (livekit === 'rejected') return { done: false, detail: "LiveKit rejected the saved keys. They must match LIVEKIT_KEYS in the install's .env." };
  const speech = await deps.speechProviders();
  if (speech.stt === 'local' || speech.tts === 'local') {
    const service = speech.service;
    if (!service || service.result !== 'ok') {
      const detail = service?.detail;
      const downloading = detail?.phase === 'downloading' || detail?.phase === 'download' || detail?.message?.toLowerCase().includes('download') === true;
      if (downloading) {
        const pct = typeof detail?.progress === 'number' ? ` (${Math.round(detail.progress * 100)}%)` : '';
        return { done: false, detail: `Speech models are downloading${pct}.` };
      }
      // Setup always probes a URL, so a service missing from the install reads as unreachable too.
      return !service || detail?.message === 'speech service unreachable'
        ? { done: false, detail: "The speech service isn't reachable. Start it with the speech profile, or choose cloud speech." }
        : { done: false, detail: "The speech service isn't reachable." };
    }
  }
  if (speech.stt === 'deepgram' && !speech.deepgramKey) return { done: false, detail: 'Add the Deepgram API key.' };
  if (speech.tts === 'cartesia' && !speech.cartesiaKey) return { done: false, detail: 'Add the Cartesia API key.' };
  if (speech.tts === 'cartesia' && !speech.voiceKey) return { done: false, detail: "Choose Curia's spoken voice." };
  const voice = channelResult(await deps.channelStatus('voice'), 'Voice');
  if (route === 'app') return voice ?? { done: true };
  // Signal calls run on the voice runtime too, so both channels must be up (#1672).
  const calls = deps.signalCalls();
  if (calls === 'disabled') {
    return { done: false, detail: 'Signal calls are turned off on this server (SIGNAL_VOICE_CALLS_ENABLED).' };
  }
  if (voice) return voice;
  const signal = channelResult(await deps.channelStatus('signal'), 'Signal');
  if (signal) return signal;
  if (!(await deps.principalHasIdentity('signal'))) return { done: false, detail: "Add the principal's Signal number." };
  // Both channels run but nothing answers calls: the bridge needs the audio socket too.
  return calls === 'ready'
    ? { done: true }
    : { done: false, detail: 'Signal calls are not connected on this server (SIGNAL_PULSE_SOCKET_PATH).' };
}

/** Evaluate every catalog task. Never throws for a single failing check. */
export async function evaluateChecklist(catalog: CatalogTask[], deps: SetupCheckDeps): Promise<SetupChecklist> {
  // Read once: every route-dependent check uses the same snapshot.
  const state = await deps.state();

  const results = await Promise.all(catalog.map((task) => guarded(deps, task.id, async (): Promise<CheckResult> => {
    const check = task.completion_check;
    switch (check.type) {
      case 'principal_basics': {
        // setupFor is derived (absent operator means "myself"), and the registry guarantees a
        // present operator has both fields, so there is no operator state left to check here.
        const p = await deps.principal();
        if (!p || !p.displayName.trim()) return { done: false, detail: "Add the principal's name." };
        if (!p.primaryEmail) return { done: false, detail: "Add the principal's email." };
        if (!p.timezone) return { done: false, detail: "Add the principal's timezone." };
        return { done: true };
      }
      case 'office_identity_configured':
        return (await deps.identityConfigured()) ? { done: true } : { done: false, detail: "Save Curia's name." };
      case 'email_channel_ready': {
        const status = await deps.emailChannelStatus();
        if (status === 'running') return { done: true };
        return status === 'restart_required'
          ? { done: false, restartRequired: true, detail: "Curia's mailbox is saved and starts after the restart." }
          : { done: false, detail: "Add the Nylas key and connect Curia's mailbox." };
      }
      case 'messaging_route_ready':
        return checkMessaging(deps, state.messagingRoute);
      case 'voice_route_ready':
        return checkVoice(deps, state.voiceRoute);
      case 'nylas_signin_ready': {
        const r = await deps.nylasSignInReadiness();
        // No detail when ready. The Setup step must not turn that into "Done": sign-in
        // being ready is not a connected mailbox, and a mailbox is not required here (#2909).
        if (r.ready) return { done: true };
        return { done: false, restartRequired: r.reason === 'restart_required', detail: r.detail };
      }
      case 'google_workspace_signed_in': {
        const r = await deps.googleWorkspaceSignIn();
        switch (r.state) {
          case 'signed_in':
            return r.serverEnabled === false
              ? { done: false, detail: 'Signed in, but the google-workspace MCP server is turned off. Enable it under Settings → MCP Skills.' }
              : { done: true };
          case 'not_configured': return { done: false, detail: `Add ${r.missing.join(', ')}.` };
          case 'not_signed_in': return { done: false, detail: 'Sign in as Curia with Google.' };
          case 'token_rejected': return { done: false, detail: r.detail };
          case 'drive_unavailable': return { done: false, detail: r.detail };
        }
        break;
      }
      case 'principal_mailbox_ready':
        return (await deps.principalMailboxReady()) === 'ready'
          ? { done: true }
          : { done: false, detail: "None of the principal's mailboxes is connected and passing its check yet." };
      case 'browser_ready':
        return deps.browserReady()
          ? { done: true }
          : { done: false, detail: "The browser container isn't running." };
      case 'vault_secrets_all': {
        const present = await Promise.all(check.keys.map((k) => deps.secretPresent(k)));
        const missing = check.keys.filter((_, i) => !present[i]);
        return missing.length === 0 ? { done: true } : { done: false, detail: `Not saved yet: ${missing.join(', ')}.` };
      }
      case 'always_available':
        return { done: true };
    }
  })));

  const tasks = await Promise.all(catalog.map(async (task, i): Promise<SetupChecklistTask> => {
    const r = results[i]!;
    const { completion_check: check, optional_upgrade: upgrade, optional, ...rest } = task;
    const out: SetupChecklistTask = {
      ...rest,
      optional: optional === true,
      status: r.done ? 'done' : 'pending',
      // Every pending task says why, for the Setup page and the setup guide alike. A check
      // that gives no reason gets a plain one rather than none.
      // A done task can still carry a note (Bedrock: calls aren't available).
      ...(!r.done ? { detail: r.detail ?? 'Not set up yet.' } : (r.detail ? { detail: r.detail } : {})),
      ...(r.restartRequired ? { restart_required: true as const } : {}),
      ...(check.type === 'vault_secrets_all' ? { vault_keys: check.keys, done_means: 'credentials_saved' as const } : {}),
    };
    if (upgrade) {
      let configured = false;
      try {
        configured = (await Promise.all(upgrade.keys.map((k) => deps.secretPresent(k)))).every(Boolean);
      } catch (err) {
        deps.logger.warn({ err, taskId: task.id }, 'setup checklist: optional upgrade check failed — reporting not configured');
      }
      out.optional_upgrade = { vault_keys: upgrade.keys, configured, value_prop: upgrade.value_prop, credential_how_to: upgrade.credential_how_to };
    }
    return out;
  }));

  const missing = tasks.filter((t) => !t.optional && t.status !== 'done').map((t) => t.id);
  return { setupFor: state.setupFor, tasks, setupComplete: missing.length === 0, missing };
}
