// operator-boot-link.ts — link an older install's operator to a contact at boot (operator
// conversations design §1).
//
// Installs set up before the operator was a contact hold `{ name, email }`. Each boot checks once:
// a legacy pair is linked to a contact, the setting is rewritten as `{ contactId }`, and diagnostics
// is turned on. It runs before the registries reconcile, so the diagnostics agent and its bundle's
// tools load on that same boot. After that, there is nothing to do.
import type { Logger } from '../logger.js';
import type { OperatorLookup } from '../notifications/operator-setting.js';
import { isLinkedOperator } from '../settings/registry.js';
import { getSetting, setSetting, type SettingsPool } from '../settings/store.js';
import type { OperatorContactPort } from './operator-contact.js';

/** The settings_history actor for the rewrite. */
const BOOT_LINK_ACTOR = 'boot:operator-link';

export async function linkLegacyOperatorAtBoot(deps: {
  pool: SettingsPool;
  operators: OperatorContactPort;
  lookup: Pick<OperatorLookup, 'remember'>;
  logger: Logger;
}): Promise<'linked' | 'nothing_to_do' | 'refused'> {
  const { pool, operators, lookup, logger } = deps;
  const stored = await getSetting(pool, 'operator', logger);
  if (!stored || isLinkedOperator(stored)) return 'nothing_to_do';

  const linked = await operators.link({ name: stored.name, email: stored.email });
  if (!linked.ok) {
    // Left as it is: notices still reach the stored address, and nobody is treated as the operator.
    logger.error(
      { reason: linked.reason },
      `operator: could not link the operator to a contact at boot (${linked.message}). Change the operator under Settings → System → Operator`,
    );
    return 'refused';
  }
  const setting = { contactId: linked.contactId };
  await setSetting(pool, 'operator', setting, BOOT_LINK_ACTOR, logger);
  lookup.remember(setting, stored.email);
  await operators.enableDiagnostics();
  logger.info({ contactId: linked.contactId, created: linked.created }, 'operator: linked the operator to a contact');
  return 'linked';
}
