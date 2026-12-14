import type { EventBus } from '../bus/bus.js';
import type { AgentDiscussEvent } from '../bus/events.js';
import { createAgentTask } from '../bus/events.js';
import { SERVES_TASK_ID_KEY } from '../db/task-refs.js';
import type { AgentRegistry } from '../agents/agent-registry.js';
import type { Logger } from '../logger.js';
import { BULLPEN_PENDING_WINDOW_MINUTES, type BullpenService } from '../memory/bullpen.js';
import { BULLPEN_REPLY_RULE } from '../agents/prompts/bullpen-reply-rule.js';
import { THREAD_CREATOR_AGENT_ID_KEY } from './delegation-hint.js';
import {
  ORIGIN_TURN_OWNS_REPLY_KEY,
  parseOriginTurnOwnsReply,
  type OriginTurnOwnsReply,
  type RunningOriginTurnHit,
} from './origin-turn-reply.js';

/**
 * Read-only view of delegations that have not returned. Wired only when late
 * delivery is on, because that is what writes the `running` claim. Absent
 * means the wake cannot tell that the originating turn is still open.
 */
export interface BullpenOriginTurnLookup {
  findRunning(
    targetAgent: string,
    originAgentIds: readonly string[],
  ): Promise<readonly RunningOriginTurnHit[]>;
}

export class BullpenDispatcher {
  constructor(
    private bus: EventBus,
    private logger: Logger,
    private bullpenService: BullpenService,
    /** Participants absent from this registry are not dispatched. (#1898) */
    private agentRegistry: AgentRegistry,
    /** In-flight delegations whose origin turn will answer the principal. (#1917) */
    private originTurnLookup?: BullpenOriginTurnLookup,
  ) {}

  register(): void {
    this.bus.subscribe('agent.discuss', 'dispatch', async (event) => {
      await this.handleDiscuss(event as AgentDiscussEvent);
    });
    this.logger.info('BullpenDispatcher registered');
  }

  /**
   * The task id a wake may carry on its turn (#2969). The turn also gets every other thread
   * pending for the agent injected, and a draft made for one of those would inherit this
   * thread's task. So the id is carried only when this is the agent's one pending thread;
   * otherwise (or if that cannot be checked) drafts link only through an explicit task_id.
   */
  private async taskIdSafeToCarry(
    agentId: string,
    threadId: string,
    taskId: string | null | undefined,
  ): Promise<string | undefined> {
    if (!taskId) return undefined;
    try {
      const pending = await this.bullpenService.getPendingThreadsForAgent(agentId, BULLPEN_PENDING_WINDOW_MINUTES);
      if (pending.some((p) => p.threadId !== threadId)) return undefined;
      return taskId;
    } catch (err) {
      this.logger.warn(
        { err, agentId, threadId },
        'BullpenDispatcher: could not check the agent\'s other pending threads — not carrying the thread\'s task id',
      );
      return undefined;
    }
  }

