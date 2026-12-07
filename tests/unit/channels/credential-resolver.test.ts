// tests/unit/channels/credential-resolver.test.ts
import { describe, it, expect } from 'vitest';
import { channelCredentialStatus } from '../../../src/channels/credential-resolver.js';
import { getChannelDescriptor } from '../../../src/channels/catalog.js';
import type { ChannelDescriptor } from '../../../src/channels/catalog.js';

const signal: ChannelDescriptor = {
  name: 'signal', description: '', isToggleable: true,
  credentialFields: [
    { key: 'socket_path', label: 'Socket', secret: false, envFallback: 'SIGNAL_SOCKET_PATH' },
    { key: 'phone_number', label: 'Phone', secret: false, envFallback: 'SIGNAL_PHONE_NUMBER' },
  ],
  requiredSecretKeys: ['socket_path', 'phone_number'],
};

const fakeSecrets = (present: Record<string, string>) => ({
  async get(name: string) { return present[name] ?? null; },
});

describe('channelCredentialStatus', () => {
  it('resolves from the vault first', async () => {
    const secrets = fakeSecrets({ 'channel.signal.socket_path': '/run/sig.sock', 'channel.signal.phone_number': '+15551234567' });
    const res = await channelCredentialStatus({ secrets, env: {} }, signal);
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields.map(f => f.source)).toEqual(['vault', 'vault']);
    expect(res.fields.find(f => f.key === 'phone_number')!.preview).toBe('+15551234567');
  });

  it('falls back to env when vault is empty', async () => {
    const secrets = fakeSecrets({});
    const env = { SIGNAL_SOCKET_PATH: '/run/sig.sock', SIGNAL_PHONE_NUMBER: '+15551234567' };
    const res = await channelCredentialStatus({ secrets, env }, signal);
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields.map(f => f.source)).toEqual(['env', 'env']);
  });

  it('returns a non-secret preview and never a secret value', async () => {
    const sms: ChannelDescriptor = {
      name: 'sms', description: '', isToggleable: true,
      credentialFields: [
        { key: 'api_key', label: 'API key', secret: true },
        { key: 'from_number', label: 'Number', secret: false },
      ],
      requiredSecretKeys: ['api_key', 'from_number'],
    };
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({ 'channel.sms.api_key': 'KEY_SUPER_SECRET', 'channel.sms.from_number': '+14165550100' }),
      env: {},
    }, sms);
    expect(res.fields.find(f => f.key === 'api_key')!.preview).toBeUndefined();
    expect(res.fields.find(f => f.key === 'from_number')!.preview).toBe('+14165550100');
    expect(JSON.stringify(res)).not.toContain('KEY_SUPER_SECRET');
  });

  it('reports missing when neither vault nor env nor config provides a required key', async () => {
    const res = await channelCredentialStatus({ secrets: fakeSecrets({}), env: {} }, signal);
    expect(res.requiredResolvable).toBe(false);
    expect(res.fields.find(f => f.key === 'socket_path')!.source).toBe('missing');
  });

  it('treats caller-supplied config keys as satisfied', async () => {
    const res = await channelCredentialStatus(
      { secrets: fakeSecrets({}), env: {}, configResolvedKeys: new Set(['socket_path', 'phone_number']) },
      signal,
    );
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields.map(f => f.source)).toEqual(['config', 'config']);
  });

  it('treats a whitespace-only vault value as absent (not resolvable), matching the runtime overlay', async () => {
    // A "   " vault row must NOT report resolvable: applyChannelVaultSecrets trims it to
    // undefined, so reporting it resolvable here would reintroduce the #964 divergence.
    const secrets = fakeSecrets({ 'channel.signal.socket_path': '   ', 'channel.signal.phone_number': '+15551234567' });
    const res = await channelCredentialStatus({ secrets, env: {} }, signal);
    expect(res.requiredResolvable).toBe(false);
    expect(res.fields.find(f => f.key === 'socket_path')!.source).toBe('missing');
  });

  it('falls through a whitespace-only vault value to a usable env fallback', async () => {
    const secrets = fakeSecrets({ 'channel.signal.socket_path': '  ' });
    const env = { SIGNAL_SOCKET_PATH: '/run/sig.sock', SIGNAL_PHONE_NUMBER: '+15551234567' };
    const res = await channelCredentialStatus({ secrets, env }, signal);
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields.find(f => f.key === 'socket_path')!.source).toBe('env');
  });

  it('reports the real Signal catalog descriptor resolvable from console-only vault keys (#1140)', async () => {
    const descriptor = getChannelDescriptor('signal')!;
    const secrets = fakeSecrets({
      'channel.signal.socket_path': '/run/sig.sock',
      'channel.signal.phone_number': '+15551234567',
    });
    const res = await channelCredentialStatus({ secrets, env: {} }, descriptor);
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields.map(f => f.source)).toEqual(['vault', 'vault']);
  });

  it('a channel with no required keys is always resolvable', async () => {
    const http: ChannelDescriptor = { name: 'http', description: '', isToggleable: false, credentialFields: [], requiredSecretKeys: [] };
    const res = await channelCredentialStatus({ secrets: fakeSecrets({}), env: {} }, http);
    expect(res.requiredResolvable).toBe(true);
    expect(res.fields).toEqual([]);
  });

  const voice = getChannelDescriptor('voice')!;
  const livekit = {
    'channel.voice.livekit_url': 'ws://localhost:7880',
    'channel.voice.livekit_api_key': 'key',
    'channel.voice.livekit_api_secret': 'secret',
  };

  it('requires the cloud speech keys when no provider is chosen', async () => {
    const res = await channelCredentialStatus({ secrets: fakeSecrets(livekit), env: {} }, voice);
    expect(res.requiredResolvable).toBe(false);
  });

  it('treats saved cloud keys and no choice as cloud, and resolves', async () => {
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({
        ...livekit,
        'channel.voice.deepgram_api_key': 'dg',
        'channel.voice.cartesia_api_key': 'ca',
        'channel.voice.cartesia_voice_id': 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      }),
      env: {},
    }, voice);
    expect(res.requiredResolvable).toBe(true);
  });

  it('does not require a cloud key for a side explicitly set to local', async () => {
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({
        ...livekit,
        'channel.voice.stt_provider': 'local',
        'channel.voice.tts_provider': 'local',
      }),
      env: {},
    }, voice);
    expect(res.requiredResolvable).toBe(true);
  });

  it('requires Cartesia when only STT is local and Cartesia is not saved', async () => {
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({
        ...livekit,
        'channel.voice.stt_provider': 'local',
      }),
      env: {},
    }, voice);
    expect(res.requiredResolvable).toBe(false);
  });

  it('does not treat a Pocket name as a Cartesia voice', async () => {
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({
        ...livekit,
        'channel.voice.deepgram_api_key': 'dg',
        'channel.voice.cartesia_api_key': 'ca',
        'channel.voice.tts_voice': 'alba',
      }),
      env: {},
    }, voice);
    expect(res.requiredResolvable).toBe(false);
  });

  it('resolves a mixed install: local STT and saved Cartesia', async () => {
    const res = await channelCredentialStatus({
      secrets: fakeSecrets({
        ...livekit,
        'channel.voice.stt_provider': 'local',
        'channel.voice.cartesia_api_key': 'ca',
        'channel.voice.cartesia_voice_id': 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      }),
      env: {},
    }, voice);
    expect(res.requiredResolvable).toBe(true);
  });
});
