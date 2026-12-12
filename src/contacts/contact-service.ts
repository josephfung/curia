// src/contacts/contact-service.ts
//
// ContactService: CRUD operations for contacts and their channel identities,
// with automatic KG person-node creation and identity auto-verification.
//
// Follows the backend-interface pattern from WorkingMemory / KnowledgeGraphStore:
// - Private constructor, static factory methods
// - InMemoryContactBackend for tests, PostgresContactBackend for production
// - Business logic (auto-verify, KG linking) lives in ContactService,
//   backends are pure storage

import { randomUUID } from 'node:crypto';
import type { DbPool, DbPoolClient } from '../db/connection.js';
import type { Logger } from '../logger.js';
import type { EntityMemory } from '../memory/entity-memory.js';
import { sanitizeDisplayName } from '../skills/sanitize.js';
import { TIER_RANK, IdentityNotFoundError, ContactNotFoundError, StructuralContactMergeError } from './types.js';
import type {
  AuthOverride,
  Contact,
  ContactCanonicalFields,
  ContactTier,
  ContactKind,
  ContactMergedDetails,
  ChannelIdentity,
  ContactServiceOptions,
  CreateContactOptions,
  DedupConfidence,
  DuplicateCandidate,
  DuplicateCheck,
  DuplicatePair,
  DuplicateReason,
  GrantRecommendation,
  GrantRecommendationStatus,
  LinkIdentityOptions,
  MergeGoldenRecord,
  MergeProposal,
  MergeResult,
  ResolvedSender,
  IdentitySource,
  IdentityStatus,
  SystemRole,
  TierElevationReason,
} from './types.js';
import { jaroWinkler, normalizeDisplayName, type DedupService } from './dedup-service.js';
import type { ContactCalendar, CreateCalendarLinkOptions, ResolvedCalendar } from './calendar-types.js';
import { normalizeExclusionPair, type ExclusionPair } from './dedup-exclusions.js';
import { canonicalPairKey } from './dedup-pair-key.js';
import { comparableChannels, isNearMiss, sameIdentifier } from './identifier-near-miss.js';
import { PERSONAL_EMAIL_DOMAINS } from './non-org-domains.js';
import { normalizeTimezone } from '../time/timezone-normalize.js';

/** Outcome of re-pointing a merged-away contact's dedup exclusions onto the survivor. */
export interface ReattachExclusionsResult {
  /** Rows the loser held (all are removed from the loser). */
  removed: number;
  /** Rows carried across to the survivor. */
  moved: number;
  /** removed - moved: rulings discarded as superseded or already held by the survivor. */
  dropped: number;
}

/** Thrown when a caller provides invalid data for a contact field (e.g., primaryEmail not in CCI). */
export class ContactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContactValidationError';
  }
}

/**
 * A contact timezone that is not a zone the runtime can compute with and cannot be mapped to
 * one (normalizeTimezone returned null). A ContactValidationError, so callers that already fall
 * back to the KG on validation failure (extract-facts, memory-store) keep doing so; callers that
 * explain validation failures (contact-update) can tell it apart from the primaryEmail case.
 */
export class InvalidTimezoneError extends ContactValidationError {
  constructor(readonly value: string) {
    super(
      `"${value}" is not a recognized timezone. Use an IANA name such as "America/Toronto" or "Europe/London".`,
    );
    this.name = 'InvalidTimezoneError';
  }
}

/**
 * Normalize a timezone on its way into the contacts table (see normalizeTimezone). null and
 * undefined pass through: null clears the field, undefined leaves it untouched on a PATCH.
 */
function normalizeContactTimezone(value: string | null | undefined): string | null | undefined {
  if (value === null || value === undefined) return value;
  const normalized = normalizeTimezone(value);
  if (normalized === null) throw new InvalidTimezoneError(value);
  return normalized;
}

/**
 * A contact is "structural" when it represents a fixed part of the system topology
 * rather than an ordinary correspondent: the principal, an agent, or anything with a
 * non-null system_role. Such rows must never be deleted by a merge and a structural
 * primary's tier must never be downgraded by survivorship. Exported for unit testing.
 */
export function isStructuralContact(c: Pick<Contact, 'systemRole' | 'kind' | 'tier'>): boolean {
  return c.systemRole !== null || c.kind === 'principal' || c.kind === 'agent' || c.tier === 'principal';
}

/**
 * Tier survivorship of a merge — the one implementation, shared by mergeContacts
 * (computeGoldenRecord) and the KG node merge's multi-contact fold (src/kg-merge).
 *
 * A structural primary (principal/agent/system-role) always keeps its own tier — a merge
 * must never downgrade it, not even via blocked-wins: merging a 'blocked' duplicate into
 * the principal must not lock the principal out. For ordinary contacts, a 'blocked' tier
 * on any side wins (most restrictive, so a merge can never un-block a contact); otherwise
 * the more-capable (higher TIER_RANK) tier survives, the primary's on a tie, preserving any
 * explicit principal grant (trusted/principal).
 */
export function survivingTier(
  primary: Pick<Contact, 'systemRole' | 'kind' | 'tier'>,
  others: ReadonlyArray<Pick<Contact, 'tier'>>,
): ContactTier {
  if (isStructuralContact(primary)) return primary.tier;
  if (primary.tier === 'blocked' || others.some(c => c.tier === 'blocked')) return 'blocked';
  return others.reduce<ContactTier>((best, c) => (TIER_RANK[c.tier] > TIER_RANK[best] ? c.tier : best), primary.tier);
}

/**
 * The surviving contact row a merge writes: every mutable column except system_role,
 * which a merge never changes (see the structural-contact guard in mergeContacts).
 * Computed by the caller — mergeContacts from its golden record, the KG node merge
 * (src/kg-merge) from the user's resolutions — and written by mergeContactRowsInTx.
 */
export interface MergedContactRow {
  kgNodeId: string | null;
  displayName: string;
  role: string | null;
  notes: string | null;
  tier: ContactTier;
  kind: ContactKind;
  preferredName: string | null;
  title: string | null;
  organization: string | null;
  primaryEmail: string | null;
  primaryPhone: string | null;
  timezone: string | null;
  locale: string | null;
  location: string | null;
  pronouns: string | null;
  linkedinUrl: string | null;
  bio: string | null;
  birthday: string | null;
  contactConfidence: number;
  lastSeenAt: Date | null;
  inboundMessageCount: number;
  outboundMessageCount: number;
}

/**
 * Rows re-pointed (or dropped) by reattachContactReferences, per table. Before #2233 a
 * merge lost these: the FK cascades deleted calendars, grant recommendations and
 * conversation resolutions; SET NULL blanked task/voice/working-memory references; and
 * originator JSON kept naming the deleted contact.
 */
export const CONTACT_REFERENCE_KEYS = [
  'contact_calendars',
  'contact_calendars_demoted',
  'grant_recommendations',
  'grant_recommendations_dropped',
  'conversation_resolved_entities',
  'conversation_resolved_entities_dropped',
  'tasks_waiting_on',
  'voice_sessions',
  'working_memory',
  'originator_tasks',
  'originator_scheduled_jobs',
  'originator_bullpen_threads',
  'originator_secret_capture_tokens',
  'originator_pending_delegations',
  'outbound_context_recipients',
] as const;
export type ContactReferenceKey = (typeof CONTACT_REFERENCE_KEYS)[number];
export type ContactReferenceCounts = Record<ContactReferenceKey, number>;

export function emptyContactReferenceCounts(): ContactReferenceCounts {
  return Object.fromEntries(CONTACT_REFERENCE_KEYS.map(k => [k, 0])) as ContactReferenceCounts;
}

/** Rows that now point at the survivor (excludes the dropped / demoted tallies). */
export function countRepointedReferences(counts: ContactReferenceCounts): number {
  return CONTACT_REFERENCE_KEYS
    .filter(k => !k.endsWith('_dropped') && !k.endsWith('_demoted'))
    .reduce((sum, k) => sum + counts[k], 0);
}

/** What one contact fold changed, for logging and the node-merge result. */
export interface ContactRowMergeOutcome {
  exclusions: ReattachExclusionsResult;
  references: ContactReferenceCounts;
}

/** Canonical attribute keys copied by a contact merge (migration 048). */
const CANONICAL_ATTRIBUTE_KEYS = [
  'preferredName', 'title', 'organization', 'primaryEmail', 'primaryPhone', 'timezone',
  'locale', 'location', 'pronouns', 'linkedinUrl', 'bio', 'birthday',
] as const;

// ---------------------------------------------------------------------------
// Email sender classification (issue #946)
// ---------------------------------------------------------------------------
// Helpers to decide whether an email sender should be stored as a person or
// routed to an organization KG node. Exported for unit testing.

// The webmail list lives in non-org-domains.ts, shared with outreach linking (#2312).
export { PERSONAL_EMAIL_DOMAINS };

/**
 * Local-part prefixes that are unambiguously machine-generated: no-reply addresses,
 * mailing-system roles, bounce handlers, unsubscribe addresses.
 * Checked first — before the webmail-domain check — so noreply@gmail.com is
 * correctly classified as automated rather than person.
 */
const AUTOMATED_LOCAL_RE =
  /^(no[_.-]?reply|noreply|donotreply|do[_.-]not[_.-]?reply|mailer[_.-]?daemon|mailerdaemon|notifications?|alerts?|newsletters?|updates?|bounced?|bounces?|unsubscribe|postmaster|automated|auto)$/i;

/**
 * Local-part prefixes that belong to an org role address (support, billing, etc.)
 * but are NOT unambiguously automated. Matches → classify as organization.
 * hello/news kept here: too ambiguous to call automated (could be a real team).
 */
const NON_PERSON_LOCAL_RE =
  /^(info|support|hello|help|admin|contact|billing|feedback|news|team|sales|marketing|legal|security|service|services|order|orders|invoice|invoices|accounts?|system)$/i;

/**
 * Local-part pattern for a personal name address (first.last or first_last).
 * Two alphabetic words separated by a dot, underscore, or hyphen.
 */
const PERSON_LOCAL_RE = /^[a-zA-Z]+[._-][a-zA-Z]+$/;

/**
 * Classify an email sender as a person, an organization role address, or an
 * automated/bulk sender.
 *
 * Rules applied in order:
 * 1. Automated local-part pattern → 'automated' (checked BEFORE webmail domain
 *    so noreply@gmail.com is automated, not person)
 * 2. Personal webmail domain → 'person'
 * 3. Org/system role local-part pattern → 'organization'
 * 4. Local part looks like first.last name → 'person'
 * 5. Default → 'person' (conservative; false negative on org is less harmful
 *    than merging a real person under an org node)
 */
export function classifyEmailSender(email: string): 'person' | 'organization' | 'automated' {
  const atIdx = email.indexOf('@');
  if (atIdx === -1) return 'person'; // malformed — safe default

  const localPart = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1).toLowerCase();

  if (AUTOMATED_LOCAL_RE.test(localPart)) return 'automated';
  if (PERSONAL_EMAIL_DOMAINS.has(domain)) return 'person';
  if (NON_PERSON_LOCAL_RE.test(localPart)) return 'organization';
  if (PERSON_LOCAL_RE.test(localPart)) return 'person';
  return 'person'; // default
}

/**
 * Derive a human-readable label from an email domain.
 * Strips the TLD and capitalizes: 'github.com' → 'Github', 'stripe.io' → 'Stripe'.
 */
