// handler.ts — doc-read skill (#1209).

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { readDocument, requireWorkingDocs, type LineRange } from '../../../_shared/doc-workspace.js';

export class DocReadHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const { path, section, offset, limit, char_offset } = ctx.input as {
      path?: string;
      section?: string;
      offset?: unknown;
      limit?: unknown;
      char_offset?: unknown;
    };

    if (!path || typeof path !== 'string' || !path.trim()) {
      return { success: false, error: 'Missing required input: path (string)' };
    }
    if (section !== undefined && typeof section !== 'string') {
      return { success: false, error: 'section must be a string when provided' };
    }

    for (const [name, value] of [['offset', offset], ['limit', limit]] as const) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
        return { success: false, error: `${name} must be a positive integer when provided` };
      }
    }
    if (char_offset !== undefined && (typeof char_offset !== 'number' || !Number.isInteger(char_offset) || char_offset < 0)) {
      return { success: false, error: 'char_offset must be a non-negative integer when provided' };
    }
    const range: LineRange | undefined = offset !== undefined || limit !== undefined || char_offset !== undefined
      ? {
        offset: offset as number | undefined,
        limit: limit as number | undefined,
        charOffset: char_offset as number | undefined,
      }
      : undefined;
    if (range && section !== undefined) {
      return { success: false, error: 'Pass either section or offset/limit/char_offset, not both' };
    }

    const guard = requireWorkingDocs(ctx);
    if (guard) return guard;

    try {
      return await readDocument(ctx, path, section, range);
    } catch (err) {
      ctx.log.error({ err, path }, 'doc-read: unexpected error');
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
