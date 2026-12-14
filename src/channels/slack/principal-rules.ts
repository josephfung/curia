// Slack channel contribution: principal identity compare, outbound recipient
// projection, and slack-send principal-only send carve-out.

import type {
  PrincipalChannelRules,
  ProjectedRecipient,
} from '../../contacts/principal-channel-rules.js';
import { hasPresentValue, parseOneRecipient } from '../../contacts/principal-carveout-parse.js';
import { isSlackOutboundRequest } from './outbound-request.js';

/**
 * Parse slack-send 1:1 recipient from skill input. Returns null when the input
 * contains recipient-shaped keys this parser does not model (fail closed).
 */
function parseSlackSendRecipients(input: Record<string, unknown>): string[] | null {
  const unparsedRecipientKeys = [
    'to',
    'cc',
    'bcc',
    'recipients',
    'group_id',
    'groupId',
    'slackChannelId',
    'channel_id',
    'recipient_user_id', // retired raw input (#2041): fail closed
  ] as const;
  for (const key of unparsedRecipientKeys) {
    if (hasPresentValue(input[key])) return null;
  }

  // `recipient` holds a contact reference (#2033); the execution layer resolves it before comparing.
  return parseOneRecipient(input);
}

/**
 * Project a Slack outbound request onto its recipient identifier.
 * Trust the peer U… only — never the D…/C… conversation id.
 */
function extractSlackRecipients(request: unknown): ProjectedRecipient[] | null {
  if (!isSlackOutboundRequest(request)) return null;
  // The U… peer counts as the audience only when the message goes to their DM: a D…
  // channel, or the user id itself (Slack opens the IM; slack-send and approval delivery
  // do this). In a shared channel or thread the post reaches everyone in it, so the
  // channel is the never-principal audience.
  const toTheirDm = request.slackChannelId.startsWith('D') || request.slackChannelId === request.slackUserId;
  if (request.slackUserId && request.slackUserId.length > 0 && toTheirDm) {
    return [{ identifier: request.slackUserId, principalEligible: true }];
  }
  if (request.slackChannelId.length > 0) {
    return [{ identifier: request.slackChannelId, principalEligible: false }];
  }
  return [];
}

export const slackPrincipalRules: PrincipalChannelRules = {
  channel: 'slack',
  identifiersEqual(a, b) {
    return a === b;
  },
  extractRecipients: extractSlackRecipients,
  carveoutSkill: {
    skillName: 'slack-send',
    parseRecipients: parseSlackSendRecipients,
  },
};
