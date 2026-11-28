"""Download the speech models into the volume, checking every byte.

The installer does not download models. This runs inside the compose stack,
retries with backoff (Hugging Face is unauthenticated and rate-limited), and
writes progress the speech service serves while it is still going.

Nothing is marked ready until every archive matches its pinned checksum and
has been extracted. A mismatch deletes the partial file and retries.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import tarfile
import tempfile
import time
import urllib.request
from typing import Any, Callable

from progress import write_progress

# sherpa-onnx release `asr-models`. The digests are the GitHub asset digests.
SHERPA_MODELS: tuple[dict[str, Any], ...] = (
    {
        "name": "fastconformer",
        "url": (
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
            "sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8.tar.bz2"
        ),
        "sha256": "7bd33a914e93370a1ba9c2066d9e841bdcad8613fa2a00537c1ae15d851a14d8",
        "archive": True,
    },
    {
        "name": "parakeet",
        "url": (
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
            "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2"
        ),
        "sha256": "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714",
        "archive": True,
    },
    {
        "name": "silero-vad",
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
        "sha256": "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
        "archive": False,
    },
)

READY_NAME = ".ready"
TTS_STAMP = ".tts"


class DownloadError(Exception):
    """A model did not match its checksum, or the download kept failing."""


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download_file(
    url: str,
    dest: str,
    sha256: str,
    *,
    attempts: int = 8,
    backoff_s: float = 2.0,
    on_progress: Callable[[int, int | None], None] | None = None,
    opener: Callable[..., Any] | None = None,
) -> None:
    """Download `url` to `dest`. Leave the file only when its sha256 matches."""
    os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    partial = f"{dest}.partial"
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "curia-speech"})
            open_url = opener or urllib.request.urlopen
            with open_url(request, timeout=60) as response, open(partial, "wb") as handle:
                total = response.headers.get("Content-Length")
                total_bytes = int(total) if total and total.isdigit() else None
                got = 0
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
                    got += len(chunk)
                    if on_progress:
                        on_progress(got, total_bytes)
            actual = _sha256(partial)
            if actual != sha256:
                os.remove(partial)
                raise DownloadError(f"checksum mismatch for {os.path.basename(dest)}")
            os.replace(partial, dest)
            return
        except Exception as err:  # noqa: BLE001 — retry any transport or checksum failure
            last_error = err
            if os.path.exists(partial):
                os.remove(partial)
            if attempt == attempts:
                break
            time.sleep(backoff_s * (2 ** (attempt - 1)))
    raise DownloadError(f"download failed for {url}") from last_error


def _member_root(name: str) -> str:
    cleaned = name.strip("/").removeprefix("./")
    return cleaned.split("/", 1)[0]


def _root_ready(models_dir: str, name: str) -> bool:
    """A sherpa archive is complete once tokens.txt is on disk."""
    return os.path.isfile(os.path.join(models_dir, name, "tokens.txt"))


def _extract(archive: str, dest_dir: str) -> None:
    # The archives are our own pinned downloads. Refuse a member that would
    # write outside dest_dir (a hostile tarball is still a hostile tarball).
    # A directory that already has tokens.txt is left alone: extractall would
    # truncate the live model files under a server that has them mapped.
    # Anything incomplete is extracted into a temp dir and renamed into place.
    root = os.path.realpath(dest_dir)
    with tarfile.open(archive, "r:bz2") as tar:
        members = tar.getmembers()
        for member in members:
            target = os.path.realpath(os.path.join(root, member.name))
            if target != root and not target.startswith(root + os.sep):
                raise DownloadError(f"archive member escapes the models directory: {member.name}")
        roots = {_member_root(member.name) for member in members if _member_root(member.name)}
        if roots and all(_root_ready(dest_dir, name) for name in roots):
            return
        staging = tempfile.mkdtemp(prefix=".extract-", dir=dest_dir)
        try:
            tar.extractall(staging, filter="data")
            for name in roots:
                staged = os.path.join(staging, name)
                if not os.path.exists(staged):
                    continue
                dest = os.path.join(dest_dir, name)
                if os.path.isdir(dest):
                    shutil.rmtree(dest)
                elif os.path.lexists(dest):
                    os.remove(dest)
                os.rename(staged, dest)
        finally:
            shutil.rmtree(staging, ignore_errors=True)


def download_sherpa(models_dir: str, status_path: str, *, attempts: int = 8, backoff_s: float = 2.0) -> None:
    """Download and extract the STT models. Pocket weights are a separate step."""
    os.makedirs(models_dir, exist_ok=True)
    total = len(SHERPA_MODELS)
    for index, model in enumerate(SHERPA_MODELS, start=1):
        name = str(model["name"])
        filename = model["url"].rsplit("/", 1)[-1]
        dest = os.path.join(models_dir, filename)

        def report(got: int, total_bytes: int | None, *, _name: str = name, _index: int = index) -> None:
            fraction = (got / total_bytes) if total_bytes else 0
            # Progress across the whole sherpa set, not just the current file.
            overall = ((_index - 1) + fraction) / total
            write_progress(status_path, {
                "ready": False,
                "phase": "downloading",
                "file": _name,
                "bytes": got,
                "total": total_bytes,
                "progress": round(overall, 4),
            })

        if not (os.path.isfile(dest) and _sha256(dest) == model["sha256"]):
            download_file(
                model["url"], dest, model["sha256"],
                attempts=attempts, backoff_s=backoff_s, on_progress=report,
            )
        if model["archive"]:
            _extract(dest, models_dir)


def download_kokoro(models_dir: str, status_path: str) -> None:
    """Download Kokoro-82M (voice am_puck) for hosts that cannot fit Pocket.

    moonshine-voice publishes an aarch64 wheel (0.1.6), so this path is the
    same on amd64 and arm64. `download=True` is only used here; the server
    loads with the network off.
    """
    write_progress(status_path, {
        "ready": False, "phase": "downloading", "file": "kokoro", "progress": 0.9,
    })
    from moonshine_voice.tts import TextToSpeech

    voice = os.environ.get("KOKORO_VOICE", "am_puck")
    engine = TextToSpeech().language("en_us").voice(voice).models_from(
        os.path.join(models_dir, "moonshine-tts"), download=True,
    )
    engine.load()


def download_pocket(models_dir: str, status_path: str) -> None:
    """Download Pocket's weights and the six curated voices into the volume.

    pocket-tts caches weights under HF_HOME, which compose sets to a directory
    inside the models volume. Each curated voice is resolved once so the first
    call does not download it.
    """
    os.environ.setdefault("HF_HOME", os.path.join(models_dir, "huggingface"))
    write_progress(status_path, {
        "ready": False, "phase": "downloading", "file": "pocket", "progress": 0.9,
    })
    import torch
    from pocket_tts import TTSModel

    from voices import CURATED_VOICES

    torch.set_num_threads(2)
    engine = TTSModel.load_model()
    for voice in CURATED_VOICES:
        write_progress(status_path, {
            "ready": False, "phase": "downloading", "file": f"voice:{voice}", "progress": 0.95,
        })
        engine.get_state_for_audio_prompt(voice)


def clear_ready(models_dir: str) -> None:
    """Drop the marker before any file is rewritten, so a server that is
    starting waits instead of loading a half-written model."""
    try:
        os.remove(os.path.join(models_dir, READY_NAME))
    except FileNotFoundError:
        pass


def read_ready(models_dir: str) -> str:
    """The engine name written by the last successful download, or empty."""
    try:
        with open(os.path.join(models_dir, READY_NAME), encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def write_tts_stamp(models_dir: str, engine: str) -> None:
    path = os.path.join(models_dir, TTS_STAMP)
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(f"{engine}\n")
    os.replace(temporary, path)


def tts_is_cached(models_dir: str, engine: str) -> bool:
    """True when this engine's weights are already in the volume.

    A second `compose up` must not load Pocket again while the server loads
    its own copy. The stamp is the engine name, so a switch from Pocket to
    Kokoro is not treated as cached.
    """
    try:
        with open(os.path.join(models_dir, TTS_STAMP), encoding="utf-8") as handle:
            recorded = handle.read().strip()
    except OSError:
        return False
    if recorded != engine:
        return False
    if engine == "pocket":
        cache = os.path.join(models_dir, "huggingface")
        try:
            with os.scandir(cache) as entries:
                return any(entries)
        except OSError:
            return False
    if engine == "kokoro":
        return os.path.isdir(os.path.join(models_dir, "moonshine-tts"))
    return False


def mark_ready(models_dir: str, status_path: str, engine: str) -> None:
    ready = os.path.join(models_dir, READY_NAME)
    temporary = f"{ready}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(f"{engine}\n")
    os.replace(temporary, ready)
    write_progress(status_path, {"ready": True, "phase": "ready", "progress": 1, "engine": engine})


def main() -> None:
    models_dir = os.environ.get("MODELS_DIR", "/models")
    status_path = os.environ.get("STATUS_PATH", "/status/progress.json")
    tts = os.environ.get("SPEECH_TTS", "pocket")
    if tts not in ("pocket", "kokoro"):
        tts = "pocket"
    # Before any rewrite. A server created by the same `compose up` waits
    # until this run finishes, instead of loading the previous marker.
    clear_ready(models_dir)
    write_progress(status_path, {"ready": False, "phase": "starting", "progress": 0})
    download_sherpa(models_dir, status_path)
    if not tts_is_cached(models_dir, tts):
        if tts == "kokoro":
            download_kokoro(models_dir, status_path)
        else:
            download_pocket(models_dir, status_path)
        write_tts_stamp(models_dir, tts)
    mark_ready(models_dir, status_path, tts)


if __name__ == "__main__":
    main()
