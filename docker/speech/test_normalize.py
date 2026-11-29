"""Spoken-text normalization edge cases."""

from __future__ import annotations

import unittest

from normalize import normalize


class YearTests(unittest.TestCase):
    def test_standalone_year_is_read_as_a_year(self) -> None:
        self.assertEqual(normalize("In 2026."), "In twenty twenty-six.")

    def test_decimal_is_not_read_as_a_year(self) -> None:
        self.assertEqual(normalize("The reading is 2026.5."), "The reading is two thousand twenty-six point five.")

    def test_decimal_part_is_not_read_as_a_year(self) -> None:
        self.assertNotIn("twenty twenty", normalize("It was 0.2026 of the total."))


if __name__ == "__main__":
    unittest.main()
