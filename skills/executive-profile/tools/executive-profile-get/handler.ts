// handler.ts — executive-profile-get skill.
//
// Returns the executive's current writing voice profile as structured data
// plus a human-readable summary. Read-only, no special sensitivity.

import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { writingVoiceSummary } from '../../../../src/executive/voice-summary.js';

export class ExecutiveProfileGetHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.executiveProfileService) {
      return { success: false, error: 'executive-profile-get requires executiveProfileService in context. Is the executive profile configured?' };
    }

    try {
      const profile = ctx.executiveProfileService.get();
      return {
        success: true,
        data: {
          profile,
          summary: writingVoiceSummary(profile.writingVoice),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err }, 'executive-profile-get failed');
      return { success: false, error: message };
    }
  }
}
