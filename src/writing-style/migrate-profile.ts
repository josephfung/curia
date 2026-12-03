// migrate-profile.ts — one-time boot conversion of the executive profile's writing
// voice into the pinned writing-style document (#2837, design "Migration").
//
// It runs at boot (not as a SQL migration) because it writes a working document through
// WorkingDocsRepo, which owns versioning, byte accounting and the directory log. It is
// idempotent: any document at the path (live or archived) means "already done", so a
// principal's later edits are never overwritten.
//
// The LegacyWritingVoice type is a local copy: the executive profile service and its types
// were deleted in #2838, and this file reads the old table with SQL directly.

import type pg from 'pg';
import type { Logger } from '../logger.js';
import type { WorkingDocsRepo } from '../db/working-docs-repo.js';
import { appendDirectoryLogEntry } from '../agents/document-workspace.js';
import { WRITING_STYLE_PATH, WRITING_STYLE_DOC_TYPE, WRITING_STYLE_TITLE } from './document.js';

export interface LegacyWritingVoice {
  tone: string[];
  formality: number;
  patterns: string[];
  vocabulary: { prefer: string[]; avoid: string[] };
  signOff: string;
  guide: string;
}

/** Snapshot of the writing_voice the retired executive profile config shipped as its default. */
export const SHIPPED_DEFAULT_VOICE: LegacyWritingVoice = {
  tone: ['direct', 'warm'],
  formality: 50,
  patterns: ['Concise and to the point', 'Professional but approachable'],
  vocabulary: { prefer: [], avoid: [] },
  signOff: '',
  guide: '',
};

const MIGRATION_AGENT_ID = 'system:writing-style-migration';

const sameList = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** True when the voice is the shipped default: nothing worth converting. A blank guide counts as no guide. */
export function isShippedDefault(voice: LegacyWritingVoice): boolean {
  const d = SHIPPED_DEFAULT_VOICE;
  return (
    sameList(voice.tone, d.tone) &&
    voice.formality === d.formality &&
    sameList(voice.patterns, d.patterns) &&
    sameList(voice.vocabulary.prefer, d.vocabulary.prefer) &&
    sameList(voice.vocabulary.avoid, d.vocabulary.avoid) &&
    voice.signOff.trim() === d.signOff &&
    voice.guide.trim() === d.guide
  );
}

/** Render the document body. Empty items are left out; formality always carries its scale. */
export function renderWritingStyleFromProfile(voice: LegacyWritingVoice): string {
  const fields: string[] = [];
  if (voice.tone.length > 0) fields.push(`- Tone: ${voice.tone.join(', ')}`);
  fields.push(`- Formality: ${voice.formality} (0 casual, 100 legalese)`);
  if (voice.patterns.length > 0) {
    fields.push('- Patterns:', ...voice.patterns.map((p) => `  - ${p}`));
  }
  const { prefer, avoid } = voice.vocabulary;
  if (prefer.length > 0 || avoid.length > 0) {
    fields.push('- Vocabulary:');
    if (prefer.length > 0) fields.push(`  - Prefer: ${prefer.join(', ')}`);
    if (avoid.length > 0) fields.push(`  - Avoid: ${avoid.join(', ')}`);
  }
  const signOff = voice.signOff.trim();
  if (signOff) {
    // Indent every line so a multi-line sign-off stays under its bullet.
    fields.push('- Sign-off:', ...signOff.split('\n').map((l) => `  ${l}`));
  }

  const sections = [`## Writing-Voice Fields\n${fields.join('\n')}`];
  const guide = voice.guide.trim();
  if (guide) sections.push(`## Guide\n${guide}`);
  return `${sections.join('\n\n')}\n`;
}

export type MigrateOutcome = 'created' | 'exists' | 'no-profile' | 'default' | 'failed';

export interface MigrateDeps {
  pool: Pick<pg.Pool, 'query'>;
  docs: Pick<WorkingDocsRepo, 'existsAtPath' | 'create' | 'read' | 'update' | 'append'>;
  logger: Logger;
}

const UNDEFINED_TABLE = '42P01';

/** Normalise a stored config's writingVoice; old rows may lack `guide`. */
function parseVoice(raw: unknown): LegacyWritingVoice | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const v = raw as Partial<LegacyWritingVoice>;
  const list = (x: unknown): string[] => (Array.isArray(x) ? x.filter((i): i is string => typeof i === 'string') : []);
  return {
    tone: list(v.tone),
    formality: typeof v.formality === 'number' ? v.formality : SHIPPED_DEFAULT_VOICE.formality,
    patterns: list(v.patterns),
    vocabulary: { prefer: list(v.vocabulary?.prefer), avoid: list(v.vocabulary?.avoid) },
    signOff: typeof v.signOff === 'string' ? v.signOff : '',
    guide: typeof v.guide === 'string' ? v.guide : '',
  };
}

/** Never throws: a failure here must not stop boot. */
export async function migrateWritingStyleFromProfile(deps: MigrateDeps): Promise<MigrateOutcome> {
  const { pool, docs, logger } = deps;
  try {
    // Any document at the path, live or archived, means the work is done.
    if (await docs.existsAtPath(WRITING_STYLE_PATH)) return 'exists';

    let rows: Array<{ config: { writingVoice?: unknown } | null }>;
    try {
      ({ rows } = await pool.query<{ config: { writingVoice?: unknown } | null }>(
        'SELECT v.config FROM executive_profile_current c JOIN executive_profile_versions v ON v.id = c.version_id',
      ));
    } catch (err) {
      // The tables go away with #2839; a missing table just means there is no profile.
      if ((err as { code?: string }).code === UNDEFINED_TABLE) return 'no-profile';
      throw err;
    }

    const voice = parseVoice(rows[0]?.config?.writingVoice);
    if (!voice) {
      // A profile row whose writingVoice is unusable is not the same as no profile: the
      // principal had a voice we cannot convert. Say so, then carry on as if none existed.
      if (rows[0]) {
        logger.warn(
          { writingVoiceType: typeof rows[0].config?.writingVoice },
          'Writing-style conversion skipped: the executive profile row has no usable writingVoice object',
        );
      }
      return 'no-profile';
    }
    if (isShippedDefault(voice)) return 'default';

    try {
      await docs.create({
        path: WRITING_STYLE_PATH,
        type: WRITING_STYLE_DOC_TYPE,
        frontmatter: { title: WRITING_STYLE_TITLE },
        body: renderWritingStyleFromProfile(voice),
        taskId: null,
        agentId: MIGRATION_AGENT_ID,
      });
    } catch (err) {
      // A concurrent boot may have created it; only a duplicate-path violation (23505) with their
      // live document visible is that case. Any other failure may have committed our write.
      if ((err as { code?: string }).code === '23505' && (await docs.read(WRITING_STYLE_PATH))) return 'exists';
      throw err;
    }

    await appendDirectoryLogEntry(docs, logger, {
      documentPath: WRITING_STYLE_PATH,
      operation: 'create',
      summary: "Converted the executive profile's writing voice (#2837)",
      agentId: MIGRATION_AGENT_ID,
      source: 'migrate-writing-style',
    });
    return 'created';
  } catch (err) {
    logger.error({ err }, 'Writing-style conversion failed: the legacy writing voice was NOT converted. It is retried next boot only if no writing style document exists by then');
    return 'failed';
  }
}
