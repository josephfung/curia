// Email channel contribution: principal identity compare, outbound recipient
// projection, and email-send / email-reply principal-only send carve-out.

import type {
  PrincipalChannelRules,
  ProjectedRecipient,
  SkillRecipientResolveDeps,
} from '../../contacts/principal-channel-rules.js';
import {
  hasPresentValue,
  splitCommaSeparatedAddresses,
} from '../../contacts/principal-carveout-parse.js';
import { isEmailSendRequest } from './outbound-request.js';
import { emailAccountIdFromInput, replyToMessageIdFromInput } from './account-id.js';
import { deriveEmailReplyRecipientSet } from './reply-recipients.js';
import {
  looksLikeOutboundContextEntryId,
  replyToMessageIdLooksLikeEntryIdError,
} from './nylas-message-id.js';

/** Thrown when reply_to_message_id is an outbound_context entry UUID (#1817). */
export class ReplyToMessageIdShapeError extends Error {
  constructor(message = replyToMessageIdLooksLikeEntryIdError()) {
    super(message);
    this.name = 'ReplyToMessageIdShapeError';
  }
}

const EMAIL_REPLY_UNPARSED_RECIPIENT_KEYS = [
  'to',
  'bcc',
  'recipients',
  'recipient',
  'group_id',
  'groupId',
] as const;

/**
 * Parse email-send recipients from skill input. Returns null when the input contains
 * recipient-shaped keys this parser does not model (fail closed).
 *
 * `to` / `cc` hold contact references (a contact UUID or "principal"); the execution
 * layer resolves them to addresses before comparing. The retired raw-address inputs
 * (#2041) are refused before any gate; one that reaches this parser fails it closed.
 */
function parseEmailSendRecipients(input: Record<string, unknown>): string[] | null {
  const unparsedRecipientKeys = [
    'bcc', 'recipients', 'recipient', 'group_id', 'groupId', 'to_address', 'cc_addresses',
  ] as const;
  for (const key of unparsedRecipientKeys) {
    if (hasPresentValue(input[key])) return null;
  }

  for (const key of ['to', 'cc'] as const) {
    const value = input[key];
    if (value !== undefined && value !== null && typeof value !== 'string') return null;
  }
  const to = input['to'];
  if (!hasPresentValue(to) || typeof to !== 'string') return null;

  const emails = splitCommaSeparatedAddresses(to);
  const cc = input['cc'];
  if (typeof cc === 'string' && cc.trim().length > 0) {
    emails.push(...splitCommaSeparatedAddresses(cc));
  }
  return emails;
}

/**
 * Sync parser for email-reply. Recipients live on the original message, not in
 * the skill input, so this always returns null. Unmodeled recipient-shaped keys
 * also fail closed. The execution layer must call `resolveEmailReplyRecipients`.
 */
function parseEmailReplyRecipients(input: Record<string, unknown>): string[] | null {
  for (const key of EMAIL_REPLY_UNPARSED_RECIPIENT_KEYS) {
    if (hasPresentValue(input[key])) return null;
  }
  return null;
}

/**
 * Fetch the original message and derive To+CC the same way the email-reply
 * handler will send. Returns null on missing id, gateway error, or unmodeled
 * input (fail closed).
 *
 * An explicit cc entry may be a contact reference ("principal", a contact UUID;
 * #2131). It is returned as written: the execution layer swaps in the address it
 * resolved before the gates, as it does for email-send.
 */
export async function resolveEmailReplyRecipients(
  input: Record<string, unknown>,
  deps: SkillRecipientResolveDeps,
): Promise<string[] | null> {
  for (const key of EMAIL_REPLY_UNPARSED_RECIPIENT_KEYS) {
    if (hasPresentValue(input[key])) return null;
  }

  // Same normalizers the email-reply handler uses. Trimming on only one
  // side splits the per-invoke fetch cache (#1832).
  const messageId = replyToMessageIdFromInput(input);
  if (!messageId) return null;
  // Reject before any Nylas fetch (#1817): an outbound_context entry_id UUID is
  // not a message id. Throw so the caller can surface the actionable error instead
  // of a generic escalate-after-404.
  if (looksLikeOutboundContextEntryId(messageId)) {
    throw new ReplyToMessageIdShapeError();
  }
  const ccInput = input['cc'];
  if (ccInput !== undefined && typeof ccInput !== 'string') {
    return null;
  }
  if (!deps.fetchMessage) return null;

  const accountId = emailAccountIdFromInput(input);
  const original = await deps.fetchMessage(messageId, accountId);

  const set = deriveEmailReplyRecipientSet({
    originalFrom: original.from[0]?.email,
    originalTo: original.to,
    originalCc: original.cc,
    ccInput,
    selfEmails: deps.selfEmails,
  });
  if (!set) return null;
  return [set.to, ...set.additionalTo, ...set.cc];
}

const isStringListOrAbsent = (value: unknown): value is string[] | undefined =>
  value === undefined || (Array.isArray(value) && value.every((r) => typeof r === 'string'));

/**
 * Project an email outbound request onto To (primary first) + CC identifiers.
 * Every address is principal-eligible (there is no email group-id analogue).
 */
function extractEmailRecipients(request: unknown): ProjectedRecipient[] | null {
  if (!isEmailSendRequest(request)) return null;
  // `isEmailSendRequest` only guards `to`/`body`; `additionalTo` and `cc` are
  // unchecked. Reject a malformed list (non-array throws at the spread; a string
  // spreads into char-sized "recipients") so projection stays fail-closed (ADR-035).
  const { additionalTo, cc } = request;
  if (!isStringListOrAbsent(additionalTo) || !isStringListOrAbsent(cc)) {
    return null;
  }
  return [request.to, ...(additionalTo ?? []), ...(cc ?? [])]
    .filter((e) => e.length > 0)
    .map((identifier) => ({ identifier, principalEligible: true }));
}

export const emailPrincipalRules: PrincipalChannelRules = {
  channel: 'email',
  identifiersEqual(a, b) {
    return a.toLowerCase() === b.toLowerCase();
  },
  extractRecipients: extractEmailRecipients,
  carveoutSkill: {
    skillName: 'email-send',
    parseRecipients: parseEmailSendRecipients,
  },
  carveoutSkills: [
    {
      skillName: 'email-reply',
      parseRecipients: parseEmailReplyRecipients,
      resolveRecipients: resolveEmailReplyRecipients,
    },
  ],
};
