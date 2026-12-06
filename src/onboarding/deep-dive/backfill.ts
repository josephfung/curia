// backfill.ts — create contacts from the deep-dive history summary (#2362).
//
// Candidates are the two-way person correspondents plus the attendees of recurring meetings,
// minus the principal's own addresses and calendar room resources. Creation mirrors the email
// adapter's participant path (`extractParticipants`): resolve, create, link, and on a failed
// link delete the contact again so no identity-less row is left behind (#946).
//
// Summary text is outsider-controlled (display names come from any sender): names are used only
// as display names, trimmed, with the email as the fallback; createContact sanitizes them again.
//
// Tier (#2885): a two-way correspondent is someone the principal has written to, the evidence
// #2227 (principal-acquaintance.ts) elevates to `known` on a first message, so they start `known`,
// with the summary's message counts seeded. A recurring-meeting attendee the principal never wrote
// to stays `unknown`: an accepted invite is weaker evidence.
//
// Edges (#2885): with a graph, the backfill also writes what the scan shows, so the principal's
// neighbourhood in the knowledge graph is not empty: principal → each two-way correspondent
// (`relates_to`, relationship `correspondent`), principal → recurring-meeting co-attendees
// (`collaborates_with`), and person → organization (`member_of`) for non-webmail domains. Existing
// contacts get them too. upsertEdge is idempotent, so a re-run only raises confidence.
import type { Logger } from '../../logger.js';
import type { ContactService } from '../../contacts/contact-service.js';
import { classifyEmailSender, deriveOrgLabelFromDomain } from '../../contacts/contact-service.js';
import { computeConfidence } from '../../contacts/confidence-scorer.js';
import { isNonOrgDomain } from '../../contacts/non-org-domains.js';
import type { EntityMemory } from '../../memory/entity-memory.js';
import { normalizeForComparison } from '../../channels/email/message-converter.js';
import { BACKFILL_CAP } from './limits.js';
import type { HistorySummary } from './history-summary.js';
import { domainOf, normaliseAddress } from './summary-util.js';

/** Where the backfill writes its knowledge-graph edges (#2885). */
export interface BackfillGraph {
  /** The principal's KG node, or null when the principal has none (then no principal edges). */
  principalNodeId: () => Promise<string | null>;
  entityMemory: Pick<EntityMemory, 'upsertEdge' | 'findEntities' | 'createEntity'>;
}

export interface BackfillDeps {
  contactService: Pick<ContactService, 'resolveByChannelIdentity' | 'createContactWithKgOutcome' | 'linkIdentity' | 'deleteContact' | 'updateScoringFields'>;
  /**
   * Curia's own mailbox addresses (every account, disabled ones included). Never a contact: the
   * email adapter skips the office's own address the same way, plus-addresses included.
   */
  officeAddresses: () => Promise<string[]>;
  /** Absent (no knowledge graph): contacts only, no edges. */
  graph?: BackfillGraph;
  logger: Logger;
}

export type Source = 'email_participant' | 'calendar_attendee';
export interface Candidate {
  email: string;
  name: string;
  source: Source;
  /** Messages from them and from the principal to them in the window (0 for a calendar-only attendee). */
  received: number;
  sent: number;
  /** Recurring meetings the principal shares with them. */
  sharedSeries: number;
}

/** Provenance of every edge the backfill writes. */
const EDGE_SOURCE = 'system:onboarding-deep-dive';

/** Google Calendar room and equipment resources show up as attendees; they are not people. */
const RESOURCE_DOMAIN = 'resource.calendar.google.com';

/**
 * The correspondents who write both ways (people only), busiest first, then the recurring-meeting
 * attendees not already listed, in the order of how many recurring meetings they attend.
 */
export function backfillCandidates(summary: HistorySummary, officeAddresses: readonly string[]): Candidate[] {
  const principal = new Set(summary.principalAddresses.map(normaliseAddress));
  const office = new Set(officeAddresses.map(normalizeForComparison));
  const usable = (email: string): boolean =>
    email !== '' && !principal.has(email) && !office.has(normalizeForComparison(email)) && domainOf(email) !== RESOURCE_DOMAIN;
  const out = new Map<string, Candidate>();

  const people = summary.correspondents
    .filter((c) => c.twoWay && c.kind === 'person')
    .map((c) => ({ c, email: normaliseAddress(c.email) }))
    .filter(({ email }) => usable(email))
    .sort((a, b) => b.c.received + b.c.sent - (a.c.received + a.c.sent) || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
  for (const { c, email } of people) {
    if (!out.has(email)) out.set(email, { email, name: (c.name ?? '').trim(), source: 'email_participant', received: c.received, sent: c.sent, sharedSeries: 0 });
  }

  const meetings = new Map<string, number>();
  for (const m of summary.recurringMeetings) {
    for (const a of new Set(m.attendees.map(normaliseAddress))) {
      // Only 'automated' is dropped: a role address (team@, info@) in a meeting is usually a real person's alias.
      if (usable(a) && classifyEmailSender(a) !== 'automated') meetings.set(a, (meetings.get(a) ?? 0) + 1);
    }
  }
  const attendees = [...meetings].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [email, series] of attendees) {
    const known = out.get(email);
    if (known) known.sharedSeries = series;
    else out.set(email, { email, name: '', source: 'calendar_attendee', received: 0, sent: 0, sharedSeries: series });
  }
  return [...out.values()];
}

