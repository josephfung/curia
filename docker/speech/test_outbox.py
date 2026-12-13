"""The STT socket drops the worker's last events once the client has hung up (#2966)."""

from __future__ import annotations

import asyncio
import unittest
from typing import Any

from outbox import forward_events


class Hangup(Exception):
    pass


class FakeSocket:
    def __init__(self) -> None:
        self.gone = False
        self.sent: list[dict[str, Any]] = []
        self.attempts: list[dict[str, Any]] = []
        self.failure: Exception | None = None

    async def send(self, event: dict[str, Any]) -> None:
        self.attempts.append(event)
        if self.failure is not None:
            raise self.failure
        self.sent.append(event)


def run(socket: FakeSocket, events: list[dict[str, Any]]) -> None:
    async def main() -> None:
        outgoing: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        for event in [*events, None]:
            outgoing.put_nowait(event)
        await forward_events(outgoing, socket.send, lambda: socket.gone, Hangup)

    asyncio.run(main())


TAIL = [{"type": "Results", "is_final": True}, {"type": "Closed"}]


class ForwardEventsTests(unittest.TestCase):
    def test_sends_every_event_while_the_client_is_connected(self) -> None:
        socket = FakeSocket()
        run(socket, TAIL)
        self.assertEqual(socket.sent, TAIL)

    def test_drops_pending_events_after_the_client_disconnects(self) -> None:
        # The worker's flush lands after the receive loop saw the disconnect.
        socket = FakeSocket()
        socket.gone = True
        run(socket, TAIL)
        self.assertEqual(socket.attempts, [])

    def test_a_hangup_mid_send_ends_quietly(self) -> None:
        # The client closed before the receive loop noticed, so the send itself fails.
        socket = FakeSocket()
        socket.failure = Hangup()
        run(socket, TAIL)
        # Only the first send is attempted: `continue` instead of `return` would try Closed too.
        self.assertEqual(socket.attempts, TAIL[:1])

    def test_a_send_failure_on_an_open_socket_propagates(self) -> None:
        socket = FakeSocket()
        socket.failure = RuntimeError("encoder broke")
        with self.assertRaises(RuntimeError):
            run(socket, TAIL)


if __name__ == "__main__":
    unittest.main()