  private async handleDiscuss(event: AgentDiscussEvent): Promise<void> {
    const { threadId, senderAgentId, mentionedAgentIds } = event.payload;

    // Load the thread from DB to get authoritative participant list and topic.
    // This also serves as cap + existence check, and prevents forged event.payload
    // values (e.g. a rogue agent inflating participants or spoofing topic).
    let threadRecord: Awaited<ReturnType<BullpenService['getThread']>>;
    try {
      threadRecord = await this.bullpenService.getThread(threadId);
    } catch (err) {
      this.logger.error({ err, threadId }, 'BullpenDispatcher: failed to load thread — skipping');
      return;
    }

    if (!threadRecord) {
      this.logger.warn({ threadId }, 'BullpenDispatcher: thread not found for agent.discuss event — skipping');
      return;
    }

    // Validate that the event sender is actually a thread participant.
    if (!threadRecord.thread.participants.includes(senderAgentId)) {
      this.logger.warn({ threadId, senderAgentId }, 'BullpenDispatcher: senderAgentId not in thread participants — skipping');
      return;
    }

    if (threadRecord.thread.messageCount >= 100) {
      this.logger.warn(
        { threadId, messageCount: threadRecord.thread.messageCount },
        'BullpenDispatcher: thread has hit message cap (100) — skipping task creation',
      );
      return;
    }

    const { topic, participants } = threadRecord.thread;
    const threadClosed = event.payload.threadClosed === true;

    // Prefer the originator from the discuss event (fast path — already in memory).
    // Fall back to the originator stored on the thread at creation time: this covers
    // the poll-fallback path where the original agent.discuss publish failed, so the
    // reply event has no originator but the thread row still holds the principal's identity.
    const effectiveOriginator = event.payload.originator ?? threadRecord.thread.originator ?? undefined;

    // Create one agent.task per participant, excluding the sender.
    // Mentioned agents get a reply-expected (open) or act-on-conclusion (closed) prompt;
    // others get FYI. close_after replies with no explicit mentions auto-mention the
    // thread opener in bullpen-reply so consult hand-offs wake the originator.
    const otherParticipants = participants.filter((id) => id !== senderAgentId);
    // A scheduled run is never the turn a running delegation is waiting on, so its post
    // (a relay to the principal, say) must not be suppressed by one (#2822).
    const owners = event.payload.senderChannelId === 'scheduler'
      ? new Map<string, OriginTurnOwnsReply>()
      : await this.originTurnsStillOpen(threadId, senderAgentId, otherParticipants);

    let dispatched = 0;
    let skippedUnregistered = 0;
    for (const agentId of otherParticipants) {
      // A name the registry does not contain must not count as a successful
      // dispatch. The other participants of the same thread still get tasks.
      if (!this.agentRegistry.has(agentId)) {
        skippedUnregistered++;
        this.logger.error(
          { threadId, agentId },
          'BullpenDispatcher: participant is not a registered agent — skipping task',
        );
        continue;
      }

      const isMentioned = mentionedAgentIds.includes(agentId);
      const shouldAct = isMentioned;
      const owner = owners.get(agentId);
      const content = (threadClosed
        ? shouldAct
          ? `Final message in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${senderAgentId} — the thread is now closed. Call bullpen-read to read the full history, act on the conclusion (do not reply in-thread).`
          : `FYI: Final message in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${senderAgentId}. Call bullpen-read to read the full history if needed, but do not reply in-thread.`
        : shouldAct
          ? `You've been mentioned in Bullpen thread "${topic}" (thread_id: ${threadId}) by ${senderAgentId}. Review the injected thread context and reply with bullpen-reply.`
          : `FYI: New activity in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${senderAgentId}. No response required, but reply if you have something to add.`)
        + (owner
          ? ' The turn that delegated this work is still open and will answer the principal. Do not send them a confirmation.'
          : '')
        // An open thread may be replied to, so the wake carries the reply rule (#1959). A
        // closed thread takes no reply, and acting on its conclusion may rightly mean a send.
        + (threadClosed ? '' : `\n\n${BULLPEN_REPLY_RULE}`);

      const servedTaskId = await this.taskIdSafeToCarry(agentId, threadId, threadRecord.thread.taskId);

      try {
        const task = createAgentTask({
          agentId,
          // threadId as conversationId scopes working memory to this thread,
          // so agents accumulate context across multiple activations in the same discussion.
          conversationId: threadId,
          channelId: 'bullpen',
          senderId: senderAgentId,
          content,
          metadata: {
            taskOrigin: 'bullpen',
            threadId,
            mentioned: isMentioned,
            threadClosed,
            // The thread's opener owns the exchange. A send the woken agent makes is a
            // relay on the opener's behalf, and the outbound-context entry it registers
            // is attributed to the opener so the principal's reply routes back to it (#1972).
            [THREAD_CREATOR_AGENT_ID_KEY]: threadRecord.thread.creatorAgentId,
            // Propagate the originator (LINEAGE) so the receiving agent's task carries the
            // original TaskOriginator — this drives the autonomy principal-bypass for `normal`
            // skills at sufficient trust. NOTE (#1126): bullpen is a persisted/async path, so it
            // intentionally does NOT carry the `liveTurn` signal — a bullpen-dispatched specialist
            // is NOT a live principal turn and so correctly CANNOT invoke `elevated` skills. Do
            // not "fix" that by forwarding liveTurn here: it would re-open the self-approval hole.
            ...(effectiveOriginator ? { originator: effectiveOriginator } : {}),
            // The task the thread serves, so drafts made in this wake link to it (#2969).
            ...(servedTaskId ? { [SERVES_TASK_ID_KEY]: servedTaskId } : {}),
            // Set only for the agent whose own delegation to the sender has not
            // returned. The execution layer refuses a human-channel send from
            // that wake; every other participant is unchanged. (#1917)
            ...(owner ? { [ORIGIN_TURN_OWNS_REPLY_KEY]: owner } : {}),
          },
          parentEventId: event.id,
        });
        await this.bus.publish('dispatch', task);
        dispatched++;
        if (owner) {
          this.logger.info(
            {
              agentId,
              threadId,
              delegateEventId: owner.delegateEventId,
              originConversationId: owner.originConversationId,
              originChannelId: owner.originChannelId,
            },
            'BullpenDispatcher: originating turn still open — principal reply stays on that turn (#1917)',
          );
        }
        this.logger.debug(
          { agentId, threadId, mentioned: isMentioned },
          'BullpenDispatcher: created agent.task for participant',
        );
      } catch (err) {
        this.logger.error(
          { err, agentId, threadId },
          'BullpenDispatcher: failed to publish agent.task for participant',
        );
      }
    }

    // Publish failures only. An all-unregistered thread already logged one error
    // per participant; a second "all failed" line would double-count that miss.
    if (dispatched === 0 && otherParticipants.length > skippedUnregistered) {
      this.logger.error(
        { threadId, expected: otherParticipants.length },
        'BullpenDispatcher: all participant task dispatches failed — thread will receive no replies',
      );
    }
  }

