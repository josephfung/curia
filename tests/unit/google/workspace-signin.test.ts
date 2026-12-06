// Google Workspace sign-in (#2683): the pure helpers and the live status check. The state and
// callback paths run against real Postgres in tests/integration/google-workspace-signin.test.ts.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSilentLogger } from '../../../src/logger.js';
import {
  GOOGLE_DRIVE_ABOUT_URL,
  GOOGLE_TOKEN_URL,
  GoogleWorkspaceSignInService,
  WORKSPACE_REQUIRED_SCOPES,
  WORKSPACE_STATUS_CACHE_MS,
  WorkspaceCheckUnavailableError,
  idTokenClaims,
  missingWorkspaceScopes,
  workspaceCallbackUrl,
  type WorkspaceSettings,
} from '../../../src/google/workspace-signin.js';
import {
  quoteEmailForFilename,
  workspaceCredentialPath,
  writeWorkspaceToken,
  type WorkspaceTokenFile,
} from '../../../src/google/workspace-token-file.js';

const SETTINGS: WorkspaceSettings = { email: 'curia@example.com', clientId: 'client-1', clientSecret: 'secret-1' };
const SCOPES = [...WORKSPACE_REQUIRED_SCOPES];

describe('quoteEmailForFilename (workspace-mcp’s quote(email, safe="@._-"))', () => {
  it.each([
    ['curia@example.com', 'curia@example.com'],
    ['curia+docs@example.com', 'curia%2Bdocs@example.com'],
    ['a.b_c-d~e@x.io', 'a.b_c-d~e@x.io'],
    ['../evil@x.com', '..%2Fevil@x.com'],
    ['café@x.com', 'caf%C3%A9@x.com'],
  ])('%s → %s', (email, file) => {
    expect(quoteEmailForFilename(email)).toBe(file);
  });

  it('keeps every file inside the credentials directory', () => {
    expect(workspaceCredentialPath('../../etc/passwd@x', '/home/curia')).toBe('/home/curia/.google_workspace_mcp/credentials/..%2F..%2Fetc%2Fpasswd@x.json');
  });
});

describe('workspaceCallbackUrl', () => {
  it.each([
    ['https://curia.example.com', 'https://curia.example.com/api/google-workspace/callback'],
    ['https://curia.example.com/', 'https://curia.example.com/api/google-workspace/callback'],
    ['http://localhost:3000', 'http://localhost:3000/api/google-workspace/callback'],
    ['http://curia.example.com', null],
    ['not a url', null],
    [undefined, null],
  ])('%s → %s', (origin, url) => {
    expect(workspaceCallbackUrl(origin)).toBe(url);
  });
});

describe('missingWorkspaceScopes', () => {
  it('needs Drive, Docs and Sheets in full', () => {
    expect(missingWorkspaceScopes(SCOPES.join(' '))).toEqual([]);
    expect(missingWorkspaceScopes('https://www.googleapis.com/auth/drive.readonly')).toEqual(SCOPES);
    expect(missingWorkspaceScopes(undefined)).toEqual(SCOPES);
  });
});

describe('idTokenClaims', () => {
  const token = (c: object) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
  it('reads the address lowercased, whether it is verified, and the audience', () => {
    expect(idTokenClaims(token({ email: 'Curia@Example.com', email_verified: true, aud: 'c' })))
      .toEqual({ email: 'curia@example.com', emailVerified: true, aud: 'c' });
  });
  it('names no one for a missing or malformed token', () => {
    expect(idTokenClaims(undefined).email).toBeNull();
    expect(idTokenClaims('a.%%%.b').email).toBeNull();
    expect(idTokenClaims(token({ email: 'x@y.z' })).emailVerified).toBe(false);
  });
});

