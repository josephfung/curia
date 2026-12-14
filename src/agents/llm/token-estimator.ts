// token-estimator.ts — rough token count estimation for context budgeting.
//
// Uses the industry-standard approximation of 3.5 characters per token, which
// works well for English prose and JSON payloads. This is deliberately a fast,
// allocation-free estimate — not a tiktoken/cl100k call — because it runs on
// every message in the context window assembly loop.
//
// Accuracy: within ~10% for typical mixed English+JSON content. Good enough
// for deciding whether to prune history; the actual token count comes from the
// API response after the call.

import type { ContentBlock, Message, ToolDefinition } from './provider.js';
import { reasoningBlockChars } from './reasoning-blocks.js';

/** Characters-per-token ratio used for all estimates. */
export const CHARS_PER_TOKEN = 3.5;

/**
 * Estimates the token count for a plain string or an array of ContentBlocks.
 *
 * For strings: ceil(charCount / 3.5)
 * For ContentBlock arrays: sums the text representation of each block, then
 * applies the same ceil formula.
 *
 * Returns 0 for empty input.
 */
export function estimateTokens(content: string | ContentBlock[]): number {
  if (typeof content === 'string') {
    if (content.length === 0) return 0;
    return Math.ceil(content.length / CHARS_PER_TOKEN);
  }

  let totalChars = 0;
  for (const block of content) {
    switch (block.type) {
      case 'text':
        totalChars += block.text.length;
        break;
      case 'tool_use':
        // Include the tool name and serialised input — both show up in the prompt.
        totalChars += block.name.length + JSON.stringify(block.input).length;
        break;
      case 'tool_result':
        totalChars += block.content.length;
        break;
      case 'image':
        // Image tokens are billed by dimensions, not file size. Use a fixed
        // ~500-token placeholder (1,750 chars at 3.5 chars/token) regardless of
        // source type — estimating from base64 data length massively over-counts.
        totalChars += 1_750;
        break;
      case 'reasoning':
        // Passed-back reasoning is part of the next prompt (ADR-048 §1).
        totalChars += reasoningBlockChars(block);
        break;
      default: {
        // Exhaustiveness guard — if ContentBlock union is extended, this line
        // becomes a compile error, prompting the developer to handle the new type.
        // At runtime, fall back to JSON.stringify as a conservative estimate.
        const _exhaustive: never = block;
        totalChars += JSON.stringify(_exhaustive).length;
        break;
      }
    }
  }

  if (totalChars === 0) return 0;
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

// Per-message overhead: role token + structural delimiters.
const MESSAGE_OVERHEAD_TOKENS = 4;

/**
 * Estimates the total token count for an array of messages.
 *
 * Each message contributes estimateTokens(content) + MESSAGE_OVERHEAD_TOKENS
 * to account for the role name and structural delimiters that the API adds
 * around each turn in the conversation.
 *
 * Returns 0 for an empty array.
 */
export function estimateMessagesTokens(messages: Message[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateTokens(msg.content) + MESSAGE_OVERHEAD_TOKENS;
  }
  return total;
}

/**
 * Estimates the token count for the tool definitions sent with a call.
 *
 * Providers reshape the definitions into their own wire format, but the name,
 * description and JSON Schema dominate in every format, so the serialised
 * ToolDefinition array is a fair proxy. Returns 0 for no tools.
 */
export function estimateToolDefinitionsTokens(tools: readonly ToolDefinition[]): number {
  if (tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN);
}

/** Safety margin (5%) subtracted from the context window before budgeting. */
export const DEFAULT_SAFETY_MARGIN = 0.05;
