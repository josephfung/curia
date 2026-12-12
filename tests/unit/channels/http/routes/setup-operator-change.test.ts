// What a Setup save tells the operator cache (final review M2/SF4): nothing when the save did not
// touch the operator, the legacy pair when the boot link has not linked it yet, and the contact
// reference once it has. Telling it "none" for a legacy operator would blank the address the
// database_unavailable notice relies on.
import { describe, it, expect } from 'vitest';
import { operatorChangeAfterSave } from '../../../../../src/channels/http/routes/setup.js';
import { EMPTY_SETUP_STATE } from '../../../../../src/setup/setup-settings.js';

const ID = '7b1f6c2e-3d4a-4e5b-8c6d-9e0f1a2b3c4d';

describe('operatorChangeAfterSave', () => {
  it('says nothing when the save did not touch the operator', () => {
    expect(operatorChangeAfterSave({ messagingRoute: 'signal' }, { ...EMPTY_SETUP_STATE, setupFor: 'other', operatorName: 'Sam', operatorEmail: 'sam@example.com' })).toBeUndefined();
  });

  it('passes the contact reference and address for a linked operator', () => {
    expect(operatorChangeAfterSave(
      { setupFor: 'other', operatorName: 'Sam', operatorEmail: 'sam@example.com' },
      { ...EMPTY_SETUP_STATE, setupFor: 'other', operatorName: 'Sam', operatorEmail: 'sam@example.com', operatorContactId: ID },
    )).toEqual({ setting: { contactId: ID }, email: 'sam@example.com' });
  });

  it('passes the legacy pair, not "none", for an operator not yet linked', () => {
    expect(operatorChangeAfterSave(
      { setupFor: 'other' },
      { ...EMPTY_SETUP_STATE, setupFor: 'other', operatorName: 'Sam', operatorEmail: 'sam@example.com', operatorContactId: null },
    )).toEqual({ setting: { name: 'Sam', email: 'sam@example.com' }, email: 'sam@example.com' });
  });

  it('passes none when Setup was switched to Myself', () => {
    expect(operatorChangeAfterSave({ setupFor: 'self' }, EMPTY_SETUP_STATE)).toEqual({ setting: null });
  });
});
