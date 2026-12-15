// session-agendas.ts — what a principal call starts with (#2322).
//
// Cull, then lock only when the single pending agenda is due. One that is not
// due, or several pending agendas, stay an index. A store failure yields an
// empty session so the call still starts free-form.
//
// Every call route (Signal bridge, console and PWA via VoiceAdapter) goes
// through prepareCallAgendas / withAgendaMetadata / releaseUnstartedPreload
// (#2359), so the principal gate and the session-row shape stay identical.

import type { VoiceSessionStore } from '../channels/voice/session-store.js';
import type { SystemRole } from '../contacts/types.js';
import type { Logger } from '../logger.js';
import type { AgendaStore } from './agenda-store.js';
import { agendaSnapshot } from './agenda-store.js';
import { isDue } from './agenda-validation.js';
import type { AgendaDoc, SessionAgendaLoad, SessionAgendas } from './types.js';

/**
 * How soon after a principal call ends a new call from the same caller
 * continues it (#2922): the line dropped, or the duration cap hung up.
 */
export const RECONNECT_WINDOW_MS = 5 * 60_000;

export interface PreparedSessionAgendas {
  /** Handed to VoiceRuntime.startSession. */
  agendas: SessionAgendas;
  /** The agenda locked for this session, if any; recorded in the session row. */
  preload: SessionAgendaLoad | null;
  /** Agendas handed over from the call this one continues (#2922); recorded in the session row. */
  carried?: SessionAgendaLoad[];
  /** The ended call this one continues (#2922). Its minutes become this call's. */
  continues?: string;
}

function empty(): PreparedSessionAgendas {
  return { agendas: { loaded: [], index: [] }, preload: null };
}

function indexOf(pending: AgendaDoc[]): SessionAgendas {
  return {
    loaded: [],
    index: pending.map((doc) => ({
      agendaId: doc.agendaId,
      title: doc.title,
      scheduledFor: doc.scheduledFor,
    })),
  };
}

export async function prepareSessionAgendas(
  store: AgendaStore,
  opts: { sessionId: string; now: Date; logger: Logger },
): Promise<PreparedSessionAgendas> {
  try {
    await store.cullExpired(opts.now);
    const pending = await store.listPending(opts.now);
    const only = pending.length === 1 ? pending[0]! : null;
    if (!only || !isDue(only, opts.now)) {
      return { agendas: indexOf(pending), preload: null };
    }
    const target = only;
    const locked = await store.lock(target.agendaId, opts.sessionId, opts.now);
    if (!locked.ok) {
      return { agendas: indexOf(pending), preload: null };
    }
    const snapshot = agendaSnapshot(locked.agenda);
    const preload: SessionAgendaLoad = {
      agendaId: snapshot.agendaId,
      loadedAt: opts.now.toISOString(),
      snapshot,
    };
    return {
      agendas: { loaded: [snapshot], index: [] },
      preload,
    };
  } catch (err) {
    opts.logger.error({ err, sessionId: opts.sessionId }, 'meeting agendas: preparation failed');
    return empty();
  }
}

/**
 * Session-start agenda preparation for a call, whatever route it came in on.
 *
 * Parked agendas are the principal's, so only a principal caller gets them.
 * Anyone else (and a route with no store) gets null and the store is never
 * touched: no cull, no list, no lock. Call this before the session row exists
 * so the lock records the session id; if the row then fails to insert, call
 * releaseUnstartedPreload.
 */
export async function prepareCallAgendas(
  store: AgendaStore | undefined,
  opts: {
    callerSystemRole: SystemRole | null;
    sessionId: string;
    now: Date;
    logger: Logger;
    /** With both, a call within RECONNECT_WINDOW_MS of the caller's last principal call continues it (#2922). */
    callerContactId?: string | null;
    sessions?: Pick<VoiceSessionStore, 'findContinuable'>;
  },
): Promise<PreparedSessionAgendas | null> {
  if (!store || opts.callerSystemRole !== 'principal') return null;
  const continues = await findContinued(opts);
  if (continues) {
    const carried = await carryAgendas(store, continues, opts);
    if (carried.length > 0) {
      return { agendas: { loaded: carried.map((load) => load.snapshot), index: [] }, preload: null, carried, continues };
    }
  }
  const prepared = await prepareSessionAgendas(store, { sessionId: opts.sessionId, now: opts.now, logger: opts.logger });
  return continues ? { ...prepared, continues } : prepared;
}

/** The caller's ended principal call this one continues, or null. A lookup failure starts a fresh call. */
async function findContinued(opts: {
  sessionId: string;
  now: Date;
  logger: Logger;
  callerContactId?: string | null;
  sessions?: Pick<VoiceSessionStore, 'findContinuable'>;
}): Promise<string | null> {
  if (!opts.sessions || !opts.callerContactId) return null;
  try {
    const previous = await opts.sessions.findContinuable(
      opts.callerContactId,
      new Date(opts.now.getTime() - RECONNECT_WINDOW_MS),
    );
    return previous?.id ?? null;
  } catch (err) {
    opts.logger.warn({ err, sessionId: opts.sessionId }, 'meeting agendas: reconnect lookup failed; starting a fresh call');
    return null;
  }
}

