// operator-identities.ts — the operator's outbound identities (operator conversations design §8).
//
// The outbound gateway reads `identities` (a shared array, mutated in place) to treat a reply to
// the operator alone like one to the principal alone. Only verified, active identities count. A
// failed read empties it, so replies get every check rather than a stale exemption, and schedules
// a retry so the exemption comes back once the database does.
import type { Logger } from '../logger.js';
import type { ContactService } from './contact-service.js';
import type { ChannelIdentity } from './types.js';

export interface OperatorIdentities {
  /** Shared and mutated in place: hand it to the gateway once. */
  readonly identities: ChannelIdentity[];
  refresh(): Promise<void>;
  /** Hook for ContactService's identities-changed callback. */
  onContactIdentitiesChanged(contactId: string): Promise<void>;
}

export function createOperatorIdentities(deps: {
  lookup: { contactId(): Promise<string | undefined> };
  contacts: Pick<ContactService, 'getIdentitiesForContact'>;
  logger: Logger;
  retryMs?: number;
  /** Test seam; production uses an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => void;
}): OperatorIdentities {
  const identities: ChannelIdentity[] = [];
  const retryMs = deps.retryMs ?? 60_000;
  const schedule = deps.schedule ?? ((fn, ms) => { setTimeout(fn, ms).unref(); });
  let generation = 0;
  let retryPending = false;

  async function refresh(): Promise<void> {
    const mine = ++generation;
    try {
      const contactId = await deps.lookup.contactId();
      const next = contactId
        ? (await deps.contacts.getIdentitiesForContact(contactId)).filter((i) => i.verified && i.status === 'active')
        : [];
      // A newer refresh started while this one awaited the database: its result is fresher.
      if (mine !== generation) return;
      identities.length = 0;
      identities.push(...next);
    } catch (err) {
      if (mine === generation) identities.length = 0;
      deps.logger.warn(
        { err, retryMs },
        'operator: could not read the operator\'s identities; replies to the operator get every outbound check until a retry succeeds',
      );
      if (!retryPending) {
        retryPending = true;
        schedule(() => {
          retryPending = false;
          void refresh();
        }, retryMs);
      }
    }
  }

  return {
    identities,
    refresh,
    async onContactIdentitiesChanged(contactId) {
      if (contactId === (await deps.lookup.contactId())) await refresh();
    },
  };
}
