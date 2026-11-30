import { describe, expect, it } from 'vitest';
import { parseArgs } from './voice-calibration-trial.js';

describe('voice-calibration-trial parseArgs', () => {
  it('reads the models, efforts, output and draft', () => {
    expect(parseArgs(['--standard', 's', '--powerful', 'p', '--out', 'o', '--powerful-effort', 'low', '--draft', 'd.md'])).toEqual({
      standard: 's', powerful: 'p', out: 'o', powerfulEffort: 'low', draft: 'd.md',
    });
  });

  it.each([
    [['--standard', 's', '--out', 'o'], '--powerful is required'],
    [['--standard', 's', '--powerful', 'p', '--out', 'o', '--standard-effort', 'huge'], 'must be one of'],
    [['--standard', 's', '--powerful', 'p', '--out', 'o', '--runs', '2'], 'unknown argument'],
    [['--standard', '--powerful', 'p'], 'needs a value'],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});
