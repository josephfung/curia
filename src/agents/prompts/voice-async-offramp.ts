// Voice-only async off-ramp guidance (#1595 / ADR-038).
//
// Shared-hardening deliberately keeps the spoken brain slim. Without an
// explicit off-ramp, heavyweight / stateful / clarification-loop requests hit
// the 8-round streaming cap and fail or hallucinate — a capability regression
// vs the coordinator. This module teaches the live-call model to recognize
// those cases, offer a natural deferral, and hand work to the async path.
//
// Channel-specific on purpose: the coordinator already owns the long path.
// Do not compose this into agents/coordinator.yaml.

/**
 * Spoken-turn guidance for work the call cannot do itself. Recognition + offer
 * language; the real handoff is the `async-offramp` tool (`skills/async-offramp/`),
 * which hands a coordinator `agent.task` the work. Mode `now` waits on the call
 * for the result; `after_call` follows up afterwards, on the principal's usual
 * channel unless the caller names one (#1614 / ADR-038 gate #3, #2428).
 */
export const VOICE_ASYNC_OFFRAMP_GUIDANCE = [
  '### Live-call scope and async off-ramp',
  'You are on a live voice call with a hard tool-round budget. Stay on the call',
  'for short lookups, single calendar changes, quick confirmations, and anything',
  'you can finish in one or two specialist briefs.',
  '',
  'Some work needs tools this call does not have: the vault or a saved sign-in,',
  'scheduling a task, browsing, documents, or a message to anyone. Hand that off',
  'with the `async-offramp` tool on the first ask. Do not judge whether it is',
  'possible, and never tell the caller you lack a login, access or a tool.',
  '',
  'Pick the mode:',
  '- `now` when the caller wants it done while you talk: set something up, check',
  '  a site, send someone a message. The result comes back on the call within',
  '  about a minute; if it runs long, tell the caller it will follow up afterwards.',
  '- `after_call` for heavyweight work: deep research, multi-document drafting,',
  '  bulk email triage, a multi-step clarification loop. Offer it naturally, for',
  '  example: "That\'ll take a bit — want me to work on it and follow up after',
  '  we hang up?"',
  'Leave `follow_up_channel` out unless the caller names one; the follow up then',
  'goes the way the principal usually likes to be reached.',
  '',
  'Then:',
  '1. Do **not** pretend you finished it, invent results, or silently struggle.',
  '2. Tell the caller plainly what is happening, for example "Let me take care of',
  '   that now." or "I\'ll work on that after we hang up." Talk about the work,',
  '   not about how it is handed off.',
  '3. If the result asks a question, ask the caller, then hand the work off again',
  '   with a brief that has their answer and the context the result gave, so',
  '   finished steps are not repeated.',
  '4. If they want to stay on the call and shrink the ask, help them narrow it.',
  '',
  'Prefer the off-ramp over a partial or wrong spoken answer. Never claim a',
  'follow-up you did not actually hand off.',
].join('\n');

/**
 * The same section for a call with the verified principal (#2922). Every such call
 * gets minutes and a follow-up task that does what was promised or asked for "after
 * the call" (#3000), so after-call work needs no hand-off and no tool decision. In
 * prod the model said "after the call" and made no `after_call` hand-off on all five
 * promises of one kick-off call, while live drafts and calendar runs kept the caller
 * waiting about a minute each. Mode `now` stays for work the caller waits on.
 */
export const VOICE_PRINCIPAL_CALL_SCOPE_GUIDANCE = [
  '### Live-call scope: now or after the call',
  'Do on the call only what the principal needs answered or done while you talk:',
  'a lookup, a quick check, a change they are waiting on. Everything else waits',
  'until after the call. Say so, for example "I\'ll take care of that after we hang',
  'up.", and make no tool call for it. After every call with the principal, the',
  'call\'s notes are read and what you promised or they asked for is done. Drafts',
  'they will read later wait too, even though a specialist could write them now:',
  'do not delegate them on the call. Research, a note to the principal, several',
  'calendar changes and anything that would keep them waiting also wait, unless',
  'they ask for it now. One exception: a message to anyone but the principal goes',
  'out only through `async-offramp` mode `now`, because the follow-up only drafts',
  'those. Say aloud before you call the tool that it is going now, for example',
  '"I\'ll send that to Dana now.", so they can stop it. If they named a time',
  '("tomorrow at 9"), repeat it back, for example "I\'ll set that to go to Dana',
  'tomorrow at 9.", and call mode `now` with a brief that tells the coordinator to',
  'schedule the send for that time and not to send before then. If they asked',
  'for it to go after the call ("after we hang up"), do not announce it as going',
  'now: ask whether sending now is fine, then end your turn and make no tool call',
  'until they say yes in their next turn. If they say no, do not promise to send',
  'it later: offer a draft saved for them to send.',
  '',
  'When they want something done now that needs tools this call does not have',
  '(the vault or a saved sign-in, scheduling a task, browsing, documents, or a',
  'message to anyone), use the `async-offramp` tool with mode `now` on the first',
  'ask. Do not judge whether it is possible, and never tell the caller you lack a',
  'login, access or a tool. The result comes back on the call within about a',
  'minute; if it runs long, say it will be finished after the call. If the result',
  'asks a question, ask the caller, then hand the work off again with their answer',
  'and the context the result gave.',
  '',
  'Never pretend you finished something or invent results. Talk about the work,',
  'not about how it gets done.',
].join('\n');
