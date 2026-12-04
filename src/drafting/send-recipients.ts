// Who a send or draft call is addressed to, as contact ids.
//
// The recipient block is built from contacts the turn already knows. A message
// written to someone the turn never looked up (a reply in a later turn, a draft
// ceo-inbox writes from a message it read) reached the drafter with no block.
// The runtime asks this resolver for the call's recipients before the call runs,
// and holds the call once when the block did not cover them.
//
// Contact-id fields are read directly. Addresses map through the contact's email
// identity. A reply looks up the message it answers, for the recipients its handler
// will use (reply-all, sender-only or an explicit cc). The sender of the turn's own
// inbound message, or of a message in Curia's inbound log, is enough only for a
// reply that goes to the sender alone. Otherwise Curia's mailbox (or for ceo-inbox
// the principal's) is read once. Any lookup failure returns what was found so far:
// this is a tone aid, and a send is never blocked on it.

import type { Contact } from '../contacts/types.js';
import type { ContactService } from '../contacts/contact-service.js';
import type { Logger } from '../logger.js';
import type { DbPool } from '../db/connection.js';
import type { SkillPrincipalMailboxes } from '../principal-mailboxes/service.js';
import { grantSafeErrorFields } from '../principal-mailboxes/error-fields.js';
import { recipientIdsInToolInput } from './recipient-ids.js';
import { isUuid } from '../util/uuid.js';
import { RECIPIENT_REFERENCE_SKILLS, findRetiredRecipientField } from '../skills/_shared/recipient-reference.js';
import { MAX_RECIPIENTS } from './recipient-context.js';
import { looksLikeOutboundContextEntryId, validateNylasMessageId } from '../channels/email/nylas-message-id.js';
import { deriveEmailReplyRecipientSet } from '../channels/email/reply-recipients.js';

/** Send and draft tools whose message text a recipient's block should shape. */
export const SEND_TOOL_NAMES: ReadonlySet<string> = new Set([
  'email-send',
  'email-reply',
  'email-draft-save',
  'signal-send',
  'sms-send',
  'slack-send',
  'ceo-inbox-draft-compose',
  'ceo-inbox-draft-reply',
  'ceo-inbox-draft-edit',
]);

const ADDRESS_FIELDS = ['to_addresses', 'cc_addresses', 'add_to_addresses', 'add_cc_addresses'] as const;

/** At most this many recipients are resolved per call, matching the block's own cap. */
const MAX_SEND_RECIPIENTS = MAX_RECIPIENTS;

/**
 * At most this many distinct addresses are looked up per call. A long thread or a pasted
 * list must not turn one send into hundreds of contact queries; many addresses resolve to
 * no contact, so the id cap alone does not bound the work.
 */
const MAX_ADDRESS_LOOKUPS = MAX_SEND_RECIPIENTS * 2;

/** One deadline for the whole recipient lookup (log query, mailbox read, contact lookups). */
export const SEND_LOOKUP_TIMEOUT_MS = 4_000;

interface Participant { email: string }
interface MessageParticipants {
  from: readonly Participant[];
  to: readonly Participant[];
  cc: readonly Participant[];
}

export interface SendRecipientDeps {
  contactService: Pick<ContactService, 'getContact' | 'resolveByChannelIdentity' | 'getIdentitiesForContact'>;
  principalContactId: string | null;
  logger: Logger;
  /** Who sent a message the primary account received, from Curia's own inbound log. Checked before any mailbox fetch. */
  inboundSender?: (messageId: string) => Promise<string | null>;
  /** The account a reply uses when it names none. The turn's message and the log count only for this account. */
  primaryAccountId?: string;
  /** Curia's own mailbox addresses, dropped from a reply's recipients as the reply handler drops them. */
  selfEmails?: readonly string[];
  /** A message in Curia's own mailbox. Absent when no Curia mailbox is configured. */
  curiaMessage?: (messageId: string, account?: string) => Promise<MessageParticipants>;
  /** The principal's mailboxes, for a ceo-inbox reply. */
  mailboxes?: Pick<SkillPrincipalMailboxes, 'list' | 'gatewayClient'>;
  lookupTimeoutMs?: number;
}

