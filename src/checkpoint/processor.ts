import type { EventBus } from '../bus/bus.js';
import type { ExecutionLayer } from '../skills/execution.js';
import type { DbPool } from '../db/connection.js';
import type { Logger } from '../logger.js';
import type { ConversationCheckpointEvent } from '../bus/events.js';
import { createCheckpointExtractionSkipped } from '../bus/events.js';
import type { ToolResult } from '../skills/types.js';
import type { ChannelPolicyConfig } from '../contacts/types.js';
import type { VerificationRuntime } from '../verification/index.js';
import { isPrincipalOriginated } from '../contacts/principal.js';
import {
  loadFirstExternalOriginator,
  loadFirstTaskOriginator,
  resolveChannelTrust,
  shouldSkipCheckpointKgExtraction,
} from './trust-gate.js';

// Skills invoked at every checkpoint, in addition to any future skills.
// Add new checkpoint skills here — no changes to Dispatch or the runtime required.
const CHECKPOINT_TOOLS: Array<{ name: string }> = [
  { name: 'extract-relationships' },
  { name: 'extract-facts' },
];

/** The slice of AuditLogRepo the processor needs for mailbox provenance (#2475). */
export interface MailboxProvenanceLookup {
  /** `since`: the checkpoint's watermark; undefined on a conversation's first checkpoint. */
  findMailboxesForConversation(conversationId: string, since?: string, through?: string): Promise<string[]>;
}

export class ConversationCheckpointProcessor {
  constructor(
    private bus: EventBus,
    private executionLayer: ExecutionLayer,
    private pool: DbPool,
    private logger: Logger,
    private channelPolicies?: Record<string, ChannelPolicyConfig>,
    // Delegated sign-in verification (#2017): tracked codes are scrubbed from the
    // transcript before extraction. Unset (tests) leaves the transcript as is.
    private verification?: VerificationRuntime,
    // Cheap provenance (#2475, D8): the mailboxes the conversation touched go on the source.
    private mailboxProvenance?: MailboxProvenanceLookup,
  ) {}

  register(): void {
    this.bus.subscribe('conversation.checkpoint', 'system', async (event) => {
      await this.handleCheckpoint(event as ConversationCheckpointEvent);
    });
  }

