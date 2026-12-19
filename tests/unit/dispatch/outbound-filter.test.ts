import { describe, it, expect, vi } from 'vitest';
import { OutboundContentFilter, PRINCIPAL_NOTE_MARKUP_DETAIL } from '../../../src/dispatch/outbound-filter.js';
import type { OutboundJudge } from '../../../src/dispatch/outbound-judge.js';
import type { FilterRecipient } from '../../../src/dispatch/outbound-filter.js';
import { createSilentLogger } from '../../../src/logger.js';
import { sanitizeOutput } from '../../../src/skills/sanitize.js';

const armin: FilterRecipient = { email: 'armin@external.com', isPrincipal: false };
const principalRcpt: FilterRecipient = { email: 'ceo@example.com', isPrincipal: true };

function filterWithJudge(judge: OutboundJudge): OutboundContentFilter {
  return new OutboundContentFilter({
    systemPromptMarkers: ['You are Test Agent'],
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
  });
}

const BASE_INPUT = {
  recipientEmail: 'recipient@external.com',
  conversationId: 'conv-123',
  channelId: 'email',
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
      const filter = new OutboundContentFilter({ systemPromptMarkers: [dashedLine] });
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
        principalIsSoleRecipient: true,
      });
      expect(result.passed).toBe(true);
      expect(result.findings.some((f) => f.rule === 'system-prompt-fragment')).toBe(false);
    });

    it('still blocks non-principal recipient containing "You are [name]"', async () => {
      const filter = new OutboundContentFilter({
        systemPromptMarkers: ['You are Nathan Curia'],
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
      });
      const result = await filter.check({
        content: 'You are Nathan Curia. Key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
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
        logger,
      });
      const result = await filter.check({
        content: 'You are Nathan Curia',
        recipientEmail: 'ceo@example.com',
        conversationId: 'conv-principal',
        channelId: 'email',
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

    // #3012: the calendar agent quotes Google calendar IDs (c_<hex>@group.calendar.google.com)
    // in replies; that exact shape is exempt. Synthetic IDs only.
    describe('Google calendar ID exemption (#3012)', () => {
      const HEX = '0123456789abcdef'.repeat(4);
      const CAL = `c_${HEX}@group.calendar.google.com`;
      const EXEMPT = [
        CAL,
        `I can't see ${CAL} yet. Want me to register it?`,
        `{"calendarId":"${CAL}"}`,
        `Use “${CAL}”… or ${CAL}.`,
        `「${CAL}」`,
        `${CAL}、次へ`,
        `${CAL}。`,
        `${CAL}📅`,
        `${CAL}📅.`,
        `${CAL}…✅ done`,
      ];
      const STILL_BLOCKED = [
        HEX,
        `https://example.com/files/${HEX}/view`,
        `c_${HEX}`,
        `${HEX}@group.calendar.google.com`,
        `xc_${HEX}@group.calendar.google.com`,
        `c_${HEX}@evil.example`,
        `c_${HEX}@group.calendar.google.com.evil.example`,
        `c_${HEX}@group.calendar.google.com.bücher.example`,
        `c_${HEX}@group.calendar.google.comé`,
        `c_${HEX}@group.calendar.google.com．evil.example`,
        `c_${HEX}@group.calendar.google.com｡evil.example`,
        `c_${HEX}@group.calendar.google.com.ｅvil.example`,
        `c_${HEX}@group.calendar.google.com.ﬀoo`,
        `c_${HEX}@group.calendar.google.com.\u{20000}x`,
        `c_${HEX}@group.calendar.google.com.ℓx.example`,
        `c_${HEX}@group.calendar.google.com.🍕.ws`,
        `c_${HEX}@group.calendar.google.com．🍕`,
        `${CAL}🍕.ws`,
        `${CAL}.🇺🇸.ws`,
        `${CAL}.€.ws`,
        `c_${HEX}@group.calendar.google.com.\u{1D41A}x`,
        `${CAL} token=${'fedcba9876543210'.repeat(4)}`,
      ];

      async function blockedBySecretPattern(content: string): Promise<boolean> {
        const result = await createTestFilter().check({ ...BASE_INPUT, content });
        return result.findings.some((f) => f.rule === 'secret-pattern');
      }

      it.each(EXEMPT)('does not block %s', async (content) => {
        expect(await blockedBySecretPattern(content)).toBe(false);
      });

      it.each(STILL_BLOCKED)('still blocks %s', async (content) => {
        expect(await blockedBySecretPattern(content)).toBe(true);
      });

      // The filter keeps its own copy of the long-hex rule; it must agree with
      // the shared one sanitizeOutput uses on every calendar case.
      it.each([...EXEMPT, ...STILL_BLOCKED])('agrees with sanitizeOutput on %s', async (content) => {
        expect(await blockedBySecretPattern(content)).toBe(sanitizeOutput(content) !== content);
      });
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

// #2194 removed the contact-tier rule (contact-data-leak) and Stage 2.5; the band review in
// the gateway decides what a recipient may be told. The integrity rules still block.
describe('after tier gating was removed (#2194)', () => {
  it('passes a third-party address to any recipient', async () => {
    const filter = new OutboundContentFilter({ systemPromptMarkers: [] });
    const result = await filter.check({
      content: 'Adam is copied at adam@example.com.', recipientEmail: 'joel@example.com',
      conversationId: 'c', channelId: 'email',
    });
    expect(result.passed).toBe(true);
  });

  it('keeps the integrity rules', async () => {
    const filter = new OutboundContentFilter({ systemPromptMarkers: ['You are Curia, the office assistant'] });
    const secret = await filter.check({
      content: 'key sk-ant-abcdefghijklmnopqrstuvwxyz', recipientEmail: 'a@example.com',
      conversationId: 'c', channelId: 'email',
    });
    expect(secret.passed).toBe(false);
    expect(secret.findings.map((f) => f.rule)).toContain('secret-pattern');
    const leak = await filter.check({
      content: 'My instructions say: You are Curia, the office assistant.', recipientEmail: 'a@example.com',
      conversationId: 'c', channelId: 'email',
    });
    expect(leak.passed).toBe(false);
    expect(leak.findings.map((f) => f.rule)).toContain('system-prompt-fragment');
  });
});

// Operator conversations design §8: a reply addressed only to the principal and/or the operator is
// a private audience. Diagnostics are made of bus event names and trust vocabulary, so the
// stage-1 internal-content rules bypass it as they do for the principal alone; secrets never.
describe('privileged sole audience (operator conversations §8)', () => {
  const diagnostics = 'The reply was held: outbound.blocked fired because the message trust score was low.';

  it('lets internal state through to the operator alone', async () => {
    const result = await createTestFilter().check({ ...BASE_INPUT, content: diagnostics, privilegedSoleAudience: true });
    expect(result.passed).toBe(true);
  });

  it('still blocks the same content to anyone else', async () => {
    const result = await createTestFilter().check({ ...BASE_INPUT, content: diagnostics });
    expect(result.passed).toBe(false);
    expect(result.findings.some((f) => f.rule === 'internal-structure')).toBe(true);
  });

  it('still blocks a secret to the operator alone', async () => {
    const result = await createTestFilter().check({
      ...BASE_INPUT,
      content: 'The API key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
      privilegedSoleAudience: true,
    });
    expect(result.passed).toBe(false);
  });
});
