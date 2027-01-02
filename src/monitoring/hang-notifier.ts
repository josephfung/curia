// hang-notifier.ts — tells the operator that the previous run hung and was restarted (#2270).
//
// Like RecoveryNotifier, this goes through outboundGateway.sendNotification() and never the
// LLM. The notice is operator-routed (ADR-068): times and sizes only.

import { readFile, rm } from 'node:fs/promises';
import type { Logger } from '../logger.js';
import type { OutboundGateway } from '../skills/outbound-gateway.js';
import { toLocalIso } from '../time/timestamp.js';
import type { HangRecord } from './hang-record.js';

export interface ReportPreviousHangOptions {
  recordPath: string;
  /** Absent when no channel can send; the hang is then only logged. */
  gateway: Pick<OutboundGateway, 'sendNotification'> | undefined;
  logger: Logger;
  timezone: string;
}

/**
 * Send one notice if the previous run left a hang record, then remove it. Call once per boot,
 * after the email adapters have started. With no adapter or address to send through, the record
 * stays and the next boot tries again; a delivery that fails later is only logged. Never throws.
 */
export async function reportPreviousHang(options: ReportPreviousHangOptions): Promise<void> {
  const { recordPath, gateway, timezone } = options;
  const log = options.logger.child({ component: 'hang-notifier' });
  try {
    let text: string;
    try {
      text = await readFile(recordPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // the last run didn't hang
      throw err;
    }

    const record = parseRecord(text, log);
    log.error({ record }, 'The previous run hung and was killed by the hang watchdog');

    const sent = await gateway?.sendNotification({
      notificationType: 'hang_restart',
      subject: 'Curia hung and was restarted',
      body: noticeBody(record, timezone),
    });
    if (!sent) {
      log.warn('Hang notice not sent; the next start tries again');
      return;
    }
    await rm(recordPath);
  } catch (err) {
    // Best-effort: a notice about the last run must not break this one.
    log.error({ err, recordPath }, 'Could not report the previous hang');
  }
}

/** The process was dying when it wrote this, so it may be cut short. */
function parseRecord(text: string, log: Logger): Partial<HangRecord> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) return parsed as Partial<HangRecord>;
  } catch (err) {
    log.warn({ err }, 'The hang record is incomplete');
  }
  return {};
}

function noticeBody({ at, stalledMs, memory }: Partial<HangRecord>, timezone: string): string {
  const mb = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;
  let memoryLine = 'unknown';
  if (memory) {
    memoryLine = memory.limit_bytes === null
      ? mb(memory.used_bytes)
      : `${mb(memory.used_bytes)} of ${mb(memory.limit_bytes)}`;
  }
  return [
    'Curia stopped responding and restarted itself. It is running again.',
    '',
    `Restarted at:   ${at === undefined ? 'unknown' : toLocalIso(Date.parse(at) / 1000, timezone) ?? 'unknown'}`,
    `Unresponsive:   ${stalledMs === undefined ? 'unknown' : `${Math.round(stalledMs / 1000)} s`}`,
    `Memory in use:  ${memoryLine}`,
    '',
    'Work that was running at the time was cut off. The log just before the restart may show the cause.',
  ].join('\n');
}
