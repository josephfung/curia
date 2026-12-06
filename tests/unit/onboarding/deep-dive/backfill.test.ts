import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { backfillContacts } from '../../../../src/onboarding/deep-dive/backfill.js';
import { BACKFILL_CAP } from '../../../../src/onboarding/deep-dive/limits.js';
import type { Correspondent, HistorySummary } from '../../../../src/onboarding/deep-dive/history-summary.js';

const logger = pino({ level: 'silent' });
const noOffice = async (): Promise<string[]> => [];
const PRINCIPAL = 'boss@example.org';

function person(email: string, over: Partial<Correspondent> = {}): Correspondent {
  return {
    email,
    name: null,
    domain: email.split('@')[1]!,
    kind: 'person',
    received: 3,
    sent: 2,
    twoWay: true,
    medianReplyMinutes: null,
    evidence: {},
    ...over,
  };
}

function summary(over: Partial<HistorySummary> = {}): HistorySummary {
  return {
    version: 1,
    generatedAt: '2026-11-23T00:00:00.000Z',
    window: { from: '2026-08-25T00:00:00.000Z', to: '2026-11-23T00:00:00.000Z' },
    coverage: { messagesRead: 0, eventsRead: 0, requests: 0, rateLimited: 0, errors: 0, truncated: false },
    principalAddresses: [PRINCIPAL],
    correspondents: [],
    unopened: [],
    handedOff: [],
    recurringMeetings: [],
    meetingShape: { medianMinutes: 0, bufferMinutesMedian: 0, keptClearBlocks: [], declinedOrMoved: 0, evidence: {} },
    timeSpent: [],
    voiceSample: [],
    ...over,
  };
}

function meeting(attendees: string[]): HistorySummary['recurringMeetings'][number] {
  return { title: 'Weekly sync', seriesId: 's1', cadence: 'weekly', minutesPerOccurrence: 30, attendees, evidence: {} };
}

function setup(opts: { existing?: string[]; linkError?: (email: string) => Error | undefined } = {}) {
  const existing = new Set((opts.existing ?? []).map((e) => e.toLowerCase()));
  let n = 0;
  const contactService = {
    resolveByChannelIdentity: vi.fn(async (_c: string, id: string) =>
      (existing.has(id.toLowerCase()) ? ({ contactId: 'x', kgNodeId: `node:${id.toLowerCase()}` } as never) : null)),
    createContactWithKgOutcome: vi.fn(async (o: { primaryEmail?: string | null }) => {
      const id = `c${++n}`;
      return { contact: { id, kgNodeId: `node:${o.primaryEmail ?? id}` } as never, kgNodeCreated: true };
    }),
    linkIdentity: vi.fn(async (o: { channelIdentifier: string }) => {
      const err = opts.linkError?.(o.channelIdentifier);
      if (err) throw err;
      return { verified: true } as never;
    }),
    deleteContact: vi.fn(async () => undefined),
    updateScoringFields: vi.fn(async () => undefined),
  };
  return contactService;
}

type Edge = { from: string; to: string; type: string; properties: Record<string, unknown>; source: string; confidence: number };

/**
 * Mints organization nodes by label. Its methods read their state through `this`, as the real
 * EntityMemory's do, so a caller that detaches a method from the object fails here too.
 */
class FakeEntityMemory {
  constructor(
    private readonly orgsByDomain: Map<string, string>,
    /** Organization nodes found by their (derived) label, with the domain they carry. */
    private readonly labelled: Map<string, { id: string; domain?: string }>,
    private readonly edges: Edge[],
  ) {}

  async findEntities(label: string) {
    const id = this.orgsByDomain.get(label);
    if (id) return [{ id, type: 'organization', properties: {} } as never];
    const l = this.labelled.get(label);
    return l ? [{ id: l.id, type: 'organization', properties: l.domain ? { domain: l.domain } : {} } as never] : [];
  }

