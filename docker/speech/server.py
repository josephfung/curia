"""Local speech service: FastConformer, Parakeet, Pocket, and Kokoro.

Unauthenticated on purpose. Compose publishes no port and attaches the process
to a network with no egress, so the only client that can reach it is Curia.
Models are mounted read-only. A voice name is resolved here; a request never
carries a path or a URL.

The process starts before the models have finished downloading and answers
/health the whole time. A call or a voice note during the download gets
"voice is still being set up" rather than a hang.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import queue
import threading
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Callable

from pathlib import Path

import numpy as np
import samplerate
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.websockets import WebSocketDisconnect, WebSocketState

from decode import DecodeError, decode_to_pcm
from download import read_ready
from engine import or_fallback, tts_engine, tts_threads
from limits import (
    ALLOWED_RATES,
    ASR_RATE,
    BATCH_THREADS,
    ENDPOINT_MS,
    MAX_BATCH_BYTES,
    MAX_FRAME_BYTES,
    MAX_INBOX_FRAMES,
    MAX_STREAM_SECONDS,
    MAX_TTS_CHARS,
    STT_THREADS,
    VAD_THRESHOLD,
)
from outbox import forward_events
from progress import read_progress
from voices import CURATED_VOICES, UnknownVoice, resolve_voice

MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
STATUS_PATH = os.environ.get("STATUS_PATH", "/status/progress.json")
VOICES_DIR = os.path.join(MODELS_DIR, "voices")
# The same spelling the downloader writes into .ready. A typo does not wait forever.
TTS_ENGINE = tts_engine()
NOT_READY = "voice is still being set up"
LOAD_FAILED = "the speech models failed to load"
log = logging.getLogger("speech")


def _model(name: str) -> str:
    return os.path.join(MODELS_DIR, name)


def rss_mb() -> float:
    try:
        with open("/proc/self/statm", encoding="utf-8") as handle:
            pages = int(handle.read().split()[1])
        return round(pages * os.sysconf("SC_PAGE_SIZE") / (1024 * 1024), 1)
    except (OSError, IndexError, ValueError):
        return 0.0


@dataclass
class Engines:
    ready: bool = False
    stt_ready: bool = False
    error: str | None = None
    tts_error: str | None = None
    streaming: Any = None
    parakeet: Any = None
    vad_path: str = ""
    tts: Any = None
    tts_name: str = ""
    lock: threading.Lock = field(default_factory=threading.Lock)


ENGINES = Engines()
# One Parakeet pass at a time. Each pass holds the model over the whole note,
# and a burst would otherwise push the host into the OOM killer.
PARAKEET = threading.Semaphore(1)
# A live call waits this long, then keeps the streaming final. A voice note
# holds the semaphore for the whole note and must not stall the call's reader.
LIVE_PARAKEET_WAIT_S = 0.5


@asynccontextmanager
async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
    # Starlette's startup hook.
    _startup()
    yield


app = FastAPI(lifespan=_lifespan)


def load_engines() -> None:
    """Load speech-to-text, then text-to-speech.

    A TTS failure leaves speech-to-text up: voice notes do not need a voice.
    A speech-to-text failure raises, and the loader exits so compose restarts.
    """
    _load_stt()
    ENGINES.stt_ready = True
    try:
        _load_tts()
    except Exception:
        log.exception("text to speech failed to load; speech to text stays available")
        ENGINES.tts_error = "text to speech failed to load"
    ENGINES.ready = True


def _load_stt() -> None:
    import sherpa_onnx

    fast = _model("sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8")
    ENGINES.streaming = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=os.path.join(fast, "tokens.txt"),
        encoder=os.path.join(fast, "encoder.int8.onnx"),
        decoder=os.path.join(fast, "decoder.int8.onnx"),
        joiner=os.path.join(fast, "joiner.int8.onnx"),
        num_threads=STT_THREADS,
        sample_rate=ASR_RATE,
        enable_endpoint_detection=True,
        rule1_min_trailing_silence=2.4,
        rule2_min_trailing_silence=ENDPOINT_MS / 1000,
        rule3_min_utterance_length=30,
    )
    parakeet = _model("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8")
    ENGINES.parakeet = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=os.path.join(parakeet, "encoder.int8.onnx"),
        decoder=os.path.join(parakeet, "decoder.int8.onnx"),
        joiner=os.path.join(parakeet, "joiner.int8.onnx"),
        tokens=os.path.join(parakeet, "tokens.txt"),
        num_threads=BATCH_THREADS,
        sample_rate=ASR_RATE,
        model_type="nemo_transducer",
    )
    ENGINES.vad_path = _model("silero_vad.onnx")


def _load_tts() -> None:
    if TTS_ENGINE == "kokoro":
        ENGINES.tts = _load_kokoro()
        ENGINES.tts_name = "kokoro"
    else:
        ENGINES.tts = _load_pocket()
        ENGINES.tts_name = "pocket"


def _load_pocket() -> Any:
    import torch
    from pocket_tts import TTSModel

    torch.set_num_threads(tts_threads())
    engine = TTSModel.load_model()
    engine.voice_states = {}
    engine.lock = threading.Lock()

    def voice_state(name: str) -> Any:
        if name not in engine.voice_states:
            engine.voice_states[name] = engine.get_state_for_audio_prompt(name)
        return engine.voice_states[name]

    engine.voice_state = voice_state
    # Warm the default voice so the first call does not pay for it.
    engine.voice_state(os.environ.get("POCKET_VOICE", "alba"))
    return engine


def _load_kokoro() -> Any:
    from moonshine_voice.tts import TextToSpeech

    voice = os.environ.get("KOKORO_VOICE", "am_puck")
    engine = TextToSpeech().language("en_us").voice(voice).models_from(
        _model("moonshine-tts"), download=False,
    )
    engine = engine.options({"speed": os.environ.get("KOKORO_SPEED", "1.15")})
    engine.load()
    engine.sample_rate = 24000
    engine.lock = threading.Lock()
    return engine


def _wait_until_ready() -> None:
    # The marker names the engine. An old "ok", or a Pocket marker while this
    # process wants Kokoro, is not ready: the downloader clears it at the
    # start of a run and writes the name only after that engine is on disk.
    while read_ready(MODELS_DIR) != TTS_ENGINE:
        time.sleep(2)
    try:
        load_engines()
    except Exception:
        log.exception("speech models failed to load")
        ENGINES.error = LOAD_FAILED
        # /health can be read once, then the process ends so compose restarts
        # it. sys.exit in this thread would leave the server up forever.
        time.sleep(2)
        os._exit(1)


def _startup() -> None:
    # HF must not try the network: this container has no egress. Weights were
    # prefetched into the models volume.
    os.environ.setdefault("HF_HOME", os.path.join(MODELS_DIR, "huggingface"))
    os.environ["HF_HUB_OFFLINE"] = "1"
    threading.Thread(target=_wait_until_ready, name="load-models", daemon=True).start()


@app.get("/health")
def health() -> dict[str, Any]:
    if ENGINES.stt_ready:
        engines = ["fastconformer", "parakeet"]
        if ENGINES.tts_name:
            engines.append(ENGINES.tts_name)
        body: dict[str, Any] = {
            "ready": True,
            "phase": "ready",
            "engines": engines,
            "rss_mb": rss_mb(),
            "voices": list(CURATED_VOICES) if ENGINES.tts else [],
        }
        if ENGINES.tts_error:
            body["message"] = ENGINES.tts_error
        return body
    body = read_progress(STATUS_PATH)
    body["ready"] = False
    body["rss_mb"] = rss_mb()
    if ENGINES.error:
        body["phase"] = "error"
        body["message"] = LOAD_FAILED
        body["failed"] = True
    return body


def _unavailable() -> JSONResponse | None:
    if ENGINES.stt_ready:
        return None
    if ENGINES.error:
        return JSONResponse(status_code=503, content={"error": LOAD_FAILED, "ready": False, "failed": True})
    return JSONResponse(status_code=503, content={"error": NOT_READY, "ready": False})


def _transcribe_pcm(pcm: bytes) -> str:
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    with PARAKEET:
        stream = ENGINES.parakeet.create_stream()
        stream.accept_waveform(ASR_RATE, samples)
        ENGINES.parakeet.decode_stream(stream)
        return stream.result.text.strip()


@app.post("/stt/batch")
async def stt_batch(request: Request) -> JSONResponse:
    unavailable = _unavailable()
    if unavailable is not None:
        return unavailable
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BATCH_BYTES:
        return JSONResponse(status_code=413, content={"error": "voice note is too large"})
    data = await request.body()
    if len(data) > MAX_BATCH_BYTES:
        return JSONResponse(status_code=413, content={"error": "voice note is too large"})
    try:
        pcm = await asyncio.to_thread(decode_to_pcm, data)
    except DecodeError as err:
        # One line. ffmpeg's full stderr can echo the upload, which is untrusted.
        log.warning(
            "could not decode a voice note: %s (content-type=%s bytes=%d)",
            err,
            request.headers.get("content-type"),
            len(data),
        )
        return JSONResponse(status_code=400, content={"error": "could not read the voice note"})
    text = await asyncio.to_thread(_transcribe_pcm, pcm)
    return JSONResponse({"text": text})


class StreamResampler:
    """libsamplerate sinc_medium. sinc_fastest cost about 3 WER points at 48 kHz."""

    def __init__(self, src: int, dst: int) -> None:
        self.ratio = dst / src
        self.resampler = None if src == dst else samplerate.Resampler("sinc_medium", channels=1)

    def __call__(self, samples: np.ndarray, end: bool = False) -> np.ndarray:
        if self.resampler is None:
            return samples
        return self.resampler.process(samples, self.ratio, end_of_input=end).astype(np.float32)


def _make_vad() -> Any:
    import sherpa_onnx

    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = ENGINES.vad_path
    config.silero_vad.threshold = VAD_THRESHOLD
    config.silero_vad.min_silence_duration = ENDPOINT_MS / 1000
    config.silero_vad.min_speech_duration = 0.1
    config.silero_vad.window_size = 512
    config.silero_vad.max_speech_duration = 30
    config.sample_rate = ASR_RATE
    config.num_threads = 1
    return sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)


class _Vad:
    def __init__(self, emit: Callable[[dict[str, Any]], None]) -> None:
        self.emit = emit
        self.vad = _make_vad()
        self.buffer = np.zeros(0, dtype=np.float32)
        self.position = 0
        self.speaking = False

    def feed(self, samples: np.ndarray) -> bool:
        endpoint = False
        self.buffer = np.concatenate([self.buffer, samples])
        while len(self.buffer) >= 512:
            window, self.buffer = self.buffer[:512], self.buffer[512:]
            self.vad.accept_waveform(window)
            self.position += 512
            detected = self.vad.is_speech_detected()
            if detected and not self.speaking:
                self.speaking = True
                start = max(0.0, (self.position - 512) / ASR_RATE - 0.1)
                self.emit({"type": "SpeechStarted", "timestamp": round(start, 3)})
            elif not detected and self.speaking:
                self.speaking = False
                endpoint = True
            while not self.vad.empty():
                self.vad.pop()
        return endpoint


class _Session:
    """FastConformer interims, Silero endpoints, Parakeet as the final text.

    The streaming final is emitted first, then a second result with
    `replaces: true` carrying Parakeet's text. The caller holds the turn long
    enough for that second result to land inside the hold.
    """

    def __init__(self, emit: Callable[[dict[str, Any]], None]) -> None:
        self.emit = emit
        self.recognizer = ENGINES.streaming
        self.stream = self.recognizer.create_stream()
        self.offset = 0.0
        self.received = 0.0
        self.audio: list[np.ndarray] = []
        self.audio_s = 0.0
        # Set once the utterance outgrew the kept audio: Parakeet would hear only
        # a prefix, so the streaming final stands.
        self.clipped = False
        self.last_text = ""

    def _timestamps(self) -> tuple[str, float | None, float | None]:
        result = self.recognizer.get_result_all(self.stream)
        text = result.text.strip().lower()
        stamps = list(result.timestamps)
        if stamps:
            return text, self.offset + stamps[0], self.offset + stamps[-1] + 0.08
        return text, None, None

    def _second_pass(self, fallback: str) -> str:
        if not self.audio:
            return fallback
        samples = np.concatenate(self.audio)

        def decode() -> str:
            stream = ENGINES.parakeet.create_stream()
            stream.accept_waveform(ASR_RATE, samples)
            ENGINES.parakeet.decode_stream(stream)
            return stream.result.text

        return or_fallback(PARAKEET, LIVE_PARAKEET_WAIT_S, decode, fallback)

    def _emit_final(self) -> None:
        text, start, end = self._timestamps()
        if text:
            # No confidence: neither engine reports one, and a made-up number
            # would only pretend the 3-character barge-in gate has a score.
            self.emit({
                "type": "Results", "text": text, "is_final": True, "speech_final": True,
                "start": start, "end": end,
            })
            replaced = text if self.clipped else self._second_pass(text)
            self.emit({
                "type": "Results", "text": replaced, "is_final": True, "speech_final": True,
                "replaces": True, "start": start, "end": end,
            })
        self.recognizer.reset(self.stream)
        self.last_text = ""
        self.offset = self.received
        self.audio = []
        self.audio_s = 0.0
        self.clipped = False

    def feed(self, samples: np.ndarray, endpoint: bool) -> None:
        self.stream.accept_waveform(ASR_RATE, samples)
        if self.audio_s < 30:
            self.audio.append(samples.copy())
            self.audio_s += len(samples) / ASR_RATE
        else:
            self.clipped = True
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)
        text, start, end = self._timestamps()
        if text and text != self.last_text:
            self.last_text = text
            self.emit({
                "type": "Results", "text": text, "is_final": False, "speech_final": False,
                "start": start, "end": end,
            })
        if endpoint:
            self._emit_final()

    def finish(self) -> None:
        self.stream.input_finished()
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)
        self._emit_final()


def _stt_worker(
    inbox: queue.Queue[bytes | None],
    emit: Callable[[dict[str, Any]], None],
    rate: int,
    stop: threading.Event,
) -> None:
    session = _Session(emit)
    vad = _Vad(emit)
    resampler = StreamResampler(rate, ASR_RATE)
    try:
        while session.received < MAX_STREAM_SECONDS:
            try:
                item = inbox.get(timeout=1.0)
            except queue.Empty:
                # The socket closed. Its end-of-stream may not have fit in a full
                # inbox, so the flag ends the loop once what was queued is read.
                if stop.is_set():
                    break
                continue
            if item is None:
                break
            samples = np.frombuffer(item, dtype="<i2").astype(np.float32) / 32768.0
            samples = resampler(samples)
            if len(samples) == 0:
                continue
            session.received += len(samples) / ASR_RATE
            session.feed(samples, vad.feed(samples))
        session.finish()
    except Exception as err:  # noqa: BLE001 — surface it on the socket, then close
        emit({"type": "Error", "message": f"speech recognition failed: {type(err).__name__}"})
    finally:
        emit({"type": "Closed"})


@app.websocket("/stt")
async def stt_socket(socket: WebSocket) -> None:
    rate_text = socket.query_params.get("sample_rate", "16000")
    if not rate_text.isdigit() or int(rate_text) not in ALLOWED_RATES:
        await socket.close(code=1008)
        return
    await socket.accept()
    if not ENGINES.stt_ready:
        await socket.send_json({"type": "Error", "message": LOAD_FAILED if ENGINES.error else NOT_READY})
        await socket.close()
        return
    rate = int(rate_text)
    inbox: queue.Queue[bytes | None] = queue.Queue(maxsize=MAX_INBOX_FRAMES)
    outgoing: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def emit(event: dict[str, Any]) -> None:
        loop.call_soon_threadsafe(outgoing.put_nowait, event)

    def client_gone() -> bool:
        return socket.client_state == WebSocketState.DISCONNECTED

    sender = asyncio.create_task(
        forward_events(outgoing, socket.send_json, client_gone, WebSocketDisconnect)
    )
    stop = threading.Event()
    worker = threading.Thread(target=_stt_worker, args=(inbox, emit, rate, stop), daemon=True)
    worker.start()
    try:
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                break
            data = message.get("bytes")
            if data is not None:
                if not worker.is_alive():
                    # The worker stopped (the session cap, or an error): nothing reads the inbox.
                    break
                if len(data) > MAX_FRAME_BYTES:
                    await socket.send_json({"type": "Error", "message": "frame too large"})
                    break
                try:
                    inbox.put_nowait(data)
                except queue.Full:
                    await socket.send_json({"type": "Error", "message": "session queue is full"})
                    break
                continue
            text = message.get("text")
            if not text:
                continue
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                break
            if isinstance(payload, dict) and payload.get("type") == "CloseStream":
                break
    finally:
        # Never block the event loop on a full inbox. The stop flag reaches a
        # live worker even when the end-of-stream does not fit.
        stop.set()
        try:
            inbox.put_nowait(None)
        except queue.Full:
            pass
        await asyncio.to_thread(worker.join, 30)
        await outgoing.put(None)
        await sender


def _pcm_bytes(samples: np.ndarray) -> bytes:
    clipped = np.clip(samples, -1.0, 1.0)
    return (clipped * 32767.0).astype("<i2").tobytes()


@app.post("/tts")
async def tts(request: Request) -> StreamingResponse:
    if not ENGINES.tts:
        detail = ENGINES.tts_error or (LOAD_FAILED if ENGINES.error else NOT_READY)
        raise HTTPException(status_code=503, detail=detail)
    try:
        body = await request.json()
    except Exception as err:  # noqa: BLE001 — a body that is not JSON is a bad request
        raise HTTPException(status_code=400, detail="expected JSON") from err
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="expected JSON")
    text = body.get("text")
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TTS_CHARS:
        raise HTTPException(status_code=400, detail="text is empty or too long")
    rate = body.get("sample_rate", 24000)
    if not isinstance(rate, int) or rate not in ALLOWED_RATES:
        raise HTTPException(status_code=400, detail="unsupported sample rate")
    voice_name = body.get("voice") or "alba"
    if not isinstance(voice_name, str):
        raise HTTPException(status_code=400, detail="unknown voice")
    try:
        voice = resolve_voice(voice_name, Path(VOICES_DIR))
    except UnknownVoice:
        raise HTTPException(status_code=400, detail="unknown voice") from None

    from normalize import normalize

    spoken = normalize(text)
    cancelled = threading.Event()
    chunks: queue.Queue[bytes | None] = queue.Queue()
    loop = asyncio.get_running_loop()
    failed: dict[str, str] = {}

    def run() -> None:
        try:
            # Pocket and Kokoro both emit 24 kHz. Prefer the engine's own rate
            # when it publishes one.
            source_rate = int(getattr(ENGINES.tts, "sample_rate", 24000) or 24000)
            resampler = StreamResampler(source_rate, rate)
            if ENGINES.tts_name == "pocket":
                with ENGINES.tts.lock:
                    state = ENGINES.tts.voice_state(voice)
                    generated = ENGINES.tts.generate_audio_stream(state, spoken)
                    try:
                        for chunk in generated:
                            if cancelled.is_set():
                                break
                            samples = chunk.detach().cpu().numpy().reshape(-1)
                            out = resampler(samples.astype(np.float32))
                            if len(out):
                                loop.call_soon_threadsafe(chunks.put_nowait, _pcm_bytes(out))
                    finally:
                        generated.close()
            else:
                with ENGINES.tts.lock:
                    for chunk in ENGINES.tts.stream(spoken):
                        if cancelled.is_set():
                            ENGINES.tts.cancel_stream()
                            break
                        out = resampler(np.asarray(chunk.samples, dtype=np.float32))
                        if len(out):
                            loop.call_soon_threadsafe(chunks.put_nowait, _pcm_bytes(out))
            tail = resampler(np.zeros(0, dtype=np.float32), end=True)
            if len(tail) and not cancelled.is_set():
                loop.call_soon_threadsafe(chunks.put_nowait, _pcm_bytes(tail))
        except Exception as err:  # noqa: BLE001
            failed["error"] = type(err).__name__
        finally:
            loop.call_soon_threadsafe(chunks.put_nowait, None)

    threading.Thread(target=run, daemon=True).start()

    async def body_iter():
        try:
            while True:
                if await request.is_disconnected():
                    cancelled.set()
                    return
                item = await asyncio.to_thread(chunks.get)
                if item is None:
                    if failed.get("error"):
                        raise RuntimeError("TTS failed mid-stream")
                    return
                yield item
        finally:
            cancelled.set()

    return StreamingResponse(
        body_iter(),
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(rate)},
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("SPEECH_PORT", "8701")), log_level="info")
