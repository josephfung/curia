// origin-conversation.ts — what happened in a task's own conversation, for its wake (#2742).
//
// A wake runs in a fresh scheduler conversation and sees only the task's notes. In the
// incident, a task tracking a card purchase was finished in a later turn of the Signal
// thread that created it: the principal approved, the order was placed and confirmed. The
// task stayed open. The heartbeat woke it, list-pending-actions showed nothing pending, and
// the wake read that as "approval lapsed": it rebuilt the cart and asked for the card twice
// more. An approval that was approved and used and one that lapsed look the same from the
// pending list. This reads the task's conversation (tasks.conversation_id) for the approvals
// resolved there, the card fills, and Curia's own replies, so the wake can tell them apart.

import type { DbPool } from '../db/connection.js';
import { toLocalIso } from '../time/timestamp.js';

/** Most of each kind shown: the newest first. */
export const MAX_ORIGIN_APPROVALS = 8;
export const MAX_ORIGIN_CARD_USES = 5;
export const MAX_ORIGIN_REPLIES = 8;
/** Of those, the newest replies listed whether or not their turn took an action. */
export const LATEST_ORIGIN_REPLIES = 3;
const REPLY_TEXT_MAX = 400;

export interface OriginApprovalView {
  approval: string | number | null;
  tool: string;
  description?: string;
  outcome: string;
  requested_at: string | null;
  decided_at?: string | null;
}

export interface OriginCardUseView {
  site: string;
  amount: string;
  purpose: string;
  status: string;
  /** The card number was filled into the site at least once under this approval. */
  card_filled: boolean;
  requested_at: string | null;
  approved_at?: string | null;
}

export interface OriginReplyView {
  at: string | null;
  text: string;
  /** Side-effecting actions that turn took, built in code from its tool calls (#2914). */
  actions?: string[];
}

export interface OriginConversationView {
  conversation_id: string;
  approvals: OriginApprovalView[];
  card_uses: OriginCardUseView[];
  curia_replies: OriginReplyView[];
}

/** Says what `origin_conversation` is. Fixed text. */
export const ORIGIN_CONVERSATION_NOTE =
  'origin_conversation: what happened in the conversation this task was created in, since it ' +
  'was created. approvals lists the approvals raised there and how each ended: approved means ' +
  'the principal said yes, and an approved card use with card_filled true was used. ' +
  'list-pending-actions shows only pending approvals, so an approval missing from it may have ' +
  'been approved and used, not lapsed. curia_replies are drafts of your own replies there ' +
  '(one may not have been sent), with the actions each turn took. The evidence that work is done ' +
  'is an approved approval that was used (card_filled true) or a recorded action; a reply alone ' +
  'is not proof. If the evidence shows the work is done (an order placed, a message sent), do ' +
  'not redo it or ask for approval again: complete the task with a note saying so.';

interface Options {
  conversationId: string;
  /** The task's created_at. Rows created, or decided, at or after it are listed. */
  since: Date;
  timezone: string | undefined;
}

function localIso(value: Date | string | null | undefined, timezone: string | undefined): string | null {
  if (value === null || value === undefined) return null;
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) return null;
  return toLocalIso(Math.floor(ms / 1000), timezone);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Read the task's conversation. An approval raised in the creating turn, before the task
 * row existed, still shows when it was decided after the task was created; one still
 * pending shows whenever it was raised. Returns null when there is nothing to show.
 */
