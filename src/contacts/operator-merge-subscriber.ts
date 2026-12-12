// operator-merge-subscriber.ts — keep the operator reference on the surviving contact when contact
// dedup merges the operator's contact into another (operator conversations design §1).
import type { EventBus } from '../bus/bus.js';
import type { ContactMergedEvent } from '../bus/events.js';
import type { Logger } from '../logger.js';
import type { OperatorLookup } from '../notifications/operator-setting.js';
import { isLinkedOperator } from '../settings/registry.js';
import { describeOperator } from './operator-contact.js';
import { getSetting, setSetting, type SettingsPool } from '../settings/store.js';

/** The settings_history actor for the rewrite. */
const MERGE_ACTOR = 'contact-merge';

export async function handleOperatorMerge(
  deps: { pool: SettingsPool; lookup: Pick<OperatorLookup, 'remember'>; logger: Logger },
  merge: { primaryContactId: string; secondaryContactId: string },
): Promise<void> {
  // Read the setting itself, not the cache: a failed read throws (and the subscriber logs it)
  // rather than reading as "no operator" and leaving the reference on a contact that is gone.
  const stored = await getSetting(deps.pool, 'operator', deps.logger);
  if (!stored || !isLinkedOperator(stored) || stored.contactId !== merge.secondaryContactId) return;
  const setting = { contactId: merge.primaryContactId };
  await setSetting(deps.pool, 'operator', setting, MERGE_ACTOR, deps.logger);
  // Same person: carry their notification address over, so a later failing read still has it. The
  // merge has committed, so the old contact is gone and its identities sit on the survivor: read
  // the address from the survivor, after the setting points at it.
  let email: string | undefined;
  try {
    email = (await describeOperator(deps.pool, setting))?.email ?? undefined;
  } catch (err) {
    // The setting is already saved: still point the cache at the survivor; the next read finds the address.
    deps.logger.warn({ err, to: merge.primaryContactId }, 'operator: could not read the surviving contact\'s address after the merge');
  }
  deps.lookup.remember(setting, email);
  deps.logger.info({ from: merge.secondaryContactId, to: merge.primaryContactId }, 'operator: the operator contact was merged; the setting follows it');
}

export function subscribeOperatorMerge(
  bus: EventBus,
  deps: { pool: SettingsPool; lookup: Pick<OperatorLookup, 'remember'>; logger: Logger },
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
