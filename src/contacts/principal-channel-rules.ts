// principal-channel-rules.ts — per-channel contribution contract for principal
// identity matching, the principal-only send carve-out, and outbound recipient projection.
//
// Channels own comparator + send-skill recipient parsing + request→identifier
// projection; the central registry (principal-channel-registry.ts) is the single
// auditable list of contributions. Default is fail-closed: omit `carveoutSkill`
// / `carveoutSkills` and the skill gets no carve-out; return null from
// `extractRecipients` and the gateway treats the request as having no
// principal-eligible recipients.

/**
 * One projected recipient identifier from an outbound send request, plus whether
 * that identifier may ever match the principal (group/conversation ids are false).
 */
export interface ProjectedRecipient {
  identifier: string;
  principalEligible: boolean;
}

/**
 * Minimal message shape for async recipient resolvers (email-reply). Kept here
 * so the contacts layer does not import the Nylas client / outbound gateway.
 */
export interface SkillRecipientMessage {
  from: Array<{ email?: string }>;
  to?: Array<{ email?: string }>;
  cc?: Array<{ email?: string }>;
}

/** Runtime deps for `CarveoutSkillSpec.resolveRecipients`. */
export interface SkillRecipientResolveDeps {
  /**
   * Fetch the original message. `accountId` is the mailbox from
   * `emailAccountIdFromInput` — forward it unchanged so Gate C and the
   * handler share one `getEmailMessage` snapshot (#1832). Omit it for the
   * primary account.
   */
  fetchMessage?: (messageId: string, accountId?: string) => Promise<SkillRecipientMessage>;
  /** Every owned mailbox — excluded from email-reply reply-all CC. */
  selfEmails?: readonly string[];
}

/**
 * One skill opted into Gate C's principal-only carve-out (and, when
 * `resolveRecipients` is set, into pre-gate recipient resolution).
 */
export interface CarveoutSkillSpec {
  readonly skillName: string;
  /**
   * Parse recipient identifiers from skill input. Returns null when the input
   * contains unmodeled recipient keys (fail closed).
   */
  parseRecipients(input: Record<string, unknown>): string[] | null;
  /**
   * Optional async resolver for skills whose recipients are not literal inputs
   * (e.g. email-reply). Returns null when resolution fails (fail closed).
   */
  resolveRecipients?(
    input: Record<string, unknown>,
    deps: SkillRecipientResolveDeps,
  ): Promise<string[] | null>;
}

/**
 * Channel contribution for principal-identity checks, outbound recipient
 * projection, and optional principal-only send carve-out (Gates A/B, #2337).
 *
 * - `identifiersEqual` — how this channel compares a candidate identifier to a
 *   stored verified identity (email folds case; Signal/Slack are exact).
 * - `extractRecipients` — maps this channel's outbound request wire-shape onto
 *   recipient identifiers for principal tagging. Returns null when the request
 *   is not this channel's shape (fail closed).
 * - `carveoutSkill` — explicit opt-in. Absent ⇒ the skill never counts as a send
 *   to the principal alone, so Gates A and B always apply to it (comparator +
 *   projector may still exist for the outbound gateway without a send-skill
 *   carve-out). The name dates from the contact-tier Gate C (removed in #2194),
 *   which also honoured it.
 */
export interface PrincipalChannelRules {
  /** Stable channel id: 'email' | 'signal' | 'slack' | … */
  readonly channel: string;
  /** True when `a` and `b` refer to the same identity on this channel. */
  identifiersEqual(a: string, b: string): boolean;
  /**
   * Project an outbound send request onto recipient identifiers.
   * Returns null when `request` is not this channel's wire shape (fail closed —
   * the gateway yields an empty recipient set / no principal carve-out).
   */
  extractRecipients(request: unknown): ProjectedRecipient[] | null;
  /**
   * When set, `skillName` is opted into the principal-only send carve-out (a send
   * to the principal alone skips Gates A and B, #2337, and the cross-turn backstop)
   * and `parseRecipients` fully models that skill's recipient-shaped input.
   * Returns null when the input contains unmodeled recipient keys (fail closed).
   *
   * Prefer this singular field when the channel has one send skill. Use
   * `carveoutSkills` for additional skills (email-reply) on the same channel.
   */
  readonly carveoutSkill?: CarveoutSkillSpec;
  /**
   * Additional carve-out opt-in skills for this channel (beyond `carveoutSkill`).
   * Skill names must be unique across the whole registry.
   */
  readonly carveoutSkills?: readonly CarveoutSkillSpec[];
}
