import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import {
  SHIPPED_DEFAULT_VOICE,
  isShippedDefault,
  renderWritingStyleFromProfile,
  migrateWritingStyleFromProfile,
  type LegacyWritingVoice,
} from '../../../src/writing-style/migrate-profile.js';
import { WRITING_STYLE_PATH } from '../../../src/writing-style/document.js';

const voice = (o: Partial<LegacyWritingVoice> = {}): LegacyWritingVoice => ({
  ...SHIPPED_DEFAULT_VOICE,
  ...o,
});

describe('renderWritingStyleFromProfile', () => {
  it('renders fields with the formality scale', () => {
    const out = renderWritingStyleFromProfile(
      voice({
        tone: ['direct', 'warm'],
        formality: 30,
        patterns: ['Concise and to the point'],
        vocabulary: { prefer: ['a', 'b'], avoid: ['c'] },
      }),
    );
    expect(out).toContain('## Writing-Voice Fields');
    expect(out).toContain('- Tone: direct, warm');
    expect(out).toContain('- Formality: 30 (0 casual, 100 legalese)');
    expect(out).toContain('- Patterns:\n  - Concise and to the point');
    expect(out).toContain('- Vocabulary:\n  - Prefer: a, b\n  - Avoid: c');
  });

  it('renders a multi-line sign-off indented under its bullet', () => {
    const lines = renderWritingStyleFromProfile(voice({ signOff: 'Cheers,\nJoseph' })).split('\n');
    const i = lines.indexOf('- Sign-off:');
    expect(i).toBeGreaterThan(-1);
    expect(lines[i + 1]).toBe('  Cheers,');
    expect(lines[i + 2]).toBe('  Joseph');
  });

  it('omits empty vocabulary, patterns and sign-off', () => {
    const out = renderWritingStyleFromProfile(voice({ patterns: [], signOff: '' }));
    expect(out).not.toContain('Vocabulary');
    expect(out).not.toContain('Patterns');
    expect(out).not.toContain('Sign-off');
  });

  it('keeps the guide verbatim under ## Guide', () => {
    const guide = 'Line one.\n\n- keep *this* as-is';
    const out = renderWritingStyleFromProfile(voice({ guide: `  ${guide}\n` }));
    expect(out).toContain(`## Guide\n${guide}`);
  });

  it('omits ## Guide when the guide is blank', () => {
    expect(renderWritingStyleFromProfile(voice({ guide: '  \n' }))).not.toContain('## Guide');
  });
});

describe('isShippedDefault', () => {
  it('is true for the shipped default', () => {
    expect(isShippedDefault(voice())).toBe(true);
  });
  it('treats a whitespace-only guide as default', () => {
    expect(isShippedDefault(voice({ guide: '  \n ' }))).toBe(true);
  });
  it('migrates a voice whose only change is the guide', () => {
    expect(isShippedDefault(voice({ guide: 'Write short.' }))).toBe(false);
  });
});

describe('migrateWritingStyleFromProfile', () => {
  const logger = pino({ level: 'silent' });
  const config = (w: unknown) => ({ rows: [{ config: { writingVoice: w } }] });

  function make(opts: {
    query?: ReturnType<typeof vi.fn>;
    exists?: boolean;
    read?: unknown;
    createImpl?: () => Promise<unknown>;
  } = {}) {
    const docs = {
      existsAtPath: vi.fn().mockResolvedValue(opts.exists ?? false),
      read: vi.fn().mockResolvedValue(opts.read ?? null),
      create: vi.fn<(p: Record<string, unknown>) => Promise<unknown>>(opts.createImpl ?? (async () => ({ version: 1 }))),
      update: vi.fn(),
      append: vi.fn(),
    };
    const pool = { query: opts.query ?? vi.fn().mockResolvedValue(config(voice({ formality: 30 }))) };
    return { docs, pool };
  }
  const run = (m: ReturnType<typeof make>, log = logger) =>
    migrateWritingStyleFromProfile({
      pool: m.pool as never,
      docs: m.docs as never,
      logger: log,
    });

  it('skips when a document is at the path', async () => {
    const m = make({ exists: true, read: { version: 1 } });
    expect(await run(m)).toBe('exists');
    expect(m.docs.create).not.toHaveBeenCalled();
  });

  it('skips when an archived document is at the path', async () => {
    const m = make({ exists: true, read: null });
    expect(await run(m)).toBe('exists');
    expect(m.docs.create).not.toHaveBeenCalled();
  });

  it('no row → no-profile, with no warning', async () => {
    const warn = vi.fn();
    const log = { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() } as never;
    const m = make({ query: vi.fn().mockResolvedValue({ rows: [] }) });
    expect(await run(m, log)).toBe('no-profile');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a row whose writingVoice is not an object → no-profile, logged at warn', async () => {
    const warn = vi.fn();
    const log = { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() } as never;
    const m = make({ query: vi.fn().mockResolvedValue(config('direct and warm')) });
    expect(await run(m, log)).toBe('no-profile');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(m.docs.create).not.toHaveBeenCalled();
  });

  it('missing table (42P01) → no-profile', async () => {
    const m = make({ query: vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code: '42P01' })) });
    expect(await run(m)).toBe('no-profile');
  });

  it('default → default, nothing created', async () => {
    const m = make({ query: vi.fn().mockResolvedValue(config(SHIPPED_DEFAULT_VOICE)) });
    expect(await run(m)).toBe('default');
    expect(m.docs.create).not.toHaveBeenCalled();
  });

  it('creates once and logs a directory entry', async () => {
    const m = make();
    // appendDirectoryLogEntry reads the log doc then creates it.
    expect(await run(m)).toBe('created');
    const first = m.docs.create.mock.calls[0]![0];
    expect(first).toMatchObject({
      path: WRITING_STYLE_PATH,
      type: 'agent-settings',
      frontmatter: { title: 'Writing style' },
      taskId: null,
      agentId: 'system:writing-style-migration',
    });
    expect(first.body).toContain('Formality: 30 (0 casual, 100 legalese)');
    const logCreate = m.docs.create.mock.calls.find(
      (c) => c[0].type === 'log',
    );
    expect(logCreate).toBeDefined();
    expect((logCreate![0].body as string)).toContain('Converted the executive profile');
  });

  it('a lost create race re-reads and returns exists', async () => {
    // Nothing at the path at the check, then the other writer's live doc after the failed create.
    const m = make({
      read: { version: 1 },
      createImpl: async () => { throw Object.assign(new Error('unique violation'), { code: '23505' }); },
    });
    expect(await run(m)).toBe('exists');
  });

  it('any other create error is a failure even when a live document is visible afterwards', async () => {
    const m = make({ read: { version: 1 }, createImpl: async () => { throw new Error('connection dropped'); } });
    expect(await run(m)).toBe('failed');
  });

  it('a query error returns failed and logs at error level', async () => {
    const error = vi.fn();
    const log = { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never;
    const m = make({ query: vi.fn().mockRejectedValue(new Error('connection lost')) });
    expect(await run(m, log)).toBe('failed');
    expect(error).toHaveBeenCalled();
  });
});
