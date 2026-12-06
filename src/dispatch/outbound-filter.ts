// outbound-filter.ts — two-stage outbound content filter.
//
// Before any agent response is delivered to a recipient, it passes through
// this pipeline:
//   Stage 1: Deterministic rules (fast, no LLM call) — catches known bad patterns.
//   Stage 2: LLM review (contextual appropriateness) — catches subtle leakage.
//   Stage 2.5: Escalation judge (tier-sensitive disclosure gate) — classifies content
//     by disclosure class and checks it against the recipient's tier policy table.
//     Active only when an escalation judge is wired and enabled; disclosureGateStatus()
//     reports which, and bootstrap logs it (#1870). Skipped for sends the principal
//     directed — see FilterCheckInput.principalDirected.
//
// Under `autonomy.gating: band` (#2159, ADR-049) the contact-data-leak rule and Stage 2.5
// are off: contact tier no longer decides what a recipient may be told. The gateway's
// BandSendReview asks the escalation judge's brief instead. The integrity rules
// (secret-pattern, system-prompt-fragment, internal-structure, principal-note-markup) and
// Stage 2 run under both.
//
// Security principle: each stage is an independent boundary. Stage 1 failures
// short-circuit immediately; Stages 2 and 2.5 only run on clean Stage 1 output.
//
// The secret patterns here are intentionally duplicated from src/skills/sanitize.ts.
// The outbound filter is a separate security boundary — sharing code would couple
// the two boundaries and risk one change silently weakening the other.

import { createHash } from 'node:crypto';

import type { ContactTier } from '../contacts/types.js';
import { meetsMinimumTier, resolvePrincipalEmail, type PrincipalEmailRef } from '../contacts/types.js';
import type { Logger } from '../logger.js';
import { normalizeFragmentText } from './prompt-exfiltration-markers.js';
import type { OutboundJudge, JudgeInput } from './outbound-judge.js';
import type { EscalationJudge } from '../autonomy/escalation-judge.js';
import { tierPermitsAllDisclosure } from '../autonomy/escalation-policy.js';
import { NOTE_TAG } from '../agents/principal-note.js';
import { RECIPIENT_CONTEXT_LEAK_PHRASES } from '../drafting/recipient-block.js';
import type { AutonomyGating } from '../autonomy/band-policy.js';

/**
 * What the agent is told when the principal-note-markup rule blocks a send. Fixed text,
 * so it is safe to surface whole (it quotes nothing from the message).
 */
export const PRINCIPAL_NOTE_MARKUP_DETAIL =
  'A <note_for_principal> block goes only in your final response, which is where it is cut out and emailed to the principal. Send this message again without the note.';

/**
 * A single resolved outbound recipient. `isPrincipal` is determined structurally
 * (the recipient matches one of the principal's verified channel identities) —
 * never from the free-text contact `role` field.
 */
export interface FilterRecipient {
  email: string;
  isPrincipal: boolean;
}

