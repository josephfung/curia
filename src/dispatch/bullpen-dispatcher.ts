import type { EventBus } from '../bus/bus.js';
import type { AgentDiscussEvent } from '../bus/events.js';
import { createAgentTask } from '../bus/events.js';
import { SERVES_TASK_ID_KEY } from '../db/task-refs.js';
import type { AgentRegistry } from '../agents/agent-registry.js';
import type { Logger } from '../logger.js';
import type { TaskOriginator } from '../contacts/types.js';
import { isOutsiderOriginated, hasUnauthenticatedPrincipalLineage } from '../contacts/principal.js';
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

/**
 * How long posts queued behind a running wake wait for it to end. After this they are
 * delivered anyway, overlapping a turn that never ended (ADR-053 §6 waits as long). (#3009)
 */
export const BULLPEN_WAKE_WAIT_MAX_MS = 20 * 60_000;

/** Shown on a follow-up wake. The turn it waited for may have seen the posts on a refreshed model call. */
export const BULLPEN_FOLLOW_UP_NOTE =
  'More posts arrived on this thread while your previous turn on it was running. That turn may '
  + 'already have acted on them: check what it did before acting, and do not repeat what it completed.';

type ThreadRecord = NonNullable<Awaited<ReturnType<BullpenService['getThread']>>>;

/** One wake for one participant of one thread. */
interface ParticipantWake {
  agentId: string;
  threadId: string;
  threadRecord: ThreadRecord;
  /** Senders of the posts this wake covers, oldest first. */
  senderAgentIds: readonly string[];
  mentioned: boolean;
  threadClosed: boolean;
  originator: TaskOriginator | undefined;
  owner: OriginTurnOwnsReply | undefined;
  parentEventId: string;
  followUp: boolean;
}

/** Posts that arrived while a wake for the same agent and thread was running, merged. */
interface QueuedPosts {
  threadRecord: ThreadRecord;
  senderAgentIds: string[];
  /** A scheduled run's post is never awaited by an origin turn, so it blocks the stamp (#2822). */
  hasSchedulerPost: boolean;
  mentioned: boolean;
  threadClosed: boolean;
  /** The originator the first post's event itself carried (no thread fallback applied). */
  originator: TaskOriginator | undefined;
  /** The thread's stored originator, used only when no post in the batch carried one. */
  threadOriginator: TaskOriginator | undefined;
  /** The batch's posts had differing originators (or one had none): the wake gets no standing. */
  originatorMixed: boolean;
  /** The first restricted (outsider or unauthenticated-principal) effective originator among the posts. */
  restricted: TaskOriginator | undefined;
  /** The first effective originator with unauthenticated-principal lineage, whose sender-only restriction a merge must keep. */
  unauthPrincipal: TaskOriginator | undefined;
  /** The first effective originator that is an outsider's. */
  outsider: TaskOriginator | undefined;
  /** Restricted originators of more than one contact were merged: none of their contact scopes may be lent to the rest. */
  restrictedContactsDiffer: boolean;
  parentEventId: string;
  postCount: number;
}

/**
 * The originator a merged wake carries. A mixed batch keeps every restriction and grants
 * nothing, whatever the post order: no `operator` or `authenticated` flag survives (a grant one
 * post held would run the others' requests), and an unauthenticated-principal lineage wins over
 * an outsider's so sender-only replies still apply. With no restricted post the batch gets an
 * explicit standing-less `agent` originator, not none: an absent originator falls back to the
 * thread's stored one on the next dispatch (a bullpen-reply forwards it as absent).
 */
function mergedOriginator(q: QueuedPosts): TaskOriginator | undefined {
  if (!q.originatorMixed) return q.originator ?? q.threadOriginator;
  const outsider = q.outsider;
  if (outsider && q.unauthPrincipal) {
    // Both kinds in one batch: keep the outsider's originator (digest refusal, relay budget,
    // its own tier, no principal identity) and mark the unauthenticated principal's lineage on
    // it, so sender-only replies and verified-channel approvals still apply. Never the
    // principal's originator, which would lend an outsider's post principal standing.
    const merged: TaskOriginator = {
      ...outsider,
      contactId: '',
      authenticated: false,
      ladderedFrom: 'principal',
    };
    delete merged.operator;
    return merged;
  }
  const base = q.unauthPrincipal ?? q.restricted;
  if (!base) {
    return {
      contactId: '',
      systemRole: 'agent',
      channel: 'bullpen',
      initiatedAt: new Date().toISOString(),
      tier: null,
      authenticated: false,
    };
  }
  // Restrictions of different contacts: no contact ID, which matches no outbound-context entry
  // (outsiderOriginatorContactId returns '').
  const merged: TaskOriginator = {
    ...base,
    authenticated: false,
    ...(q.restrictedContactsDiffer ? { contactId: '' } : {}),
  };
  delete merged.operator;
  return merged;
}

