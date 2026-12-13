// principal-recipient.ts — structural principal recipient checks.
//
// Determines whether an outbound recipient matches the principal's verified channel
// identities. Used by the outbound content filter, the outbound gateway, and the
// execution layer's principal-only send carve-out (issues #1301, #2337). Never uses
// display name, role, or unverified identifiers.
//
// Channel-specific compare/parse/carve-out opt-in lives on each channel's
// `principal-rules.ts` and is listed in `principal-channel-registry.ts` (the
// single auditable carve-out opt-in surface). This file stays channel-agnostic.

import type { ChannelIdentity } from './types.js';
import {
  GATE_C_PRINCIPAL_CARVEOUT_SKILLS,
  findCarveoutSkill,
  findPrincipalChannelRules,
} from './principal-channel-registry.js';

export { GATE_C_PRINCIPAL_CARVEOUT_SKILLS };

export interface TaggedRecipient {
  identifier: string;
  isPrincipal: boolean;
}

/**
 * Whether `identifier` matches a verified principal identity on `channel`.
 * Comparison rules come from the channel's registered contribution; unknown
 * channels fail closed (false).
 */
export function isPrincipalIdentity(
  channel: string,
  identifier: string | undefined | null,
  principalIdentities: readonly ChannelIdentity[],
): boolean {
  // The phone app has no stored address. A web send is only ever to the principal,
  // including a deployment that has no other channel identity yet (#2341).
  if (channel === 'web') return identifier === 'principal';
  if (!identifier || principalIdentities.length === 0) return false;
  const rules = findPrincipalChannelRules(channel);
  if (!rules) return false;
  return principalIdentities.some(
    (id) => id.channel === channel && rules.identifiersEqual(id.channelIdentifier, identifier),
  );
}

/**
 * True only when the principal is the only person receiving the send: at least one
 * recipient, and every recipient is a verified principal identity. Two of the
 * principal's own addresses (work + personal) still count as sole (#2312).
 */
export function computePrincipalIsSoleRecipient(recipients: readonly TaggedRecipient[]): boolean {
  return recipients.length > 0 && recipients.every((r) => r.isPrincipal);
}

/**
 * Resolve whether a skill invocation's recipient set is exclusively the principal,
 * using verified channel identities. Returns false when recipients cannot be
 * determined from the input (e.g. email-reply without a prior resolve) or when the
 * skill/input shape is not fully understood (fail closed).
 *
 * When `resolvedRecipients` is passed (including `null` for a failed resolve), that
 * list is used instead of `parseRecipients`. `null` fails closed.
 *
 * Fail-closed: only skills listed via `carveoutSkill` / `carveoutSkills` on a
 * registered channel contribution (see `GATE_C_PRINCIPAL_CARVEOUT_SKILLS`) can
 * receive the carve-out.
 */
export function resolvePrincipalIsSoleRecipientFromSkillInput(
  toolName: string,
  input: Record<string, unknown>,
  principalIdentities: readonly ChannelIdentity[],
  resolvedRecipients?: readonly string[] | null,
): boolean {
  if (principalIdentities.length === 0) return false;
  // Explicit allowlist check keeps the fail-closed default auditable in one Set.
  if (!GATE_C_PRINCIPAL_CARVEOUT_SKILLS.has(toolName)) return false;

  const found = findCarveoutSkill(toolName);
  if (!found) return false;

  const recipients = resolvedRecipients !== undefined
    ? resolvedRecipients
    : found.carveout.parseRecipients(input);
  if (recipients === null) return false;

  const tagged = recipients.map((identifier) => ({
    identifier,
    isPrincipal: isPrincipalIdentity(found.rules.channel, identifier, principalIdentities),
  }));
  return computePrincipalIsSoleRecipient(tagged);
}

/**
 * Whether an identifier is one of the operator's verified, active identities on that channel
 * (operator conversations design §8). Never on `web`: the phone app is the principal's.
 */
export function isOperatorIdentity(
  channel: string,
  identifier: string | undefined | null,
  operatorIdentities: readonly ChannelIdentity[],
): boolean {
  if (channel === 'web' || !identifier || operatorIdentities.length === 0) return false;
  const rules = findPrincipalChannelRules(channel);
  if (!rules) return false;
  return operatorIdentities.some(
    (id) => id.channel === channel && id.verified && id.status === 'active'
      && rules.identifiersEqual(id.channelIdentifier, identifier),
  );
}

/**
 * True when every recipient is the principal or the operator, and there is at least one: the
 * private audience the content filter, judge, band review and redactor treat like the principal
 * alone (operator conversations design §8). Not a principal-alone signal: autonomy and the
 * principal carve-outs keep using computePrincipalIsSoleRecipient.
 */
export function computePrivilegedSoleAudience(
  recipients: readonly { isPrincipal: boolean; isOperator?: boolean }[],
): boolean {
  return recipients.length > 0 && recipients.every((r) => r.isPrincipal || r.isOperator === true);
}
