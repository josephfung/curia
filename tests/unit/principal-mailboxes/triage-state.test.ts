import { describe, it, expect } from 'vitest';
import { TriageState } from '../../../src/principal-mailboxes/triage-state.js';
import { dueMailboxes, sentPassDueMailboxes } from '../../../src/principal-mailboxes/triage-due.js';
import { parseCadence, TRIAGE_DAILY_CEILING } from '../../../src/principal-mailboxes/triage-cadence.js';

function fakeCfg() {
  const m = new Map<string, string>();
  return {
    m,
    get: async (ns: string, k: string) => m.get(`${ns}/${k}`) ?? null,
    set: async (ns: string, k: string, v: string) => { m.set(`${ns}/${k}`, v); return { stored: true, action: 'created' }; },
  };
}
const TZ = 'America/Toronto';
const make = () => { const cfg = fakeCfg(); return { cfg, st: new TriageState(cfg, () => TZ) }; };

describe('TriageState', () => {
  it('batch counter resets on a new local day', async () => {
    const { st, cfg } = make();
    // 23:30 EDT on 06-10 and 00:30 EDT on 06-11 are both 06-11 in UTC, but different local days
    const lateEvening = new Date('2026-06-11T03:30:00Z');
    const afterMidnight = new Date('2026-06-11T04:30:00Z');
    expect(await st.batchesToday(lateEvening)).toBe(0);
    expect(await st.addBatch(lateEvening)).toBe(1);
    expect(await st.addBatch(lateEvening)).toBe(2);
    expect(await st.batchesToday(lateEvening)).toBe(2);
    expect(await st.batchesToday(afterMidnight)).toBe(0);
    expect(await st.addBatch(afterMidnight)).toBe(1);
    expect(cfg.m.get('ceo_inbox/triage.batches.2026-06-10')).toBe('2');
    expect(cfg.m.get('ceo_inbox/triage.batches.2026-06-11')).toBe('1');
  });

  it('state is per mailbox', async () => {
    const { st, cfg } = make();
    const t = new Date('2026-06-10T14:00:00Z');
    await st.markDrained('work', t);
    await st.setDraining('work', true);
    await st.setBacklogAlarmed('work', true);
    expect(await st.lastDrainedAt('work')).toEqual(t);
    expect(await st.lastDrainedAt('home')).toBeNull();
    expect(await st.isDraining('work')).toBe(true);
    expect(await st.isDraining('home')).toBe(false);
    expect(await st.backlogAlarmed('work')).toBe(true);
    expect(await st.backlogAlarmed('home')).toBe(false);
    await st.setDraining('work', false);
    await st.setBacklogAlarmed('work', false);
    expect(await st.isDraining('work')).toBe(false);
    expect(await st.backlogAlarmed('work')).toBe(false);
    expect(cfg.m.has('ceo_inbox/triage.work.last_drained_at')).toBe(true);
    expect(cfg.m.has('ceo_inbox/triage.work.draining')).toBe(true);
    expect(cfg.m.has('ceo_inbox/triage.work.backlog_alarmed')).toBe(true);
  });

  it('a corrupt last_drained_at reads as null (so the mailbox is due)', async () => {
    const { st, cfg } = make();
    cfg.m.set('ceo_inbox/triage.work.last_drained_at', 'yesterday-ish');
    expect(await st.lastDrainedAt('work')).toBeNull();
  });

  it('ceilingReached is false below the ceiling, true at it, and true for a corrupt count', async () => {
    const { st, cfg } = make();
    const now = new Date('2026-06-10T14:00:00Z');
    expect(await st.ceilingReached(now)).toBe(false);
    cfg.m.set('ceo_inbox/triage.batches.2026-06-10', String(TRIAGE_DAILY_CEILING - 1));
    expect(await st.ceilingReached(now)).toBe(false);
    cfg.m.set('ceo_inbox/triage.batches.2026-06-10', String(TRIAGE_DAILY_CEILING));
    expect(await st.ceilingReached(now)).toBe(true);
    cfg.m.set('ceo_inbox/triage.batches.2026-06-10', 'garbage');
    expect(await st.ceilingReached(now)).toBe(true);
  });

  it('a corrupt batch count reads as the ceiling (triage stops)', async () => {
    const { st, cfg } = make();
    const now = new Date('2026-06-10T14:00:00Z');
    for (const bad of ['abc', '-3', '1.5', '', '12x']) {
      cfg.m.set('ceo_inbox/triage.batches.2026-06-10', bad);
      expect(await st.batchesToday(now)).toBe(TRIAGE_DAILY_CEILING);
    }
  });
});

