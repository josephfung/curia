"""Forward the STT worker's events to its socket until the client hangs up."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any


async def forward_events(
    outgoing: asyncio.Queue[dict[str, Any] | None],
    send: Callable[[dict[str, Any]], Awaitable[None]],
    client_gone: Callable[[], bool],
    hangup: type[Exception],
) -> None:
    """Send each queued event until the None end marker.

    After a disconnect the socket joins the worker, which flushes its last events
    into the queue. A late transcript for a closed session has no reader, so once
    the client is gone those events are dropped (#2966). A send that fails while
    the socket is still open is a real failure and propagates.
    """
    while True:
        event = await outgoing.get()
        if event is None:
            return
        if client_gone():
            continue
        try:
            await send(event)
        except hangup:
            # The client hung up mid-send, before the receive loop saw the disconnect.
            return
