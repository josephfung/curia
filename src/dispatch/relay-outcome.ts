/**
 * What became of a relayed outbound.message (#2575).
 *
 * dispatcher-relay publishes an approved reply as outbound.message and the channel adapter sends
 * it through the gateway, which then publishes outbound.delivered, outbound.failed or
 * outbound.blocked with the outbound.message id as parent. The bus awaits every subscriber in
 * turn, so by the time the publish returns, that event has been seen here. This lets
 * approve-action report what actually happened instead of "delivered" for a send Telnyx refused.
 *
 * No event at all means delivery is not confirmed: the send was queued for a channel that is
 * down, held for the digest, or went through a channel that does not use the gateway.
 */

import type { EventBus } from '../bus/bus.js';

export type RelayOutcome =
  | { status: 'delivered' }
  | { status: 'failed'; reason: string }
  | { status: 'blocked' }
  | { status: 'unconfirmed' };

class RelayOutcomeWatcher {
  /** Outcomes for the outbound.message ids a caller is waiting on; anything else is ignored. */
  private readonly expected = new Map<string, RelayOutcome>();

  constructor(bus: EventBus) {
    const record = (parentEventId: string | undefined, outcome: RelayOutcome): void => {
      if (parentEventId === undefined || !this.expected.has(parentEventId)) return;
      // The first outcome wins.
      if (this.expected.get(parentEventId)!.status !== 'unconfirmed') return;
      this.expected.set(parentEventId, outcome);
    };
    bus.subscribe('outbound.delivered', 'dispatch', async (event) => {
      record(event.parentEventId, { status: 'delivered' });
    });
    bus.subscribe('outbound.failed', 'dispatch', async (event) => {
      if (event.type !== 'outbound.failed') return;
      record(event.parentEventId, { status: 'failed', reason: event.payload.reason });
    });
    bus.subscribe('outbound.blocked', 'dispatch', async (event) => {
      record(event.parentEventId, { status: 'blocked' });
    });
  }

  /** Publish an outbound.message and return what the gateway reported for it. */
  async publishAndObserve(outboundEventId: string, publish: () => Promise<void>): Promise<RelayOutcome> {
    this.expected.set(outboundEventId, { status: 'unconfirmed' });
    try {
      await publish();
      return this.expected.get(outboundEventId) ?? { status: 'unconfirmed' };
    } finally {
      this.expected.delete(outboundEventId);
    }
  }
}

// One watcher per bus, subscribed on first use: the bus has no unsubscribe, and the skill that
// needs it only sees the bus through its tool context.
const watchers = new WeakMap<EventBus, RelayOutcomeWatcher>();

/**
 * Publish via `publish` (which must publish the outbound.message with id `outboundEventId` on
 * `bus`) and return the gateway's outcome for it. A throw from `publish` propagates.
 */
export async function publishRelayAndObserve(
  bus: EventBus,
  outboundEventId: string,
  publish: () => Promise<void>,
): Promise<RelayOutcome> {
  let watcher = watchers.get(bus);
  if (!watcher) {
    watcher = new RelayOutcomeWatcher(bus);
    watchers.set(bus, watcher);
  }
  return watcher.publishAndObserve(outboundEventId, publish);
}