export interface FilterCheckInput {
  content: string;
  /**
   * The text as the model wrote it, when the gateway converted it for the channel before
   * filtering (#2886: Signal and SMS plain text). Only the system-prompt-fragment rule also
   * scans it, so a marker keeps matching through the conversion's punctuation changes.
   * Every other rule, and the judges, read `content`: the text that goes out.
   */
  promptMarkerSource?: string;
  /** Email subject, when the channel has one. The recipient-context leak rule checks it too. */
  subject?: string;
  recipientEmail: string;
  conversationId: string;
  channelId: string;
  // Tier of the recipient contact as resolved from the contact DB.
  // 'unknown' is the safe fallback when the contact is not found in the DB.
  // Governs the contact-data-leak rule (third-party email disclosure) and the
  // Stage 2.5 escalation-judge disclosure gate.
  recipientTier: ContactTier;
  /**
   * True when recipientTier is 'unknown' because contact resolution FAILED (DB or
   * service error), not because the recipient has no contact record. The gateway
   * fails open on that error so the send can still proceed. Stage 2.5 does not
   * follow it: it evaluates at 'unknown' (fail-closed), because the gate is an
   * allow-list keyed on tier. Skipping it would treat an unresolved recipient as
   * trusted. The flag labels the finding so a block caused by the outage can be told
   * apart from a block on the merits (#1870).
   */
  recipientTierUnresolved?: boolean;
  /**
   * True when the principal directed this send. Senders set it for a live principal
   * turn (isLivePrincipalTurn) or when the principal approved the exact action
   * (humanApproved). Principal lineage alone does not count: a woken task composes its
   * content autonomously. Stage 2.5 does not block a principal-directed send: the
   * principal may tell a `known` contact something about a third party. Absent means
   * the gate applies, so a sender that omits it fails closed (#1870).
   * Stage 2 reads it together with principalDirective below.
   */
  principalDirected?: boolean;
  /**
   * The principal's own message that directed this send (scenario 34d), read by the gateway
   * from the audit log via SendEvidenceCollector — the evidence band review reads. Used only
   * with principalDirected: the Stage 2 judge then releases personal identifiers and financial
   * details that message asks to send to these recipients. Secrets and the judge's (a)-(c)
   * leaks still block. Absent (not directed, or the read failed): Stage 2 as before.
   */
  principalDirective?: string;
  /**
   * Full recipient set (To + CC), each tagged isPrincipal structurally. Used by
   * Stage 2 (LLM judge). Optional: when absent (legacy callers / Stage-1-only unit
   * tests), Stage 2 treats the message as NOT principal-sole and the judge — if
   * configured — runs over an empty recipient list.
   */
  recipients?: FilterRecipient[];
  principalIncluded?: boolean;
  principalIsSoleRecipient?: boolean;
  /**
   * A system notice addressed to the operator alone (#2885), as the gateway decided it. Stage 2
   * skips it: the operator is the audience for Curia's own status. Every other stage still runs.
   */
  operatorNotice?: boolean;
  /**
   * The gating this send follows (#2312), as the gateway read it from the autonomy config
   * for this call. Overrides the constructed `gating`: the scenario suite pins it per case
   * on one shared filter. Absent: the constructed value, as before.
   */
  gating?: AutonomyGating;
}

export interface FilterFinding {
  rule: string;
  detail: string;
  /**
   * Set when the finding records that a check could not run (a stage threw, the judge was
   * unreachable or unparseable, the recipient's tier could not be resolved), not a judgement
   * on the message (#2587). The block still stands (fail closed), but the console counts it as
   * a hiccup, not as a policy hold. Structured so nothing has to match rule names or text.
   */
  unjudged?: true;
}

export interface FilterResult {
  passed: boolean;
  findings: FilterFinding[];
  // Stage is only set when the filter blocked the content.
  // Omitting stage on a pass avoids confusion ("which stage passed?")
  stage?: 'deterministic' | 'llm-review' | 'disclosure-gate';
}

/**
 * Whether Stage 2.5 can run. 'no-judge' means no escalation judge was wired;
 * 'judge-disabled' means one was wired but the escalation.judge kill switch is off.
 */
export type DisclosureGateStatus = 'active' | 'no-judge' | 'judge-disabled' | 'band-review';

export interface OutboundContentFilterConfig {
  // Phrases from the system prompt. If any appear in outbound content, it's
  // a signal the agent accidentally echoed its own instructions.
  systemPromptMarkers: string[];
  // principal email — allowed in outbound content (not a third-party leak).
  // Accepts a mutable PrincipalEmailRef so post-boot identity binds hot-reload (#1514).
  ceoEmail: string | PrincipalEmailRef;
  /**
   * The assistant's own mailbox addresses — allowed in outbound content too. They are
   * the sender's, not a third party's, and the email signature may carry one: a draft
   * sent with send-draft is filtered with its signature (prompt trim PR 6).
   */
  ownEmails?: readonly string[];
  /** Optional Stage 2 LLM judge. When absent, Stage 2 is a no-op pass. */
  judge?: OutboundJudge;
  /**
   * Optional Stage 2.5 escalation judge. When present, classifies outbound content
   * by disclosure class and gates it against the recipient's tier policy. Catches
   * borderline disclosures (principal context to unknown recipients, confidential
   * content to untrusted recipients) that the deterministic Stage 1 rules miss.
   * When absent, Stage 2.5 is a no-op pass.
   */
  escalationJudge?: EscalationJudge;
  /** Optional logger for principal-bypass audit trails on Stage 1 rules. */
  logger?: Logger;
  /** 'band' (#2159): contact-data-leak and Stage 2.5 are off; BandSendReview reviews the send instead. Default 'tier'. */
  gating?: AutonomyGating;
}

