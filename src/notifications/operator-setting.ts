// operator-setting.ts — who the operator is, and their address for notification routing
// (#2710, ADR-068).
//
// Kept apart from ./recipients.ts so the outbound gateway can resolve an audience without
// importing the settings store: the store is admin-only (ADR-067), and the gateway is on every
// send path. This is the one place that couples notification routing to the `operator` key.
import type { ChannelIdentity } from '../contacts/types.js';
import type { Logger } from '../logger.js';
import { getSetting, type SettingsQueryable } from '../settings/store.js';
import { isLinkedOperator, type OperatorSetting } from '../settings/registry.js';

/** The operator, kept current against a failing database. */
export interface OperatorLookup {
  /**
   * The operator's contact id, or undefined when there is none, the setting is still in the
   * legacy shape, or it cannot be read. Cached: read on every inbound turn. Fails closed — an
   * unreadable setting is "no operator", never the last one. Never throws.
   */
  contactId(): Promise<string | undefined>;
  /**
   * The operator's notification address: undefined when there is no operator, null when there is
   * one with no deliverable address (their last verified email was retired). Never throws.
   */
  email(): Promise<string | null | undefined>;
  /**
   * Record a value just written, without reading the database. The console, Setup, the boot
   * link and the merge subscriber call this after a write so a later failing read cannot answer
   * with the previous operator — an EA who left must not keep receiving `database_unavailable`,
   * or keep being recognized as the operator. Pass the linked contact's address as `email` when
   * the caller has it (a link from a typed name and email); without it, a link to the same contact
   * keeps the last address and a link to a different one forgets it.
   */
  remember(setting: OperatorSetting | null, email?: string): void;
}

type EmailContacts = { getIdentitiesForContact(contactId: string): Promise<ChannelIdentity[]> };

/** The first verified, active email identity: the address a linked operator is reached at. */
function verifiedEmail(identities: readonly ChannelIdentity[]): string | null {
  return identities.find((i) => i.channel === 'email' && i.verified && i.status === 'active')?.channelIdentifier ?? null;
}

/**
 * A reader for the `operator` setting, cached against a failing database.
 *
 * The notice that most needs the address is `database_unavailable`, and that is exactly when the
 * settings read fails. So the address is kept: a failed read answers with it, which is the
 * operator the install had a moment ago rather than the wrong person. `remember` keeps it current
 * on every write, so the cache only ages while nothing changes.
 *
 * Before the first successful read there is nothing to answer with, and the notice falls back to
 * the principal as it would on an install with no operator — so that read is logged at error
 * level: it means a notice may be going to the wrong person while the database is down.
 *
 * The contact id is a different trade: it decides whether a sender is treated as the operator,
 * so it is read once and then served from memory, and an unreadable setting answers "none".
 */
export function createOperatorLookup(
  db: SettingsQueryable,
  contacts: EmailContacts,
  logger: Pick<Logger, 'warn'> & Pick<Logger, 'error'>,
): OperatorLookup {
  /** The setting as last read or remembered; `undefined` until one of those happens. */
  let setting: OperatorSetting | null | undefined;
  let lastKnownEmail: string | null | undefined;
  /** Whether any address read has succeeded, so `undefined` means "no operator" rather than "unknown". */
  let everReadEmail = false;
  /** Bumped by `remember`, so a read that started before a save or clear cannot overwrite it. */
  let revision = 0;

  async function readSetting(): Promise<OperatorSetting | null> {
    return (await getSetting(db, 'operator', logger)) ?? null;
  }

  async function emailFor(value: OperatorSetting | null): Promise<string | null | undefined> {
    if (value === null) return undefined;
    if (!isLinkedOperator(value)) return value.email;
    return verifiedEmail(await contacts.getIdentitiesForContact(value.contactId));
  }

  return {
    async contactId() {
      if (setting === undefined) {
        const startRevision = revision;
        try {
          const read = await readSetting();
          if (startRevision === revision) setting = read;
        } catch (err) {
          logger.warn({ err }, 'operator: could not read the operator setting — treating this turn as not from the operator');
          return undefined;
        }
      }
      return setting && isLinkedOperator(setting) ? setting.contactId : undefined;
    },
    async email() {
      const startRevision = revision;
      try {
        const read = await readSetting();
        const address = await emailFor(read);
        // A save or clear landed while this read was in flight: it is newer, keep it.
        if (startRevision !== revision) return lastKnownEmail;
        setting = read;
        lastKnownEmail = address;
        everReadEmail = true;
        return lastKnownEmail;
      } catch (err) {
        if (everReadEmail) {
          logger.warn(
            { err, hasOperator: lastKnownEmail !== undefined },
            'notifications: could not read the operator setting — using the last address read',
          );
        } else {
          // No read has ever succeeded, so we cannot tell whether an operator exists: an
          // operator-routed notice will fall back to the principal, which may be the wrong person.
          logger.error(
            { err },
            'notifications: the operator setting has never been read and cannot be now — operator notices fall back to the principal',
          );
        }
        return lastKnownEmail;
      }
    },
    remember(value, email) {
      revision += 1;
      const previous = setting;
      setting = value;
      if (value === null) {
        lastKnownEmail = undefined;
        everReadEmail = true;
      } else if (!isLinkedOperator(value)) {
        lastKnownEmail = value.email;
        everReadEmail = true;
      } else if (email !== undefined) {
        lastKnownEmail = email;
        everReadEmail = true;
      } else if (!(previous && isLinkedOperator(previous) && previous.contactId === value.contactId)) {
        // A different person and no address yet: the next email() reads it. Until then a failing
        // read must not dial the previous operator.
        lastKnownEmail = undefined;
        everReadEmail = false;
      }
    },
  };
}
