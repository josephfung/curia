// minutes-pipeline.ts — transcript, minutes, and agenda settlement when a call ends (#2322).
// A call runs it when it loaded an agenda, the caller asked for notes (#2347), or
// the caller was the principal (#2922).
//
// Each step is idempotent. A second run finds the docs already written. Minutes
// that already exist have unknown coverage, so a not-yet-settled agenda returns
// to pending with every topic not_reached. `run` never rejects.

import { DateTime } from 'luxon';
import type { EventBus } from '../bus/bus.js';
import { createMinutesPipelineFailed, createMinutesReady } from '../bus/events.js';
import type { VoiceSessionRecord, VoiceSessionStore } from '../channels/voice/session-store.js';
import {
  isPrincipalCall,
  sessionAgendaLoads,
  sessionCallActions,
  sessionContinues,
  sessionNotesRequest,
} from '../channels/voice/session-store.js';
import type { ContactService } from '../contacts/contact-service.js';
import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import type { TaskRepo } from '../db/task-repo.js';
import type { Logger } from '../logger.js';
import type { TranscriptSourceRow, WorkingMemory } from '../memory/working-memory.js';
import type { InfraLlm } from '../skills/infra-llm.js';
import type { AgendaStore } from './agenda-store.js';
import { isTerminalMinutesTask, minutesTaskNeedsRepair } from './minutes-task.js';
import { writeMinutes } from './minutes-writer.js';
import { buildTranscriptDoc, callerSpokeAfter, transcriptPath } from './transcript.js';
import type { AgendaCoverage, AgendaSensitivity, AgendaSnapshot, MinutesRecap, SessionAgendaLoad } from './types.js';
import { SENSITIVITY_RANK } from './types.js';

// `continued`: the principal rang back, and the later call's minutes cover this one (#2922).
export type MinutesPipelineOutcome = 'skipped' | 'returned_unused' | 'completed' | 'failed' | 'continued';

type FailureStage = 'transcript' | 'minutes' | 'settle' | 'structuring';

export interface MinutesPipelineDeps {
  sessionStore: VoiceSessionStore;
  workingMemory: WorkingMemory;
  repo: WorkingDocsRepo;
  agendaStore: AgendaStore;
  llm: InfraLlm;
  taskRepo: TaskRepo;
  contactService: ContactService;
  bus: EventBus;
  timezone: () => string;
  /** Pending or running wake for a task. A running wake with no deferred time still counts. */
  hasActiveWake: (taskId: string) => Promise<boolean>;
  /** Scrubs tracked sign-in codes from text before it reaches a derived document (spec 15, ADR-050). */
  scrub: (text: string) => string;
  logger: Logger;
}

