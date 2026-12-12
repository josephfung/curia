// operator.ts — the console's Operator setting (#2710, ADR-068).
//
// The operator is the person who set Curia up when that was not the principal: an EA, an IT
// person, a technical friend. Setup records them once; this route is how they are viewed,
// changed or cleared afterwards, because EAs leave. The console saves on an explicit button,
// never on blur, which is why this is a PUT of the whole pair rather than a patch of one field.
//
// The change history comes from `settings_history` (#2709), written in the same transaction as
// every value.
//
// The setting references the operator's contact (operator conversations design §1): a save links
// the typed name and email to a contact and stores `{ contactId }`, so the contact is the one
// answer to "who is the operator?". Reads show the contact's name and verified address.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Logger } from '../../../logger.js';
import { InvalidSettingError, countSettingHistory, getSettingRecords, readSettingHistory, setSetting, clearSetting } from '../../../settings/store.js';
import type { LegacyOperator, OperatorSetting } from '../../../settings/registry.js';
import { UNWIRED_OPERATOR_CONTACTS, describeOperator, type OperatorContactPort } from '../../../contacts/operator-contact.js';
import { SETTINGS, isLinkedOperator } from '../../../settings/registry.js';
import { assertSecret, CONSOLE_RATE, type SessionStore } from '../session-auth.js';

/** How many history rows a page holds when the caller does not say. */
const DEFAULT_HISTORY_LIMIT = 10;
const MAX_HISTORY_LIMIT = 50;

export interface OperatorRouteOptions {
  webAppBootstrapSecret: string;
  sessions: SessionStore;
  pool: Pool;
  logger: Logger;
  /** Links a typed name and email to a contact, and turns on diagnostics for a new operator. */
  operators?: OperatorContactPort;
  /**
   * Keep the cached operator current (#2710). Called after a save or a clear, so a later failing
   * database read cannot route a `database_unavailable` notice to whoever held the setting
   * before, or keep recognizing them as the operator. `email` is the address just linked.
   */
  onOperatorChanged?: (operator: OperatorSetting | null, email?: string) => void;
}