/** An originator whose wake runs under restrictions a merge must not remove. */
function isRestricted(originator: TaskOriginator): boolean {
  const metadata = { originator };
  return isOutsiderOriginated(metadata) || hasUnauthenticatedPrincipalLineage(metadata);
}

/** Same standing: compares the fields the autonomy and trust gates read. Two absent originators match. */
function sameLineage(a: TaskOriginator | undefined, b: TaskOriginator | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.contactId === b.contactId
    && a.systemRole === b.systemRole
    && (a.tier ?? null) === (b.tier ?? null)
    && (a.authenticated ?? false) === (b.authenticated ?? false)
    && (a.operator ?? false) === (b.operator ?? false);
}

interface RunningWake {
  startedAt: number;
  queued?: QueuedPosts;
  failOpenTimer?: ReturnType<typeof setTimeout>;
}

export class BullpenDispatcher {
  /**
   * One running wake per (agent, thread) (#3009). Two posts seconds apart used to start two
   * turns on the same work, and each undid the other's. Posts arriving meanwhile are merged
   * into one follow-up wake when it ends. In-process only, like turn lanes (ADR-053).
   */
  private runningWakes = new Map<string, RunningWake>();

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

    const { participants } = threadRecord.thread;
    const threadClosed = event.payload.threadClosed === true;
    const fromScheduler = event.payload.senderChannelId === 'scheduler';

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
    const owners = fromScheduler
      ? new Map<string, OriginTurnOwnsReply>()
      : await this.originTurnsStillOpen(threadId, senderAgentId, otherParticipants);

    let dispatched = 0;
    let queued = 0;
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
      const key = wakeKey(agentId, threadId);
      const running = this.runningWakes.get(key);
      if (running) {
        // No await between the lookup above and this merge, so a wake ending meanwhile
        // cannot miss the post.
        this.queueBehind(key, running, {
          threadRecord,
          senderAgentId,
          fromScheduler,
          mentioned: isMentioned,
          threadClosed,
          originator: event.payload.originator ?? undefined,
          threadOriginator: threadRecord.thread.originator ?? undefined,
          parentEventId: event.id,
        });
        queued++;
        this.logger.info(
          { agentId, threadId, queuedPosts: running.queued?.postCount },
          'BullpenDispatcher: a wake for this agent and thread is running — post queued for one follow-up wake (#3009)',
        );
        continue;
      }

