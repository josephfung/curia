// bullpen.ts — shared core for the bullpen bundle's tools (#2126).
//
// bullpen-post, bullpen-reply, bullpen-read and bullpen-close each take only their
// own fields, so each schema can mark those fields required. They share the context
// guard, the agent-facing thread-miss copy and the catch remapper below.

import type { ToolContext, ToolResult } from '../../src/skills/types.js';
import type { BullpenService } from '../../src/memory/bullpen.js';
import type { EventBus } from '../../src/bus/bus.js';
import { parseSchedulerRunJobId } from '../../src/scheduler/conversation-id.js';
// Shape-only, which is all this needs: it only has to tell a model-grabbed id
// from a short thread name.
import { isUuid } from '../../src/util/uuid.js';

/**
 * Classify a missing-thread miss for agent-facing copy (#1828).
 *
 * Exact match against this run's job UUID gets a precise redirect. We only assert
 * "this IS your job id" on that match — a previous run's job id, a task id, or a
 * recommendation UUID would be a false accusation if worded the same way. On any
 * other UUID-shaped miss while we are demonstrably on a scheduled run, append a
 * softer scheduler-report hint so near-miss hallucinations still get redirected.
 * Generic wording otherwise does not imply the thread once existed.
 *
 * `jobIdAsThreadId` lets call sites emit a greppable warn so recurrence is
 * measurable without logging ordinary thread misses at error.
 *
 * Agent-facing copy lives here (and the catch remapper below). BullpenService
 * throws the same generic "No bullpen thread…" string for non-handler callers;
 * do not reintroduce `Thread X not found` on new paths.
 */
export function classifyBullpenThreadMiss(
  threadId: string,
  conversationId: string | undefined,
): { error: string; jobIdAsThreadId: boolean } {
  const jobId = parseSchedulerRunJobId(conversationId);
  if (jobId && threadId === jobId) {
    return {
      jobIdAsThreadId: true,
      error:
        `${threadId} is your scheduled-job ID, not a bullpen thread ID. ` +
        'Scheduled runs have no thread. To record this run\'s outcome call scheduler-report; ' +
        'to start a discussion call bullpen-post.',
    };
  }
  const generic = `No bullpen thread with ID ${threadId} exists`;
  if (jobId && isUuid(threadId)) {
    return {
      jobIdAsThreadId: false,
      error:
        `${generic}. ` +
        'If you meant to record this scheduled run\'s outcome, call scheduler-report ' +
        "(job_id is derived automatically); do not use the bullpen to record the run.",
    };
  }
  return { jobIdAsThreadId: false, error: generic };
}

/** True when a service-layer miss should be remapped through classifyBullpenThreadMiss. */
function isBullpenThreadNotFoundMessage(message: string, threadId: string): boolean {
  return (
    message === `Thread ${threadId} not found` ||
    message === `No bullpen thread with ID ${threadId} exists` ||
    message.startsWith(`No bullpen thread with ID ${threadId} exists.`)
  );
}

/**
 * Build the agent-facing miss result and warn when the model passed its own
 * job UUID as thread_id — the recurrence signal for #1828.
 */
export function threadMissResult(ctx: ToolContext, threadId: string, tool: string): ToolResult {
  const miss = classifyBullpenThreadMiss(threadId, ctx.conversationId);
  if (miss.jobIdAsThreadId) {
    ctx.log.warn(
      {
        agentId: ctx.agentId,
        threadId,
        conversationId: ctx.conversationId,
        tool,
      },
      'bullpen: agent passed its scheduled-job UUID as thread_id — redirected to scheduler-report',
    );
  }
  return { success: false, error: miss.error };
}

/** What bullpen-read and bullpen-close need: the service and the calling agent. */
export interface BullpenToolContext {
  service: BullpenService;
  agentId: string;
}

/** What bullpen-post and bullpen-reply also need, to publish agent.discuss. */
export interface BullpenPublishContext extends BullpenToolContext {
  bus: EventBus;
  taskEventId: string;
}

/**
 * Infrastructure for a tool that only reads or closes. Returns the refusal when any is
 * absent. The execution layer injects only declared capabilities, so a tool's guard must
 * ask for no more than its manifest declares (bullpen-capabilities.test.ts).
 */
