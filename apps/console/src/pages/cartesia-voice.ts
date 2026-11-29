// A Cartesia voice id is a UUID. Pocket names such as alba are not.
// Same shape as src/util/uuid.ts. The console does not import the server module.

const CARTESIA_VOICE_ID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const CARTESIA_VOICE_HINT =
  'A Cartesia voice ID is 8-4-4-4-12 hexadecimal. A name such as alba is not one.';

export function isCartesiaVoiceId(value: string): boolean {
  return CARTESIA_VOICE_ID.test(value.trim());
}
