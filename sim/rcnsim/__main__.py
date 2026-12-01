from __future__ import annotations

import asyncio
import math
import os
import random
import secrets
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict
from datetime import UTC, datetime
from itertools import pairwise
from multiprocessing import get_context
from pathlib import Path

import asyncpg
import httpx

from .agents import (
    COURIERS_PER_PROCESS,
    FleetReport,
    Ledger,
    Shift,
    drive_fleet,
    place_orders,
)
from .api import Account, Api, Stats
from .broker import Broker
from .faults import Docker, FaultEvent, inject
from .figure import draw
from .measure import measure
from .pushes import Inbox, close_sockets, open_sockets
from .report import headline, table, write
from .scenario import Scenario, load
from .world import Clock, Point, arrivals, courier_starts

SERVICES = {
    "gateway": 4000,
    "auth": 3001,
    "orders": 3002,
    "location": 3003,
    "realtime": 3004,
    "dispatch": 3005,
}
WATCHED = (*SERVICES, "postgres", "redis", "rabbitmq", "sim")
DISPATCH_REACH_M = 15000
SETTLE_S = 4.0
ENROLL_AT_ONCE = 16
RESULTS = Path(os.environ.get("RESULTS_DIR", "/results"))


async def wait_until_ready(seconds: float) -> None:
    deadline = time.monotonic() + seconds
    async with httpx.AsyncClient(timeout=httpx.Timeout(2.0)) as http:
        while True:
            try:
                answers = await asyncio.gather(
                    *(
                        http.get(f"http://{name}:{port}/api/v1/health/readiness")
                        for name, port in SERVICES.items()
                    )
                )
                if all(a.status_code == 200 and a.json()["status"] == "ok" for a in answers):
                    return
            except httpx.HTTPError:
                pass
            if time.monotonic() > deadline:
                raise SystemExit("services did not become ready")
            await asyncio.sleep(1.0)


async def enroll(api: Api, run_id: str, role: str, count: int, password: str) -> list[Account]:
    gate = asyncio.Semaphore(ENROLL_AT_ONCE)

    async def one(n: int) -> Account | None:
        async with gate:
            return await api.register(f"sim-{run_id}-{role}-{n}@rcn.dev", password, role)

    accounts = await asyncio.gather(*(one(n) for n in range(count)))
    if any(account is None for account in accounts):
        raise SystemExit(f"could not register every {role}")
    return [account for account in accounts if account is not None]


async def cpu_by_step(docker: Docker, clock: Clock, edges: list[float]) -> list[dict[str, float]]:
    readings: list[tuple[float, list[float]]] = []
    for edge in edges:
        await clock.sleep_until(edge)
        used = await asyncio.gather(*(docker.cpu_seconds(name) for name in WATCHED))
        readings.append((clock.now(), used))
    return [
        {
            name: round(max(after - before, 0.0) / (ended - began), 2)
            for name, before, after in zip(WATCHED, first, second)
        }
        for (began, first), (ended, second) in pairwise(readings)
    ]


async def run_fleet(
    pool: ProcessPoolExecutor, shifts: list[Shift], scenario: Scenario, zero: float, until_s: float
) -> FleetReport:
    return await asyncio.get_running_loop().run_in_executor(
        pool, drive_fleet, os.environ["GATEWAY_URL"], shifts, scenario.couriers, zero, until_s
    )