export interface SendTurn {
  /** The Nylas id of this turn's inbound email, when the turn is one. */
  inboundMessageId?: string;
  /** The account that received this turn's inbound email. */
  inboundAccountId?: string;
  /** This turn's inbound sender, when not the principal. */
  senderContactId?: string;
  /** The turn's requester is unverified: the reply handler answers the original sender alone. */
  senderOnly?: boolean;
}

export interface SendRecipientSource {
  recipientsFor(toolName: string, input: Record<string, unknown>, turn: SendTurn): Promise<string[]>;
}

function stringField(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function addressList(input: Record<string, unknown>, field: string): string[] {
  const value = input[field];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.includes('@'));
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`send recipient lookup timed out after ${ms}ms`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export class SendRecipientResolver implements SendRecipientSource {
  constructor(private readonly deps: SendRecipientDeps) {}

  async recipientsFor(toolName: string, input: Record<string, unknown>, turn: SendTurn): Promise<string[]> {
    if (!SEND_TOOL_NAMES.has(toolName)) return [];
    const ids: string[] = [];
    // One deadline for the whole preflight: a stalled query or mailbox returns what was found so far.
    const deadline = Date.now() + (this.deps.lookupTimeoutMs ?? SEND_LOOKUP_TIMEOUT_MS);
    try {
      await withTimeout(this.collect(toolName, input, turn, ids, deadline), Math.max(1, deadline - Date.now()));
    } catch (err) {
      this.deps.logger.warn({ err, tool: toolName }, 'recipient context: lookup did not finish — checking only the recipients found so far');
    }
    return ids.slice(0, MAX_SEND_RECIPIENTS);
  }

  private async collect(toolName: string, input: Record<string, unknown>, turn: SendTurn, ids: string[], deadline: number): Promise<void> {
    const seen = new Set<string>();
    const add = (id: string | null | undefined): void => {
      if (!id || !isUuid(id)) return;
      const key = id.toLowerCase();
      if (key === this.deps.principalContactId?.toLowerCase() || seen.has(key)) return;
      seen.add(key);
      ids.push(key);
    };

    // A call carrying a retired raw-address input is refused whole by the handler: it names no one.
    const referenceSkill = RECIPIENT_REFERENCE_SKILLS[toolName];
    if (referenceSkill && findRetiredRecipientField(referenceSkill, input) !== null) return;

    // The handler refuses a non-blank cc in sender-only mode before resolving anything: it names no one.
    if (toolName === 'email-reply' && (turn.senderOnly === true || input['sender_only'] === true)
      && typeof input['cc'] === 'string' && input['cc'].trim() !== '') return;

    for (const id of recipientIdsInToolInput(input)) add(id);

    const addresses: string[] = [];
    // The send skills take references, not these raw-address fields; only the ceo-inbox drafts read them.
    if (!referenceSkill) for (const field of ADDRESS_FIELDS) addresses.push(...addressList(input, field));
    if (toolName === 'email-reply') {
      // `cc` is a comma-separated string whose entries may be literal addresses.
      const cc = input['cc'];
      if (typeof cc === 'string') addresses.push(...cc.split(',').map((entry) => entry.trim()).filter((entry) => entry.includes('@')));
    }
    if (toolName === 'email-reply' || toolName === 'ceo-inbox-draft-reply') {
      const replyTo = stringField(input, 'reply_to_message_id');
      if (replyTo && this.replyInputIsValid(toolName, replyTo, input)) {
        // A message id does not say which account holds it. The turn's message and the inbound
        // log answer only for the primary account, which a reply without `account` uses.
        const primaryOnly = toolName === 'email-reply' && stringField(input, 'account') === undefined
          && this.deps.primaryAccountId !== undefined;
        // Reply-all also reaches the thread's other people; only a reply to the sender alone can stop at the sender.
        // The handler also answers the sender alone for an unverified requester or `sender_only`.
        const forcedSenderOnly = toolName === 'email-reply' && (turn.senderOnly === true || input['sender_only'] === true);
        const senderOnly = forcedSenderOnly || (toolName === 'email-reply' && typeof input['cc'] === 'string');
        const turnMessage = primaryOnly && replyTo === turn.inboundMessageId && turn.senderContactId !== undefined
          && turn.inboundAccountId === this.deps.primaryAccountId;
        if (turnMessage) {
          // The message this turn received: its sender is already resolved.
          add(turn.senderContactId);
        }
        if (!(turnMessage && senderOnly)) {
          addresses.unshift(...await this.replyAddresses(toolName, replyTo, input, primaryOnly && senderOnly, forcedSenderOnly, deadline));
        }
      }
    }

    const distinct = [...new Set(addresses.map((address) => address.trim().toLowerCase()))].slice(0, MAX_ADDRESS_LOOKUPS);
    for (const address of distinct) {
      if (ids.length >= MAX_SEND_RECIPIENTS || Date.now() >= deadline) break;
      add(await this.contactForAddress(address));
    }
  }

  /** False for input the reply handler rejects before it reads anything: no mailbox is read for it. */
  private replyInputIsValid(toolName: string, messageId: string, input: Record<string, unknown>): boolean {
    if (validateNylasMessageId(messageId, 'reply_to_message_id') !== null) return false;
    // The handler refuses a blank body before it reads anything.
    const body = input['body'];
    if (typeof body !== 'string' || body.trim() === '') return false;
    if (toolName === 'email-reply') return !looksLikeOutboundContextEntryId(messageId);
    // A named mailbox must be a non-blank string, or the handler refuses it rather than searching every mailbox.
    const mailbox = input['mailbox'];
    return mailbox === undefined || mailbox === null || (typeof mailbox === 'string' && mailbox.trim() !== '');
  }

  /** The people the reply goes to, as its handler derives them. Self addresses resolve to the principal or Curia and drop out later. */
  private async replyAddresses(toolName: string, messageId: string, input: Record<string, unknown>, logCounts: boolean, forcedSenderOnly: boolean, deadline: number): Promise<string[]> {
    const timeoutMs = Math.max(1, deadline - Date.now());
    if (logCounts && this.deps.inboundSender) {
      // Its own try: a failed log query still leaves the mailbox read to answer.
      try {
        const sender = await withTimeout(this.deps.inboundSender(messageId), timeoutMs);
        if (sender) return [sender];
      } catch (err) {
        this.deps.logger.warn({ err, tool: toolName }, 'recipient context: inbound-log lookup failed — trying the mailbox');
      }
    }
    // The log lookup can spend the whole budget: no new request after that.
    if (Date.now() >= deadline) return [];
    try {
      const message = toolName === 'email-reply'
        ? await this.fromCuriaMailbox(messageId, stringField(input, 'account'), Math.max(1, deadline - Date.now()))
        : await this.fromPrincipalMailbox(messageId, typeof input['mailbox'] === 'string' ? input['mailbox'] : undefined, Math.max(1, deadline - Date.now()), deadline);
      if (!message) return [];
      if (toolName === 'email-reply') {
        // The handler's own derivation (reply-all, sender-only, explicit cc); a message
        // Curia sent goes to the people it wrote to.
        const cc = input['cc'];
        const set = deriveEmailReplyRecipientSet({
          originalFrom: message.from[0]?.email,
          originalTo: message.to,
          originalCc: message.cc,
          ccInput: typeof cc === 'string' ? cc : undefined,
          selfEmails: this.deps.selfEmails ?? [],
        });
        // The handler drops the rest of the thread for a sender-only reply, and refuses one to a message Curia sent.
        if (forcedSenderOnly) return set && set.toIsOriginalSender ? [set.to] : [];
        // A cc entry may be a contact reference rather than an address; those are resolved as ids.
        return set ? [set.to, ...set.additionalTo, ...set.cc].filter((entry) => entry.includes('@')) : [];
      }
      return [...message.from, ...message.to, ...message.cc].map((p) => p.email);
    } catch (err) {
      this.deps.logger.warn(
        { ...grantSafeErrorFields(err), tool: toolName },
        'recipient context: could not read the message being replied to — the reply is not checked for recipient context',
      );
      return [];
    }
  }

  private async fromCuriaMailbox(messageId: string, account: string | undefined, timeoutMs: number): Promise<MessageParticipants | null> {
    if (!this.deps.curiaMessage) return null;
    return withTimeout(this.deps.curiaMessage(messageId, account), timeoutMs);
  }

  private async fromPrincipalMailbox(messageId: string, mailboxId: string | undefined, timeoutMs: number, deadline: number): Promise<MessageParticipants | null> {
    const mailboxes = this.deps.mailboxes;
    if (!mailboxes) return null;
    return withTimeout((async () => {
      const live = await mailboxes.list();
      const candidates = mailboxId ? live.filter((m) => m.id === mailboxId) : live;
      for (const mailbox of candidates) {
        if (Date.now() >= deadline) break;
        try {
          const client = await mailboxes.gatewayClient(mailbox.id);
          return await client.getMessage(messageId);
        } catch (err) {
          // Usually "not in this mailbox"; the next one may hold it.
          this.deps.logger.debug({ mailboxId: mailbox.id, ...grantSafeErrorFields(err) }, 'recipient context: reply message not read from this mailbox');
        }
      }
      // None answered: a revoked grant or a down gateway looks the same as a miss, so say so once.
      if (candidates.length > 0) {
        this.deps.logger.warn({ mailboxes: candidates.length }, 'recipient context: no principal mailbox returned the message being replied to — the reply is not checked');
      }
      return null;
    })(), timeoutMs);
  }

  /** A person or organisation contact that owns this email address; never Curia, an automated sender or the principal. */
  private async contactForAddress(address: string): Promise<string | null> {
    try {
      const resolved = await this.deps.contactService.resolveByChannelIdentity('email', address.trim().toLowerCase());
      if (!resolved) return null;
      // A defunct or bounced identity still resolves: its former owner is not who the address reaches now.
      const identities = await this.deps.contactService.getIdentitiesForContact(resolved.contactId);
      const active = identities.some((identity) => identity.channel === 'email'
        && identity.channelIdentifier.toLowerCase() === address.trim().toLowerCase() && identity.status === 'active');
      if (!active) return null;
      const contact: Contact | undefined = await this.deps.contactService.getContact(resolved.contactId);
      if (!contact || contact.kind === 'agent' || contact.kind === 'automated' || contact.kind === 'principal') return null;
      return contact.id;
    } catch (err) {
      this.deps.logger.warn({ err }, 'recipient context: address lookup failed — that recipient is not checked');
      return null;
    }
  }
}

/** How far back the inbound log is searched for the message a reply answers. */
const INBOUND_LOOKBACK_DAYS = 90;

/**
 * The sender address of an email Curia received, from its `inbound.message` audit rows.
 * Only messages the primary account received count (an older row with no account is the
 * primary's): another inbox can reuse a provider message id. Bounded by time so the scan
 * stays on the timestamp index.
 */
export function createInboundSenderLookup(pool: DbPool, primaryAccountId: string): (messageId: string) => Promise<string | null> {
  return async (messageId: string) => {
    const result = await pool.query<{ sender: string | null }>(
      `SELECT payload->>'senderId' AS sender
       FROM audit_log
       WHERE event_type = 'inbound.message'
         AND timestamp > now() - ($2::int * interval '1 day')
         AND payload->'metadata'->>'nylasMessageId' = $1
         AND COALESCE(payload->>'accountId', $3) = $3
       ORDER BY timestamp DESC
       LIMIT 1`,
      [messageId, INBOUND_LOOKBACK_DAYS, primaryAccountId],
    );
    const sender = result.rows[0]?.sender;
    return typeof sender === 'string' && sender.includes('@') ? sender : null;
  };
}
