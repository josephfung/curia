// The saved-outputs block on a later turn (#2877): listed for an agent with doc-read,
// charged as its own context-budget tier before history.
import { describe, it, expect, vi } from 'vitest';
import { AgentRuntime } from '../../../src/agents/runtime.js';
import { EventBus } from '../../../src/bus/bus.js';
import { createAgentTask, type ContextBudgetEvent } from '../../../src/bus/events.js';
import type { LLMProvider, Message, ToolDefinition } from '../../../src/agents/llm/provider.js';
import { createLogger } from '../../../src/logger.js';
import { WorkingMemory } from '../../../src/memory/working-memory.js';
import type { WorkingDocsRepo } from '../../../src/db/working-docs-repo.js';
import { SAVED_OUTPUTS_HEADING } from '../../../src/agents/saved-outputs-block.js';

const CONV = 'email:thread-saved';
const DOC_READ: ToolDefinition = { name: 'doc-read', description: 'Read a document', input_schema: { type: 'object', properties: {} } };

function provider(): LLMProvider & { chat: ReturnType<typeof vi.fn> } {
  return {
    id: 'mock',
    chat: vi.fn().mockResolvedValue({
      type: 'text' as const,
      content: 'Noted.',
      usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
      provenance: { requestedModel: 'mock-model', actualModel: 'mock-model', providerRequestId: 'msg_mock' },
    }),
  };
}

async function runTurn(
  skillToolDefs: ToolDefinition[],
  loading?: { executionLayer: unknown; skillList: Array<{ name: string; description: string }> },
) {
  const logger = createLogger('error');
  const bus = new EventBus(logger);
  const budgets: ContextBudgetEvent[] = [];
  bus.subscribe('agent.response', 'dispatch', () => {});
  bus.subscribe('context.budget', 'system', (event) => { budgets.push(event as ContextBudgetEvent); });
  const llm = provider();
  const memory = WorkingMemory.createInMemory();
  await memory.addTurn(CONV, 'coordinator', { role: 'user', content: 'Can you open the attached deck?' });
  await memory.addTurn(CONV, 'coordinator', { role: 'assistant', content: 'Opened it.' });
  const listRecentMetadataByPrefix = vi.fn(async () => [{
    path: `/scratch/${CONV}/tool-output/20261212-180405-ceo-inbox-download-attachment-abc123.md`,
    frontmatter: { tool: 'ceo-inbox-download-attachment', label: '"Q3 deck.pdf"', total_chars: 52_340 },
    createdAt: '2026-12-12T18:04:05.000Z',
  }]);
  const runtime = new AgentRuntime({
    agentId: 'coordinator',
    systemPrompt: 'You are helpful.',
    provider: llm,
    resolvedModel: 'mock-model',
    bus,
    logger,
    memory,
    timezone: 'America/Toronto',
    skillToolDefs,
    workingDocsRepo: { listRecentMetadataByPrefix } as unknown as WorkingDocsRepo,
    ...(loading ? { executionLayer: loading.executionLayer as never, skillList: loading.skillList } : {}),
  });
  runtime.register();
  await bus.publish('dispatch', createAgentTask({
    agentId: 'coordinator',
    conversationId: CONV,
    channelId: 'email',
    senderId: 'principal@example.com',
    content: 'What was the revenue figure on slide 12?',
    parentEventId: 'parent-saved',
  }));
  const firstCall = llm.chat.mock.calls[0]?.[0] as { messages: Message[]; tools?: ToolDefinition[] };
  const messages = firstCall.messages;
  const toolNames = llm.chat.mock.calls.map(c => ((c[0] as { tools?: ToolDefinition[] }).tools ?? []).map(t => t.name));
  return { messages, budgets, listRecentMetadataByPrefix, toolNames };
}

