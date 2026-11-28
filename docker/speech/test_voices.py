"""A voice request is a name. It is never a path."""

from __future__ import annotations

import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from voices import UnknownVoice, resolve_voice


class VoiceTests(unittest.TestCase):
    def test_catalog_name(self) -> None:
        with TemporaryDirectory() as directory:
            self.assertEqual(resolve_voice("alba", Path(directory)), "alba")

    def test_rejects_a_path(self) -> None:
        with TemporaryDirectory() as directory:
            for name in ("../etc/passwd", "/etc/passwd", "a/b", "alba.wav", "..", "a b"):
                with self.assertRaises(UnknownVoice):
                    resolve_voice(name, Path(directory))

    def test_installed_file(self) -> None:
        with TemporaryDirectory() as directory:
            wav = Path(directory) / "custom.wav"
            wav.write_bytes(b"RIFF")
            self.assertEqual(resolve_voice("custom", Path(directory)), str(wav.resolve()))

    def test_rejects_a_symlink(self) -> None:
        with TemporaryDirectory() as directory:
            outside = Path(directory) / "outside"
            outside.write_bytes(b"secret")
            link = Path(directory) / "voices"
            link.mkdir()
            os.symlink(outside, link / "alias.wav")
            with self.assertRaises(UnknownVoice):
                resolve_voice("alias", link)


if __name__ == "__main__":
    unittest.main()
