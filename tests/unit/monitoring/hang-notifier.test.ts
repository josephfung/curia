import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { reportPreviousHang } from '../../../src/monitoring/hang-notifier.js';

describe('reportPreviousHang', () => {
  let dir: string;
  let recordPath: string;
  const sendNotification = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'curia-hang-'));
    recordPath = join(dir, 'hang.json');
    sendNotification.mockReset().mockResolvedValue(true);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const report = () => reportPreviousHang({
    recordPath, gateway: { sendNotification }, logger: pino({ level: 'silent' }), timezone: 'America/Toronto',
  });

  const record = JSON.stringify({
    at: '2026-10-22T18:00:00.000Z',
    stalledMs: 61_000,
    memory: { source: 'cgroup', used_bytes: 796917760, limit_bytes: 2147483648, oom_kills: 0 },
  });

  it('sends nothing after a normal restart', async () => {
    await report();
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('sends one notice after a hang, and none on the restart after that', async () => {
    writeFileSync(recordPath, record);
    await report();
    await report();
    expect(sendNotification).toHaveBeenCalledOnce();
    const notice = sendNotification.mock.calls[0]![0] as { notificationType: string; body: string };
    expect(notice.notificationType).toBe('hang_restart');
    expect(notice.body).toContain('2026-10-22T14:00:00');
    expect(notice.body).toContain('61 s');
    expect(notice.body).toContain('760 MB of 2048 MB');
  });

  it('keeps the record for the next start when the notice could not be sent', async () => {
    writeFileSync(recordPath, record);
    sendNotification.mockResolvedValueOnce(false);
    await report();
    expect(existsSync(recordPath)).toBe(true);
    await report();
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(existsSync(recordPath)).toBe(false);
  });

  it('still reports a hang whose record was cut short', async () => {
    writeFileSync(recordPath, '{"at":"2026-10');
    await report();
    expect(sendNotification).toHaveBeenCalledOnce();
    expect((sendNotification.mock.calls[0]![0] as { body: string }).body).toContain('unknown');
    expect(existsSync(recordPath)).toBe(false);
  });
});
