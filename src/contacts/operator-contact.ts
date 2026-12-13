// operator-contact.ts — make the operator a contact (operator conversations design §1, ADR-068).
//
// Setup, the console's Operator page and the boot link for older installs all call
// linkOperatorContact with the name and email someone typed on an authenticated page. The result
// is the contact the `operator` setting references, so "who is the operator?" has one answer.
import type { Logger } from '../logger.js';
import { isLinkedOperator, type OperatorSetting } from '../settings/registry.js';
import type { SettingsQueryable } from '../settings/store.js';
import type { ContactService } from './contact-service.js';

export type LinkOperatorResult =
  | { ok: true; contactId: string; created: boolean }
  | { ok: false; reason: 'is_principal' | 'blocked' | 'inactive_email'; message: string };

export type OperatorLinkContacts = Pick<
  ContactService,
  'resolveByChannelIdentity' | 'getContact' | 'createContact' | 'linkIdentity' | 'verifyIdentity' | 'setTier' | 'getIdentitiesForContact'
>;

/**
 * Find or create the operator's contact from a typed name and email.
 *
 * The address was typed on the authenticated Setup page or console, so it is the operator's own:
 * a new email identity is created verified, an existing unverified one is verified, and an
 * `unknown` contact is raised to `known` so replies to them are not replies to a stranger. A
 * higher tier is left alone (an EA may already be `trusted`). The principal and a blocked contact
 * are refused: the first is "Myself", the second was rejected by the principal.
 */
export async function linkOperatorContact(
  deps: { contacts: OperatorLinkContacts; logger: Logger },
  input: { name: string; email: string },
): Promise<LinkOperatorResult> {
  const { contacts, logger } = deps;
  const email = input.email.trim().toLowerCase();
  const match = await contacts.resolveByChannelIdentity('email', email);

  if (!match) {
    const contact = await contacts.createContact({
      displayName: input.name,
      fallbackDisplayName: email,
      kind: 'person',
      tier: 'known',
      source: 'operator_setup',
      primaryEmail: email,
    });
    await contacts.linkIdentity({ contactId: contact.id, channel: 'email', channelIdentifier: email, source: 'ceo_stated', verified: true });
    logger.info({ contactId: contact.id }, 'operator: created the operator contact');
    return { ok: true, contactId: contact.id, created: true };
  }

  // Decide from the stored row, not the resolver's answer: the resolver strips the principal's
  // standing from an inactive address (a bounced or retired one), so that address would read as
  // an unknown person. Any principal marker refuses; the three are set together for the principal.
  const stored = await contacts.getContact(match.contactId);
  const row = stored ?? { systemRole: match.systemRole, tier: match.tier, kind: match.kind };
  if (row.systemRole === 'principal' || row.tier === 'principal' || row.kind === 'principal') {
    return { ok: false, reason: 'is_principal', message: 'That address is the principal\'s. Choose "Myself" instead.' };
  }
  if (row.tier === 'blocked') {
    return {
      ok: false,
      reason: 'blocked',
      message: 'That address belongs to a blocked contact. Unblock them in Contacts first, or use another address.',
    };
  }

  // The notification address is read from a verified, active identity. An address that is not an
  // active identity (bounced, defunct) cannot become one here, and linking it would leave the
  // operator with no address at all, so refuse before changing anything.
  const identities = await contacts.getIdentitiesForContact(match.contactId);
  const typed = identities.find(
    (i) => i.channel === 'email' && i.channelIdentifier.toLowerCase() === email && i.status === 'active',
  );
  if (!typed) {
    return {
      ok: false,
      reason: 'inactive_email',
      message: 'That address is marked as bounced or defunct on its contact. Use a working address, or reactivate it in Contacts first.',
    };
  }
  if (row.tier === 'unknown') await contacts.setTier(match.contactId, 'known');
  const unverified = typed.verified ? undefined : typed;
  if (unverified) await contacts.verifyIdentity(unverified.id);
  logger.info({ contactId: match.contactId, raisedTier: row.tier === 'unknown', verified: unverified !== undefined }, 'operator: linked an existing contact as the operator');
  return { ok: true, contactId: match.contactId, created: false };
}