  // createEntity dedups by label, as the real one does: a labelled node comes back as it is.
  async createEntity(o: { type: string; label: string; properties?: Record<string, unknown> }) {
    const l = this.labelled.get(o.label);
    if (l) return { entity: { id: l.id, type: o.type, properties: l.domain ? { domain: l.domain } : {} } as never, created: false };
    return { entity: { id: `org:${o.label}`, type: o.type, properties: o.properties ?? {} } as never, created: true };
  }

  async upsertEdge(from: string, to: string, type: string, properties: Record<string, unknown>, source: string, confidence: number) {
    this.edges.push({ from, to, type, properties, source, confidence });
    return { edge: {} as never, created: true };
  }
}

/** A knowledge graph that records the edges written. `entityMemory` holds the spies on its methods. */
function graph(opts: { principalNodeId?: string | null; orgs?: Record<string, string>; labelled?: Record<string, { id: string; domain?: string }> } = {}) {
  const edges: Edge[] = [];
  const memory = new FakeEntityMemory(new Map(Object.entries(opts.orgs ?? {})), new Map(Object.entries(opts.labelled ?? {})), edges);
  const entityMemory = {
    findEntities: vi.spyOn(memory, 'findEntities'),
    createEntity: vi.spyOn(memory, 'createEntity'),
    upsertEdge: vi.spyOn(memory, 'upsertEdge'),
  };
  const principalNodeId = opts.principalNodeId === undefined ? 'node:principal' : opts.principalNodeId;
  return { deps: { principalNodeId: async () => principalNodeId, entityMemory: memory }, edges, entityMemory };
}

const created = (svc: ReturnType<typeof setup>) =>
  svc.createContactWithKgOutcome.mock.calls.map((c) => (c as unknown as [Record<string, unknown>])[0]);

