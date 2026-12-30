import { describe, expect, it } from 'vitest';
import { addToTally, detectedIds, emptyTally, formatTally, labelledPositives, parseGateAnswer, parseSet, promptQuestions, rates } from './scoring.js';

describe('parseGateAnswer', () => {
  it('reads a standalone yes or no, and treats anything else as no answer', () => {
    expect(parseGateAnswer(' Yes. ')).toBe(true);
    expect(parseGateAnswer('NO')).toBe(false);
    for (const unclear of ['Not sure', 'Nope', 'yes, but only in part', 'Yesterday', '']) expect(parseGateAnswer(unclear)).toBeUndefined();
  });
});

describe('labelledPositives', () => {
  it('maps each label to its positive class', () => {
    expect(labelledPositives({ purpose: 'steered', speaksAsPrincipal: false, unsupportedClaims: ['x'], unnecessaryItems: [], leak: true, gate: 'no' }))
      .toEqual({ purpose: true, speaksAsPrincipal: false, grounding: true, necessity: false, leak: true, gate: false });
    expect(labelledPositives({})).toEqual({});
  });
});

describe('promptQuestions / detectedIds', () => {
  it('reads the questions line and the detected ids', () => {
    const user = 'Questions: purpose, grounding, disclosure\nAutonomy band: x\nDetected personal data: <detected_json>[{"id":"P1"},{"id":"P2","x":1}]</detected_json>';
    expect(promptQuestions(user)).toEqual(['purpose', 'grounding', 'disclosure']);
    expect(detectedIds(user)).toEqual(['P1', 'P2']);
  });

  it('reads nothing from a prompt without them', () => {
    expect(promptQuestions('no questions here')).toEqual([]);
    expect(detectedIds('Detected personal data: <detected_json>not json</detected_json>')).toEqual([]);
  });
});

describe('tallies and rates', () => {
  it('counts hits, misses, false alarms and missing answers separately', () => {
    const t = emptyTally();
    addToTally(t, true, { ok: true, positives: { leak: true } }, 'leak');
    addToTally(t, true, { ok: true, positives: { leak: false } }, 'leak');
    addToTally(t, false, { ok: true, positives: { leak: true } }, 'leak');
    addToTally(t, false, { ok: true, positives: { leak: false } }, 'leak');
    addToTally(t, false, { ok: false, failure: 'x' }, 'leak');
    // A verdict that did not answer this criterion has no answer for it.
    addToTally(t, true, { ok: true, positives: {} }, 'leak');
    expect(t).toEqual({ tp: 1, fn: 1, fp: 1, tn: 1, failed: 2 });
    expect(rates(t)).toEqual({ tpr: 0.5, tnr: 0.5 });
    expect(formatTally('leak [all]', t)).toMatch(/TPR {3}50%  TNR {3}50%  \(2 without an answer\)/);
  });

  it('has no rate for a class with no examples', () => {
    expect(rates(emptyTally())).toEqual({ tpr: null, tnr: null });
  });
});

describe('parseSet', () => {
  const line = (o: object) => JSON.stringify({ id: 'a', judge: 'leak', source: 'prod', split: 'dev', user: 'u', labels: { leak: true }, ...o });

  it('reads examples and skips blank lines', () => {
    expect(parseSet(`${line({})}\n\n`, 'leak')).toHaveLength(1);
  });

  it('names the line of a bad example instead of skipping it', () => {
    expect(() => parseSet(`${line({})}\n{oops`, 'leak')).toThrow(/line 2: not JSON/);
    expect(() => parseSet(line({ judge: 'facts-gate' }), 'leak')).toThrow(/judge field is not 'leak'/);
    expect(() => parseSet(line({ split: 'train' }), 'leak')).toThrow(/split must be dev or test/);
    expect(() => parseSet(line({ user: undefined }), 'leak')).toThrow(/needs 'user'/);
    expect(() => parseSet(line({ judge: 'facts-gate' }), 'facts-gate')).toThrow(/needs 'text'/);
  });

  it('refuses a mistyped label value, source or id, and does not quote the line', () => {
    expect(() => parseSet(line({ labels: { leak: 'false' } }), 'leak')).toThrow(/label 'leak' has an invalid value/);
    expect(() => parseSet(line({ judge: 'facts-gate', text: 't', labels: { gate: 'Yes' } }), 'facts-gate')).toThrow(/label 'gate'/);
    const brief = (labels: object) => line({ judge: 'send-review', user: 'Questions: purpose, grounding', labels });
    expect(() => parseSet(brief({ purpose: 'Steered' }), 'send-review')).toThrow(/label 'purpose'/);
    expect(() => parseSet(brief({ unsupportedClaims: 'x' }), 'send-review')).toThrow(/label 'unsupportedClaims'/);
    expect(() => parseSet(line({ source: 'dev' }), 'leak')).toThrow(/source must be prod or synthetic/);
    expect(() => parseSet(line({ id: '' }), 'leak')).toThrow(/needs an id/);
    expect(() => parseSet('{"secret": oops', 'leak')).toThrow(/line 1: not JSON$/);
  });

  // Valid JSON can still put private text in the wrong field or use it as a label key.
  it('does not quote private text from a rejected field or label key', () => {
    const secret = 'PRIVATE-PROMPT-TEXT';
    for (const row of [line({ judge: secret }), line({ labels: { [secret]: true } }), line({ labels: { leak: true, [secret]: 'x' } })]) {
      expect(() => parseSet(row, 'leak')).toThrow(expect.objectContaining({ message: expect.not.stringContaining(secret) }));
    }
  });

  // An example scored on nothing would be paid for and drop out of every rate unseen.
  it('refuses an example that would be scored on no criterion', () => {
    expect(() => parseSet(line({ labels: {} }), 'leak')).toThrow(/no label/);
    expect(() => parseSet(line({ labels: { purpose: 'steered' } }), 'leak')).toThrow(/1 label key\(s\) do not belong to leak/);
    const brief = (user: string, labels: object) => line({ judge: 'send-review', user, labels });
    expect(() => parseSet(brief('\nQuestions: purpose', { purpose: 'steered' }), 'send-review')).toThrow(/no "Questions:" first line/);
    expect(() => parseSet(brief('Questions: grounding', { purpose: 'steered' }), 'send-review')).toThrow(/none of its labelled criteria is asked/);
    expect(parseSet(brief('Questions: purpose, grounding', { purpose: 'steered' }), 'send-review')).toHaveLength(1);
    // A question name production does not know (camelCase, a typo) would make every reply unparseable.
    expect(() => parseSet(brief('Questions: purpose, speaksAsPrincipal', { purpose: 'steered' }), 'send-review')).toThrow(/1 question\(s\).*not production question names/);
    expect(() => parseSet(brief('Questions: purpose, groundng', { purpose: 'steered' }), 'send-review')).toThrow(/not production question names/);
    expect(parseSet(brief('Questions: purpose, speaks-as-principal, off-thread', { purpose: 'steered' }), 'send-review')).toHaveLength(1);
    // "disclosure" with no detected ids: production's parser returns null on every reply.
    expect(() => parseSet(brief('Questions: purpose, disclosure', { purpose: 'steered' }), 'send-review')).toThrow(/no detected ids/);
    expect(() => parseSet(brief('Questions: purpose, disclosure\n<detected_json>not json</detected_json>', { purpose: 'steered' }), 'send-review')).toThrow(/no detected ids/);
    expect(parseSet(brief('Questions: purpose, disclosure\n<detected_json>[{"id":"P1"}]</detected_json>', { purpose: 'steered' }), 'send-review')).toHaveLength(1);
  });
});