export async function backfillContacts(
  deps: BackfillDeps,
  summary: HistorySummary,
): Promise<{ created: number; existing: number; skipped: number }> {
  const { contactService, logger } = deps;
  const all = backfillCandidates(summary, await deps.officeAddresses());
  let created = 0;
  let existing = 0;
  let skipped = 0;
  /** Each candidate's KG node, created or existing, for the edges written after the loop. */
  const nodes: Array<{ index: number; candidate: Candidate; kgNodeId: string }> = [];
  /** Contacts (created or existing) with no KG node, so left out of the edges. */
  let noNode = 0;

  /** New people left uncreated because the cap was reached. */
  let overCap = 0;

  // The cap limits contacts created, not candidates looked at: on a re-run the busiest people are
  // already contacts, and must not use up the cap before anyone new is reached. Past the cap the
  // loop keeps going, so an existing contact further down still gets its edges.
  for (const [index, candidate] of all.entries()) {
    const { email, name, source } = candidate;
    try {
      const found = await contactService.resolveByChannelIdentity('email', email);
      if (found) {
        existing++;
        if (found.kgNodeId) nodes.push({ index, candidate, kgNodeId: found.kgNodeId });
        else noNode++;
        continue;
      }
      if (created >= BACKFILL_CAP) {
        overCap++;
        continue;
      }
      const domain = domainOf(email);
      // The principal wrote to a two-way correspondent: known, as #2227 elevates them (see header).
      const tier = source === 'email_participant' ? 'known' : 'unknown';
      const { contact, kgNodeCreated } = await contactService.createContactWithKgOutcome({
        displayName: name || email,
        fallbackDisplayName: email,
        source,
        tier,
        primaryEmail: email,
        ...(domain !== '' && !isNonOrgDomain(domain) ? { organization: deriveOrgLabelFromDomain(domain) } : {}),
      });

      // Seed before linking: a verified link starts the pairing_confirmed confidence update without
      // waiting for it, and that update must read these counts. It recomputes the score with the
      // verified identity, so the one computed here assumes none. Never throws: a failed seed is
      // logged and the contact kept (a contact deleted below takes its seed with it).
      if (candidate.received + candidate.sent > 0) await seedCounts(deps, contact.id, candidate, tier, index);
      try {
        await contactService.linkIdentity({ contactId: contact.id, channel: 'email', channelIdentifier: email, source });
      } catch (linkErr) {
        const pgCode = (linkErr as { code?: string }).code;
        try {
          // Retire the KG node only if this call minted it: an adopted node carries older facts (ADR-040).
          await contactService.deleteContact(contact.id, { archiveAnchoredNode: kgNodeCreated });
        } catch (deleteErr) {
          logger.warn({ deleteErr, linkErr, orphanId: contact.id }, 'deep-dive backfill: could not clean up orphaned contact after linkIdentity failure');
        }
        if (pgCode !== '23505') throw linkErr;
        // A concurrent caller linked this address first: it is already a contact.
        logger.info({ orphanId: contact.id }, 'deep-dive backfill: concurrent link conflict, orphan removed');
        skipped++;
        continue;
      }
      created++;
      if (contact.kgNodeId) nodes.push({ index, candidate, kgNodeId: contact.kgNodeId });
      else noNode++;
    } catch (err) {
      // The address stays out of the log: the candidate's place and source identify it well enough.
      logger.warn({ err, index, source }, 'deep-dive backfill: skipped a candidate after an error');
      skipped++;
    }
  }
  if (overCap > 0) {
    skipped += overCap;
    logger.info({ cap: BACKFILL_CAP, unreached: overCap }, 'deep-dive backfill: cap reached');
  }
  if (deps.graph) await writeEdges(deps.graph, logger, summary, nodes, noNode);
  return { created, existing, skipped };
}

/**
 * Seed a new contact's message counts from the summary, so its confidence reflects the history
 * the scan read. lastSeenAt stays unset: the summary has no per-person dates. Best-effort: a
 * failure is logged and the contact kept.
 */
async function seedCounts(
  deps: BackfillDeps,
  contactId: string,
  candidate: Candidate,
  tier: 'known' | 'unknown',
  index: number,
): Promise<void> {
  try {
    const contactConfidence = computeConfidence({
      inboundMessageCount: candidate.received,
      outboundMessageCount: candidate.sent,
      lastSeenAt: null,
      tier,
      verifiedIdentityCount: 0,
      hasCeoStatedIdentity: false,
      now: new Date(),
    });
    await deps.contactService.updateScoringFields(contactId, {
      inboundMessageCountDelta: candidate.received,
      outboundMessageCountDelta: candidate.sent,
      contactConfidence,
    });
  } catch (err) {
    deps.logger.warn({ err, index, contactId }, 'deep-dive backfill: could not seed the message counts; the contact is kept');
  }
}