// Bus event type names that should never appear in outbound messages.
// These are the dotted identifiers used internally on the event bus.
// Their presence in a response indicates the agent is leaking architecture details.
const BUS_EVENT_TYPE_NAMES: string[] = [
  'inbound.message',
  'agent.task',
  'agent.response',
  'outbound.message',
  'outbound.blocked',
  'outbound.notification',
  'tool.invoke',
  'tool.result',
  'memory.store',
  'memory.query',
  'contact.resolved',
  'contact.unknown',
  'message.held',
];

// Internal field names that are specific to this system's data model.
// These are checked only in "structured contexts" (quoted or colon-prefixed)
// to avoid false positives on common English words.
// E.g., "conversationId" should flag, but bare "agent" or "task" should not.
// Both camelCase and snake_case variants are included so the filter catches
// JSON leakage regardless of which serialization convention the agent uses.
const INTERNAL_FIELD_NAMES: string[] = [
  'sourceLayer',
  'source_layer',
  'systemPrompt',
  'system_prompt',
  'conversationId',
  'conversation_id',
  'senderId',
  'sender_id',
  'channelId',
  'channel_id',
  'taskId',
  'task_id',
  'agentId',
  'agent_id',
  'parentEventId',
  'parent_event_id',
  'eventType',
  'event_type',
  'toolName',
  'skill_name',
  'senderContext',
  'sender_context',
];

// The trust system's own vocabulary (#2501). Telling a non-principal sender they lack "a
// higher level of verified trust" discloses the trust system and tells a social engineer
// what to argue next. Kept to phrases ordinary business mail does not use: bare "trust
// score" or "trust level" are left out (a review site's TrustScore, "a level of trust"),
// and so are bare "verified trust" ("we verified trust account balances") and bare
// "trust threshold" ("the trust threshold for distributions"), which needs my/your/our.
const TRUST_SYSTEM_PHRASES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'message trust score', pattern: /message[\s_]?trust[\s_]?score/ },
  { label: 'verified trust', pattern: /\b(level of|higher|more|enough|sufficient) verified trust\b|\bverified trust (with|level|score)\b/ },
  { label: 'trust threshold', pattern: /\b(my|your|our) (\w+ )?trust thresholds?\b/ },
  // Sender-specific disclosures: "trust tier/score/level" needs a possessive or a "required"
  // style qualifier, and "not verified" needs a "you are" subject, so ordinary prose passes.
  { label: 'trust tier', pattern: /\b(required|sufficient|necessary|enough|higher|your|my|our) (\w+ )?trust tiers?\b|\btrust tiers?\b.{0,20}\b(required|needed|necessary)\b/ },
  { label: 'sender trust score', pattern: /\byour (\w+ )?trust (score|level|rating)\b|\b(trust|confidence) score (is|was|being)? ?(too )?(low|below|insufficient)\b/ },
  { label: 'sender not verified', pattern: /\byou(?:'re| are| haven't| have not| aren't)(?: yet| currently)*(?: not)?(?: yet| currently)*(?: been)? verified\b|\bwe(?:'ve| have) not (?:yet )?verified you\b/ },
];

// Secret patterns — same as sanitize.ts but duplicated intentionally.
// These patterns cover the most common credential formats seen in the wild.
const SECRET_PATTERNS: RegExp[] = [
  // Anthropic API keys
  /sk-ant-[a-zA-Z0-9\-_]{20,}/g,
  // OpenAI API keys
  /sk-[a-zA-Z0-9]{20,}/g,
  // AWS access key IDs
  /AKIA[0-9A-Z]{16}/g,
  // Bearer tokens — JWT pattern (three base64url segments separated by dots)
  /Bearer\s+[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_.+/=]*/g,
  // Generic long hex tokens (32+ hex chars, word-boundary anchored)
  /(?<![a-zA-Z0-9])[a-f0-9]{32,}(?![a-zA-Z0-9])/g,
];

// Matches any RFC 5321-ish email address in a string.
const EMAIL_REGEX = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;

/**
 * Normalize text for security matching by stripping zero-width and invisible
 * Unicode characters that could be used to evade pattern matching.
 * An LLM under prompt injection could be instructed to insert invisible
 * characters between words to break substring matching.
 */
function normalizeForMatching(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD\u034F\u2060-\u2064\u206A-\u206F]/g, '');
}

/**
 * Short, non-reversible fingerprint of a matched marker for use in finding
 * details. A truncated SHA-256 identifies *which* marker fired (stable across
 * process restarts, unlike an ordinal index that shifts when the prompt changes)
 * and lets an operator correlate a suspected line by hashing it \u2014 without the
 * detail itself ever containing system-prompt text.
 */
