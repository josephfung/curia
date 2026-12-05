// nylas-setup.test.ts — console routes that set up Nylas mailbox sign-in from the API key (#2361).
import { describe, it, expect, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import pino from 'pino';
import { nylasSetupRoutes, type NylasSetupRouteOptions } from '../../../../../src/channels/http/routes/nylas-setup.js';
import { NylasAppError, type NylasAppClient } from '../../../../../src/nylas/app-client.js';
import { MailboxSignInUnavailableError } from '../../../../../src/nylas/mailbox-signin-service.js';

const BOOTSTRAP = 'test-bootstrap-secret';
const auth = { 'x-web-bootstrap-secret': BOOTSTRAP };
const ORIGIN = 'https://curia.example.com';
const CALLBACK = `${ORIGIN}/api/mailbox-signin/callback`;
const API_KEY = 'nyk_live_key_value';
const GCP_SECRET = 'GOCSPX-super-secret-value';

function makeClient(over: Record<string, unknown> = {}) {
  return {
    getApplication: vi.fn(async () => ({ applicationId: 'app-1', region: 'us', environment: 'production', callbackUris: [CALLBACK] })),
    listConnectors: vi.fn(async () => [{ provider: 'google', scopes: [] }]),
    addCallbackUri: vi.fn(async () => {}),
    createGoogleConnector: vi.fn(async () => {}),
    ...over,
  };
}

function setup(over: Partial<NylasSetupRouteOptions> = {}, store: Record<string, string> = { 'channel.email.nylas_api_key': API_KEY }) {
  const client = makeClient();
  const secrets = {
    get: vi.fn(async (n: string) => store[n] ?? null),
    set: vi.fn(async (n: string, v: string) => { store[n] = v; }),
  };
  const opts: NylasSetupRouteOptions = {
    secretsService: secrets,
    appOrigin: ORIGIN,
    webAppBootstrapSecret: BOOTSTRAP,
    sessions: new Map(),
    bus: { publish: vi.fn(async () => {}) },
    logger: pino({ level: 'silent' }),
    makeClient: vi.fn(() => client as unknown as NylasAppClient),
    probeRegion: vi.fn(async () => ({ region: 'eu' as const })),
    env: {},
    ...over,
  };
  return { opts, client, secrets, store };
}

describe('nylas-setup routes', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });
  async function build(opts: NylasSetupRouteOptions, logger?: pino.Logger) {
    app = (logger ? Fastify({ loggerInstance: logger }) : Fastify()) as unknown as FastifyInstance;
    await app.register(nylasSetupRoutes, opts);
  }
  const req = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });
  const audited = (opts: NylasSetupRouteOptions) =>
    vi.mocked(opts.bus.publish).mock.calls.map(([, e]) => e.payload as unknown as Record<string, unknown>);

  it('401s without auth on every route', async () => {
    await build(setup().opts);
    for (const [m, u] of [
      ['GET', '/api/registry/nylas/signin'], ['POST', '/api/registry/nylas/discover-region'],
      ['PUT', '/api/registry/nylas/region'], ['POST', '/api/registry/nylas/callback'],
      ['POST', '/api/registry/nylas/google-connector'],
    ] as const) {
      const res = await app.inject({ method: m, url: u, payload: {} });
      expect(res.statusCode, `${m} ${u}`).toBe(401);
    }
  });

  it('GET /signin reports readiness plus the callback and Google redirect URLs', async () => {
    const { opts } = setup();
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ready: true, applicationId: 'app-1', region: 'us',
      callbackUrl: CALLBACK, googleRedirectUri: 'https://api.us.nylas.com/v3/connect/callback',
    });
    expect(res.body).not.toContain(API_KEY);
  });

  it('GET /signin passes environment and per-step checks through, ready or not (#2361)', async () => {
    const { opts, client } = setup();
    client.getApplication.mockImplementation(async () => ({ applicationId: 'app-1', region: 'us', environment: 'sandbox', callbackUris: [] }));
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.json()).toMatchObject({
      ready: false, reason: 'callback_unregistered', environment: 'sandbox',
      checks: { callbackRegistered: false, googleConnector: true }, callbackUrl: CALLBACK,
    });
    client.getApplication.mockImplementation(async () => ({ applicationId: 'app-1', region: 'us', environment: 'sandbox', callbackUris: [CALLBACK] }));
    expect((await req('GET', '/api/registry/nylas/signin')).json()).toMatchObject({
      ready: true, environment: 'sandbox', checks: { callbackRegistered: true, googleConnector: true },
    });
  });

  it('GET /signin, when ready, reports the region that passed the check even if another is saved meanwhile', async () => {
    const { opts, client, store } = setup();
    // The region changes to eu while the us check is talking to Nylas.
    client.listConnectors.mockImplementation(async () => {
      store['channel.email.nylas_region'] = 'eu';
      return [{ provider: 'google', scopes: [] }];
    });
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.json()).toMatchObject({
      ready: true, region: 'us', googleRedirectUri: 'https://api.us.nylas.com/v3/connect/callback',
    });
  });

  it('GET /signin, when not ready, reports the saved region', async () => {
    const { opts } = setup({}, { 'channel.email.nylas_region': 'eu' });
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.json()).toMatchObject({
      ready: false, reason: 'no_api_key', region: 'eu', googleRedirectUri: 'https://api.eu.nylas.com/v3/connect/callback',
    });
  });

  it('GET /signin with no key says no_api_key without calling Nylas', async () => {
    const { opts } = setup({}, {});
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.json()).toMatchObject({ ready: false, reason: 'no_api_key' });
    expect(opts.makeClient).not.toHaveBeenCalled();
  });

  it('GET /signin says restart_required for a key saved after a boot that had none (D, R11)', async () => {
    const { opts } = setup({ boot: { apiKey: undefined, region: 'us' } });
    await build(opts);
    const res = await req('GET', '/api/registry/nylas/signin');
    expect(res.json()).toMatchObject({ ready: false, reason: 'restart_required', detail: 'Restart Curia to finish setting up sign-in.' });
    expect(opts.makeClient).not.toHaveBeenCalled();
  });

  it('GET /signin is ready when the boot key and region match the live ones', async () => {
    const { opts } = setup({ boot: { apiKey: API_KEY, region: 'us' } });
    await build(opts);
    expect((await req('GET', '/api/registry/nylas/signin')).json()).toMatchObject({ ready: true });
  });

  it('POST /discover-region probes with the saved key and persists the region', async () => {
    const { opts, secrets } = setup();
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/discover-region');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ region: 'eu' });
    expect(opts.probeRegion).toHaveBeenCalledWith(API_KEY);
    expect(secrets.set).toHaveBeenCalledWith('channel.email.nylas_region', 'eu');
    expect(audited(opts).map(p => [p['action'], p['stage']])).toEqual([['nylas_region', 'requested'], ['nylas_region', 'completed']]);
  });

  it('POST /discover-region refuses to save a region probed for a key that was replaced meanwhile', async () => {
    const s = setup();
    s.opts.probeRegion = vi.fn(async () => {
      s.store['channel.email.nylas_api_key'] = 'nyk_replacement_key';
      return { region: 'eu' as const, unreachable: false };
    });
    await build(s.opts);
    const res = await req('POST', '/api/registry/nylas/discover-region');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/changed while/);
    expect(s.secrets.set).not.toHaveBeenCalled();
    // The check runs after the "requested" audit row; no "completed" row follows a refused save.
    expect(audited(s.opts).map(p => p['stage'])).toEqual(['requested']);
  });

  it('POST /discover-region refuses when the key is replaced during the audit write, after the probe', async () => {
    const s = setup();
    s.opts.bus.publish = vi.fn(async () => { s.store['channel.email.nylas_api_key'] = 'nyk_replacement_key'; });
    await build(s.opts);
    const res = await req('POST', '/api/registry/nylas/discover-region');
    expect(res.statusCode).toBe(409);
    expect(s.secrets.set).not.toHaveBeenCalled();
    expect(s.store['channel.email.nylas_region']).toBeUndefined();
  });

  it('POST /discover-region 422s when neither region accepts the key, and writes nothing', async () => {
    const { opts, secrets } = setup({ probeRegion: vi.fn(async () => ({ region: null, unreachable: false })) });
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/discover-region');
    expect(res.statusCode).toBe(422);
    expect(secrets.set).not.toHaveBeenCalled();
  });

  it('POST /discover-region 502s when Nylas could not be reached, and writes nothing (G)', async () => {
    const { opts, secrets } = setup({ probeRegion: vi.fn(async () => ({ region: null, unreachable: true })) });
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/discover-region');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/did not answer/);
    expect(secrets.set).not.toHaveBeenCalled();
  });

  it('logs through the injected logger, not request.log (E)', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const logger = pino({ level: 'trace' }, { write: (s: string) => { lines.push(JSON.parse(s) as Record<string, unknown>); } });
    const { opts, client } = setup({ logger });
    client.addCallbackUri.mockRejectedValueOnce(new NylasAppError('Nylas add callback uri failed: HTTP 503', 503));
    // Fastify's own logger is off, as in http-adapter: request.log is a no-op there.
    await build(opts);
    expect((await req('POST', '/api/registry/nylas/callback')).statusCode).toBe(502);
    expect(lines.find((l) => l['msg'] === 'nylas callback registration failed')).toMatchObject({ errName: 'NylasAppError', statusCode: 503 });
  });

  it('PUT /region validates and persists', async () => {
    const { opts, secrets } = setup();
    await build(opts);
    expect((await req('PUT', '/api/registry/nylas/region', { region: 'mars' })).statusCode).toBe(400);
    expect(secrets.set).not.toHaveBeenCalled();
    const ok = await req('PUT', '/api/registry/nylas/region', { region: 'EU' });
    expect(ok.statusCode).toBe(200);
    expect(secrets.set).toHaveBeenCalledWith('channel.email.nylas_region', 'eu');
  });

  it('POST /callback registers the exact callback URL', async () => {
    const { opts, client } = setup();
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/callback');
    expect(res.statusCode).toBe(200);
    expect(client.addCallbackUri).toHaveBeenCalledWith(CALLBACK);
    expect(audited(opts).map(p => p['action'])).toEqual(['nylas_callback', 'nylas_callback']);
  });

  it('POST /callback refuses when APP_ORIGIN is not https', async () => {
    const { opts, client } = setup({ appOrigin: 'http://curia.local' });
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/callback');
    expect(res.statusCode).toBe(409);
    expect(client.addCallbackUri).not.toHaveBeenCalled();
  });

  it('POST /callback maps a Nylas rejection to a fixed message', async () => {
    const { opts, client } = setup();
    client.addCallbackUri.mockRejectedValueOnce(new NylasAppError('Nylas add callback uri failed: HTTP 401', 401));
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/callback');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/rejected the API key/);
  });

  it('POST /google-connector passes the secret on and never echoes or logs it', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (s: string) => { lines.push(s); } });
    const { opts, client } = setup({ logger });
    await build(opts, logger);
    const res = await req('POST', '/api/registry/nylas/google-connector', {
      client_id: 'abc.apps.googleusercontent.com', client_secret: GCP_SECRET, topic_name: 'projects/p/topics/t',
    });
    expect(res.statusCode).toBe(200);
    expect(client.createGoogleConnector).toHaveBeenCalledWith({
      clientId: 'abc.apps.googleusercontent.com',
      clientSecret: GCP_SECRET,
      topicName: 'projects/p/topics/t',
      scopes: [
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/gmail.compose',
        'https://www.googleapis.com/auth/calendar',
      ],
    });
    expect(res.body).not.toContain(GCP_SECRET);
    expect(res.body).not.toContain(API_KEY);
    expect(lines.join('')).not.toContain(GCP_SECRET);
    expect(lines.join('')).not.toContain(API_KEY);
    expect(JSON.stringify(audited(opts))).not.toContain(GCP_SECRET);
  });

  it('POST /google-connector does not log the secret when Nylas fails', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (s: string) => { lines.push(s); } });
    const { opts, client } = setup({ logger });
    client.createGoogleConnector.mockRejectedValueOnce(new NylasAppError(`bad ${GCP_SECRET}`, 400, 'invalid_request'));
    await build(opts, logger);
    const res = await req('POST', '/api/registry/nylas/google-connector', { client_id: 'abc', client_secret: GCP_SECRET });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain(GCP_SECRET);
    expect(lines.join('')).not.toContain(GCP_SECRET);
  });

  it('POST /google-connector requires a client id and secret and omits an empty topic', async () => {
    const { opts, client } = setup();
    await build(opts);
    expect((await req('POST', '/api/registry/nylas/google-connector', { client_id: 'abc' })).statusCode).toBe(400);
    expect((await req('POST', '/api/registry/nylas/google-connector', { client_secret: 's' })).statusCode).toBe(400);
    expect(client.createGoogleConnector).not.toHaveBeenCalled();
    await req('POST', '/api/registry/nylas/google-connector', { client_id: 'abc', client_secret: 's', topic_name: '  ' });
    expect((client.createGoogleConnector.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0]).not.toHaveProperty('topicName');
  });

  it('refuses the change when the audit write fails', async () => {
    const { opts, client } = setup({ bus: { publish: vi.fn(async () => { throw new Error('db'); }) } });
    await build(opts);
    const res = await req('POST', '/api/registry/nylas/callback');
    expect(res.statusCode).toBe(500);
    expect(client.addCallbackUri).not.toHaveBeenCalled();
  });

  it('POST routes 409 with no API key', async () => {
    const { opts } = setup({}, {});
    await build(opts);
    for (const u of ['/api/registry/nylas/discover-region', '/api/registry/nylas/callback']) {
      expect((await req('POST', u)).statusCode, u).toBe(409);
    }
  });

  describe('a failed vault read (no fallback to the environment key)', () => {
    function unreadable(failOn: string) {
      const s = setup({ env: { NYLAS_API_KEY: 'nyk_env_other_app' } });
      s.secrets.get.mockImplementation(async (n: string) => {
        if (n === failOn) throw new Error('vault down');
        return s.store[n] ?? null;
      });
      return s;
    }

    it('POST /callback, /google-connector and /discover-region 503 and change nothing', async () => {
      for (const failOn of ['channel.email.nylas_api_key', 'channel.email.nylas_region']) {
        const { opts, client } = unreadable(failOn);
        await build(opts);
        const routes: Array<[string, unknown]> = [
          ['/api/registry/nylas/callback', {}],
          ['/api/registry/nylas/google-connector', { client_id: 'cid', client_secret: GCP_SECRET }],
        ];
        if (failOn === 'channel.email.nylas_api_key') routes.push(['/api/registry/nylas/discover-region', {}]);
        for (const [u, body] of routes) {
          const res = await req('POST', u, body);
          expect(res.statusCode, `${failOn} ${u}`).toBe(503);
          expect(res.json().error).toContain('Nothing was changed');
        }
        expect(opts.makeClient).not.toHaveBeenCalled();
        expect(opts.probeRegion).not.toHaveBeenCalled();
        expect(client.addCallbackUri).not.toHaveBeenCalled();
        expect(opts.bus.publish).not.toHaveBeenCalled();
        await app.close();
      }
    });

    it('GET /signin reports settings_unreadable and shows no guessed region', async () => {
      const { opts } = unreadable('channel.email.nylas_region');
      await build(opts);
      const res = await req('GET', '/api/registry/nylas/signin');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ ready: false, reason: 'settings_unreadable', callbackUrl: CALLBACK });
      expect(body.region).toBeUndefined();
      expect(body.googleRedirectUri).toBeUndefined();
      expect(opts.makeClient).not.toHaveBeenCalled();
    });
  });

  describe('POST /signin-links', () => {
    const URL_OUT = 'https://curia.example.com/api/mailbox-signin/start/tok22';
    const expiresAt = new Date('2026-11-18T12:00:00Z');
    function withSignIn(over: Record<string, unknown> = {}) {
      const signIn = {
        mint: vi.fn(async () => ({ url: URL_OUT, expiresAt })),
        mintForOperator: vi.fn(async () => ({ url: URL_OUT, expiresAt })),
        ...over,
      };
      return { signIn, ...setup({ signIn } as Partial<NylasSetupRouteOptions>) };
    }

    it('401s without auth', async () => {
      await build(withSignIn().opts);
      const res = await app.inject({ method: 'POST', url: '/api/registry/nylas/signin-links', payload: { target: 'curia' } });
      expect(res.statusCode).toBe(401);
    });

    it('mints a Curia link with no pinned address', async () => {
      const { opts, signIn } = withSignIn();
      await build(opts);
      const res = await req('POST', '/api/registry/nylas/signin-links', { target: 'curia', label: ' Curia ' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ url: URL_OUT, expiresAt: expiresAt.toISOString() });
      expect(signIn.mintForOperator).toHaveBeenCalledWith({ target: 'curia', label: 'Curia' });
    });

    it('mints an unpinned operator principal link when no address is given (Google decides the account)', async () => {
      const { opts, signIn } = withSignIn();
      await build(opts);
      const res = await req('POST', '/api/registry/nylas/signin-links', { target: 'principal' });
      expect(res.statusCode).toBe(200);
      expect(signIn.mintForOperator).toHaveBeenCalledWith({ target: 'principal' });
      // Never the agent path, which would pin the link to the principal's primary address.
      expect(signIn.mint).not.toHaveBeenCalled();
    });

    it('pins a principal link to the address the operator names', async () => {
      const { opts, signIn } = withSignIn();
      await build(opts);
      await req('POST', '/api/registry/nylas/signin-links', { target: 'principal', address: ' Boss@Gmail.com ' });
      expect(signIn.mintForOperator).toHaveBeenCalledWith({ target: 'principal', expectedEmail: 'Boss@Gmail.com' });
      // R8: the operator may pin a Curia link to an address too.
      await req('POST', '/api/registry/nylas/signin-links', { target: 'curia', address: 'assistant@office.com' });
      expect(signIn.mintForOperator).toHaveBeenLastCalledWith({ target: 'curia', expectedEmail: 'assistant@office.com' });
    });

    it('rejects a supplied non-string address with 400 and mints nothing', async () => {
      const { opts, signIn } = withSignIn();
      await build(opts);
      for (const address of [42, ['a@b.com'], { email: 'a@b.com' }, true, null]) {
        const res = await req('POST', '/api/registry/nylas/signin-links', { target: 'curia', address });
        expect(res.statusCode, JSON.stringify(address)).toBe(400);
      }
      expect(signIn.mint).not.toHaveBeenCalled();
      expect(signIn.mintForOperator).not.toHaveBeenCalled();
    });

    it('rejects a bad target or an over-long label with 400', async () => {
      await build(withSignIn().opts);
      expect((await req('POST', '/api/registry/nylas/signin-links', { target: 'x' })).statusCode).toBe(400);
      expect((await req('POST', '/api/registry/nylas/signin-links', { target: 'curia', label: 'a'.repeat(200) })).statusCode).toBe(400);
    });

    it('maps unavailable to 409 without echoing a token', async () => {
      const a = withSignIn({ mintForOperator: vi.fn(async () => { throw new MailboxSignInUnavailableError('no_api_key', 'Save the Nylas API key first (Channels → Email).'); }) });
      await build(a.opts);
      const r1 = await req('POST', '/api/registry/nylas/signin-links', { target: 'curia' });
      expect(r1.statusCode).toBe(409);
      expect(r1.json().error).toContain('Save the Nylas API key');
      expect(r1.body).not.toContain('tok22');
    });

    it('500s with a plain message on an unexpected error', async () => {
      const { opts } = withSignIn({ mintForOperator: vi.fn(async () => { throw new Error('db down tok22'); }) });
      await build(opts);
      const res = await req('POST', '/api/registry/nylas/signin-links', { target: 'curia' });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('db down');
    });

    it('409s when sign-in is not wired', async () => {
      await build(setup().opts);
      expect((await req('POST', '/api/registry/nylas/signin-links', { target: 'curia' })).statusCode).toBe(409);
    });
  });
});
