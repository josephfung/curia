"""Download progress, written by the downloader and read by the server.

The speech process mounts this file read-only. It serves the same document on
/health until the models are loaded, so Setup and /api/health can show the
download without waiting for it to finish.
"""

from __future__ import annotations

import json
import os
from typing import Any


def write_progress(path: str, payload: dict[str, Any]) -> None:
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(temporary, path)


def read_progress(path: str) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as handle:
            loaded = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {"ready": False, "phase": "starting"}
    if not isinstance(loaded, dict):
        return {"ready": False, "phase": "starting"}
    return loaded