/** The registry entries an operator's diagnostics need: the agent and its skill bundle. */
export const OPERATOR_DIAGNOSTICS_ENTRIES: ReadonlyArray<{ kind: 'agent' | 'skill'; name: 'diagnostics' }> = [
  { kind: 'agent', name: 'diagnostics' },
  { kind: 'skill', name: 'diagnostics' },
];

/**
 * Turn on diagnostics when an operator is linked (design §3). Called once per link, not on every
 * boot, so a later deliberate disable sticks. A failure leaves the operator without diagnostics,
 * not without an operator, so it is logged and the other entry is still tried.
 */
export async function enableOperatorDiagnostics(
  enable: (kind: 'agent' | 'skill', name: string) => Promise<unknown>,
  logger: Logger,
): Promise<void> {
  for (const { kind, name } of OPERATOR_DIAGNOSTICS_ENTRIES) {
    try {
      await enable(kind, name);
    } catch (err) {
      logger.error({ err, kind, name }, 'operator: could not enable diagnostics for the operator; enable it under Settings → Skills');
    }
  }
}

/**
 * The boot-time enable: a skill bundle is enabled together with its member tools in one call, as
 * the console's enable does (a bundle disabled earlier left its member rows disabled, and
 * reconcile keeps rows). Throws when the bundle's member list cannot be read, which
 * enableOperatorDiagnostics logs.
 */
export function bootEnableOperatorEntry(deps: {
  bundleMembers: ReadonlyMap<string, string[] | null>;
  enableBundle: (name: string, members: string[]) => Promise<unknown>;
  enableAgent: (name: string) => Promise<unknown>;
}): (kind: 'agent' | 'skill', name: string) => Promise<unknown> {
  return async (kind, name) => {
    if (kind === 'skill') {
      const members = deps.bundleMembers.get(name);
      if (!members) throw new Error(`Cannot enable bundle '${name}': its member tool list cannot be read`);
      return deps.enableBundle(name, members);
    }
    return deps.enableAgent(name);
  };
}

/** What Setup and the console show for the operator: their name and notification address. */
export interface OperatorDescription {
  name: string;
  /** Null when the contact has no verified, active email identity. */
  email: string | null;
}

/**
 * The operator's name and address, from either setting shape. A linked operator is read from the
 * contacts tables directly (one query), so Setup's readers need only the settings connection.
 * Returns null when the linked contact no longer exists.
 */
export async function describeOperator(
  db: SettingsQueryable,
  setting: OperatorSetting,
): Promise<OperatorDescription | null> {
  if (!isLinkedOperator(setting)) return { name: setting.name, email: setting.email };
  const { rows } = await db.query(
    `SELECT c.display_name,
            (SELECT i.channel_identifier FROM contact_channel_identities i
              WHERE i.contact_id = c.id AND i.channel = 'email' AND i.verified AND i.status = 'active'
              ORDER BY i.created_at ASC LIMIT 1) AS email
       FROM contacts c WHERE c.id = $1`,
    [setting.contactId],
  );
  const row = rows[0];
  if (!row) return null;
  return { name: String(row['display_name']), email: typeof row['email'] === 'string' ? row['email'] : null };
}

/** The operator side of Setup and the console: link a typed name and email, then turn on diagnostics. */
export interface OperatorContactPort {
  link(input: { name: string; email: string }): Promise<LinkOperatorResult>;
  enableDiagnostics(): Promise<void>;
}

export function createOperatorContactPort(deps: {
  contacts: OperatorLinkContacts;
  enable: (kind: 'agent' | 'skill', name: string) => Promise<unknown>;
  logger: Logger;
}): OperatorContactPort {
  return {
    link: (input) => linkOperatorContact({ contacts: deps.contacts, logger: deps.logger }, input),
    enableDiagnostics: () => enableOperatorDiagnostics(deps.enable, deps.logger),
  };
}

/** Stands in when no operator port is wired (tests, partial boots): a save fails loudly, never half-links. */
export const UNWIRED_OPERATOR_CONTACTS: OperatorContactPort = {
  link: async () => { throw new Error('operator linking is not wired'); },
  enableDiagnostics: async () => { throw new Error('operator linking is not wired'); },
};
