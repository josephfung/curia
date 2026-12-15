// approval-delivery.ts — send one pending approval on one channel (#2159).
//
// Approvals used to fan out from code: an email plus a Signal and a Slack DM for every
// request, about twenty principal-bound messages in a day and a half on one busy thread.
// Now the agent that owns the turn chooses ONE channel from the principal's standing
// preferences and calls deliver-approval, which lands here. Raise sites only create the row.
//
// One ping per approval. The row's notification_sent_at is claimed atomically before the
// send, so two callers (an agent and the expiry sweep's safety net, or a retry loop) cannot
// both deliver. A failed send releases the claim, so the agent can try its next channel and
// the safety net can still reach the principal.
//
// SMS is not an approval channel (GHSA-p49r-jqh2-v668): SMS does not authenticate the sender, so
// a texted "approve 3" cannot approve anything, and an approval sent there could not be answered
// there. An approval raised on an unauthenticated principal turn (`requesterUnverified`) goes only
// to Signal, Slack or the phone app, at most UNVERIFIED_CAP_PER_HOUR an hour, so a spoofer cannot
// flood the principal's verified channels; past the cap it waits in the digest.
//
// The principal sees the display the raise site had — contact references resolved to names
// (#2033) — registered here in memory at raise time. After a restart the registration is
// gone and the stored row payload is rendered instead; the description line still names
// who and what.

import type { ActionLogRepo } from './action-log-repo.js';
import type { ActionLogRow } from './action-log-types.js';
import type { OutboundGateway, OutboundSendRequest } from '../skills/outbound-gateway.js';
import { resolvePrincipalEmail, type ChannelIdentity, type PrincipalEmailRef } from '../contacts/types.js';
import type { Logger } from '../logger.js';
import { buildApprovalNotificationBody } from './approval-notification.js';
import { askPreamble } from './disclosure-decisions.js';

export type ApprovalChannel = 'signal' | 'web' | 'slack' | 'email';

/** Preference order when listing what is available. The agent still chooses. */
export const APPROVAL_CHANNELS: readonly ApprovalChannel[] = ['signal', 'web', 'slack', 'email'];

/** Channels that prove the principal is the one answering: the only ones an unverified request may use. */
export const VERIFIED_APPROVAL_CHANNELS: readonly ApprovalChannel[] = ['signal', 'web', 'slack'];

/** Unverified-request approvals sent (delivered or re-sent) per rolling hour before the rest wait in the digest. */
export const UNVERIFIED_CAP_PER_HOUR = 3;
const HOUR_MS = 60 * 60 * 1000;

/**
 * What a principal-matching message on an unverified channel matched, in words: "your SMS
 * number", "your email address". Keyed on the originator's channel id, for wording only. A
 * channel without its own wording is named as itself, so a new one is never mislabelled as
 * SMS or email.
 */
export function unverifiedChannelLabel(channel: string): string {
  switch (channel) {
    case 'sms': return 'SMS number';
    case 'email': return 'email address';
    // A caller-id voice transport (voice/caller-context.ts) proves no more than SMS does.
    case 'voice': return 'phone number (caller ID)';
    default: return `${channel} account`;
  }
}

export type DeliverResult =
  | { delivered: true; channel: ApprovalChannel; conversational?: boolean; queued?: boolean }
  | {
    delivered: false;
    /**
     * `verified_channel_required`: an unverified request asked for a channel that does not
     * prove the principal (email); `available` lists the verified ones. `rate_limited`: the
     * hourly cap for unverified requests is used up; it waits in the digest. `ambiguous`: a
     * re-send for verification named no approval and several are pending.
     */
    reason: 'not_found' | 'ambiguous' | 'already_delivered' | 'channel_unavailable' | 'send_failed' | 'verified_channel_required' | 'rate_limited';
    available: ApprovalChannel[];
  };

/** What the principal is shown for an approval, as the raise site saw it. */
export interface ApprovalDisplay {
  preamble: string;
  payload: Record<string, unknown>;
  extraLines?: string[];
  /**
   * The approval number the raise site read back after its insert (#2159 Phase 3), null when
   * it has none. The number SHOWN is always the row's own (it is what "approve 3" resolves
   * against); this one is only checked against it.
   */
  approvalNumber?: number | null;
  /**
   * A card checkout (#2744). The preamble is the whole ask, in the first person. The message
   * shows no approval number and no expiry timestamp; a reaction binds by message id.
   */
  conversational?: boolean;
}

