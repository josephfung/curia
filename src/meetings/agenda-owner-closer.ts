// agenda-owner-closer.ts — a task that ends takes its parked agendas with it (#2918).
//
// An agenda left pending after its owner task finished (onboarding completed in chat, say) would
// preload onto the principal's next unrelated call until it expired, and while another agenda is
// pending it would keep that one from preloading too. This closes them as soon as the task ends.
// The store's owner check (`AgendaStoreOptions.ownerTaskEnded`) is the backstop for an event that
// is missed or fails here: every call start culls them anyway.

import type { EventBus } from '../bus/bus.js';
import type { TaskCompletedEvent, TaskUpdatedEvent } from '../bus/events.js';
import type { Logger } from '../logger.js';
import type { AgendaStore } from './agenda-store.js';

// `failed` is what a resumable task's circuit breaker sets (TaskRepo.failResumableTask); it is
// final too. Keep in step with `ownerTaskEndedVia` in agenda-store.ts.
const ENDED_STATUSES = new Set(['done', 'cancelled', 'failed']);

export interface AgendaOwnerCloserOptions {
  bus: EventBus;
  logger: Logger;
  store: Pick<AgendaStore, 'closeOwnedBy'>;
}

export class AgendaOwnerCloser {
  constructor(private readonly o: AgendaOwnerCloserOptions) {}

  start(): void {
    this.o.bus.subscribe('task.completed', 'system', async (event) => {
      await this.close((event as TaskCompletedEvent).payload.taskId);
    });
    this.o.bus.subscribe('task.updated', 'system', async (event) => {
      const { taskId, newStatus } = (event as TaskUpdatedEvent).payload;
      if (newStatus && ENDED_STATUSES.has(newStatus)) await this.close(taskId);
    });
  }

  private async close(taskId: string): Promise<void> {
    try {
      const closed = await this.o.store.closeOwnedBy(taskId);
      if (closed > 0) this.o.logger.info({ taskId, closed }, 'meeting agendas: closed the agendas of an ended task');
    } catch (err) {
      this.o.logger.error({ err, taskId }, 'meeting agendas: closing the agendas of an ended task failed; the next call start culls them');
      throw err;
    }
  }
}
