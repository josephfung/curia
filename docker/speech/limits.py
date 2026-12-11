"""Bounds for the speech service. A request past one of these is rejected."""

# ffmpeg may only read the bytes we hand it. A playlist or a file URL in a
# voice note must not become a network fetch.
FFMPEG_PROTOCOL_WHITELIST = "pipe"
FFMPEG_FORMAT_WHITELIST = "ogg,webm,matroska,mov,mp4,m4a,wav,mp3,flac,aac"

# Voice notes. Signal and Slack attachments are short; this is a ceiling.
MAX_BATCH_BYTES = 25 * 1024 * 1024
MAX_BATCH_SECONDS = 600
DECODE_TIMEOUT_S = 120

# One streaming session. The cap is on audio time, not on how long the socket stays open.
MAX_STREAM_SECONDS = 3600
MAX_INBOX_FRAMES = 500
MAX_FRAME_BYTES = 64 * 1024

# TTS. The normaliser runs before this, so the cap is on the text we speak.
MAX_TTS_CHARS = 2000

# Sample rates the transport actually uses, plus the rates the models emit.
ALLOWED_RATES = frozenset({8000, 16000, 22050, 24000, 44100, 48000})

ASR_RATE = 16000
ENDPOINT_MS = 400
VAD_THRESHOLD = 0.5

# Pocket's default thread count; SPEECH_TTS_THREADS overrides it (engine.tts_threads).
# One thread is as fast as two under the 2-CPU compose cap, and two let torch's
# spinning threads use up the cap: on prod hardware (#2831) Pocket ran 0.48-0.60
# of real time on one thread and 0.73-0.86 on two. Streaming STT stays at one
# thread so a second pass does not fight the recogniser that is still listening.
TTS_THREADS = 1
MAX_TTS_THREADS = 8
STT_THREADS = 1
BATCH_THREADS = 2
