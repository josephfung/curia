// Agent-facing reason for a failed mailbox provider call. Built from the HTTP status only: a
// Nylas SDK error message can carry the mailbox grant id, which must never reach a model.

import { nylasStatus } from '../../src/channels/email/nylas-message-id.js';

// `write: true` is for a call that mutates: a 5xx or a missing status may arrive after the
// provider committed the write, so the outcome is unknown and a blind retry is not advised.
export function providerFailureReason(err: unknown, opts: { write?: boolean } = {}): string {
  const status = nylasStatus(err);
  if (status === 429) return 'the provider is rate limiting requests; retry in a moment';
  if (status === 401 || status === 403) return 'the provider rejected the mailbox credentials; retrying will not help';
  if (status === 404) return 'the provider could not find the requested mailbox or folder';
  if (opts.write && (status === undefined || status >= 500)) {
    return 'the outcome is unknown: the provider may have completed the request; list the folders to check before trying again';
  }
  if (status !== undefined && status >= 500) return 'the provider is unavailable; retry in a moment';
  if (status !== undefined) return `the provider returned HTTP ${status}`;
  return 'the call failed without a provider status';
}