      const published = await this.runWake(key, async () => ({
        agentId,
        threadId,
        threadRecord,
        senderAgentIds: [senderAgentId],
        mentioned: isMentioned,
        threadClosed,
        originator: effectiveOriginator,
        owner: owners.get(agentId),
        parentEventId: event.id,
        followUp: false,
      }));
      if (published) dispatched++;
    }

    // Publish failures only. An all-unregistered thread already logged one error
    // per participant; a second "all failed" line would double-count that miss.
    // A queued post is delivered by its follow-up wake, so it is not a failure.
    if (dispatched === 0 && queued === 0 && otherParticipants.length > skippedUnregistered) {
      this.logger.error(
        { threadId, expected: otherParticipants.length },
        'BullpenDispatcher: all participant task dispatches failed — thread will receive no replies',
      );
    }
  }

  /**
   * Claim the (agent, thread) slot, publish the wake `prepare` returns, and release the slot
   * when the turn ends. The claim happens before the first await. bus.publish resolves when
   * the woken turn has finished, including when it threw. Returns whether a task was published.
   */
  private async runWake(key: string, prepare: () => Promise<ParticipantWake>): Promise<boolean> {
    const slot: RunningWake = { startedAt: Date.now() };
    this.runningWakes.set(key, slot);
    try {
      return await this.publishWake(await prepare());
    } finally {
      this.wakeEnded(key, slot);
    }
  }

  private queueBehind(
    key: string,
    slot: RunningWake,
    post: {
      threadRecord: ThreadRecord;
      senderAgentId: string;
      fromScheduler: boolean;
      mentioned: boolean;
      threadClosed: boolean;
      originator: TaskOriginator | undefined;
      threadOriginator: TaskOriginator | undefined;
      parentEventId: string;
    },
  ): void {
    const q = slot.queued ??= {
      threadRecord: post.threadRecord,
      senderAgentIds: [],
      hasSchedulerPost: false,
      mentioned: false,
      threadClosed: false,
      originator: undefined,
      threadOriginator: post.threadOriginator,
      originatorMixed: false,
      restricted: undefined,
      unauthPrincipal: undefined,
      outsider: undefined,
      restrictedContactsDiffer: false,
      parentEventId: post.parentEventId,
      postCount: 0,
    };
    q.threadRecord = post.threadRecord;
    q.parentEventId = post.parentEventId;
    // Fail closed: the merged wake carries an originator only when every post in the batch
    // supplied the same one, compared before the thread fallback so a post with none counts as a
    // different lineage (a principal-originated reply cannot lend its standing to it). A mixed
    // batch keeps an outsider's originator, so no merge removes an outsider's restrictions.
    if (q.postCount === 0) q.originator = post.originator;
    else if (!q.originatorMixed && !sameLineage(q.originator, post.originator)) {
      q.originatorMixed = true;
    }
    const effective = post.originator ?? post.threadOriginator;
    if (effective && isRestricted(effective)) {
      if (!q.restricted) q.restricted = effective;
      else if (q.restricted.contactId !== effective.contactId) q.restrictedContactsDiffer = true;
      if (!q.unauthPrincipal && hasUnauthenticatedPrincipalLineage({ originator: effective })) {
        q.unauthPrincipal = effective;
      }
      if (!q.outsider && isOutsiderOriginated({ originator: effective })) q.outsider = effective;
    }
    if (!q.senderAgentIds.includes(post.senderAgentId)) q.senderAgentIds.push(post.senderAgentId);
    q.hasSchedulerPost ||= post.fromScheduler;
    // The strongest ask wins: a mention is not lost to a later FYI, and a closing post
    // still has its opener act on the conclusion.
    q.mentioned ||= post.mentioned;
    q.threadClosed ||= post.threadClosed;
    q.postCount++;

    if (!slot.failOpenTimer) {
      const delay = Math.max(0, slot.startedAt + BULLPEN_WAKE_WAIT_MAX_MS - Date.now());
      slot.failOpenTimer = setTimeout(() => this.failOpen(key, slot), delay);
      slot.failOpenTimer.unref?.();
    }
  }

  /** The running wake ended. Start the follow-up for anything queued behind it. */
  private wakeEnded(key: string, slot: RunningWake): void {
    // A fail-open follow-up already took the slot from this turn.
    if (this.runningWakes.get(key) !== slot) return;
    if (slot.failOpenTimer) clearTimeout(slot.failOpenTimer);
    const queued = slot.queued;
    if (!queued) {
      this.runningWakes.delete(key);
      return;
    }
    this.startFollowUp(key, queued);
  }

  /** The running wake has not ended in BULLPEN_WAKE_WAIT_MAX_MS. Deliver what is queued anyway. */
  private failOpen(key: string, slot: RunningWake): void {
    if (this.runningWakes.get(key) !== slot || !slot.queued) return;
    const queued = slot.queued;
    slot.queued = undefined;
    this.logger.error(
      { threadId: queued.threadRecord.thread.id, startedAt: new Date(slot.startedAt).toISOString(), queuedPosts: queued.postCount },
      'BullpenDispatcher: running wake has not ended within the wait limit — delivering queued posts alongside it (#3009)',
    );
    this.startFollowUp(key, queued);
  }

  /**
   * Run the one follow-up wake for posts queued behind a turn. Not awaited by the caller, so
   * a follow-up never holds up the post whose wake just ended. runWake claims the slot
   * synchronously, before this returns.
   */
  private startFollowUp(key: string, queued: QueuedPosts): void {
    const { agentId, threadId } = splitWakeKey(key);
    // Always delivered, even when the ended turn may have seen the posts on a refreshed model
    // call: "not pending" cannot prove that, since a thread whose newest message is the agent's
    // own is never pending. The follow-up's note asks it to check what that turn did.
    void this.runWake(key, async () => {
      // The thread may have closed (bullpen-close, or the running turn's closing reply) while
      // the posts waited, and neither publishes a discuss event the queue could see. A closed
      // thread takes no reply, so read the status now.
      const threadClosed = queued.threadClosed || await this.threadIsClosed(threadId);
      return {
        agentId,
        threadId,
        threadRecord: queued.threadRecord,
        senderAgentIds: queued.senderAgentIds,
        mentioned: queued.mentioned,
        threadClosed,
        originator: mergedOriginator(queued),
        owner: queued.hasSchedulerPost
          ? undefined
          : await this.followUpOwner(threadId, agentId, queued.senderAgentIds),
        parentEventId: queued.parentEventId,
        followUp: true,
      };
    }).catch((err: unknown) => {
      this.logger.error({ err, agentId, threadId }, 'BullpenDispatcher: follow-up wake failed');
    });
  }

  /** Whether the thread is closed now. An unreadable thread counts as open: the post still gets delivered. */
  private async threadIsClosed(threadId: string): Promise<boolean> {
    try {
      return (await this.bullpenService.getThread(threadId))?.thread.status === 'closed';
    } catch (err) {
      this.logger.warn({ err, threadId }, 'BullpenDispatcher: could not re-read the thread for a follow-up wake — treating it as unchanged');
      return false;
    }
  }

  /**
   * The reply-ownership stamp for a follow-up, looked up when it fires, not when queued (#1917).
   * The stamp refuses every human-channel send from the wake, so it is set only when each
   * sender's own wake would have carried it: one post from anyone else may be a relay request.
   */
  private async followUpOwner(
    threadId: string,
    agentId: string,
    senderAgentIds: readonly string[],
  ): Promise<OriginTurnOwnsReply | undefined> {
    let first: OriginTurnOwnsReply | undefined;
    for (const sender of senderAgentIds) {
      const owner = (await this.originTurnsStillOpen(threadId, sender, [agentId])).get(agentId);
      if (!owner) return undefined;
      first ??= owner;
    }
    return first;
  }

  private async publishWake(wake: ParticipantWake): Promise<boolean> {
    const { agentId, threadId, threadRecord, mentioned: isMentioned, threadClosed, owner } = wake;
    const { topic } = threadRecord.thread;
    const from = wake.senderAgentIds.join(', ');
    const shouldAct = isMentioned;
    const content = (threadClosed
      ? shouldAct
        ? `Final message in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${from} — the thread is now closed. Call bullpen-read to read the full history, act on the conclusion (do not reply in-thread).`
        : `FYI: Final message in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${from}. Call bullpen-read to read the full history if needed, but do not reply in-thread.`
      : shouldAct
        // A follow-up's posts may not be in the injected context: the thread's newest message
        // can be the agent's own ack, which the pending-thread query excludes.
        ? `You've been mentioned in Bullpen thread "${topic}" (thread_id: ${threadId}) by ${from}. ${wake.followUp ? 'Call bullpen-read for the thread\'s full history' : 'Review the injected thread context'} and reply with bullpen-reply.`
        : `FYI: New activity in Bullpen thread "${topic}" (thread_id: ${threadId}) from ${from}.${wake.followUp ? ' Call bullpen-read for the full history.' : ''} No response required, but reply if you have something to add.`)
      + (wake.followUp ? ` ${BULLPEN_FOLLOW_UP_NOTE}` : '')
      + (owner
        ? ' The turn that delegated this work is still open and will answer the principal. Do not send them a confirmation.'
        : '')
      // An open thread may be replied to, so the wake carries the reply rule (#1959). A
      // closed thread takes no reply, and acting on its conclusion may rightly mean a send.
      + (threadClosed ? '' : `\n\n${BULLPEN_REPLY_RULE}`);

    const servedTaskId = await this.taskIdSafeToCarry(agentId, threadId, threadRecord.thread.taskId);
    // The sender of the newest post this wake covers.
    const senderAgentId = wake.senderAgentIds[wake.senderAgentIds.length - 1]!;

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
          ...(wake.originator ? { originator: wake.originator } : {}),
          // The task the thread serves, so drafts made in this wake link to it (#2969).
          ...(servedTaskId ? { [SERVES_TASK_ID_KEY]: servedTaskId } : {}),
          // Set only for the agent whose own delegation to the sender has not
          // returned. The execution layer refuses a human-channel send from
          // that wake; every other participant is unchanged. (#1917)
          ...(owner ? { [ORIGIN_TURN_OWNS_REPLY_KEY]: owner } : {}),
        },
        parentEventId: wake.parentEventId,
      });
      await this.bus.publish('dispatch', task);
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
        { agentId, threadId, mentioned: isMentioned, followUp: wake.followUp },
        'BullpenDispatcher: created agent.task for participant',
      );
      return true;
    } catch (err) {
      this.logger.error(
        { err, agentId, threadId },
        'BullpenDispatcher: failed to publish agent.task for participant',
      );
      return false;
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

/** Agent ids and thread ids never contain a NUL. */
function wakeKey(agentId: string, threadId: string): string {
  return `${agentId}\u0000${threadId}`;
}

function splitWakeKey(key: string): { agentId: string; threadId: string } {
  const [agentId, threadId] = key.split('\u0000') as [string, string];
  return { agentId, threadId };
}