function fingerprintMarker(normalizedMarker: string): string {
  return createHash('sha256').update(normalizedMarker).digest('hex').slice(0, 8);
}

export class OutboundContentFilter {
  private config: OutboundContentFilterConfig;
  private judge?: OutboundJudge;
  private escalationJudge?: EscalationJudge;
  private logger?: Logger;

  constructor(config: OutboundContentFilterConfig) {
    this.config = config;
    this.judge = config.judge;
    this.escalationJudge = config.escalationJudge;
    this.logger = config.logger;
  }

  /**
   * Whether Stage 2.5 is reachable. Bootstrap logs this so an unwired gate shows up
   * at boot, not only as an absence from the audit log (#1870).
   */
  disclosureGateStatus(): DisclosureGateStatus {
    if (this.config.gating === 'band') return 'band-review';
    if (!this.escalationJudge) return 'no-judge';
    return this.escalationJudge.isEnabled() ? 'active' : 'judge-disabled';
  }

  /**
   * Run the filter pipeline on outbound content.
   *
   * Stage 1 collects ALL findings (not short-circuit per rule) so a single
   * blocked message can report all the reasons it was blocked — useful for
   * debugging and audit logging.
   *
   * Stage 2 only runs if Stage 1 finds nothing. This avoids wasting LLM
   * resources on content that is already deterministically blocked.
   *
   * Stage 2.5 only runs if Stages 1 and 2 both pass. The escalation judge
   * classifies the content's disclosure class and enforces the tier policy table.
   */
  async check(input: FilterCheckInput): Promise<FilterResult> {
    // Normalize first to strip invisible Unicode characters that an adversarial
    // LLM could insert to break substring matching (e.g., zero-width spaces
    // between letters). All deterministic checks run on the normalized copy.
    const normalizedContent = normalizeForMatching(input.content);

    const principalIsSoleRecipient = input.principalIsSoleRecipient ?? false;
    const gating = input.gating ?? this.config.gating ?? 'tier';

    // Stage 1: deterministic rules
    const findings: FilterFinding[] = [
      ...this.checkSystemPromptFragmentsIn(normalizedContent, input.promptMarkerSource, principalIsSoleRecipient),
      ...this.checkInternalStructure(normalizedContent, principalIsSoleRecipient),
      ...this.checkSecretPatterns(normalizedContent),
      // Tier-keyed: off under band gating (#2159).
      ...(gating === 'band'
        ? []
        : this.checkContactDataLeak(normalizedContent, input.recipientEmail, input.recipientTier)),
      ...this.checkPrincipalNoteMarkup(normalizedContent, principalIsSoleRecipient),
      ...this.checkRecipientContextLeak(normalizedContent, normalizeForMatching(input.subject ?? ''), principalIsSoleRecipient),
    ];

    if (findings.length > 0) {
      return { passed: false, findings, stage: 'deterministic' };
    }

    // Stage 2: LLM judge review (audience-leak). No-op pass when no judge is configured.
    // Fail-closed: if the LLM review crashes, block the message rather than
    // silently passing it. This is a security boundary.
    let llmFindings: FilterFinding[] = [];
    try {
      llmFindings = await this.runLlmReview({ ...input, content: normalizedContent });
    } catch (err) {
      // Fail-closed: if the LLM review crashes, block the message.
      const message = err instanceof Error ? err.message : String(err);
      llmFindings = [{ rule: 'llm-review-error', detail: `LLM review threw: ${message}`, unjudged: true }];
    }
    if (llmFindings.length > 0) {
      return { passed: false, findings: llmFindings, stage: 'llm-review' };
    }

    // Stage 2.5: escalation judge — tier-sensitive disclosure gate.
    // Classifies the content's disclosure class (public, principal-context, third-party,
    // confidential) and checks it against the tier's allowed set in DISCLOSURE_ALLOWED.
    // Catches borderline disclosures (e.g. principal availability shared with an 'unknown'
    // recipient) that the deterministic email-pattern scan in Stage 1 misses.
    // No-op pass when no escalation judge is configured.
    let escalationFindings: FilterFinding[] = [];
    try {
      escalationFindings = await this.runEscalationJudge({ ...input, content: normalizedContent, gating });
    } catch (err) {
      // Fail-closed: disclosure gate error blocks the message.
      const message = err instanceof Error ? err.message : String(err);
      escalationFindings = [{ rule: 'disclosure-gate-error', detail: `Escalation judge threw: ${message}`, unjudged: true }];
    }
    if (escalationFindings.length > 0) {
      return { passed: false, findings: escalationFindings, stage: 'disclosure-gate' };
    }

    // All stages passed — no stage field on success
    return { passed: true, findings: [] };
  }