export function deriveOrgLabelFromDomain(domain: string): string {
  const name = domain.split('.')[0] ?? domain;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// -- Backend interface --

interface ContactServiceBackend {
  createContact(contact: Contact): Promise<void>;
  getContact(id: string): Promise<Contact | undefined>;
  findContactByName(name: string): Promise<Contact[]>;
  findContactByKgNodeId(kgNodeId: string): Promise<Contact | null>;
  findContactByRole(role: string): Promise<Contact[]>;
  findContactBySystemRole(systemRole: SystemRole): Promise<Contact | null>;
  listContacts(filters?: { tier?: ContactTier; kind?: ContactKind[]; limit?: number; offset?: number }): Promise<Contact[]>;
  updateContact(contact: Contact, client?: DbPoolClient): Promise<void>;
  createIdentity(identity: ChannelIdentity): Promise<void>;
  getIdentity(identityId: string): Promise<ChannelIdentity | null>;
  getIdentitiesForContact(contactId: string): Promise<ChannelIdentity[]>;
  /** Every identity on any of these channels, for the duplicate check (#2041). */
  listIdentitiesOnChannels(channels: string[]): Promise<ChannelIdentity[]>;
  resolveByChannelIdentity(channel: string, channelIdentifier: string): Promise<ResolvedSender | null>;
  unlinkIdentity(identityId: string): Promise<boolean>;
  setIdentityStatus(identityId: string, status: IdentityStatus): Promise<ChannelIdentity>;
  verifyIdentity(identityId: string): Promise<ChannelIdentity>;

  /**
   * Atomically elevate a contact's tier from 'unknown' to 'known'.
   * Guards against automated/agent kinds at DB level.
   * Returns true if the row was updated, false otherwise (already elevated, wrong tier, or excluded kind).
   */
  elevateTierToKnown(contactId: string, reason: TierElevationReason): Promise<boolean>;

  getAuthOverrides(contactId: string): Promise<Array<{ permission: string; granted: boolean }>>;
  createAuthOverride(override: AuthOverride, client?: DbPoolClient): Promise<void>;
  revokeAuthOverride(contactId: string, permission: string, client?: DbPoolClient): Promise<boolean>;

  // -- Grant recommendations (issue #952) --
  /** Insert a recommendation. Returns true if a row was written, false if the unique pair already existed. */
  createGrantRecommendation(rec: GrantRecommendation): Promise<boolean>;
  getGrantRecommendation(id: string): Promise<GrantRecommendation | null>;
  findGrantRecommendation(contactId: string, permission: string): Promise<GrantRecommendation | null>;
  listGrantRecommendations(filters?: { status?: GrantRecommendationStatus; limit?: number }): Promise<GrantRecommendation[]>;
  resolveGrantRecommendation(id: string, status: 'approved' | 'declined', resolvedBy: string, client?: DbPoolClient): Promise<boolean>;

  /**
   * Run a callback inside a single database transaction. The client is passed
   * into the callback and must be threaded through any backend calls that
   * should participate in the same transaction. For in-memory backends, JS is
   * single-threaded so the callback runs directly with no client.
   */
  withTransaction<T>(fn: (client?: DbPoolClient) => Promise<T>): Promise<T>;
  createCalendarLink(calendar: ContactCalendar): Promise<void>;
  deleteCalendarLink(nylasCalendarId: string): Promise<boolean>;
  getCalendarsForContact(contactId: string): Promise<ContactCalendar[]>;
  resolveCalendar(nylasCalendarId: string): Promise<ResolvedCalendar | null>;
  getPrimaryCalendar(contactId: string, principalMailboxId?: string): Promise<ContactCalendar | null>;
  getCalendarsForMailbox(principalMailboxId: string): Promise<ContactCalendar[]>;
  setCalendarMailbox(nylasCalendarId: string, principalMailboxId: string): Promise<boolean>;

  /**
   * Re-point all channel identities from fromContactId → toContactId.
   * Identities that would violate UNIQUE(channel, channelIdentifier) are deleted.
   * Pass `client` to enlist in a caller's transaction (mergeContacts does — #1695).
   */
  reattachIdentities(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<void>;

  /**
   * Re-point active auth overrides from fromContactId → toContactId.
   * If primary already has an override for the same permission, secondary's is discarded.
   * Pass `client` to enlist in a caller's transaction (#1695).
   */
  reattachAuthOverrides(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<void>;

  // -- Dedup exclusions (#1625, ADR-039) --

  /**
   * Record a dedup exclusion for an already-normalized ordered pair
   * (contactAId < contactBId, both lowercase — see normalizeExclusionPair).
   * Idempotent: returns false when the pair was already excluded.
   */
  addDedupExclusion(pair: ExclusionPair, decidedBy: string): Promise<boolean>;

  /** True when the normalized pair has an exclusion row. */
  hasDedupExclusion(pair: ExclusionPair): Promise<boolean>;

  /** Every exclusion row, in stored (normalized) order. */
  listDedupExclusions(): Promise<ExclusionPair[]>;

  /**
   * Re-point exclusion rows from fromContactId → toContactId during a merge,
   * renormalizing each pair into stored order. Rows that would become a self-pair
   * (the two merged contacts excluded against each other) or that would duplicate
   * an exclusion the survivor already holds are dropped.
   *
   * Returns the counts so the caller can log dropped rulings — a dropped row is a principal
   * decision leaving the ledger, and it must be visible to an operator, not only
   * explained in a comment.
   */
  reattachDedupExclusions(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<ReattachExclusionsResult>;

  /**
   * Re-point every other row that references fromContactId onto toContactId (#2233,
   * spec §6.2): calendars, grant recommendations, conversation resolutions, the SET NULL
   * reference columns and originator JSON. Rows that would collide with the survivor's
   * own are dropped (grant recommendations, conversation resolutions) or demoted (a
   * second primary calendar). Pass `client` to enlist in the merge transaction.
   */
  reattachContactReferences(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<ContactReferenceCounts>;

  /** Write a merge's surviving row, including the scoring counters updateContact leaves alone. */
  writeMergedContact(id: string, row: MergedContactRow, client?: DbPoolClient): Promise<void>;

  /**
   * Lock the given contact rows for a merge (SELECT … FOR UPDATE, ordered by id so two
   * merges touching the same rows queue instead of deadlocking) and return them as read
   * under the lock. Missing ids are simply absent. Pass the merge transaction's `client`.
   */
  lockContactsForMerge(ids: string[], client?: DbPoolClient): Promise<Contact[]>;

  /**
   * Delete a contact by ID. Call only after FK-referenced rows have been re-pointed.
   * Pass `client` to enlist in a caller's transaction (#1695).
   */
  deleteContact(id: string, client?: DbPoolClient): Promise<void>;

  /**
   * Update scoring-owned fields on a contact. Uses atomic increments for message
   * counts to avoid read-modify-write races. Only touches scoring-owned columns —
   * does not modify display_name, role, status, notes, or trust_level.
   */
  updateScoringFields(
    contactId: string,
    updates: {
      inboundMessageCountDelta?: number;
      outboundMessageCountDelta?: number;
      contactConfidence: number;
      lastSeenAt?: Date;
    },
  ): Promise<void>;
}

// -- Auto-verification sources --
// Per spec: ceo_stated, email_participant, crm_import, calendar_attendee are auto-verified.
// signal_participant is also auto-verified — Signal's phone-number identity is stronger than
// email (no header spoofing), so we trust the source number at the same level as email_participant.
// slack_participant is auto-verified — Slack user ids from the principal's workspace (ADR-033).
// sms_participant is NOT auto-verified — SMS From is spoofable (ADR-036); principal must verify.
// agent_called and agent_stated are NOT auto-verified — an agent typed the identifier. Their writers
// (contact-register; contact-create and contact-link-identity) pass `verified` explicitly: true only
// when the identifier occurs in text the model did not write (a message a person sent, a source-tool
// result), so a typo is never verified (#2061, ADR-047). A new writer of either source stores
// unverified unless it runs that check.
// outbound_recipient is NOT auto-verified — the address was not read from a message
// header that passed the reply checks (#2033, ADR-047). email-reply records
// email_participant, which is auto-verified, only when the From is not an owned
// mailbox, SPF/DKIM/DMARC all pass, and the duplicate check is clear (#2071).
// An agent re-stating an outbound_recipient address with contact-link-identity verifies it (#2041).
// A later reply that meets the same bar verifies the existing identity in place.
// Only self_claimed cannot be force-verified.
const AUTO_VERIFIED_SOURCES: ReadonlySet<IdentitySource> = new Set([
  'ceo_stated',
  'email_participant',
  'signal_participant',
  'slack_participant',
  'crm_import',
  'calendar_attendee',
]);

/**
 * Jaro-Winkler score (0-1, on names normalized by normalizeDisplayName) at which a
 * display name counts as a likely mistyping of an existing contact's (#2041). The
 * check lists the contact as a `similar_name` candidate; the agent can still name it
 * in distinct_from.
 *
 * Why 0.95. The scores sit in two groups with a gap between them:
 *   typos of one person:  Priya Natarajan / Priya Natrajan  0.958
 *                         Jenna Torres / Jena Torres        0.981
 *                         Michael O'Connor / Micheal O'Connor  0.987
 *   two people who share a first name or a surname:
 *                         David Kim / David King            0.938
 *                         Sarah Johnson / Sarah Jones       0.936
 *                         Alex Morgan / Alex Martin         0.905
 *                         Pat Principal / Sam Principal     0.852
 * 0.95 is inside the gap. It catches a one-letter typo after the first letter in a
 * name of about eight or more characters; shorter names and first-letter typos can
 * fall below it, and a few different people with one-letter-apart names of 8+
 * characters can land above it (Wei Chen / Wei Chan, 0.95). Raising it to 0.96
 * would miss "Natrajan"; lowering it
 * to 0.93 would list Sarah Jones and David King. The dedup scan's cut-offs (0.7 and
 * 0.9, dedup-service.ts) apply to a combined score and are too loose for a check
 * that interrupts an agent's write. Some different people still score above 0.95
 * (Michael Brown / Michelle Brown, 0.956); distinct_from clears those.
 */
export const NAME_NEAR_MISS_THRESHOLD = 0.95;

/** Canonical fields the principal's prompt block reads. A write to one refreshes it. */
export const PRINCIPAL_PROMPT_FIELDS = ['primaryEmail', 'preferredName', 'title', 'pronouns'] as const;

/**
 * Canonical fields whose change on the principal triggers the principal refresh: the prompt
 * fields, plus the home timezone that inbox triage and meeting minutes read from the refreshed
 * holder. Without timezone here, a console fix of a bad timezone needed a restart to take effect.
 */
export const PRINCIPAL_REFRESH_FIELDS = [...PRINCIPAL_PROMPT_FIELDS, 'timezone'] as const;

/**
 * ContactService manages the lifecycle of contacts and their channel identities.
 *
 * Key behaviors:
 * - Auto-creates a KG person node when a contact is created (if entityMemory is available
 *   and no kgNodeId is provided)
 * - Auto-verifies identities from trusted sources (ceo_stated, email_participant, etc.)
 * - Resolves inbound senders by channel + identifier for dispatch routing
 */
/**
 * R42 (#2475): an address the principal no longer holds (a defunct or bounced identity, e.g.
 * a removed work mailbox now the employer's) still resolves to the principal's contact, but
 * never with principal standing: no system role, tier 'unknown', kind 'person'. Otherwise its
 * mail would run as a live principal turn at principal tier. Other contacts are unchanged.
 */
function withoutPrincipalStandingUnlessActive(active: boolean, resolved: ResolvedSender): ResolvedSender {
  if (active) return resolved;
  return {
    ...resolved,
    systemRole: resolved.systemRole === 'principal' ? null : resolved.systemRole,
    tier: resolved.tier === 'principal' ? 'unknown' : resolved.tier,
    kind: resolved.kind === 'principal' ? 'person' : resolved.kind,
  };
}

export class ContactService {
  private onContactMerged?: (primaryId: string, secondaryId: string, mergedAt: Date, details?: ContactMergedDetails) => void;
  private onIdentityVerified?: (contactId: string) => void;
  /**
   * Whether a contact is the operator's (operator conversations): set at boot from the `operator`
   * setting. Throws when it cannot tell, so callers fail closed. Unset means no operator wiring.
   */
  private operatorCheck: (contactId: string) => Promise<boolean> = async () => false;
  private onIdentitiesChanged?: (contactId: string) => void | Promise<void>;
  private onContactElevated?: (contactId: string, reason: TierElevationReason) => void;
  private dedupService?: DedupService;
  private onDuplicateDetected?: (
    newContactId: string,
    matchContactId: string,
    confidence: DedupConfidence,
    reason: string,
  ) => void;

  private constructor(
    private backend: ContactServiceBackend,
    private entityMemory: EntityMemory | undefined,
    private logger?: Logger,
    options?: ContactServiceOptions,
  ) {
    this.onContactMerged = options?.onContactMerged;
    this.onIdentityVerified = options?.onIdentityVerified;
    this.onIdentitiesChanged = options?.onIdentitiesChanged;
    this.onContactElevated = options?.onContactElevated;
    this.dedupService = options?.dedupService;
    this.onDuplicateDetected = options?.onDuplicateDetected;
  }

  /** Fire-and-forget maybe-async callback. Never fails the caller (#1514). */
  private invokeNonFatalCallback(
    label: string,
    callback: (() => void | Promise<void>) | undefined,
    context: Record<string, unknown>,
  ): void {
    if (!callback) return;
    try {
      const maybePromise = callback();
      if (maybePromise instanceof Promise) {
        maybePromise.catch(err => {
          this.logger?.warn({ err, ...context }, `${label} callback rejected (non-fatal)`);
        });
      }
    } catch (err) {
      this.logger?.warn({ err, ...context }, `${label} callback threw (non-fatal)`);
    }
  }

  /** Fire-and-forget identity-mutation notifier (#1514). Never fails the caller. */
  private notifyIdentitiesChanged(contactId: string): void {
    this.invokeNonFatalCallback(
      'onIdentitiesChanged',
      this.onIdentitiesChanged
        ? () => this.onIdentitiesChanged!(contactId)
        : undefined,
      { contactId },
    );
  }

  /**
   * Ask identity subscribers to reload after a committed write to a column the
   * principal prompt block shows: `primary_email` (#1950), or the profile's
   * `preferred_name`, `title` and `pronouns` (#2226). None is an identity row,
   * so link/unlink would not otherwise refresh the block.
   */
  notePrimaryEmailChanged(contactId: string): void {
    this.notifyIdentitiesChanged(contactId);
  }

  /** Create a Postgres-backed instance for production use */
  static createWithPostgres(
    pool: DbPool,
    entityMemory: EntityMemory | undefined,
    logger: Logger,
    options?: ContactServiceOptions,
  ): ContactService {
    return new ContactService(new PostgresContactBackend(pool, logger), entityMemory, logger, options);
  }

  /** Create an in-memory instance for testing.
   *  `logger` is optional and off by default — pass one only when a test needs to assert
   *  on a log line (e.g. the dedup-exclusion override warning in mergeContacts). */
  static createInMemory(
    entityMemory?: EntityMemory,
    options?: ContactServiceOptions,
    logger?: Logger,
  ): ContactService {
    return new ContactService(new InMemoryContactBackend(), entityMemory, logger, options);
  }

  /**
   * For a business email address, resolve or create an organization KG node and
   * return its ID along with the 'organization' kind. Returns null when the sender
   * should be treated as a person (personal webmail domain, firstname.lastname address,
   * or no entityMemory available).
   *
   * @param email          The sender's email address (used for classification + domain lookup)
   * @param safeName       Sanitized display name (used as org label when human-readable)
   * @param rawDisplayName Original display name before sanitization (used to detect email-shaped names)
   * @param source         Provenance tag for newly created KG nodes
   *
   * Resolution order:
   *   1. classifyEmailSender() → null if person
   *   2. findEntities(domain) filtered to 'organization' → existing node
   *   3. findEntities(safeName) filtered to 'organization' → existing node (human-readable names only)
   *   4. createEntity('organization') → new node
   */
  private async resolveOrCreateOrgNode(
    email: string,
    safeName: string,
    rawDisplayName: string,
    source: string,
  ): Promise<{ kgNodeId: string; kind: ContactKind } | null> {
    if (!this.entityMemory) return null;

    if (classifyEmailSender(email) !== 'organization') return null;

    const atIdx = email.indexOf('@');
    if (atIdx === -1) return null;
    // Normalise to lowercase so 'Github.com' and 'github.com' resolve to the same node.
    const domain = email.slice(atIdx + 1).toLowerCase();

    try {
      // Try domain as label (e.g. 'github.com' → existing 'github.com' org node)
      const domainMatches = await this.entityMemory.findEntities(domain);
      const domainOrg = domainMatches.find((n) => n.type === 'organization');
      if (domainOrg) return { kgNodeId: domainOrg.id, kind: 'organization' };

      // The raw display name (before sanitization) tells us whether the caller used a
      // human-readable name like "GitHub" or fell back to the email address itself.
      // Sanitization strips '@', so the safe check is on the pre-sanitization value.
      const rawIsEmailShaped = rawDisplayName.includes('@');

      if (!rawIsEmailShaped) {
        // Try the human-readable display name as a label
        const nameMatches = await this.entityMemory.findEntities(safeName);
        const nameOrg = nameMatches.find((n) => n.type === 'organization');
        if (nameOrg) return { kgNodeId: nameOrg.id, kind: 'organization' };
      }

      // Create a new organization node. Use the human-readable display name when
      // available; otherwise derive a label from the domain.
      const orgLabel = rawIsEmailShaped ? deriveOrgLabelFromDomain(domain) : safeName;
      const { entity } = await this.entityMemory.createEntity({
        type: 'organization',
        label: orgLabel,
        properties: { domain },
        source,
      });
      return { kgNodeId: entity.id, kind: 'organization' };
    } catch (err) {
      // Programming errors (wrong arg types, shape mismatches) indicate a bug and
      // should propagate rather than being silently swallowed as a "KG is down" case.
      if (err instanceof TypeError || err instanceof RangeError) throw err;

      // KG I/O failures (DB unavailable, transient network error) are best-effort:
      // fall through to person-node creation rather than blocking contact creation.
      this.logger?.error(
        { err, email, domain, step: 'resolveOrCreateOrgNode' },
        'resolveOrCreateOrgNode: KG operation failed — falling back to person node',
      );
      return null;
    }
  }

  /**
   * Mint a fresh contact-anchored person node after losing a race for an existing one
   * (ADR-040). Anchored nodes sit outside idx_kg_nodes_unique, so this cannot collide on
   * the label no matter how many namesakes are already stored.
   *
   * Returns null rather than throwing: this runs inside createContact's 23505 recovery,
   * and a contact with no KG link is a degraded contact, whereas a thrown error is no
   * contact at all. A null is logged by the caller with the full collision context.
   */
  private async mintAnchoredNodeForContact(
    contact: Contact,
    source: string,
  ): Promise<string | null> {
    if (!this.entityMemory) return null;
    try {
      const entity = await this.entityMemory.createAnchoredEntity({
        type: 'person',
        label: contact.displayName,
        properties: contact.role ? { role: contact.role } : {},
        source,
      });
      return entity.id;
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) throw err;
      this.logger?.error(
        { err, contactId: contact.id, step: 'mintAnchoredNodeForContact' },
        'createContact: could not mint a replacement KG node after a link collision',
      );
      return null;
    }
  }

  /**
   * ADR-040 adoption: claim an existing *unanchored* person node whose label matches, so
   * a new contact inherits facts Curia already accumulated about that name (learned from
   * an email body, say) instead of starting empty.
   *
   * Returns the adopted node id, or undefined when there is nothing safe to adopt — the
   * caller then mints a fresh anchored node. "Nothing safe" covers three cases, and all
   * three must mint rather than share:
   *   - no label match at all;
   *   - every match is already anchored to some other contact (the case that used to
   *     produce a nodeless contact, which is the whole reason #1694 exists);
   *   - two or more unanchored candidates of the right type. Aliases carry no cross-node
   *     uniqueness, so this is reachable; picking one would be the same silent
   *     first-match guess resolveOrCreate stopped making in #1705.
   *
   * Adoption itself is a compare-and-set inside the store, so two contacts racing for one
   * node cannot both win — the loser sees false here and mints.
   *
   * KG I/O failures return undefined rather than propagating: falling back to a fresh
   * node loses an inheritance, while failing the create loses the contact.
   */
  private async adoptUnanchoredPersonNode(
    safeName: string,
    role: string | null | undefined,
  ): Promise<string | undefined> {
    if (!this.entityMemory) return undefined;

    try {
      const matches = await this.entityMemory.findEntities(safeName);
      const candidates = matches.filter(
        n => n.type === 'person' && n.identitySource === 'label',
      );

      if (candidates.length !== 1) {
        if (candidates.length > 1) {
          this.logger?.warn(
            { displayName: safeName, candidateIds: candidates.map(n => n.id) },
            'createContact: several unanchored person nodes share this label — minting a fresh node rather than guessing',
          );
        }
        return undefined;
      }

      const candidate = candidates[0]!;

      // identity_source = 'label' is a proxy for "no contact owns this", and a proxy can
      // be wrong: any node inserted without an explicit identity_source defaults to the
      // label tier even when a contact points at it. Ask the contacts table directly
      // rather than trusting the tier alone — adopting a node out from under an existing
      // contact is the one outcome ADR-040 forbids outright.
      const owner = await this.backend.findContactByKgNodeId(candidate.id);
      if (owner) {
        this.logger?.warn(
          { displayName: safeName, nodeId: candidate.id, ownerContactId: owner.id },
          'createContact: label-tier KG node is already claimed by a contact — not adopting; '
            + 'this is an ADR-040 invariant violation worth investigating',
        );
        return undefined;
      }

      if (!(await this.entityMemory.adoptEntity(candidate.id))) {
        // Lost the race, or the node was archived between the lookup and the CAS.
        this.logger?.info(
          { displayName: safeName, nodeId: candidate.id },
          'createContact: KG node was claimed before adoption — minting a fresh node',
        );
        return undefined;
      }

      // Apply the role only when the node does not already carry one: the existing node
      // may have been created without one (extract-relationships always passes empty
      // properties), but a role already there is better-sourced than ours.
      if (role && !candidate.properties.role) {
        try {
          await this.entityMemory.updateNode(candidate.id, {
            properties: { ...candidate.properties, role },
          });
        } catch (err) {
          // Non-fatal: the adoption is already committed and is the valuable part.
          this.logger?.warn(
            { err, nodeId: candidate.id, step: 'adoptUnanchoredPersonNode_role' },
            'createContact: adopted KG node but could not apply role property',
          );
        }
      }

      this.logger?.info(
        { displayName: safeName, nodeId: candidate.id },
        'createContact: adopted an unanchored KG node as this contact\'s identity',
      );
      return candidate.id;
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) throw err;
      this.logger?.error(
        { err, displayName: safeName, step: 'adoptUnanchoredPersonNode' },
        'createContact: KG adoption lookup failed — minting a fresh node instead',
      );
      return undefined;
    }
  }

  /**
   * Create a new contact. If entityMemory is available and no kgNodeId is provided,
   * auto-creates or resolves a KG node and links it to the contact. When primaryEmail
   * is set and classifies as an org sender, routes to an organization KG node instead
   * of minting a person node.
   */
  async createContact(options: CreateContactOptions): Promise<Contact> {
    return (await this.createContactWithKgOutcome(options)).contact;
  }

  /**
   * `createContact`, plus whether the KG node it linked was MINTED here or was already
   * there (adopted, caller-supplied, or a shared organization node).
   *
   * Orphan-cleanup paths need this. When `linkIdentity` loses its race they delete the
   * contact, and what should happen to the node depends entirely on where it came from: a
   * node minted moments ago for this failed attempt should go with it, whereas an adopted
   * one may carry facts and edges accrued long before and is not ours to remove. Since
   * ADR-040 a minted anchored node also never decays, so leaving it behind is a permanent
   * leak that makes later resolution ambiguous — the reason this is threaded rather than
   * left to a periodic sweep.
   */
  async createContactWithKgOutcome(
    options: CreateContactOptions,
  ): Promise<{ contact: Contact; kgNodeCreated: boolean }> {
    const now = new Date();
    // Set only where this call actually mints a node. Adoption, an explicit kgNodeId and
    // organization routing all leave it false: those nodes outlive this contact.
    let kgNodeCreated = false;

    // Validated before any KG node is minted, so a rejected timezone leaves nothing behind.
    const timezone = normalizeContactTimezone(options.timezone) ?? null;

    // Defense-in-depth: sanitize display names at storage time to prevent
    // stored prompt injection. External sources (email participants, CRM imports)
    // may contain arbitrary content in the name field. See issue #39.
    const safeName = sanitizeDisplayName(
      options.displayName,
      options.fallbackDisplayName,
    );

    // Log when sanitization modifies a display name — important for debugging
    // "why is this contact named X?" questions and for audit-trailing blocked
    // prompt injection attempts.
    if (safeName !== options.displayName && this.logger) {
      // Truncate and strip newlines from the raw value before logging to prevent
      // log injection (a crafted name with embedded newlines + JSON could forge
      // synthetic log entries in line-oriented log viewers).
      const safeOriginal = options.displayName.slice(0, 500).replace(/[\r\n]/g, '\\n');
      this.logger.warn(
        { original: safeOriginal, sanitized: safeName, source: options.source },
        'Display name was modified by sanitization',
      );
    }

    // Resolve a KG node. Priority:
    //   1. Explicit kgNodeId provided by caller — use as-is (no lookup needed)
    //   2. primaryEmail classifies as automated → set kind='automated', skip KG org node
    //   3. primaryEmail set and classifies as org → resolveOrCreateOrgNode()
    //   4. Fall through to person-node auto-creation
    let kgNodeId: string | null = options.kgNodeId ?? null;
    let resolvedKind: ContactKind = options.kind ?? 'person';

    if (!kgNodeId && this.entityMemory) {
      if (options.primaryEmail) {
        // Automated senders (noreply, mailer-daemon, etc.) have no org node worth linking.
        // Skip resolveOrCreateOrgNode entirely and set kind directly. The person-node
        // fallback below will still run so the contact gets a KG node, just a person-type one.
        if (classifyEmailSender(options.primaryEmail) === 'automated') {
          resolvedKind = 'automated';
          this.logger?.debug(
            { email: options.primaryEmail, requestedKind: options.kind },
            'createContact: automated sender — skipping org KG node',
          );
        } else {
          const orgResult = await this.resolveOrCreateOrgNode(
            options.primaryEmail,
            safeName,
            options.displayName,
            options.source,
          );
          if (orgResult) {
            kgNodeId = orgResult.kgNodeId;
            resolvedKind = orgResult.kind;
            if (options.kind && options.kind !== orgResult.kind) {
              // Warn when caller explicitly passed a kind that was overridden — this
              // is likely a caller bug (e.g. passing kind:'person' for an org email).
              this.logger?.warn(
                { requestedKind: options.kind, resolvedKind: orgResult.kind, email: options.primaryEmail },
                'createContact: org routing overrode caller-supplied kind',
              );
            } else {
              // Debug trace on every org routing application so misclassifications
              // are detectable retroactively even when kind defaulted to 'person'.
              this.logger?.debug(
                { resolvedKind: orgResult.kind, email: options.primaryEmail },
                'createContact: org routing applied',
              );
            }
          }
        }
      }

      // If no org node was resolved, resolve a person KG node under the ADR-040
      // adoption rule: adopt an unanchored node whose label matches, otherwise mint a
      // fresh anchored one. Never take a node that already belongs to another contact.
      if (!kgNodeId) {
        const adopted = await this.adoptUnanchoredPersonNode(safeName, options.role);
        if (adopted) {
          kgNodeId = adopted;
        } else {
          const entity = await this.entityMemory.createAnchoredEntity({
            type: 'person',
            label: safeName,
            properties: options.role ? { role: options.role } : {},
            source: options.source,
          });
          kgNodeId = entity.id;
          kgNodeCreated = true;
        }

        // Org routing did not fire or returned null (KG transient failure), so we fell
        // back to a person node. Downgrade kind to 'person' to match the node type.
        // Note: kind='automated' is intentionally left unchanged here — automated contacts
        // use person-type KG nodes by design; the downgrade guard only applies to org routing.
        if (resolvedKind === 'organization') {
          this.logger?.warn(
            { requestedKind: options.kind, email: options.primaryEmail },
            'createContact: org routing did not resolve an org node — downgrading kind to person',
          );
          resolvedKind = 'person';
        }
      }
    }

    // Tier for new contacts. If `tier` is explicitly provided, use it directly.
    // Otherwise default to 'known' (the former status='confirmed' default).
    //
    // 'trusted' and 'principal' are capability grants, not creation-time states:
    // 'trusted' is a deliberate principal grant (#952) and 'principal' is structural
    // (derived from system_role, set by bootstrap). Enforce that invariant here so a
    // caller cannot mint a high-capability contact in a single createContact() call —
    // a contact must be created at a lower tier and elevated explicitly afterwards.
    if (options.tier === 'trusted' || options.tier === 'principal') {
      throw new ContactValidationError(
        `createContact cannot create a contact directly at tier '${options.tier}'; ` +
          `create at 'known'/'unknown'/'blocked' and elevate via setTier()/grant or bootstrap.`,
      );
    }
    const contactTier: ContactTier = options.tier ?? 'known';

    // Derive kind: org routing in resolveOrCreateOrgNode() takes precedence over
    // the caller-supplied kind, which in turn overrides the 'person' default.
    const contactKind: ContactKind = resolvedKind;

    const contact: Contact = {
      id: randomUUID(),
      kgNodeId,
      displayName: safeName,
      role: options.role ?? null,
      // system_role is set only by bootstrap via direct SQL or updateContact; new contacts
      // created through the normal flow always start with null and get assigned explicitly.
      systemRole: null,
      tier: contactTier,
      kind: contactKind,
      // Trust scoring fields default to zero/null on creation; updated by the scoring pipeline
      contactConfidence: 0,
      lastSeenAt: null,
      inboundMessageCount: 0,
      outboundMessageCount: 0,
      notes: options.notes ?? null,
      createdAt: now,
      updatedAt: now,
      // Canonical fields (migration 048)
      preferredName: options.preferredName ?? null,
      title: options.title ?? null,
      organization: options.organization ?? null,
      primaryEmail: options.primaryEmail?.toLowerCase() ?? null,
      primaryPhone: options.primaryPhone ?? null,
      timezone,
      locale: options.locale ?? null,
      location: options.location ?? null,
      pronouns: options.pronouns ?? null,
      linkedinUrl: options.linkedinUrl ?? null,
      bio: options.bio ?? null,
      birthday: options.birthday ?? null,
    };

    try {
      await this.backend.createContact(contact);
    } catch (err) {
      const pgCode = (err as { code?: string }).code;
      const constraint = (err as { constraint?: string }).constraint;
      // idx_contacts_kg_node_unique fires when the node we resolved was claimed by
      // another contact between our lookup and this INSERT — two people both named
      // "Alice Smith", or a lost adoption race.
      //
      // Before ADR-040 the retry dropped the link and stored kg_node_id = NULL, leaving a
      // contact that could hold no facts, relationships or entity-context enrichment.
      // That is the behaviour #1694 exists to remove: retry with a FRESH anchored node
      // instead. Anchored nodes are exempt from label uniqueness, so minting one cannot
      // collide however many namesakes already exist.
      if (pgCode === '23505' && constraint === 'idx_contacts_kg_node_unique') {
        const replacement = await this.mintAnchoredNodeForContact(contact, options.source);
        kgNodeCreated = replacement !== null;
        this.logger?.warn(
          {
            contactId: contact.id,
            claimedKgNodeId: contact.kgNodeId,
            replacementKgNodeId: replacement,
            contactKind: contact.kind,
          },
          replacement
            ? 'KG node already claimed by another contact — minted a fresh anchored node for this contact'
            : 'KG node already claimed by another contact and minting a replacement failed — creating contact without KG link',
        );
        contact.kgNodeId = replacement;
        // Only downgrade kind when we genuinely ended up without a link: an org contact
        // with no KG org node would violate the kind/type invariant migration 056 keeps.
        // A contact that got a replacement person node is downgraded for the same reason.
        if (contact.kind === 'organization') {
          contact.kind = 'person';
        }
        try {
          await this.backend.createContact(contact);
        } catch (retryErr) {
          // The retry itself failed — log with context so the caller can distinguish
          // a double-collision (astronomically rare) from a transient DB error.
          this.logger?.error(
            { err: retryErr, contactId: contact.id, step: 'createContact_kg_collision_retry' },
            'Contact creation failed on retry after KG collision',
          );
          throw retryErr;
        }
      } else {
        // TODO: The KG node auto-created above is now orphaned — it exists in the knowledge
        // graph with no corresponding contact row. Clean up once EntityMemory exposes a
        // delete method. For now the orphan is harmless (person node with no contact link).
        this.logger?.error({ err, contactId: contact.id }, 'Contact creation failed');
        throw err;
      }
    }

    // Fire-and-forget dedup check. Runs asynchronously — never blocks the create.
    // A failure here is logged and swallowed; it must not fail the contact creation.
    // Capture references before the closure so TypeScript narrowing is preserved
    // and no non-null assertions (!!) are needed inside the async callback.
    const { dedupService, onDuplicateDetected } = this;
    if (dedupService && onDuplicateDetected) {
      setImmediate(async () => {
        try {
          const allContacts = await this.backend.listContacts();
          const others = allContacts.filter((c) => c.id !== contact.id);
          const identitiesMap = new Map<string, ChannelIdentity[]>();
          for (const c of others) {
            identitiesMap.set(c.id, await this.backend.getIdentitiesForContact(c.id));
          }
          const newIdentities = await this.backend.getIdentitiesForContact(contact.id);
          const pairs = dedupService.checkForDuplicates(
            contact,
            newIdentities,
            others,
            identitiesMap,
          );
          for (const pair of pairs) {
            const matchId = pair.contactB.id === contact.id ? pair.contactA.id : pair.contactB.id;
            try {
              onDuplicateDetected(contact.id, matchId, pair.confidence, pair.reason);
            } catch (callbackErr) {
              this.logger?.warn({ err: callbackErr }, 'onDuplicateDetected callback threw (ignored)');
            }
          }
        } catch (err) {
          this.logger?.warn({ err, contactId: contact.id }, 'Dedup check failed (non-fatal)');
        }
      });
    }

    return { contact, kgNodeCreated };
  }

  /** Retrieve a contact by ID. Returns undefined if not found. */
  async getContact(id: string): Promise<Contact | undefined> {
    return this.backend.getContact(id);
  }

  /** Find contacts by display name (case-insensitive exact match). */
  async findContactByName(name: string): Promise<Contact[]> {
    return this.backend.findContactByName(name);
  }

  /** Find a contact by the KG node ID it is linked to. Returns null if not found. */
  async findContactByKgNodeId(kgNodeId: string): Promise<Contact | null> {
    return this.backend.findContactByKgNodeId(kgNodeId);
  }

  /** Find contacts by role. */
  async findContactByRole(role: string): Promise<Contact[]> {
    return this.backend.findContactByRole(role);
  }

  /** Find the single contact with the given system role, or null. */
  async findContactBySystemRole(systemRole: SystemRole): Promise<Contact | null> {
    return this.backend.findContactBySystemRole(systemRole);
  }

  /** List contacts, optionally filtered by tier, kind, and/or capped by limit with offset for pagination. */
  async listContacts(filters?: { tier?: ContactTier; kind?: ContactKind[]; limit?: number; offset?: number }): Promise<Contact[]> {
    return this.backend.listContacts(filters);
  }

  /**
   * Scan all contacts for probable duplicates.
   *
   * Fetches all contacts and their identities, then delegates to DedupService
   * for scoring. Returns empty list if no DedupService is wired.
   *
   * @param minConfidence - filter threshold (default: 'probable')
   */
  async findDuplicates(minConfidence: DedupConfidence = 'probable'): Promise<DuplicatePair[]> {
    if (!this.dedupService) {
      this.logger?.warn('findDuplicates() called but no DedupService wired — returning empty');
      return [];
    }
    try {
      const contacts = await this.backend.listContacts();
      const identitiesMap = new Map<string, ChannelIdentity[]>();
      for (const c of contacts) {
        identitiesMap.set(c.id, await this.backend.getIdentitiesForContact(c.id));
      }
      return this.dedupService.findAllDuplicates(contacts, identitiesMap, minConfidence);
    } catch (err) {
      // Log context before rethrowing — the skill handler's error will reference the raw
      // backend error with no indication it came from a full-contact-list scan.
      this.logger?.error({ err }, 'findDuplicates() failed during contact scan');
      throw err;
    }
  }

  /**
   * Contacts that an agent-entered contact or address may duplicate (#2041).
   * contact-create and contact-link-identity call this before writing anything.
   *
   * - taken: an identifier is already on another contact on the same channel (email
   *   ignoring case, numbers by digits). The write is refused outright.
   * - candidates: the same number on a sibling phone channel, a near-miss identifier
   *   (identifier-near-miss.ts), the same display name ignoring case and spacing, or a
   *   near-miss display name (Jaro-Winkler at or above NAME_NEAR_MISS_THRESHOLD).
   *   The write is refused until the agent names each one in distinct_from.
   *
   * `identities` must already be normalized (normalizeAgentIdentifier).
   * `excludeContactId` is the contact being added to, which is never its own duplicate.
   * Errors propagate: callers refuse the write rather than skip the check.
   */
  async findLikelyDuplicates(input: {
    displayName?: string;
    identities: ReadonlyArray<{ channel: string; identifier: string }>;
    excludeContactId?: string;
  }): Promise<DuplicateCheck> {
    const channels = new Set(input.identities.flatMap((wanted) => comparableChannels(wanted.channel)));
    const onFile = channels.size > 0 ? await this.backend.listIdentitiesOnChannels([...channels]) : [];

    const takenChannel = new Map<string, string>();
    const reasons = new Map<string, DuplicateReason[]>();
    const addReason = (contactId: string, reason: DuplicateReason): void => {
      const list = reasons.get(contactId) ?? [];
      const key = (r: DuplicateReason): string => `${r.kind}:${'channel' in r ? r.channel : ''}`;
      if (!list.some((existing) => key(existing) === key(reason))) list.push(reason);
      reasons.set(contactId, list);
    };

    for (const wanted of input.identities) {
      const family = comparableChannels(wanted.channel);
      for (const held of onFile) {
        if (held.contactId === input.excludeContactId || !family.includes(held.channel)) continue;
        if (sameIdentifier(wanted.channel, wanted.identifier, held.channelIdentifier)) {
          if (held.channel === wanted.channel) {
            if (!takenChannel.has(held.contactId)) takenChannel.set(held.contactId, wanted.channel);
          } else {
            addReason(held.contactId, { kind: 'same_number', channel: held.channel });
          }
        } else if (isNearMiss(wanted.channel, wanted.identifier, held.channelIdentifier)) {
          addReason(held.contactId, { kind: 'similar_address', channel: held.channel });
        }
      }
    }

    if (input.displayName !== undefined) {
      const comparable = (name: string): string => name.toLowerCase().replace(/\s+/g, ' ').trim();
      const wantedName = comparable(sanitizeDisplayName(input.displayName));
      if (wantedName) {
        // findContactByName is a substring match; keep exact (normalized) names only.
        const sameName = new Set<string>();
        for (const contact of await this.backend.findContactByName(wantedName)) {
          if (contact.id !== input.excludeContactId && comparable(contact.displayName) === wantedName) {
            addReason(contact.id, { kind: 'same_name' });
            sameName.add(contact.id);
          }
        }

        // A typo ("Priya Natrajan" for "Priya Natarajan") is not a substring of the real
        // name, so it needs a scan. listContacts() with no filters reads every contact,
        // and a principal's store is hundreds to low thousands, created at a low rate.
        const wantedNormalized = normalizeDisplayName(sanitizeDisplayName(input.displayName));
        if (wantedNormalized) {
          for (const contact of await this.backend.listContacts()) {
            if (contact.id === input.excludeContactId || sameName.has(contact.id)) continue;
            if (jaroWinkler(wantedNormalized, normalizeDisplayName(contact.displayName)) >= NAME_NEAR_MISS_THRESHOLD) {
              addReason(contact.id, { kind: 'similar_name' });
            }
          }
        }
      }
    }

    const taken: DuplicateCheck['taken'] = [];
    for (const [contactId, channel] of takenChannel) {
      // A taken contact is reported once, as taken.
      reasons.delete(contactId);
      const contact = await this.backend.getContact(contactId);
      if (contact) taken.push({ contact, channel });
    }
    const candidates: DuplicateCandidate[] = [];
    for (const [contactId, list] of reasons) {
      const contact = await this.backend.getContact(contactId);
      if (contact) candidates.push({ contact, reasons: list });
    }
    return { taken, candidates };
  }

  /**
   * Sanitize the display name before persisting any contact update.
   * Defense-in-depth: catches names that were stored before the creation-time
   * sanitization gate (PR #63), and ensures any future update path that
   * routes through here cannot bypass sanitization. See issue #64 / #39.
   */
  private async updateStoredContact(contact: Contact, client?: DbPoolClient): Promise<Contact> {
    const safeName = sanitizeDisplayName(contact.displayName);
    const updatedContact =
      safeName === contact.displayName
        ? contact
        : {
            ...contact,
            displayName: safeName,
          };

    if (safeName !== contact.displayName && this.logger) {
      const safeOriginal = contact.displayName.slice(0, 500).replace(/[\r\n]/g, '\\n');
      this.logger.warn(
        { contactId: contact.id, original: safeOriginal, sanitized: safeName },
        'Display name was modified by sanitization during contact update',
      );
    }

    await this.backend.updateContact(updatedContact, client);
    return updatedContact;
  }

  /**
   * Persist a fully-constructed Contact in one write, applying display-name sanitization.
   *
   * Use this when the caller has already assembled all pending field changes in memory
   * and wants a single transactional write rather than the per-field read+write cycle
   * that individual setters (setTier, updateDisplayName, etc.) perform internally.
   *
   * Pass an optional PoolClient to participate in a caller-managed transaction.
   */
  async saveContact(contact: Contact, client?: DbPoolClient): Promise<Contact> {
    return this.updateStoredContact(contact, client);
  }

  /**
   * Update a contact's display name with sanitization.
   * This is the only sanctioned way to change a display name after creation —
   * callers must go through this method so the sanitization gate is enforced.
   */
  async updateDisplayName(contactId: string, displayName: string, client?: DbPoolClient): Promise<Contact> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    const updated: Contact = {
      ...contact,
      displayName,
      updatedAt: new Date(),
    };

    return this.updateStoredContact(updated, client);
  }

  /** Update a contact's role and updatedAt timestamp. */
  async setRole(contactId: string, role: string, client?: DbPoolClient): Promise<Contact> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    const updated: Contact = {
      ...contact,
      role,
      updatedAt: new Date(),
    };

    return this.updateStoredContact(updated, client);
  }

  /**
   * Link a channel identity to a contact.
   *
   * Auto-verification logic: sources ceo_stated, email_participant, crm_import,
   * and calendar_attendee are auto-verified. self_claimed starts unverified.
   * If options.verified is explicitly provided, that takes precedence.
   */
  async linkIdentity(options: LinkIdentityOptions): Promise<ChannelIdentity> {
    // Validate the contact exists before creating an identity for it.
    // Postgres would catch this via FK constraint, but the in-memory backend
    // would silently create a dangling reference without this check.
    const contact = await this.backend.getContact(options.contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${options.contactId}`);
    }

    const now = new Date();

    // Determine verification status: explicit override > auto-verify logic
    let verified: boolean;
    if (options.verified !== undefined) {
      verified = options.verified;
    } else {
      verified = AUTO_VERIFIED_SOURCES.has(options.source);
    }

    // Prevent force-verifying self-claimed identities — they must go through
    // the principal confirmation flow to become verified.
    if (options.source === 'self_claimed' && verified) {
      throw new Error('Cannot force-verify a self_claimed identity — principal confirmation required');
    }

    // A derived row always names its source row, and only a derived row has one (#2447).
    if ((options.source === 'derived') !== (options.derivedFromIdentityId !== undefined)) {
      throw new Error('derivedFromIdentityId is required for, and only allowed on, a derived identity');
    }
    // ...and that source is on the same contact: defunct propagates down the derivation
    // tree without regard to contact, so a foreign link would reach another contact's row.
    if (options.derivedFromIdentityId !== undefined) {
      const source = await this.backend.getIdentity(options.derivedFromIdentityId);
      if (source?.contactId !== options.contactId) {
        throw new Error('derivedFromIdentityId must name an identity on the same contact');
      }
    }

    // Normalize email addresses to lowercase for case-insensitive matching.
    // RFC 5321 allows case-sensitive local-parts, but in practice no major
    // provider enforces this — storing mixed-case causes lookup misses when
    // the LLM or inbound adapter uses a different casing.
    const normalizedIdentifier = options.channel === 'email'
      ? options.channelIdentifier.toLowerCase()
      : options.channelIdentifier;

    const identity: ChannelIdentity = {
      id: randomUUID(),
      contactId: options.contactId,
      channel: options.channel,
      channelIdentifier: normalizedIdentifier,
      label: options.label ?? null,
      verified,
      verifiedAt: verified ? now : null,
      status: options.status ?? 'active',
      source: options.source,
      derivedFromIdentityId: options.derivedFromIdentityId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    await this.backend.createIdentity(identity);

    // Fire-and-forget: notify scoring pipeline when a verified identity is linked.
    // Scoring is non-blocking — must not fail the linkIdentity operation.
    if (verified) {
      this.invokeNonFatalCallback(
        'onIdentityVerified',
        this.onIdentityVerified
          ? () => this.onIdentityVerified!(options.contactId)
          : undefined,
        { contactId: options.contactId },
      );
    }

    this.notifyIdentitiesChanged(options.contactId);

    return identity;
  }

  /**
   * Resolve an inbound sender by channel + identifier.
   * Joins contacts with contact_channel_identities to find the matching contact.
   * Returns null if no match. `verified` is true only for a verified identity whose status
   * is 'active': a defunct or bounced identity still resolves, unverified (R32, #2475).
   */
  async resolveByChannelIdentity(
    channel: string,
    channelIdentifier: string,
  ): Promise<ResolvedSender | null> {
    return this.backend.resolveByChannelIdentity(channel, channelIdentifier);
  }

  /**
   * Resolve-or-create a contact for an inbound channel identity.
   *
   * Shared by Signal / Slack (and future Voice / SMS) adapters so each channel does
   * not re-implement the create → link → orphan-cleanup dance (#1480).
   *
   * Design: best-effort create+link with orphan cleanup — not a single DB transaction.
   * Neither `createContact` nor `createIdentity` accept a transaction client today, so
   * a true create+link transaction would need a backend-interface refactor. Either
   * approach leaves a KG-node orphan on a failed/raced create: `createContact` mints a
   * person node via `entityMemory.createEntity` before the row insert, and cleanup is
   * just `DELETE FROM contacts` (it never touches `kg_node_id`). We intentionally do
   * not delete that node — `createEntity` returns `created: false` when a label already
   * exists, so the node may be shared across contacts. Lifting the proven adapter
   * cleanup path keeps contact-row behavior identical while closing the Signal 1:1
   * contact-row leak (that path previously lacked cleanup on link race).
   *
   * Returns `{ contactId, tier, created }` from fields already on `ResolvedSender` /
   * the created contact — no extra `getContact` round-trip on the known-sender hot path.
   *
   * `23505` on link is expected (concurrent create for the same identifier): the
   * orphan contact row is deleted and the existing contact is resolved and returned with
   * `created: false`. Non-duplicate link failures clean up the orphan and rethrow.
   *
   * Display-name resolution stays in the caller (channel-specific lookups). Auto-verify
   * semantics are unchanged: `source` is passed through to `linkIdentity` so
   * `signal_participant` / `slack_participant` remain in AUTO_VERIFIED_SOURCES.
   *
   * Note on naming: this is resolve-or-create-once, not upsert — `displayName` / `source`
   * / `tier` are ignored when the identity already exists.
   */
  async ensureChannelContact(params: {
    channel: string;
    channelIdentifier: string;
    source: IdentitySource;
    displayName: string;
    fallbackDisplayName?: string;
    tier?: ContactTier;
  }): Promise<{ contactId: string; tier: ContactTier; created: boolean }> {
    const existing = await this.resolveByChannelIdentity(params.channel, params.channelIdentifier);
    if (existing) {
      // ResolvedSender already carries contactId + tier — avoid a second getContact query
      // on every inbound message from a known sender (the common case).
      return { contactId: existing.contactId, tier: existing.tier, created: false };
    }

    const { contact, kgNodeCreated } = await this.createContactWithKgOutcome({
      displayName: params.displayName,
      fallbackDisplayName: params.fallbackDisplayName,
      source: params.source,
      tier: params.tier ?? 'unknown',
    });

    try {
      await this.linkIdentity({
        contactId: contact.id,
        channel: params.channel,
        channelIdentifier: params.channelIdentifier,
        source: params.source,
      });
      return { contactId: contact.id, tier: contact.tier, created: true };
    } catch (linkErr) {
      const isDuplicate = (linkErr as { code?: string }).code === '23505';
      // Always clean up the newly created contact — linkIdentity failed regardless of reason.
      // 23505: identity already belongs to an existing contact (concurrent create).
      // Non-23505: unexpected failure. In both cases the new contact row is orphaned.
      try {
        // Orphan cleanup. Retire the node only if THIS call minted it: an adopted node may
        // carry facts and edges accrued long before this failed attempt (ADR-040). A minted
        // one is anchored and so never decays, which is why it cannot simply be left.
        await this.deleteContact(contact.id, { archiveAnchoredNode: kgNodeCreated });
      } catch (cleanupErr) {
        this.logger?.warn(
          {
            cleanupErr,
            orphanId: contact.id,
            channel: params.channel,
            channelIdentifier: params.channelIdentifier,
          },
          'ensureChannelContact: failed to clean up orphan contact after linkIdentity failure',
        );
      }

      if (isDuplicate) {
        this.logger?.debug(
          { channel: params.channel, channelIdentifier: params.channelIdentifier },
          'ensureChannelContact: identity already exists from a prior message — resolving existing contact',
        );
        const resolved = await this.resolveByChannelIdentity(params.channel, params.channelIdentifier);
        if (resolved) {
          return { contactId: resolved.contactId, tier: resolved.tier, created: false };
        }
        // Winner's contact vanished between link failure and re-resolve — surface original error.
        throw linkErr;
      }

      throw linkErr;
    }
  }

  /** Get a contact together with all its linked channel identities. */
  async getContactWithIdentities(
    id: string,
  ): Promise<{ contact: Contact; identities: ChannelIdentity[] } | undefined> {
    const contact = await this.backend.getContact(id);
    if (!contact) {
      return undefined;
    }

    const identities = await this.backend.getIdentitiesForContact(id);
    return { contact, identities };
  }

  /**
   * Directly set a contact's tier. Accepts the four user-settable tiers only
   * (blocked/unknown/known/trusted); 'principal' is structural and must not be
   * hand-set — enforce that guard at the API layer before calling this method.
   *
   * Pass an optional PoolClient to participate in a caller-managed transaction.
   */
  async setTier(contactId: string, tier: ContactTier, client?: DbPoolClient): Promise<Contact> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    const updated: Contact = {
      ...contact,
      tier,
      updatedAt: new Date(),
    };

    return this.updateStoredContact(updated, client);
  }

  /**
   * Directly set a contact's kind. Accepts the three user-settable kinds only
   * (person/organization/automated); 'principal' and 'agent' are structural —
   * enforce that guard at the API layer before calling this method.
   *
   * Pass an optional PoolClient to participate in a caller-managed transaction.
   */
  async setKind(contactId: string, kind: ContactKind, client?: DbPoolClient): Promise<Contact> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    const updated: Contact = {
      ...contact,
      kind,
      updatedAt: new Date(),
    };

    return this.updateStoredContact(updated, client);
  }

  /**
   * Validate that `primaryEmail` is present in `contact_channel_identities` for this
   * contact (channel = 'email', case-insensitive). Throws `ContactValidationError` if not.
   * Call this before any writes when the PATCH handler needs to reject invalid emails
   * without producing partial mutations.
   */
  async validatePrimaryEmail(contactId: string, primaryEmail: string): Promise<void> {
    const identities = await this.backend.getIdentitiesForContact(contactId);
    const emailLower = primaryEmail.toLowerCase();
    const match = identities.find(
      (i) => i.channel === 'email' && i.channelIdentifier.toLowerCase() === emailLower,
    );
    if (!match) {
      throw new ContactValidationError(
        `primaryEmail '${primaryEmail}' not found in contact_channel_identities for contact ${contactId}`,
      );
    }
  }

  /**
   * Update canonical profile attributes on a contact.
   *
   * Only fields present in `fields` are changed — absent keys leave the current
   * value untouched. If `fields.primaryEmail` is non-null, validates that the
   * email exists in `contact_channel_identities` for this contact (channel = 'email'),
   * case-insensitively. Throws with a descriptive message if not found.
   *
   * Callers that pass `client` must call `notePrimaryEmailChanged` after COMMIT
   * when `fields` includes `primaryEmail`, `preferredName`, `title` or `pronouns`. The pool path (no client) notifies
   * itself once the write commits.
   */
  async updateContactFields(
    contactId: string,
    fields: ContactCanonicalFields,
    client?: DbPoolClient,
  ): Promise<Contact> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    // Validate primaryEmail against channel identities before writing.
    if (fields.primaryEmail != null) {
      const identities = await this.backend.getIdentitiesForContact(contactId);
      const emailLower = fields.primaryEmail.toLowerCase();
      const match = identities.find(
        (i) => i.channel === 'email' && i.channelIdentifier.toLowerCase() === emailLower,
      );
      if (!match) {
        throw new ContactValidationError(
          `primaryEmail '${fields.primaryEmail}' not found in contact_channel_identities for contact ${contactId}`,
        );
      }
    }

    // Filter undefined entries — spreading undefined values would clear existing columns on
    // a partial PATCH (Object spread copies undefined keys, which overwrite non-undefined values).
    const definedFields = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ) as ContactCanonicalFields;

    // Normalize primaryEmail to lowercase for consistent storage and CCI comparison.
    if (definedFields.primaryEmail != null) {
      definedFields.primaryEmail = definedFields.primaryEmail.toLowerCase();
    }

    // Only zones the runtime can compute with are stored; a calendar label maps to its zone,
    // anything else throws InvalidTimezoneError before the write.
    if ('timezone' in definedFields) {
      definedFields.timezone = normalizeContactTimezone(definedFields.timezone);
    }

    const updated: Contact = {
      ...contact,
      ...definedFields,
      updatedAt: new Date(),
    };

    const stored = await this.updateStoredContact(updated, client);
    // A caller-supplied client has not committed yet; that caller notifies
    // after COMMIT. The pool path commits inside updateStoredContact.
    if (!client && PRINCIPAL_REFRESH_FIELDS.some((key) => key in definedFields)) {
      this.notePrimaryEmailChanged(contactId);
    }
    return stored;
  }

  /**
   * Atomically elevate a contact from tier='unknown' to tier='known'.
   * No-op for automated/agent kinds (enforced by backend SQL) and contacts already
   * at known/trusted/principal/blocked. Non-throwing — returns false on error.
   */
  async elevateTierToKnown(
    contactId: string,
    reason: TierElevationReason,
  ): Promise<boolean> {
    try {
      const elevated = await this.backend.elevateTierToKnown(contactId, reason);
      if (elevated) {
        this.logger?.info({ contactId, reason }, 'contacts: tier elevated to known');
        if (this.onContactElevated) {
          try {
            this.onContactElevated(contactId, reason);
          } catch (callbackErr) {
            this.logger?.warn({ err: callbackErr }, 'onContactElevated callback threw (non-fatal)');
          }
        }
      }
      return elevated;
    } catch (err) {
      this.logger?.warn({ err, contactId, reason }, 'contacts: elevateTierToKnown failed (non-fatal)');
      return false;
    }
  }

  /** List all channel identities linked to a contact, oldest first. */
  async getIdentitiesForContact(contactId: string): Promise<ChannelIdentity[]> {
    return this.backend.getIdentitiesForContact(contactId);
  }

  /** Look up a single channel identity by ID. Returns null if not found. */
  async getIdentity(identityId: string): Promise<ChannelIdentity | null> {
    return this.backend.getIdentity(identityId);
  }

  /** Remove a channel identity by its ID. Returns true if found and removed, false if not found. */
  async unlinkIdentity(identityId: string): Promise<boolean> {
    const existing = await this.backend.getIdentity(identityId);
    if (!existing) return false;
    const removed = await this.backend.unlinkIdentity(identityId);
    if (removed) this.notifyIdentitiesChanged(existing.contactId);
    return removed;
  }

  /** Update the status of a channel identity (active, defunct, bounced). */
  async setIdentityStatus(identityId: string, status: IdentityStatus): Promise<ChannelIdentity> {
    const updated = await this.backend.setIdentityStatus(identityId, status);
    this.notifyIdentitiesChanged(updated.contactId);
    return updated;
  }

  /**
   * Mark a channel identity as verified (principal confirmation). This is the console /
   * agent path for verifying `self_claimed` identities and re-confirming any other
   * identity so it counts toward the structural principal match (#1514).
   */
  /** Wire the operator check (index.ts, from the `operator` setting). */
  setOperatorCheck(check: (contactId: string) => Promise<boolean>): void {
    this.operatorCheck = check;
  }

  /**
   * Whether `contactId` is the operator's contact. Throws when the setting cannot be read, so the
   * agent skills that change a contact's addresses refuse rather than guess.
   */
  isOperatorContact(contactId: string): Promise<boolean> {
    return this.operatorCheck(contactId);
  }

  async verifyIdentity(identityId: string): Promise<ChannelIdentity> {
    const updated = await this.backend.verifyIdentity(identityId);
    this.invokeNonFatalCallback(
      'onIdentityVerified',
      this.onIdentityVerified
        ? () => this.onIdentityVerified!(updated.contactId)
        : undefined,
      { contactId: updated.contactId },
    );
    this.notifyIdentitiesChanged(updated.contactId);
    return updated;
  }

  /** Get active (non-revoked) auth overrides for a contact. */
  async getAuthOverrides(contactId: string): Promise<Array<{ permission: string; granted: boolean }>> {
    return this.backend.getAuthOverrides(contactId);
  }

  /**
   * Grant or deny a specific permission for a contact.
   * Uses upsert — if an active override already exists for this contact+permission,
   * it gets replaced.
   */
  async grantPermission(contactId: string, permission: string, granted: boolean, grantedBy: string): Promise<void> {
    const contact = await this.backend.getContact(contactId);
    if (!contact) {
      throw new Error(`Contact not found: ${contactId}`);
    }

    const override: AuthOverride = {
      id: randomUUID(),
      contactId,
      permission,
      granted,
      grantedBy,
      createdAt: new Date(),
      revokedAt: null,
    };

    await this.backend.createAuthOverride(override);
  }

  /** Soft-revoke an auth override for a specific contact+permission. Returns true if an active override was found and revoked, false if nothing matched. */
  async revokePermission(contactId: string, permission: string): Promise<boolean> {
    return this.backend.revokeAuthOverride(contactId, permission);
  }

  // ---- Grant recommendations (issue #952) ----

  /**
   * Create a new grant recommendation for a contact+permission pair.
   * The insert is the source of truth: `created: true` is returned only when
   * this call persisted a row. A concurrent (or sequential) duplicate for the
   * same pair is conflict-skipped and returns the persisted winner.
   */
  async createGrantRecommendation(
    contactId: string,
    permission: string,
    reasoning: string,
  ): Promise<{ created: boolean; recommendation: GrantRecommendation }> {
    const rec: GrantRecommendation = {
      id: randomUUID(),
      contactId,
      permission,
      reasoning,
      status: 'pending',
      suggestedAt: new Date(),
      resolvedAt: null,
      resolvedBy: null,
    };

    const inserted = await this.backend.createGrantRecommendation(rec);
    if (!inserted) {
      const winner = await this.backend.findGrantRecommendation(contactId, permission);
      if (!winner) {
        this.logger?.error(
          { contactId, permission },
          'contacts: grant recommendation insert skipped but no existing row found',
        );
        throw new Error(
          `Grant recommendation conflict for ${contactId}/${permission} but no existing row found`,
        );
      }
      return { created: false, recommendation: winner };
    }

    this.logger?.info({ contactId, permission }, 'contacts: grant recommendation created');
    return { created: true, recommendation: rec };
  }

  /** Fetch a single grant recommendation by ID. */
  async getGrantRecommendation(id: string): Promise<GrantRecommendation | null> {
    return this.backend.getGrantRecommendation(id);
  }

  /** Fetch the recommendation for a contact+permission pair, if any. */
  async findGrantRecommendation(
    contactId: string,
    permission: string,
  ): Promise<GrantRecommendation | null> {
    return this.backend.findGrantRecommendation(contactId, permission);
  }

  /** List grant recommendations, optionally filtered by status. */
  async listGrantRecommendations(
    filters?: { status?: GrantRecommendationStatus; limit?: number },
  ): Promise<GrantRecommendation[]> {
    return this.backend.listGrantRecommendations(filters);
  }

  /**
   * Approve a pending grant recommendation.
   * Atomically claims the recommendation (status pending → approved) and writes the
   * contact_auth_overrides row inside a single transaction. This prevents the race where
   * a concurrent declineGrantRecommendation wins the status transition while the auth
   * override written by approve is left behind (issue #1068).
   * Returns false if the recommendation was not found or not in 'pending' status.
   */
  async approveGrantRecommendation(id: string, actorId: string): Promise<boolean> {
    // Fast path: bail early without starting a transaction if already resolved.
    const rec = await this.backend.getGrantRecommendation(id);
    if (!rec || rec.status !== 'pending') return false;

    // Validate the contact exists before entering the transaction (read-only, idempotent).
    const contact = await this.backend.getContact(rec.contactId);
    if (!contact) throw new Error(`Contact not found: ${rec.contactId}`);

    const approved = await this.backend.withTransaction(async (client) => {
      // Claim the recommendation inside the transaction. For Postgres, the UPDATE holds
      // a row-level lock until the transaction commits — a concurrent decline blocks
      // until we commit or roll back, then finds status ≠ 'pending' and returns false.
      const claimed = await this.backend.resolveGrantRecommendation(id, 'approved', actorId, client);
      if (!claimed) {
        // A concurrent call already resolved this recommendation; produce no side effects.
        this.logger?.debug({ id, actorId }, 'contacts: approveGrantRecommendation lost concurrent race — recommendation already resolved');
        return false;
      }

      // Write the auth override inside the same transaction so both writes are atomic.
      // A failure here rolls back both, leaving the recommendation pending (retryable).
      const override: AuthOverride = {
        id: randomUUID(),
        contactId: rec.contactId,
        permission: rec.permission,
        granted: true,
        grantedBy: actorId,
        createdAt: new Date(),
        revokedAt: null,
      };
      await this.backend.createAuthOverride(override, client);
      return true;
    });

    // Log AFTER withTransaction resolves so the audit entry only fires on committed state.
    if (approved) {
      this.logger?.info({ id, contactId: rec.contactId, permission: rec.permission, actorId }, 'contacts: grant recommendation approved');
    }
    return approved;
  }

  /**
   * Decline a pending grant recommendation.
   * Wrapped in a transaction for parity with approveGrantRecommendation so that both
   * operations participate in the same serialization guarantee (issue #1068).
   * The row is permanently retained in 'declined' state as an anti-nag ledger entry —
   * the recommendation engine must check for declined rows before suggesting again.
   * Returns false if the recommendation was not found or not in 'pending' status.
   */
  async declineGrantRecommendation(id: string, actorId: string): Promise<boolean> {
    // Fast path: bail early without starting a transaction if already resolved.
    const rec = await this.backend.getGrantRecommendation(id);
    if (!rec || rec.status !== 'pending') return false;

    const declined = await this.backend.withTransaction(async (client) => {
      return this.backend.resolveGrantRecommendation(id, 'declined', actorId, client);
    });

    // Log AFTER withTransaction resolves so the audit entry only fires on committed state.
    if (declined) {
      this.logger?.info({ id, contactId: rec.contactId, permission: rec.permission, actorId }, 'contacts: grant recommendation declined (anti-nag recorded)');
    }
    return declined;
  }

  /**
   * Link a calendar to a contact (or null for org-wide calendars).
   * Validates the contact exists (if contactId is non-null) and enforces
   * uniqueness on nylas_calendar_id and at-most-one-primary-per-contact.
   */
  async linkCalendar(options: CreateCalendarLinkOptions): Promise<ContactCalendar> {
    // Validate the contact exists if a contactId is provided
    if (options.contactId !== null) {
      const contact = await this.backend.getContact(options.contactId);
      if (!contact) {
        throw new Error(`Contact not found: ${options.contactId}`);
      }
    }

    const now = new Date();
    const calendar: ContactCalendar = {
      id: randomUUID(),
      nylasCalendarId: options.nylasCalendarId,
      contactId: options.contactId,
      label: options.label,
      isPrimary: options.isPrimary ?? false,
      readOnly: options.readOnly ?? false,
      timezone: options.timezone ?? null,
      principalMailboxId: options.principalMailboxId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    await this.backend.createCalendarLink(calendar);
    return calendar;
  }

  /** Remove a calendar association by its Nylas calendar ID. */
  async unlinkCalendar(nylasCalendarId: string): Promise<boolean> {
    return this.backend.deleteCalendarLink(nylasCalendarId);
  }

  /** Get all calendars linked to a contact. */
  async getCalendarsForContact(contactId: string): Promise<ContactCalendar[]> {
    return this.backend.getCalendarsForContact(contactId);
  }

  /** Resolve a Nylas calendar ID to its registry entry. Returns null if unregistered. */
  async resolveCalendar(nylasCalendarId: string): Promise<ResolvedCalendar | null> {
    return this.backend.resolveCalendar(nylasCalendarId);
  }

  /**
   * Get a contact's primary calendar. A contact can have one primary per mailbox (#2475):
   * with `principalMailboxId`, that mailbox's; without, the default mailbox's when there is
   * one, otherwise the oldest. Returns null if no primary is set.
   */
  async getPrimaryCalendar(contactId: string, principalMailboxId?: string): Promise<ContactCalendar | null> {
    return this.backend.getPrimaryCalendar(contactId, principalMailboxId);
  }

  /** Every calendar registered through one principal mailbox, any contact (#2475). */
  async getCalendarsForMailbox(principalMailboxId: string): Promise<ContactCalendar[]> {
    return this.backend.getCalendarsForMailbox(principalMailboxId);
  }

  /**
   * Move a registered calendar to another principal mailbox (the owning grant wins, #2475).
   * Returns false when the calendar is not registered.
   */
  async setCalendarMailbox(nylasCalendarId: string, principalMailboxId: string): Promise<boolean> {
    return this.backend.setCalendarMailbox(nylasCalendarId, principalMailboxId);
  }

  /**
   * Merge secondary contact into primary.
   *
   * Golden record survivorship rules:
   * - display_name, role: most-recent-wins (primary wins on tie)
   * - notes: concatenate with separator
   * - tier: blocked-on-either-side wins (most restrictive); otherwise the higher TIER_RANK
   * - channel identities: union (duplicates discarded)
   * - auth overrides: union (primary wins on same-permission conflict)
   * - canonical attributes: primary's, else the secondary's (#2233)
   * - scoring counters: confidence / last-seen max, message counts summed (#2233)
   * - every other reference (calendars, grant recommendations, task waits, originator
   *   lineage, …): re-pointed by reattachContactReferences (#2233)
   * - KG nodes: merged via entityMemory.mergeEntities() after the secondary
   *   contact row is deleted, so the node delete is not blocked by the
   *   contacts.kg_node_id foreign key (#1711)
   *
   * @param dryRun - if true, return proposal without writing (default: false)
   * @param details - audit context carried onto the contact.merged event (#2493)
   */
  async mergeContacts(
    primaryId: string,
    secondaryId: string,
    dryRun = false,
    details?: ContactMergedDetails,
  ): Promise<MergeProposal | MergeResult> {
    if (primaryId === secondaryId) {
      throw new Error('primary_contact_id and secondary_contact_id must be different');
    }

    const primary = await this.backend.getContact(primaryId);
    if (!primary) throw new ContactNotFoundError(primaryId);
    const secondary = await this.backend.getContact(secondaryId);
    if (!secondary) throw new ContactNotFoundError(secondaryId);

    // Structural-contact guard. A merge writes the golden record onto the primary and
    // deletes the secondary, but it only copies scalar fields (tier/displayName/role/
    // notes) — never system_role/kind. So deleting a structural contact (the principal,
    // an agent, or anything with a system_role) via merge would destroy that structural
    // row entirely. Refuse to merge a structural contact as the *secondary*, regardless
    // of the primary — a structural→structural merge is just as destructive as
    // structural→non-structural. If two rows really are the same structural entity, the
    // structural one must be the primary (the survivor).
    // notifyIdentitiesChanged(primaryId) after merge relies on this: the principal can
    // never be the deleted secondary, so refreshing the survivor is sufficient (#1514).
    if (isStructuralContact(secondary)) {
      throw new StructuralContactMergeError(secondaryId);
    }

    const primaryIdentities = await this.backend.getIdentitiesForContact(primaryId);
    const secondaryIdentities = await this.backend.getIdentitiesForContact(secondaryId);
    const primaryOverrides = await this.backend.getAuthOverrides(primaryId);
    const secondaryOverrides = await this.backend.getAuthOverrides(secondaryId);

    const goldenRecord = this.computeGoldenRecord(
      primary, primaryIdentities, primaryOverrides,
      secondary, secondaryIdentities, secondaryOverrides,
    );

    if (dryRun) {
      return { primaryContactId: primaryId, secondaryContactId: secondaryId, goldenRecord, dryRun: true };
    }

    // A recorded exclusion means the principal ruled these are different people. Merging is
    // still allowed — every merge path has a human confirming it, and people change
    // their minds — but the ruling is about to be discarded by reattachDedupExclusions,
    // so it must not happen silently (#1625). Best-effort: a lookup failure must not
    // abort a merge the principal already confirmed.
    try {
      if (await this.backend.hasDedupExclusion(normalizeExclusionPair(primaryId, secondaryId))) {
        this.logger?.warn(
          { primaryId, secondaryId },
          'contacts: merging a pair with a recorded dedup exclusion — overriding an earlier "not the same person" ruling',
        );
      }
    } catch (err) {
      this.logger?.warn({ err, primaryId, secondaryId }, 'contacts: dedup exclusion check failed before merge (non-fatal)');
    }

    // The whole write sequence runs on one client inside one transaction (#1695).
    // Before that it was five independent pool queries, so a failure part-way could
    // leave the secondary alive with its identities, auth overrides and principal dedup
    // rulings already re-pointed onto the survivor — the next sweep would then see the
    // secondary again with none of its "not the same person" rulings attached.
    //
    // Deliberately outside the transaction: KG mergeEntities (a different store,
    // documented as best-effort) and the notifications below, which must describe
    // committed state only. mergeEntities runs AFTER this commit — it ends by
    // hard-deleting the secondary node, and contacts.kg_node_id is a NO ACTION
    // foreign key, so the delete raises 23503 while the secondary contact still
    // points at that node (#1711). Waiting until the contact row is gone unblocks
    // the node delete, and a rolled-back contact merge cannot have already
    // collapsed the two KG nodes.
    // Write the golden record fields onto the primary contact. The surviving tier
    // is computed by computeGoldenRecord (blocked-on-either-side wins; else higher
    // TIER_RANK) — the single source of survivorship truth. Rationale: tier
    // represents a principal grant (e.g. the principal explicitly trusted a secondary contact).
    // Merging should never silently downgrade that grant — losing a 'trusted' tier
    // because the primary happened to be 'known' is incorrect, especially since
    // #944's dedup calls mergeContacts. A 'blocked' tier on either side always wins
    // so a merge can never un-block a contact.
    //
    // Canonical attributes the primary lacks are taken from the secondary (#2233): before,
    // a secondary's title/organization/timezone/… vanished with its row. A value set on
    // both sides keeps the primary's — this API has no conflict prompt.
    //
    // The row is computed from the rows mergeContactRowsInTx locks inside the transaction,
    // not from the reads above: a message scored (atomic counter increment) or a tier
    // changed between those reads and the write would otherwise be overwritten by values
    // computed from stale data.
    const mergedRowFrom = (locked: { primary: Contact; secondary: Contact }): MergedContactRow => {
      if (
        details?.requireSameTier
        && (locked.primary.tier !== locked.secondary.tier
          || isStructuralContact(locked.primary)
          || isStructuralContact(locked.secondary))
      ) {
        // Thrown inside the transaction, so nothing is written.
        throw new Error(
          'Merge refused: the contacts are no longer at the same tier (or one is structural) since the pair was approved',
        );
      }
      const golden = this.computeGoldenRecord(locked.primary, [], [], locked.secondary, [], []);
      return {
        ...mergedCounters(locked.primary, locked.secondary),
        kgNodeId: locked.primary.kgNodeId,
        displayName: golden.displayName,
        role: golden.role,
        notes: golden.notes,
        tier: golden.tier,
        kind: locked.primary.kind,
        ...fillCanonicalAttributes(locked.primary, locked.secondary),
      };
    };

    let exclusions: ReattachExclusionsResult;
    let references: ContactReferenceCounts;
    try {
      ({ exclusions, references } = await this.backend.withTransaction(
        (client) => this.mergeContactRowsInTx(client, primaryId, secondaryId, mergedRowFrom),
      ));
    } catch (err) {
      // One transaction, so the failure rolled the whole sequence back: both contacts,
      // their identities, auth overrides and exclusion rows are exactly as they were and
      // the merge can simply be retried. KG nodes are untouched — mergeEntities runs
      // only after this commit (#1711).
      this.logger?.error(
        { err, primaryId, secondaryId },
        'Contact merge rolled back — no contact rows changed; KG nodes were not touched (#1695)',
      );
      throw err;
    }

    // Merge KG nodes (best-effort — failure does not abort the already-committed
    // contact merge). Track the outcome: since ADR-040 the secondary's node is
    // anchored, and an anchored node excluded from every decay and archival pass
    // would otherwise survive forever with no contact pointing at it. Two
    // same-label person nodes make resolveOrCreate return 'ambiguous', so
    // extract-facts would then drop every fact about that name.
    //
    // Node ids were captured on the Contact objects loaded before the
    // transaction; the secondary contact row is now gone, so the FK no longer
    // blocks deleteNode (#1711).
    let kgMerged = false;
    // Same node on both sides (organization contacts share their company's node): there
    // is nothing to fold, and mergeEntities(X, X) would re-store the node's facts onto
    // itself and delete the originals.
    if (primary.kgNodeId && secondary.kgNodeId && primary.kgNodeId === secondary.kgNodeId) {
      kgMerged = true;
    } else if (primary.kgNodeId && secondary.kgNodeId && this.entityMemory) {
      try {
        await this.entityMemory.mergeEntities(primary.kgNodeId, secondary.kgNodeId);
        kgMerged = true;
      } catch (err) {
        this.logger?.warn({ err, primaryId, secondaryId, primaryKgNodeId: primary.kgNodeId, secondaryKgNodeId: secondary.kgNodeId }, 'KG node merge failed (non-fatal)');
      }
    }

    // The secondary contact row is now gone. If the KG merge did not fold its node into the
    // survivor's, that node is orphaned — and anchored, so nothing will ever retire it.
    // Archive it here, which is what deleteContact would have done had this path used it.
    // Runs after commit so it can never claim to have retired a node for a merge that
    // rolled back, and guarded so it cannot touch the survivor's own node.
    if (!kgMerged && secondary.kgNodeId && secondary.kgNodeId !== primary.kgNodeId) {
      await this.archiveAnchoredNode(secondaryId, secondary.kgNodeId);
    }

    this.logMergeOutcome(primaryId, secondaryId, { exclusions, references });

    const mergedAt = new Date();

    // Primary absorbs the secondary's identities — refresh principal cache if either side
    // was (or is) the principal contact. Secondary is already deleted; notifying primary
    // is enough when the principal was the survivor.
    this.announceContactsMerged(primaryId, [secondaryId], mergedAt, { details });

    this.logger?.info({ primaryId, secondaryId, ...details }, 'Contacts merged');

    return {
      primaryContactId: primaryId,
      secondaryContactId: secondaryId,
      goldenRecord,
      dryRun: false,
      mergedAt,
    };
  }

  /**
   * Fold `secondaryId` into `primaryId` inside the caller's transaction (spec §6.5).
   *
   * The one place that knows how to fold a contact: mergeContacts (Contacts page, dedup)
   * and the KG node merge (src/kg-merge) both call it. Order matters only at the end —
   * every reference is re-pointed before the secondary row is deleted, so no FK cascade
   * or SET NULL fires on data the merge meant to keep.
   *
   * `overridesPreferSecondary` lists permissions where the secondary's active override
   * must win: the primary's is revoked first, so reattachAuthOverrides (primary wins on
   * a same-permission pair) carries the secondary's across.
   *
   * Both contact rows are locked first (SELECT … FOR UPDATE, ordered by id) and re-read.
   * `row` may be a function of those locked rows — mergeContacts computes its counters and
   * tier that way, so a concurrent atomic increment is never overwritten by a stale read.
   * The KG node merge passes a precomputed row: its snapshot already locked every contact
   * and its plan token proves the values unchanged under that lock.
   *
   * Refuses a structural secondary (StructuralContactMergeError) regardless of what the
   * caller checked: the fold deletes the secondary row, and a structural row (principal,
   * agent, system role) must never be deleted by a merge.
   *
   * Writes nothing outside the transaction and fires no callbacks — the caller does that
   * after COMMIT (announceContactsMerged). For the in-memory backend `client` is
   * undefined and every write applies directly.
   */
  async mergeContactRowsInTx(
    client: DbPoolClient | undefined,
    primaryId: string,
    secondaryId: string,
    row: MergedContactRow | ((locked: { primary: Contact; secondary: Contact }) => MergedContactRow),
    options?: { overridesPreferSecondary?: string[] },
  ): Promise<ContactRowMergeOutcome> {
    if (primaryId === secondaryId) {
      throw new Error('mergeContactRowsInTx: primary and secondary must be different contacts');
    }
    const locked = await this.backend.lockContactsForMerge([primaryId, secondaryId], client);
    const primary = locked.find(c => c.id === primaryId);
    if (!primary) throw new ContactNotFoundError(primaryId);
    const secondary = locked.find(c => c.id === secondaryId);
    if (!secondary) throw new ContactNotFoundError(secondaryId);
    if (isStructuralContact(secondary)) throw new StructuralContactMergeError(secondaryId);
    const mergedRow = typeof row === 'function' ? row({ primary, secondary }) : row;

    for (const permission of options?.overridesPreferSecondary ?? []) {
      await this.backend.revokeAuthOverride(primaryId, permission, client);
    }
    await this.backend.reattachIdentities(secondaryId, primaryId, client);
    await this.backend.reattachAuthOverrides(secondaryId, primaryId, client);
    // Exclusions the secondary held move to the survivor, renormalized into stored
    // pair order. The exclusion between the merging pair itself (if any) is dropped:
    // merging is the decision that they ARE the same person (#1625, ADR-039).
    const exclusions = await this.backend.reattachDedupExclusions(secondaryId, primaryId, client);
    const references = await this.backend.reattachContactReferences(secondaryId, primaryId, client);
    await this.backend.writeMergedContact(
      primaryId,
      { ...mergedRow, displayName: sanitizeDisplayName(mergedRow.displayName) },
      client,
    );
    await this.backend.deleteContact(secondaryId, client);
    return { exclusions, references };
  }

  /**
   * Post-commit notifications for contacts folded by mergeContactRowsInTx: one
   * `onContactMerged` per merged-away contact (→ contact.merged on the bus), then an
   * identity refresh for the survivor. Never throws — the merge is already committed.
   *
   * `identitiesChanged: false` skips the refresh (nothing was folded, e.g. a re-point).
   * `details` is copied onto every contact.merged event (#2493).
   */
  announceContactsMerged(
    survivingContactId: string,
    mergedContactIds: string[],
    mergedAt: Date,
    options?: { identitiesChanged?: boolean; details?: ContactMergedDetails },
  ): void {
    if (this.onContactMerged) {
      for (const secondaryId of mergedContactIds) {
        try {
          // details only when set: callers that never pass one see the original 3-arg call.
          if (options?.details) {
            this.onContactMerged(survivingContactId, secondaryId, mergedAt, options.details);
          } else {
            this.onContactMerged(survivingContactId, secondaryId, mergedAt);
          }
        } catch (callbackErr) {
          // The merge is already fully committed at this point — swallow the callback error
          // so the caller sees a successful merge result rather than a spurious failure.
          this.logger?.warn(
            { err: callbackErr, survivingContactId, secondaryId },
            'onContactMerged callback threw (non-fatal, merge already committed)',
          );
        }
      }
    }
    if (options?.identitiesChanged !== false) {
      this.notifyIdentitiesChanged(survivingContactId);
    }
  }

  /** Log what a committed fold moved or discarded. Call after COMMIT only. */
  logMergeOutcome(primaryId: string, secondaryId: string, outcome: ContactRowMergeOutcome): void {
    const { exclusions, references } = outcome;
    if (exclusions.dropped > 0) {
      // A dropped row is a principal ruling leaving the ledger. Both causes are expected and
      // benign, but an operator asking "why was this pair re-proposed months later"
      // needs the event in the log, not only in a code comment. Logged after commit so
      // a rolled-back merge never claims rulings were dropped.
      this.logger?.info(
        { primaryId, secondaryId, ...exclusions },
        'contacts: dedup exclusions dropped during merge (superseded by the merge, or already held by the survivor)',
      );
    }
    const repointed = countRepointedReferences(references);
    if (repointed > 0 || references.grant_recommendations_dropped > 0 || references.conversation_resolved_entities_dropped > 0) {
      this.logger?.info(
        { primaryId, secondaryId, repointed, references },
        'contacts: merge re-pointed contact references onto the survivor',
      );
    }
  }

  // -- Dedup exclusions (#1625, ADR-039) --

  /**
   * Record that two contacts are NOT the same person, so dedup sweeps stop
   * proposing the pair. Order-independent and idempotent: re-excluding an
   * already-excluded pair returns `created: false` rather than failing.
   *
   * Unlike the KG-fact implementation this replaces, this works for contacts with
   * `kg_node_id = NULL` — which is exactly the same-display-name population that
   * generates the most duplicate proposals (#1623).
   *
   * @param decidedBy Provenance for the decision — an agent memory-write source key,
   *                  or an operator/principal identifier for manual excludes. Must be non-blank:
   *                  it is the row's only audit trail and the row is never revisited.
   * @throws InvalidExclusionPairError when either ID is not a UUID or both are the same contact.
   * @throws ContactValidationError when decidedBy is blank.
   * @throws ContactNotFoundError when either contact does not exist.
   */
  async addDedupExclusion(
    contactAId: string,
    contactBId: string,
    decidedBy: string,
  ): Promise<{ pair: ExclusionPair; created: boolean }> {
    const pair = normalizeExclusionPair(contactAId, contactBId);

    // Reject blank provenance here rather than letting the CHECK constraint do it, so
    // direct callers (ops scripts, future console routes) get a named error instead of a
    // raw constraint violation. Store the trimmed value so ' ceo ' and 'ceo' are one source.
    const provenance = decidedBy.trim();
    if (provenance === '') {
      throw new ContactValidationError('decidedBy is required — a dedup exclusion must record who decided it');
    }

    // Check existence up front so callers get ContactNotFoundError rather than an
    // opaque FK violation from Postgres.
    const [a, b] = await Promise.all([
      this.backend.getContact(pair.contactAId),
      this.backend.getContact(pair.contactBId),
    ]);
    if (!a) throw new ContactNotFoundError(pair.contactAId);
    if (!b) throw new ContactNotFoundError(pair.contactBId);

    const created = await this.backend.addDedupExclusion(pair, provenance);
    this.logger?.info(
      { contactAId: pair.contactAId, contactBId: pair.contactBId, decidedBy: provenance, created },
      created ? 'contacts: dedup exclusion recorded' : 'contacts: dedup exclusion already present',
    );
    return { pair, created };
  }

  /**
   * True when the pair has been ruled "not the same person". Order-independent.
   *
   * Errors propagate — a caller that treated a DB failure as "not excluded" would
   * re-file review tasks for pairs the principal already ruled on.
   */
  async hasDedupExclusion(contactAId: string, contactBId: string): Promise<boolean> {
    return this.backend.hasDedupExclusion(normalizeExclusionPair(contactAId, contactBId));
  }

  /**
   * Every exclusion as a canonical pair key (`canonicalPairKey` format), for sweeps
   * that check many pairs in one run. One query instead of one lookup per pair.
   *
   * Deliberately unpaginated: the table holds one row per pair a human has ruled on,
   * so it is bounded by review throughput, not by contact count. If that ever stops
   * being true, the fix is a per-pair `hasDedupExclusion` in the sweep loop, not a
   * silently truncated set — a partial set would re-file pairs already ruled on.
   */
  async listDedupExclusionPairKeys(): Promise<Set<string>> {
    const rows = await this.backend.listDedupExclusions();
    return new Set(rows.map(pair => canonicalPairKey(pair.contactAId, pair.contactBId)));
  }

  /**
   * Delete a contact by ID. Should only be called after any FK-referenced rows
   * (identities, auth overrides) have been re-pointed or deleted, otherwise the
   * DB will reject with a foreign-key constraint error.
   *
   * Primarily used during contact merge (to remove the secondary) and during
   * error recovery (to remove orphaned contacts created by a failed identify).
   *
   * By default also archives the contact's KG node when that node was its identity
   * (ADR-040). An anchored node means nothing without the contact it anchors, and archiving
   * rather than deleting frees the label for reuse (idx_kg_nodes_unique already excludes
   * archived rows) while leaving the accumulated knowledge recoverable in SQL.
   *
   * `archiveAnchoredNode: false` is for ORPHAN CLEANUP — undoing a contact whose creation
   * failed part-way (a lost `linkIdentity` race). Those callers must not archive, because
   * `createContact` may have ADOPTED a pre-existing node carrying facts and edges accrued
   * long before this failed attempt. Archiving cascades to incident edges, so the cleanup
   * would destroy knowledge that was never this contact's to take. The cost of skipping it
   * is an anchored node with no contact, which no longer decays — see
   * `scripts/kg-node-linkage-report.ts` for the query that finds them.
   *
   * mergeContacts deletes the secondary through the backend directly and handles its own
   * node disposal — mergeEntities after the contact row is gone, then archiveAnchoredNode
   * if that fold fails (#1711).
   */
  async deleteContact(
    id: string,
    options?: { archiveAnchoredNode?: boolean },
  ): Promise<void> {
    // Read the link before the delete — afterwards there is no row to read it from.
    const contact = await this.backend.getContact(id);
    await this.backend.deleteContact(id);
    if (!contact?.kgNodeId) return;

    if (options?.archiveAnchoredNode === false) {
      this.logger?.warn(
        { contactId: id, kgNodeId: contact.kgNodeId },
        'contacts: contact removed without archiving its KG node (orphan cleanup) — '
          + 'if the node was anchored it now has no contact and will not decay',
      );
      return;
    }
    await this.archiveAnchoredNode(id, contact.kgNodeId);
  }

  /**
   * Archive a deleted contact's KG node, if that node was its identity and nothing else
   * still points at it.
   *
   * Both guards matter:
   *   - identity_source: a label-tier node (an organization, or a person Curia only knows
   *     from an email body) outlives any one contact and must not be archived.
   *   - no remaining referents: organization contacts are exempt from
   *     idx_contacts_kg_node_unique, so several can share one node — including, after
   *     migration 085's backfill, an anchored one. Deleting one of them must not archive
   *     the node the others are still using.
   *
   * Best-effort by design. The contacts row is already gone and committed; a KG failure
   * here leaves a recoverable orphan, whereas throwing would report a delete as failed
   * that in fact succeeded.
   */
  private async archiveAnchoredNode(contactId: string, kgNodeId: string): Promise<void> {
    if (!this.entityMemory) return;
    try {
      const node = await this.entityMemory.getEntity(kgNodeId);
      if (!node || node.identitySource !== 'contact') return;

      const stillReferenced = await this.backend.findContactByKgNodeId(kgNodeId);
      if (stillReferenced) {
        // info, not debug: prod runs at info, and this is the only line distinguishing
        // "retired this contact's identity" from "left it in place for its siblings".
        this.logger?.info(
          { contactId, kgNodeId, remainingContactId: stillReferenced.id },
          'contacts: anchored KG node still referenced by another contact — not archiving',
        );
        return;
      }

      await this.entityMemory.archiveEntity(kgNodeId);
      this.logger?.info(
        { contactId, kgNodeId },
        'contacts: archived the deleted contact\'s anchored KG node (ADR-040)',
      );
    } catch (err) {
      this.logger?.warn(
        { err, contactId, kgNodeId, step: 'archiveAnchoredNode' },
        'contacts: contact deleted but archiving its anchored KG node failed — node is now orphaned',
      );
    }
  }

  /**
   * Update scoring-owned fields. Delegates to the backend's atomic increment path.
   * Called by ConfidencePipeline — not intended for direct use by skills or other callers.
   */
  async updateScoringFields(
    contactId: string,
    updates: {
      inboundMessageCountDelta?: number;
      outboundMessageCountDelta?: number;
      contactConfidence: number;
      lastSeenAt?: Date;
    },
  ): Promise<void> {
    // Reject NaN/Infinity — these would silently corrupt the DB or cause a Postgres error
    // depending on the column type. Better to fail loudly here than silently at write-time.
    if (!Number.isFinite(updates.contactConfidence)) {
      throw new Error(`contact-service: contactConfidence must be a finite number, got ${updates.contactConfidence}`);
    }
    // Clamp to [0, 1] as a last-resort safety net. computeConfidence() already clamps,
    // but this guards against callers that bypass the pipeline.
    const contactConfidence = Math.max(0, Math.min(1, updates.contactConfidence));
    await this.backend.updateScoringFields(contactId, { ...updates, contactConfidence });
  }

  private computeGoldenRecord(
    primary: Contact,
    primaryIdentities: ChannelIdentity[],
    primaryOverrides: Array<{ permission: string; granted: boolean }>,
    secondary: Contact,
    secondaryIdentities: ChannelIdentity[],
    secondaryOverrides: Array<{ permission: string; granted: boolean }>,
  ): MergeGoldenRecord {
    const primaryIsMoreRecent = primary.updatedAt.getTime() >= secondary.updatedAt.getTime();

    const displayName = primaryIsMoreRecent
      ? (primary.displayName || secondary.displayName)
      : (secondary.displayName || primary.displayName);

    const role = primaryIsMoreRecent
      ? (primary.role ?? secondary.role)
      : (secondary.role ?? primary.role);

    // Both notes are preserved — neither is discarded
    const noteParts = [primary.notes, secondary.notes].filter(Boolean);
    const notes = noteParts.length > 0 ? noteParts.join('\n---\n') : null;

    // Tier survivorship: the shared rule (survivingTier) — structural primary keeps its
    // tier; otherwise blocked-on-either-side wins, else the higher TIER_RANK.
    const tier: ContactTier = survivingTier(primary, [secondary]);

    // Union of identities — deduplicated by channel:channelIdentifier key
    const identityKeys = new Set<string>();
    const identities: ChannelIdentity[] = [];
    for (const identity of [...primaryIdentities, ...secondaryIdentities]) {
      const key = `${identity.channel}:${identity.channelIdentifier}`;
      if (!identityKeys.has(key)) {
        identityKeys.add(key);
        identities.push(identity);
      }
    }

    // Union of auth overrides — primary wins on same-permission conflict
    const overridePerms = new Set<string>(primaryOverrides.map(o => o.permission));
    const authOverrides = [...primaryOverrides];
    for (const override of secondaryOverrides) {
      if (!overridePerms.has(override.permission)) {
        authOverrides.push(override);
      }
    }

    return { displayName, role, notes, tier, identities, authOverrides };
  }
}

/**
 * Scoring counters of a folded contact: confidence and last-seen take the max, message
 * counts are summed (spec §5.1). Before #2233 a merge kept only the primary's.
 */
export function mergedCounters(
  primary: Pick<Contact, 'contactConfidence' | 'lastSeenAt' | 'inboundMessageCount' | 'outboundMessageCount'>,
  secondary: Pick<Contact, 'contactConfidence' | 'lastSeenAt' | 'inboundMessageCount' | 'outboundMessageCount'>,
): Pick<MergedContactRow, 'contactConfidence' | 'lastSeenAt' | 'inboundMessageCount' | 'outboundMessageCount'> {
  const lastSeenAt = primary.lastSeenAt && secondary.lastSeenAt
    ? (primary.lastSeenAt.getTime() >= secondary.lastSeenAt.getTime() ? primary.lastSeenAt : secondary.lastSeenAt)
    : (primary.lastSeenAt ?? secondary.lastSeenAt);
  return {
    contactConfidence: Math.max(primary.contactConfidence, secondary.contactConfidence),
    lastSeenAt,
    inboundMessageCount: primary.inboundMessageCount + secondary.inboundMessageCount,
    outboundMessageCount: primary.outboundMessageCount + secondary.outboundMessageCount,
  };
}

/** Canonical attributes: the primary's value, or the secondary's where the primary has none (§6.4). */
export function fillCanonicalAttributes(
  primary: Contact,
  secondary: Contact,
): Pick<MergedContactRow, (typeof CANONICAL_ATTRIBUTE_KEYS)[number]> {
  const filled = {} as Pick<MergedContactRow, (typeof CANONICAL_ATTRIBUTE_KEYS)[number]>;
  for (const key of CANONICAL_ATTRIBUTE_KEYS) {
    filled[key] = primary[key] ?? secondary[key];
  }
  return filled;
}

// -- Postgres-specific row shape (all 28 columns as of migration 055) --
// Shared across all queries that return a full Contact record.
// The 12 canonical fields (added in migration 048) and the 2 tier/kind fields
// (added in migration 055) are all null-safe — they default to sensible values
// when the column was added after the row was first written.
type ContactRow = {
  id: string;
  kg_node_id: string | null;
  display_name: string;
  role: string | null;
  system_role: string | null;
  // Capability axis (migration 055). The legacy status/trust_level columns still exist
  // in the DB (dropped later in migration 059) but are no longer read into the row shape.
  tier: string;
  kind: string;
  contact_confidence: string;
  last_seen_at: Date | null;
  inbound_message_count: string;
  outbound_message_count: string;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
  // Canonical fields (migration 048)
  preferred_name: string | null;
  title: string | null;
  organization: string | null;
  primary_email: string | null;
  primary_phone: string | null;
  timezone: string | null;
  locale: string | null;
  location: string | null;
  pronouns: string | null;
  linkedin_url: string | null;
  bio: string | null;
  birthday: string | null;
};

// Column list for all SELECT queries that return a full Contact row.
// tier and kind added in migration 055.
const CONTACT_COLS =
  'id, kg_node_id, display_name, role, system_role, tier, kind, ' +
  'contact_confidence, last_seen_at, inbound_message_count, outbound_message_count, notes, ' +
  'created_at, updated_at, ' +
  'preferred_name, title, organization, primary_email, primary_phone, timezone, locale, location, ' +
  'pronouns, linkedin_url, bio, birthday';

// -- Postgres backend --

/**
 * Postgres-backed storage for contacts and channel identities.
 * Uses parameterized queries throughout — never interpolates user input into SQL.
 */
/** A contact_calendars row as the Postgres backend selects it. */
interface CalendarRow {
  id: string;
  nylas_calendar_id: string;
  contact_id: string | null;
  label: string;
  is_primary: boolean;
  read_only: boolean;
  timezone: string | null;
  principal_mailbox_id: string | null;
  created_at: Date;
  updated_at: Date;
}

class PostgresContactBackend implements ContactServiceBackend {
  constructor(
    private pool: DbPool,
    private logger: Logger,
  ) {}

  async createContact(contact: Contact): Promise<void> {
    this.logger.debug({ contactId: contact.id }, 'contacts: creating contact');
    // tier and kind added in migration 055
    await this.pool.query(
      `INSERT INTO contacts (
         id, kg_node_id, display_name, role, system_role, tier, kind, notes, created_at, updated_at,
         preferred_name, title, organization, primary_email, primary_phone, timezone, locale,
         location, pronouns, linkedin_url, bio, birthday
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      [
        contact.id, contact.kgNodeId, contact.displayName, contact.role, contact.systemRole,
        contact.tier, contact.kind, contact.notes, contact.createdAt, contact.updatedAt,
        contact.preferredName, contact.title, contact.organization, contact.primaryEmail,
        contact.primaryPhone, contact.timezone, contact.locale, contact.location,
        contact.pronouns, contact.linkedinUrl, contact.bio, contact.birthday,
      ],
    );
  }

  async getContact(id: string): Promise<Contact | undefined> {
    const result = await this.pool.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return this.rowToContact(row);
  }

  async findContactByName(name: string): Promise<Contact[]> {
    // Substring match (case-insensitive) so partial names like "Jo" match "Jo Brennan".
    // Uses ILIKE with wildcards — the idx_contacts_display_name btree index won't help here,
    // but the contacts table is small (hundreds, not millions) so a seq scan is fine.
    // For exact match, the caller can filter the results further.
    const result = await this.pool.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE display_name ILIKE $1`,
      [`%${name}%`],
    );

    return result.rows.map((row) => this.rowToContact(row));
  }

  async findContactByKgNodeId(kgNodeId: string): Promise<Contact | null> {
    const result = await this.pool.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE kg_node_id = $1 LIMIT 1`,
      [kgNodeId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.rowToContact(row);
  }

  async findContactByRole(role: string): Promise<Contact[]> {
    const result = await this.pool.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE role = $1 ORDER BY created_at ASC`,
      [role],
    );

    return result.rows.map((row) => this.rowToContact(row));
  }

  async findContactBySystemRole(systemRole: SystemRole): Promise<Contact | null> {
    const result = await this.pool.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE system_role = $1 LIMIT 1`,
      [systemRole],
    );

    const row = result.rows[0];
    if (!row) return null;
    return this.rowToContact(row);
  }

  async listContacts(filters?: { tier?: ContactTier; kind?: ContactKind[]; limit?: number; offset?: number }): Promise<Contact[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    // tier filter (issue #945) — the single capability axis after the #955 cutover.
    if (filters?.tier != null) {
      params.push(filters.tier);
      conditions.push(`tier = $${params.length}`);
    }

    // kind filter: pass as a Postgres array and use = ANY($N) for inclusion.
    if (filters?.kind != null && filters.kind.length > 0) {
      params.push(filters.kind);
      conditions.push(`kind = ANY($${params.length})`);
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    let sql = `SELECT ${CONTACT_COLS} FROM contacts${where} ORDER BY created_at ASC`;

    if (filters?.limit != null) {
      params.push(filters.limit);
      sql += ` LIMIT $${params.length}`;
    }

    // Skip OFFSET 0 — it is a no-op in Postgres and saves a parameter slot.
    // InMemory backend uses slice(offset, end) which also handles 0 correctly.
    if (filters?.offset != null && filters.offset > 0) {
      params.push(filters.offset);
      sql += ` OFFSET $${params.length}`;
    }

    const result = await this.pool.query<ContactRow>(sql, params);

    return result.rows.map((row) => this.rowToContact(row));
  }

  async updateContact(contact: Contact, client?: DbPoolClient): Promise<void> {
    this.logger.debug({ contactId: contact.id }, 'contacts: updating contact');
    // system_role is included so bootstrap and any future setter can persist it through the standard update path.
    // tier and kind (migration 055) are included so setTier keeps them in sync.
    // contact_confidence and last_seen_at remain scoring-owned and are not updated here.
    const queryFn = client ?? this.pool;
    await queryFn.query(
      `UPDATE contacts SET
         kg_node_id = $2, display_name = $3, role = $4, system_role = $5,
         notes = $6, tier = $7, kind = $8, updated_at = $9,
         preferred_name = $10, title = $11, organization = $12, primary_email = $13,
         primary_phone = $14, timezone = $15, locale = $16, location = $17,
         pronouns = $18, linkedin_url = $19, bio = $20, birthday = $21
       WHERE id = $1`,
      [
        contact.id, contact.kgNodeId, contact.displayName, contact.role, contact.systemRole,
        contact.notes, contact.tier, contact.kind, contact.updatedAt,
        contact.preferredName, contact.title, contact.organization, contact.primaryEmail,
        contact.primaryPhone, contact.timezone, contact.locale, contact.location,
        contact.pronouns, contact.linkedinUrl, contact.bio, contact.birthday,
      ],
    );
  }

  async updateScoringFields(
    contactId: string,
    updates: {
      inboundMessageCountDelta?: number;
      outboundMessageCountDelta?: number;
      contactConfidence: number;
      lastSeenAt?: Date;
    },
  ): Promise<void> {
    this.logger.debug({ contactId }, 'contacts: updating scoring fields');
    await this.pool.query(
      `UPDATE contacts
       SET contact_confidence = $2,
           inbound_message_count = inbound_message_count + $3,
           outbound_message_count = outbound_message_count + $4,
           last_seen_at = COALESCE($5, last_seen_at),
           updated_at = now()
       WHERE id = $1`,
      [
        contactId,
        updates.contactConfidence,
        updates.inboundMessageCountDelta ?? 0,
        updates.outboundMessageCountDelta ?? 0,
        updates.lastSeenAt ?? null,
      ],
    );
  }

  async createIdentity(identity: ChannelIdentity): Promise<void> {
    this.logger.debug(
      { identityId: identity.id, contactId: identity.contactId, channel: identity.channel },
      'contacts: creating channel identity',
    );
    await this.pool.query(
      `INSERT INTO contact_channel_identities
         (id, contact_id, channel, channel_identifier, label, verified, verified_at, source, status, created_at, updated_at,
          derived_from_identity_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        identity.id,
        identity.contactId,
        identity.channel,
        identity.channelIdentifier,
        identity.label,
        identity.verified,
        identity.verifiedAt,
        identity.source,
        identity.status,
        identity.createdAt,
        identity.updatedAt,
        identity.derivedFromIdentityId ?? null,
      ],
    );
  }

  async getIdentity(identityId: string): Promise<ChannelIdentity | null> {
    const result = await this.pool.query<{
      id: string;
      contact_id: string;
      channel: string;
      channel_identifier: string;
      label: string | null;
      verified: boolean;
      verified_at: Date | null;
      status: string;
      source: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, contact_id, channel, channel_identifier, label, verified, verified_at, status, source, created_at, updated_at, derived_from_identity_id
       FROM contact_channel_identities WHERE id = $1`,
      [identityId],
    );
    const row = result.rows[0];
    return row ? this.rowToIdentity(row) : null;
  }

  async getIdentitiesForContact(contactId: string): Promise<ChannelIdentity[]> {
    const result = await this.pool.query<{
      id: string;
      contact_id: string;
      channel: string;
      channel_identifier: string;
      label: string | null;
      verified: boolean;
      verified_at: Date | null;
      status: string;
      source: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, contact_id, channel, channel_identifier, label, verified, verified_at, status, source, created_at, updated_at, derived_from_identity_id
       FROM contact_channel_identities WHERE contact_id = $1 ORDER BY created_at ASC`,
      [contactId],
    );

    return result.rows.map((row) => this.rowToIdentity(row));
  }

  async listIdentitiesOnChannels(channels: string[]): Promise<ChannelIdentity[]> {
    if (channels.length === 0) return [];
    const result = await this.pool.query<{
      id: string;
      contact_id: string;
      channel: string;
      channel_identifier: string;
      label: string | null;
      verified: boolean;
      verified_at: Date | null;
      status: string;
      source: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, contact_id, channel, channel_identifier, label, verified, verified_at, status, source, created_at, updated_at, derived_from_identity_id
       FROM contact_channel_identities WHERE channel = ANY($1::text[])`,
      [channels],
    );
    return result.rows.map((row) => this.rowToIdentity(row));
  }

  async resolveByChannelIdentity(
    channel: string,
    channelIdentifier: string,
  ): Promise<ResolvedSender | null> {
    // Normalize email lookups to lowercase so mixed-case entries (stored before
    // write-time normalization was added) are still matched.
    const normalizedId = channel === 'email'
      ? channelIdentifier.toLowerCase()
      : channelIdentifier;

    const result = await this.pool.query<{
      id: string;
      display_name: string;
      role: string | null;
      system_role: string | null;
      tier: string;
      kind: string;
      kg_node_id: string | null;
      verified: boolean;
      contact_confidence: string;  // NUMERIC returned as string by node-pg
      active: boolean;
    }>(
      // A defunct or bounced identity still resolves the contact but confers no verified
      // trust (R32, #2475): e.g. an address the principal said is no longer theirs.
      `SELECT c.id, c.display_name, c.role, c.system_role,
              c.tier, c.kind, c.kg_node_id,
              (cci.verified AND cci.status = 'active') AS verified, c.contact_confidence,
              (cci.status = 'active') AS active
       FROM contact_channel_identities cci
       JOIN contacts c ON c.id = cci.contact_id
       WHERE cci.channel = $1
         AND CASE WHEN $1 = 'email' THEN LOWER(cci.channel_identifier) = $2
                  ELSE cci.channel_identifier = $2 END`,
      [channel, normalizedId],
    );

    const row = result.rows[0];
    if (!row) return null;

    return withoutPrincipalStandingUnlessActive(row.active, {
      contactId: row.id,
      displayName: row.display_name,
      role: row.role,
      // Validate system_role — DB CHECK constraint normally prevents invalid values, but
      // guard defensively the same way we guard tier below.
      systemRole: (row.system_role === 'principal' || row.system_role === 'agent') ? row.system_role : null,
      kgNodeId: row.kg_node_id,
      verified: row.verified,
      // PostgreSQL returns NUMERIC as a string via node-pg.
      // Guard against NaN — if migration 020 hasn't run, the column is absent and
      // parseFloat(undefined) = NaN, which would silently corrupt trust score computation.
      contactConfidence: (() => {
        const v = parseFloat(row.contact_confidence);
        return isFinite(v) ? v : 0.0;
      })(),
      // Validate tier against the allowed enum — fail-closed on corrupt DB values.
      // null/undefined (column absent pre-migration) → 'unknown' (benign, conservative).
      // A PRESENT but unrecognized value is a data integrity problem: log at ERROR and
      // return 'blocked' so a corrupted 'blocked' row cannot be un-blocked by bad data.
      tier: (() => {
        if (row.tier == null) return 'unknown' as ContactTier;
        if ((Object.keys(TIER_RANK) as ContactTier[]).includes(row.tier as ContactTier)) {
          return row.tier as ContactTier;
        }
        this.logger.error(
          { contactId: row.id, rawTier: row.tier },
          'contacts: unrecognized tier value in DB — failing closed to blocked',
        );
        return 'blocked' as ContactTier;
      })(),
      kind: (() => {
        if (row.kind == null) return 'person' as ContactKind;
        if ((['person', 'organization', 'automated', 'principal', 'agent'] as ContactKind[]).includes(row.kind as ContactKind)) {
          return row.kind as ContactKind;
        }
        this.logger.error(
          { contactId: row.id, rawKind: row.kind },
          'contacts: unrecognized kind value in DB',
        );
        return 'person' as ContactKind;
      })(),
    });
  }

  async unlinkIdentity(identityId: string): Promise<boolean> {
    this.logger.debug({ identityId }, 'Unlinking channel identity');
    const result = await this.pool.query('DELETE FROM contact_channel_identities WHERE id = $1', [identityId]);
    return (result.rowCount ?? 0) > 0;
  }


  async elevateTierToKnown(contactId: string, _reason: string): Promise<boolean> {
    // Atomic conditional: only upgrades tier when it is STILL 'unknown' at write time
    // AND the contact's kind is not automated or agent.
    // The reason parameter is accepted for interface compatibility but not written to the
    // DB here — it is logged at the service layer for the audit trail.
    const result = await this.pool.query(
      `UPDATE contacts
       SET tier = 'known', updated_at = now()
       WHERE id = $1
         AND COALESCE(tier, 'unknown') = 'unknown'
         AND COALESCE(kind, 'person') NOT IN ('automated', 'agent')`,
      [contactId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async setIdentityStatus(identityId: string, status: IdentityStatus): Promise<ChannelIdentity> {
    this.logger.debug({ identityId, status }, 'contacts: updating identity status');
    const result = await this.pool.query<{
      id: string;
      contact_id: string;
      channel: string;
      channel_identifier: string;
      label: string | null;
      verified: boolean;
      verified_at: Date | null;
      status: string;
      source: string;
      created_at: Date;
      updated_at: Date;
    }>(
      // A defunct number is defunct on every channel, so every row derived from it,
      // directly or through another derived row, goes with it (#2447): left active, a
      // send could still pick them. Reactivating the source brings back the descendants
      // that are defunct, which a derivation would otherwise skip for good. Bounced
      // stays per-row: a delivery failure can be specific to one channel.
      `WITH RECURSIVE descendants AS (
         SELECT id FROM contact_channel_identities WHERE derived_from_identity_id = $2
         UNION
         SELECT child.id FROM contact_channel_identities child
         JOIN descendants parent ON child.derived_from_identity_id = parent.id
       )
       UPDATE contact_channel_identities
       SET status = $1, updated_at = now()
       WHERE id = $2
          OR (id IN (SELECT id FROM descendants)
              AND ($1 = 'defunct' OR ($1 = 'active' AND status = 'defunct')))
       RETURNING id, contact_id, channel, channel_identifier, label, verified, verified_at, status, source, created_at, updated_at, derived_from_identity_id`,
      [status, identityId],
    );

    const row = result.rows.find((candidate) => candidate.id === identityId);
    if (!row) {
      throw new IdentityNotFoundError(identityId);
    }
    return this.rowToIdentity(row);
  }

  async verifyIdentity(identityId: string): Promise<ChannelIdentity> {
    this.logger.debug({ identityId }, 'contacts: verifying identity');
    const result = await this.pool.query<{
      id: string;
      contact_id: string;
      channel: string;
      channel_identifier: string;
      label: string | null;
      verified: boolean;
      verified_at: Date | null;
      status: string;
      source: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `UPDATE contact_channel_identities
       SET verified = true,
           verified_at = COALESCE(verified_at, now()),
           updated_at = now()
       WHERE id = $1
       RETURNING id, contact_id, channel, channel_identifier, label, verified, verified_at, status, source, created_at, updated_at, derived_from_identity_id`,
      [identityId],
    );

    const row = result.rows[0];
    if (!row) {
      throw new IdentityNotFoundError(identityId);
    }
    return this.rowToIdentity(row);
  }

  async getAuthOverrides(contactId: string): Promise<Array<{ permission: string; granted: boolean }>> {
    const result = await this.pool.query<{
      permission: string;
      granted: boolean;
    }>(
      `SELECT permission, granted FROM contact_auth_overrides
       WHERE contact_id = $1 AND revoked_at IS NULL`,
      [contactId],
    );

    return result.rows.map((row) => ({
      permission: row.permission,
      granted: row.granted,
    }));
  }

  async createAuthOverride(override: AuthOverride, client?: DbPoolClient): Promise<void> {
    this.logger.debug(
      { contactId: override.contactId, permission: override.permission, granted: override.granted },
      'contacts: creating auth override',
    );
    // Upsert: if an active override exists for this contact+permission, update it.
    // Partial unique index contact_auth_overrides_active_unique supports this (#45).
    const q = client ?? this.pool;
    await q.query(
      `INSERT INTO contact_auth_overrides (id, contact_id, permission, granted, granted_by, created_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (contact_id, permission) WHERE revoked_at IS NULL DO UPDATE
         SET granted = EXCLUDED.granted,
             granted_by = EXCLUDED.granted_by,
             created_at = EXCLUDED.created_at,
             revoked_at = NULL`,
      [override.id, override.contactId, override.permission, override.granted, override.grantedBy, override.createdAt, override.revokedAt],
    );
  }

  async revokeAuthOverride(contactId: string, permission: string, client?: DbPoolClient): Promise<boolean> {
    this.logger.debug({ contactId, permission }, 'Revoking auth override');
    const result = await (client ?? this.pool).query(
      `UPDATE contact_auth_overrides SET revoked_at = now()
       WHERE contact_id = $1 AND permission = $2 AND revoked_at IS NULL`,
      [contactId, permission],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ---- Grant recommendations (issue #952) ----

  async createGrantRecommendation(rec: GrantRecommendation): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO grant_recommendations
         (id, contact_id, permission, reasoning, status, suggested_at, resolved_at, resolved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (contact_id, permission) DO NOTHING`,
      [rec.id, rec.contactId, rec.permission, rec.reasoning, rec.status, rec.suggestedAt, rec.resolvedAt, rec.resolvedBy],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getGrantRecommendation(id: string): Promise<GrantRecommendation | null> {
    const result = await this.pool.query<{
      id: string; contact_id: string; permission: string; reasoning: string;
      status: string; suggested_at: Date; resolved_at: Date | null; resolved_by: string | null;
    }>(
      `SELECT id, contact_id, permission, reasoning, status, suggested_at, resolved_at, resolved_by
       FROM grant_recommendations WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.rowToGrantRecommendation(row);
  }

  async findGrantRecommendation(contactId: string, permission: string): Promise<GrantRecommendation | null> {
    const result = await this.pool.query<{
      id: string; contact_id: string; permission: string; reasoning: string;
      status: string; suggested_at: Date; resolved_at: Date | null; resolved_by: string | null;
    }>(
      `SELECT id, contact_id, permission, reasoning, status, suggested_at, resolved_at, resolved_by
       FROM grant_recommendations WHERE contact_id = $1 AND permission = $2`,
      [contactId, permission],
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.rowToGrantRecommendation(row);
  }

  async listGrantRecommendations(
    filters?: { status?: GrantRecommendationStatus; limit?: number },
  ): Promise<GrantRecommendation[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.status) {
      params.push(filters.status);
      conditions.push(`status = $${params.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    if (filters?.limit) {
      params.push(filters.limit);
    }
    const limitClause = filters?.limit ? `LIMIT $${params.length}` : '';

    const result = await this.pool.query<{
      id: string; contact_id: string; permission: string; reasoning: string;
      status: string; suggested_at: Date; resolved_at: Date | null; resolved_by: string | null;
    }>(
      `SELECT id, contact_id, permission, reasoning, status, suggested_at, resolved_at, resolved_by
       FROM grant_recommendations ${where} ORDER BY suggested_at DESC ${limitClause}`,
      params,
    );
    return result.rows.map(row => this.rowToGrantRecommendation(row));
  }

  async resolveGrantRecommendation(id: string, status: 'approved' | 'declined', resolvedBy: string, client?: DbPoolClient): Promise<boolean> {
    const q = client ?? this.pool;
    const result = await q.query(
      `UPDATE grant_recommendations
       SET status = $2, resolved_at = now(), resolved_by = $3
       WHERE id = $1 AND status = 'pending'`,
      [id, status, resolvedBy],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async withTransaction<T>(fn: (client?: DbPoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      // Wrap ROLLBACK in its own try/catch: if ROLLBACK throws (e.g. connection severed),
      // log and swallow that secondary error so the original err — the real root cause —
      // is what propagates to the caller.
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        this.logger.error({ rollbackErr }, 'contacts: withTransaction ROLLBACK failed');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private rowToGrantRecommendation(row: {
    id: string; contact_id: string; permission: string; reasoning: string;
    status: string; suggested_at: Date; resolved_at: Date | null; resolved_by: string | null;
  }): GrantRecommendation {
    return {
      id: row.id,
      contactId: row.contact_id,
      permission: row.permission,
      reasoning: row.reasoning,
      status: row.status as GrantRecommendationStatus,
      suggestedAt: row.suggested_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by,
    };
  }

  async createCalendarLink(calendar: ContactCalendar): Promise<void> {
    this.logger.debug({ calendarId: calendar.id, nylasCalendarId: calendar.nylasCalendarId }, 'contacts: linking calendar');
    await this.pool.query(
      `INSERT INTO contact_calendars (id, nylas_calendar_id, contact_id, label, is_primary, read_only, timezone, principal_mailbox_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [calendar.id, calendar.nylasCalendarId, calendar.contactId, calendar.label, calendar.isPrimary, calendar.readOnly, calendar.timezone, calendar.principalMailboxId, calendar.createdAt, calendar.updatedAt],
    );
  }

  async deleteCalendarLink(nylasCalendarId: string): Promise<boolean> {
    this.logger.debug({ nylasCalendarId }, 'contacts: unlinking calendar');
    const result = await this.pool.query(
      'DELETE FROM contact_calendars WHERE nylas_calendar_id = $1',
      [nylasCalendarId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getCalendarsForContact(contactId: string): Promise<ContactCalendar[]> {
    const result = await this.pool.query<{
      id: string;
      nylas_calendar_id: string;
      contact_id: string | null;
      label: string;
      is_primary: boolean;
      read_only: boolean;
      timezone: string | null;
      principal_mailbox_id: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, nylas_calendar_id, contact_id, label, is_primary, read_only, timezone, principal_mailbox_id, created_at, updated_at
       FROM contact_calendars WHERE contact_id = $1 ORDER BY created_at ASC`,
      [contactId],
    );
    return result.rows.map((row) => this.rowToCalendar(row));
  }

  async resolveCalendar(nylasCalendarId: string): Promise<ResolvedCalendar | null> {
    const result = await this.pool.query<{
      contact_id: string | null;
      label: string;
      is_primary: boolean;
      read_only: boolean;
      principal_mailbox_id: string | null;
    }>(
      `SELECT contact_id, label, is_primary, read_only, principal_mailbox_id
       FROM contact_calendars WHERE nylas_calendar_id = $1`,
      [nylasCalendarId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      contactId: row.contact_id,
      label: row.label,
      isPrimary: row.is_primary,
      readOnly: row.read_only,
      principalMailboxId: row.principal_mailbox_id,
    };
  }

  async getPrimaryCalendar(contactId: string, principalMailboxId?: string): Promise<ContactCalendar | null> {
    // One primary per (contact, mailbox) since migration 126. Without a mailbox, the default
    // mailbox's row comes first, then the oldest; the ORDER BY keeps the pick deterministic.
    const result = await this.pool.query<CalendarRow>(
      `SELECT c.id, c.nylas_calendar_id, c.contact_id, c.label, c.is_primary, c.read_only, c.timezone,
              c.principal_mailbox_id, c.created_at, c.updated_at
       FROM contact_calendars c
       LEFT JOIN principal_mailboxes pm ON pm.id = c.principal_mailbox_id
       WHERE c.contact_id = $1 AND c.is_primary = true
         AND ($2::text IS NULL OR c.principal_mailbox_id = $2)
       ORDER BY (pm.is_default IS TRUE AND pm.removed_at IS NULL) DESC, c.created_at ASC, c.id ASC
       LIMIT 1`,
      [contactId, principalMailboxId ?? null],
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.rowToCalendar(row);
  }

  async getCalendarsForMailbox(principalMailboxId: string): Promise<ContactCalendar[]> {
    const result = await this.pool.query<CalendarRow>(
      `SELECT id, nylas_calendar_id, contact_id, label, is_primary, read_only, timezone, principal_mailbox_id, created_at, updated_at
       FROM contact_calendars WHERE principal_mailbox_id = $1 ORDER BY created_at ASC, id ASC`,
      [principalMailboxId],
    );
    return result.rows.map((row) => this.rowToCalendar(row));
  }

  async setCalendarMailbox(nylasCalendarId: string, principalMailboxId: string): Promise<boolean> {
    this.logger.debug({ mailboxId: principalMailboxId }, 'contacts: moving a calendar to another mailbox');
    const result = await this.pool.query(
      'UPDATE contact_calendars SET principal_mailbox_id = $2, updated_at = now() WHERE nylas_calendar_id = $1',
      [nylasCalendarId, principalMailboxId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async reattachIdentities(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<void> {
    const q = client ?? this.pool;
    // Delete identities that would conflict with the primary's existing ones: an exact
    // (channel, identifier) match, or — for email — a case-insensitive one, which
    // idx_cci_email_lower_unique would otherwise reject on the re-point below.
    await q.query(
      `DELETE FROM contact_channel_identities s
       WHERE s.contact_id = $1
         AND EXISTS (
           SELECT 1
           FROM contact_channel_identities p
           WHERE p.contact_id = $2
             AND p.channel = s.channel
             AND (p.channel_identifier = s.channel_identifier
                  OR (s.channel = 'email' AND lower(p.channel_identifier) = lower(s.channel_identifier)))
         )`,
      [fromContactId, toContactId],
    );
    await q.query(
      `UPDATE contact_channel_identities SET contact_id = $1 WHERE contact_id = $2`,
      [toContactId, fromContactId],
    );
  }

  async reattachAuthOverrides(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<void> {
    const q = client ?? this.pool;
    await q.query(
      `DELETE FROM contact_auth_overrides
       WHERE contact_id = $1
         AND revoked_at IS NULL
         AND permission IN (
           SELECT permission FROM contact_auth_overrides
           WHERE contact_id = $2 AND revoked_at IS NULL
         )`,
      [fromContactId, toContactId],
    );
    // Only re-point active (non-revoked) rows; revoked rows stay on the secondary
    // and will be effectively deleted when the secondary contact is deleted.
    await q.query(
      `UPDATE contact_auth_overrides SET contact_id = $1 WHERE contact_id = $2 AND revoked_at IS NULL`,
      [toContactId, fromContactId],
    );
  }

  async addDedupExclusion(pair: ExclusionPair, decidedBy: string): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO contact_dedup_exclusions (contact_a_id, contact_b_id, decided_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (contact_a_id, contact_b_id) DO NOTHING
       RETURNING contact_a_id`,
      [pair.contactAId, pair.contactBId, decidedBy],
    );
    // An empty result means ON CONFLICT swallowed the insert — the pair was already
    // excluded. That is a successful no-op, not a failure: re-excluding a pair the
    // principal already ruled on must stay idempotent.
    return result.rows.length > 0;
  }

  async hasDedupExclusion(pair: ExclusionPair): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM contact_dedup_exclusions
       WHERE contact_a_id = $1 AND contact_b_id = $2`,
      [pair.contactAId, pair.contactBId],
    );
    return result.rows.length > 0;
  }

  async listDedupExclusions(): Promise<ExclusionPair[]> {
    const result = await this.pool.query(
      `SELECT contact_a_id, contact_b_id FROM contact_dedup_exclusions`,
    );
    return result.rows.map((row: { contact_a_id: string; contact_b_id: string }) => ({
      contactAId: row.contact_a_id,
      contactBId: row.contact_b_id,
    }));
  }

  async reattachDedupExclusions(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<ReattachExclusionsResult> {
    const q = client ?? this.pool;
    // Copy the loser's exclusions onto the survivor, renormalizing each pair with
    // LEAST/GREATEST so the ordered-pair CHECK still holds after the swap.
    //
    // WHERE other <> $1 drops the exclusion between the two contacts being merged:
    // merging them is a decision that they ARE the same person, which supersedes the
    // earlier "not the same person" ruling. Keeping it would produce a self-pair.
    //
    // ON CONFLICT DO NOTHING drops rows the survivor already holds for the same
    // counterparty; the survivor's own decided_at / decided_by provenance wins.
    const moved = await q.query(
      `INSERT INTO contact_dedup_exclusions (contact_a_id, contact_b_id, decided_at, decided_by)
       SELECT LEAST($1::uuid, other), GREATEST($1::uuid, other), decided_at, decided_by
       FROM (
         SELECT CASE WHEN contact_a_id = $2::uuid THEN contact_b_id ELSE contact_a_id END AS other,
                decided_at,
                decided_by
         FROM contact_dedup_exclusions
         WHERE contact_a_id = $2::uuid OR contact_b_id = $2::uuid
       ) AS loser_pairs
       WHERE other <> $1::uuid
       ON CONFLICT (contact_a_id, contact_b_id) DO NOTHING
       RETURNING contact_a_id`,
      [toContactId, fromContactId],
    );

    // Delete the loser's rows explicitly rather than relying on the FK cascade that
    // fires when the secondary contact row is deleted — reattach must leave a
    // consistent table even when called outside the merge write sequence.
    const removed = await q.query(
      `DELETE FROM contact_dedup_exclusions
       WHERE contact_a_id = $1::uuid OR contact_b_id = $1::uuid
       RETURNING contact_a_id`,
      [fromContactId],
    );

    // The caller logs any drop. Reporting removed vs moved (rather than just "done")
    // also surfaces a future divergence between what the INSERT carried across and what
    // the DELETE removed, which would otherwise be silent data loss.
    return {
      removed: removed.rows.length,
      moved: moved.rows.length,
      dropped: removed.rows.length - moved.rows.length,
    };
  }

  async reattachContactReferences(fromContactId: string, toContactId: string, client?: DbPoolClient): Promise<ContactReferenceCounts> {
    const q = client ?? this.pool;
    const counts = emptyContactReferenceCounts();
    const params = [fromContactId, toContactId];
    const run = async (sql: string): Promise<number> => (await q.query(sql, params)).rowCount ?? 0;

    // contact_calendars — idx_contact_calendars_primary_per_mailbox allows one primary per contact
    // per mailbox. When the survivor already has one for the same mailbox, the moved calendar
    // stops being primary first.
    counts.contact_calendars_demoted = await run(
      `UPDATE contact_calendars c SET is_primary = false, updated_at = now()
       WHERE c.contact_id = $1 AND c.is_primary
         AND EXISTS (SELECT 1 FROM contact_calendars s WHERE s.contact_id = $2 AND s.is_primary
                       AND COALESCE(s.principal_mailbox_id, '') = COALESCE(c.principal_mailbox_id, ''))`,
    );
    counts.contact_calendars = await run(
      `UPDATE contact_calendars SET contact_id = $2, updated_at = now() WHERE contact_id = $1`,
    );

    // grant_recommendations — UNIQUE (contact_id, permission). The survivor's row for a
    // permission wins; the secondary's duplicate is dropped.
    counts.grant_recommendations_dropped = await run(
      `DELETE FROM grant_recommendations s
       WHERE s.contact_id = $1
         AND EXISTS (SELECT 1 FROM grant_recommendations p WHERE p.contact_id = $2 AND p.permission = s.permission)`,
    );
    counts.grant_recommendations = await run(
      `UPDATE grant_recommendations SET contact_id = $2 WHERE contact_id = $1`,
    );

    // conversation_resolved_entities — PK (conversation_id, agent_id, contact_id)
    // (migration 088). On a collision the survivor's row keeps the later resolved_at, so
    // "recently resolved in this conversation" stays true; the secondary's is dropped.
    await run(
      `UPDATE conversation_resolved_entities p
       SET resolved_at = GREATEST(p.resolved_at, s.resolved_at)
       FROM conversation_resolved_entities s
       WHERE p.contact_id = $2 AND s.contact_id = $1
         AND p.conversation_id = s.conversation_id AND p.agent_id = s.agent_id`,
    );
    counts.conversation_resolved_entities_dropped = await run(
      `DELETE FROM conversation_resolved_entities s
       WHERE s.contact_id = $1
         AND EXISTS (
           SELECT 1 FROM conversation_resolved_entities p
           WHERE p.contact_id = $2 AND p.conversation_id = s.conversation_id AND p.agent_id = s.agent_id
         )`,
    );
    counts.conversation_resolved_entities = await run(
      `UPDATE conversation_resolved_entities SET contact_id = $2 WHERE contact_id = $1`,
    );

    // ON DELETE SET NULL columns (migrations 049, 082/089, 090). held_messages, also named
    // in the spec, was dropped by migration 059 and has nothing left to re-point.
    counts.tasks_waiting_on = await run(
      `UPDATE tasks SET waiting_on_contact_id = $2 WHERE waiting_on_contact_id = $1`,
    );
    counts.voice_sessions = await run(
      `UPDATE voice_sessions SET caller_contact_id = $2 WHERE caller_contact_id = $1`,
    );
    counts.working_memory = await run(
      `UPDATE working_memory SET sender_contact_id = $2 WHERE sender_contact_id = $1`,
    );

    // originator JSONB lineage (migrations 040, 041, 054, 065, 086). No FK, so a deleted
    // contact id would linger there forever. One literal statement per table: no SQL is
    // assembled from strings.
    counts.originator_tasks = await run(
      `UPDATE tasks SET originator = jsonb_set(originator, '{contactId}', to_jsonb($2::text))
       WHERE originator->>'contactId' = $1::text`,
    );
    counts.originator_scheduled_jobs = await run(
      `UPDATE scheduled_jobs SET originator = jsonb_set(originator, '{contactId}', to_jsonb($2::text))
       WHERE originator->>'contactId' = $1::text`,
    );
    counts.originator_bullpen_threads = await run(
      `UPDATE bullpen_threads SET originator = jsonb_set(originator, '{contactId}', to_jsonb($2::text))
       WHERE originator->>'contactId' = $1::text`,
    );
    counts.originator_secret_capture_tokens = await run(
      `UPDATE secret_capture_tokens SET originator = jsonb_set(originator, '{contactId}', to_jsonb($2::text))
       WHERE originator->>'contactId' = $1::text`,
    );
    counts.originator_pending_delegations = await run(
      `UPDATE pending_delegations SET originator = jsonb_set(originator, '{contactId}', to_jsonb($2::text))
       WHERE originator->>'contactId' = $1::text`,
    );

    // outbound_context recipients (migration 104, #2261): a bare UUID[] with no FK, like the
    // originator JSON above. Left alone, an answer from the merged person arrives without
    // the question Curia sent the absorbed contact. The ids in recorded messages move too,
    // so a contact-scoped read still finds the survivor's own words.
    counts.outbound_context_recipients = await run(
      `UPDATE outbound_context
          SET recipient_contact_ids = ARRAY(
                SELECT DISTINCT r FROM unnest(array_replace(recipient_contact_ids, $1::uuid, $2::uuid)) AS r),
              recipient_messages = (
                SELECT COALESCE(jsonb_agg(
                         CASE WHEN m->>'contact_id' = $1::text
                              THEN jsonb_set(m, '{contact_id}', to_jsonb($2::text)) ELSE m END
                         ORDER BY ord), '[]'::jsonb)
                  FROM jsonb_array_elements(recipient_messages) WITH ORDINALITY AS t(m, ord))
        WHERE recipient_contact_ids @> ARRAY[$1::uuid]`,
    );

    this.logger.debug({ fromContactId, toContactId, counts }, 'contacts: reattached contact references');
    return counts;
  }

  async writeMergedContact(id: string, row: MergedContactRow, client?: DbPoolClient): Promise<void> {
    this.logger.debug({ contactId: id }, 'contacts: writing merged contact row');
    await (client ?? this.pool).query(
      `UPDATE contacts SET
         kg_node_id = $2, display_name = $3, role = $4, notes = $5, tier = $6, kind = $7,
         preferred_name = $8, title = $9, organization = $10, primary_email = $11,
         primary_phone = $12, timezone = $13, locale = $14, location = $15,
         pronouns = $16, linkedin_url = $17, bio = $18, birthday = $19,
         contact_confidence = $20, last_seen_at = $21,
         inbound_message_count = $22, outbound_message_count = $23,
         updated_at = now()
       WHERE id = $1`,
      [
        id, row.kgNodeId, row.displayName, row.role, row.notes, row.tier, row.kind,
        row.preferredName, row.title, row.organization, row.primaryEmail,
        row.primaryPhone, row.timezone, row.locale, row.location,
        row.pronouns, row.linkedinUrl, row.bio, row.birthday,
        row.contactConfidence, row.lastSeenAt,
        row.inboundMessageCount, row.outboundMessageCount,
      ],
    );
  }

  async lockContactsForMerge(ids: string[], client?: DbPoolClient): Promise<Contact[]> {
    if (!client) {
      // FOR UPDATE outside a transaction releases the lock as soon as the statement ends,
      // which would silently make the merge's read-modify-write unprotected again.
      throw new Error('contacts: lockContactsForMerge needs the merge transaction client');
    }
    const result = await client.query<ContactRow>(
      `SELECT ${CONTACT_COLS} FROM contacts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [ids],
    );
    return result.rows.map(row => this.rowToContact(row));
  }

  async deleteContact(id: string, client?: DbPoolClient): Promise<void> {
    this.logger.debug({ contactId: id }, 'contacts: deleting contact');
    await (client ?? this.pool).query(`DELETE FROM contacts WHERE id = $1`, [id]);
  }

  // -- Row mapping helpers --

  private rowToContact(row: ContactRow): Contact {
    return {
      id: row.id,
      kgNodeId: row.kg_node_id,
      displayName: row.display_name,
      role: row.role,
      systemRole: (row.system_role === 'principal' || row.system_role === 'agent' || row.system_role === 'system')
        ? row.system_role
        : null,
      // Capability axis (migration 055). Fail-closed on corrupt DB values:
      // null/undefined (column absent pre-migration) → safe default.
      // A PRESENT but unrecognized tier is a data integrity problem — log at ERROR
      // and return 'blocked' so a corrupted 'blocked' row cannot be un-blocked by
      // bad data. For kind (not a security gate), log at ERROR but keep 'person'.
      tier: (() => {
        if (row.tier == null) return 'unknown' as ContactTier;
        if ((Object.keys(TIER_RANK) as ContactTier[]).includes(row.tier as ContactTier)) {
          return row.tier as ContactTier;
        }
        this.logger.error(
          { contactId: row.id, rawTier: row.tier },
          'contacts: unrecognized tier value in DB — failing closed to blocked',
        );
        return 'blocked' as ContactTier;
      })(),
      kind: (() => {
        if (row.kind == null) return 'person' as ContactKind;
        if ((['person', 'organization', 'automated', 'principal', 'agent'] as ContactKind[]).includes(row.kind as ContactKind)) {
          return row.kind as ContactKind;
        }
        this.logger.error(
          { contactId: row.id, rawKind: row.kind },
          'contacts: unrecognized kind value in DB',
        );
        return 'person' as ContactKind;
      })(),
      // PostgreSQL returns NUMERIC as a string via node-pg.
      // Guard against NaN — if migration 020 hasn't run, the column is absent and
      // parseFloat(undefined) = NaN, which would silently corrupt trust score computation.
      contactConfidence: (() => {
        const v = parseFloat(row.contact_confidence);
        return isFinite(v) ? v : 0.0;
      })(),
      lastSeenAt: row.last_seen_at,
      inboundMessageCount: parseInt(row.inbound_message_count, 10) || 0,
      outboundMessageCount: parseInt(row.outbound_message_count, 10) || 0,
      notes: row.notes,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      // Canonical fields (migration 048)
      preferredName: row.preferred_name,
      title: row.title,
      organization: row.organization,
      primaryEmail: row.primary_email,
      primaryPhone: row.primary_phone,
      timezone: row.timezone,
      locale: row.locale,
      location: row.location,
      pronouns: row.pronouns,
      linkedinUrl: row.linkedin_url,
      bio: row.bio,
      birthday: row.birthday,
    };
  }

  private rowToIdentity(row: {
    id: string;
    contact_id: string;
    channel: string;
    channel_identifier: string;
    label: string | null;
    verified: boolean;
    verified_at: Date | null;
    status: string;
    source: string;
    created_at: Date;
    updated_at: Date;
    derived_from_identity_id?: string | null;
  }): ChannelIdentity {
    return {
      id: row.id,
      contactId: row.contact_id,
      channel: row.channel,
      channelIdentifier: row.channel_identifier,
      label: row.label,
      verified: row.verified,
      verifiedAt: row.verified_at,
      status: row.status as IdentityStatus,
      source: row.source as IdentitySource,
      derivedFromIdentityId: row.derived_from_identity_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToCalendar(row: CalendarRow): ContactCalendar {
    return {
      id: row.id,
      nylasCalendarId: row.nylas_calendar_id,
      contactId: row.contact_id,
      label: row.label,
      isPrimary: row.is_primary,
      readOnly: row.read_only,
      timezone: row.timezone,
      principalMailboxId: row.principal_mailbox_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

// -- In-memory backend --

/**
 * In-memory storage for testing. No database required.
 * Uses Maps for contacts and identities, with array scans for search operations.
 */
class InMemoryContactBackend implements ContactServiceBackend {
  private contacts = new Map<string, Contact>();
  private identities = new Map<string, ChannelIdentity>();
  private overrides = new Map<string, AuthOverride>();
  private calendars = new Map<string, ContactCalendar>();
  /** Keyed "<contactAId>:<contactBId>" in normalized order — the in-memory analogue
   *  of the contact_dedup_exclusions primary key + ordered-pair CHECK. */
  private dedupExclusions = new Map<string, { pair: ExclusionPair; decidedAt: Date; decidedBy: string }>();

  async createContact(contact: Contact): Promise<void> {
    // Enforce the partial unique index idx_contacts_kg_node_unique to match Postgres.
    // Mirrors idx_contacts_kg_node_unique as narrowed by migration 085: organization
    // contacts are exempt, because several role addresses at one domain legitimately
    // share their organization's node (ADR-040).
    if (contact.kgNodeId !== null && contact.kind !== 'organization') {
      for (const existing of this.contacts.values()) {
        if (existing.kgNodeId === contact.kgNodeId && existing.kind !== 'organization') {
          const err = Object.assign(new Error('duplicate key value violates unique constraint "idx_contacts_kg_node_unique"'), {
            code: '23505',
            constraint: 'idx_contacts_kg_node_unique',
          });
          throw err;
        }
      }
    }
    // Enforce system_role uniqueness to match Postgres partial unique indexes
    if (contact.systemRole) {
      for (const existing of this.contacts.values()) {
        if (existing.systemRole === contact.systemRole) {
          const err = Object.assign(
            new Error(`duplicate key value violates unique constraint "idx_contacts_system_role_${contact.systemRole}"`),
            { code: '23505', constraint: `idx_contacts_system_role_${contact.systemRole}` },
          );
          throw err;
        }
      }
    }
    this.contacts.set(contact.id, contact);
  }

  async getContact(id: string): Promise<Contact | undefined> {
    return this.contacts.get(id);
  }

  async findContactByName(name: string): Promise<Contact[]> {
    // Substring match (case-insensitive) to match the Postgres ILIKE behavior
    const lowerName = name.toLowerCase();
    const results: Contact[] = [];
    for (const contact of this.contacts.values()) {
      if (contact.displayName.toLowerCase().includes(lowerName)) {
        results.push(contact);
      }
    }
    return results;
  }

  async findContactByKgNodeId(kgNodeId: string): Promise<Contact | null> {
    for (const contact of this.contacts.values()) {
      if (contact.kgNodeId === kgNodeId) return contact;
    }
    return null;
  }

  async findContactByRole(role: string): Promise<Contact[]> {
    const results: Contact[] = [];
    for (const contact of this.contacts.values()) {
      if (contact.role === role) {
        results.push(contact);
      }
    }
    return results;
  }

  async findContactBySystemRole(systemRole: SystemRole): Promise<Contact | null> {
    for (const contact of this.contacts.values()) {
      if (contact.systemRole === systemRole) return contact;
    }
    return null;
  }

  async listContacts(filters?: { tier?: ContactTier; kind?: ContactKind[]; limit?: number; offset?: number }): Promise<Contact[]> {
    let results = [...this.contacts.values()];

    // tier filter (issue #945) — the single capability axis after the #955 cutover
    if (filters?.tier != null) {
      results = results.filter((c) => c.tier === filters.tier);
    }

    // kind filter: include only contacts whose kind appears in the provided array
    if (filters?.kind != null && filters.kind.length > 0) {
      results = results.filter((c) => filters.kind!.includes(c.kind));
    }

    // Sort by createdAt ascending to match Postgres ORDER BY created_at ASC
    results.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    // Mirror the Postgres path: only apply offset when > 0 so negative values
    // (which the handler rejects, but the backend should also handle safely)
    // never produce Array.slice(negative) semantics that differ from Postgres.
    const offset = filters?.offset != null && filters.offset > 0 ? filters.offset : 0;
    const end = filters?.limit != null ? offset + filters.limit : undefined;
    results = results.slice(offset, end);

    return results;
  }

  async updateContact(contact: Contact, _client?: DbPoolClient): Promise<void> {
    // Enforce system_role uniqueness on update, to match Postgres partial unique indexes.
    // Exclude the contact being updated from the duplicate check.
    if (contact.systemRole) {
      for (const [existingId, existing] of this.contacts.entries()) {
        if (existingId !== contact.id && existing.systemRole === contact.systemRole) {
          const err = Object.assign(
            new Error(`duplicate key value violates unique constraint "idx_contacts_system_role_${contact.systemRole}"`),
            { code: '23505', constraint: `idx_contacts_system_role_${contact.systemRole}` },
          );
          throw err;
        }
      }
    }
    this.contacts.set(contact.id, contact);
  }

  async updateScoringFields(
    contactId: string,
    updates: {
      inboundMessageCountDelta?: number;
      outboundMessageCountDelta?: number;
      contactConfidence: number;
      lastSeenAt?: Date;
    },
  ): Promise<void> {
    const contact = this.contacts.get(contactId);
    if (!contact) return;
    this.contacts.set(contactId, {
      ...contact,
      contactConfidence: updates.contactConfidence,
      inboundMessageCount: contact.inboundMessageCount + (updates.inboundMessageCountDelta ?? 0),
      outboundMessageCount: contact.outboundMessageCount + (updates.outboundMessageCountDelta ?? 0),
      lastSeenAt: updates.lastSeenAt ?? contact.lastSeenAt,
      updatedAt: new Date(),
    });
  }

  async elevateTierToKnown(contactId: string, _reason: string): Promise<boolean> {
    // JS is single-threaded, so check-and-set is effectively atomic here.
    // Mirrors the conditional logic of the Postgres implementation.
    const contact = this.contacts.get(contactId);
    if (!contact || contact.tier !== 'unknown') return false;
    if (contact.kind === 'automated' || contact.kind === 'agent') return false;
    this.contacts.set(contactId, { ...contact, tier: 'known', updatedAt: new Date() });
    return true;
  }

  async createIdentity(identity: ChannelIdentity): Promise<void> {
    // Enforce UNIQUE(channel, channel_identifier) to match Postgres behavior.
    // Without this, the in-memory backend would silently allow duplicates
    // that Postgres would reject via its unique index.
    for (const existing of this.identities.values()) {
      if (existing.channel === identity.channel && existing.channelIdentifier === identity.channelIdentifier) {
        // Throw with the same shape as Postgres unique-violation errors (code 23505)
        // so callers can detect duplicates uniformly across backends.
        throw Object.assign(
          new Error(`duplicate key value violates unique constraint "contact_channel_identities_channel_channel_identifier_key"`),
          { code: '23505', constraint: 'contact_channel_identities_channel_channel_identifier_key' },
        );
      }
    }
    this.identities.set(identity.id, identity);
  }

  async getIdentity(identityId: string): Promise<ChannelIdentity | null> {
    return this.identities.get(identityId) ?? null;
  }

  async getIdentitiesForContact(contactId: string): Promise<ChannelIdentity[]> {
    const results: ChannelIdentity[] = [];
    for (const identity of this.identities.values()) {
      if (identity.contactId === contactId) {
        results.push(identity);
      }
    }
    return results;
  }

  async listIdentitiesOnChannels(channels: string[]): Promise<ChannelIdentity[]> {
    const wanted = new Set(channels);
    return [...this.identities.values()].filter((identity) => wanted.has(identity.channel));
  }

  async resolveByChannelIdentity(
    channel: string,
    channelIdentifier: string,
  ): Promise<ResolvedSender | null> {
    // Normalize email lookups to lowercase (mirrors Postgres backend).
    const normalizedId = channel === 'email'
      ? channelIdentifier.toLowerCase()
      : channelIdentifier;

    // Find the matching identity, then look up the contact
    for (const identity of this.identities.values()) {
      const storedId = channel === 'email'
        ? identity.channelIdentifier.toLowerCase()
        : identity.channelIdentifier;
      if (identity.channel === channel && storedId === normalizedId) {
        const contact = this.contacts.get(identity.contactId);
        if (contact) {
          return withoutPrincipalStandingUnlessActive(identity.status === 'active', {
            contactId: contact.id,
            displayName: contact.displayName,
            role: contact.role,
            systemRole: contact.systemRole,
            tier: contact.tier,
            kind: contact.kind,
            kgNodeId: contact.kgNodeId,
            // Only an active identity confers verified trust (R32; mirrors Postgres).
            verified: identity.verified && identity.status === 'active',
            contactConfidence: contact.contactConfidence ?? 0,
          });
        }
      }
    }
    return null;
  }

  async unlinkIdentity(identityId: string): Promise<boolean> {
    return this.identities.delete(identityId);
  }

  async setIdentityStatus(identityId: string, status: IdentityStatus): Promise<ChannelIdentity> {
    const identity = this.identities.get(identityId);
    if (!identity) {
      throw new IdentityNotFoundError(identityId);
    }
    const updatedAt = new Date();
    const updated: ChannelIdentity = { ...identity, status, updatedAt };
    this.identities.set(identityId, updated);
    // Same rule as the Postgres backend: defunct reaches every row derived from this
    // one, directly or through another derived row, and active brings back the
    // descendants that are defunct.
    const descendants = new Set<string>();
    for (let frontier = [identityId]; frontier.length > 0;) {
      const parents = new Set(frontier);
      frontier = [...this.identities.values()]
        .filter((other) => other.derivedFromIdentityId != null && parents.has(other.derivedFromIdentityId) && !descendants.has(other.id))
        .map((other) => other.id);
      for (const id of frontier) descendants.add(id);
    }
    for (const id of descendants) {
      const other = this.identities.get(id)!;
      if (status === 'defunct' || (status === 'active' && other.status === 'defunct')) {
        this.identities.set(id, { ...other, status, updatedAt });
      }
    }
    return updated;
  }

  async verifyIdentity(identityId: string): Promise<ChannelIdentity> {
    const identity = this.identities.get(identityId);
    if (!identity) {
      throw new IdentityNotFoundError(identityId);
    }
    const now = new Date();
    const updated: ChannelIdentity = {
      ...identity,
      verified: true,
      verifiedAt: identity.verifiedAt ?? now,
      updatedAt: now,
    };
    this.identities.set(identityId, updated);
    return updated;
  }

  async getAuthOverrides(contactId: string): Promise<Array<{ permission: string; granted: boolean }>> {
    const results: Array<{ permission: string; granted: boolean }> = [];
    for (const override of this.overrides.values()) {
      if (override.contactId === contactId && override.revokedAt === null) {
        results.push({ permission: override.permission, granted: override.granted });
      }
    }
    return results;
  }

  async createAuthOverride(override: AuthOverride, _client?: DbPoolClient): Promise<void> {
    // Upsert: find and replace any existing active override for the same contact+permission
    for (const [key, existing] of this.overrides.entries()) {
      if (
        existing.contactId === override.contactId &&
        existing.permission === override.permission &&
        existing.revokedAt === null
      ) {
        this.overrides.delete(key);
        break;
      }
    }
    this.overrides.set(override.id, override);
  }

  async revokeAuthOverride(contactId: string, permission: string, _client?: DbPoolClient): Promise<boolean> {
    for (const [id, override] of this.overrides) {
      if (override.contactId === contactId &&
          override.permission === permission &&
          override.revokedAt === null) {
        this.overrides.set(id, { ...override, revokedAt: new Date() });
        return true;
      }
    }
    return false;
  }

  async createCalendarLink(calendar: ContactCalendar): Promise<void> {
    // Enforce UNIQUE(nylas_calendar_id)
    for (const existing of this.calendars.values()) {
      if (existing.nylasCalendarId === calendar.nylasCalendarId) {
        // Coded like Postgres's unique_violation so callers handle both backends alike.
        throw Object.assign(new Error(`Calendar already registered: ${calendar.nylasCalendarId}`), {
          code: '23505',
          constraint: 'contact_calendars_nylas_calendar_id_key',
        });
      }
    }
    // Enforce at-most-one-primary per contact per mailbox
    if (calendar.isPrimary && calendar.contactId !== null) {
      for (const existing of this.calendars.values()) {
        if (existing.contactId === calendar.contactId && existing.isPrimary && existing.principalMailboxId === calendar.principalMailboxId) {
          throw Object.assign(new Error(`Contact ${calendar.contactId} already has a primary calendar`), {
            code: '23505',
            constraint: 'idx_contact_calendars_primary_per_mailbox',
          });
        }
      }
    }
    this.calendars.set(calendar.id, calendar);
  }

  async deleteCalendarLink(nylasCalendarId: string): Promise<boolean> {
    for (const [id, cal] of this.calendars) {
      if (cal.nylasCalendarId === nylasCalendarId) {
        this.calendars.delete(id);
        return true;
      }
    }
    return false;
  }

  async getCalendarsForContact(contactId: string): Promise<ContactCalendar[]> {
    const results: ContactCalendar[] = [];
    for (const cal of this.calendars.values()) {
      if (cal.contactId === contactId) {
        results.push(cal);
      }
    }
    return results;
  }

  async resolveCalendar(nylasCalendarId: string): Promise<ResolvedCalendar | null> {
    for (const cal of this.calendars.values()) {
      if (cal.nylasCalendarId === nylasCalendarId) {
        return {
          contactId: cal.contactId,
          label: cal.label,
          isPrimary: cal.isPrimary,
          readOnly: cal.readOnly,
          principalMailboxId: cal.principalMailboxId,
        };
      }
    }
    return null;
  }

  async getPrimaryCalendar(contactId: string, principalMailboxId?: string): Promise<ContactCalendar | null> {
    // No mailbox registry in memory, so no default to prefer: the oldest primary wins
    // (then id), which keeps the pick deterministic like the Postgres ORDER BY.
    const primaries = [...this.calendars.values()]
      .filter((cal) => cal.contactId === contactId && cal.isPrimary)
      .filter((cal) => principalMailboxId === undefined || cal.principalMailboxId === principalMailboxId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    return primaries[0] ?? null;
  }

  async getCalendarsForMailbox(principalMailboxId: string): Promise<ContactCalendar[]> {
    return [...this.calendars.values()]
      .filter((cal) => cal.principalMailboxId === principalMailboxId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  }

  async setCalendarMailbox(nylasCalendarId: string, principalMailboxId: string): Promise<boolean> {
    for (const [id, cal] of this.calendars) {
      if (cal.nylasCalendarId !== nylasCalendarId) continue;
      // Mirror idx_contact_calendars_primary_per_mailbox: a primary cannot join a mailbox
      // where its contact already has one.
      if (cal.isPrimary && cal.contactId !== null) {
        for (const other of this.calendars.values()) {
          if (other.id !== id && other.contactId === cal.contactId && other.isPrimary && other.principalMailboxId === principalMailboxId) {
            throw Object.assign(new Error(`Contact ${cal.contactId} already has a primary calendar`), {
              code: '23505',
              constraint: 'idx_contact_calendars_primary_per_mailbox',
            });
          }
        }
      }
      this.calendars.set(id, { ...cal, principalMailboxId, updatedAt: new Date() });
      return true;
    }
    return false;
  }

  async reattachIdentities(fromContactId: string, toContactId: string, _client?: DbPoolClient): Promise<void> {
    // Build set of channel:channelIdentifier keys already owned by the primary. Email is
    // compared case-insensitively, mirroring idx_cci_email_lower_unique in Postgres.
    const keyOf = (identity: ChannelIdentity): string =>
      `${identity.channel}:${identity.channel === 'email' ? identity.channelIdentifier.toLowerCase() : identity.channelIdentifier}`;
    const primaryKeys = new Set<string>();
    for (const identity of this.identities.values()) {
      if (identity.contactId === toContactId) {
        primaryKeys.add(keyOf(identity));
      }
    }
    // Re-point secondary's identities onto primary, discarding any that conflict
    for (const [id, identity] of this.identities) {
      if (identity.contactId !== fromContactId) continue;
      const key = keyOf(identity);
      if (primaryKeys.has(key)) {
        // Duplicate — would violate UNIQUE constraint in Postgres, so discard
        this.identities.delete(id);
      } else {
        this.identities.set(id, { ...identity, contactId: toContactId });
        primaryKeys.add(key);
      }
    }
  }

  async reattachAuthOverrides(fromContactId: string, toContactId: string, _client?: DbPoolClient): Promise<void> {
    // Build set of permissions already held (active) by the primary
    const primaryPerms = new Set<string>();
    for (const override of this.overrides.values()) {
      if (override.contactId === toContactId && !override.revokedAt) {
        primaryPerms.add(override.permission);
      }
    }
    // Re-point secondary's active overrides; discard if primary already has one for same permission
    for (const [id, override] of this.overrides) {
      if (override.contactId !== fromContactId || override.revokedAt) continue;
      if (primaryPerms.has(override.permission)) {
        this.overrides.delete(id);
      } else {
        this.overrides.set(id, { ...override, contactId: toContactId });
        primaryPerms.add(override.permission);
      }
    }
  }

  private static exclusionKey(pair: ExclusionPair): string {
    return `${pair.contactAId}:${pair.contactBId}`;
  }

  async addDedupExclusion(pair: ExclusionPair, decidedBy: string): Promise<boolean> {
    const key = InMemoryContactBackend.exclusionKey(pair);
    if (this.dedupExclusions.has(key)) return false;
    this.dedupExclusions.set(key, { pair, decidedAt: new Date(), decidedBy });
    return true;
  }

  async hasDedupExclusion(pair: ExclusionPair): Promise<boolean> {
    return this.dedupExclusions.has(InMemoryContactBackend.exclusionKey(pair));
  }

  async listDedupExclusions(): Promise<ExclusionPair[]> {
    return [...this.dedupExclusions.values()].map(row => row.pair);
  }

  async reattachDedupExclusions(fromContactId: string, toContactId: string, _client?: DbPoolClient): Promise<ReattachExclusionsResult> {
    let removed = 0;
    let moved = 0;

    for (const [key, row] of this.dedupExclusions) {
      const { contactAId, contactBId } = row.pair;
      if (contactAId !== fromContactId && contactBId !== fromContactId) continue;

      // Safe to mutate mid-iteration: entries appended below are always
      // (toContactId, other) with other !== fromContactId, so if the iterator revisits
      // one it exits at the guard above rather than re-processing it.
      this.dedupExclusions.delete(key);
      removed++;

      const other = contactAId === fromContactId ? contactBId : contactAId;
      // The exclusion between the two merged contacts is superseded by the merge.
      if (other === toContactId) continue;

      // Order the pair directly rather than via normalizeExclusionPair: the Postgres
      // path uses LEAST/GREATEST, which does not validate UUID shape, and the two
      // backends must agree on ids that came from the DB.
      const renormalized: ExclusionPair = toContactId < other
        ? { contactAId: toContactId, contactBId: other }
        : { contactAId: other, contactBId: toContactId };
      const newKey = InMemoryContactBackend.exclusionKey(renormalized);
      // The survivor's own row wins when both sides excluded the same counterparty.
      if (this.dedupExclusions.has(newKey)) continue;
      this.dedupExclusions.set(newKey, { ...row, pair: renormalized });
      moved++;
    }

    // Same accounting as the Postgres backend so both report the same event.
    return { removed, moved, dropped: removed - moved };
  }

  async reattachContactReferences(fromContactId: string, toContactId: string, _client?: DbPoolClient): Promise<ContactReferenceCounts> {
    // Only calendars and grant recommendations exist in memory; the other referencing
    // tables are Postgres-only, so their counts stay 0 here.
    const counts = emptyContactReferenceCounts();

    const survivorPrimaryMailboxes = new Set(
      [...this.calendars.values()].filter(c => c.contactId === toContactId && c.isPrimary).map(c => c.principalMailboxId),
    );
    for (const [id, cal] of this.calendars) {
      if (cal.contactId !== fromContactId) continue;
      let moved: ContactCalendar = { ...cal, contactId: toContactId, updatedAt: new Date() };
      if (cal.isPrimary && survivorPrimaryMailboxes.has(cal.principalMailboxId)) {
        moved = { ...moved, isPrimary: false };
        counts.contact_calendars_demoted++;
      }
      this.calendars.set(id, moved);
      counts.contact_calendars++;
    }

    const survivorPerms = new Set(
      [...this.recommendations.values()].filter(r => r.contactId === toContactId).map(r => r.permission),
    );
    for (const [key, rec] of this.recommendations) {
      if (rec.contactId !== fromContactId) continue;
      this.recommendations.delete(key);
      if (survivorPerms.has(rec.permission)) {
        counts.grant_recommendations_dropped++;
        continue;
      }
      this.recommendations.set(`${toContactId}:${rec.permission}`, { ...rec, contactId: toContactId });
      counts.grant_recommendations++;
    }
    return counts;
  }

  async lockContactsForMerge(ids: string[], _client?: DbPoolClient): Promise<Contact[]> {
    // Single-threaded: there is nothing to lock, only the current rows to return.
    return [...new Set(ids)]
      .sort()
      .map(id => this.contacts.get(id))
      .filter((c): c is Contact => c !== undefined);
  }

  async writeMergedContact(id: string, row: MergedContactRow, _client?: DbPoolClient): Promise<void> {
    const existing = this.contacts.get(id);
    if (!existing) return;
    this.contacts.set(id, { ...existing, ...row, updatedAt: new Date() });
  }

  async deleteContact(id: string, _client?: DbPoolClient): Promise<void> {
    this.contacts.delete(id);
    // Cascade-delete related rows, matching Postgres ON DELETE CASCADE behavior.
    // Without this, deleted contacts leave dangling identities/overrides in the in-memory
    // store that can bleed into subsequent tests.
    for (const [iid, identity] of this.identities) {
      if (identity.contactId === id) this.identities.delete(iid);
    }
    for (const [oid, override] of this.overrides) {
      if (override.contactId === id) this.overrides.delete(oid);
    }
    for (const [rk, rec] of this.recommendations) {
      if (rec.contactId === id) this.recommendations.delete(rk);
    }
    for (const [ek, row] of this.dedupExclusions) {
      if (row.pair.contactAId === id || row.pair.contactBId === id) this.dedupExclusions.delete(ek);
    }
  }

  // ---- Grant recommendations (issue #952) — in-memory stubs ----

  private recommendations = new Map<string, GrantRecommendation>();

  async createGrantRecommendation(rec: GrantRecommendation): Promise<boolean> {
    // Mimic Postgres FK constraint: contact must exist
    if (!this.contacts.has(rec.contactId)) {
      throw new Error(`Foreign key violation: contact '${rec.contactId}' does not exist`);
    }
    const key = `${rec.contactId}:${rec.permission}`;
    // Mimic ON CONFLICT DO NOTHING
    for (const r of this.recommendations.values()) {
      if (r.contactId === rec.contactId && r.permission === rec.permission) return false;
    }
    this.recommendations.set(key, rec);
    return true;
  }

  async getGrantRecommendation(id: string): Promise<GrantRecommendation | null> {
    for (const rec of this.recommendations.values()) {
      if (rec.id === id) return rec;
    }
    return null;
  }

  async findGrantRecommendation(contactId: string, permission: string): Promise<GrantRecommendation | null> {
    for (const rec of this.recommendations.values()) {
      if (rec.contactId === contactId && rec.permission === permission) return rec;
    }
    return null;
  }

  async listGrantRecommendations(
    filters?: { status?: GrantRecommendationStatus; limit?: number },
  ): Promise<GrantRecommendation[]> {
    let results = Array.from(this.recommendations.values());
    if (filters?.status) results = results.filter(r => r.status === filters.status);
    results.sort((a, b) => b.suggestedAt.getTime() - a.suggestedAt.getTime());
    if (filters?.limit) results = results.slice(0, filters.limit);
    return results;
  }

  async resolveGrantRecommendation(id: string, status: 'approved' | 'declined', resolvedBy: string, _client?: DbPoolClient): Promise<boolean> {
    for (const [key, rec] of this.recommendations) {
      if (rec.id === id && rec.status === 'pending') {
        this.recommendations.set(key, { ...rec, status, resolvedAt: new Date(), resolvedBy });
        return true;
      }
    }
    return false;
  }

  async withTransaction<T>(fn: (client?: DbPoolClient) => Promise<T>): Promise<T> {
    // JS is single-threaded; no real database transaction is needed. Run the callback
    // directly with no client so in-memory tests exercise the same code paths as
    // Postgres without any pool machinery.
    return fn(undefined);
  }
}
