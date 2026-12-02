# Record the curated voices' preview clips (#2834). Run by record-voice-samples.sh inside
# a container with docker/speech mounted at /speech and the output directory at /out.
#
# Same engine and text path as the speech service's /tts: Pocket TTS, the service's own
# normalize(), 24 kHz mono. The voice list mirrors CURATED_VOICES in src/speech/voices.ts;
# tests/unit/speech/voice-samples.test.ts fails when they drift.
import subprocess
import sys
import wave

import numpy as np

sys.path.insert(0, "/speech")
from normalize import normalize  # noqa: E402
from pocket_tts import TTSModel  # noqa: E402

VOICES = ["alba", "eve", "michael", "george", "jane", "caro_davy"]
TEXT = "Hello, I'm Curia."
RATE = 24000

engine = TTSModel.load_model()
spoken = normalize(TEXT)
for voice in VOICES:
    state = engine.get_state_for_audio_prompt(voice)
    parts = [chunk.detach().cpu().numpy().reshape(-1) for chunk in engine.generate_audio_stream(state, spoken)]
    samples = np.clip(np.concatenate(parts).astype(np.float32), -1, 1)
    wav = f"/tmp/{voice}.wav"
    with wave.open(wav, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes((samples * 32767).astype("<i2").tobytes())
    # AAC in MP4 plays in Safari, Chrome and Firefox. Pocket samples as it speaks, so a
    # re-run gives a slightly different take: listen before committing new clips.
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-i", wav, "-c:a", "aac", "-b:a", "48k",
         "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact",
         f"/out/{voice}.m4a"],
        check=True,
    )
    print(f"{voice}: {len(samples) / RATE:.2f} s", flush=True)
