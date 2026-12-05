// nylas-setup.ts — console routes that set up Nylas mailbox sign-in from the API key (#2361).
//
// Under /api/registry/nylas, covered by the /api/registry auth bypass in http-adapter.ts; every
// handler authenticates itself via assertSecret (session cookie or bootstrap secret).
//
//   GET  /signin            — readiness + the callback URL and Google redirect URI to paste
//   PUT  /region            — { region: 'us' | 'eu' } -> saved as channel.email.nylas_region
//   POST /discover-region   — probe both regions with the saved key, save the match
//   POST /callback          — register the sign-in callback URL with Nylas
//   POST /google-connector  — { client_id, client_secret, topic_name? } -> create the Google connector
//   POST /signin-links      — { target, label?, address? } -> a single-use sign-in link for the console button
//
// The Nylas API key and the GCP client secret never leave this module: the GCP secret is passed
// to Nylas and then dropped (Curia stores and echoes nothing), errors are logged by class and
// status only, and the audit rows carry key names and the action, never a value.
//
// Each change is audited in two stages as secret.changed (a `nylas_*` action), like the vault
// routes: `requested` before the change (refused if it cannot be written), `completed` after.

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Logger } from '../../../logger.js';
import type { EventBus } from '../../../bus/bus.js';
import { createSecretChanged } from '../../../bus/events.js';
import { assertSecret, type SessionStore } from '../session-auth.js';
import { actorFromRequest } from './sessions.js';
import { NylasAppClient, NylasAppError, type NylasRegionProbe } from '../../../nylas/app-client.js';
import { nylasApiUri, parseNylasRegion, type NylasRegion } from '../../../nylas/region.js';
import {
  MAILBOX_SIGNIN_SCOPES,
  NYLAS_API_KEY_SECRET,
  NYLAS_REGION_SECRET,
  checkNylasSignIn,
  createNylasSignInReaders,
  mailboxSignInCallbackUrl,
  NylasSettingsReadError,
  SETTINGS_UNREADABLE_DETAIL,
  type NylasBootConfig,
} from '../../../nylas/signin-readiness.js';
import {
  MailboxSignInUnavailableError,
  type MailboxSignInService,
} from '../../../nylas/mailbox-signin-service.js';
import { grantSafeErrorFields } from '../../../principal-mailboxes/error-fields.js';

export interface NylasSetupRouteOptions {
  secretsService: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
  };
  appOrigin: string | undefined;
  webAppBootstrapSecret: string;
  sessions: SessionStore;
  bus: Pick<EventBus, 'publish'>;
  /** The real pino logger. Fastify is created with `logger: false`, so request.log is a no-op. */
  logger: Logger;
  /** The boot-time Nylas key and region: readiness reads restart_required after either changes. */
  boot?: NylasBootConfig;
  /** Mints the console's "Connect with Google" links. Absent: the route answers 409. */
  signIn?: Pick<MailboxSignInService, 'mintForOperator'>;
  /** Test seams. */
  makeClient?: (apiKey: string, apiUri: string) => NylasAppClient;
  probeRegion?: (apiKey: string) => Promise<NylasRegionProbe>;
  env?: NodeJS.ProcessEnv;
}

type NylasAction = 'nylas_region' | 'nylas_callback' | 'nylas_connector';

// A Google OAuth client secret / id are short; the cap is defense in depth on top of bodyLimit.
const MAX_FIELD = 512;
const MAX_LINK_LABEL = 80;

/** Nylas's Google redirect URI for a region, to paste into the GCP OAuth client. */
function googleRedirectUri(region: NylasRegion): string {
  return `${nylasApiUri(region)}/v3/connect/callback`;
}