  /**
   * Delegations to `senderAgentId` that have not returned, keyed by the agent
   * whose turn is still open. A lookup error fails open: the wake is still
   * dispatched, and a duplicate confirmation is preferable to dropping the
   * thread on a database blip. (#1917)
   */
  private async originTurnsStillOpen(
    threadId: string,
    senderAgentId: string,
    originAgentIds: readonly string[],
  ): Promise<Map<string, OriginTurnOwnsReply>> {
    const owners = new Map<string, OriginTurnOwnsReply>();
    if (!this.originTurnLookup || originAgentIds.length === 0) return owners;
    let hits: readonly RunningOriginTurnHit[];
    try {
      hits = await this.originTurnLookup.findRunning(senderAgentId, originAgentIds);
    } catch (err) {
      this.logger.error(
        { err, threadId, senderAgentId },
        'BullpenDispatcher: origin-turn lookup failed — dispatching without reply ownership stamp',
      );
      return owners;
    }
    if (!Array.isArray(hits)) {
      this.logger.error(
        { threadId, senderAgentId },
        'BullpenDispatcher: origin-turn lookup returned a non-array — dispatching without reply ownership stamp',
      );
      return owners;
    }
    for (const hit of hits) {
      if (typeof hit !== 'object' || hit === null) continue;
      if (owners.has(hit.originAgentId)) continue;
      const parsed = parseOriginTurnOwnsReply(hit);
      if (!parsed) {
        this.logger.warn(
          { threadId, originAgentId: hit.originAgentId },
          'BullpenDispatcher: origin-turn lookup returned an unusable row — not stamping',
        );
        continue;
      }
      owners.set(hit.originAgentId, parsed);
    }
    return owners;
  }
}
