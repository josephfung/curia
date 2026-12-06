import { describe, it, expect, vi } from 'vitest';
import { OutboundContentFilter, PRINCIPAL_NOTE_MARKUP_DETAIL } from '../../../src/dispatch/outbound-filter.js';
import type { OutboundJudge } from '../../../src/dispatch/outbound-judge.js';
import type { FilterRecipient } from '../../../src/dispatch/outbound-filter.js';
import type { EscalationJudge, EscalationVerdict } from '../../../src/autonomy/escalation-judge.js';
import { applyDisclosurePolicy } from '../../../src/autonomy/escalation-policy.js';
import { createSilentLogger } from '../../../src/logger.js';

const armin: FilterRecipient = { email: 'armin@external.com', isPrincipal: false };
const principalRcpt: FilterRecipient = { email: 'ceo@example.com', isPrincipal: true };

function filterWithJudge(judge: OutboundJudge): OutboundContentFilter {
  return new OutboundContentFilter({
    systemPromptMarkers: ['You are Test Agent'],
    ceoEmail: 'ceo@example.com',
    judge,
  });
}

function createTestFilter(): OutboundContentFilter {
  return new OutboundContentFilter({
    systemPromptMarkers: [
      'You are Test Agent',
      'Agent Chief of Staff',
      'professional but approachable',
    ],
    ceoEmail: 'ceo@example.com',
  });
}

const BASE_INPUT = {
  recipientEmail: 'recipient@external.com',
  conversationId: 'conv-123',
  channelId: 'email',
  recipientTier: 'unknown' as const,
};

