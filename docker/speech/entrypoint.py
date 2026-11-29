"""Start as root only long enough to hand the volumes to the speech user.

The models volume is created by Docker as root. The downloader has to be able
to write it, and the server runs as uid 10001 with the volume mounted
read-only. When this process is already that user, it execs straight through.
"""

from __future__ import annotations

import os
import sys

SPEECH_UID = 10001
SPEECH_GID = 10001


def _give(path: str) -> None:
    os.makedirs(path, exist_ok=True)
    for root, dirs, files in os.walk(path):
        os.chown(root, SPEECH_UID, SPEECH_GID)
        for name in dirs:
            os.chown(os.path.join(root, name), SPEECH_UID, SPEECH_GID)
        for name in files:
            os.chown(os.path.join(root, name), SPEECH_UID, SPEECH_GID)


def resolve_command(argv: list[str]) -> str:
    """The only programs this container may become.

    Compose starts the server or the downloader. Anything else is refused
    before a process is spawned, so a command override cannot run a shell.
    """
    command = tuple(argv[1:])
    if command == ("python", "server.py"):
        return "server"
    if command == ("python", "download.py"):
        return "download"
    raise SystemExit("entrypoint only runs server.py or download.py")


def _handoff() -> None:
    if os.geteuid() != 0:
        return
    for path in ("/models", "/status"):
        if os.path.isdir(path) or path == "/models":
            try:
                _give(path)
            except OSError:
                # A read-only mount is the server. There is nothing to hand over.
                pass
    os.setgid(SPEECH_GID)
    os.setuid(SPEECH_UID)


def main() -> None:
    which = resolve_command(sys.argv)
    _handoff()
    # Literals, not the request: the two names above are the whole allowlist.
    if which == "server":
        os.execvp("python", ["python", "server.py"])
    if which == "download":
        os.execvp("python", ["python", "download.py"])
    raise SystemExit("entrypoint only runs server.py or download.py")


if __name__ == "__main__":
    main()
