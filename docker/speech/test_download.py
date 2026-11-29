"""A download is kept only when its checksum matches, and a bad archive cannot escape."""

from __future__ import annotations

import hashlib
import io
import os
import tarfile
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch

from download import (
    DownloadError,
    _extract,
    clear_ready,
    download_file,
    mark_ready,
    read_ready,
    tts_is_cached,
    write_tts_stamp,
)


class _Response:
    def __init__(self, body: bytes) -> None:
        self._body = io.BytesIO(body)
        self.headers = {"Content-Length": str(len(body))}

    def read(self, size: int) -> bytes:
        return self._body.read(size)

    def __enter__(self) -> _Response:
        return self

    def __exit__(self, *args: object) -> None:
        return None


class DownloadTests(unittest.TestCase):
    def test_keeps_a_matching_file(self) -> None:
        body = b"model-bytes"
        digest = hashlib.sha256(body).hexdigest()
        with TemporaryDirectory() as directory:
            dest = os.path.join(directory, "model.bin")
            download_file("http://models.example/model.bin", dest, digest, attempts=1, opener=lambda *_a, **_k: _Response(body))
            with open(dest, "rb") as handle:
                self.assertEqual(handle.read(), body)
            self.assertFalse(os.path.exists(dest + ".partial"))

    def test_deletes_a_mismatched_file(self) -> None:
        with TemporaryDirectory() as directory:
            dest = os.path.join(directory, "model.bin")
            with self.assertRaises(DownloadError):
                download_file(
                    "http://models.example/model.bin", dest, "0" * 64,
                    attempts=1, backoff_s=0, opener=lambda *_a, **_k: _Response(b"nope"),
                )
            self.assertFalse(os.path.exists(dest))
            self.assertFalse(os.path.exists(dest + ".partial"))

    def test_archive_member_cannot_escape(self) -> None:
        with TemporaryDirectory() as directory:
            archive = os.path.join(directory, "models.tar.bz2")
            with tarfile.open(archive, "w:bz2") as tar:
                info = tarfile.TarInfo(name="../escape.txt")
                payload = b"pwned"
                info.size = len(payload)
                tar.addfile(info, io.BytesIO(payload))
            target = os.path.join(directory, "out")
            os.makedirs(target)
            with self.assertRaises(DownloadError):
                _extract(archive, target)
            self.assertFalse(os.path.exists(os.path.join(directory, "escape.txt")))

    def test_extract_leaves_a_complete_directory_alone(self) -> None:
        with TemporaryDirectory() as directory:
            archive = os.path.join(directory, "model.tar.bz2")
            with tarfile.open(archive, "w:bz2") as tar:
                payload = b"tokens"
                info = tarfile.TarInfo(name="model/tokens.txt")
                info.size = len(payload)
                tar.addfile(info, io.BytesIO(payload))
            dest = os.path.join(directory, "out")
            os.makedirs(dest)
            _extract(archive, dest)
            extra = os.path.join(dest, "model", "keep.txt")
            with open(extra, "w", encoding="utf-8") as handle:
                handle.write("keep")
            _extract(archive, dest)
            with open(extra, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "keep")

    def test_ready_names_the_engine_and_starts_cleared(self) -> None:
        with TemporaryDirectory() as directory:
            status = os.path.join(directory, "progress.json")
            mark_ready(directory, status, "pocket")
            self.assertEqual(read_ready(directory), "pocket")
            clear_ready(directory)
            self.assertEqual(read_ready(directory), "")

    def test_a_cached_engine_is_not_downloaded_again(self) -> None:
        with TemporaryDirectory() as directory:
            self.assertFalse(tts_is_cached(directory, "pocket"))
            write_tts_stamp(directory, "pocket")
            os.makedirs(os.path.join(directory, "huggingface", "hub"))
            self.assertTrue(tts_is_cached(directory, "pocket"))
            self.assertFalse(tts_is_cached(directory, "kokoro"))


if __name__ == "__main__":
    unittest.main()
