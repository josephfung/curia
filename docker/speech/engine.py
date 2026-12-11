"""The text-to-speech name both processes agree on, Pocket's thread count, and a bounded Parakeet wait.

The downloader writes this name into .ready. The server waits for the same
name. A different spelling of SPEECH_TTS used to leave the server waiting
forever, with /stt/batch still saying the voice was being set up.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Callable

from limits import MAX_TTS_THREADS, TTS_THREADS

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


def tts_threads(raw: str | None = None) -> int:
    """Pocket's torch thread count: SPEECH_TTS_THREADS, or the default.

    Unset or blank is the default. A value that is not a whole number from 1 to
    MAX_TTS_THREADS is logged and replaced by the default, so a typo cannot stop
    the voice from loading.
    """
    source = os.environ.get("SPEECH_TTS_THREADS", "") if raw is None else raw
    value = source.strip()
    if not value:
        return TTS_THREADS
    # The length check comes first: int() rejects a string past 4,300 digits.
    if len(value) <= 2 and value.isascii() and value.isdigit() and 1 <= int(value) <= MAX_TTS_THREADS:
        return int(value)
    log.warning(
        "SPEECH_TTS_THREADS %r is not a whole number from 1 to %d; using %d",
        source, MAX_TTS_THREADS, TTS_THREADS,
    )
    return TTS_THREADS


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
