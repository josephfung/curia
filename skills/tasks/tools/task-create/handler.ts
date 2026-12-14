// handler.ts — task-create skill.
//
// Creates a new task row. Auto-fills agent_id and source_agent_id from the caller context.
// When wake_at is provided, creates a linked one-shot scheduled_jobs row atomically.
//
// Cross-agent scheduling (target_agent_id) — DECISION (issue #880):
// By default a task is owned by, and its wake fires back to, the creating agent
// (self-routing). When `target_agent_id` is supplied, the task is instead OWNED by
// the target: tasks.agent_id and tasks.source_agent_id both become the target, and
// because the linked scheduled_jobs row inherits agent_id from the task (see
// TaskRepo.createTask), the wake fires to the target. `created_by` still records the
// real creator for audit. Owning the task — not merely redirecting the first wake —
// is what makes re-wakes correct: when the target later reschedules via task-update,
// that path routes off source_agent_id, which now points at the target.
//
// Gating: OPEN model. Any agent may target any *registered* agent. The only gate is
// existence — the target must be a known agent, otherwise the wake would fire to a
// dead agent_id that no runtime consumes. A stricter per-agent allowlist
// (`schedulable_by` in agent YAML) was considered and deliberately deferred; revisit
// if a compromised-agent threat model warrants restricting who can schedule into whom.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import type { TaskOriginator } from '../../../../src/contacts/types.js';
import type { TaskEscalation } from '../../../../src/agents/task-escalation.js';
import { toLocalIso, formatDisplayTimezone } from '../../../../src/time/timestamp.js';
import { ACTIVE_TASK_STATUSES, emailRefsFromInput } from '../../../../src/db/task-refs.js';
import {
  delegationOriginAgentId,
  delegationOriginTaskEventId,
} from '../../../../src/agents/delegated-task-context.js';
import { TURN_HOLD_KEY, TURN_HOLD_MAX_MS, buildTurnHold } from '../../../../src/scheduler/turn-hold.js';
import {
  BLOCKED_BY_TASK_ID_ERROR,
  PARENT_TASK_ID_ERROR,
  WAITING_ON_CONTACT_ID_ERROR,
  contactNotFoundError,
  foreignKeyReferenceError,
  resolveOptionalId,
  taskNotFoundError,
} from '../../optional-ref.js';

const VALID_OWNERS = new Set(['curia', 'ceo', 'external']);
const VALID_SOURCES = new Set(['ceo', 'agent', 'scheduler', 'coordinator']);

// Strict ISO-8601 datetime with timezone offset. Rejects loose strings like
// "June 10 2026" or "2026/06/10" that new Date() would silently accept.
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

// Validate the required TaskEscalation fields before trusting an escalation_json blob (#1267).
// A bare `{}` or arbitrary object would otherwise pass an is-object check and land permanently
// in progress.escalation, leaving downstream readers a swamp of inconsistent shapes. Optional
// fields (progress, throughput, blocker, costUsd) are intentionally not checked.
function isValidEscalationShape(value: unknown): value is TaskEscalation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.failureMode === 'string'
    && typeof v.reason === 'string'
    && typeof v.source === 'string'
    && typeof v.headline === 'string'
    && Array.isArray(v.suggestedActions);
}