export interface ApprovalDeliveryDeps {
  actionLogRepo: Pick<ActionLogRepo, 'findPendingByShortRef' | 'resolvePending' | 'claimNotification' | 'releaseNotification' | 'bindDeliveryMessage'>;
  outboundGateway: Pick<OutboundGateway, 'send'>;
  /** The shared array index.ts refreshes when the principal's identities change. */
  principalIdentities: readonly ChannelIdentity[];
  /** Live ref, so a post-boot email bind takes effect (#1514). */
  principalEmail: string | PrincipalEmailRef;
  logger: Logger;
  /** The phone app can take an approval when a device is subscribed or the chat is open. */
  webReachable?: () => boolean | Promise<boolean>;
}

// Approvals live 24–48h; anything older than this many registrations has long since been
// delivered or expired. Bounds memory without a timer.
const MAX_DISPLAYS = 500;

const REACT_CTA = 'React 👍 to approve or 👎 to deny this request.';

/** The tool a card checkout's approval replays. Matched by name to avoid an import cycle. */
const CARD_USE_CONFIRM_TOOL = 'card-use-confirm';

/**
 * How long a short-lived ask is still good for, as a sentence. Empty when there is no expiry,
 * it has already passed, or more than 90 minutes remain (a clock time would be the honest
 * phrasing there). A card checkout's 30 minutes always gets the sentence. No ISO timestamp (#2744).
 */
function holdSentence(expiresAt: Date | null, now = Date.now()): string {
  if (!expiresAt) return '';
  const minutes = Math.round((expiresAt.getTime() - now) / 60_000);
  if (minutes <= 0 || minutes > 90) return '';
  const span = minutes === 1 ? '1 minute' : `${minutes} minutes`;
  return `I'll hold this for about ${span}. `;
}

/** The closer of a card-checkout ask: either way of answering, then the question (#2744). */
export function conversationalClose(channel: ApprovalChannel, expiresAt: Date | null, now = Date.now()): string {
  const how = channel === 'signal' || channel === 'slack'
    ? 'A thumbs-up or a yes is enough. '
    : 'A yes or a no is enough. ';
  return `${holdSentence(expiresAt, now)}${how}Am I good to proceed?`;
}

/**
 * The ask after a restart, when the raise-time wording is gone. The stored description is
 * "Pay <amount> at <site> with <card> for: <purpose>".
 */
function cardUseFallbackPreamble(description: string | null): string {
  // One line: the purpose is free text, and a line break in it could start a line that looks like
  // another approval's fingerprint to the delivered-message binder.
  let text = (description ?? 'this checkout').replace(/\s+/gu, ' ').trim();
  // buildDescription (approval-trigger.ts) may lead with the repeat qualifier; say it as its own sentence.
  let repeat = '';
  const qualifier = /^(Second charge|Retry after a decline):\s+/u.exec(text);
  if (qualifier) {
    repeat = qualifier[1] === 'Second charge'
      ? 'This would be a second charge on this card at this site. '
      : 'The site declined an earlier payment, so I\'m retrying it. ';
    text = text.slice(qualifier[0].length);
  }
  const facts = text.replace(/^Pay\s+/u, '').replace(/[.?!]+$/u, '');
  return `${repeat}The checkout is ready to go. The page shows ${facts}. I can't process the payment without your approval.`;
}

/** Leads every unverified-request approval, whoever raised it. */
export const UNVERIFIED_REQUEST_NOTE =
  'This request came from a message that matches your contact details, but its channel can\'t prove you sent it. ' +
  'Approve only if it was you. If it wasn\'t, deny it: someone may be impersonating you.';

/** Sent once per window when the cap holds an unverified request back. */
export const UNVERIFIED_CAP_NOTICE =
  'More requests that claim to come from you, on channels that can\'t prove it, are waiting. ' +
  'They are listed in the console and your next digest; none will be sent here for the rest of the hour.';

function redeliverPreamble(ref: string, answeredOn: string): string {
  return `Someone answered approval ${ref} from your ${unverifiedChannelLabel(answeredOn)}, which can't be verified. If that was you, approve it here.`;
}
// For approvals without a number (raised before migration 098, or when all 999 were in use).
const REPLY_CTA = 'Reply approve or deny, with the reference.';