export async function readOriginConversation(pool: DbPool, opts: Options): Promise<OriginConversationView | null> {
  const { conversationId, since, timezone } = opts;

  const approvals = await pool.query<{
    short_ref: string | null; approval_number: number | null; skill_name: string; description: string | null;
    outcome: string; created_at: Date; resolved_at: Date | null;
  }>(
    `SELECT short_ref, approval_number, skill_name, description, outcome, created_at, resolved_at
       FROM autonomy_action_log
      WHERE conversation_id = $1
        AND outcome IN ('pending_approval', 'approved', 'denied', 'expired', 'resolved_externally')
        AND (created_at >= $2 OR resolved_at >= $2 OR (outcome = 'pending_approval' AND expires_at > now()))
      -- Approvals said yes to first (the evidence that work went ahead), then newest decision
      -- first: the task's own approval, raised before the task but decided after it, must not
      -- be the first row a busy conversation pushes out.
      ORDER BY (outcome = 'approved') DESC, COALESCE(resolved_at, created_at) DESC
      LIMIT $3`,
    [conversationId, since, MAX_ORIGIN_APPROVALS],
  );

  const cardUses = await pool.query<{
    site_domain: string; amount: string; purpose: string; status: string;
    number_fills: number; created_at: Date; approved_at: Date | null;
  }>(
    `SELECT site_domain, amount, purpose, status, number_fills, created_at, approved_at
       FROM card_use_requests
      WHERE conversation_id = $1
        AND (created_at >= $2 OR approved_at >= $2 OR status = 'pending')
      ORDER BY COALESCE(approved_at, created_at) DESC
      LIMIT $3`,
    [conversationId, since, MAX_ORIGIN_CARD_USES],
  );

  // The replies whose turns took an action, and the latest few whatever they did: in a busy
  // thread the newest replies alone would push out the one that reported the work done.
  const replies = await pool.query<{ content: string; created_at: Date; actions: string[] | null }>(
    `SELECT content, created_at, actions
       FROM working_memory
      WHERE conversation_id = $1
        AND role = 'assistant'
        AND created_at >= $2
        AND (cardinality(actions) > 0 OR id IN (
          SELECT id FROM working_memory
           WHERE conversation_id = $1 AND role = 'assistant' AND created_at >= $2
           ORDER BY created_at DESC
           LIMIT $4))
      ORDER BY created_at DESC
      LIMIT $3`,
    [conversationId, since, MAX_ORIGIN_REPLIES, LATEST_ORIGIN_REPLIES],
  );

  if (approvals.rows.length === 0 && cardUses.rows.length === 0 && replies.rows.length === 0) return null;

  return {
    conversation_id: conversationId,
    approvals: approvals.rows.map((r) => ({
      approval: r.approval_number ?? r.short_ref,
      tool: r.skill_name,
      ...(r.description ? { description: clip(r.description, 200) } : {}),
      outcome: r.outcome,
      requested_at: localIso(r.created_at, timezone),
      ...(r.resolved_at ? { decided_at: localIso(r.resolved_at, timezone) } : {}),
    })),
    card_uses: cardUses.rows.map((r) => ({
      site: r.site_domain,
      amount: r.amount,
      purpose: clip(r.purpose, 200),
      status: r.status,
      card_filled: r.number_fills > 0,
      requested_at: localIso(r.created_at, timezone),
      ...(r.approved_at ? { approved_at: localIso(r.approved_at, timezone) } : {}),
    })),
    // Oldest first, so the latest outcome reads last.
    curia_replies: replies.rows.reverse().map((r) => ({
      at: localIso(r.created_at, timezone),
      text: clip(r.content, REPLY_TEXT_MAX),
      ...(r.actions && r.actions.length > 0 ? { actions: r.actions } : {}),
    })),
  };
}

/**
 * Read the conversation a task was created in, by task id. Null when the task is gone or
 * recorded no conversation (tasks created before #2742, or by code with no conversation).
 *
 * Null too for a task an outside contact started. Conversation ids are shared (an email
 * thread with the principal on it, a Signal group), so the conversation can hold the
 * principal's card uses and Curia's replies to them, and the wake may message that contact:
 * the line Scheduler.recordedRepliesFor holds (#1848). Such a task cannot hold a card
 * approval (card-use-request needs principal lineage), so nothing it needs is lost.
 */
export async function readTaskOriginConversation(
  pool: DbPool,
  taskId: string,
  opts: { timezone: string | undefined; outsider: boolean },
): Promise<OriginConversationView | null> {
  if (opts.outsider) return null;
  const res = await pool.query<{ conversation_id: string | null; created_at: Date }>(
    'SELECT conversation_id, created_at FROM tasks WHERE id = $1',
    [taskId],
  );
  const task = res.rows[0];
  if (!task?.conversation_id) return null;
  return readOriginConversation(pool, { conversationId: task.conversation_id, since: task.created_at, timezone: opts.timezone });
}

/** Add the origin conversation to a wake body, just ahead of its instruction. */
export function withOriginConversation(content: string, view: OriginConversationView | null): string {
  if (view === null) return content;
  const { instruction, ...rest } = JSON.parse(content) as Record<string, unknown>;
  return JSON.stringify({
    ...rest,
    origin_conversation: view,
    origin_note: ORIGIN_CONVERSATION_NOTE,
    ...(instruction !== undefined && { instruction }),
  });
}