describe('saved-outputs block in the runtime (#2877)', () => {
  it('lists earlier saved outputs after history and records the saved_outputs tier before history', async () => {
    const { messages, budgets } = await runTurn([DOC_READ]);
    const block = messages.find(m => typeof m.content === 'string' && m.content.startsWith(SAVED_OUTPUTS_HEADING));
    expect(block?.content).toContain('ceo-inbox-download-attachment "Q3 deck.pdf" (52k chars)');
    expect(block?.cacheSegment).toBe('extended');
    const historyIndex = messages.findIndex(m => m.content === 'Opened it.');
    expect(messages.indexOf(block!)).toBeGreaterThan(historyIndex);

    const tiers = budgets[0]!.payload.tiers;
    const savedAt = tiers.findIndex(t => t.name === 'saved_outputs');
    const historyAt = tiers.findIndex(t => t.name === 'conversation_history');
    expect(tiers[savedAt]!.included).toBe(true);
    expect(historyAt).toBeGreaterThan(savedAt);
  });

  it('loads the documents bundle for the list when doc-read is on demand, and offers doc-read', async () => {
    const executionLayer = {
      resolveSkillActivationForAgent: vi.fn(() => ({
        skill: 'documents', tools: ['doc-read'], instructions: '', references: [], assets: [],
      })),
      getToolDefinitions: vi.fn(() => [DOC_READ]),
    };
    const { messages } = await runTurn([], { executionLayer, skillList: [{ name: 'documents', description: 'Docs' }] });
    expect(executionLayer.resolveSkillActivationForAgent).toHaveBeenCalledWith('documents', 'coordinator');
    expect(messages.some(m => typeof m.content === 'string' && m.content.startsWith(SAVED_OUTPUTS_HEADING))).toBe(true);
  });

  it('offers doc-read to the provider when the listing loads it on demand', async () => {
    const executionLayer = {
      resolveSkillActivationForAgent: vi.fn(() => ({
        skill: 'documents', tools: ['doc-write', 'doc-read'], instructions: 'RULES', references: [], assets: [],
      })),
      getToolDefinitions: vi.fn((names: string[]) => names.map(name => ({ ...DOC_READ, name }))),
    };
    const { toolNames, messages } = await runTurn([], { executionLayer, skillList: [{ name: 'documents', description: 'Docs' }] });
    // Only the read tool: the write tools and the bundle's instructions are not loaded for a pointer.
    expect(toolNames[0]).toEqual(['doc-read']);
    expect(executionLayer.getToolDefinitions).toHaveBeenCalledWith(['doc-read']);
    expect(messages.some(m => typeof m.content === 'string' && m.content.includes('RULES'))).toBe(false);
  });

  describe('a large tool output saved mid-turn', () => {
    const DOWNLOAD = { ...DOC_READ, name: 'ceo-inbox-download-attachment' };

    async function runToolTurn(opts: { toolAllowlist?: string[]; bundleTools?: string[] }) {
      const logger = createLogger('error');
      const bus = new EventBus(logger);
      bus.subscribe('agent.response', 'dispatch', () => {});
      let call = 0;
      const toolNames: string[][] = [];
      const usage = { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
      const provenance = { requestedModel: 'mock-model', actualModel: 'mock-model', providerRequestId: 'msg_mock' };
      const llm: LLMProvider = {
        id: 'mock',
        chat: async (params) => {
          call += 1;
          toolNames.push((params.tools ?? []).map(t => t.name));
          if (call === 1) {
            return { type: 'tool_use' as const, toolCalls: [{ id: 'c1', name: DOWNLOAD.name, input: {} }], usage, provenance };
          }
          return { type: 'text' as const, content: 'Done.', usage, provenance };
        },
      };
      let canRead: boolean | undefined;
      const invoke = vi.fn(async (_n: string, _i: unknown, _c: unknown, options: { canReadSavedOutputs?: boolean; onOutputSaved?: () => Promise<void> }) => {
        canRead = options.canReadSavedOutputs;
        if (options.canReadSavedOutputs) await options.onOutputSaved?.();
        return { success: true as const, data: 'saved pointer' };
      });
      const executionLayer = {
        invoke,
        resolveSkillActivationForAgent: vi.fn(() => ({
          skill: 'documents', tools: opts.bundleTools ?? ['doc-read'], instructions: '', references: [], assets: [],
        })),
        getToolDefinitions: vi.fn((names: string[]) => names.map(name => ({ ...DOC_READ, name }))),
      };
      const runtime = new AgentRuntime({
        agentId: 'coordinator',
        systemPrompt: 'You are helpful.',
        provider: llm,
        resolvedModel: 'mock-model',
        bus,
        logger,
        memory: WorkingMemory.createInMemory(),
        skillToolDefs: [DOWNLOAD],
        executionLayer: executionLayer as never,
        skillList: [{ name: 'documents', description: 'Docs' }],
        workingDocsRepo: { listRecentMetadataByPrefix: vi.fn(async () => []) } as unknown as WorkingDocsRepo,
      });
      runtime.register();
      await bus.publish('dispatch', createAgentTask({
        agentId: 'coordinator',
        conversationId: CONV,
        channelId: 'email',
        senderId: 'principal@example.com',
        content: 'Open the attachment.',
        parentEventId: 'parent-mid',
        ...(opts.toolAllowlist ? { toolAllowlist: opts.toolAllowlist } : {}),
      }));
      return { toolNames, canRead };
    }

    it('lets the agent read it back and gives the next round doc-read', async () => {
      const { toolNames, canRead } = await runToolTurn({});
      expect(canRead).toBe(true);
      expect(toolNames[0]).not.toContain('doc-read');
      expect(toolNames[1]).toContain('doc-read');
    });

    it('does not offer saving when the documents bundle has doc-read disabled', async () => {
      const { toolNames, canRead } = await runToolTurn({ bundleTools: ['doc-write'] });
      expect(canRead).toBe(false);
      expect(toolNames.flat()).not.toContain('doc-read');
    });

    it('does not offer saving or activate anything under a tool allowlist', async () => {
      const { toolNames, canRead } = await runToolTurn({ toolAllowlist: ['ceo-inbox-download-attachment'] });
      expect(canRead).toBe(false);
      expect(toolNames.flat()).not.toContain('doc-read');
    });
  });

  it('does not load documents for an agent that does not list the bundle', async () => {
    const executionLayer = { resolveSkillActivationForAgent: vi.fn(), getToolDefinitions: vi.fn(() => []) };
    const { messages, listRecentMetadataByPrefix } = await runTurn([], { executionLayer, skillList: [] });
    expect(executionLayer.resolveSkillActivationForAgent).not.toHaveBeenCalled();
    expect(listRecentMetadataByPrefix).not.toHaveBeenCalled();
    expect(messages.some(m => typeof m.content === 'string' && m.content.startsWith(SAVED_OUTPUTS_HEADING))).toBe(false);
  });

  it('skips the block for an agent without doc-read', async () => {
    const { messages, listRecentMetadataByPrefix } = await runTurn([]);
    expect(listRecentMetadataByPrefix).not.toHaveBeenCalled();
    expect(messages.some(m => typeof m.content === 'string' && m.content.startsWith(SAVED_OUTPUTS_HEADING))).toBe(false);
  });
});
