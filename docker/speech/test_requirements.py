"""The image can serve /stt, the WebSocket every live call streams through.

uvicorn serves WebSockets only when a WebSocket library is installed. Without
one it answers the upgrade with 404 and logs "No supported WebSocket library
detected", so every call fails to connect while /tts and /stt/batch (plain HTTP)
still work. That shipped once: the spike installed uvicorn[standard], and this
image pinned bare uvicorn (#2470).

These tests run on CI's plain python3, without the requirements installed, so
they check the pins, not the environment. The Dockerfile asserts the installed
image separately.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

REQUIREMENTS = Path(__file__).with_name("requirements.txt")
SERVER = Path(__file__).with_name("server.py")


def pinned_packages() -> dict[str, str]:
    """Package name (lower case, extras kept) -> the pinned version."""
    pins: dict[str, str] = {}
    for raw in REQUIREMENTS.read_text().splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        match = re.fullmatch(r"([A-Za-z0-9_.\-]+(?:\[[^\]]+\])?)==([^\s;]+)", line)
        if match is None:
            raise AssertionError(f"requirements.txt line is not an exact pin: {raw!r}")
        pins[match.group(1).lower()] = match.group(2)
    return pins


class RequirementsTests(unittest.TestCase):
    def test_server_defines_a_websocket_route(self) -> None:
        # Guards the premise: if /stt stops being a WebSocket, this file's other
        # test can go too.
        self.assertIn('@app.websocket("/stt")', SERVER.read_text())

    def test_a_websocket_implementation_is_pinned(self) -> None:
        pins = pinned_packages()
        has_ws = (
            "websockets" in pins
            or "wsproto" in pins
            or any(name.startswith("uvicorn[") and "standard" in name for name in pins)
        )
        self.assertTrue(
            has_ws,
            "uvicorn needs websockets or wsproto to serve /stt; pin one in requirements.txt",
        )

    def test_torch_is_the_cpu_build(self) -> None:
        # The PyPI torch for linux x86_64 is the CUDA build: ~4GB of nvidia-* and
        # triton in an image that only runs on CPU. The Dockerfile installs this pin
        # from PyTorch's CPU index and asserts no CUDA package got in.
        pins = pinned_packages()
        self.assertIn("torch", pins, "pin torch explicitly so pocket-tts doesn't pull the CUDA build")
        self.assertTrue(pins["torch"].endswith("+cpu"), f"torch=={pins['torch']} is not the CPU build")

    def test_every_line_is_an_exact_pin(self) -> None:
        # The file says "Pinned." Keep it true, so the image is reproducible.
        self.assertTrue(pinned_packages())


if __name__ == "__main__":
    unittest.main()