export async function nylasSetupRoutes(app: FastifyInstance, options: NylasSetupRouteOptions): Promise<void> {
  const { secretsService, webAppBootstrapSecret, sessions, logger, bus } = options;
  const env = options.env ?? process.env;
  const log = logger.child({ component: 'nylas-setup' });
  const readers = createNylasSignInReaders({ secrets: secretsService, env, logger });
  const makeClient = options.makeClient
    ?? ((apiKey: string, apiUri: string) => new NylasAppClient({ apiKey, apiUri, logger }));
  const probeRegion = options.probeRegion ?? ((apiKey: string) => NylasAppClient.probeRegion(apiKey, fetch, undefined, log));

  function requireAuth(request: FastifyRequest, reply: FastifyReply): boolean {
    return assertSecret(request, reply, webAppBootstrapSecret, sessions);
  }
  const AUTH_RATE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  function payload(request: FastifyRequest, secretName: string, action: NylasAction, stage: 'requested' | 'completed') {
    return createSecretChanged({ secretName, action, stage, ...actorFromRequest(request, sessions) });
  }

  // Sends the 500 itself and returns false when the audit row could not be written.
  async function auditRequested(request: FastifyRequest, reply: FastifyReply, secretName: string, action: NylasAction): Promise<boolean> {
    try {
      await bus.publish('system', payload(request, secretName, action, 'requested'));
      return true;
    } catch (err) {
      log.error({ ...grantSafeErrorFields(err), action }, 'nylas setup audit write failed — change refused');
      void reply.status(500).send({ error: 'Nothing was changed: the change could not be audited, so it was not made. Check the server logs.' });
      return false;
    }
  }

  async function auditCompleted(request: FastifyRequest, secretName: string, action: NylasAction): Promise<void> {
    try {
      await bus.publish('system', payload(request, secretName, action, 'completed'));
    } catch (err) {
      log.error({ ...grantSafeErrorFields(err), action }, 'nylas setup outcome audit write failed');
    }
  }

  /** What to tell the operator when a Nylas call failed, by status only. */
  function nylasFailureMessage(err: unknown): string {
    const status = err instanceof NylasAppError ? err.status : 0;
    if (status === 401 || status === 403) return 'Nylas rejected the API key. Check the key and the region.';
    if (status === 0 || status >= 500) return 'Nylas did not answer; try again in a moment.';
    return 'Nylas refused the request. Check the values and try again.';
  }

  // A vault read failed: nothing is changed, and the environment's key (possibly another Nylas
  // application's) is not used in its place. The reader logged the key name.
  function refuseUnreadable(reply: FastifyReply, err: NylasSettingsReadError): undefined {
    log.error({ secretName: err.secretName }, 'nylas setup refused: the saved Nylas settings could not be read');
    void reply.status(503).send({ error: `Nothing was changed: ${SETTINGS_UNREADABLE_DETAIL}` });
    return undefined;
  }

  // The key must be saved; sends the 409 (or 503) itself and returns undefined when it is not.
  async function requireKey(reply: FastifyReply): Promise<string | undefined> {
    let key: string | undefined;
    try {
      key = await readers.readApiKey();
    } catch (err) {
      if (err instanceof NylasSettingsReadError) return refuseUnreadable(reply, err);
      throw err;
    }
    if (key === undefined) {
      void reply.status(409).send({ error: 'Save the Nylas API key first.' });
      return undefined;
    }
    return key;
  }

  // The key and the region, read before any change is audited or sent to Nylas.
  async function requireKeyAndRegion(reply: FastifyReply): Promise<{ key: string; region: NylasRegion } | undefined> {
    const key = await requireKey(reply);
    if (key === undefined) return undefined;
    try {
      return { key, region: await readers.readRegion() };
    } catch (err) {
      if (err instanceof NylasSettingsReadError) return refuseUnreadable(reply, err);
      throw err;
    }
  }

  // `stillValid` runs after the audit write and just before the save, the last await that can
  // let a key save slip in; it sends its own reply when it returns false.
  async function saveRegion(
    request: FastifyRequest, reply: FastifyReply, region: NylasRegion, stillValid?: () => Promise<boolean>,
  ): Promise<boolean> {
    if (!await auditRequested(request, reply, NYLAS_REGION_SECRET, 'nylas_region')) return false;
    if (stillValid && !await stillValid()) return false;
    try {
      await secretsService.set(NYLAS_REGION_SECRET, region);
    } catch (err) {
      log.error(grantSafeErrorFields(err), 'nylas region save failed');
      void reply.status(500).send({ error: 'Failed to save the region. Check server logs.' });
      return false;
    }
    await auditCompleted(request, NYLAS_REGION_SECRET, 'nylas_region');
    return true;
  }

  app.get('/api/registry/nylas/signin', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    try {
      const readiness = await checkNylasSignIn({
        ...readers, appOrigin: options.appOrigin, logger,
        // Readiness's own default client has the short timeout; only a test seam replaces it.
        ...(options.makeClient ? { makeClient: options.makeClient } : {}),
        ...(options.boot ? { boot: options.boot } : {}),
      });
      const callbackUrl = options.appOrigin ? mailboxSignInCallbackUrl(options.appOrigin) : null;
      // Ready: the region that passed the check, not a second read that may see a region saved
      // meanwhile. Not ready: the saved region, so the operator can see and change it.
      if (readiness.ready) {
        return reply.send({ ...readiness, callbackUrl, googleRedirectUri: googleRedirectUri(readiness.region) });
      }
      let region: NylasRegion;
      try {
        region = await readers.readRegion();
      } catch (err) {
        if (!(err instanceof NylasSettingsReadError)) throw err;
        // Unknown region: no region or redirect URI is shown rather than a guessed one.
        return reply.send({ ...readiness, callbackUrl });
      }
      return reply.send({
        ...readiness,
        region,
        callbackUrl,
        googleRedirectUri: googleRedirectUri(region),
      });
    } catch (err) {
      log.error(grantSafeErrorFields(err), 'GET /api/registry/nylas/signin failed');
      return reply.status(500).send({ error: 'Failed to check sign-in readiness. Check server logs.' });
    }
  });

  app.put('/api/registry/nylas/region', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const raw = (request.body as { region?: unknown } | undefined)?.region;
    const region = typeof raw === 'string' && raw.trim() !== '' ? parseNylasRegion(raw) : null;
    if (region === null) return reply.status(400).send({ error: "region must be 'us' or 'eu'" });
    if (!await saveRegion(request, reply, region)) return;
    return reply.send({ region });
  });

  app.post('/api/registry/nylas/discover-region', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const key = await requireKey(reply);
    if (key === undefined) return;
    let probe: NylasRegionProbe;
    try {
      probe = await probeRegion(key);
    } catch (err) {
      log.error(grantSafeErrorFields(err), 'nylas region probe failed');
      return reply.status(502).send({ error: 'Nylas did not answer; try again in a moment.' });
    }
    if (probe.region === null) {
      if (probe.unreachable) {
        log.warn('nylas region probe: no region answered and at least one could not be reached');
        return reply.status(502).send({ error: 'Nylas did not answer; try again in a moment.' });
      }
      return reply.status(422).send({ error: 'Neither Nylas region accepted the API key. Check the key.' });
    }
    // The probe and the audit write take a while: if the operator saved a different key meanwhile,
    // this region belongs to the old key and must not overwrite the one the new key's discovery
    // sets. The check runs right before the save, after the audit write.
    const keyUnchanged = async (): Promise<boolean> => {
      const stillSaved = await requireKey(reply);
      if (stillSaved === undefined) return false;
      if (stillSaved !== key) {
        void reply.status(409).send({ error: 'The API key changed while the region was being checked. Check again.' });
        return false;
      }
      return true;
    };
    if (!await saveRegion(request, reply, probe.region, keyUnchanged)) return;
    return reply.send({ region: probe.region });
  });

  app.post('/api/registry/nylas/callback', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const settings = await requireKeyAndRegion(reply);
    if (settings === undefined) return;
    if (!options.appOrigin?.startsWith('https://')) {
      return reply.status(409).send({ error: "Sign-in needs APP_ORIGIN set to this console's public https:// address." });
    }
    const callbackUrl = mailboxSignInCallbackUrl(options.appOrigin);
    if (!await auditRequested(request, reply, NYLAS_API_KEY_SECRET, 'nylas_callback')) return;
    try {
      await makeClient(settings.key, nylasApiUri(settings.region)).addCallbackUri(callbackUrl);
    } catch (err) {
      log.warn(grantSafeErrorFields(err), 'nylas callback registration failed');
      return reply.status(502).send({ error: nylasFailureMessage(err) });
    }
    await auditCompleted(request, NYLAS_API_KEY_SECRET, 'nylas_callback');
    return reply.send({ ok: true, callbackUrl });
  });

  app.post('/api/registry/nylas/google-connector', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const body = (request.body ?? {}) as { client_id?: unknown; client_secret?: unknown; topic_name?: unknown };
    const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
    const clientSecret = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';
    const topicName = typeof body.topic_name === 'string' ? body.topic_name.trim() : '';
    if (clientId === '' || clientSecret === '') {
      return reply.status(400).send({ error: 'client_id and client_secret are required' });
    }
    if (clientId.length > MAX_FIELD || clientSecret.length > MAX_FIELD || topicName.length > MAX_FIELD) {
      return reply.status(400).send({ error: 'A value is too long' });
    }
    const settings = await requireKeyAndRegion(reply);
    if (settings === undefined) return;
    if (!await auditRequested(request, reply, NYLAS_API_KEY_SECRET, 'nylas_connector')) return;
    try {
      await makeClient(settings.key, nylasApiUri(settings.region)).createGoogleConnector({
        clientId,
        clientSecret,
        ...(topicName !== '' ? { topicName } : {}),
        scopes: [...MAILBOX_SIGNIN_SCOPES],
      });
    } catch (err) {
      // Class and status only: the error text is never logged or returned.
      log.warn(grantSafeErrorFields(err), 'nylas google connector creation failed');
      return reply.status(502).send({ error: nylasFailureMessage(err) });
    }
    await auditCompleted(request, NYLAS_API_KEY_SECRET, 'nylas_connector');
    return reply.send({ ok: true });
  });

  // Operator-minted sign-in link. Either target may be pinned to an address the operator names (the
  // callback then enforces it), or left unpinned: Google then decides the account, and the link
  // lives 15 minutes. An unpinned principal link adds a mailbox for a new address, or reconnects
  // the live mailbox that has it (#2361). The link's token is only ever in the response body.
  app.post('/api/registry/nylas/signin-links', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const body = (request.body ?? {}) as { target?: unknown; label?: unknown; address?: unknown };
    if (body.target !== 'principal' && body.target !== 'curia') {
      return reply.status(400).send({ error: "target must be 'principal' or 'curia'" });
    }
    const target = body.target;
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    // Omitted means unpinned; a supplied non-string is refused, never read as omitted, so a
    // malformed request cannot turn a pinned Curia link into one any account can use.
    if (body.address !== undefined && typeof body.address !== 'string') {
      return reply.status(400).send({ error: 'address must be a string' });
    }
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    if (label.length > MAX_LINK_LABEL || address.length > MAX_FIELD) {
      return reply.status(400).send({ error: 'A value is too long' });
    }
    const signIn = options.signIn;
    if (signIn === undefined) {
      return reply.status(409).send({ error: 'Mailbox sign-in is not available on this server.' });
    }
    try {
      const link = await signIn.mintForOperator({
        target,
        ...(label !== '' ? { label } : {}),
        ...(address !== '' ? { expectedEmail: address } : {}),
      });
      return reply.send({ url: link.url, expiresAt: link.expiresAt.toISOString() });
    } catch (err) {
      if (err instanceof MailboxSignInUnavailableError) {
        log.warn({ reason: err.reason }, 'nylas sign-in link refused: sign-in not ready');
        return reply.status(409).send({ error: err.detail !== '' ? err.detail : `Mailbox sign-in is not ready (${err.reason}).` });
      }
      log.error(grantSafeErrorFields(err), 'nylas sign-in link mint failed');
      return reply.status(500).send({ error: 'Failed to create the sign-in link. Check server logs.' });
    }
  });
}
