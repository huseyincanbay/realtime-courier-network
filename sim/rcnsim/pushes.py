from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass, field

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from .api import Account

NAMESPACE = "/ws"
JOIN = f"40{NAMESPACE},"
EVENT = f"42{NAMESPACE},"
PING = "2"
PONG = "3"
RECONNECT_S = 0.5


@dataclass(frozen=True)
class Push:
    at: float
    event: str
    order_id: str
    status: str | None


@dataclass
class Inbox:
    pushes: list[Push] = field(default_factory=list)
    connected: int = 0
    reconnects: int = 0


async def follow(url: str, account: Account, inbox: Inbox, ready: asyncio.Event) -> None:
    async with connect(f"{url}/socket.io/?EIO=4&transport=websocket") as socket:
        await socket.send(JOIN + json.dumps({"token": account.token}))
        async for frame in socket:
            if not isinstance(frame, str):
                continue
            if frame == PING:
                await socket.send(PONG)
            elif frame.startswith(EVENT):
                name, body = json.loads(frame[len(EVENT) :])
                if name == "connected":
                    ready.set()
                elif "orderId" in body:
                    order_id = body["orderId"]
                    inbox.pushes.append(Push(time.time(), name, order_id, body.get("newStatus")))
                    if name == "order:created":
                        ask = ["subscribe:order", {"orderId": order_id}]
                        await socket.send(EVENT + json.dumps(ask))


async def listen(url: str, account: Account, inbox: Inbox, ready: asyncio.Event) -> None:
    while True:
        try:
            await follow(url, account, inbox, ready)
        except (OSError, WebSocketException):
            pass
        inbox.reconnects += 1
        await asyncio.sleep(RECONNECT_S)


async def open_sockets(
    url: str, customers: list[Account], inbox: Inbox, seconds: float
) -> list[asyncio.Task[None]]:
    signals = [asyncio.Event() for _ in customers]
    tasks = [
        asyncio.create_task(listen(url, customer, inbox, ready))
        for customer, ready in zip(customers, signals)
    ]
    try:
        async with asyncio.timeout(seconds):
            await asyncio.gather(*(ready.wait() for ready in signals))
    except TimeoutError:
        pass
    inbox.connected = sum(ready.is_set() for ready in signals)
    return tasks


async def close_sockets(tasks: list[asyncio.Task[None]]) -> None:
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