export class TaskCreateHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const input = ctx.input as {
      title?: string;
      description?: string;
      owner?: string;
      parent_task_id?: string | null;
      blocked_by_task_id?: string | null;
      priority?: number;
      due_at?: string;
      wake_at?: string;
      tags?: string[];
      waiting_on_contact_id?: string | null;
      waiting_on_text?: string;
      intent_anchor?: string;
      source?: string;
      target_agent_id?: string;
      resumable?: boolean;
      progress_note?: string;
      escalation_json?: string;
      thread_id?: string;
      message_id?: string;
    };

    if (!input.title || typeof input.title !== 'string' || !input.title.trim()) {
      return { success: false, error: 'Missing required input: title (string)' };
    }
    if (input.title.length > 500) {
      return { success: false, error: 'title must be 500 characters or fewer' };
    }
    if (input.description && input.description.length > 5000) {
      return { success: false, error: 'description must be 5000 characters or fewer' };
    }
    if (input.owner && !VALID_OWNERS.has(input.owner)) {
      return { success: false, error: `owner must be one of: curia, ceo, external` };
    }
    if (input.source && !VALID_SOURCES.has(input.source)) {
      return { success: false, error: `source must be one of: ceo, agent, scheduler, coordinator` };
    }
    if (input.priority !== undefined) {
      if (typeof input.priority !== 'number' || input.priority < 0 || input.priority > 100) {
        return { success: false, error: 'priority must be a number between 0 and 100' };
      }
    }
    if (input.tags && !Array.isArray(input.tags)) {
      return { success: false, error: 'tags must be an array of strings' };
    }
    if (input.progress_note !== undefined && typeof input.progress_note !== 'string') {
      return { success: false, error: 'progress_note must be a string' };
    }
    if (input.progress_note && input.progress_note.length > 5000) {
      return { success: false, error: 'progress_note must be 5000 characters or fewer' };
    }

    // Optional ids are omitted when the model fills them with "null" / "none" / blank.
    // A raw Postgres uuid error teaches the next attempt to invent an id (#2328).
    const parentRef = resolveOptionalId('parent_task_id', input.parent_task_id, PARENT_TASK_ID_ERROR);
    if (!parentRef.ok) return { success: false, error: parentRef.error };
    const blockedRef = resolveOptionalId('blocked_by_task_id', input.blocked_by_task_id, BLOCKED_BY_TASK_ID_ERROR);
    if (!blockedRef.ok) return { success: false, error: blockedRef.error };
    const waitingRef = resolveOptionalId(
      'waiting_on_contact_id',
      input.waiting_on_contact_id,
      WAITING_ON_CONTACT_ID_ERROR,
    );
    if (!waitingRef.ok) return { success: false, error: waitingRef.error };
    const refs = emailRefsFromInput(input);
    if (!Array.isArray(refs)) return { success: false, error: refs.error };

    // Optional structured escalation block (#1267) — seeded onto progress.escalation. Carried
    // as a JSON string to keep the input schema primitive. Malformed JSON is non-fatal: the
    // task still gets created (and the progress note still surfaces), we just skip the block.
    let escalation: TaskEscalation | undefined;
    if (input.escalation_json) {
      try {
        const parsed: unknown = JSON.parse(input.escalation_json);
        if (isValidEscalationShape(parsed)) {
          escalation = parsed;
        } else {
          ctx.log.warn({ title: input.title }, 'task-create: escalation_json missing required fields — ignoring');
        }
      } catch (err) {
        ctx.log.warn({ err, title: input.title }, 'task-create: failed to parse escalation_json — ignoring');
      }
    }

    if (!ctx.taskRepo) {
      return {
        success: false,
        error: 'task-create: taskRepo not available — check ExecutionLayer configuration.',
      };
    }

    // Derive source from the calling agent name when not supplied.
    const derivedSource = (input.source as 'ceo' | 'agent' | 'scheduler' | 'coordinator' | undefined)
      ?? (ctx.agentId === 'coordinator' ? 'coordinator' : 'agent');

    // Resolve the OWNING agent for this task (see the cross-agent scheduling note at
    // the top of this file). Defaults to the creator; `target_agent_id` redirects
    // ownership — and therefore the wake — to another registered agent.
    const creatorAgentId = ctx.agentId ?? 'system';
    let owningAgentId = creatorAgentId;
    if (input.target_agent_id !== undefined) {
      if (typeof input.target_agent_id !== 'string' || !input.target_agent_id.trim()) {
        return { success: false, error: 'target_agent_id must be a non-empty string' };
      }
      const target = input.target_agent_id.trim();
      // Self-targeting is just self-routing — always allowed, no registry needed.
      if (target !== creatorAgentId) {
        if (!ctx.agentRegistry) {
          return {
            success: false,
            error: 'task-create: agentRegistry not available — cannot validate target_agent_id. '
              + 'Check that the skill manifest declares the agentRegistry capability.',
          };
        }
        if (!ctx.agentRegistry.has(target)) {
          return {
            success: false,
            error: `target_agent_id '${target}' is not a registered agent — `
              + 'a wake scheduled to an unknown agent would never fire.',
          };
        }
        owningAgentId = target;
        // Cross-agent authority operation — one agent scheduling work onto
        // another agent's queue. Log it explicitly so an unexpected wake on the
        // target can be traced to its creator without DB archaeology.
        ctx.log.info(
          { creatorAgentId, owningAgentId, title: input.title },
          'task-create: redirecting task ownership to target agent',
        );
      }
    }

    let dueAt: Date | undefined;
    if (input.due_at) {
      if (!ISO_DATETIME_RE.test(input.due_at)) {
        return { success: false, error: 'due_at must be a valid ISO 8601 date string' };
      }
      dueAt = new Date(input.due_at);
      if (isNaN(dueAt.getTime())) {
        return { success: false, error: 'due_at must be a valid ISO 8601 date string' };
      }
    }
    let wakeAt: Date | undefined;
    if (input.wake_at) {
      if (!ISO_DATETIME_RE.test(input.wake_at)) {
        return { success: false, error: 'wake_at must be a valid ISO 8601 date string' };
      }
      wakeAt = new Date(input.wake_at);
      if (isNaN(wakeAt.getTime())) {
        return { success: false, error: 'wake_at must be a valid ISO 8601 date string' };
      }
    }

    // Past-due milestones at creation should run immediately, not be silently skipped (#1299).
    // The note is what the immediate wake reads, so it says what to do; the tasks SKILL.md
    // no longer does (prompt trim PR 9). task-complete refuses the shortcut for five minutes.
    let pastDueNote: string | undefined;
    let extraTags = input.tags ?? [];
    if (dueAt && dueAt.getTime() < Date.now()) {
      if (!wakeAt) {
        wakeAt = new Date();
      }
      pastDueNote = 'Its due date had already passed at creation: do its work now, or escalate if you cannot. Complete it only once the work is done.';
      if (!extraTags.includes('past-due-at-creation')) {
        extraTags = [...extraTags, 'past-due-at-creation'];
      }
    }

    const seededProgressNote = [input.progress_note, pastDueNote].filter(Boolean).join(' ').trim() || undefined;

    // A task filed for the agent that delegated to this caller, while that delegation is
    // running (#2858). The delegating turn receives this caller's return and may do the work
    // itself, so its wake waits for that turn to end. Completing the task cancels it.
    const delegatingTaskEventId = ctx.agentId !== owningAgentId
      && delegationOriginAgentId(ctx.taskMetadata) === owningAgentId
      ? delegationOriginTaskEventId(ctx.taskMetadata)
      : undefined;
    const turnHold = wakeAt && delegatingTaskEventId
      && wakeAt.getTime() < Date.now() + TURN_HOLD_MAX_MS
      ? buildTurnHold(delegatingTaskEventId, new Date())
      : undefined;

    try {
      // The three lookups are independent. Run them together, then report the
      // first missing row in a stable field order.
      const [parent, blocker, contact] = await Promise.all([
        parentRef.id ? ctx.taskRepo.getTask(parentRef.id) : null,
        blockedRef.id ? ctx.taskRepo.getTask(blockedRef.id) : null,
        waitingRef.id && ctx.contactService ? ctx.contactService.getContact(waitingRef.id) : undefined,
      ]);
      if (parentRef.id && !parent) {
        return { success: false, error: taskNotFoundError('parent_task_id', parentRef.id) };
      }
      if (blockedRef.id && !blocker) {
        return { success: false, error: taskNotFoundError('blocked_by_task_id', blockedRef.id) };
      }
      if (waitingRef.id && ctx.contactService && !contact) {
        return { success: false, error: contactNotFoundError(waitingRef.id) };
      }

      const tz = ctx.timezone;
      const displayTimezone = tz ? formatDisplayTimezone(tz, new Date()) : 'UTC';

      // One open task per email thread (#2920): a reply on a thread another agent already
      // tracks updates that task rather than filing a second one. The caller's progress_note
      // still lands on it; a wake does not. A wake scheduled here would run under the matched
      // task's stored originator, which can outrank this turn, so waking stays with
      // task-update, which authorizes it. Every other supplied input is named as not applied,
      // and the matched task's own next wake is returned so the caller can see whether a
      // promise made on this call has anything to chase it.
      const threadRef = refs.find((r) => r.kind === 'thread');
      if (threadRef) {
        // The heartbeat's inbox drain is skipped: it takes notes and wakes only from its own
        // system turn (task-update's SEC-L2 guard), so the caller files its own task instead.
        // The drain is filtered after the fetch, so the cap leaves room for it.
        const open = await ctx.taskRepo.listTasks({
          statuses: [...ACTIVE_TASK_STATUSES],
          ref: threadRef,
          limit: 20,
        });
        const existing = open.find((t) => !t.tags.includes('inbox-drain') && t.createdBy !== 'heartbeat');
        if (existing) {
          await ctx.taskRepo.addRefs(existing.id, refs);
          const note = input.progress_note?.trim() || undefined;
          const current = note
            ? await ctx.taskRepo.updateTask(existing.id, { progressNote: note }, ctx.agentId) ?? existing
            : existing;
          const supplied = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
          // Inputs task-update can set on the matched task, versus inputs nothing can change
          // after creation, so the follow-up advice only names what exists.
          const updatable = [
            ...(input.wake_at ? ['wake_at'] : []),
            ...(['owner', 'tags', 'priority', 'due_at'] as const).filter((f) => supplied(input[f])),
            ...(supplied(input.blocked_by_task_id) ? ['blocked_by_task_id'] : []),
          ];
          const dropped = [
            ...(['description', 'target_agent_id', 'waiting_on_contact_id', 'waiting_on_text', 'parent_task_id', 'intent_anchor', 'escalation_json'] as const)
              .filter((f) => supplied(input[f])),
            ...(input.resumable !== undefined ? ['resumable'] : []),
          ];
          const notApplied = [...updatable, ...dropped];
          const nextWakeAt = existing.nextWakeAt;
          ctx.log.info(
            { taskId: existing.id, threadId: threadRef.id, title: input.title, noteApplied: !!note, notApplied, hasWake: !!nextWakeAt },
            'task-create: an open task already tracks this thread — updated it instead of creating one',
          );
          return {
            success: true,
            data: {
              task_id: current.id,
              title: current.title,
              status: current.status,
              owner: current.owner,
              priority: current.priority,
              due_at: current.dueAt
                ? toLocalIso(Math.floor(new Date(current.dueAt).getTime() / 1000), tz)
                : null,
              tags: current.tags,
              existing: true,
              next_wake_at: nextWakeAt
                ? toLocalIso(Math.floor(new Date(nextWakeAt).getTime() / 1000), tz)
                : null,
              note: 'An open task already tracks this email thread, so none was created.'
                + (note ? ' Added to it: your progress_note.' : '')
                + (notApplied.length > 0 ? ` NOT applied: ${notApplied.join(', ')}.` : '')
                + (updatable.length > 0 ? ` task-update on this task can set: ${updatable.join(', ')}.` : '')
                + (dropped.length > 0 ? ` ${dropped.join(', ')} cannot be changed on an existing task and were dropped.` : '')
                + (input.wake_at && !nextWakeAt
                  ? ' This task has NO wake scheduled: call task-update with wake_at before promising a follow-up.'
                  : ''),
              displayTimezone,
            },
          };
        }
      }

      ctx.log.info(
        { title: input.title, owner: input.owner ?? 'curia', owningAgentId, creatorAgentId },
        'Creating task',
      );

      const task = await ctx.taskRepo.createTask({
        // owningAgentId == creatorAgentId for the default (self-routing) case;
        // a valid target_agent_id redirects ownership (and the linked wake) to it.
        agentId: owningAgentId,
        title: input.title.trim(),
        description: input.description,
        owner: (input.owner as 'curia' | 'ceo' | 'external') ?? 'curia',
        parentTaskId: parentRef.id,
        // The row just loaded. createTask uses it for originator capping and
        // does not read the parent a second time.
        ...(parent ? { parentTask: parent } : {}),
        blockedByTaskId: blockedRef.id,
        priority: input.priority,
        dueAt,
        wakeAt,
        ...(turnHold ? { wakePayload: { type: 'task-wake', [TURN_HOLD_KEY]: turnHold } } : {}),
        tags: extraTags,
        waitingOnContactId: waitingRef.id,
        waitingOnText: input.waiting_on_text,
        intentAnchor: input.intent_anchor,
        source: derivedSource,
        // source_agent_id tracks the owning specialist (drives re-wake routing in
        // TaskRepo.updateTask); created_by always records the actual creator.
        sourceAgentId: owningAgentId,
        createdBy: creatorAgentId,
        // Copy the creating turn's lineage onto the task (#1125). TaskRepo caps it to the
        // parent's lineage when parent_task_id is set, so a child never exceeds its parent.
        originator: (ctx.taskMetadata?.originator as TaskOriginator | undefined) ?? null,
        resumable: input.resumable === true,
        // Seed the first progress note + structured escalation block (#1267) so the row's
        // last_progress_note is non-empty and the digest renders real content.
        progressNote: seededProgressNote,
        escalation,
        refs,
        // The conversation this turn runs in (#2742): a later turn there is shown the open
        // task, so the turn that finishes the work can close it.
        conversationId: ctx.conversationId ?? null,
      });

      const dueAtDisplay = task.dueAt
        ? toLocalIso(Math.floor(new Date(task.dueAt).getTime() / 1000), tz)
        : null;
      const createdAtDisplay = toLocalIso(
        Math.floor(new Date(task.createdAt).getTime() / 1000),
        tz,
      );

      return {
        success: true,
        data: {
          task_id: task.id,
          title: task.title,
          status: task.status,
          owner: task.owner,
          priority: task.priority,
          due_at: dueAtDisplay,
          tags: task.tags,
          created_at: createdAtDisplay,
          displayTimezone,
          ...(turnHold
            ? {
                note: `${owningAgentId} delegated this work to you and is still waiting for your reply, so this task `
                  + `does not wake it until that turn ends. Name the task and its id in your reply. The task wakes `
                  + `afterwards only if it is still open.`,
              }
            : {}),
        },
      };
    } catch (err) {
      const referenced = foreignKeyReferenceError(err);
      ctx.log.error({ err, title: input.title }, 'Failed to create task');
      if (referenced) return { success: false, error: referenced };
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Failed to create task: ${message}` };
    }
  }
}