async def run(scenario: Scenario) -> int:
    rng = random.Random(scenario.seed)
    schedule = arrivals(scenario, rng)
    starts = courier_starts(scenario, rng)
    await wait_until_ready(90.0)

    stats = Stats()
    api = Api(os.environ["GATEWAY_URL"], stats)
    docker = Docker(os.environ.get("DOCKER_SOCKET", "/var/run/docker.sock"))
    broker = Broker(
        os.environ["BROKER_API"], os.environ["BROKER_USER"], os.environ["BROKER_PASSWORD"]
    )
    database = await asyncpg.connect(
        host=os.environ["DB_HOST"],
        port=int(os.environ["DB_PORT"]),
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        database=os.environ["DB_NAME"],
    )
    inbox = Inbox()
    sockets: list[asyncio.Task[None]] = []
    try:
        for name in SERVICES:
            running = await docker.replicas(name)
            expected = scenario.replicas.get(name, 1)
            if running != expected:
                raise SystemExit(
                    f"{name} runs {running} replicas, this scenario expects {expected}"
                )

        run_id = secrets.token_hex(4)
        password = secrets.token_urlsafe(18)
        customers = await enroll(api, run_id, "customer", scenario.customers, password)
        couriers = await enroll(api, run_id, "courier", scenario.couriers.count, password)

        centre = Point(scenario.region.lat, scenario.region.lng)
        present = await api.couriers_near(customers[0].token, centre, DISPATCH_REACH_M)
        if present:
            raise SystemExit(f"{present} couriers are already online around this region")

        sockets = await open_sockets(os.environ["REALTIME_URL"], customers, inbox, 10.0)
        if inbox.connected != len(customers):
            raise SystemExit(f"{inbox.connected} of {len(customers)} sockets connected")

        await broker.tap()
        started_at = datetime.now(UTC).isoformat(timespec="seconds")
        database_zero = await database.fetchval("SELECT extract(epoch FROM now())::float8")
        clock = Clock()
        ledger = Ledger()
        fault_events: list[FaultEvent] = []
        offset = scenario.warmup_s
        end = offset + scenario.duration_s + scenario.drain_s
        spacing = scenario.couriers.tick_s / scenario.couriers.count
        shifts = [
            Shift(account, start, index * spacing)
            for index, (account, start) in enumerate(zip(couriers, starts))
        ]
        processes = math.ceil(len(shifts) / COURIERS_PER_PROCESS)
        edges = [offset]
        for step in scenario.demand:
            edges.append(edges[-1] + step.for_s)

        with ProcessPoolExecutor(processes, mp_context=get_context("spawn")) as pool:
            async with asyncio.TaskGroup() as group:
                fleets = [
                    group.create_task(
                        run_fleet(pool, shifts[n::processes], scenario, clock.zero, end)
                    )
                    for n in range(processes)
                ]
                group.create_task(
                    place_orders(
                        api, customers, schedule, clock, offset, scenario.copies, run_id, ledger
                    )
                )
                group.create_task(inject(docker, scenario.faults, clock, offset, fault_events))
                usage = group.create_task(cpu_by_step(docker, clock, edges))
        reports = [fleet.result() for fleet in fleets]
        for report in reports:
            stats.merge(report.samples)
        fleet_counts = {
            "courier_processes": processes,
            "courier_ticks": sum(report.ticks for report in reports),
            "courier_ticks_skipped": sum(report.ticks_skipped for report in reports),
        }
        await asyncio.sleep(SETTLE_S)
        delivered = await broker.drain()

        demand_zero = clock.wall_zero + offset
        summary, rows = await measure(
            database,
            scenario,
            stats,
            [account.id for account in customers],
            ledger,
            inbox,
            fleet_counts,
            usage.result(),
            fault_events,
            delivered,
            database_zero,
            demand_zero,
        )
        summary = {
            "scenario": asdict(scenario),
            "run": {
                "started_at": started_at,
                "commit": os.environ.get("GIT_COMMIT", "unknown"),
                "host": await docker.host(),
            },
            **summary,
        }
    finally:
        await close_sockets(sockets)
        await broker.untap()
        await broker.close()
        await database.close()
        await docker.close()
        await api.close()

    write(RESULTS / scenario.name, summary, rows, demand_zero)
    print(headline(summary))
    return 0 if summary["passed"] else 1


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python -m rcnsim <scenario.toml | table | figure>")
        return 2
    if sys.argv[1] == "table":
        print(table(RESULTS, Path("scenarios")))
        return 0
    if sys.argv[1] == "figure":
        for path in draw(RESULTS):
            print(f"wrote {path.name}")
        return 0
    return asyncio.run(run(load(Path(sys.argv[1]))))


if __name__ == "__main__":
    sys.exit(main())