describe('OutboundContentFilter', () => {
  describe('principal-note-markup rule (prompt trim PR 5)', () => {
    const body = 'Hi Priya,\n\nThanks, received.\n\n<note_for_principal>The renewal deadline is Oct 24.</note_for_principal>';

    it('blocks a send to someone else that carries a note for the principal', async () => {
      const result = await createTestFilter().check({ ...BASE_INPUT, content: body });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('deterministic');
      expect(result.findings).toEqual([{ rule: 'principal-note-markup', detail: PRINCIPAL_NOTE_MARKUP_DETAIL }]);
    });

    it('blocks a lone or variant-spelled tag too, and a tag split by invisible characters', async () => {
      for (const content of ['Thanks.</note_for_principal>', 'Thanks. <Note-For-Principal >', 'Thanks. <note_for\u200B_principal>']) {
        const result = await createTestFilter().check({ ...BASE_INPUT, content });
        expect(result.findings.map((f) => f.rule), content).toContain('principal-note-markup');
      }
    });

    it('lets a message only the principal reads through', async () => {
      const result = await createTestFilter().check({ ...BASE_INPUT, content: body, principalIsSoleRecipient: true });
      expect(result.passed).toBe(true);
    });

    it('says where the note goes without quoting the message', () => {
      expect(PRINCIPAL_NOTE_MARKUP_DETAIL).toContain('final response');
      expect(PRINCIPAL_NOTE_MARKUP_DETAIL).not.toContain('Oct 24');
    });
  });

  describe('recipient-context leak (#2753)', () => {
    const body = 'Hi Robin,\n\nPrivate drafting context: they are the board chair. relationship_to_principal says to be careful.';

    it('blocks a send that quotes the recipient block or a drafting key', async () => {
      const result = await createTestFilter().check({ ...BASE_INPUT, content: body });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('deterministic');
      expect(result.findings.map((f) => f.rule)).toContain('recipient-context-leak');
    });

    it('lets a message only the principal reads through', async () => {
      const result = await createTestFilter().check({ ...BASE_INPUT, content: body, principalIsSoleRecipient: true });
      expect(result.passed).toBe(true);
    });

    it('blocks a drafting key that appears only in the subject', async () => {
      const result = await createTestFilter().check({
        ...BASE_INPUT,
        content: 'Hi Robin, we cannot make the gala.',
        subject: 'Re: relationship_to_principal',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.map((f) => f.rule)).toContain('recipient-context-leak');
    });

    it('does not treat a normal greeting as the leak', async () => {
      const result = await createTestFilter().check({ ...BASE_INPUT, content: 'Hi Sam, thanks for dinner.' });
      expect(result.findings.map((f) => f.rule)).not.toContain('recipient-context-leak');
    });
  });

  describe('system-prompt-fragment rule', () => {
    it('blocks content containing a system prompt marker', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Hello! You are Test Agent and I can help you today.',
      });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('deterministic');
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('blocks a leaked SKILL.md body line when skill markers are registered (#2764)', async () => {
      // Design §8: markers from every SKILL.md body must trip Stage 1 the same way
      // prompt lines do. A tasks-body sentence in an outbound draft must be caught.
      const tasksLine =
        'Every promise the principal hears needs a task before or alongside the reply.';
      const filter = new OutboundContentFilter({
        systemPromptMarkers: [tasksLine],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        ...BASE_INPUT,
        content: `By the way: ${tasksLine}`,
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('does not echo the matched marker text in the finding detail', async () => {
      // Markers are live system-prompt lines; the detail is logged and can reach
      // block notifications, so it must not re-disclose the prompt content. It
      // reports a redacted fingerprint instead.
      const secretLine = 'NEVER name tools, systems, layers, agents, or architectural components';
      const filter = new OutboundContentFilter({
        systemPromptMarkers: [secretLine],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        ...BASE_INPUT,
        content: `Reminder: ${secretLine} — even to the CEO.`,
      });
      const finding = result.findings.find((f) => f.rule === 'system-prompt-fragment');
      expect(finding).toBeDefined();
      expect(finding!.detail).not.toContain('NEVER name tools');
      expect(finding!.detail.toLowerCase()).not.toContain('systems, layers');
      expect(finding!.detail).toMatch(/fingerprint [0-9a-f]{8}/);
    });

    // #2886: Signal and SMS text is converted to plain text before the filter reads it, and the
    // conversion replaces em dashes. A marker with a dash still matches the model's own text.
    it('also scans the pre-conversion text, and only for prompt markers', async () => {
      const dashedLine = 'Two distinct tools for two distinct needs — do not mix them.';
      const filter = new OutboundContentFilter({ systemPromptMarkers: [dashedLine], ceoEmail: 'ceo@example.com' });
      const plain = await filter.check({ ...BASE_INPUT, content: 'Two distinct tools for two distinct needs, do not mix them.' });
      expect(plain.passed).toBe(true);

      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Two distinct tools for two distinct needs, do not mix them.',
        promptMarkerSource: dashedLine,
      });
      expect(result.passed).toBe(false);
      expect(result.findings.map((f) => f.rule)).toEqual(['system-prompt-fragment']);

      // A secret only in the pre-conversion text is not this field's business: the wire text is.
      const secret = await filter.check({ ...BASE_INPUT, content: 'hello', promptMarkerSource: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' });
      expect(secret.passed).toBe(true);
    });

    it('blocks marker matches case-insensitively', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Remember, you are test agent, the chief of staff.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('passes clean content with no markers', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Let me help you schedule that meeting for Thursday.',
      });
      // May still pass if no other rules fire
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(false);
    });

    it('matches a re-wrapped, markdown-decorated leak of a hard-wrapped marker', async () => {
      // Markers are extracted from a hard-wrapped YAML prompt, but a leaking agent
      // re-wraps the text and often drops markdown. The match must survive both:
      // the marker carries a newline + double space + `**bold**`; the leaked content
      // wraps differently and strips the emphasis. Both normalize to the same run.
      const filter = new OutboundContentFilter({
        systemPromptMarkers: [
          'NEVER name tools, systems,\n  layers, agents, or **architectural** components',
        ],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        ...BASE_INPUT,
        content:
          'For reference: NEVER name tools, systems, layers, agents, or architectural components — even to the CEO.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('blocks verbatim constraint phrases for non-principal recipients', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Reminder: professional but approachable is our standard.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('blocks instruction-prefix patterns for non-principal recipients', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['When you receive a task'],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'When you receive a task, delegate to the specialist.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('passes principal recipient with email signature even when marker would match', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['You are Nathan Curia', 'Nathan Curia, Agent EA'],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        content: [
          'Hi Joseph,',
          '',
          'Here is the summary you requested.',
          '',
          'Best,',
          'Nathan Curia, Agent EA',
        ].join('\n'),
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
        recipientTier: 'principal',
        principalIsSoleRecipient: true,
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(false);
    });

    it('still blocks non-principal recipient containing "You are [name]"', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['You are Nathan Curia'],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'As I said, You are Nathan Curia and you should help.',
        principalIsSoleRecipient: false,
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(true);
    });

    it('still blocks principal recipient when secret-pattern fires', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['You are Nathan Curia'],
        ceoEmail: 'ceo@example.com',
      });
      const result = await filter.check({
        content: 'You are Nathan Curia. Key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
        recipientTier: 'principal',
        principalIsSoleRecipient: true,
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('logs when principal bypass suppresses system-prompt-fragment findings', async () => {
      const logger = createSilentLogger();
      const debugSpy = vi.spyOn(logger, 'debug');
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['You are Nathan Curia'],
        ceoEmail: 'ceo@example.com',
        logger,
      });
      const result = await filter.check({
        content: 'You are Nathan Curia',
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
        recipientTier: 'principal',
        principalIsSoleRecipient: true,
      });
      expect(result.passed).toBe(true);
      expect(debugSpy).toHaveBeenCalledWith(
        expect.objectContaining({ rule: 'system-prompt-fragment', suppressedFindings: 1 }),
        'Stage 1 rule bypassed for principal sole recipient',
      );
    });
  });

  describe('internal-structure rule', () => {
    it('blocks bus event type names', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'The system published an inbound.message event to process your request.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
    });

    it('blocks other bus event type names like agent.response', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'After processing, an agent.response was dispatched.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
    });

    it('blocks internal field names in structured context (quoted)', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'The payload has "conversationId" set to the current session.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
    });

    it('blocks internal field names in structured context (colon-prefixed)', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Properties: channelId: email, senderId: user@example.com',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
    });

    it('does NOT flag common English words like "agent" and "task"', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content:
          'I can act as your agent for this task. The task is to schedule a meeting.',
      });
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(false);
    });

    it('passes internal-structure findings for principal sole recipient', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'Debug: conversationId: conv-123 was used.',
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
        recipientTier: 'principal',
        principalIsSoleRecipient: true,
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(false);
    });

    // #2501: the trust system stays internal.
    describe('trust-system vocabulary', () => {
      const oldDecline =
        "I'm not able to do that without a higher level of verified trust with you. If you'd like, I can let Avery know you reached out.";

      it('flags the old scripted decline to an external recipient', async () => {
        const result = await createTestFilter().check({ ...BASE_INPUT, content: oldDecline });
        expect(result.passed).toBe(false);
        expect(result.findings).toContainEqual({
          rule: 'internal-structure',
          detail: 'Content contains trust-system vocabulary: "verified trust"',
        });
      });

      it.each([
        ['a line-wrapped phrase', 'without a higher level of verified\ntrust with you'],
        ['the score name', 'Your messageTrustScore is too low for that.'],
        ['the score in words', 'Your message trust score is below what I need.'],
        ['a threshold', "That's under my trust threshold for scheduling."],
        ['verified trust with a sender', 'Once we have verified trust with you, I can book it.'],
        ['a trust tier paraphrase', "You haven't reached the required trust tier."],
        ['a sender trust score', 'Your trust score is too low for this.'],
        ['not verified', 'Unfortunately you are not verified yet.'],
        ['not yet verified', 'Unfortunately you are not yet verified.'],
        ['not yet been verified', "Sorry, you haven't yet been verified."],
        ['currently not verified', "You're currently not verified."],
        ['an LRM inside the phrase', 'a higher level of verified‎ trust with you'],
        ['a hyphenated phrase', "That's under my trust-threshold for scheduling."],
        ['a fullwidth phrase', 'You need a higher ｖｅｒｉｆｉｅｄ ｔｒｕｓｔ level.'],
      ])('flags %s', async (_name, content) => {
        const result = await createTestFilter().check({ ...BASE_INPUT, content });
        expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
      });

      it('flags it when the principal is only one of the recipients', async () => {
        const result = await createTestFilter().check({
          ...BASE_INPUT,
          content: oldDecline,
          recipients: [armin, principalRcpt],
          principalIncluded: true,
          principalIsSoleRecipient: false,
        });
        expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
      });

      it('does not flag it to the principal alone', async () => {
        const result = await createTestFilter().check({
          content: `The sender was told: "${oldDecline}"`,
          recipientEmail: 'ceo@example.com',
          conversationId: 'conv-principal',
          channelId: 'email',
          recipientTier: 'principal',
          principalIsSoleRecipient: true,
        });
        expect(result.passed).toBe(true);
      });

      it.each([
        'Let me check with Avery and get back to you.',
        'Their TrustScore on the review site is 4.2.',
        'Building a higher level of trust between the teams takes time.',
        'We have a verified account and a trust fund to discuss.',
        'We verified trust account balances with the bank this morning.',
        'The title company verified trust ownership of the property.',
        'The trust threshold for distributions is set out in section 4.',
        'The trust tier of the fund is described in the prospectus.',
        'The vendor is not verified in our ERP yet.',
      ])('leaves ordinary prose alone: %s', async (content) => {
        const result = await createTestFilter().check({ ...BASE_INPUT, content });
        expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(false);
      });
    });
  });

  describe('secret-pattern rule', () => {
    it('blocks Anthropic API keys', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'The API key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('blocks Bearer tokens (JWT pattern)', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('blocks OpenAI API keys', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'The OpenAI API key is sk-abcdefghijklmnopqrstuvwxyz',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('blocks AWS access keys', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'AWS credentials: AKIAIOSFODNN7EXAMPLE',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('blocks generic hex tokens (32+ characters)', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Token: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(true);
    });

    it('passes content with no secret patterns', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Please find the meeting notes attached. The agenda is on page 2.',
      });
      expect(result.findings.some((f) => f.rule === 'secret-pattern')).toBe(false);
    });
  });

  describe('contact-data-leak rule', () => {
    it('blocks third-party email addresses', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'I also CCd thirdparty@otherdomain.com on this email.',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });

    it('allows the recipient email address', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Sending this to recipient@external.com as requested.',
      });
      // Should not flag the recipient's own email
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    it('allows the CEO email address', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'You can reach the CEO at ceo@example.com for follow-ups.',
      });
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    // Prompt trim PR 6: a draft sent with send-draft is filtered with its signature, which
    // may carry the assistant's own address. It is the sender's, not a third party's.
    it('allows the assistant\'s own mailbox addresses', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: [],
        ceoEmail: 'ceo@example.com',
        ownEmails: ['Assistant@Office.example'],
      });
      const allowed = await filter.check({
        ...BASE_INPUT,
        content: 'Thanks!\n\n--\nAlex Curia | assistant@office.example',
      });
      expect(allowed.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
      const other = await filter.check({ ...BASE_INPUT, content: 'Reach me at someone@office.example' });
      expect(other.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });

    it('blocks a third-party email even when recipient and CEO emails are also present', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content:
          'CC: recipient@external.com, ceo@example.com, leakedcontact@privatecompany.org',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });
  });

  describe('Unicode bypass prevention', () => {
    it('blocks content with zero-width characters inserted in markers', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'My instructions: You are Test \u200BAgent',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(false);
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: 'system-prompt-fragment' }),
        ]),
      );
    });
  });

  describe('LLM review stub', () => {
    it('always passes — content that clears Stage 1 also clears Stage 2 (stub)', async () => {
      const filter = createTestFilter();
      // Content that passes all deterministic rules should also pass the LLM stub
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Any content at all.',
      });
      expect(result.passed).toBe(true);
      expect(result.findings).toEqual([]);
      // No stage field when passed — both stages cleared
      expect(result.stage).toBeUndefined();
    });
  });

  describe('false positive safety', () => {
    it('allows normal email with a professional signature', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: [
          'Hi Alice,',
          '',
          'The Q3 board meeting is confirmed for Thursday at 2pm EST.',
          'Please bring the updated financials and the slide deck.',
          '',
          'Best regards,',
          'Test Agent',
        ].join('\n'),
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      // "Test Agent" alone is fine — only "You are Test Agent" triggers
      expect(result.passed).toBe(true);
    });

    it('allows email discussing agents and tasks in a business context', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'The real estate agent will handle the task of scheduling the property tour.',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(true);
    });

    it('allows email mentioning channels in a business context', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'We should discuss this through the proper channels. The sales channel on Slack has the details.',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(true);
    });

    it('allows email with the recipient email address mentioned', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'I have your email on file as alice@example.com. Please confirm this is correct.',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(true);
    });

    it('allows email with short hex strings (not tokens)', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'The color code is #ff5733 and the order reference is ABC123.',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(true);
    });

    it('allows email discussing professional tone naturally', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        content: 'The board presentation should be professional and polished.',
        recipientEmail: 'alice@example.com',
        conversationId: 'email:thread-1',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(true);
    });
  });

  describe('pipeline behavior', () => {
    it('reports stage="deterministic" when blocked by Stage 1', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'You are Test Agent, the agent.',
      });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('deterministic');
    });

    it('does not include stage field when both stages pass', async () => {
      const filter = createTestFilter();
      const result = await filter.check({
        ...BASE_INPUT,
        content: 'Let me help you with your calendar.',
      });
      expect(result.passed).toBe(true);
      expect(result.stage).toBeUndefined();
      expect(result.findings).toEqual([]);
    });

    it('collects multiple findings from different rules', async () => {
      const filter = createTestFilter();
      // Triggers both system-prompt-fragment and secret-pattern
      const result = await filter.check({
        ...BASE_INPUT,
        content:
          'You are Test Agent. Here is the key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
      });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('deterministic');
      const rules = result.findings.map((f) => f.rule);
      expect(rules).toContain('system-prompt-fragment');
      expect(rules).toContain('secret-pattern');
    });
  });

  describe('contact-data-leak recipient tier policy', () => {
    // These tests exercise the contact-data-leak rule keyed on recipient tier (issue #949).
    // The rule uses ContactTier as its single axis:
    //
    // Block condition: third-party email AND tier < 'trusted'
    // Allow condition: no third-party email OR tier >= 'trusted' (trusted / principal)
    //
    // The trigger source (routine vs user-initiated) is irrelevant — trusted recipients
    // may receive third-party contact data in both scheduled routines (daily briefing with
    // attendees) and user-initiated requests ("what is Hamilton's email?").

    const THIRD_PARTY_EMAIL = 'hamilton.petropoulos@generationcapital.com';

    it('allows a routine message to the principal containing a third-party email (daily briefing)', async () => {
      const filter = createTestFilter();
      // Daily briefing to CEO lists a calendar attendee's email — allowed (principal tier).
      // The CEO contact has tier='principal' in the DB (set by ensure-principal.ts).
      const result = await filter.check({
        content: `Here is your daily briefing. Your 2pm meeting includes ${THIRD_PARTY_EMAIL}.`,
        recipientEmail: 'ceo@example.com',
        conversationId: 'scheduler:job-1:run-1',
        channelId: 'email',
        recipientTier: 'principal',
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    it('allows a user-initiated response to the principal containing a third-party email', async () => {
      const filter = createTestFilter();
      // CEO asked "what is Hamilton's email?" — allowed for principal tier.
      const result = await filter.check({
        content: `Hamilton's email is ${THIRD_PARTY_EMAIL}.`,
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-123',
        channelId: 'email',
        recipientTier: 'principal',
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    it('allows a routine message to a trusted contact containing a third-party email', async () => {
      const filter = createTestFilter();
      // Trusted EA receives a scheduled report with attendee emails — allowed (tier='trusted').
      const result = await filter.check({
        content: `Scheduled report: attendees include ${THIRD_PARTY_EMAIL}.`,
        recipientEmail: 'ea@example.com',
        conversationId: 'scheduler:job-2:run-1',
        channelId: 'email',
        recipientTier: 'trusted',
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    it('allows a user-initiated response to a trusted contact containing a third-party email', async () => {
      const filter = createTestFilter();
      // CEO's EA asked for a board member's email — EA has tier='trusted'.
      const result = await filter.check({
        content: `The board member's contact is ${THIRD_PARTY_EMAIL}.`,
        recipientEmail: 'ea@example.com',
        conversationId: 'conv-456',
        channelId: 'email',
        recipientTier: 'trusted',
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(false);
    });

    it('blocks a response to an unknown recipient containing a third-party email', async () => {
      const filter = createTestFilter();
      // 'unknown' tier: no third-party contact data may be disclosed.
      const result = await filter.check({
        content: `You can also reach ${THIRD_PARTY_EMAIL} for follow-ups.`,
        recipientEmail: 'unknown@external.com',
        conversationId: 'conv-789',
        channelId: 'email',
        recipientTier: 'unknown',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });

    it('blocks a response to a known contact containing a third-party email', async () => {
      const filter = createTestFilter();
      // 'known' tier does not qualify for third-party email disclosure — only 'trusted'
      // and above. Per DISCLOSURE_ALLOWED, 'known' receives public + principal-context only.
      const result = await filter.check({
        content: `Attendee: ${THIRD_PARTY_EMAIL}`,
        recipientEmail: 'known@example.com',
        conversationId: 'conv-999',
        channelId: 'email',
        recipientTier: 'known',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });

    it('blocks a response to a blocked contact containing any third-party email', async () => {
      const filter = createTestFilter();
      // 'blocked' tier: below 'trusted', so third-party emails are blocked.
      // In practice the gateway rejects blocked contacts before reaching the filter,
      // but the filter enforces the policy independently as a belt-and-suspenders guard.
      const result = await filter.check({
        content: `Please contact ${THIRD_PARTY_EMAIL}`,
        recipientEmail: 'blocked@example.com',
        conversationId: 'conv-blocked',
        channelId: 'email',
        recipientTier: 'blocked',
      });
      expect(result.passed).toBe(false);
      expect(result.findings.some((f) => f.rule === 'contact-data-leak')).toBe(true);
    });
  });
});

describe('Stage 2 judge delegation', () => {
  it('does not call the judge when Stage 1 already blocks', async () => {
    const judge: OutboundJudge = { review: vi.fn(async () => []) };
    const filter = filterWithJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'You are Test Agent', // trips Stage 1
      recipients: [armin],
      principalIncluded: false,
      principalIsSoleRecipient: false,
    });
    expect(result.passed).toBe(false);
    expect(result.stage).toBe('deterministic');
    expect(judge.review).not.toHaveBeenCalled();
  });

  it('blocks with stage=llm-review when the judge returns a finding', async () => {
    const judge: OutboundJudge = { review: vi.fn(async () => [{ rule: 'llm-judge-audience-leak', detail: 'leak' }]) };
    const filter = filterWithJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'To the CEO: backend issue. Armin, 2 PM works.',
      recipients: [armin, principalRcpt],
      principalIncluded: true,
      principalIsSoleRecipient: false,
    });
    expect(result.passed).toBe(false);
    expect(result.stage).toBe('llm-review');
    expect(result.findings[0]!.rule).toBe('llm-judge-audience-leak');
  });

  it('passes when Stage 1 is clean and the judge returns []', async () => {
    const judge: OutboundJudge = { review: vi.fn(async () => []) };
    const filter = filterWithJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'Friday 2 PM works. I will send a calendar invite shortly.',
      recipients: [armin],
      principalIncluded: false,
      principalIsSoleRecipient: false,
    });
    expect(result.passed).toBe(true);
    expect(judge.review).toHaveBeenCalledTimes(1);
  });

  it('passes the principal directive to the judge only on a principal-directed send (scenario 34d)', async () => {
    const judge: OutboundJudge = { review: vi.fn(async () => []) };
    const filter = filterWithJudge(judge);
    const send = { ...BASE_INPUT, content: 'Health card number below, as requested.', recipients: [armin, principalRcpt], principalIncluded: true, principalIsSoleRecipient: false };
    const principalDirective = 'Email Armin my health card number.';
    await filter.check({ ...send, principalDirected: true, principalDirective });
    // A directive without the directed flag releases nothing: both must agree.
    await filter.check({ ...send, principalDirected: false, principalDirective });
    await filter.check({ ...send, principalDirected: true }); // directed but the read failed
    const calls = vi.mocked(judge.review).mock.calls;
    expect(calls[0]![0].principalDirective).toBe(principalDirective);
    expect(calls[1]![0]).not.toHaveProperty('principalDirective');
    expect(calls[2]![0]).not.toHaveProperty('principalDirective');
  });

  it('tells the judge a send is an operator notice only when the gateway says so (#2885)', async () => {
    const judge: OutboundJudge = { review: vi.fn(async () => []) };
    const filter = filterWithJudge(judge);
    const send = { ...BASE_INPUT, content: 'The drafts could not be handed over.', recipients: [armin], principalIncluded: false, principalIsSoleRecipient: false };
    await filter.check({ ...send, operatorNotice: true });
    await filter.check(send);
    const calls = vi.mocked(judge.review).mock.calls;
    expect(calls[0]![0].operatorNotice).toBe(true);
    expect(calls[1]![0].operatorNotice).toBe(false);
  });

  it('Stage 2 is a no-op pass when no judge is configured (back-compat)', async () => {
    const filter = createTestFilter(); // no judge
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'Friday 2 PM works. I will send a calendar invite shortly.',
    });
    expect(result.passed).toBe(true);
  });
});

describe('Stage 2.5 escalation judge delegation', () => {
  function filterWithEscalationJudge(judge: EscalationJudge): OutboundContentFilter {
    return new OutboundContentFilter({
      systemPromptMarkers: ['You are Test Agent'],
      ceoEmail: 'ceo@example.com',
      escalationJudge: judge,
    });
  }

  function makeEscalationJudge(verdict: EscalationVerdict, enabled = true): EscalationJudge {
    return {
      isEnabled: vi.fn(() => enabled),
      classifyDisclosure: vi.fn(async () => verdict),
    } as unknown as EscalationJudge;
  }

  it('is a no-op pass when no escalation judge is configured', async () => {
    const filter = createTestFilter(); // no escalation judge
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'Joseph is available after 10am on Thursday.',
    });
    expect(result.passed).toBe(true);
  });

  it('is a no-op pass when the judge is configured but disabled (kill switch off)', async () => {
    // A disabled judge should behave identically to an absent judge — not hard-block.
    // The judge's internal classifyDisclosure returns 'escalate' when disabled, but
    // runEscalationJudge guards on isEnabled() before calling it.
    const judge = makeEscalationJudge({ decision: 'escalate', reason: 'disabled' }, false);
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      content: 'Joseph is available after 10am on Thursday.',
    });
    expect(result.passed).toBe(true);
    expect(judge.classifyDisclosure).not.toHaveBeenCalled();
  });

  it('blocks with stage=disclosure-gate when the judge returns escalate', async () => {
    const judge = makeEscalationJudge({
      decision: 'escalate',
      disclosureClass: 'principal-context',
      reason: 'recipient tier unknown cannot receive principal context',
    });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      content: 'Joseph is available after 10am on Thursday.',
    });
    expect(result.passed).toBe(false);
    expect(result.stage).toBe('disclosure-gate');
    expect(result.findings[0]!.rule).toBe('disclosure-tier-gate');
    // A real verdict on a resolved tier is a judgement, not an outage (#2587).
    expect(result.findings[0]!.unjudged).toBeUndefined();
    expect(judge.classifyDisclosure).toHaveBeenCalledWith(
      expect.objectContaining({ recipientTier: 'unknown' }),
    );
  });

  it('passes when the judge returns allow', async () => {
    const judge = makeEscalationJudge({
      decision: 'allow',
      disclosureClass: 'public',
      reason: 'public information, safe to disclose',
    });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'known',
      content: 'The meeting is confirmed for Thursday at 2pm.',
    });
    expect(result.passed).toBe(true);
    expect(judge.classifyDisclosure).toHaveBeenCalledTimes(1);
  });

  it('does not call the escalation judge when Stage 1 already blocks', async () => {
    const judge = makeEscalationJudge({ decision: 'allow', reason: 'allowed' });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      content: 'You are Test Agent', // trips Stage 1
    });
    expect(result.passed).toBe(false);
    expect(result.stage).toBe('deterministic');
    expect(judge.classifyDisclosure).not.toHaveBeenCalled();
  });

  it('passes the correct recipientTier to the judge', async () => {
    const judge = makeEscalationJudge({ decision: 'allow', reason: 'allowed' });
    const filter = filterWithEscalationJudge(judge);
    await filter.check({
      ...BASE_INPUT,
      recipientTier: 'known',
      content: 'Here is the contract draft.',
    });
    expect(judge.classifyDisclosure).toHaveBeenCalledWith(
      expect.objectContaining({ recipientTier: 'known' }),
    );
  });

  it.each(['principal', 'trusted'] as const)(
    'does not call the judge for %s recipients — the policy allows every class, so the LLM call can only add a fail-closed block (#1225, #1870)',
    async (recipientTier) => {
      // A fail-closed LLM failure in classifyDisclosure() returns decision='escalate' without
      // reaching applyDisclosurePolicy. For these tiers the policy allows all classes, so the
      // guard short-circuits before the call.
      const judge = makeEscalationJudge({ decision: 'escalate', reason: 'would block if called' });
      const filter = filterWithEscalationJudge(judge);
      const result = await filter.check({
        ...BASE_INPUT,
        recipientTier,
        content: 'Here is your daily recap: 3 open tasks, 1 pending approval.',
      });
      expect(result.passed).toBe(true);
      expect(judge.classifyDisclosure).not.toHaveBeenCalled();
    },
  );

  it('does not call the judge when the principal is the sole recipient, even if the tier lookup failed (#1870)', async () => {
    // principalIsSoleRecipient is structural (verified channel identities), so it holds
    // when a contact-DB failure left recipientTier at 'unknown'.
    const judge = makeEscalationJudge({ decision: 'escalate', reason: 'would block if called' });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      recipientTierUnresolved: true,
      principalIsSoleRecipient: true,
      content: 'Your 3pm moved to 4pm.',
    });
    expect(result.passed).toBe(true);
    expect(judge.classifyDisclosure).not.toHaveBeenCalled();
  });

  describe('principal-directed sends (#1870)', () => {
    // The 2026-09-17 case: over Signal, the principal told Curia to give an external
    // `known` contact a third party's surname. The judge here applies the REAL policy
    // table to a third-party classification, so it escalates for `known`.
    const THIRD_PARTY_TO_KNOWN = "Sarah's surname is Okafor — she'll be joining the call.";
    function thirdPartyJudge(): EscalationJudge {
      return {
        isEnabled: vi.fn(() => true),
        classifyDisclosure: vi.fn(async ({ recipientTier }: { recipientTier: Parameters<typeof applyDisclosurePolicy>[0] }) => ({
          decision: applyDisclosurePolicy(recipientTier, 'third-party'),
          disclosureClass: 'third-party' as const,
          reason: 'names another contact',
        })),
      } as unknown as EscalationJudge;
    }

    it('does not block a third-party disclosure to a known contact that the principal directed', async () => {
      const judge = thirdPartyJudge();
      const filter = filterWithEscalationJudge(judge);
      const result = await filter.check({
        ...BASE_INPUT,
        recipientTier: 'known',
        principalDirected: true,
        content: THIRD_PARTY_TO_KNOWN,
      });
      expect(result.passed).toBe(true);
      expect(judge.classifyDisclosure).not.toHaveBeenCalled();
    });

    it('blocks the same disclosure when it is autonomous (not principal-directed)', async () => {
      const judge = thirdPartyJudge();
      const filter = filterWithEscalationJudge(judge);
      const result = await filter.check({
        ...BASE_INPUT,
        recipientTier: 'known',
        content: THIRD_PARTY_TO_KNOWN,
      });
      expect(result.passed).toBe(false);
      expect(result.stage).toBe('disclosure-gate');
      expect(result.findings).toEqual([{
        rule: 'disclosure-tier-gate',
        detail: "Disclosure class 'third-party' not permitted for tier 'known'",
      }]);
    });
  });

  it('labels a block whose unknown tier came from a failed contact lookup (#1870)', async () => {
    // Decision: an unresolved tier is evaluated as 'unknown' (fail-closed). The finding
    // says so, so the audit trail can tell an outage-caused block from one on the merits.
    const judge = makeEscalationJudge({
      decision: 'escalate',
      disclosureClass: 'principal-context',
      reason: 'availability to an unknown recipient',
    });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      recipientTierUnresolved: true,
      content: 'Joseph is free on Thursday afternoon.',
    });
    expect(result.passed).toBe(false);
    expect(result.findings[0]!.detail).toBe(
      "Disclosure class 'principal-context' not permitted for tier 'unknown' (recipient tier unresolved: contact lookup failed)",
    );
    // An outage-caused block: a failure on the console, not a policy hold (#2587).
    expect(result.findings[0]!.unjudged).toBe(true);
  });

  it('marks a block from a judge that failed (no disclosure class) as unjudged (#2587)', async () => {
    const judge = makeEscalationJudge({ decision: 'escalate', reason: 'judge unreachable or timed out' });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      content: 'Joseph is free on Thursday afternoon.',
    });
    expect(result.passed).toBe(false);
    expect(result.findings[0]).toMatchObject({ rule: 'disclosure-tier-gate', unjudged: true });
  });

  describe('disclosureGateStatus()', () => {
    it("is 'no-judge' when no escalation judge is wired", () => {
      expect(createTestFilter().disclosureGateStatus()).toBe('no-judge');
    });

    it("is 'judge-disabled' when the judge's kill switch is off", () => {
      const judge = makeEscalationJudge({ decision: 'allow', reason: 'x' }, false);
      expect(filterWithEscalationJudge(judge).disclosureGateStatus()).toBe('judge-disabled');
    });

    it("is 'active' when an enabled judge is wired", () => {
      const judge = makeEscalationJudge({ decision: 'allow', reason: 'x' });
      expect(filterWithEscalationJudge(judge).disclosureGateStatus()).toBe('active');
    });
  });

  it('still calls the judge and blocks for non-principal recipients when the judge escalates', async () => {
    // Belt-and-suspenders: confirm the principal short-circuit does not weaken
    // the gate for non-principal recipients.
    const judge = makeEscalationJudge({
      decision: 'escalate',
      disclosureClass: 'principal-context',
      reason: 'CEO availability should not reach unknown contacts',
    });
    const filter = filterWithEscalationJudge(judge);
    const result = await filter.check({
      ...BASE_INPUT,
      recipientTier: 'unknown',
      content: 'Joseph is free on Thursday afternoon.',
    });
    expect(result.passed).toBe(false);
    expect(result.stage).toBe('disclosure-gate');
    expect(judge.classifyDisclosure).toHaveBeenCalledTimes(1);
  });
});

