#!/usr/bin/env bash
# Re-record the Spoken voice preview clips into apps/console/public/voice-samples (#2834).
# Run when CURATED_VOICES or the pinned pocket-tts version changes. Needs Docker only:
# the speech service's pinned torch and pocket-tts are installed in a throwaway
# linux/amd64 container (PyTorch publishes no macOS Intel wheels).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/apps/console/public/voice-samples"
TORCH="$(grep -E '^torch==' "$ROOT/docker/speech/requirements.txt")"
POCKET="$(grep -E '^pocket-tts==' "$ROOT/docker/speech/requirements.txt")"
NUMPY="$(grep -E '^numpy==' "$ROOT/docker/speech/requirements.txt")"

mkdir -p "$OUT"
docker run --rm --platform linux/amd64 \
  -v "$ROOT/docker/speech:/speech:ro" \
  -v "$ROOT/scripts/speech:/scripts:ro" \
  -v "$OUT:/out" \
  python:3.12-slim-bookworm sh -c "
    apt-get update -qq >/dev/null; apt-get install -y -qq ffmpeg >/dev/null
    pip install -q --root-user-action=ignore --index-url https://download.pytorch.org/whl/cpu '$TORCH'
    pip install -q --root-user-action=ignore '$POCKET' '$NUMPY'
    python /scripts/record_voice_samples.py"