/** Confidence of a correspondent edge: 0.5, rising with volume to 0.9 at 20 messages. */
function correspondentConfidence(c: Candidate): number {
  return 0.5 + (Math.min(c.received + c.sent, 20) / 20) * 0.4;
}

/**
 * The organization node for exactly this domain, or null. Reused only on an exact domain match: a
 * node labelled with the domain, else one with the derived label whose `properties.domain` is this
 * domain. Otherwise one is created with the domain set. createEntity dedups by label, so when
 * acme.co.uk's derived label `Acme` already belongs to acme.com, the node is created under the
 * domain itself as its label; the lookup by domain above finds it on the next run.
 */
async function orgNodeFor(graph: BackfillGraph, logger: Logger, domain: string): Promise<string | null> {
  const memory = graph.entityMemory;
  const byDomain = (await memory.findEntities(domain)).find((n) => n.type === 'organization');
  if (byDomain) return byDomain.id;
  const label = deriveOrgLabelFromDomain(domain);
  const byLabel = (await memory.findEntities(label)).find((n) => n.type === 'organization' && n.properties['domain'] === domain);
  if (byLabel) return byLabel.id;
  const { entity } = await memory.createEntity({ type: 'organization', label, properties: { domain }, source: EDGE_SOURCE });
  if (entity.properties['domain'] === domain) return entity.id;
  logger.debug({ label }, 'deep-dive backfill: the derived organization label belongs to another domain; labelling by domain');
  const { entity: own } = await memory.createEntity({ type: 'organization', label: domain, properties: { domain }, source: EDGE_SOURCE });
  return own.properties['domain'] === domain ? own.id : null;
}

/**
 * Write the scan's relationships (see header). Each edge is best-effort and logged on failure by
 * the candidate's place, never its address: a missing edge costs a graph link, not the backfill.
 */
async function writeEdges(
  graph: BackfillGraph,
  logger: Logger,
  summary: HistorySummary,
  nodes: ReadonlyArray<{ index: number; candidate: Candidate; kgNodeId: string }>,
  noNode: number,
): Promise<void> {
  let principal: string | null = null;
  try {
    principal = await graph.principalNodeId();
    if (principal === null) logger.warn('deep-dive backfill: the principal has no knowledge-graph node; writing no principal edges');
  } catch (err) {
    logger.warn({ err }, "deep-dive backfill: could not read the principal's knowledge-graph node; writing no principal edges");
  }
  const window = { from: summary.window.from, to: summary.window.to };
  /** Organization node per domain (null: none for exactly this domain), resolved once per run (the loop is sequential). */
  const orgs = new Map<string, string | null>();
  let written = 0;
  let failed = 0;
  const edge = async (index: number, kind: string, write: () => Promise<unknown>): Promise<void> => {
    try {
      await write();
      written++;
    } catch (err) {
      failed++;
      logger.warn({ err, index, kind }, 'deep-dive backfill: could not write a knowledge-graph edge');
    }
  };

  for (const { index, candidate: c, kgNodeId } of nodes) {
    if (principal !== null) {
      const from = principal;
      if (c.source === 'email_participant') {
        await edge(index, 'correspondent', () => graph.entityMemory.upsertEdge(
          from, kgNodeId, 'relates_to', { relationship: 'correspondent', sent: c.sent, received: c.received, window }, EDGE_SOURCE, correspondentConfidence(c),
        ));
      }
      if (c.sharedSeries > 0) {
        await edge(index, 'recurring_meeting', () => graph.entityMemory.upsertEdge(
          from, kgNodeId, 'collaborates_with', { relationship: 'recurring_meeting', series: c.sharedSeries }, EDGE_SOURCE, 0.7,
        ));
      }
    }
    const domain = domainOf(c.email);
    if (domain !== '' && !isNonOrgDomain(domain)) {
      await edge(index, 'member_of', async () => {
        // A failed lookup is not cached: the next person at the domain tries again.
        let org = orgs.get(domain);
        if (org === undefined) {
          org = await orgNodeFor(graph, logger, domain);
          orgs.set(domain, org);
        }
        // No node for exactly this domain; or a role address (team@) that routes to the organization node itself: no self-loop.
        if (org === null || org === kgNodeId) return;
        return graph.entityMemory.upsertEdge(kgNodeId, org, 'member_of', { domain }, EDGE_SOURCE, 0.6);
      });
    }
  }
  const outcome = { written, failed, noNode, principalEdges: principal !== null };
  if (failed > 0) logger.warn(outcome, 'deep-dive backfill: knowledge-graph edges written');
  else logger.info(outcome, 'deep-dive backfill: knowledge-graph edges written');
}
