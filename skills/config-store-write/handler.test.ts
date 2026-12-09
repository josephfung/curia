import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { ConfigStoreWriteHandler } from './handler.js';
import { ToolRegistry } from '../../src/skills/registry.js';
import type { ToolContext, ToolManifest } from '../../src/skills/types.js';

const manifest = JSON.parse(readFileSync(new URL('./tool.json', import.meta.url), 'utf8')) as ToolManifest;

describe('config-store-write schema (#2833)', () => {
  it('requires namespace, key and value, with no union', () => {
    const registry = new ToolRegistry();
    registry.register(manifest, new ConfigStoreWriteHandler());
    const [tool] = registry.toToolDefinitions(['config-store-write']);
    expect(tool!.input_schema.required).toEqual(['namespace', 'key', 'value']);
    expect(JSON.stringify(tool!.input_schema)).not.toMatch(/anyOf|oneOf/);
  });

  it('a write with no key names the field and gives an example from the namespace', async () => {
    const result = await new ConfigStoreWriteHandler().execute({
      input: { namespace: 'debrief', value: '1' },
      entityMemory: { findEntities: async () => [] },
      log: pino({ level: 'silent' }),
    } as unknown as ToolContext);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe(
        "store needs key: the name to save this value under (e.g. key='seen:<id>' in namespace 'debrief')",
      );
    }
  });
});
