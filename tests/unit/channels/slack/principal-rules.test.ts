import { describe, it, expect } from 'vitest';
import { slackPrincipalRules } from '../../../../src/channels/slack/principal-rules.js';
import type { SlackOutboundRequest } from '../../../../src/channels/slack/outbound-request.js';

describe('slackPrincipalRules.extractRecipients', () => {
  it('projects slackUserId as principal-eligible', () => {
    const request: SlackOutboundRequest = {
      channel: 'slack',
      slackChannelId: 'D123',
      slackUserId: 'U_CEO',
      message: 'hi',
    };
    expect(slackPrincipalRules.extractRecipients(request)).toEqual([
      { identifier: 'U_CEO', principalEligible: true },
    ]);
  });

  it('projects the user id as eligible when the destination is the user id itself (slack-send, approvals)', () => {
    expect(slackPrincipalRules.extractRecipients({
      channel: 'slack', slackChannelId: 'U_CEO', slackUserId: 'U_CEO', message: 'hi',
    })).toEqual([{ identifier: 'U_CEO', principalEligible: true }]);
  });

  it('marks the channel never-principal for a reply in a shared channel or thread, even with a user id', () => {
    for (const slackChannelId of ['C456', 'G789']) {
      expect(slackPrincipalRules.extractRecipients({
        channel: 'slack', slackChannelId, threadTs: '1.2', slackUserId: 'U_OPERATOR', message: 'hi',
      })).toEqual([{ identifier: slackChannelId, principalEligible: false }]);
    }
  });

  it('marks slackChannelId (D…/C…) as never-principal when no user id', () => {
    const dm: SlackOutboundRequest = {
      channel: 'slack',
      slackChannelId: 'D123',
      message: 'hi',
    };
    expect(slackPrincipalRules.extractRecipients(dm)).toEqual([
      { identifier: 'D123', principalEligible: false },
    ]);

    const channel: SlackOutboundRequest = {
      channel: 'slack',
      slackChannelId: 'C456',
      message: 'hi',
    };
    expect(slackPrincipalRules.extractRecipients(channel)).toEqual([
      { identifier: 'C456', principalEligible: false },
    ]);
  });

  it('never trusts the conversation id when slackUserId is set', () => {
    const request: SlackOutboundRequest = {
      channel: 'slack',
      slackChannelId: 'D123',
      slackUserId: 'U_CEO',
      message: 'hi',
    };
    const projected = slackPrincipalRules.extractRecipients(request)!;
    expect(projected.some((r) => r.identifier === 'D123')).toBe(false);
    expect(projected).toEqual([{ identifier: 'U_CEO', principalEligible: true }]);
  });

  it('returns null for a non-slack request shape (fail closed)', () => {
    expect(slackPrincipalRules.extractRecipients({
      channel: 'email',
      to: 'ceo@example.com',
      body: 'hi',
    })).toBeNull();
  });

  it('principal-only send carve-out parses recipient and fails closed on unmodeled keys', () => {
    const parse = slackPrincipalRules.carveoutSkill!.parseRecipients;
    expect(parse({ recipient: 'U_CEO', message: 'hi' })).toEqual(['U_CEO']);
    expect(parse({ recipient: 'U_CEO', to: 'other@example.com' })).toBeNull();
    expect(parse({ recipient: 'U_CEO', slackChannelId: 'C123' })).toBeNull();
    expect(parse({ message: 'hi' })).toBeNull();
  });
});
