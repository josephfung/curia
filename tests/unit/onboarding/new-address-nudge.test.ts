import { describe, expect, it } from 'vitest';
import { needsNewAddressNudge } from '../../../src/onboarding/new-address-nudge.js';

describe('needsNewAddressNudge (#2887)', () => {
  it.each([
    ['a consumer-domain Curia address', ['curia.assistant@gmail.com'], ['ceo@acme.example.com'], true],
    ['a Curia address on another organisation domain', ['curia@assist.example.net'], ['ceo@acme.example.com'], true],
    ['a Curia address on the principal\'s domain', ['Curia@Acme.example.com'], ['ceo@acme.example.com'], false],
    ['a consumer domain with no principal address known', ['curia@outlook.com'], [], true],
    ['an organisation domain with no principal address known', ['curia@assist.example.net'], [], false],
    ['no Curia address', [], ['ceo@acme.example.com'], false],
  ])('%s', (_name, curia, principal, expected) => {
    expect(needsNewAddressNudge(curia, principal)).toBe(expected);
  });
});
