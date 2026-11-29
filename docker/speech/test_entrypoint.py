"""The entrypoint may become the server or the downloader, and nothing else."""

from __future__ import annotations

import unittest

from entrypoint import resolve_command


class EntrypointTests(unittest.TestCase):
    def test_server_and_downloader(self) -> None:
        self.assertEqual(resolve_command(["entrypoint.py", "python", "server.py"]), "server")
        self.assertEqual(resolve_command(["entrypoint.py", "python", "download.py"]), "download")

    def test_refuses_any_other_command(self) -> None:
        for argv in (
            ["entrypoint.py"],
            ["entrypoint.py", "python"],
            ["entrypoint.py", "python", "server.py", "--help"],
            ["entrypoint.py", "python", "-c", "import os"],
            ["entrypoint.py", "sh", "-c", "id"],
            ["entrypoint.py", "/bin/sh"],
        ):
            with self.assertRaises(SystemExit):
                resolve_command(argv)


if __name__ == "__main__":
    unittest.main()