/** What to reply to a numbered approval (#2159 Phase 3): the principal types the number. */
function replyByNumberCta(approvalNumber: number): string {
  return `Reply "approve ${approvalNumber}" or "deny ${approvalNumber}".`;
}

export class ApprovalDelivery {
  private readonly displays = new Map<string, ApprovalDisplay>();
  /** Channels that already failed per approval, so they are not offered again (bounded like displays). */
  private readonly failedChannels = new Map<string, Set<ApprovalChannel>>();
  /** When each unverified-request approval went out in the last hour, oldest first. In memory: a restart allows one more batch. */
  private unverifiedSentAt: number[] = [];
  /** When the cap notice last went out, so it goes once per window. */
  private capNoticeAt: number | null = null;

  constructor(private readonly deps: ApprovalDeliveryDeps) {}

  /** Remember what the principal should be shown for `shortRef`. Called by raise sites. */
  registerDisplay(shortRef: string, display: ApprovalDisplay): void {
    if (this.displays.size >= MAX_DISPLAYS) {
      // Maps iterate in insertion order: drop the oldest.
      const oldest = this.displays.keys().next().value;
      if (oldest !== undefined) this.displays.delete(oldest);
    }
    this.displays.set(shortRef, display);
  }

  /** Channels the principal has a verified, active identity on, in APPROVAL_CHANNELS order. */
  async availableChannels(): Promise<ApprovalChannel[]> {
    return [...(await this.resolveRecipients()).keys()];
  }

