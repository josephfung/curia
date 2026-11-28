"""The text-to-speech name both processes agree on, and a bounded Parakeet wait.

The downloader writes this name into .ready. The server waits for the same
name. A different spelling of SPEECH_TTS used to leave the server waiting
forever, with /stt/batch still saying the voice was being set up.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Callable

log = logging.getLogger("speech")

TTS_ENGINES = ("pocket", "kokoro")


def tts_engine(raw: str | None = None) -> str:
    """pocket or kokoro. Blank, a typo, or odd case becomes pocket.

    An unknown value is logged. Case and surrounding space are folded so
    `Pocket` and `kokoro ` are the same name the other process waits for.
    """
    source = os.environ.get("SPEECH_TTS", "pocket") if raw is None else raw
    value = source.strip().lower()
    if value in TTS_ENGINES:
        if source.strip() != value:
            log.warning("SPEECH_TTS %r normalized to %s", source, value)
        return value
    log.warning("unknown SPEECH_TTS %r; using pocket", source)
    return "pocket"


def or_fallback(
    semaphore: threading.Semaphore,
    wait_s: float,
    decode: Callable[[], str],
    fallback: str,
) -> str:
    """Run decode while holding the semaphore, or return fallback if it is busy.

    A voice note holds Parakeet for the whole note. A live call's second pass
    must not wait that out: its worker is the thread reading the socket.
    """
    if not semaphore.acquire(timeout=wait_s):
        log.info("Parakeet is busy; keeping the streaming transcript")
        return fallback
    try:
        text = decode().strip()
    finally:
        semaphore.release()
    return text or fallback
