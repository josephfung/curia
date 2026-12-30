// Run under tsx, the image's runtime, by tests/unit/skills/production-entry.test.ts (#3042).
//
// Wires the real loader, handler and gateway as the app does: the gateway comes from the app's
// own module graph, and the loader imports the handler from its .ts file. Prints the tool result.
//
// argv[2]: the module to take OutboundGateway from (src/, or a bundle to reproduce #3042).

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type { ToolContext } from '../../../src/skills/types.js';
import type { OutboundGatewayConfig } from '../../../src/skills/outbound-gateway.js';
import { discoverToolManifests, loadToolsFromDirectory } from '../../../src/skills/loader.js';
import { ToolRegistry } from '../../../src/skills/registry.js';

const { OutboundGateway } = await import(pathToFileURL(path.resolve(process.argv[2]!)).href) as
  typeof import('../../../src/skills/outbound-gateway.js');

const log = pino({ level: 'silent' });
const registry = new ToolRegistry();
const skillsDir = path.resolve(import.meta.dirname, '../../../skills');
await loadToolsFromDirectory(discoverToolManifests(skillsDir), registry, log, new Set(['email-list']));

// Only the account lookup runs: an unknown name throws before any client or service is used.
const outboundGateway = new OutboundGateway({
  nylasClients: new Map([['curia', {}], ['work', {}]]),
  logger: log,
} as unknown as OutboundGatewayConfig);

const result = await registry.get('email-list')!.handler.execute({
  input: { account: 'principal' },
  log,
  outboundGateway,
} as unknown as ToolContext);

process.stdout.write(JSON.stringify(result));