export function requireBullpenContext(ctx: ToolContext): BullpenToolContext | ToolResult {
  if (!ctx.bullpenService) {
    return { success: false, error: 'BullpenService not available in context' };
  }
  if (!ctx.agentId) {
    return { success: false, error: 'agentId not available in context' };
  }
  return { service: ctx.bullpenService, agentId: ctx.agentId };
}

/** Infrastructure for a tool that posts and publishes. Returns the refusal when any is absent. */
export function requirePublishContext(ctx: ToolContext): BullpenPublishContext | ToolResult {
  if (!ctx.bullpenService) {
    return { success: false, error: 'BullpenService not available in context' };
  }
  if (!ctx.bus) {
    return { success: false, error: 'Bus not available in context (requires "bus" capability)' };
  }
  if (!ctx.agentId) {
    return { success: false, error: 'agentId not available in context' };
  }
  if (!ctx.taskEventId) {
    return { success: false, error: 'taskEventId not available in context' };
  }
  return { service: ctx.bullpenService, bus: ctx.bus, agentId: ctx.agentId, taskEventId: ctx.taskEventId };
}

/** Distinguishes a refusal from the narrowed context. */
export function isToolResult<T extends BullpenToolContext>(value: T | ToolResult): value is ToolResult {
  return 'success' in value;
}

/**
 * Read a required string field. Returns the value, or the refusal the model sees.
 * The wording is the one scenario stubs mirror (#2098), so keep it stable.
 */
export function requiredString(ctx: ToolContext, field: string): string | ToolResult {
  const value = ctx.input[field];
  if (typeof value !== 'string' || !value) {
    return { success: false, error: `Missing required field: '${field}'` };
  }
  return value;
}

/**
 * Refusal for a thread id that is not a UUID (#2726). Same miss copy as a
 * UUID-shaped miss, plus the fact that bullpen thread ids are full UUIDs, so
 * the model can correct a truncated id instead of retrying it.
 */
function nonUuidThreadIdResult(threadId: string): ToolResult {
  return {
    success: false,
    error: `No bullpen thread with ID ${threadId} exists. Bullpen thread ids are full UUIDs.`,
  };
}

/**
 * Read `thread_id` and reject anything that is not a UUID before a query.
 * A non-UUID would otherwise hit the uuid column and come back as Postgres
 * `invalid input syntax for type uuid` (#2726).
 */
export function requiredThreadId(ctx: ToolContext): string | ToolResult {
  const threadId = requiredString(ctx, 'thread_id');
  if (typeof threadId !== 'string') return threadId;
  if (!isUuid(threadId)) return nonUuidThreadIdResult(threadId);
  return threadId;
}

/** Postgres SQLSTATE 22P02: invalid_text_representation, including a bad uuid cast. */
function isInvalidTextRepresentation(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code: unknown }).code === '22P02'
  );
}

/**
 * Run a tool body, remapping a service-layer thread miss to the agent-facing copy
 * and logging anything else. Skills return errors, never throw.
 */
export async function runBullpenTool(
  ctx: ToolContext,
  tool: string,
  body: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await body();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const threadId = ctx.input['thread_id'];
    if (typeof threadId === 'string' && isBullpenThreadNotFoundMessage(message, threadId)) {
      return threadMissResult(ctx, threadId, tool);
    }
    // Backstop for a non-UUID that reached the uuid column (#2726). The driver
    // message is an internal detail; return the same copy as requiredThreadId.
    // This replaces the failure — it does not swallow a write whose outcome is unknown.
    if (isInvalidTextRepresentation(err)) {
      const id = typeof threadId === 'string' && threadId ? threadId : '(missing)';
      ctx.log.warn(
        { tool, agentId: ctx.agentId, threadId: id },
        'bullpen: thread_id is not a UUID — database rejected it',
      );
      return nonUuidThreadIdResult(id);
    }
    ctx.log.error({ err, tool, agentId: ctx.agentId }, 'Bullpen skill error');
    return { success: false, error: message };
  }
}