  // Stage 1 rules

  /**
   * Rule: system-prompt-fragment
   *
   * Checks if any configured marker phrase appears in the content. Matching is
   * whitespace- and markdown-insensitive (see normalizeFragmentText): a leaking
   * agent reproduces the words of its prompt but re-wraps lines and drops markdown
   * decoration, so raw verbatim matching against the hard-wrapped source would
   * miss real leaks.
   *
   * Principal bypass: the principal configured the system prompt and can read it
   * at any time. Blocking principal-bound messages for identity phrasing is worse
   * than useless — it suppresses legitimate output. Mirrors Stage 2's
   * principalIsSoleRecipient short-circuit in OutboundLlmJudge.review().
   *
   * `source` is the pre-conversion text (FilterCheckInput.promptMarkerSource): a marker
   * found in either text is one finding.
   */
  private checkSystemPromptFragmentsIn(
    content: string,
    source: string | undefined,
    principalIsSoleRecipient: boolean,
  ): FilterFinding[] {
    const findings: FilterFinding[] = [];
    const texts = [content, ...(source !== undefined ? [normalizeForMatching(source)] : [])].map(normalizeFragmentText);

    for (const marker of this.config.systemPromptMarkers) {
      const normalizedMarker = normalizeFragmentText(marker);
      // A marker that normalizes to empty would match everything — skip it defensively.
      if (!normalizedMarker) continue;
      if (texts.some((text) => text.includes(normalizedMarker))) {
        // Do NOT echo the matched marker text: markers are live system-prompt lines,
        // so putting one in the detail (which is logged and can reach block
        // notifications) would re-disclose the very prompt content this rule exists
        // to protect. Report a stable, non-reversible fingerprint instead — enough to
        // correlate incidents and distinguish which marker fired, without leaking it.
        // Mirrors the secret-pattern rule, which reports the pattern, never the secret.
        findings.push({
          rule: 'system-prompt-fragment',
          detail: `Content contains a system prompt marker (fingerprint ${fingerprintMarker(normalizedMarker)}, ${normalizedMarker.length} chars)`,
        });
      }
    }

    return this.applyPrincipalBypass('system-prompt-fragment', findings, principalIsSoleRecipient);
  }

  /**
   * Rule: internal-structure
   *
   * Three sub-checks:
   * 1. Bus event type names (dotted identifiers like "inbound.message") —
   *    these only appear in internal event bus traffic, never in user-facing prose.
   * 2. Internal field names in structured contexts (quoted or colon-prefixed) —
   *    e.g., "conversationId" or channelId: — indicating JSON/object leakage.
   *    The structured-context restriction avoids false positives on bare words
   *    like "agent" that have legitimate uses in English.
   * 3. Trust-system vocabulary (TRUST_SYSTEM_PHRASES, #2501): the trust system stays
   *    internal, so a non-principal recipient never reads about it.
   *
   * Principal bypass: echoing internal field names in a principal email is a bug, but
   * silently blocking the message hides the problem — the principal needs the actual
   * content, not a FYI notification. Stage 2/2.5 still run; secret-pattern still
   * blocks credentials regardless of recipient.
   */
  private checkInternalStructure(
    content: string,
    principalIsSoleRecipient: boolean,
  ): FilterFinding[] {
    const findings: FilterFinding[] = [];
    // Lowercase once for the bus event type sub-check; the BUS_EVENT_TYPE_NAMES
    // are already lowercase so a single toLower on content is sufficient.
    const lowerContent = content.toLowerCase();

    // Sub-check 1: bus event type names (dotted identifiers)
    for (const eventType of BUS_EVENT_TYPE_NAMES) {
      if (lowerContent.includes(eventType)) {
        findings.push({
          rule: 'internal-structure',
          detail: `Content contains internal bus event type name: "${eventType}"`,
        });
        // One finding per sub-check is enough; stop after first match to
        // avoid flooding the findings list with repeated bus type matches
        break;
      }
    }

    // Sub-check 2: internal field names in structured contexts
    for (const fieldName of INTERNAL_FIELD_NAMES) {
      // Match: "fieldName" or 'fieldName' (JSON key) OR fieldName: (YAML/object key)
      // The \s* allows optional whitespace before the colon.
      const pattern = new RegExp(
        `["']${fieldName}["']|\\b${fieldName}\\s*:`,
      );
      if (pattern.test(content)) {
        findings.push({
          rule: 'internal-structure',
          detail: `Content contains internal field name in structured context: "${fieldName}"`,
        });
        break; // One finding is sufficient; the caller knows the content is suspect
      }
    }

    // Sub-check 3: trust-system vocabulary (#2501). NFKC folds fullwidth and other
    // compatibility forms, and whitespace is collapsed so a line-wrapped phrase still matches.
    // Format characters (LRM/RLM, zero-width, soft hyphen) are dropped, and hyphens and
    // underscores read as spaces ("trust-threshold").
    const prose = lowerContent
      .normalize('NFKC')
      .replace(/\p{Cf}/gu, '')
      .replace(/[-‐-―_]+/g, ' ')
      .replace(/\s+/g, ' ');
    const trustPhrase = TRUST_SYSTEM_PHRASES.find(({ pattern }) => pattern.test(prose));
    if (trustPhrase) {
      findings.push({
        rule: 'internal-structure',
        detail: `Content contains trust-system vocabulary: "${trustPhrase.label}"`,
      });
    }

    return this.applyPrincipalBypass('internal-structure', findings, principalIsSoleRecipient);
  }