  private async handleCheckpoint(event: ConversationCheckpointEvent): Promise<void> {
    const { conversationId, agentId, channelId, turns } = event.payload;

    if (turns.length === 0) return;

    const channelTrust = resolveChannelTrust(channelId, this.channelPolicies);
    // One audit read serves two consumers: the trust gate needs the tier, and
    // extract-facts needs the contact id as a subject tiebreaker (#1694).
    const firstExternal = await loadFirstExternalOriginator(this.pool, conversationId);
    const firstExternalTier = firstExternal === 'none' ? 'none' : firstExternal.tier;
    const skipKgExtraction = shouldSkipCheckpointKgExtraction(channelTrust, firstExternalTier);

    if (skipKgExtraction) {
      const toolNames = CHECKPOINT_TOOLS.map(s => s.name);
      this.logger.info(
        {
          conversationId,
          agentId,
          channelId,
          channelTrust,
          firstExternalTier: firstExternalTier === 'none' ? null : firstExternalTier,
          skills: toolNames,
        },
        'Checkpoint KG extraction skipped — untrusted external originator on low-trust channel (#1290)',
      );
      try {
        await this.bus.publish(
          'system',
          createCheckpointExtractionSkipped({
            conversationId,
            agentId,
            channelId,
            channelTrust,
            firstExternalTier: firstExternalTier === 'none' ? null : firstExternalTier,
            skills: toolNames,
            reason: 'untrusted_sender',
          }),
        );
      } catch (err) {
        this.logger.error(
          { err, conversationId, agentId },
          'Failed to publish checkpoint.extraction_skipped audit event — watermark will still advance',
        );
      }
      await this.advanceWatermark(event, conversationId, agentId, turns.length);
      return;
    }

    const rawTranscript = turns
      .map(t => `${t.role === 'user' ? 'User' : 'Curia'}: ${t.content}`)
      .join('\n\n');
    // A sign-in code must not become a fact or relationship (#2017).
    const transcript = this.verification ? this.verification.tracker.scrubText(rawTranscript) : rawTranscript;

    // The mailbox suffix records which mailboxes this batch touched. The memory write cap ignores
    // it (rateLimitKeyOf), so the conversation's extraction shares one cap whatever the mailbox set.
    let source = `system:checkpoint/conversation:${conversationId}/agent:${agentId}/channel:${channelId}`;
    if (this.mailboxProvenance) {
      try {
        // Bounded by the batch: (since, through], so a result after the batch was read is not counted.
        const mailboxes = await this.mailboxProvenance.findMailboxesForConversation(conversationId, event.payload.since || undefined, event.payload.through || undefined);
        if (mailboxes.length > 0) source += `/mailboxes:${mailboxes.join(',')}`;
      } catch (err) {
        // Provenance is a nicety: a failed lookup keeps the plain source, never the extraction.
        this.logger.warn({ err, conversationId }, 'Checkpoint mailbox provenance lookup failed — extracting with the plain source (#2475)');
      }
    }

    // CallerContext for system-layer invocations — no human contact involved.
    // Use 'system' as a sentinel contactId; channel carries the originating channel.
    const callerContext = {
      contactId: 'system',
      role: null,
      channel: channelId,
    };

    // Run all checkpoint skills concurrently. A failure in one must not block the
    // others or prevent the watermark from advancing — hence Promise.allSettled.
    // Check both rejected promises (thrown errors) and resolved { success: false }
    // results — ExecutionLayer never throws, so the latter is the normal failure path.
    // The conversation's external counterpart, passed to extract-facts so an ambiguous
    // subject name ("Seth Berman", when two contacts share it) can be resolved to this
    // contact's own node instead of being dropped. It is a tiebreaker, not an assertion
    // that every fact in the transcript is about them — extract-facts only applies it
    // when one of the ambiguous candidates IS this contact's node (#1694 / ADR-040).
    // Undefined for principal/system/agent-originated conversations, which have no
    // external counterpart to disambiguate against.
    const subjectContactId = firstExternal === 'none' ? undefined : firstExternal.contactId ?? undefined;
    // No external sender: the first task may still be the principal, a system job, or an
    // agent. extract-facts locks a drafting fact only for an authenticated principal.
    const principalOriginator = firstExternal === 'none'
      ? await loadFirstTaskOriginator(this.pool, conversationId)
      : null;
    const speakerOptions = principalOriginator && isPrincipalOriginated({ originator: principalOriginator })
      ? { taskMetadata: { originator: principalOriginator } }
      : undefined;

    // Only the principal's own words may lock a drafting fact. Curia's briefs to itself are
    // stored as role 'user' too, flagged synthetic, so these turns come from working_memory with
    // that flag excluded rather than from the batch. A failed or empty read locks nothing.
    let lockOptions = speakerOptions;
    let principalTranscript = '';
    if (speakerOptions) {
      try {
        const rows = await this.pool.query<{ content: string }>(
          `SELECT content FROM working_memory
           WHERE conversation_id = $1 AND agent_id = $2 AND role = 'user' AND synthetic = false
             AND sender_contact_id = $5
             AND archived = false AND ($3::timestamptz IS NULL OR created_at > $3)
             AND ($4::timestamptz IS NULL OR created_at <= $4)
           ORDER BY created_at ASC`,
          [conversationId, agentId, event.payload.since || null, event.payload.through || null, principalOriginator?.contactId ?? null],
        );
        // working_memory keeps no per-turn authentication flag, but each task's originator does
        // (audit_log). A principal-identity task in this batch that did not authenticate (SPF or
        // DKIM failed, SMS) could be a forged turn that joined the conversation: lock nothing.
        const unauthenticated = await this.pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM audit_log
           WHERE conversation_id = $1 AND event_type = 'agent.task'
             AND payload->'metadata'->'originator'->>'systemRole' = 'principal'
             AND COALESCE(payload->'metadata'->'originator'->>'authenticated', 'false') <> 'true'
             AND ($2::timestamptz IS NULL OR timestamp > $2)
             AND ($3::timestamptz IS NULL OR timestamp <= $3)`,
          [conversationId, event.payload.since || null, event.payload.through || null],
        );
        if (Number(unauthenticated.rows[0]?.n ?? 0) === 0) {
          const joined = rows.rows.map(r => `User: ${r.content}`).join('\n\n');
          principalTranscript = this.verification ? this.verification.tracker.scrubText(joined) : joined;
        }
      } catch (err) {
        this.logger.warn({ err, conversationId }, 'Checkpoint principal-turn lookup failed — extracting without a principal speaker');
      }
      if (principalTranscript === '') lockOptions = undefined;
    }

    const results = await Promise.allSettled(
      CHECKPOINT_TOOLS.map(skill => {
        // A drafting fact is locked as the principal's statement, so the extraction that may
        // lock one reads only the principal's own turns: Curia's replies are not theirs.
        const text = skill.name === 'extract-facts' && lockOptions ? principalTranscript : transcript;
        const input = skill.name === 'extract-facts' && subjectContactId !== undefined
          ? { text, source, subject_contact_id: subjectContactId }
          : { text, source };
        // Only extract-facts accepts the hint; extract-relationships has no single
        // subject to disambiguate, so it keeps the original input shape. The fourth
        // argument is the principal speaker, and only extract-facts reads it.
        return skill.name === 'extract-facts' && lockOptions
          ? this.executionLayer.invoke(skill.name, input, callerContext, lockOptions)
          : this.executionLayer.invoke(skill.name, input, callerContext);
      }),
    );

    results.forEach((result, index) => {
      const toolName = CHECKPOINT_TOOLS[index]!.name;
      if (result.status === 'rejected') {
        this.logger.error(
          { err: result.reason as Error, skill: toolName, conversationId },
          'checkpoint skill threw unexpectedly — watermark will still advance',
        );
        return;
      }
      const skillResult = result.value as ToolResult;
      if (!skillResult.success) {
        this.logger.error(
          { skill: toolName, conversationId, error: skillResult.error },
          'checkpoint skill returned failure — watermark will still advance',
        );
      }
    });

    await this.advanceWatermark(event, conversationId, agentId, turns.length);
  }

  private async advanceWatermark(
    event: ConversationCheckpointEvent,
    conversationId: string,
    agentId: string,
    turnCount: number,
  ): Promise<void> {
    // Advance the watermark to the batch's upper-bound timestamp (not now()).
    // Using now() would advance the watermark past any turns that arrived between
    // the Dispatcher's DB read and this upsert, causing those turns to be silently
    // skipped on the next checkpoint. `through` is set by Dispatcher to the
    // created_at of the newest turn in the batch, so the boundary is exact.
    // Upsert so the first checkpoint creates the row.
    // Wrapped in its own try/catch so that a transient DB error is logged with
    // full context (conversationId/agentId) rather than surfacing to the bus's
    // generic catch-all which would lose those fields. Consequence of failure:
    // the same turns will be re-processed on the next checkpoint (idempotent).
    try {
      await this.pool.query(
        `INSERT INTO conversation_checkpoints (conversation_id, agent_id, last_checkpoint_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (conversation_id, agent_id)
         DO UPDATE SET last_checkpoint_at = EXCLUDED.last_checkpoint_at`,
        [conversationId, agentId, event.payload.through],
      );
    } catch (err) {
      this.logger.error(
        { err, conversationId, agentId },
        'Failed to advance checkpoint watermark — skills ran but watermark not saved; turns will re-process on next checkpoint',
      );
      return;
    }

    this.logger.info(
      { conversationId, agentId, turnCount },
      'Conversation checkpoint complete',
    );
  }
}
