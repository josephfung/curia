// The recorded previews (#2834): one clip per curated voice, and the console plays a clip
// only for a voice that has one. A voice added to CURATED_VOICES without a clip, or a
// console list out of step with the files, fails here rather than as a silent ▶ button.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CURATED_VOICES } from '../../../src/speech/voices.js';

const CONSOLE = path.resolve(import.meta.dirname, '../../../apps/console');
const clips = readdirSync(path.join(CONSOLE, 'public/voice-samples')).sort();

describe('recorded voice samples', () => {
  it('has one clip per curated voice, and no others', () => {
    expect(clips).toEqual(CURATED_VOICES.map((voice) => `${voice.id}.m4a`).sort());
  });

  it("matches the console's list of voices with a clip", () => {
    // The console is a separate package; read its list from the source.
    const source = readFileSync(path.join(CONSOLE, 'src/pages/voice-preview.tsx'), 'utf8');
    const list = /RECORDED_SAMPLES[^=]*= new Set\(\[([^\]]*)\]\)/.exec(source)?.[1];
    expect(list).toBeDefined();
    const ids = [...list!.matchAll(/'([^']+)'/g)].map((m) => `${m[1]}.m4a`).sort();
    expect(ids).toEqual(clips);
  });
});