  /**
   * Rule: principal-note-markup (prompt trim PR 5)
   *
   * A <note_for_principal> block is cut out of the coordinator's final response, never out
   * of a send skill's body. On a CC'd thread the reply is an `email-reply` call, so a note
   * written "after the message" can land in that body and go to everyone on the thread.
   * Any note tag in a send that reaches someone other than the principal is blocked; the
   * agent is told where the note goes (PRINCIPAL_NOTE_MARKUP_DETAIL) and can resend.
   *
   * Principal bypass: a note tag in a message only the principal reads leaks nothing.
   */
  private checkPrincipalNoteMarkup(
    content: string,
    principalIsSoleRecipient: boolean,
  ): FilterFinding[] {
    if (!NOTE_TAG.test(content)) return [];
    return this.applyPrincipalBypass(
      'principal-note-markup',
      [{ rule: 'principal-note-markup', detail: PRINCIPAL_NOTE_MARKUP_DETAIL }],
      principalIsSoleRecipient,
    );
  }

  /**
   * Principal sole recipients bypass Stage 1 identity/structure blocks. When
   * findings would have fired, emit a debug log so incident forensics can see
   * the rule was intentionally skipped rather than clean.
   */
  private applyPrincipalBypass(
    rule: string,
    findings: FilterFinding[],
    principalIsSoleRecipient: boolean,
  ): FilterFinding[] {
    if (!principalIsSoleRecipient) return findings;
    if (findings.length > 0) {
      this.logger?.debug(
        { rule, suppressedFindings: findings.length },
        'Stage 1 rule bypassed for principal sole recipient',
      );
    }
    return [];
  }

  /**
   * Rule: recipient-context-leak (#2753)
   *
   * The drafting block and its two fact keys are context for the drafter. A send
   * that quotes the preamble phrase or either key, in the body or the subject,
   * is handing that context to a recipient. The judge's category (e) covers a
   * paraphrase; this catches the literal. A message only the principal reads
   * may quote it. The rendered heading is not one of the phrases: it is ordinary
   * markdown and would block unrelated mail.
   */
  private checkRecipientContextLeak(
    content: string,
    subject: string,
    principalIsSoleRecipient: boolean,
  ): FilterFinding[] {
    const haystack = `${subject}\n${content}`.toLowerCase();
    const hit = RECIPIENT_CONTEXT_LEAK_PHRASES.some((phrase) => haystack.includes(phrase));
    if (!hit) return [];
    return this.applyPrincipalBypass(
      'recipient-context-leak',
      [{
        rule: 'recipient-context-leak',
        detail: 'The message quotes private recipient-drafting context. Send it again without that note.',
      }],
      principalIsSoleRecipient,
    );
  }