/** Move the agendas the continued call still holds to this one, so it starts where that call left off. */
async function carryAgendas(
  store: AgendaStore,
  fromSessionId: string,
  opts: { sessionId: string; now: Date; logger: Logger },
): Promise<SessionAgendaLoad[]> {
  // Declared outside the try: an agenda already moved must stay recorded on this call, or no one settles it.
  const carried: SessionAgendaLoad[] = [];
  try {
    for (const held of await store.listHeldBy(fromSessionId)) {
      const moved = await store.transfer(held.agendaId, fromSessionId, opts.sessionId);
      if (!moved.ok) {
        opts.logger.warn(
          { sessionId: opts.sessionId, fromSessionId, agendaId: held.agendaId, reason: moved.reason },
          'meeting agendas: an agenda did not move across the reconnect; the earlier call settles it',
        );
        continue;
      }
      carried.push({ agendaId: held.agendaId, loadedAt: opts.now.toISOString(), snapshot: agendaSnapshot(moved.agenda) });
    }
  } catch (err) {
    opts.logger.error({ err, sessionId: opts.sessionId, fromSessionId }, 'meeting agendas: carrying agendas across a reconnect failed');
  }
  return carried;
}

/**
 * Session-row metadata with the prepared agenda load recorded under `agendas`,
 * which the minutes pipeline and startup recovery read back. With nothing
 * prepared there is no `agendas` key, so a non-principal row looks exactly as
 * it did before agendas existed.
 *
 * The server owns `agendas`: any value a client sent (the console route passes
 * request-body metadata through) is dropped, prepared or not. The minutes
 * pipeline builds minutes from these snapshots, so the row must only ever name
 * loads this session actually made.
 *
 * `actions` and `principalCall` are the server's too (#2922): the post-call
 * follow-up skips work `actions` says was done, and runs for a call that
 * `principalCall` marks. The voice runtime appends `actions`; the session's
 * creator sets `principalCall` from the resolved caller, after this strip.
 * `continues` links a reconnect to the call it continues (#2922).
 */
const SERVER_OWNED_KEYS = ['agendas', 'actions', 'principalCall', 'continues'] as const;

export function withAgendaMetadata(
  metadata: Record<string, unknown> | undefined,
  prepared: PreparedSessionAgendas | null,
): Record<string, unknown> | undefined {
  let clean = metadata;
  if (metadata && SERVER_OWNED_KEYS.some((key) => key in metadata)) {
    const rest = { ...metadata };
    for (const key of SERVER_OWNED_KEYS) delete rest[key];
    clean = rest;
  }
  if (!prepared) return clean;
  return {
    ...clean,
    agendas: [...(prepared.preload ? [prepared.preload] : []), ...(prepared.carried ?? [])],
    ...(prepared.continues && { continues: prepared.continues }),
  };
}

/**
 * Release a preload that no session-ended event will reliably settle: the
 * session row was never created, or the bus failed while the session was
 * starting (so the ended event the minutes pipeline listens for may never
 * arrive). Without this the agenda sits in_call, hidden from every later call,
 * until the next restart's recovery sweep. Settling an already-released lock
 * returns 'not_held', so racing the pipeline is harmless. A failure here is
 * logged, not thrown, so it never masks the error that stopped the session.
 */
export async function releaseUnstartedPreload(
  store: AgendaStore | undefined,
  prepared: PreparedSessionAgendas | null,
  sessionId: string,
  logger: Logger,
): Promise<void> {
  if (!store || !prepared) return;
  if (prepared.preload) {
    try {
      await store.settle(prepared.preload.agendaId, sessionId, { kind: 'return' });
    } catch (err) {
      logger.error(
        { err, sessionId, agendaId: prepared.preload.agendaId },
        'meeting agenda: failed to release preload after session setup failed',
      );
    }
  }
  // A carried agenda goes back to the call it came from, whose minutes then settle it (#2922).
  for (const load of prepared.carried ?? []) {
    if (!prepared.continues) break;
    try {
      const back = await store.transfer(load.agendaId, sessionId, prepared.continues);
      if (!back.ok) {
        logger.error(
          { sessionId, agendaId: load.agendaId, reason: back.reason },
          'meeting agenda: a carried agenda could not be handed back; the startup sweep releases it',
        );
      }
    } catch (err) {
      logger.error(
        { err, sessionId, agendaId: load.agendaId },
        'meeting agenda: failed to hand a carried agenda back after session setup failed',
      );
    }
  }
}