describe('GoogleWorkspaceSignInService.status', () => {
  let home: string;
  let now: number;
  let refreshes: number;
  let answer: () => Response;
  let driveAnswer: () => Response;
  let driveCalls: Array<string | null>;

  const pool = { query: async () => { throw new Error('status never touches the database'); } };

  function service(settings: WorkspaceSettings = SETTINGS): GoogleWorkspaceSignInService {
    return new GoogleWorkspaceSignInService({
      pool: pool as never,
      logger: createSilentLogger(),
      appOrigin: 'https://curia.example.com',
      readSettings: async () => settings,
      home,
      now: () => now,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url) === GOOGLE_DRIVE_ABOUT_URL) {
          driveCalls.push(new Headers(init?.headers).get('authorization'));
          return driveAnswer();
        }
        expect(String(url)).toBe(GOOGLE_TOKEN_URL);
        expect(new URLSearchParams(String(init?.body)).get('grant_type')).toBe('refresh_token');
        refreshes++;
        return answer();
      }) as typeof fetch,
    });
  }

  /** Counts only the token refreshes; the Drive check answers 200. */
  const tokenOnly = (url: string | URL | Request): Response => {
    if (String(url) === GOOGLE_DRIVE_ABOUT_URL) return new Response('{}', { status: 200 });
    refreshes++;
    return answer();
  };

  const saved: WorkspaceTokenFile = {
    token: 'old', refresh_token: 'fake-refresh', token_uri: GOOGLE_TOKEN_URL, client_id: 'client-1', client_secret: 'secret-1', scopes: SCOPES, expiry: null,
  };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'curia-gws-status-'));
    now = 1_000_000;
    refreshes = 0;
    answer = () => new Response(JSON.stringify({ access_token: 'new', scope: SCOPES.join(' ') }), { status: 200 });
    driveAnswer = () => new Response(JSON.stringify({ user: { emailAddress: 'curia@example.com' } }), { status: 200 });
    driveCalls = [];
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  it('not_configured, naming each missing setting, without asking Google', async () => {
    expect(await service({ email: '', clientId: 'c', clientSecret: null }).status())
      .toEqual({ state: 'not_configured', missing: ['Curia’s Google address', 'the OAuth client secret'] });
    expect(refreshes).toBe(0);
  });

  it('not_signed_in when there is no token file', async () => {
    expect(await service().status()).toEqual({ state: 'not_signed_in' });
    expect(refreshes).toBe(0);
  });

  it('signed_in for a token Google refreshes, such as one copied by hand before #2683', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    expect(await service().status()).toEqual({ state: 'signed_in' });
  });

  it('token_rejected when Google refuses the refresh token', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    answer = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/Sign in as Curia again/) });
  });

  it('token_rejected for any other 400/401 Google refusal, naming the code', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    answer = () => new Response(JSON.stringify({ error: 'deleted_client' }), { status: 401 });
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/deleted_client/) });
  });

  it('token_rejected, not "try again", for a damaged token file', async () => {
    const file = workspaceCredentialPath('curia@example.com', home);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{not json');
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/can’t read/) });
    expect(refreshes).toBe(0);
  });

  it('token_rejected for a token minted with another OAuth client, without asking Google', async () => {
    await writeWorkspaceToken('curia@example.com', { ...saved, client_id: 'old-client' }, home);
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/different OAuth client/) });
    expect(refreshes).toBe(0);
  });

  it('token_rejected when the secret was rotated since the sign-in: workspace-mcp still has the old one', async () => {
    await writeWorkspaceToken('curia@example.com', { ...saved, client_secret: 'old-secret' }, home);
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/secret changed/) });
    expect(refreshes).toBe(0);
  });

  it('refreshes with the saved client and secret when the file agrees', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    let sent: URLSearchParams | null = null;
    const s = new GoogleWorkspaceSignInService({
      pool: pool as never, logger: createSilentLogger(), appOrigin: 'https://curia.example.com',
      readSettings: async () => SETTINGS, home, now: () => now,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        if (String(u) === GOOGLE_DRIVE_ABOUT_URL) return new Response('{}', { status: 200 });
        sent = new URLSearchParams(String(init?.body));
        return answer();
      }) as typeof fetch,
    });
    expect((await s.status()).state).toBe('signed_in');
    expect(sent!.get('client_id')).toBe('client-1');
    expect(sent!.get('client_secret')).toBe('secret-1');
  });

  it('never reads a 200 without an access token as signed in', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    answer = () => new Response('<html>proxy</html>', { status: 200 });
    await expect(service().status()).rejects.toThrow(WorkspaceCheckUnavailableError);
  });

  it.each([
    ['client ID', { client_id: '' }],
    ['secret', { client_secret: '' }],
  ])('token_rejected when the file is missing its %s: workspace-mcp refreshes with the file’s', async (_n, missing) => {
    await writeWorkspaceToken('curia@example.com', { ...saved, ...missing }, home);
    expect(await service().status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/missing its OAuth client details/) });
    expect(refreshes).toBe(0);
  });

  it('does not reuse a cached signed_in after the saved secret changes', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    let settings = SETTINGS;
    const s = new GoogleWorkspaceSignInService({
      pool: pool as never, logger: createSilentLogger(), appOrigin: 'https://curia.example.com',
      readSettings: async () => settings, home, now: () => now,
      fetchImpl: (async (url: string | URL | Request) => tokenOnly(url)) as typeof fetch,
    });
    expect((await s.status()).state).toBe('signed_in');
    settings = { ...SETTINGS, clientSecret: 'secret-2' };
    expect(await s.status()).toMatchObject({ state: 'token_rejected', detail: expect.stringMatching(/secret changed/) });
  });

  it('token_rejected when the grant lacks a scope', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    answer = () => new Response(JSON.stringify({ access_token: 'n', scope: SCOPES[0] }), { status: 200 });
    expect((await service().status()).state).toBe('token_rejected');
  });

  it('adds the MCP server switch to signed_in, read fresh even from the cache', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    let enabled = false;
    const s = new GoogleWorkspaceSignInService({
      pool: pool as never, logger: createSilentLogger(), appOrigin: 'https://curia.example.com',
      readSettings: async () => SETTINGS, home, now: () => now,
      fetchImpl: (async (url: string | URL | Request) => tokenOnly(url)) as typeof fetch,
      mcpServer: { isEnabled: async () => enabled, enable: async () => { enabled = true; } },
    });
    expect(await s.status()).toEqual({ state: 'signed_in', serverEnabled: false });
    enabled = true;
    expect(await s.status()).toEqual({ state: 'signed_in', serverEnabled: true });
    expect(refreshes).toBe(1);
  });

  it('throws, rather than guessing, when Google does not answer', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    answer = () => new Response('oops', { status: 503 });
    await expect(service().status()).rejects.toThrow(WorkspaceCheckUnavailableError);
  });

  it('signed_in only after Drive itself answers, asked with the refreshed token (#2885)', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    expect(await service().status()).toEqual({ state: 'signed_in' });
    expect(driveCalls).toEqual(['Bearer new']);
  });

  it('drive_unavailable naming a disabled Drive API and its project, and asks again next time', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    driveAnswer = () => new Response(JSON.stringify({
      error: {
        code: 403,
        message: 'Google Drive API has not been used in project 908000000001 before or it is disabled.',
        errors: [{ reason: 'accessNotConfigured' }],
        status: 'PERMISSION_DENIED',
      },
    }), { status: 403 });
    const s = service();
    expect(await s.status()).toEqual({
      state: 'drive_unavailable',
      detail: expect.stringMatching(/Google Drive API is not enabled[\s\S]*https:\/\/console\.cloud\.google\.com\/apis\/library\/drive\.googleapis\.com\?project=908000000001/),
    });
    // Not cached: once the API is enabled, the next check sees it.
    driveAnswer = () => new Response('{}', { status: 200 });
    expect(await s.status()).toEqual({ state: 'signed_in' });
    expect(driveCalls).toHaveLength(2);
  });

  it('drive_unavailable for a disabled API reported as SERVICE_DISABLED, with no project link it cannot read', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    driveAnswer = () => new Response(JSON.stringify({
      error: { code: 403, message: 'disabled', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] },
    }), { status: 403 });
    const status = await service().status();
    expect(status).toMatchObject({ state: 'drive_unavailable', detail: expect.stringMatching(/Google Drive API is not enabled/) });
    expect(JSON.stringify(status)).not.toMatch(/https:/);
  });

  it('drive_unavailable for any other Drive refusal, naming its status and reason', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    driveAnswer = () => new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }), { status: 403 });
    expect(await service().status()).toMatchObject({ state: 'drive_unavailable', detail: expect.stringMatching(/HTTP 403 insufficientPermissions/) });
  });

  it.each([
    ['a server error', () => new Response('oops', { status: 503 })],
    ['a rate limit', () => new Response('{}', { status: 429 })],
    ['a per-user rate limit as a 403', () => new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } }), { status: 403 })],
    ['a rate limit as a 403', () => new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } }), { status: 403 })],
  ])('throws, rather than guessing, when Drive gives %s', async (_n, drive) => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    driveAnswer = drive;
    await expect(service().status()).rejects.toThrow(WorkspaceCheckUnavailableError);
  });

  it('throws when Drive cannot be reached', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    driveAnswer = () => { throw new TypeError('fetch failed'); };
    await expect(service().status()).rejects.toThrow(WorkspaceCheckUnavailableError);
  });

  it('reuses a result until the cache lapses or the token file changes', async () => {
    await writeWorkspaceToken('curia@example.com', saved, home);
    const s = service();
    await s.status();
    await s.status();
    expect(refreshes).toBe(1);
    now += WORKSPACE_STATUS_CACHE_MS + 1;
    await s.status();
    expect(refreshes).toBe(2);
    // A new sign-in rewrites the file: the next check asks again.
    const file = workspaceCredentialPath('curia@example.com', home);
    await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
    await s.status();
    expect(refreshes).toBe(3);
  });
});
