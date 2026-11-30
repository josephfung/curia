import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { DeepDiveService } from '../../../../src/onboarding/deep-dive/service.js';
import { STALL_MINUTES } from '../../../../src/onboarding/deep-dive/limits.js';
import {
  newCalibrationState,
  readCalibrationState,
  writeCalibrationState,
} from '../../../../src/onboarding/deep-dive/calibration.js';
import {
  readDeepDiveState,
  writeDeepDiveState,
  type DeepDiveState,
} from '../../../../src/onboarding/deep-dive/state.js';

const logger = pino({ level: 'silent' });
const NOW = new Date('2026-11-23T12:00:00.000Z');

const base: DeepDiveState = {
  status: 'delivered',
  startedAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:30:00.000Z',
  mailboxIds: ['old'],
  summaryPath: null,
  draftPaths: [],
  reviewTaskId: null,
  backfilled: null,
  spendUsd: 0,
  requests: 0,
  rateLimited: 0,
  error: null,
};

function setup(opts: { mailboxIds?: string[]; run?: (s: DeepDiveState) => Promise<void>; calibrate?: (startedAt: string) => Promise<void> } = {}) {
  const data = new Map<string, string>();
  const configStore = {
    get: async (ns: string, k: string) => data.get(`${ns}/${k}`) ?? null,
    set: async (ns: string, k: string, v: string) => {
      data.set(`${ns}/${k}`, v);
      return { stored: true, action: 'created' as const };
    },
  };
  const run = vi.fn(opts.run ?? (async () => undefined));
  const calibrate = vi.fn(opts.calibrate ?? (async () => undefined));
  const mailboxes = {
    list: async () => (opts.mailboxIds ?? ['personal']).map((id) => ({ id })),
  };
  const svc = new DeepDiveService({
    configStore,
    stateLock: (fn) => fn(),
    mailboxes: mailboxes as never,
    workingDocsRepo: {} as never,
    taskRepo: {} as never,
    contactService: {} as never,
    officeAddresses: async () => [],
    onboardingService: {} as never,
    scheduler: {} as never,
    providerRouter: {} as never,
    modelRouter: {} as never,
    bus: {} as never,
    estimateCost: (() => 0) as never,
    modelRegistry: {} as never,
    officeIdentity: {} as never,
    readWorkingHours: async () => null,
    timezone: () => 'UTC',
    logger,
    now: () => NOW,
    run,
    calibrate,
  });
  const read = () => readDeepDiveState(configStore);
  const seed = (s: Partial<DeepDiveState>) => writeDeepDiveState(configStore, { ...base, ...s });
  return { svc, run, calibrate, read, seed, configStore };
}

const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

