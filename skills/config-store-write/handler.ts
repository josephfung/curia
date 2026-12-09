// skills/config-store-write/handler.ts
//
// The write path for config (#2833). namespace, key and value are required in this
// tool's schema, so a provider that drops optional arguments cannot omit them.
// config-store keeps retrieve and list_namespaces, where those fields stay optional.

import type { ToolHandler, ToolContext, ToolResult } from '../../src/skills/types.js';
import { ConfigStoreHandler } from '../config-store/handler.js';

const writer = new ConfigStoreHandler();

export class ConfigStoreWriteHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    return writer.execute({ ...ctx, input: { ...ctx.input, action: 'store' } });
  }
}