  /** Send one pending approval on one channel. Never throws. */
  async deliver(shortRef: string, channel: ApprovalChannel): Promise<DeliverResult> {
    const { actionLogRepo, logger } = this.deps;
    const failed = this.failedChannels.get(shortRef);
    // One lookup per delivery: `web` reachability is a live query, so it is not repeated
    // for the chosen channel, and not cached across deliveries either.
    const recipients = await this.resolveRecipients();
    const available = [...recipients.keys()].filter((c) => !failed?.has(c));

    const row = await actionLogRepo.findPendingByShortRef(shortRef);
    if (!row) return { delivered: false, reason: 'not_found', available };
    if (row.notificationSentAt) return { delivered: false, reason: 'already_delivered', available };

    const unverified = row.requesterUnverified === true;
    if (unverified && !VERIFIED_APPROVAL_CHANNELS.includes(channel)) {
      return { delivered: false, reason: 'verified_channel_required', available: available.filter((c) => VERIFIED_APPROVAL_CHANNELS.includes(c)) };
    }

    const recipient = recipients.get(channel) ?? null;
    if (recipient === null) {
      return { delivered: false, reason: 'channel_unavailable', available: unverified ? available.filter((c) => VERIFIED_APPROVAL_CHANNELS.includes(c)) : available };
    }
    if (unverified && !(await this.takeUnverifiedSlot(channel, recipient, row.id))) {
      return { delivered: false, reason: 'rate_limited', available: [] };
    }

    // Build before claiming: a payload the renderer chokes on must not leave a claim behind,
    // which would make the row look delivered to the safety net forever.
    let request: OutboundSendRequest;
    try {
      request = this.buildRequest(row, channel, recipient);
    } catch (err) {
      logger.error({ err, rowId: row.id, shortRef, channel }, 'approval-delivery: could not build the approval message');
      if (unverified) this.unverifiedSentAt.pop();
      return { delivered: false, reason: 'send_failed', available: available.filter((c) => c !== channel) };
    }

    // Claim before sending: of two concurrent callers, exactly one gets to ping.
    if (!(await actionLogRepo.claimNotification(row.id))) {
      if (unverified) this.unverifiedSentAt.pop();
      return { delivered: false, reason: 'already_delivered', available };
    }

    let messageId: string | undefined;
    let threadId: string | undefined;
    let queued = false;
    let failure: string | undefined;
    try {
      // isSystemNotification: an approval must reach the principal even below the send
      // threshold it is asking about. skipNotificationOnBlock: a blocked approval must not
      // report itself. approvalActionLogId rides with a queued send so the flush can bind it.
      const result = await this.deps.outboundGateway.send(request, this.sendOptions(row.id));
      if (result.success) {
        messageId = result.messageId;
        threadId = result.threadId;
        // Durably queued while the transport is down (#1380): it goes out on reconnect, so
        // the claim stands. messageId is then a queue row id, not the provider's, so it is
        // not bound. The queue row carries this approval's id, and the flush binds the real
        // message from that. The "Approval <n>" (or, unnumbered, "Reference:") line remains a
        // fallback for a row queued before that id was stored.
        queued = result.queued === true;
      } else {
        failure = result.blockedReason ?? 'send failed';
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    if (failure !== undefined) {
      if (unverified) this.unverifiedSentAt.pop();
      await this.release(row.id);
      const remaining = this.markFailed(shortRef, channel, available);
      if (remaining.length === 0) {
        // The safety net will still retry, but every channel the agent could use has failed.
        logger.error({ rowId: row.id, shortRef, channel, failure }, 'approval-delivery: every channel failed for this approval');
      } else {
        logger.warn({ rowId: row.id, shortRef, channel, failure }, 'approval-delivery: send failed — claim released');
      }
      return { delivered: false, reason: 'send_failed', available: remaining };
    }

    // A principal's reply on the approval email's thread is marked as answering it (#2333).
    if (threadId && !queued && channel === 'email') {
      try {
        await actionLogRepo.bindDeliveryMessage(row.id, 'email-thread', threadId);
      } catch (err) {
        logger.warn({ err, rowId: row.id }, 'approval-delivery: delivered, but the email thread binding failed — a reply is not marked as answering it');
      }
    }
    // A reaction on the delivered message resolves the approval (#1479). Email is answered
    // by reply, so it has no message to bind.
    if (messageId && !queued && (channel === 'signal' || channel === 'slack')) {
      try {
        await actionLogRepo.bindDeliveryMessage(row.id, channel, messageId);
      } catch (err) {
        logger.warn({ err, rowId: row.id, channel }, 'approval-delivery: delivered, but the reaction binding failed — a reply still works');
      }
    }
    logger.info({ rowId: row.id, shortRef, channel, queued }, queued ? 'approval-delivery: queued until the channel reconnects' : 'approval-delivery: delivered');
    return { delivered: true, channel, ...(this.isConversational(row) ? { conversational: true } : {}), ...(queued ? { queued: true } : {}) };
  }

  /**
   * Send a pending approval again, on the first verified channel, because someone answered it
   * ("approve 3") from a channel that cannot prove it was the principal (GHSA-p49r-jqh2-v668).
   * It counts against the hourly cap. A row not yet delivered is claimed first and released if
   * the send fails, so it then counts as delivered (approve-action takes it; the safety net does
   * not send it again). `ref` is the approval number or short reference as the answer gave it;
   * empty means the sole pending approval, resolved as approve-action resolves it. Never throws.
   */
  async redeliverForVerification(ref: string, answeredOn: string): Promise<DeliverResult> {
    const { actionLogRepo, logger } = this.deps;
    let slotTaken = false;
    let claimedRowId: number | null = null;
    // Gives back what this call took when the re-send does not go out, a throw included.
    const undo = async (): Promise<void> => {
      if (slotTaken) this.unverifiedSentAt.pop();
      if (claimedRowId !== null) await this.release(claimedRowId);
    };
    try {
      const trimmed = ref.trim();
      const resolved = await actionLogRepo.resolvePending(trimmed === '' ? undefined : trimmed);
      const recipients = await this.resolveRecipients();
      const verified = [...recipients.keys()].filter((c) => VERIFIED_APPROVAL_CHANNELS.includes(c));
      if (!resolved.found) {
        return { delivered: false, reason: resolved.reason === 'ambiguous' ? 'ambiguous' : 'not_found', available: verified };
      }
      const row = resolved.row;
      const channel = verified[0];
      if (channel === undefined) return { delivered: false, reason: 'verified_channel_required', available: [] };
      const recipient = recipients.get(channel)!;
      if (!(await this.takeUnverifiedSlot(channel, recipient, row.id))) return { delivered: false, reason: 'rate_limited', available: [] };
      slotTaken = true;

      const shown = row.approvalNumber != null ? String(row.approvalNumber) : (row.shortRef ?? String(row.id));
      const request = this.buildRequest(row, channel, recipient, redeliverPreamble(shown, answeredOn));
      if (row.notificationSentAt === null) {
        if (!(await actionLogRepo.claimNotification(row.id))) {
          // Delivered by another caller just now: that delivery is the one to answer.
          await undo();
          return { delivered: false, reason: 'already_delivered', available: verified };
        }
        claimedRowId = row.id;
      }
      const result = await this.deps.outboundGateway.send(request, this.sendOptions(row.id));
      if (!result.success) {
        await undo();
        logger.warn({ rowId: row.id, channel, failure: result.blockedReason }, 'approval-delivery: re-send for verification failed');
        return { delivered: false, reason: 'send_failed', available: verified.filter((c) => c !== channel) };
      }
      if (result.messageId && result.queued !== true && (channel === 'signal' || channel === 'slack')) {
        try {
          await actionLogRepo.bindDeliveryMessage(row.id, channel, result.messageId);
        } catch (err) {
          logger.warn({ err, rowId: row.id, channel }, 'approval-delivery: re-sent, but the reaction binding failed — a reply still works');
        }
      }
      logger.info({ rowId: row.id, channel, answeredOn }, 'approval-delivery: re-sent for verification after an unverified answer');
      return { delivered: true, channel, ...(this.isConversational(row) ? { conversational: true } : {}) };
    } catch (err) {
      logger.error({ err, answeredOn }, 'approval-delivery: re-send for verification failed');
      await undo();
      return { delivered: false, reason: 'send_failed', available: [] };
    }
  }

  /**
   * Take one of the hour's unverified-request slots. When none is left, send the cap notice on
   * this verified channel once per window and return false. The caller gives the slot back
   * (pops it) when its send fails.
   */
  private async takeUnverifiedSlot(channel: ApprovalChannel, recipient: string, rowId: number): Promise<boolean> {
    const now = Date.now();
    this.unverifiedSentAt = this.unverifiedSentAt.filter((t) => now - t < HOUR_MS);
    if (this.unverifiedSentAt.length < UNVERIFIED_CAP_PER_HOUR) {
      this.unverifiedSentAt.push(now);
      return true;
    }
    this.deps.logger.warn({ rowId, channel }, 'approval-delivery: hourly cap for unverified requests reached — left for the digest');
    if (this.capNoticeAt !== null && now - this.capNoticeAt < HOUR_MS) return false;
    this.capNoticeAt = now;
    try {
      const result = await this.deps.outboundGateway.send(
        this.plainRequest(channel, recipient, UNVERIFIED_CAP_NOTICE),
        { isSystemNotification: true, skipNotificationOnBlock: true },
      );
      if (!result.success) this.deps.logger.warn({ channel, failure: result.blockedReason }, 'approval-delivery: cap notice not sent');
    } catch (err) {
      this.deps.logger.warn({ err, channel }, 'approval-delivery: cap notice not sent');
    }
    return false;
  }

  /** Remember a failed channel for this approval; returns the channels still worth trying. */
  private markFailed(shortRef: string, channel: ApprovalChannel, available: ApprovalChannel[]): ApprovalChannel[] {
    let failed = this.failedChannels.get(shortRef);
    if (!failed) {
      if (this.failedChannels.size >= MAX_DISPLAYS) {
        const oldest = this.failedChannels.keys().next().value;
        if (oldest !== undefined) this.failedChannels.delete(oldest);
      }
      failed = new Set();
      this.failedChannels.set(shortRef, failed);
    }
    failed.add(channel);
    return available.filter((c) => !failed.has(c));
  }

  private async release(rowId: number): Promise<void> {
    try {
      await this.deps.actionLogRepo.releaseNotification(rowId);
    } catch (err) {
      // The row now looks delivered when it was not: nothing else will retry it.
      this.deps.logger.error({ err, rowId }, 'approval-delivery: could not release the claim after a failed send — the approval will not be retried');
    }
  }

  /** Each channel with a recipient right now, in APPROVAL_CHANNELS order. */
  private async resolveRecipients(): Promise<Map<ApprovalChannel, string>> {
    const recipients = new Map<ApprovalChannel, string>();
    for (const channel of APPROVAL_CHANNELS) {
      const recipient = await this.recipientFor(channel);
      if (recipient !== null) recipients.set(channel, recipient);
    }
    return recipients;
  }

  private async recipientFor(channel: ApprovalChannel): Promise<string | null> {
    if (channel === 'web') return (await this.deps.webReachable?.()) ? 'principal' : null;
    if (channel === 'email') {
      const email = resolvePrincipalEmail(this.deps.principalEmail);
      if (email) return email;
    }
    const identity = this.deps.principalIdentities.find(
      (id) => id.channel === channel && id.verified && id.status === 'active',
    );
    return identity?.channelIdentifier ?? null;
  }

  private buildRequest(row: ActionLogRow, channel: ApprovalChannel, recipient: string, lead?: string): OutboundSendRequest {
    const registered = row.shortRef ? this.displays.get(row.shortRef) : undefined;
    if (!registered) {
      // After a restart (or eviction) the raise-time display is gone; the stored payload may
      // show contact references rather than names (#2033). The description still names who.
      this.deps.logger.debug({ rowId: row.id }, 'approval-delivery: no registered display — rendering the stored payload');
    }
    const display = registered ?? {
      // A personal-data ask leads with its question (#2312), rebuilt from what the row stores.
      preamble: row.disclosureAsk ? askPreamble(row.disclosureAsk) : row.description ?? `Curia wants to run ${row.toolName}.`,
      payload: row.payload ?? {},
    };
    // The row's number, never the display's: "approve 3" resolves against the row, so showing
    // any other number could point the principal at a different approval. The two come from
    // the same row and should always agree; a mismatch means a bug upstream.
    const approvalNumber = row.approvalNumber;
    if (display.approvalNumber != null && display.approvalNumber !== approvalNumber) {
      this.deps.logger.error(
        { rowId: row.id, shortRef: row.shortRef, rowNumber: approvalNumber, displayNumber: display.approvalNumber },
        'approval-delivery: registered approval number disagrees with the row — showing the row\'s',
      );
    }
    const reactable = channel === 'signal' || channel === 'slack';
    const conversational = this.isConversational(row);
    // After a restart the registered wording is gone. A card checkout is still said in the
    // first person, from the description the row kept.
    const preamble = conversational && registered?.conversational !== true
      ? cardUseFallbackPreamble(row.description)
      : display.preamble;
    const leads = [lead, row.requesterUnverified === true ? UNVERIFIED_REQUEST_NOTE : undefined].filter((l): l is string => l !== undefined);
    const body = buildApprovalNotificationBody({
      preamble: [...leads, preamble].join('\n\n'),
      shortRef: row.shortRef ?? String(row.id),
      approvalNumber,
      expiresAt: row.expiresAt ?? new Date(),
      toolName: row.toolName,
      payload: display.payload,
      // Every channel here is one of the principal's own verified identities.
      recipientTier: 'principal',
      ...(display.extraLines ? { extraLines: display.extraLines } : {}),
      ...(conversational ? { conversational: true } : {}),
      callToAction: conversational
        ? conversationalClose(channel, row.expiresAt)
        : reactable ? REACT_CTA : approvalNumber != null ? replyByNumberCta(approvalNumber) : REPLY_CTA,
      logger: this.deps.logger,
    });
    if (channel === 'email') {
      return { channel: 'email', to: recipient, subject: `Approval needed — ${row.description ?? row.toolName}`, body };
    }
    return this.plainRequest(channel, recipient, body);
  }

  /** A card checkout, registered as one or recognized by the tool it replays (#2744). */
  private isConversational(row: ActionLogRow): boolean {
    const registered = row.shortRef ? this.displays.get(row.shortRef) : undefined;
    return registered?.conversational === true || row.toolName === CARD_USE_CONFIRM_TOOL;
  }

  /** Options for an approval send. The id lets a queued flush bind the real message. */
  private sendOptions(rowId: number): { isSystemNotification: true; skipNotificationOnBlock: true; approvalActionLogId: number } {
    return { isSystemNotification: true, skipNotificationOnBlock: true, approvalActionLogId: rowId };
  }

  /** A plain message to the principal on an approval channel. */
  private plainRequest(channel: ApprovalChannel, recipient: string, message: string): OutboundSendRequest {
    switch (channel) {
      case 'email':
        return { channel: 'email', to: recipient, subject: 'A note from Curia', body: message };
      case 'slack':
        // chat.postMessage accepts a user id (U…) as the channel and opens a DM.
        return { channel: 'slack', slackChannelId: recipient, slackUserId: recipient, message };
      case 'signal':
        return { channel: 'signal', recipient, message };
      case 'web':
        return { channel: 'web', recipient: 'principal', message };
    }
  }
}
