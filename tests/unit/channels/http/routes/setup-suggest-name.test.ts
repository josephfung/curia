// POST /api/setup/suggest-name (#799): a preset CURIA_ASSISTANT_NAME (the roster writes it to the
// box's .env) is proposed as is, with no LLM call (#2888). The name's own rules are
// parseSuggestedFirstName's, covered in suggest-name.test.ts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import pino from 'pino';
import type { Pool } from 'pg';
import { setupRoutes, type SetupRouteOptions } from '../../../../../src/channels/http/routes/setup.js';
import type { InfraLlmService } from '../../../../../src/skills/infra-llm.js';
import type { ContactService } from '../../../../../src/contacts/contact-service.js';

const BOOTSTRAP = 'test-bootstrap-secret';

function llm(text: string) {
  const extract = vi.fn(async () => ({ ok: true as const, text }));
  const service = { scoped: vi.fn(() => ({ extract })) } as unknown as InfraLlmService;
  return { service, extract };
}

describe('POST /api/setup/suggest-name', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  async function build(env: NodeJS.ProcessEnv, infraLlmService: InfraLlmService, logger = pino({ level: 'silent' })): Promise<void> {
    const opts: SetupRouteOptions = {
      webAppBootstrapSecret: BOOTSTRAP,
      sessions: new Map(),
      // The route reads neither; the other routes are not called here.
      pool: {} as Pool,
      contactService: {} as ContactService,
      entityMemory: undefined,
      logger,
      setupRequiredAtBoot: false,
      bootStartedAt: '2026-12-06T00:00:00.000Z',
      scheduleProcessExit: () => {},
      infraLlmService,
      env,
    };
    app = Fastify() as unknown as FastifyInstance;
    await app.register(setupRoutes, opts);
  }

  const suggest = () => app.inject({ method: 'POST', url: '/api/setup/suggest-name', headers: { 'x-web-bootstrap-secret': BOOTSTRAP } });

  it('proposes CURIA_ASSISTANT_NAME when it is set, without asking the LLM', async () => {
    const { service, extract } = llm('Sam');
    await build({ CURIA_ASSISTANT_NAME: ' rowan ' }, service);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Rowan' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('an unusable CURIA_ASSISTANT_NAME is logged and the LLM suggests one as before', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const logger = pino({ level: 'info' }, { write: (s: string) => { lines.push(JSON.parse(s) as Record<string, unknown>); } });
    const { service, extract } = llm('Sam');
    await build({ CURIA_ASSISTANT_NAME: 'Mary Ann' }, service, logger);
    const res = await suggest();
    expect(res.json()).toEqual({ name: 'Sam' });
    expect(extract).toHaveBeenCalledOnce();
    expect(lines.some((l) => l['level'] === 40 && String(l['msg']).includes('CURIA_ASSISTANT_NAME'))).toBe(true);
  });

  it('with no preset, asks the LLM', async () => {
    const { service, extract } = llm('Sam');
    await build({}, service);
    expect((await suggest()).json()).toEqual({ name: 'Sam' });
    expect(extract).toHaveBeenCalledOnce();
  });
});
