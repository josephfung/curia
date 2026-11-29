// speech-preview.ts — hear the spoken voice (#2470).
//
// The body is a voice name. The words are a fixed sentence filled with the
// assistant's saved name. A `text` field is rejected. Rate-limited so this is
// not an open text-to-speech endpoint.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionStore } from '../session-auth.js';
import { assertSecret } from '../session-auth.js';
import { previewSentence, previewVoice } from '../../../speech/preview.js';
import { CURATED_VOICES, DEFAULT_TTS_VOICE } from '../../../speech/voices.js';
import { TtsHttpError, type BatchTextToSpeechProvider } from '../../../speech/types.js';

export interface SpeechPreviewOptions {
  webAppBootstrapSecret: string | undefined;
  sessions: SessionStore;
  /** Local shows the six curated voices. Cartesia shows the saved voice. */
  provider: 'local' | 'cartesia';
  selectedVoice: () => Promise<string | undefined>;
  speak: BatchTextToSpeechProvider['synthesizeToFile'];
  assistantName: () => string;
}

const PREVIEW_RATE = { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } };
// Listing voices does not synthesize. It must not share the preview's tight limit.
const VOICES_RATE = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

export interface SpeechSelectionOptions {
  webAppBootstrapSecret: string | undefined;
  sessions: SessionStore;
  selection: () => Promise<{ stt: string | null; tts: string | null }>;
}

/** The providers saved in the vault, not the ones this process booted with. */
export async function speechSelectionRoutes(app: FastifyInstance, options: SpeechSelectionOptions): Promise<void> {
  app.get('/api/speech/selection', async (request, reply) => {
    if (!assertSecret(request, reply, options.webAppBootstrapSecret, options.sessions)) return;
    return options.selection();
  });
}

export async function speechPreviewRoutes(app: FastifyInstance, options: SpeechPreviewOptions): Promise<void> {
  function requireAuth(request: FastifyRequest, reply: FastifyReply): boolean {
    return assertSecret(request, reply, options.webAppBootstrapSecret, options.sessions);
  }

  app.get('/api/speech/voices', VOICES_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const selected = await options.selectedVoice();
    const chosen = selected ?? (options.provider === 'local' ? DEFAULT_TTS_VOICE : '');
    const voices = options.provider === 'local'
      ? CURATED_VOICES
      : (chosen ? [{ id: chosen, name: chosen, credit: 'Cartesia' }] : []);
    return { provider: options.provider, selected: chosen, voices };
  });

  app.post('/api/speech/preview', PREVIEW_RATE, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const voice = previewVoice(request.body);
    if (!voice) {
      return reply.status(400).send({ error: 'Send a voice name. The preview speaks a fixed sentence.' });
    }
    let file;
    try {
      file = await options.speak({
        text: previewSentence(options.assistantName()),
        format: 'wav',
        voiceId: voice,
      });
    } catch (err) {
      if (err instanceof TtsHttpError) {
        return reply.status(err.status).send({ error: err.message });
      }
      throw err;
    }
    return reply.header('Content-Type', file.contentType).send(Buffer.from(file.bytes));
  });
}
