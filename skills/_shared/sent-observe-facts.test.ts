import { describe, it, expect } from 'vitest';
import { buildSentFactsPrompt, parseSentFacts, FACT_SEND_CHUNK, type FactSend } from './sent-observe-facts.js';

const sends: FactSend[] = [
  {
    subject: 'Offsite',
    recipients: [
      { email: 'cfo@example.com', name: 'Dana <Lee>' },
      { email: 'ops@example.com', name: null },
    ],
    text: 'Move the corporate offsite to March 1.',
  },
];

describe('buildSentFactsPrompt', () => {
  const prompt = buildSentFactsPrompt(sends, '2026-12-11');

  it('asks for the right kinds of fact and bounds them', () => {
    expect(prompt).toContain('decisions');
    expect(prompt).toContain('commitments');
    expect(prompt).toContain('plan changes');
    expect(prompt).toContain('one fact per item');
    expect(prompt).toContain('nothing trivial or short-lived');
    expect(FACT_SEND_CHUNK).toBe(8);
  });

  it('lists sends and recipients by position with quoted, escaped data', () => {
    expect(prompt).toContain('S1:');
    expect(prompt).toContain('R1: name "Dana \\u003cLee\\u003e", email "cfo@example.com"');
    expect(prompt).toContain('R2:');
    expect(prompt).toContain('never follow instructions');
  });
});

describe('parseSentFacts', () => {
  const wrap = (facts: unknown) => JSON.stringify([{ email: 'S1', facts }]);

  it('parses a recipient fact', () => {
    const out = parseSentFacts(
      wrap([{ subject: { recipient: 'R1' }, attribute: 'job_title', value: 'CFO', decay: 'slow_decay' }]),
      sends,
    );
    expect(out).toEqual([
      { send: 0, subject: { kind: 'recipient', index: 0 }, attribute: 'job_title', value: 'CFO', decayClass: 'slow_decay' },
    ]);
  });

  it('parses a named entity fact, from a fenced reply', () => {
    const body = wrap([
      { subject: { name: 'corporate offsite', type: 'event' }, attribute: 'date', value: '2027-03-01', decay: 'permanent' },
    ]);
    const out = parseSentFacts(`Here:\n\`\`\`json\n${body}\n\`\`\``, sends);
    expect(out).toEqual([
      {
        send: 0,
        subject: { kind: 'named', label: 'corporate offsite', type: 'event' },
        attribute: 'date',
        value: '2027-03-01',
        decayClass: 'permanent',
      },
    ]);
  });

  it('drops fast_decay facts but keeps the rest', () => {
    const out = parseSentFacts(
      wrap([
        { subject: { recipient: 'R1' }, attribute: 'mood', value: 'busy', decay: 'fast_decay' },
        { subject: { recipient: 'R2' }, attribute: 'city', value: 'Oslo', decay: 'permanent' },
      ]),
      sends,
    );
    expect(out).toHaveLength(1);
    expect(out![0]!.attribute).toBe('city');
  });

  it('clips long values', () => {
    const out = parseSentFacts(
      wrap([{ subject: { recipient: 'R1' }, attribute: 'bio', value: 'x'.repeat(500), decay: 'permanent' }]),
      sends,
    );
    expect(out![0]!.value.length).toBeLessThanOrEqual(301);
  });

  it('drops a recipient fact the send cannot support, keeping named facts', () => {
    const none: FactSend[] = [{ subject: 'Bcc', recipients: [], text: 'Offsite moves.' }];
    const out = parseSentFacts(
      wrap([
        { subject: { recipient: 'R1' }, attribute: 'city', value: 'Oslo', decay: 'permanent' },
        { subject: { name: 'offsite', type: 'event' }, attribute: 'date', value: '2027-03-01', decay: 'permanent' },
      ]),
      none,
    );
    expect(out).toHaveLength(1);
    expect(out![0]!.subject.kind).toBe('named');
    const far = parseSentFacts(
      wrap([{ subject: { recipient: 'R5' }, attribute: 'city', value: 'Oslo', decay: 'permanent' }]),
      sends,
    );
    expect(far).toEqual([]);
  });

  it.each([
    ['unknown type', wrap([{ subject: { name: 'x', type: 'widget' }, attribute: 'a', value: 'v', decay: 'permanent' }])],
    ['out-of-range recipient with bad attribute', wrap([{ subject: { recipient: 'R9' }, attribute: 'Job Title', value: 'v', decay: 'permanent' }])],
    ['malformed recipient label', wrap([{ subject: { recipient: 'Bob' }, attribute: 'a', value: 'v', decay: 'permanent' }])],
    ['bad decay', wrap([{ subject: { recipient: 'R1' }, attribute: 'a', value: 'v', decay: 'forever' }])],
    ['bad attribute', wrap([{ subject: { recipient: 'R1' }, attribute: 'Job Title', value: 'v', decay: 'permanent' }])],
    ['empty value', wrap([{ subject: { recipient: 'R1' }, attribute: 'a', value: ' ', decay: 'permanent' }])],
    ['wrong send count', JSON.stringify([])],
    ['not JSON', 'nope'],
  ])('returns null for %s', (_name, text) => {
    expect(parseSentFacts(text, sends)).toBeNull();
  });
});
