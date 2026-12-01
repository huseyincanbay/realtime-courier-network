from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from enum import Enum

from .api import Account, Api, Sample, Stats
from .scenario import Couriers
from .world import Arrival, Clock, Point, step_towards

RETRY_GAP_S = 0.3
GIVE_UP = {400, 403, 404}
COURIERS_PER_PROCESS = 150


class Phase(Enum):
    IDLE = "idle"
    TO_PICKUP = "to_pickup"
    WAITING = "waiting"
    LOADED = "loaded"
    TO_DROPOFF = "to_dropoff"


@dataclass(frozen=True)
class Job:
    order_id: str
    pickup: Point
    dropoff: Point


@dataclass
class Ledger:
    lag: list[float] = field(default_factory=list)
    accepted: list[str] = field(default_factory=list)
    asked: dict[str, float] = field(default_factory=dict)
    split_keys: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class Shift:
    account: Account
    start: Point
    first_tick_s: float


@dataclass(frozen=True)
class FleetReport:
    samples: dict[str, list[Sample]]
    ticks: int
    ticks_skipped: int


async def place_orders(
    api: Api,
    customers: list[Account],
    schedule: list[Arrival],
    clock: Clock,
    offset_s: float,
    copies: int,
    run_id: str,
    ledger: Ledger,
) -> None:
    delays = [0.0, 0.0, *([RETRY_GAP_S] * copies)][:copies]

    async def send(arrival: Arrival, key: str | None, delay: float) -> str | None:
        await asyncio.sleep(delay)
        token = customers[arrival.customer].token
        return await api.create_order(token, arrival.pickup, arrival.dropoff, key)

    async def place(index: int, arrival: Arrival) -> None:
        key = f"{run_id}-{index}" if copies > 1 else None
        asked = time.time()
        answers = await asyncio.gather(*(send(arrival, key, delay) for delay in delays))
        order_ids = {answer for answer in answers if answer is not None}
        if order_ids:
            ledger.accepted.append(min(order_ids))
            ledger.asked[min(order_ids)] = asked
        if key is not None and len(order_ids) > 1:
            ledger.split_keys.append(key)

    async with asyncio.TaskGroup() as group:
        for index, arrival in enumerate(schedule):
            due = offset_s + arrival.at_s
            await clock.sleep_until(due)
            ledger.lag.append(clock.now() - due)
            group.create_task(place(index, arrival))


async def find_job(api: Api, account: Account) -> Job | None:
    for order in await api.my_orders(account.token):
        if order["status"] == "assigned":
            return Job(
                order_id=order["id"],
                pickup=Point(order["pickupLat"], order["pickupLng"]),
                dropoff=Point(order["dropoffLat"], order["dropoffLng"]),
            )
    return None


async def drive(
    api: Api, shift: Shift, config: Couriers, clock: Clock, until_s: float
) -> tuple[int, int]:
    account = shift.account
    position = shift.start
    phase = Phase.IDLE
    job: Job | None = None
    ready_at = 0.0
    reach_m = config.speed_mps * config.tick_s
    tick_at = shift.first_tick_s
    ticks = 0
    skipped = 0

    async def advance(status: str, then: Phase) -> Phase:
        assert job is not None
        code = await api.set_status(account.token, job.order_id, status)
        if code == 200:
            return then
        if code in GIVE_UP:
            return Phase.IDLE
        return phase

    while tick_at < until_s:
        await clock.sleep_until(tick_at)
        await api.report_location(account.token, position)
        if phase is Phase.IDLE:
            job = await find_job(api, account)
            if job is not None:
                phase = Phase.TO_PICKUP
        elif job is not None and phase is Phase.TO_PICKUP:
            position = step_towards(position, job.pickup, reach_m)
            if position == job.pickup:
                phase = Phase.WAITING
                ready_at = clock.now() + config.pickup_wait_s
        elif job is not None and phase is Phase.WAITING and clock.now() >= ready_at:
            phase = await advance("picked_up", Phase.LOADED)
        elif job is not None and phase is Phase.TO_DROPOFF:
            position = step_towards(position, job.dropoff, reach_m)
            if position == job.dropoff:
                phase = await advance("delivered", Phase.IDLE)
        if job is not None and phase is Phase.LOADED:
            phase = await advance("in_transit", Phase.TO_DROPOFF)
        ticks += 1
        tick_at += config.tick_s
        behind = int((clock.now() - tick_at) / config.tick_s)
        if behind > 0:
            skipped += behind
            tick_at += behind * config.tick_s
    return ticks, skipped


async def drive_all(
    base_url: str, shifts: list[Shift], config: Couriers, zero: float, until_s: float
) -> FleetReport:
    stats = Stats()
    api = Api(base_url, stats)
    clock = Clock(zero)
    try:
        counts = await asyncio.gather(
            *(drive(api, shift, config, clock, until_s) for shift in shifts)
        )
    finally:
        await api.close()
    return FleetReport(
        samples=stats.samples,
        ticks=sum(ticks for ticks, _ in counts),
        ticks_skipped=sum(skipped for _, skipped in counts),
    )


def drive_fleet(
    base_url: str, shifts: list[Shift], config: Couriers, zero: float, until_s: float
) -> FleetReport:
    return asyncio.run(drive_all(base_url, shifts, config, zero, until_s))