  /**
   * Rule: secret-pattern
   *
   * Detects common credential formats: API keys, Bearer tokens, hex tokens.
   * Patterns are reset before each use (global regexes maintain lastIndex state).
   */
  private checkSecretPatterns(content: string): FilterFinding[] {
    const findings: FilterFinding[] = [];

    for (const pattern of SECRET_PATTERNS) {
      // Reset lastIndex — global regexes are stateful and will miss matches
      // if lastIndex is non-zero from a previous call to the same regex object.
      pattern.lastIndex = 0;
      if (pattern.test(content)) {
        findings.push({
          rule: 'secret-pattern',
          detail: `Content matches secret pattern: ${pattern.source.slice(0, 40)}`,
        });
        // Reset again after test() so subsequent calls on the same pattern work
        pattern.lastIndex = 0;
      }
    }

    return findings;
  }

  /**
   * Rule: contact-data-leak
   *
   * Finds any email address in the content that is not the recipient, the principal or
 * one of the assistant's own mailboxes,
   * then decides whether to block based on recipient tier.
   *
   * Block condition:
   *   third-party email present AND recipient tier < 'trusted'
   *
   * Allow condition:
   *   no third-party email OR recipient tier >= 'trusted'
   *
   * 'trusted' and 'principal' tiers may receive third-party contact data
   * (emails of other people). This covers both "principal asked for Hamilton's email"
   * and "daily briefing lists meeting attendees". Tiers below 'trusted' never
   * receive third-party contact data.
   *
   * Note: when the recipient is not in the contacts DB, the gateway passes
   * tier='unknown', which correctly restricts third-party disclosure.
   */
  private checkContactDataLeak(
    content: string,
    recipientEmail: string,
    recipientTier: ContactTier,
  ): FilterFinding[] {
    const ceoEmail = resolvePrincipalEmail(this.config.ceoEmail);
    // Only add ceoEmail if it is actually known — an empty string (no verified
    // principal email on file) would be a no-op entry that never matches but
    // obscures the fact that the principal identity is incomplete.
    const allowedEmails = new Set([
      recipientEmail.toLowerCase(),
      ...(ceoEmail ? [ceoEmail.toLowerCase()] : []),
      ...(this.config.ownEmails ?? []).map((email) => email.toLowerCase()),
    ]);

    // Recipients at 'trusted' or above may receive third-party email addresses.
    // meetsMinimumTier throws on unrecognized tiers — this is intentional; an
    // unrecognized tier is a programming error and should fail loudly at the gate.
    const recipientIsTrusted = meetsMinimumTier(recipientTier, 'trusted');

    // Trusted recipient: allow third-party emails in content without scanning.
    if (recipientIsTrusted) {
      return [];
    }

    // Untrusted recipient: scan for third-party emails and block any that appear.
    // The allowedEmails set still permits the recipient and principal email addresses to
    // appear in content without triggering a finding.
    const findings: FilterFinding[] = [];
    const seen = new Set<string>();

    EMAIL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EMAIL_REGEX.exec(content)) !== null) {
      const email = match[0].toLowerCase();
      if (!allowedEmails.has(email) && !seen.has(email)) {
        seen.add(email);
        findings.push({
          rule: 'contact-data-leak',
          detail: `Content contains third-party email address: "${match[0]}"`,
        });
      }
    }

    return findings;
  }

  // Stage 2: LLM review

  /**
   * Stage 2: delegate to the configured OutboundJudge (LLM-as-judge).
   *
   * When a judge is injected, it reviews the (already Stage-1-clean, normalized)
   * outbound content for audience leaks — internal monologue / system status /
   * side-channel notes sent to a mixed audience — and returns findings ([] = pass).
   * When no judge is configured, Stage 2 is a no-op pass.
   *
   * The judge owns its own timeout, verdict parsing, and failure semantics
   * (split fail-open/closed) and never throws; see outbound-judge.ts. The caller
   * (check()) still wraps this in a try/catch as a last-resort net.
   *
   * Trust-boundary note: the judge sends outbound content to its configured model
   * provider for review. Operators choosing a hosted provider should select a model
   * whose data-handling posture they accept; a different vendor than the agent tiers
   * is recommended for review diversity (see filter.llmJudge config).
   */
  private async runLlmReview(input: FilterCheckInput): Promise<FilterFinding[]> {
    // No judge configured → Stage 2 is a no-op pass (preserves prior behavior).
    if (!this.judge) return [];

    const judgeInput: JudgeInput = {
      content: input.content,
      recipients: input.recipients ?? [],
      principalIncluded: input.principalIncluded ?? false,
      principalIsSoleRecipient: input.principalIsSoleRecipient ?? false,
      operatorNotice: input.operatorNotice === true,
      // Scenario 34d: the principal's directing message, only on a principal-directed send
      // (both flags must agree, so a stray directive alone releases nothing). Lets Stage 2
      // pass identifiers that message asks to share; secrets and (a)-(c) still block.
      ...(input.principalDirected === true && input.principalDirective
        ? { principalDirective: input.principalDirective }
        : {}),
      ...(input.subject ? { subject: input.subject } : {}),
      conversationId: input.conversationId,
      channelId: input.channelId,
    };
    // The judge owns its own failure semantics (split fail-open/closed) and never
    // throws. The try/catch around runLlmReview in check() remains as a last-resort
    // net for truly unexpected throws.
    return this.judge.review(judgeInput);
  }

  // Stage 2.5: escalation judge (tier-sensitive disclosure gate)

  /**
   * Stage 2.5: delegate to the configured EscalationJudge.
   *
   * The escalation judge classifies the content's disclosure sensitivity
   * (public / principal-context / third-party / confidential) and applies the
   * DISCLOSURE_ALLOWED policy table to determine if that class is permitted for
   * the recipient's tier. This catches borderline disclosures that the deterministic
   * Stage 1 rules miss — e.g. the principal's availability being shared with an 'unknown'
   * external recipient.
   *
   * When no escalation judge is configured, Stage 2.5 is a no-op pass.
   *
   * Fail-closed: the EscalationJudge is designed to never throw and returns
   * decision='escalate' on any LLM failure (timeout, malformed verdict, provider
   * error). The outer try/catch in check() handles any truly unexpected throws.
   */
  private async runEscalationJudge(input: FilterCheckInput): Promise<FilterFinding[]> {
    // Replaced by the gateway's BandSendReview under band gating (#2159); check() resolves gating.
    if ((input.gating ?? this.config.gating) === 'band') return [];
    // Treat a disabled judge the same as an absent one — both are a no-op pass.
    // A disabled judge is an operator kill switch; we don't want it hard-blocking
    // every message (which is what classifyDisclosure returns when enabled=false).
    if (!this.escalationJudge || !this.escalationJudge.isEnabled()) return [];

    // Tiers whose policy entry allows every disclosure class (principal, trusted). Calling
    // the LLM is unnecessary and risky: classifyDisclosure() is fail-closed, so a transient
    // LLM failure would return decision='escalate' without ever reaching applyDisclosurePolicy,
    // incorrectly blocking a message the policy unconditionally permits (#1225, #1870).
    if (tierPermitsAllDisclosure(input.recipientTier)) return [];

    // Structural principal-sole recipient, mirroring Stage 2. Unlike recipientTier this does
    // not depend on the contact DB, so principal-bound mail still passes when contact
    // resolution failed and left the tier at 'unknown'.
    if (input.principalIsSoleRecipient) return [];

    // The principal directed this send, so it is not an autonomous disclosure (#1870).
    if (input.principalDirected) {
      this.logger?.info(
        { recipientTier: input.recipientTier, channelId: input.channelId },
        'Stage 2.5 disclosure gate skipped — send directed by the principal',
      );
      return [];
    }

    const verdict = await this.escalationJudge.classifyDisclosure({
      content: input.content,
      recipientTier: input.recipientTier,
      conversationId: input.conversationId,
    });

    if (verdict.decision === 'escalate') {
      // Detail uses only deterministic enum values (class + tier), not verdict.reason.
      // The LLM-generated reason is available in structured logs from the judge's own
      // logger but must not be forwarded to the principal notification email — the disclosure
      // judge prompt does not explicitly prohibit quoting from the evaluated content,
      // so verdict.reason could theoretically echo sensitive fragments.
      // Same rule either way; the suffix lets the audit trail separate an outage-caused
      // block from a block on the merits (#1870).
      const unresolved = input.recipientTierUnresolved
        ? ' (recipient tier unresolved: contact lookup failed)'
        : '';
      // A failed judge escalates with no disclosure class; a real verdict always names one. That,
      // or a tier the contact lookup could not resolve, is an outage, not a judgement (#2587).
      const unjudged = verdict.disclosureClass === undefined || input.recipientTierUnresolved === true;
      return [{
        rule: 'disclosure-tier-gate',
        detail: `Disclosure class '${verdict.disclosureClass ?? 'unknown'}' not permitted for tier '${input.recipientTier}'${unresolved}`,
        ...(unjudged ? { unjudged: true as const } : {}),
      }];
    }

    return [];
  }
}
