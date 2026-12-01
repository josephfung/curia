import { describe, it, expect } from 'vitest';
import { normalizeTimestamp, describeTimestampInput } from '../../../src/time/timestamp.js';

describe('normalizeTimestamp', () => {
  const tz = 'America/Toronto';

  it('passes through a Z-suffix string (already UTC)', () => {
    const result = normalizeTimestamp('2026-04-06T12:00:00Z', tz);
    expect(result).toBe('2026-04-06T12:00:00.000Z');
  });

  it('converts an offset-aware string to UTC', () => {
    // 2026-04-06T08:00:00-04:00 = 12:00 UTC
    const result = normalizeTimestamp('2026-04-06T08:00:00-04:00', tz);
    expect(result).toBe('2026-04-06T12:00:00.000Z');
  });

  it('treats offset-less ISO as Toronto local (EDT = UTC-4 in April)', () => {
    // 2026-04-06T08:00:00 with no offset → Toronto EDT → UTC+4h = 12:00 UTC
    const result = normalizeTimestamp('2026-04-06T08:00:00', tz);
    expect(result).toBe('2026-04-06T12:00:00.000Z');
  });

  it('handles winter correctly (EST = UTC-5)', () => {
    // 2026-01-06T08:00:00 Toronto EST → UTC+5h = 13:00 UTC
    const result = normalizeTimestamp('2026-01-06T08:00:00', tz);
    expect(result).toBe('2026-01-06T13:00:00.000Z');
  });

  it('handles date-only ISO string as local midnight', () => {
    // "2026-04-06" → Toronto EDT midnight → 04:00 UTC
    const result = normalizeTimestamp('2026-04-06', tz);
    expect(result).toBe('2026-04-06T04:00:00.000Z');
  });

  it('handles leading/trailing whitespace', () => {
    const result = normalizeTimestamp('  2026-04-06T08:00:00  ', tz);
    expect(result).toBe('2026-04-06T12:00:00.000Z');
  });

  it('handles offset without colon (e.g. -0400)', () => {
    const result = normalizeTimestamp('2026-04-06T08:00:00-0400', tz);
    expect(result).toBe('2026-04-06T12:00:00.000Z');
  });

  it('throws on invalid input', () => {
    expect(() => normalizeTimestamp('not-a-date', tz)).toThrow('Invalid timestamp');
  });

  it('rejects an impossible day on an offset-aware string instead of rolling it over', () => {
    expect(() => normalizeTimestamp('2027-02-30T14:00:00Z', 'America/Toronto')).toThrow(/Invalid timestamp/);
    expect(() => normalizeTimestamp('2027-04-31T14:00:00-04:00', 'America/Toronto')).toThrow(/Invalid timestamp/);
    expect(() => normalizeTimestamp('2027-02-29T14:00:00+0100', 'America/Toronto')).toThrow(/Invalid timestamp/);
  });

  it('accepts a real leap day on an offset-aware string', () => {
    expect(normalizeTimestamp('2028-02-29T14:00:00Z', 'America/Toronto')).toBe('2028-02-29T14:00:00.000Z');
  });

  it('checks the calendar date on an expanded-year string', () => {
    expect(() => normalizeTimestamp('+002027-02-30T14:00:00Z', tz)).toThrow(/Invalid timestamp/);
    expect(normalizeTimestamp('+002027-03-02T14:00:00Z', tz)).toBe('2027-03-02T14:00:00.000Z');
  });

  it('rejects an offset-aware string that is not an ISO 8601 date', () => {
    expect(() => normalizeTimestamp('Feb 30 2027 14:00 GMT+0000', tz)).toThrow(/Invalid timestamp/);
    expect(() => normalizeTimestamp('Tue, 02 Mar 2027 14:00:00 GMT', tz)).toThrow(/Invalid timestamp/);
  });

  it('throws on empty string after trim', () => {
    expect(() => normalizeTimestamp('   ', tz)).toThrow('Invalid timestamp');
  });
});

describe('describeTimestampInput', () => {
  it('includes the default timezone name', () => {
    const desc = describeTimestampInput('America/Toronto');
    expect(desc).toContain('America/Toronto');
  });

  it('says "Curia\'s timezone" not "Nathan\'s timezone"', () => {
    const desc = describeTimestampInput('America/Toronto');
    expect(desc).toContain("Curia's timezone");
    expect(desc).not.toContain("Nathan");
  });

  it('mentions ISO 8601', () => {
    const desc = describeTimestampInput('America/Toronto');
    expect(desc).toContain('ISO 8601');
  });
});
