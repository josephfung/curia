// new-address-nudge.ts — whether Curia's first email to the principal needs a spam warning (#2887).
// Pure: no I/O.
//
// Curia's own mailbox is usually brand new. When it sits on a consumer domain (gmail.com and the
// like), or on a domain other than the principal's, its first email is likely to land in spam, so
// the conversation warns the principal and asks them to add Curia to their contacts. An address on
// the principal's own organisation domain needs no warning.
import { isNonOrgDomain } from '../contacts/non-org-domains.js';
import { domainOf, normaliseAddress } from './deep-dive/summary-util.js';

export function needsNewAddressNudge(curiaAddresses: readonly string[], principalAddresses: readonly string[]): boolean {
  const principalDomains = new Set(principalAddresses.map((a) => domainOf(normaliseAddress(a))).filter((d) => d !== ''));
  return curiaAddresses
    .map((a) => domainOf(normaliseAddress(a)))
    .filter((d) => d !== '')
    // With no principal address known, only a consumer domain is known to need it.
    .some((d) => isNonOrgDomain(d) || (principalDomains.size > 0 && !principalDomains.has(d)));
}
