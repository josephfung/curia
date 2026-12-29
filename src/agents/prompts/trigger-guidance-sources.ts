// Every piece of trigger guidance the platform injects outside the system prompt (#1959).
//
// Outbound prompt-exfiltration markers used to come only from the coordinator's
// `system_prompt`. Text moved out of it into injected blocks and tool results would stop
// being scanned, so a model echoing it to an outside sender would go undetected. Add any
// new trigger guidance here, and to the source list in
// tests/unit/agents/prompts/trigger-guidance.test.ts, which checks each one yields markers.

import { BACKLOG_INSTRUCTION_LINES, PRINCIPAL_TASK_ANSWER_LINES } from './backlog-line.js';
import { AWAITING_ANSWER_HEADER, AWAITING_ANSWER_LINES } from './awaiting-answers.js';
import { CONVERSATION_TASKS_HEADER, CONVERSATION_TASKS_LINES } from './conversation-tasks.js';
import { BULLPEN_REPLY_RULE } from './bullpen-reply-rule.js';
import { CEO_INBOX_WAKE_GUIDANCE } from './ceo-inbox-wake-guidance.js';
import { NO_MATCHING_TOOL_NEXT_STEP_LINES, WEB_FETCH_NOT_FOUND_LINES } from './dead-end-guidance.js';
import { DAILY_DEBRIEF_RECAP_LINES, WEEKLY_DEBRIEF_RECAP_LINES } from './debrief-recap-instruction.js';
import {
  CLARIFICATION_NEXT_STEP_LINES,
  DECLINE_CAUSE_NEXT_STEP_LINES,
  DECLINE_NEXT_STEP_LINES,
  DECLINE_WORK_PRODUCT_NEXT_STEP_LINES,
  DELEGATE_FAILURE_NEXT_STEP_LINES,
  DRAFT_EMAIL_NEXT_STEP_LINES,
  NOTHING_SENT_NEXT_STEP_LINES,
  PAUSED_NEXT_STEP_LINES,
} from './delegate-result-guidance.js';
import { TURN_GUIDANCE_FOOTER, TURN_GUIDANCE_HEADER, TURN_GUIDANCE_TEXTS } from './turn-guidance.js';
import { HONESTY_LINE, REGISTER_LINE, WRITES_AS_SCOPE_LINES } from '../../identity/service.js';
import { CONTENT_LINE, LENGTH_EXCEPTION, TURN_LENGTH_REMINDER_TEXTS } from '../../identity/length.js';
import {
  AUDIENCE_LEAK_REWRITE_LINES,
  CONTENT_BLOCK_REWRITE_INSTRUCTION_LINES,
} from '../../dispatch/content-block-relay.js';
import { LATE_WAKE_FRAMING, LATE_WAKE_KNOWN_TIER_AUTHORIZATION } from './late-wake-sender.js';
import {
  BLOCKED_TIER_AUTHORIZATION,
  DELEGATED_TOPIC_LINE,
  UNAUTHENTICATED_PRINCIPAL_LINE,
  UNKNOWN_TIER_AUTHORIZATION,
} from './sender-line.js';
import { PRIOR_TURN_ACTIONS_INTRO, PRIOR_TURN_NOT_SENT_LINES, PRIOR_TURN_UNREADABLE_LINE } from './prior-turn-actions.js';

/** Newline-joined guidance texts, one marker per line once extracted. */
export const TRIGGER_GUIDANCE_MARKER_SOURCES: readonly string[] = [
  ...TURN_GUIDANCE_TEXTS,
  // The block's fixed header and closing marker (#2741).
  [TURN_GUIDANCE_HEADER, TURN_GUIDANCE_FOOTER].join('\n'),
  BACKLOG_INSTRUCTION_LINES.join('\n'),
  PRINCIPAL_TASK_ANSWER_LINES.join('\n'),
  AWAITING_ANSWER_HEADER,
  AWAITING_ANSWER_LINES.join('\n'),
  CONVERSATION_TASKS_HEADER,
  CONVERSATION_TASKS_LINES.join('\n'),
  CLARIFICATION_NEXT_STEP_LINES.join('\n'),
  PAUSED_NEXT_STEP_LINES.join('\n'),
  DRAFT_EMAIL_NEXT_STEP_LINES.join('\n'),
  NOTHING_SENT_NEXT_STEP_LINES.join('\n'),
  DECLINE_NEXT_STEP_LINES.join('\n'),
  // The decline's cause and finished-work lines (#2494).
  ...Object.values(DECLINE_CAUSE_NEXT_STEP_LINES).map(lines => (lines ?? []).join('\n')),
  DECLINE_WORK_PRODUCT_NEXT_STEP_LINES.join('\n'),
  ...Object.values(DELEGATE_FAILURE_NEXT_STEP_LINES).map(lines => lines.join('\n')),
  BULLPEN_REPLY_RULE,
  DAILY_DEBRIEF_RECAP_LINES.join('\n'),
  WEEKLY_DEBRIEF_RECAP_LINES.join('\n'),
  // ceo-inbox's task-wake steps (#2025).
  ...Object.values(CEO_INBOX_WAKE_GUIDANCE),
  // Empty-handed lookups: tool-registry's next_step and web-fetch's 404 (#2149).
  NO_MATCHING_TOOL_NEXT_STEP_LINES.join('\n'),
  WEB_FETCH_NOT_FOUND_LINES.join('\n'),
  // The identity block's fixed lines, and the per-turn length reminders (#2143). The block
  // is injected at runtime, so its text is not in any agent's prompt template. The
  // operator's tone.style is deliberately not a source: it holds example lines Curia is
  // meant to imitate. Band texts shorter than the marker floor are skipped by extraction.
  [REGISTER_LINE, HONESTY_LINE, LENGTH_EXCEPTION, CONTENT_LINE, ...WRITES_AS_SCOPE_LINES].join('\n'),
  ...TURN_LENGTH_REMINDER_TEXTS,
  // The content-block rewrite brief (#2615). A rewrite turn's answer is the reply itself, so
  // an echo of its instructions would reach the recipient directly.
  CONTENT_BLOCK_REWRITE_INSTRUCTION_LINES.join('\n'),
  AUDIENCE_LEAK_REWRITE_LINES.join('\n'),
  // The prior-turn account's fixed lines. PRIOR_TURN_NO_CALLS_LINE is not a source: it is
  // shorter than the marker floor, and repeating it reveals nothing.
  PRIOR_TURN_ACTIONS_INTRO,
  PRIOR_TURN_UNREADABLE_LINE,
  ...Object.values(PRIOR_TURN_NOT_SENT_LINES),
  // The late-delegation wake's sender block: its framing line, the known/trusted authorization
  // line, and the blocked tier line it renders (#2811). The unknown-tier line belongs to the
  // live turn, which injects it.
  LATE_WAKE_FRAMING,
  LATE_WAKE_KNOWN_TIER_AUTHORIZATION,
  BLOCKED_TIER_AUTHORIZATION,
  UNKNOWN_TIER_AUTHORIZATION,
  UNAUTHENTICATED_PRINCIPAL_LINE,
  // The delegated-topic line names the below-threshold rule; an echo would tell a sender what to argue (#2883).
  DELEGATED_TOPIC_LINE,
];
