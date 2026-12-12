// operator-merge-subscriber.ts — keep the operator reference on the surviving contact when contact
// dedup merges the operator's contact into another (operator conversations design §1).
import type { EventBus } from '../bus/bus.js';
import type { ContactMergedEvent } from '../bus/events.js';
import type { Logger } from '../logger.js';
import type { OperatorLookup } from '../notifications/operator-setting.js';
import { setSetting, type SettingsPool } from '../settings/store.js';

/** The settings_history actor for the rewrite. */
const MERGE_ACTOR = 'contact-merge';

export async function handleOperatorMerge(
  deps: { pool: SettingsPool; lookup: Pick<OperatorLookup, 'contactId' | 'remember'>; logger: Logger },
  merge: { primaryContactId: string; secondaryContactId: string },
): Promise<void> {
  const operatorId = await deps.lookup.contactId();
  if (operatorId === undefined || operatorId !== merge.secondaryContactId) return;
  const setting = { contactId: merge.primaryContactId };
  await setSetting(deps.pool, 'operator', setting, MERGE_ACTOR, deps.logger);
  // Same person, so the cached address stays.
  deps.lookup.remember(setting);
  deps.logger.info({ from: merge.secondaryContactId, to: merge.primaryContactId }, 'operator: the operator contact was merged; the setting follows it');
}

export function subscribeOperatorMerge(
  bus: EventBus,
  deps: { pool: SettingsPool; lookup: Pick<OperatorLookup, 'contactId' | 'remember'>; logger: Logger },
): void {
  bus.subscribe('contact.merged', 'system', async (event) => {
    const { primaryContactId, secondaryContactId } = (event as ContactMergedEvent).payload;
    try {
      await handleOperatorMerge(deps, { primaryContactId, secondaryContactId });
    } catch (err) {
      deps.logger.error(
        { err, primaryContactId, secondaryContactId },
        'operator: the operator contact was merged but the setting could not follow it; set the operator again under Settings → System → Operator',
      );
    }
  });
}
