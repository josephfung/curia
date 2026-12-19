// outbound-filter.ts — two-stage outbound content filter.
//
// Before any agent response is delivered to a recipient, it passes through
// this pipeline:
//   Stage 1: Deterministic integrity rules (fast, no LLM call) — catches known bad patterns.
//   Stage 2: LLM review (contextual appropriateness) — catches subtle leakage.
//
// Contact tier does not decide what a recipient may be told (#2159, ADR-049): after the
// filter passes, the gateway's BandSendReview asks the escalation judge's brief. The
// contact-tier rule (contact-data-leak) and the tier × disclosure Stage 2.5 were removed in
// #2194.
//
// Security principle: each stage is an independent boundary. Stage 1 failures
// short-circuit immediately; Stage 2 only runs on clean Stage 1 output.
//
// The secret patterns here are intentionally duplicated from src/skills/sanitize.ts.
// The outbound filter is a separate security boundary — sharing code would couple
// the two boundaries and risk one change silently weakening the other.

import { createHash } from 'node:crypto';

import type { Logger } from '../logger.js';
import { normalizeFragmentText } from './prompt-exfiltration-markers.js';
import type { OutboundJudge, JudgeInput } from './outbound-judge.js';
import { NOTE_TAG } from '../agents/principal-note.js';
import { RECIPIENT_CONTEXT_LEAK_PHRASES } from '../drafting/recipient-block.js';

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
  /** One of the operator's verified, active identities (operator conversations design §8). */
  isOperator?: boolean;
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
  /**
   * True when the principal directed this send. Senders set it for a live principal
   * turn (isLivePrincipalTurn) or when the principal approved the exact action
   * (humanApproved). Principal lineage alone does not count: a woken task composes its
   * content autonomously. Stage 2 reads it together with principalDirective below;
   * absent means not directed.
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
   * Every recipient is the principal or the operator (operator conversations design §8), as the
   * gateway decided it. Treated like `principalIsSoleRecipient` by the internal-content rules and
   * the judge; secrets still block.
   */
  privilegedSoleAudience?: boolean;
}

export interface FilterFinding {
  rule: string;
  detail: string;
  /**
   * Set when the finding records that a check could not run (a stage threw, the judge was
   * unreachable or unparseable), not a judgement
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
  stage?: 'deterministic' | 'llm-review';
}

export interface OutboundContentFilterConfig {
  // Phrases from the system prompt. If any appear in outbound content, it's
  // a signal the agent accidentally echoed its own instructions.
  systemPromptMarkers: string[];
  /** Optional Stage 2 LLM judge. When absent, Stage 2 is a no-op pass. */
  judge?: OutboundJudge;
  /** Optional logger for principal-bypass audit trails on Stage 1 rules. */
  logger?: Logger;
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
  // Generic long hex tokens (32+ hex chars, word-boundary anchored), except a
  // Google calendar ID `c_<hex>@group.calendar.google.com` (#3012) — the
  // calendar agent states those IDs in replies. Same rule as
  // GENERIC_LONG_HEX_PATTERN_SOURCE in secret-patterns.ts; see the reasoning there.
  /(?<![a-zA-Z0-9])[a-f0-9]{32,}(?![a-zA-Z0-9])(?!(?<=(?<![a-zA-Z0-9])c_[a-f0-9]{32,})@group\.calendar\.google\.com(?![\p{L}\p{N}\p{M}.\-．｡。]*[\p{L}\p{N}\p{M}]|[.\-．｡。]+[\p{Extended_Pictographic}\p{S}\p{Regional_Indicator}]|[\p{Extended_Pictographic}\p{S}\p{Regional_Indicator}]+[.\-．｡。]+[\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{S}\p{Regional_Indicator}]))/gu,
];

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
  private logger?: Logger;

  constructor(config: OutboundContentFilterConfig) {
    this.config = config;
    this.judge = config.judge;
    this.logger = config.logger;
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
   */
  async check(input: FilterCheckInput): Promise<FilterResult> {
    // Normalize first to strip invisible Unicode characters that an adversarial
    // LLM could insert to break substring matching (e.g., zero-width spaces
    // between letters). All deterministic checks run on the normalized copy.
    const normalizedContent = normalizeForMatching(input.content);

    // The internal-content rules treat the operator-only audience like the principal alone
    // (operator conversations design §8). Secret patterns ignore both.
    const principalIsSoleRecipient = (input.principalIsSoleRecipient ?? false) || input.privilegedSoleAudience === true;

    // Stage 1: deterministic rules
    const findings: FilterFinding[] = [
      ...this.checkSystemPromptFragmentsIn(normalizedContent, input.promptMarkerSource, principalIsSoleRecipient),
      ...this.checkInternalStructure(normalizedContent, principalIsSoleRecipient),
      ...this.checkSecretPatterns(normalizedContent),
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
   * content, not a FYI notification. Stage 2 still runs; secret-pattern still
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
      privilegedSoleAudience: input.privilegedSoleAudience === true,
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
}
