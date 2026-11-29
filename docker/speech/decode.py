"""Decode a voice note to 16 kHz mono PCM, reading stdin only.

ffmpeg is invoked with a protocol allowlist of `pipe` and a container
allowlist. A playlist, a concat script, or a URL inside the upload cannot
make it open a network connection or another file.
"""

from __future__ import annotations

import subprocess

from limits import (
    ASR_RATE,
    DECODE_TIMEOUT_S,
    FFMPEG_FORMAT_WHITELIST,
    FFMPEG_PROTOCOL_WHITELIST,
    MAX_BATCH_SECONDS,
)


class DecodeError(Exception):
    """The upload was not a decodable voice note."""


def ffmpeg_command() -> list[str]:
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-format_whitelist",
        FFMPEG_FORMAT_WHITELIST,
        "-i",
        "pipe:0",
        # One second past the cap, so an over-long note is seen and refused
        # rather than silently cut to its first ten minutes.
        "-t",
        str(MAX_BATCH_SECONDS + 1),
        "-ac",
        "1",
        "-ar",
        str(ASR_RATE),
        "-f",
        "s16le",
        "pipe:1",
    ]


def decode_to_pcm(data: bytes, timeout: float = DECODE_TIMEOUT_S) -> bytes:
    """Return 16 kHz mono s16le PCM. Raises DecodeError on any ffmpeg failure."""
    if not data:
        raise DecodeError("empty audio")
    try:
        proc = subprocess.run(
            ffmpeg_command(),
            input=data,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as err:
        raise DecodeError("decoding the voice note timed out") from err
    if proc.returncode != 0 or not proc.stdout:
        # The caller logs this one line. The rest of stderr is dropped: ffmpeg
        # error text can echo the input, and the input is untrusted.
        detail = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise DecodeError(detail[-1] if detail else "could not decode the voice note")
    if len(proc.stdout) > MAX_BATCH_SECONDS * ASR_RATE * 2:
        raise DecodeError(f"voice note is longer than {MAX_BATCH_SECONDS} seconds")
    return proc.stdout