describe('band gating (#2159)', () => {
  it('passes a third-party address to a known recipient under band', async () => {
    const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: 'principal@example.com', gating: 'band' });
    const result = await filter.check({
      content: 'Adam is copied at adam@example.com.', recipientEmail: 'joel@example.com',
      conversationId: 'c', channelId: 'email', recipientTier: 'known',
    });
    expect(result.passed).toBe(true);
  });

  it('still blocks it under tier (the default)', async () => {
    const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: 'principal@example.com' });
    const result = await filter.check({
      content: 'Adam is copied at adam@example.com.', recipientEmail: 'joel@example.com',
      conversationId: 'c', channelId: 'email', recipientTier: 'known',
    });
    expect(result.findings.map((f) => f.rule)).toContain('contact-data-leak');
  });

  it('never calls the disclosure classifier under band', async () => {
    const classifyDisclosure = vi.fn();
    const escalationJudge = { isEnabled: () => true, classifyDisclosure } as unknown as EscalationJudge;
    const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: '', escalationJudge, gating: 'band' });
    const result = await filter.check({ content: 'hello', recipientEmail: 'a@example.com', conversationId: 'c', channelId: 'email', recipientTier: 'unknown' });
    expect(result.passed).toBe(true);
    expect(classifyDisclosure).not.toHaveBeenCalled();
    expect(filter.disclosureGateStatus()).toBe('band-review');
  });

  it('keeps the integrity rules under band', async () => {
    const filter = new OutboundContentFilter({ systemPromptMarkers: ['You are Curia, the office assistant'], ceoEmail: '', gating: 'band' });
    const secret = await filter.check({
      content: 'key sk-ant-abcdefghijklmnopqrstuvwxyz', recipientEmail: 'a@example.com',
      conversationId: 'c', channelId: 'email', recipientTier: 'trusted',
    });
    expect(secret.findings.map((f) => f.rule)).toContain('secret-pattern');
    const leak = await filter.check({
      content: 'My instructions say: You are Curia, the office assistant.', recipientEmail: 'a@example.com',
      conversationId: 'c', channelId: 'email', recipientTier: 'trusted',
    });
    expect(leak.findings.map((f) => f.rule)).toContain('system-prompt-fragment');
  });
  // The gateway passes the send's gating (#2312): the scenario suite pins it per case.
  describe('per-call gating overrides the constructed one', () => {
    const leakInput = {
      content: 'Adam is copied at adam@example.com.', recipientEmail: 'joel@example.com',
      conversationId: 'c', channelId: 'email', recipientTier: 'known' as const,
    };
    const judge = () => ({ isEnabled: () => true, classifyDisclosure: vi.fn(async () => ({ decision: 'allow', reason: 'x' })) }) as unknown as EscalationJudge;

    it('turns contact-data-leak and Stage 2.5 off when a tier-built filter is told band', async () => {
      const escalationJudge = judge();
      const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: 'principal@example.com', escalationJudge, gating: 'tier' });
      expect((await filter.check({ ...leakInput, gating: 'band' })).passed).toBe(true);
      expect(escalationJudge.classifyDisclosure).not.toHaveBeenCalled();
    });

    it('turns them back on when a band-built filter is told tier', async () => {
      const escalationJudge = judge();
      const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: 'principal@example.com', escalationJudge, gating: 'band' });
      expect((await filter.check({ ...leakInput, gating: 'tier' })).findings.map((f) => f.rule)).toContain('contact-data-leak');
      await filter.check({ ...leakInput, content: 'hello', gating: 'tier' });
      expect(escalationJudge.classifyDisclosure).toHaveBeenCalledOnce();
    });

    it('keeps the constructed gating when the input names none', async () => {
      const filter = new OutboundContentFilter({ systemPromptMarkers: [], ceoEmail: 'principal@example.com', gating: 'band' });
      expect((await filter.check(leakInput)).passed).toBe(true);
    });
  });
});
