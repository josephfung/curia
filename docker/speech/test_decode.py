"""ffmpeg must refuse a playlist without opening anything it points at."""

from __future__ import annotations

import os
import shutil
import struct
import threading
import unittest
from collections.abc import Callable
from functools import wraps
from http.server import BaseHTTPRequestHandler, HTTPServer

from decode import DecodeError, decode_to_pcm, ffmpeg_command
from limits import FFMPEG_PROTOCOL_WHITELIST, MAX_BATCH_SECONDS


def _wav(seconds: float = 0.1) -> bytes:
    samples = b"\x00\x00" * int(16000 * seconds)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(samples), b"WAVE", b"fmt ", 16,
        1, 1, 16000, 32000, 2, 16, b"data", len(samples),
    )
    return header + samples


class HitServer(HTTPServer):
    hits = 0


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 — stdlib name
        self.server.hits += 1  # type: ignore[attr-defined]
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.end_headers()
        self.wfile.write(b"not audio")

    def log_message(self, fmt: str, *args: object) -> None:
        return


def _require_ffmpeg(test: Callable[..., None]) -> Callable[..., None]:
    """Skip when ffmpeg is absent locally. CI must actually run these."""

    @wraps(test)
    def wrapped(self: unittest.TestCase) -> None:
        if shutil.which("ffmpeg") is None:
            if os.environ.get("CI"):
                self.fail("ffmpeg is required in CI")
            self.skipTest("ffmpeg is not installed")
        test(self)

    return wrapped


class DecodeTests(unittest.TestCase):
    def test_command_reads_stdin_only(self) -> None:
        command = ffmpeg_command()
        self.assertIn(FFMPEG_PROTOCOL_WHITELIST, command)
        self.assertNotIn("file", command)
        self.assertEqual(command[command.index("-i") + 1], "pipe:0")

    @_require_ffmpeg
    def test_real_wav_decodes(self) -> None:
        pcm = decode_to_pcm(_wav(), timeout=10)
        self.assertGreater(len(pcm), 0)
        self.assertEqual(len(pcm) % 2, 0)

    @_require_ffmpeg
    def test_ten_minutes_is_accepted_and_longer_is_refused(self) -> None:
        pcm = decode_to_pcm(_wav(MAX_BATCH_SECONDS), timeout=30)
        self.assertEqual(len(pcm), MAX_BATCH_SECONDS * 16000 * 2)
        with self.assertRaisesRegex(DecodeError, "longer than"):
            decode_to_pcm(_wav(MAX_BATCH_SECONDS + 0.5), timeout=30)

    @_require_ffmpeg
    def test_playlist_is_rejected_without_a_fetch(self) -> None:
        server = HitServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            playlist = f"#EXTM3U\nhttp://127.0.0.1:{port}/secret.mp3\n".encode()
            with self.assertRaises(DecodeError):
                decode_to_pcm(playlist, timeout=10)
            self.assertEqual(server.hits, 0)
        finally:
            server.shutdown()
            server.server_close()

    @_require_ffmpeg
    def test_file_concat_is_rejected(self) -> None:
        body = b"ffconcat version 1.0\nfile /etc/passwd\n"
        with self.assertRaises(DecodeError):
            decode_to_pcm(body, timeout=10)


if __name__ == "__main__":
    unittest.main()
