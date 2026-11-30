"""In-process pub/sub for Server-Sent Events. One bounded queue per client;
a slow client drops its oldest events instead of stalling everyone."""

from __future__ import annotations

import asyncio
import json


class Broker:
    def __init__(self, maxsize: int = 500):
        self.clients: set[asyncio.Queue] = set()
        self.maxsize = maxsize

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(self.maxsize)
        self.clients.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.clients.discard(q)

    def publish(self, msg: dict) -> None:
        data = json.dumps(msg, separators=(",", ":"))
        for q in list(self.clients):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            q.put_nowait(data)