describe('dueMailboxes', () => {
  const tz = 'America/Toronto';
  const hourly = parseCadence('hourly 06:00-23:00')!;
  const now = new Date('2026-06-10T14:00:00Z'); // 10:00 EDT

  it('returns mailboxes whose cadence says due', async () => {
    const { st } = make();
    await st.markDrained('work', new Date('2026-06-10T12:00:00Z'));
    await st.markDrained('home', new Date('2026-06-10T13:45:00Z'));
    const due = await dueMailboxes({ mailboxIds: ['work', 'home'], cadences: { work: hourly, home: hourly }, state: st, now, tz });
    expect(due).toEqual(['work']);
  });

  it('a draining mailbox is due inside its window even before its interval elapses (R53)', async () => {
    const { st } = make();
    await st.markDrained('home', new Date('2026-06-10T13:59:00Z'));
    await st.setDraining('home', true);
    expect(await dueMailboxes({ mailboxIds: ['home'], cadences: { home: hourly }, state: st, now, tz })).toEqual(['home']);
  });

  it('a draining mailbox is NOT due outside its window, and resumes when the window reopens (R53)', async () => {
    const { st } = make();
    await st.markDrained('home', new Date('2026-06-10T07:00:00Z'));
    await st.setDraining('home', true);
    const night = new Date('2026-06-10T07:00:00Z'); // 03:00 EDT, window is 06:00-23:00
    expect(await dueMailboxes({ mailboxIds: ['home'], cadences: { home: hourly }, state: st, now: night, tz })).toEqual([]);
    const morning = new Date('2026-06-10T10:30:00Z'); // 06:30 EDT
    expect(await dueMailboxes({ mailboxIds: ['home'], cadences: { home: hourly }, state: st, now: morning, tz })).toEqual(['home']);
  });

  it('a draining mailbox on a weekdays cadence is not due on a Saturday (R53)', async () => {
    const { st } = make();
    await st.setDraining('home', true);
    const weekdays = parseCadence('hourly weekdays')!;
    const saturday = new Date('2026-06-13T14:00:00Z');
    expect(await dueMailboxes({ mailboxIds: ['home'], cadences: { home: weekdays }, state: st, now: saturday, tz })).toEqual([]);
  });

  it('a mailbox with no cadence entry uses the default, and order follows mailboxIds', async () => {
    const { st } = make();
    const due = await dueMailboxes({ mailboxIds: ['b', 'a'], cadences: {}, state: st, now, tz });
    expect(due).toEqual(['b', 'a']);
  });

  it('returns nothing for no mailboxes', async () => {
    const { st } = make();
    expect(await dueMailboxes({ mailboxIds: [], cadences: {}, state: st, now, tz })).toEqual([]);
  });
});

describe('sent-pass cadence state', () => {
  it('round-trips last_sent_pass_at, and a corrupt value reads as null', async () => {
    const { st, cfg } = make();
    expect(await st.lastSentPassAt('home')).toBeNull();
    const at = new Date('2026-06-11T14:00:00Z');
    expect(await st.markSentPass('home', at)).toBe(true);
    expect(cfg.m.get('ceo_inbox/triage.home.last_sent_pass_at')).toBe(at.toISOString());
    expect(await st.lastSentPassAt('home')).toEqual(at);
    cfg.m.set('ceo_inbox/triage.home.last_sent_pass_at', 'garbage');
    expect(await st.lastSentPassAt('home')).toBeNull();
  });

  it('sentPassDueMailboxes follows the cadence, ignores draining, and falls back to the default', async () => {
    const { st } = make();
    const hourly = parseCadence('hourly')!;
    const now = new Date('2026-06-11T14:00:00Z');
    await st.setDraining('a', true);
    await st.markSentPass('b', new Date('2026-06-11T13:30:00Z'));
    await st.markSentPass('c', new Date('2026-06-11T12:30:00Z'));
    // a: draining but never passed -> due (drain state is inbound's); b: passed 30 min ago -> not due;
    // c: passed 90 min ago -> due; d: no cadence entry -> default cadence, never passed -> due.
    const due = await sentPassDueMailboxes({ mailboxIds: ['a', 'b', 'c', 'd'], cadences: { a: hourly, b: hourly, c: hourly }, state: st, now, tz: TZ });
    expect(due).toEqual(['a', 'c', 'd']);
  });
});