export async function operatorRoutes(
  app: FastifyInstance,
  options: OperatorRouteOptions,
): Promise<void> {
  const { webAppBootstrapSecret, sessions, pool, logger, onOperatorChanged } = options;
  const operators = options.operators ?? UNWIRED_OPERATOR_CONTACTS;

  function requireAuth(request: FastifyRequest, reply: FastifyReply): boolean {
    return assertSecret(request, reply, webAppBootstrapSecret, sessions);
  }

  // Writes take the tighter auth rate (10/min): a change here redirects Curia's technical
  // alerts, so it is a target worth throttling. Reads take the console read limit.
  const AUTH_RATE = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

  // -- GET /api/operator --
  app.get('/api/operator', CONSOLE_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    try {
      const record = (await getSettingRecords(pool, ['operator'], logger)).operator;
      const described = record ? await describeOperator(pool, record.value) : null;
      return reply.send({
        operator: described ? { name: described.name, email: described.email ?? '' } : null,
        updatedBy: record?.updatedBy ?? null,
      });
    } catch (err) {
      request.log.error({ err }, 'GET /api/operator: failed to read the operator setting');
      return reply.status(500).send({ error: 'Failed to read the operator setting. Check server logs.' });
    }
  });

  // -- PUT /api/operator --
  //
  // Sets or clears the operator. `{ name, email }` saves both halves together (the registry's
  // schema is the pair); `{ clear: true }` removes it, which makes the install "Myself" again
  // and sends every notice to the principal. Nothing is saved half-way.
  app.put<{ Body: unknown }>('/api/operator', AUTH_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;

    const parsed = parseOperatorUpdate(request.body);
    if ('error' in parsed) return reply.status(400).send({ error: parsed.error });

    if ('clear' in parsed) {
      try {
        await clearSetting(pool, 'operator', 'console', logger);
        onOperatorChanged?.(null);
        return reply.send({ operator: null });
      } catch (err) {
        request.log.error({ err }, 'PUT /api/operator: failed to clear the operator setting');
        return reply.status(500).send({ error: 'Failed to clear the operator setting. Check server logs.' });
      }
    }

    try {
      const typed = parsed.operator;
      const linked = await operators.link(typed);
      if (!linked.ok) return reply.status(400).send({ error: linked.message });
      const operator: OperatorSetting = { contactId: linked.contactId };
      // An unchanged save writes nothing, so it adds no history row, and does not re-enable
      // diagnostics: a deliberate disable after the first link sticks.
      const current = (await getSettingRecords(pool, ['operator'], logger)).operator?.value;
      const unchanged = current !== undefined && isLinkedOperator(current) && current.contactId === linked.contactId;
      if (!unchanged) {
        await setSetting(pool, 'operator', operator, 'console', logger);
        await operators.enableDiagnostics();
      }
      onOperatorChanged?.(operator, typed.email);
      // What was stored, not what was typed: linking an existing contact keeps its name.
      const described = await describeOperator(pool, operator);
      return reply.send({ operator: described ? { name: described.name, email: described.email ?? '' } : typed });
    } catch (err) {
      if (err instanceof InvalidSettingError) {
        return reply.status(400).send({ error: err.message });
      }
      request.log.error({ err }, 'PUT /api/operator: failed to save the operator setting');
      return reply.status(500).send({ error: 'Failed to save the operator setting. Check server logs.' });
    }
  });

  // -- GET /api/operator/history --
  app.get('/api/operator/history', CONSOLE_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const query = request.query as Record<string, unknown> | null;
    const limit = clampInt(query?.['limit'], DEFAULT_HISTORY_LIMIT, 1, MAX_HISTORY_LIMIT);
    const offset = clampInt(query?.['offset'], 0, 0, Number.MAX_SAFE_INTEGER);
    try {
      const [history, total] = await Promise.all([
        readSettingHistory(pool, 'operator', { limit, offset }),
        countSettingHistory(pool, 'operator'),
      ]);
      return reply.send({
        // Old and new both go through the registry's parser: a value written before a schema
        // change reads as unreadable, and the console shows that rather than trusting it.
        history: await Promise.all(history.map(async (row) => ({
          id: row.id,
          previous: await describeOperatorValue(pool, row.oldValue),
          current: await describeOperatorValue(pool, row.newValue),
          changedBy: row.updatedBy,
          changedAt: row.changedAt.toISOString(),
        }))),
        total,
      });
    } catch (err) {
      request.log.error({ err }, 'GET /api/operator/history: failed to read the change history');
      return reply.status(500).send({ error: 'Failed to read the change history. Check server logs.' });
    }
  });
}

/**
 * A history value as the console shows it: the pair, cleared, or "unreadable". A linked value
 * shows the contact as it is now, or "Removed contact" when it no longer exists.
 */
async function describeOperatorValue(
  db: Pool,
  raw: unknown,
): Promise<{ name: string; email: string } | null | 'unreadable'> {
  if (raw === null || raw === undefined) return null;
  const parsed = SETTINGS.operator.parse(raw);
  if (!parsed.ok) return 'unreadable';
  const described = await describeOperator(db, parsed.value);
  return described ? { name: described.name, email: described.email ?? '' } : { name: 'Removed contact', email: '' };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * Validate a PUT /api/operator body. Unknown fields are refused, not ignored: a console bug that
 * sends the wrong key should fail loudly rather than half-save a setting that redirects alerts.
 */
export function parseOperatorUpdate(
  body: unknown,
): { operator: LegacyOperator } | { clear: true } | { error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'Expected a JSON object.' };
  }
  const input = body as Record<string, unknown>;
  const known = ['name', 'email', 'clear'];
  const unknown = Object.keys(input).filter((k) => !known.includes(k));
  if (unknown.length > 0) return { error: `Unknown field: ${unknown.join(', ')}.` };

  if (input['clear'] !== undefined) {
    if (input['clear'] !== true) return { error: 'clear must be true when given.' };
    if (input['name'] !== undefined || input['email'] !== undefined) {
      return { error: 'Send either clear or the operator details, not both.' };
    }
    return { clear: true };
  }

  const name = input['name'];
  const email = input['email'];
  if (name === undefined || email === undefined) {
    return { error: "Send the operator's name and email together." };
  }
  // The registry's parser is the single validator (shape, length, lower-casing), so the route
  // and a direct settings write cannot disagree about what a valid operator is.
  const parsed = SETTINGS.operator.parse({ name, email });
  if (!parsed.ok) return { error: `Invalid operator: ${parsed.error}.` };
  if (isLinkedOperator(parsed.value)) return { error: "Send the operator's name and email together." };
  return { operator: parsed.value };
}
