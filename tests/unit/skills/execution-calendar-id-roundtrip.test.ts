// A Google secondary calendar ID survives the execution layer's output sanitizing (#3012).
// IDs of the form c_<hex>@group.calendar.google.com used to come back from
// calendar-list-calendars as c_[REDACTED]@…, so the next calendar tool got the masked string.
// Here the ID the model sees in one result is the one the next tool receives. Synthetic IDs only.
import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { ExecutionLayer } from '../../../src/skills/execution.js';
import { ToolRegistry } from '../../../src/skills/registry.js';
import type { ToolHandler, ToolManifest } from '../../../src/skills/types.js';

const logger = pino({ level: 'silent' });

const CAL_TEAM = `c_${'0123456789abcdef'.repeat(4)}@group.calendar.google.com`;
const CAL_FAMILY = `c_${'fedcba9876543210'.repeat(4)}@group.calendar.google.com`;

function manifest(name: string, inputs: Record<string, string>): ToolManifest {
  return {
    name,
    description: 'test tool',
    version: '1.0.0',
    sensitivity: 'normal',
    action_risk: 'none',
    inputs,
    outputs: {},
    permissions: [],
    secrets: [],
    timeout: 5000,
  };
}

function setup() {
  const registry = new ToolRegistry();
  const listCalendars = vi.fn<ToolHandler['execute']>(async () => ({
    success: true,
    data: {
      calendars: [
        { id: CAL_TEAM, name: 'Team', isPrimary: false },
        { id: CAL_FAMILY, name: 'Family', isPrimary: false },
      ],
    },
  }));
  const register = vi.fn<ToolHandler['execute']>(async (ctx) => ({
    success: true,
    data: { registered: true, calendarId: (ctx.input as { calendarId: string }).calendarId },
  }));
  const createEvent = vi.fn<ToolHandler['execute']>(async () => ({ success: true, data: { eventId: 'evt-1' } }));
  registry.register(manifest('calendar-list-calendars', {}), { execute: listCalendars });
  registry.register(manifest('calendar-register', { calendarId: 'string' }), { execute: register });
  registry.register(manifest('calendar-create-event', { calendarId: 'string', title: 'string' }), { execute: createEvent });
  return { layer: new ExecutionLayer(registry, logger), register, createEvent };
}

describe('calendar ID round trip through the execution layer (#3012)', () => {
  it('list → register → create-event each see the real calendar ID', async () => {
    const { layer, register, createEvent } = setup();

    const listed = await layer.invoke('calendar-list-calendars', {}, undefined, { taskEventId: 'task-1' });
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    const calendars = (listed.data as { calendars: Array<{ id: string; name: string }> }).calendars;
    // Distinct and unmasked, as the model sees them.
    expect(calendars.map((c) => c.id)).toEqual([CAL_TEAM, CAL_FAMILY]);
    const team = calendars.find((c) => c.name === 'Team')!.id;

    const registered = await layer.invoke('calendar-register', { calendarId: team }, undefined, { taskEventId: 'task-1' });
    expect(registered.success).toBe(true);
    expect((register.mock.calls[0]![0].input as { calendarId: string }).calendarId).toBe(CAL_TEAM);
    if (!registered.success) return;
    const registeredId = (registered.data as { calendarId: string }).calendarId;
    expect(registeredId).toBe(CAL_TEAM);

    const created = await layer.invoke(
      'calendar-create-event',
      { calendarId: registeredId, title: 'Test event' },
      undefined,
      { taskEventId: 'task-1', humanApproved: true },
    );
    expect(created.success).toBe(true);
    expect((createEvent.mock.calls[0]![0].input as { calendarId: string }).calendarId).toBe(CAL_TEAM);
  });

  it('a tool error quoting the calendar ID keeps it intact', async () => {
    const registry = new ToolRegistry();
    registry.register(manifest('calendar-register', { calendarId: 'string' }), {
      execute: async (ctx) => ({
        success: false,
        error: `Calendar ${(ctx.input as { calendarId: string }).calendarId} is not visible to this account`,
      }),
    });
    const layer = new ExecutionLayer(registry, logger);
    const r = await layer.invoke('calendar-register', { calendarId: CAL_TEAM }, undefined, { taskEventId: 'task-1' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toContain(CAL_TEAM);
  });
});