export function minutesPath(sessionId: string, startedAt: Date, tz: string): string {
  const date = DateTime.fromJSDate(startedAt).setZone(tz).toISODate()
    ?? DateTime.fromJSDate(startedAt).toUTC().toISODate()
    ?? 'unknown-date';
  return `/meetings/minutes/${date}-${sessionId}.md`;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

function strictest(agendas: AgendaSnapshot[]): AgendaSensitivity {
  let best: AgendaSensitivity = 'shareable';
  for (const agenda of agendas) {
    if (SENSITIVITY_RANK[agenda.sensitivity] > SENSITIVITY_RANK[best]) best = agenda.sensitivity;
  }
  return agendas.length === 0 ? 'internal' : best;
}

function uniqueSources(agendas: AgendaSnapshot[]): AgendaSnapshot['source'][] {
  const seen = new Set<AgendaSnapshot['source']>();
  const sources: AgendaSnapshot['source'][] = [];
  for (const agenda of agendas) {
    if (seen.has(agenda.source)) continue;
    seen.add(agenda.source);
    sources.push(agenda.source);
  }
  return sources;
}

function everyTopicCovered(coverage: AgendaCoverage | undefined): boolean {
  return !!coverage && coverage.topics.length > 0 && coverage.topics.every((topic) => topic.coverage === 'covered');
}

/**
 * A call earns a recap when the caller asked for one or the agenda was used
 * (#2347). Length is not the test: a long working call can need nothing beyond
 * the work it started, and a short one that directs a change gets a
 * confirmation from the follow-up task, not a recap. A notes-only mark (no
 * recap asked for) gets minutes and falls through to coverage like any call.
 */
export function recapDecision(input: {
  recapRequested: boolean;
  coverage: AgendaCoverage[] | null;
}): MinutesRecap {
  if (input.recapRequested) return 'requested';
  if (input.coverage === null) return 'unknown';
  const used = input.coverage.some((agenda) => agenda.topics.some((topic) => topic.coverage !== 'not_reached'));
  return used ? 'topic_covered' : 'not_earned';
}

/** Most calls one set of minutes covers: a guard, since each link is a reconnect. */
const MAX_CHAIN = 6;

export class MinutesPipeline {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: MinutesPipelineDeps) {}

  async run(sessionId: string): Promise<MinutesPipelineOutcome> {
    if (this.inFlight.has(sessionId)) return 'skipped';
    this.inFlight.add(sessionId);
    try {
      return await this.execute(sessionId);
    } catch (err) {
      this.deps.logger.error({ err, sessionId }, 'meeting pipeline: run failed');
      await this.publishFailed(sessionId, 'transcript', err instanceof Error ? err.message : String(err));
      return 'failed';
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  private async execute(sessionId: string): Promise<MinutesPipelineOutcome> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) return 'skipped';
    // A call the principal rang back to continue is written up with the later call (#2922).
    if (await this.deps.sessionStore.findContinuation(session.id)) return 'continued';
    const chain = await this.chainOf(session);
    const loads = chain.flatMap((part) => sessionAgendaLoads(part));
    // A caller who asked for notes gets minutes with or without an agenda (#2347).
    // Asked on any call of the chain; a recap asked for on any of them is kept, as within one call.
    const requests = chain.map((part) => sessionNotesRequest(part)).filter((request) => request !== null);
    const firstRequest = requests[0];
    const notes = firstRequest ? { requestedAt: firstRequest.requestedAt, recap: requests.some((request) => request.recap) } : null;
    // So does every principal call (#2922): its follow-up carries out what the
    // principal asked for "after the call", which the call itself rarely hands off.
    const principalCall = isPrincipalCall(session);
    if (loads.length === 0 && !notes && !principalCall) return 'skipped';

    // Every principal call now writes a transcript and minutes, so a code the principal
    // read aloud must not reach either document (spec 15 scrubs derived artifacts).
    const rows: TranscriptSourceRow[] = [];
    for (const part of chain) {
      const partRows = await this.deps.workingMemory.getTranscriptRows(part.conversationId, 'coordinator');
      rows.push(...partRows.map((row) => ({ ...row, content: this.deps.scrub(row.content) })));
    }
    // Every opened agenda belongs in the minutes once the caller said anything,
    // including one opened on the last utterance (#2347). Spoken instructions
    // before that load still need the follow-up task, which only minutes start.
    // A call where the caller never spoke returns its agendas unused.
    const callerSpoke = callerSpokeAfter(rows, new Date(0));
    const counted = notes || callerSpoke ? loads : [];
    if (counted.length === 0 && !notes && !(principalCall && callerSpoke)) {
      for (const part of chain) {
        for (const load of sessionAgendaLoads(part)) {
          await this.deps.agendaStore.settle(load.agendaId, part.id, { kind: 'return' });
        }
      }
      return 'returned_unused';
    }

    let stage: FailureStage = 'transcript';
    try {
      const callerName = await this.callerName(session);
      const built = buildTranscriptDoc({ session, loads, rows, callerName });
      const tPath = transcriptPath(session.id);
      await this.writeIfAbsent(tPath, 'meeting-transcript', built.frontmatter, built.body);

      stage = 'minutes';
      const mPath = minutesPath(session.id, session.startedAt, this.deps.timezone());
      // An agenda carried across a reconnect is loaded by both calls: list it once, as last loaded.
      const snapshots = [...new Map(counted.map((load) => [load.agendaId, load.snapshot])).values()];
      const minutesAlreadyWritten = await this.deps.repo.existsAtPath(mPath);
      let coverage: AgendaCoverage[] | null = null;
      if (!minutesAlreadyWritten) {
        const input = { agendas: snapshots, transcriptBody: built.body, principalCall };
        let written = await writeMinutes(this.deps.llm, input);
        // One retry: a principal call's after-call promises have no other carrier than
        // the follow-up these minutes start (#2922), and a failure otherwise waits for
        // the next restart's recovery sweep.
        if (!written.ok) {
          this.deps.logger.warn({ sessionId, error: written.error }, 'meeting pipeline: minutes writer failed; retrying once');
          written = await writeMinutes(this.deps.llm, input);
        }
        if (!written.ok) {
          this.deps.logger.error({ sessionId, error: written.error }, 'meeting pipeline: minutes writer failed');
          await this.publishFailed(sessionId, 'minutes', written.error);
          return 'failed';
        }
        coverage = written.coverage;
        if (coverage === null) {
          this.deps.logger.warn(
            { sessionId },
            'meeting pipeline: minutes had no parseable coverage; returning every agenda to pending',
          );
        }
        await this.writeIfAbsent(mPath, 'meeting-minutes', {
          session_id: session.id,
          agenda_ids: snapshots.map((agenda) => agenda.agendaId),
          sources: uniqueSources(snapshots),
          sensitivity: strictest(snapshots),
          transcript_ref: tPath,
          started_at: session.startedAt.toISOString(),
        }, written.markdown);
      }

      stage = 'settle';
      // Each call settles the loads it made, under its own id; a carried agenda is held by one.
      for (const part of chain) {
        await this.settleLoads(part, sessionAgendaLoads(part), counted, coverage);
      }

      stage = 'structuring';
      const tag = `meeting-minutes:${session.id}`;
      const existing = await this.deps.taskRepo.listTasks({ tag });
      let publishReady = existing.length === 0;
      if (!publishReady) {
        for (const task of existing) {
          if (isTerminalMinutesTask(task.status)) continue;
          const active = await this.deps.hasActiveWake(task.id);
          if (minutesTaskNeedsRepair(task, active)) {
            publishReady = true;
            break;
          }
        }
      }
      if (publishReady) {
        await this.deps.bus.publish('system', createMinutesReady({
          minutesRef: mPath,
          sessionId: session.id,
          conversationId: session.conversationId,
          sources: uniqueSources(snapshots),
          sensitivity: strictest(snapshots),
          recap: recapDecision({ recapRequested: notes?.recap ?? false, coverage }),
          callActions: chain.flatMap((part) => sessionCallActions(part)),
          principalCall,
        }));
      }
      return 'completed';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.logger.error({ err, sessionId, stage }, 'meeting pipeline: stage failed');
      await this.publishFailed(sessionId, stage, message);
      return 'failed';
    }
  }

  /**
   * This call and the calls it continues, oldest first (#2922). A reconnect
   * links to the call before it, so a call dropped twice is three sessions.
   */
  private async chainOf(session: VoiceSessionRecord): Promise<VoiceSessionRecord[]> {
    const chain = [session];
    let previousId = sessionContinues(session);
    while (previousId && chain.length < MAX_CHAIN) {
      if (chain.some((part) => part.id === previousId)) break;
      const previous = await this.deps.sessionStore.get(previousId);
      // A link must stay within one verified principal's own calls.
      if (!previous || previous.callerContactId !== session.callerContactId || !isPrincipalCall(previous)) break;
      // Its own minutes ran first (it was mid-run when the ring-back linked): its follow-up
      // exists, so covering it again would carry out its requests twice.
      if ((await this.deps.taskRepo.listTasks({ tag: `meeting-minutes:${previous.id}` })).length > 0) break;
      chain.unshift(previous);
      previousId = sessionContinues(previous);
    }
    return chain;
  }

  private async settleLoads(
    session: VoiceSessionRecord,
    loads: SessionAgendaLoad[],
    counted: SessionAgendaLoad[],
    coverage: AgendaCoverage[] | null,
  ): Promise<void> {
    const countedIds = new Set(counted.map((load) => load.agendaId));
    const byAgenda = new Map((coverage ?? []).map((entry) => [entry.agendaId, entry]));
    for (const load of loads) {
      if (!countedIds.has(load.agendaId)) {
        await this.deps.agendaStore.settle(load.agendaId, session.id, { kind: 'return' });
        continue;
      }
      const entry = coverage === null ? undefined : byAgenda.get(load.agendaId);
      if (everyTopicCovered(entry)) {
        await this.deps.agendaStore.settle(load.agendaId, session.id, { kind: 'done' });
        continue;
      }
      const topics = load.snapshot.topics.map((topic) => ({
        topic,
        coverage: entry?.topics.find((row) => row.topic === topic)?.coverage ?? 'not_reached',
      }));
      await this.deps.agendaStore.settle(load.agendaId, session.id, {
        kind: 'return',
        history: {
          sessionId: session.id,
          date: session.startedAt.toISOString(),
          topics,
        },
      });
    }
  }

  private async callerName(session: VoiceSessionRecord): Promise<string> {
    if (!session.callerContactId) return 'Caller';
    try {
      const contact = await this.deps.contactService.getContact(session.callerContactId);
      if (contact?.displayName) return contact.displayName;
    } catch (err) {
      this.deps.logger.warn({ err, sessionId: session.id }, 'meeting transcript: caller name lookup failed');
    }
    return 'Caller';
  }

  private async writeIfAbsent(
    path: string,
    type: string,
    frontmatter: Record<string, unknown>,
    body: string,
  ): Promise<void> {
    if (await this.deps.repo.existsAtPath(path)) return;
    try {
      await this.deps.repo.create({ path, type, frontmatter, body, taskId: null });
    } catch (err) {
      if (isUniqueViolation(err)) return;
      throw err;
    }
  }

  private async publishFailed(sessionId: string, stage: FailureStage, error: string): Promise<void> {
    try {
      await this.deps.bus.publish('system', createMinutesPipelineFailed({ sessionId, stage, error }));
    } catch (err) {
      this.deps.logger.error({ err, sessionId, stage }, 'meeting pipeline: failed to publish minutes.pipeline_failed');
    }
  }
}
