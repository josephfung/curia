import type { ToolHandler, ToolContext, ToolResult } from '../../../../src/skills/types.js';
import { ConfigStore } from '../../../../src/memory/config-store.js';
import {
  readVoiceProposal,
  readNumberedCompletionDigest,
  digestMapToItems,
  pruneExpiredCompletionDigest,
} from '../../../_shared/learning-state.js';
import { renderCompletionSection, renderVoiceGuideSection } from '../../../_shared/learning-digest.js';

export class ListLearningDigestHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    // Skill contract: never throw — a failed document read becomes a failure result.
    try {
      // Both the voice proposal and the completion digest now live in config (#1438).
      // Guarded on ctx.entityMemory since it's not a hard capability requirement of this
      // skill — without it, neither section renders (same net effect as both being absent).
      const store = ctx.entityMemory ? new ConfigStore(ctx.entityMemory, ctx.log) : null;
      const guide = store ? await readVoiceProposal(store, ctx.log) : null;
      // Hide aged items in the rendered view only. This tool does not write the digest:
      // action_risk is "none", and a persist here would be a destructive config write.
      // Number BEFORE pruning so the numbers match what resolve-learning-digest derives from the
      // same stored map (readNumberedCompletionDigest is the one numbering every path uses).
      // Legacy entries without `n` get a deterministic number here; it is not persisted (this
      // tool does not write) until the next writer persists the same numbering.
      const completion_items = store
        ? digestMapToItems(
            pruneExpiredCompletionDigest((await readNumberedCompletionDigest(store, ctx.log)).map),
          )
        : [];
      const voiceEdits = guide?.status === 'pending' ? guide.edits : null;

      const sections = [
        renderVoiceGuideSection(voiceEdits),
        renderCompletionSection(completion_items),
      ]
        .filter(Boolean)
        .join('\n');

      return {
        success: true,
        data: {
          voice_edits: voiceEdits,
          completion_items,
          sections_markdown: sections,
          message:
            !voiceEdits && completion_items.length === 0
              ? 'No pending learning-digest items.'
              : undefined,
        },
      };
    } catch (err) {
      ctx.log.error({ err }, 'list-learning-digest: unexpected failure');
      return {
        success: false,
        error: `list-learning-digest failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
