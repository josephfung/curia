import { describe, expect, it, vi } from 'vitest';
import type { EventBus } from '../../../src/bus/bus.js';
import { createTaskCompleted, createTaskUpdated, type BusEvent } from '../../../src/bus/events.js';
import { createSilentLogger } from '../../../src/logger.js';
import { AgendaOwnerCloser } from '../../../src/meetings/agenda-owner-closer.js';

function setup(closeOwnedBy: (taskId: string) => Promise<number> = async () => 1) {
  const handlers = new Map<string, (event: BusEvent) => Promise<void>>();
  const bus = {
    subscribe: vi.fn((type: string, _layer: string, handler: (event: BusEvent) => Promise<void>) => {
      handlers.set(type, handler);
    }),
  } as unknown as EventBus;
  const store = { closeOwnedBy: vi.fn(closeOwnedBy) };
  new AgendaOwnerCloser({ bus, logger: createSilentLogger(), store }).start();
  const deliver = (event: BusEvent) => handlers.get(event.type)!(event);
  return { store, deliver };
}

describe('AgendaOwnerCloser (#2918)', () => {
  it('closes the agendas of a task that completes, is cancelled or fails, and of no other update', async () => {
    const t = setup();
    await t.deliver(createTaskCompleted({ taskId: 'done-task', agentId: null }));
    await t.deliver(createTaskUpdated({ taskId: 'cancelled-task', previousStatus: 'waiting', newStatus: 'cancelled', agentId: null }));
    await t.deliver(createTaskUpdated({ taskId: 'failed-task', previousStatus: 'waiting', newStatus: 'failed', agentId: null }));
    await t.deliver(createTaskUpdated({ taskId: 'still-open', previousStatus: 'open', newStatus: 'waiting', agentId: null }));
    await t.deliver(createTaskUpdated({ taskId: 'noted', previousStatus: 'open', progressNote: 'note', agentId: null }));

    expect(t.store.closeOwnedBy.mock.calls.map(([id]) => id)).toEqual(['done-task', 'cancelled-task', 'failed-task']);
  });

  it('rethrows a failed close, so the bus logs it as a subscriber error', async () => {
    const t = setup(async () => { throw new Error('db down'); });
    await expect(t.deliver(createTaskCompleted({ taskId: 'done-task', agentId: null }))).rejects.toThrow('db down');
  });
});