describe('DeepDiveService.startOnce', () => {
  it('starts when no state and a mailbox exists', async () => {
    const t = setup({ mailboxIds: ['a', 'b'] });
    expect(await t.svc.startOnce()).toEqual({ started: true });
    const s = await t.read();
    expect(s?.status).toBe('scanning');
    expect(s?.mailboxIds).toEqual(['a', 'b']);
    expect(s?.startedAt).toBe(NOW.toISOString());
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it('does not await run', async () => {
    let release!: () => void;
    const t = setup({ run: () => new Promise<void>((r) => { release = r; }) });
    expect(await t.svc.startOnce()).toEqual({ started: true });
    release();
  });

  it.each(['delivered', 'failed'] as const)('is a no-op once a %s state exists', async (status) => {
    const t = setup();
    await t.seed({ status });
    expect(await t.svc.startOnce()).toEqual({ started: false, reason: 'already_ran' });
    expect(t.run).not.toHaveBeenCalled();
  });

  it('starts nothing with no mailbox', async () => {
    const t = setup({ mailboxIds: [] });
    expect(await t.svc.startOnce()).toEqual({ started: false, reason: 'no_mailbox' });
    expect(await t.read()).toBeNull();
    expect(t.run).not.toHaveBeenCalled();
  });

  it('force re-runs a finished run', async () => {
    const t = setup();
    await t.seed({ status: 'delivered' });
    expect(await t.svc.startOnce({ force: true })).toEqual({ started: true });
    const s = await t.read();
    expect(s?.status).toBe('scanning');
    expect(s?.mailboxIds).toEqual(['personal']);
    expect(s?.startedAt).toBe(NOW.toISOString());
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it('force refuses while running', async () => {
    const t = setup();
    await t.seed({ status: 'drafting' });
    expect(await t.svc.startOnce({ force: true })).toEqual({ started: false, reason: 'running' });
    expect(t.run).not.toHaveBeenCalled();
  });

  it('marks the run failed with the error when run rejects', async () => {
    const t = setup({ run: async () => { throw new Error('boom'); } });
    await t.svc.startOnce();
    await vi.waitFor(async () => {
      const s = await t.read();
      expect(s?.status).toBe('failed');
      expect(s?.error).toBe('boom');
    });
  });

  it('marks the run failed when run throws synchronously', async () => {
    const t = setup({ run: (() => { throw new Error('sync boom'); }) as never });
    expect(await t.svc.startOnce()).toEqual({ started: true });
    await vi.waitFor(async () => {
      const s = await t.read();
      expect(s?.status).toBe('failed');
      expect(s?.error).toBe('sync boom');
    });
  });

  it('a late rejection does not clobber a newer forced run', async () => {
    let reject!: (err: Error) => void;
    const t = setup({ run: () => new Promise<void>((_r, rej) => { reject = rej; }) });
    await t.svc.startOnce();
    // The run finished and a newer one started (different startedAt) before the old promise rejected.
    const newer: DeepDiveState = { ...base, status: 'scanning', startedAt: '2026-11-23T12:30:00.000Z', updatedAt: '2026-11-23T12:30:00.000Z' };
    await writeDeepDiveState(t.configStore, newer);
    reject(new Error('late'));
    await new Promise((r) => setTimeout(r, 10));
    expect(await t.read()).toEqual(newer);
  });

  it('a late rejection does not mark a delivered run failed', async () => {
    let reject!: (err: Error) => void;
    const t = setup({ run: () => new Promise<void>((_r, rej) => { reject = rej; }) });
    await t.svc.startOnce();
    const started = (await t.read())!;
    await writeDeepDiveState(t.configStore, { ...started, status: 'delivered' });
    reject(new Error('late'));
    await new Promise((r) => setTimeout(r, 10));
    expect((await t.read())?.status).toBe('delivered');
  });
});

describe('DeepDiveService.resumeIfStalled', () => {
  it('resumes a run older than STALL_MINUTES and touches updatedAt', async () => {
    const t = setup();
    await t.seed({ status: 'scanning', updatedAt: minutesAgo(STALL_MINUTES + 1) });
    expect(await t.svc.resumeIfStalled(NOW)).toBe(true);
    expect(t.run).toHaveBeenCalledTimes(1);
    expect((await t.read())?.updatedAt).toBe(NOW.toISOString());
    // a second tick must not double-resume
    expect(await t.svc.resumeIfStalled(NOW)).toBe(false);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it('ignores a fresh run', async () => {
    const t = setup();
    await t.seed({ status: 'drafting', updatedAt: minutesAgo(STALL_MINUTES - 1) });
    expect(await t.svc.resumeIfStalled(NOW)).toBe(false);
    expect(t.run).not.toHaveBeenCalled();
  });

  it('ignores finished runs and absent state', async () => {
    const t = setup();
    expect(await t.svc.resumeIfStalled(NOW)).toBe(false);
    await t.seed({ status: 'delivered', updatedAt: minutesAgo(1000) });
    expect(await t.svc.resumeIfStalled(NOW)).toBe(false);
    expect(t.run).not.toHaveBeenCalled();
  });
});

describe('DeepDiveService.resumeAtBoot', () => {
  it('resumes any running run regardless of age', async () => {
    const t = setup();
    await t.seed({ status: 'scanning', updatedAt: minutesAgo(1) });
    expect(await t.svc.resumeAtBoot()).toBe(true);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it('does not fire again a run this process already started (a re-run before the boot resume)', async () => {
    const t = setup();
    await t.seed({ status: 'delivered' });
    expect(await t.svc.startOnce({ force: true })).toEqual({ started: true });
    expect(await t.svc.resumeAtBoot()).toBe(false);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a finished or absent run', async () => {
    const t = setup();
    expect(await t.svc.resumeAtBoot()).toBe(false);
    await t.seed({ status: 'failed' });
    expect(await t.svc.resumeAtBoot()).toBe(false);
    expect(t.run).not.toHaveBeenCalled();
  });
});

describe('DeepDiveService voice calibration (#2802)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('starts once per install: a second start, running or finished, does not run again', async () => {
    const t = setup();
    expect(await t.svc.startCalibration()).toEqual({ started: true });
    await settle();
    expect(t.calibrate).toHaveBeenCalledWith(NOW.toISOString());
    expect(await readCalibrationState(t.configStore)).toMatchObject({ status: 'running', startedAt: NOW.toISOString() });
    expect(await t.svc.startCalibration()).toEqual({ started: false, reason: 'running' });

    await writeCalibrationState(t.configStore, { ...newCalibrationState(NOW.toISOString()), status: 'skipped', reason: 'too few' });
    expect(await t.svc.startCalibration()).toEqual({ started: false, reason: 'already_ran' });
    await settle();
    expect(t.calibrate).toHaveBeenCalledTimes(1);
  });

  it('marks the run failed when it throws past its own handling', async () => {
    const t = setup({ calibrate: async () => { throw new Error('boom'); } });
    await t.svc.startCalibration();
    await settle();
    await settle();
    expect(await readCalibrationState(t.configStore)).toMatchObject({ status: 'failed', reason: 'boom' });
  });

  it('at boot, marks a run another process left running as failed, and never re-runs it', async () => {
    const t = setup();
    await writeCalibrationState(t.configStore, newCalibrationState('2026-11-22T00:00:00.000Z'));
    expect(await t.svc.abandonInterruptedCalibration()).toBe(true);
    expect(await readCalibrationState(t.configStore)).toMatchObject({ status: 'failed', reason: 'interrupted by a restart; not re-run' });
    expect(t.calibrate).not.toHaveBeenCalled();
    expect(await t.svc.startCalibration()).toEqual({ started: false, reason: 'already_ran' });
  });

  it('at boot, leaves this process\'s own run alone', async () => {
    const t = setup({ calibrate: () => new Promise(() => {}) });
    await t.svc.startCalibration();
    expect(await t.svc.abandonInterruptedCalibration()).toBe(false);
    expect(await readCalibrationState(t.configStore)).toMatchObject({ status: 'running' });
  });
});
