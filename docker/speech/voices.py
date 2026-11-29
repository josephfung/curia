"""Voice names the speech service will speak.

A request carries a name, never a path or a URL. A catalog name is spoken by
Pocket itself. Anything else must be a regular wav file whose basename is the
name, inside the models volume. Symlinks are rejected so a name cannot point
outside that directory.
"""

from __future__ import annotations

import re
from pathlib import Path

# Licence-safe catalog voices, plus the two non-commercial ones (cosette, jean).
# The picker only offers the curated six. Naming cosette or jean is an operator
# override; the licence is then theirs to check. Voice cloning is not offered.
POCKET_CATALOG = frozenset({
    "alba",
    "anna",
    "azelma",
    "bill_boerst",
    "caro_davy",
    "charles",
    "cosette",
    "eponine",
    "eve",
    "fantine",
    "george",
    "jane",
    "javert",
    "jean",
    "marius",
    "mary",
    "michael",
    "paul",
    "peter_yearsley",
    "stuart_bell",
    "vera",
})

# Prefetched on install. The picker shows these, with alba preselected.
CURATED_VOICES = ("alba", "eve", "michael", "george", "jane", "caro_davy")

_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class UnknownVoice(ValueError):
    """The requested voice is not a catalog name or an installed file."""


def resolve_voice(name: str, voices_dir: Path) -> str:
    """Return a catalog name, or the absolute path of an installed wav."""
    if not isinstance(name, str) or _NAME.fullmatch(name) is None:
        raise UnknownVoice("unknown voice")
    if name in POCKET_CATALOG:
        return name
    candidate = voices_dir / f"{name}.wav"
    if candidate.is_symlink():
        raise UnknownVoice("unknown voice")
    root = voices_dir.resolve()
    resolved = candidate.resolve()
    if not resolved.is_relative_to(root) or not resolved.is_file():
        raise UnknownVoice("unknown voice")
    return str(resolved)