describe('backfillContacts', () => {
  it('creates contacts for two-way people only', async () => {
    const svc = setup();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({ correspondents: [person('ann@example.com', { name: ' Ann Lee ' }), person('bob@gmail.com')] }),
    );
    expect(result).toEqual({ created: 2, existing: 0, skipped: 0 });
    expect(created(svc)).toEqual([
      { displayName: 'Ann Lee', fallbackDisplayName: 'ann@example.com', source: 'email_participant', tier: 'known', primaryEmail: 'ann@example.com', organization: 'Example' },
      { displayName: 'bob@gmail.com', fallbackDisplayName: 'bob@gmail.com', source: 'email_participant', tier: 'known', primaryEmail: 'bob@gmail.com' },
    ]);
    expect(svc.linkIdentity).toHaveBeenCalledWith({ contactId: 'c1', channel: 'email', channelIdentifier: 'ann@example.com', source: 'email_participant' });
  });

  it('skips one-way, automated and organisation senders', async () => {
    const svc = setup();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({
        correspondents: [
          person('oneway@example.com', { sent: 0, twoWay: false }),
          person('noreply@example.com', { kind: 'automated' }),
          person('info@example.com', { kind: 'organization' }),
          person('real@example.com'),
        ],
      }),
    );
    expect(result.created).toBe(1);
    expect(created(svc).map((c) => c.primaryEmail)).toEqual(['real@example.com']);
  });

  it('adds recurring-meeting attendees with calendar_attendee source', async () => {
    const svc = setup();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({ correspondents: [person('ann@example.com')], recurringMeetings: [meeting(['Ann@Example.com', 'dee@example.net', PRINCIPAL])] }),
    );
    expect(result.created).toBe(2);
    // The principal wrote to Ann (#2227's evidence for known); an accepted invite is weaker (#2885).
    expect(created(svc).map((c) => [c.primaryEmail, c.source, c.tier])).toEqual([
      ['ann@example.com', 'email_participant', 'known'],
      ['dee@example.net', 'calendar_attendee', 'unknown'],
    ]);
    expect(svc.linkIdentity).toHaveBeenLastCalledWith({ contactId: 'c2', channel: 'email', channelIdentifier: 'dee@example.net', source: 'calendar_attendee' });
  });

  it('skips existing contacts', async () => {
    const svc = setup({ existing: ['ann@example.com'] });
    const result = await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger }, summary({ correspondents: [person('Ann@example.com'), person('bob@example.com')] }));
    expect(result).toEqual({ created: 1, existing: 1, skipped: 0 });
  });

  it('stops at BACKFILL_CAP highest-volume first', async () => {
    const svc = setup();
    const many = Array.from({ length: BACKFILL_CAP + 5 }, (_, i) =>
      person(`p${String(i).padStart(3, '0')}@example.com`, { received: 100 - Math.min(i, 90), sent: 1 }),
    ).reverse();
    const result = await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger }, summary({ correspondents: many }));
    expect(result.created).toBe(BACKFILL_CAP);
    expect(result.skipped).toBe(5);
    expect(created(svc)[0]!.primaryEmail).toBe('p000@example.com');
    const emails = created(svc).map((c) => c.primaryEmail);
    // received falls with the index until 90, so the highest indexes tie at the bottom: none of the last five is kept.
    expect(emails).not.toContain(`p${String(BACKFILL_CAP + 4).padStart(3, '0')}@example.com`);
  });

  it('keeps inspecting past the cap: existing contacts still count and get edges, new ones are skipped', async () => {
    const lines: string[] = [];
    const capture = pino({ level: 'info' }, { write: (l: string) => { lines.push(l); } });
    const fresh = Array.from({ length: BACKFILL_CAP + 2 }, (_, i) => person(`n${String(i).padStart(3, '0')}@example.com`, { received: 500, sent: 1 }));
    // Reached only after the cap: a recurring-meeting attendee who is already a contact.
    const svc = setup({ existing: ['late@example.net'] });
    const g = graph();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger: capture, graph: g.deps },
      summary({ correspondents: fresh, recurringMeetings: [meeting(['late@example.net'])] }),
    );
    expect(result).toEqual({ created: BACKFILL_CAP, existing: 1, skipped: 2 });
    expect(g.edges.some((e) => e.to === 'node:late@example.net' && e.type === 'collaborates_with')).toBe(true);
    const capped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === 'deep-dive backfill: cap reached');
    expect(capped).toHaveLength(1);
    expect(capped[0]).toMatchObject({ cap: BACKFILL_CAP, unreached: 2 });
  });

  it('reaches new people past existing contacts on a re-run', async () => {
    const busy = Array.from({ length: BACKFILL_CAP }, (_, i) => person(`old${i}@example.com`, { received: 500, sent: 1 }));
    const svc = setup({ existing: busy.map((c) => c.email) });
    const result = await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger }, summary({ correspondents: [...busy, person('new@example.com')] }));
    expect(result).toEqual({ created: 1, existing: BACKFILL_CAP, skipped: 0 });
    expect(created(svc).map((c) => c.primaryEmail)).toEqual(['new@example.com']);
  });

  it("never backfills the principal's addresses", async () => {
    const svc = setup();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({
        principalAddresses: [PRINCIPAL, 'Alias@Example.org'],
        correspondents: [person('BOSS@example.org'), person('alias@example.org')],
        recurringMeetings: [meeting(['boss@example.org', 'ALIAS@example.org'])],
      }),
    );
    expect(result).toEqual({ created: 0, existing: 0, skipped: 0 });
    expect(svc.resolveByChannelIdentity).not.toHaveBeenCalled();
  });

  it("never backfills Curia's own mailbox addresses, plus-addresses included", async () => {
    const svc = setup();
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: async () => ['Curia@example.com', 'assistant@example.net'], logger },
      summary({
        correspondents: [person('curia+triage@example.com'), person('ASSISTANT@example.net'), person('ann@example.com')],
        recurringMeetings: [meeting(['curia@EXAMPLE.com', 'dee@example.net'])],
      }),
    );
    expect(result).toEqual({ created: 2, existing: 0, skipped: 0 });
    expect(created(svc).map((c) => c.primaryEmail)).toEqual(['ann@example.com', 'dee@example.net']);
  });

  it('logs a skipped candidate by place and source, never by address', async () => {
    const lines: string[] = [];
    const capture = pino({ level: 'warn' }, { write: (l: string) => { lines.push(l); } });
    const svc = setup({ linkError: (e) => (e === 'bob@example.com' ? new Error('boom') : undefined) });
    await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger: capture },
      summary({ correspondents: [person('ann@example.com', { received: 9 }), person('bob@example.com')] }),
    );
    const skipped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === 'deep-dive backfill: skipped a candidate after an error')!;
    expect(skipped).toMatchObject({ index: 1, source: 'email_participant' });
    expect(JSON.stringify(skipped)).not.toContain('bob@');
  });

  it('skips Google room resources', async () => {
    const svc = setup();
    const room = 'c_188abc@resource.calendar.google.com';
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({ correspondents: [person(room)], recurringMeetings: [meeting([room.toUpperCase(), 'dee@example.net'])] }),
    );
    expect(result.created).toBe(1);
    expect(created(svc).map((c) => c.primaryEmail)).toEqual(['dee@example.net']);
  });

  it('seeds the message counts of a two-way correspondent, and none for a calendar-only attendee (#2885)', async () => {
    const svc = setup();
    await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({ correspondents: [person('ann@example.com', { received: 7, sent: 4 })], recurringMeetings: [meeting(['dee@example.net'])] }),
    );
    expect(svc.updateScoringFields).toHaveBeenCalledTimes(1);
    expect(svc.updateScoringFields).toHaveBeenCalledWith('c1', {
      inboundMessageCountDelta: 7,
      outboundMessageCountDelta: 4,
      contactConfidence: expect.any(Number),
    });
    const [, fields] = svc.updateScoringFields.mock.calls[0] as unknown as [string, { contactConfidence: number }];
    expect(fields.contactConfidence).toBeGreaterThan(0.03);
  });

  it('seeds the counts before the identity link, so the pairing callback it starts reads them', async () => {
    const svc = setup();
    await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger }, summary({ correspondents: [person('ann@example.com')] }));
    expect(svc.updateScoringFields.mock.invocationCallOrder[0]!).toBeLessThan(svc.linkIdentity.mock.invocationCallOrder[0]!);
  });

  it('keeps the contact when seeding its counts fails, and says so in the log', async () => {
    const lines: string[] = [];
    const capture = pino({ level: 'warn' }, { write: (l: string) => { lines.push(l); } });
    const svc = setup();
    svc.updateScoringFields.mockRejectedValueOnce(new Error('db down'));
    const result = await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger: capture }, summary({ correspondents: [person('ann@example.com')] }));
    expect(result).toEqual({ created: 1, existing: 0, skipped: 0 });
    expect(svc.deleteContact).not.toHaveBeenCalled();
    expect(lines.some((l) => l.includes('could not seed'))).toBe(true);
  });

  describe('knowledge-graph edges (#2885)', () => {
    it('links the principal to each correspondent, recurring-meeting co-attendees, and people to their organizations', async () => {
      const svc = setup({ existing: ['cy@acme.example'] });
      const g = graph({ orgs: { 'acme.example': 'org:acme' } });
      await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger, graph: g.deps },
        summary({
          correspondents: [person('ann@example.com', { received: 7, sent: 4 }), person('bob@gmail.com'), person('cy@acme.example')],
          recurringMeetings: [meeting(['ann@example.com', 'dee@example.net', PRINCIPAL])],
        }),
      );
      const edge = (from: string, to: string, type: string) => g.edges.find((e) => e.from === from && e.to === to && e.type === type);
      // Principal → each two-way correspondent, existing contacts included.
      for (const who of ['ann@example.com', 'bob@gmail.com', 'cy@acme.example']) {
        expect(edge('node:principal', `node:${who}`, 'relates_to'), who).toMatchObject({
          properties: expect.objectContaining({ relationship: 'correspondent' }),
          source: 'system:onboarding-deep-dive',
        });
      }
      expect(edge('node:principal', 'node:ann@example.com', 'relates_to')!.properties).toMatchObject({ sent: 4, received: 7 });
      // Principal → recurring-meeting co-attendees, whether or not they also write.
      expect(edge('node:principal', 'node:ann@example.com', 'collaborates_with')).toBeDefined();
      expect(edge('node:principal', 'node:dee@example.net', 'collaborates_with')).toBeDefined();
      expect(edge('node:principal', 'node:dee@example.net', 'relates_to')).toBeUndefined();
      // Person → organization for non-webmail domains: an existing org node is reused, one is made otherwise.
      expect(edge('node:cy@acme.example', 'org:acme', 'member_of')).toBeDefined();
      expect(edge('node:ann@example.com', 'org:Example', 'member_of')).toBeDefined();
      expect(g.edges.some((e) => e.from === 'node:bob@gmail.com' && e.type === 'member_of')).toBe(false);
      // One organization node per domain per run.
      const madeFor = (domain: string) =>
        g.entityMemory.createEntity.mock.calls.filter((c) => (c[0] as { properties?: { domain?: string } }).properties?.domain === domain);
      expect(madeFor('example.com')).toHaveLength(1);
      expect(madeFor('acme.example')).toHaveLength(0);
      for (const e of g.edges) expect(e.confidence).toBeGreaterThan(0);
    });

    it('writes no principal edges when the principal has no node, and still links organizations', async () => {
      const svc = setup();
      const g = graph({ principalNodeId: null });
      await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger, graph: g.deps }, summary({ correspondents: [person('ann@example.com')] }));
      expect(g.edges.map((e) => e.type)).toEqual(['member_of']);
    });

    it('writes no member_of self-loop for a role address whose contact is the organization node', async () => {
      const svc = setup();
      // A role address in a meeting (team@) routes to the organization node itself (contact-service org routing).
      svc.createContactWithKgOutcome.mockImplementation(async (o: { primaryEmail?: string | null }) =>
        ({ contact: { id: 'c-team', kgNodeId: o.primaryEmail === 'team@acme.example' ? 'org:acme' : `node:${o.primaryEmail}` } as never, kgNodeCreated: false }));
      const g = graph({ orgs: { 'acme.example': 'org:acme' } });
      await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger, graph: g.deps },
        summary({ recurringMeetings: [meeting(['team@acme.example'])] }),
      );
      expect(g.edges.some((e) => e.type === 'member_of')).toBe(false);
      expect(g.edges.some((e) => e.from === e.to)).toBe(false);
      // The principal still gets its co-attendee edge.
      expect(g.edges.map((e) => e.type)).toEqual(['collaborates_with']);
    });

    it('warns once when the principal has no node, and warns the summary when an edge failed', async () => {
      const lines: string[] = [];
      const capture = pino({ level: 'warn' }, { write: (l: string) => { lines.push(l); } });
      const svc = setup();
      const g = graph({ principalNodeId: null });
      g.entityMemory.upsertEdge.mockRejectedValueOnce(new Error('kg down'));
      await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger: capture, graph: g.deps },
        summary({ correspondents: [person('ann@example.com'), person('bob@example.net')] }),
      );
      const msgs = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(msgs.filter((l) => l.msg === "deep-dive backfill: the principal has no knowledge-graph node; writing no principal edges")).toHaveLength(1);
      expect(msgs.find((l) => l.msg === 'deep-dive backfill: knowledge-graph edges written')).toMatchObject({ failed: 1, principalEdges: false });
    });

    it('counts contacts left out of the graph for having no node', async () => {
      const lines: string[] = [];
      const capture = pino({ level: 'info' }, { write: (l: string) => { lines.push(l); } });
      const svc = setup({ existing: ['cy@example.com'] });
      svc.resolveByChannelIdentity.mockImplementation(async (_c: string, id: string) =>
        (id === 'cy@example.com' ? ({ contactId: 'x', kgNodeId: null } as never) : null));
      svc.createContactWithKgOutcome.mockImplementation(async () => ({ contact: { id: 'c1', kgNodeId: null } as never, kgNodeCreated: false }));
      await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger: capture, graph: graph().deps },
        summary({ correspondents: [person('ann@example.com'), person('cy@example.com')] }),
      );
      const done = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === 'deep-dive backfill: knowledge-graph edges written');
      expect(done).toMatchObject({ written: 0, noNode: 2 });
    });

    it('gives each domain its own organization node when two domains derive one label', async () => {
      const svc = setup();
      // 'Acme' is acme.com's node. acme.co.uk derives the same label, so createEntity would hand it back.
      const g = graph({ labelled: { Acme: { id: 'org:acme-com', domain: 'acme.com' } } });
      await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger, graph: g.deps },
        summary({ correspondents: [person('ann@acme.com'), person('bob@acme.co.uk')] }),
      );
      const members = g.edges.filter((e) => e.type === 'member_of');
      // The same-domain person reuses the node; the other company gets a node labelled by its domain.
      expect(members.map((e) => [e.from, e.to])).toEqual([
        ['node:ann@acme.com', 'org:acme-com'],
        ['node:bob@acme.co.uk', 'org:acme.co.uk'],
      ]);
      expect(g.entityMemory.createEntity).toHaveBeenCalledWith(expect.objectContaining({ label: 'acme.co.uk', properties: { domain: 'acme.co.uk' } }));
    });

    it('sets the domain on the organization nodes it creates', async () => {
      const svc = setup();
      const g = graph();
      await backfillContacts({ contactService: svc, officeAddresses: noOffice, logger, graph: g.deps }, summary({ correspondents: [person('ann@acme.com')] }));
      expect(g.entityMemory.createEntity).toHaveBeenCalledWith(expect.objectContaining({ type: 'organization', label: 'Acme', properties: { domain: 'acme.com' } }));
      expect(g.edges.find((e) => e.type === 'member_of')).toMatchObject({ to: 'org:Acme' });
    });

    it('a failed edge write is logged and does not stop the others or the contacts', async () => {
      const lines: string[] = [];
      const capture = pino({ level: 'warn' }, { write: (l: string) => { lines.push(l); } });
      const svc = setup();
      const g = graph();
      g.entityMemory.upsertEdge.mockRejectedValueOnce(new Error('kg down'));
      const result = await backfillContacts(
        { contactService: svc, officeAddresses: noOffice, logger: capture, graph: g.deps },
        summary({ correspondents: [person('ann@example.com'), person('bob@gmail.com')] }),
      );
      expect(result.created).toBe(2);
      expect(g.edges.length).toBeGreaterThan(0);
      const failed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === 'deep-dive backfill: could not write a knowledge-graph edge');
      expect(failed).toHaveLength(1);
      expect(JSON.stringify(failed)).not.toContain('ann@');
    });
  });

  it('rolls back a contact whose identity link fails', async () => {
    const dup = Object.assign(new Error('duplicate'), { code: '23505' });
    const svc = setup({ linkError: (e) => (e === 'ann@example.com' ? dup : e === 'bob@example.com' ? new Error('boom') : undefined) });
    const result = await backfillContacts(
      { contactService: svc, officeAddresses: noOffice, logger },
      summary({ correspondents: [person('ann@example.com'), person('bob@example.com'), person('cy@example.com')] }),
    );
    expect(result).toEqual({ created: 1, existing: 0, skipped: 2 });
    expect(svc.deleteContact).toHaveBeenCalledTimes(2);
    expect(svc.deleteContact).toHaveBeenCalledWith('c1', { archiveAnchoredNode: true });
  });
});
