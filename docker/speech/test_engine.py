"""The downloader and the server share one spelling of SPEECH_TTS."""

from __future__ import annotations

import threading
import unittest

from engine import or_fallback, tts_engine, tts_threads
from limits import MAX_TTS_THREADS, TTS_THREADS


class EngineNameTests(unittest.TestCase):
    def test_folds_case_and_space(self) -> None:
        self.assertEqual(tts_engine("Pocket"), "pocket")
        self.assertEqual(tts_engine("kokoro "), "kokoro")

    def test_unknown_is_pocket(self) -> None:
        self.assertEqual(tts_engine("nope"), "pocket")
        self.assertEqual(tts_engine("  "), "pocket")


class TtsThreadsTests(unittest.TestCase):
    def test_unset_or_blank_is_the_default(self) -> None:
        self.assertEqual(tts_threads(""), TTS_THREADS)
        self.assertEqual(tts_threads("  "), TTS_THREADS)

    def test_reads_a_count_in_range(self) -> None:
        self.assertEqual(tts_threads(" 2 "), 2)
        self.assertEqual(tts_threads(str(MAX_TTS_THREADS)), MAX_TTS_THREADS)

    def test_anything_else_is_the_default(self) -> None:
        for raw in ("0", str(MAX_TTS_THREADS + 1), "-1", "1.5", "two", "²"):
            with self.subTest(raw=raw):
                self.assertEqual(tts_threads(raw), TTS_THREADS)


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
