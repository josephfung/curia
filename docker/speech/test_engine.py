"""The downloader and the server share one spelling of SPEECH_TTS."""

from __future__ import annotations

import threading
import unittest

from engine import or_fallback, tts_engine


class EngineNameTests(unittest.TestCase):
    def test_folds_case_and_space(self) -> None:
        self.assertEqual(tts_engine("Pocket"), "pocket")
        self.assertEqual(tts_engine("kokoro "), "kokoro")

    def test_unknown_is_pocket(self) -> None:
        self.assertEqual(tts_engine("nope"), "pocket")
        self.assertEqual(tts_engine("  "), "pocket")


class ParakeetWaitTests(unittest.TestCase):
    def test_a_busy_semaphore_keeps_the_fallback(self) -> None:
        semaphore = threading.Semaphore(1)
        self.assertTrue(semaphore.acquire(timeout=1))
        try:
            text = or_fallback(semaphore, 0.05, lambda: "second", "first")
        finally:
            semaphore.release()
        self.assertEqual(text, "first")

    def test_a_free_semaphore_runs_the_decode_and_releases(self) -> None:
        semaphore = threading.Semaphore(1)
        self.assertEqual(or_fallback(semaphore, 0.05, lambda: "second", "first"), "second")
        self.assertTrue(semaphore.acquire(timeout=0.2))
