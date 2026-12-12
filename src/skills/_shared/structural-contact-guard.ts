// structural-contact-guard.ts — the one rule every agent skill that changes a contact's
// addresses applies first (#2041): a structural contact's addresses are not an agent's
// to change.
//
// The principal's verified identities are trusted as the principal by Gate C and by the
// "principal" send alias. An address an agent could add to the principal, move onto
// them with a merge, re-activate or remove would let it impersonate the principal or
// cut them off. Agent and system contacts are fixed parts of the topology. The
// principal manages their own addresses in the console, whose HTTP routes do not go
// through these skills.
//
// Used by contact-link-identity, contact-merge (the primary; ContactService already
// refuses a structural secondary), contact-unlink-identity and
// contact-set-identity-status.
//
// The operator's contact is locked the same way (operator conversations, maintainer decision
// 2026-12-12): its verified addresses are recognized as the operator, who gets diagnostics and
// private outbound treatment, so an address an agent added there would hand both to whoever owns
// it. The operator's addresses are managed in the console. contactAddressRefusal applies both.

import { isStructuralContact } from '../../contacts/contact-service.js';
import type { ContactService } from '../../contacts/contact-service.js';
import type { Contact } from '../../contacts/types.js';
import type { Logger } from '../../logger.js';

/**
 * The agent-facing refusal when `contact` is structural (isStructuralContact: a system
 * role, kind principal or agent, or tier principal), or null when it is not. `outcome`
 * says what did not happen, e.g. "Nothing was changed.".
 *
 * The message never names a contact ID. The log never carries the principal's: their
 * contact ID stays out of the model's context (spec 09), and a row that only looks like
 * the principal (kind or tier principal) is treated the same way.
 */
export function structuralContactRefusal(
  contact: Contact,
  outcome: string,
  log: Logger,
  skill: string,
): string | null {
  if (!isStructuralContact(contact)) return null;
  if (contact.systemRole === 'principal') {
    log.info({ skill }, `${skill}: refused — principal addresses are not agent-managed (#2041)`);
    return `The principal's addresses are managed by the principal, in the console. ${outcome}`;
  }
  const principalLike = contact.kind === 'principal' || contact.tier === 'principal';
  log.info(
    {
      skill,
      ...(principalLike ? {} : { contactId: contact.id }),
      systemRole: contact.systemRole,
      kind: contact.kind,
    },
    `${skill}: refused — system contact addresses are not agent-managed (#2041)`,
  );
  return `This is a system contact; its addresses are not managed by agents. ${outcome}`;
}

/**
 * structuralContactRefusal, then the operator lock: the refusal when `contact` is structural or
 * is the operator's contact, or null. Fails closed: when the operator setting cannot be read, it
 * refuses (the agent can try again).
 */
export async function contactAddressRefusal(
  contacts: Pick<ContactService, 'isOperatorContact'>,
  contact: Contact,
  outcome: string,
  log: Logger,
  skill: string,
): Promise<string | null> {
  const structural = structuralContactRefusal(contact, outcome, log, skill);
  if (structural) return structural;
  let isOperator: boolean;
  try {
    isOperator = await contacts.isOperatorContact(contact.id);
  } catch (err) {
    log.error({ err, skill }, `${skill}: refused — could not read the operator setting`);
    return `Could not check whether this is the operator's contact. ${outcome} Try again.`;
  }
  if (!isOperator) return null;
  log.info({ skill, contactId: contact.id }, `${skill}: refused — the operator's addresses are not agent-managed`);
  return `This is the operator's contact; its addresses are managed in the console. ${outcome}`;
}
