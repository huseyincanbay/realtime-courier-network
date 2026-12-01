# realtime-courier-network

Event-driven backend for on-demand courier dispatch - six NestJS services that
carry an order from *placed* to *assigned and tracked live*, and the
distributed-systems plumbing that makes that reliable.

**Stack** — TypeScript · NestJS · PostgreSQL / PostGIS · Redis · RabbitMQ · gRPC · WebSocket · Docker · Python (load simulator)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="sim/results/overview-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="sim/results/overview-light.svg">
  <img src="sim/results/overview-light.svg" width="840" alt="Headline results of the load simulation: orders simulated, orders assigned to two couriers, orders lost in an outage, and the p95 time to assign after each fix. The table under Load simulation has every figure.">
</picture>

Every figure above comes out of the [load simulator](#load-simulation);
`pnpm sim figure` redraws it from `sim/results`.

**What it demonstrates**

- **Transactional outbox** — the order row and its event commit together, or not at all
- **Distributed Redis lock** — a courier goes to exactly one order
- **Broker-driven retry** — delayed retries with no in-process timer
- **Hand-rolled circuit breaker** — no library; fails fast when a dependency is down
- **Saga compensation** — a cancel releases the courier as a forward action
- **CQRS read-model projection** — each service owns its table, updated from events
- **PostGIS geospatial search** — nearest online courier over a spatial index
- **WebSocket handshake auth + idempotent writes**

## Architecture

```mermaid
graph TB
    Client["Client"]
    GW["gateway :4000"]

    subgraph Services
        Auth["auth :3001"]
        Orders["orders :3002"]
        Loc["location :3003"]
        Dispatch["dispatch :3005<br/>worker"]
        RT["realtime :3004<br/>WebSocket"]
    end

    MQ[("RabbitMQ")]

    Client --> GW
    Client <--> RT
    GW --> Auth
    GW --> Orders
    GW --> Loc
    GW -. gRPC .-> Auth
    RT -. gRPC .-> Auth
    Dispatch -. gRPC .-> Loc
    Orders -- outbox --> MQ
    Loc -- outbox --> MQ
    Dispatch -- outbox --> MQ
    MQ --> Dispatch
    MQ --> Orders
    MQ --> RT
```

Solid lines are HTTP, dotted lines gRPC, and everything through RabbitMQ is an
event. Postgres (with PostGIS) is the source of truth, one schema per service;
Redis holds the token cache, idempotency keys, the courier lock and courier
presence.

| Service | Port | Role |
|---|---|---|
| gateway | 4000 | Single entry point. Validates the JWT (cached in Redis, behind a circuit breaker), enforces idempotency on writes, proxies to the rest. |
| auth | 3001, gRPC 50052 | Register / login / logout, JWT issuance, a Redis token blocklist and per-account login lockout. Validates tokens for the others over gRPC. |
| orders | 3002 | Order lifecycle and its state machine. Publishes events through an outbox and projects dispatch's outcome back onto its own table. |
| location | 3003, gRPC 50051 | Each courier's current position in a PostGIS `geography` column. Answers "who is near this point" over gRPC. |
| dispatch | 3005 | A worker, not an API. Locks the nearest online courier and assigns it; retries through the broker when nobody is around and gives up after three attempts. Frees the courier on delivery or cancel. |
| realtime | 3004 | The WebSocket layer. Authenticates on the handshake, then pushes order and courier updates to whoever is watching the order. |

Three shared packages back them: `types` (event contracts and the RabbitMQ
topology, so a wrong routing key or payload field is a compile error rather than
a silently dropped message), `runtime` (config, logging, the circuit breaker,
production guards) and `events` (the RabbitMQ wrapper and the outbox).

## What happens when an order is placed

```mermaid
sequenceDiagram
    actor C as Customer
    participant G as Gateway
    participant O as Orders
    participant MQ as RabbitMQ
    participant D as Dispatch
    participant L as Location
    participant RT as Realtime

    C->>G: POST /orders (JWT)
    Note over G: token validated via auth over gRPC —<br/>cached in Redis, behind a circuit breaker
    G->>O: create order
    Note over O: order row + order.created<br/>in one transaction (outbox)
    O-)MQ: order.created
    MQ-)D: order.created
    D->>L: couriers near pickup? (gRPC)
    L-->>D: candidates, nearest first
    alt a courier is free
        Note over D: claim it — Redis SET NX lock,<br/>guarded by unique indexes in Postgres
        D-)MQ: order.assigned
        MQ-)O: order.assigned (read-model update)
        MQ-)RT: order.assigned
        RT--)C: assigned
        loop while en route
            L-)MQ: courier.location
            MQ-)RT: courier.location
            RT--)C: live position
        end
    else nobody nearby
        D-)MQ: retry queue — 30s TTL, dead-letters back
        Note over D,MQ: no in-process timer — the delay lives in the broker,<br/>and a courier released sooner takes the order at once
        D-)MQ: order.dispatch.failed (after 3 attempts)
    end
```

## Key engineering decisions

**Outbox over dual-write.** The database and the broker cannot be committed to
atomically, so the event goes into the same transaction as the state change. A
separate publisher ships it and marks it sent only once the broker confirms.
The commit itself wakes the publisher, so an event reaches the broker within
milliseconds; a one-second sweep picks up whatever a crash or a broker outage
left behind. Each publisher claims its rows with `FOR UPDATE SKIP LOCKED`, so
several copies of a service never ship the same row twice.

**Idempotent consumers over exactly-once delivery.** The outbox delivers at
least once, so consumers take a repeat safely: dispatch skips an attempt it has
already logged, and orders applies a dispatch outcome with an update that only
moves an order out of `pending`. When two workers take the same event at the
same moment, a unique index on order and attempt lets one outcome in; the other
worker gives back the courier it had claimed.

**The lock is the shortcut, the database is the guarantee.** A Redis lock
claims a courier in one round trip, but Redis can come back from a crash with
nothing in it. A second unique index allows one open order per courier, so an
assignment the lock should have stopped is refused by Postgres, and dispatch
rebuilds the lock from the row that refused it.

**A broker-driven retry over an in-process scheduler.** Delayed retries wait in
a consumer-less queue whose message TTL dead-letters them back to the working
queue: durable across restarts, with no `setTimeout` to lose. The retry is
written through the outbox together with the attempt it follows, so the two
cannot come apart. A waiting order is also parked in a Redis list, and a
courier released before the delay is up takes the oldest one at once; the
attempt number keeps the delayed message from acting on it a second time.

**A hand-rolled circuit breaker over a library.** Under a hundred lines with no
dependency, around every gRPC call. Five failures open it and it fails fast for
thirty seconds; then one success closes it and one failure opens it again.
Redis gets the same treatment on the request path: the gateway and auth send
commands without an offline queue, so an outage is an immediate refusal
instead of a held request. A token that cannot be checked is answered 503,
not 401; a bad one is still 401. The consumers do the opposite and wait for
Redis, because a message that fails is dead-lettered.

**A gateway with no state of its own.** The rate-limit counter, the token cache
and the idempotency records all live in Redis, so every gateway copy sees the
same ones. The gateway looks up every address behind a service name and
rotates requests across them, skipping a copy that refuses a connection; the
gRPC clients use round-robin for the same reason.

**A pessimistic row lock over optimistic versioning.** A status transition reads
its order `FOR UPDATE` inside the transaction, so two concurrent updates
serialize instead of racing, with no version-conflict error for the caller.

Also in place: a request id carried from the gateway into the logs of every
service it calls, idempotency keyed by user and route, and production guards
that refuse to boot on a dev secret and force schema auto-sync off.

## Running it

Node 22 and pnpm, plus Docker for the infrastructure.

```
cp .env.example .env
pnpm install
pnpm start:infra      # Postgres, Redis, RabbitMQ
pnpm dev              # all six services with live reload
```

There is nothing to set up by hand: services create their tables on first boot
(schema sync is on in development, forced off in production) and RabbitMQ loads
its whole topology from a definitions file.

Once the services are up, seed from another terminal:

```
pnpm seed
```

It puts five online couriers near the demo pickup and gives them logins,
`courier1@rcn.dev` to `courier5@rcn.dev`, plus `admin@rcn.dev`, all with the
password `demo-password`. Without it an order finds nobody and ends as
`dispatch_failed`.

Or run everything in Docker, with no local Node:

```
docker compose up --build
```

The gateway is on the same `:4000`; seed it with `bash scripts/seed.sh`.

## API by example

Through the gateway. The full set, with tokens chained between requests, is in
the [Postman collection](postman/realtime-courier-network.postman_collection.json).

**Register** — `POST /api/v1/auth/register` returns `201` and an `accessToken`:

```json
{ "email": "customer@example.com", "password": "demo-password", "role": "customer" }
```

**Place an order** — `POST /api/v1/orders` with that token. It comes back `201`
with `"status": "pending"` and no courier yet:

```json
{
  "pickupLat": 41.037,
  "pickupLng": 28.985,
  "dropoffLat": 40.99,
  "dropoffLng": 29.027,
  "priority": "normal"
}
```

**Follow it** — `GET /api/v1/orders/{id}`. A moment later it reads
`"status": "assigned"` with `"courierId": "a0000000-…-03"`: dispatch found the
nearest online courier, locked it, and the assignment propagated back onto the
order's own record. With nobody in range (try a pickup at `10.0, 10.0`) it reads
`dispatch_failed` instead, about a minute and three attempts later.

**Deliver it** — only the courier an order went to can advance it, and the seed
gave that courier a login: an id ending in `03` is `courier3@rcn.dev`. Log in
with `POST /api/v1/auth/login`, then send `PATCH /api/v1/orders/{id}/status`
with the courier's token, once each for `picked_up`, `in_transit` and
`delivered`:

```json
{ "status": "picked_up" }
```

On `delivered`, dispatch releases its lock and the courier is free for the next
order. A customer token gets `403` here.

## Watching it live

The realtime service speaks Socket.IO on port 3004, namespace `/ws`. It reads
the bearer token from the handshake (`auth.token`) and refuses the connection
without a valid one. From then on it pushes:

| Event | When | Goes to |
|---|---|---|
| `order:created` | an order is placed | the customer |
| `order:assigned` | dispatch locks a courier | the order's room |
| `courier:location` | the assigned courier reports a position | the order's room |
| `order:status` | the courier advances the order | the order's room |
| `order:cancelled`, `order:dispatch_failed` | the order ends without a delivery | the order's room |

A socket joins an order's room by emitting `subscribe:order` with
`{ "orderId": "…" }`; only that order's customer and courier (or an admin) are
let in.

To watch it without writing a client, leave this running in a second terminal
and work through the calls above:

```
pnpm track customer@example.com demo-password
```

It logs in, connects, subscribes to each order as it appears, and prints
whatever arrives:

```
21:11:09 order:created {"orderId":"2222…","status":"pending"}
21:11:09 subscribed {"orderId":"2222…"}
21:11:11 order:assigned {"orderId":"2222…","courierId":"a0000000-…-03","etaMinutes":1}
21:11:14 courier:location {"courierId":"a0000000-…-03","lat":41.0381,"lng":28.9831}
21:11:15 order:status {"orderId":"2222…","newStatus":"picked_up"}
```

`courier:location` appears once the assigned courier reports a position with
`POST /api/v1/location/update`. A seeded courier that does so is no longer
pinned as online and ages out like a real one until the next `pnpm seed`.

## Load simulation

`sim/` holds a Python simulator that drives the Docker stack through the
gateway like any other client: seeded demand on an open-loop schedule, courier
agents that report positions and deliver, a socket per customer that listens
for pushes, and faults injected by stopping containers. It reads the outcome
from Postgres and fails the run if an invariant breaks: an order assigned twice
or left pending, a courier holding two orders, an event never published. A
queue bound to the exchanges for the run counts events published more than
once, and every step records the CPU each service used.

```
pnpm sim:up
pnpm sim scenarios/baseline.toml
```

| Scenario | What it does | Orders | Time to assign p50 / p95 | Duplicate publishes | Invariant violations |
|---|---|---|---|---|---|
| auth-outage | auth stopped for 30 s | 123 | 0.010 s / 0.080 s | 0 | 0 |
| baseline | 0.8 orders a second for two minutes | 85 | 0.009 s / 0.022 s | 0 | 0 |
| broker-outage | RabbitMQ stopped for 15 s | 74 | 2.636 s / 21.764 s | 0 | 0 |
| ceiling | 900 couriers; 10, 20, 40, then 60 orders a second | 1979 | 0.017 s / 0.038 s | 0 | 0 |
| ceiling-scaled | three copies of gateway, orders, location and dispatch under the ceiling load | 1929 | 0.030 s / 0.095 s | 0 | 0 |
| dispatch-kill | dispatch killed for 10 s | 76 | 0.010 s / 7.407 s | 0 | 0 |
| ramp | 0.6, 1.2, then 1.8 orders a second | 132 | 0.011 s / 19.535 s | 0 | 0 |
| redis-outage | Redis killed for 15 s and brought back empty | 63 | 0.010 s / 0.082 s | 0 | 0 |
| retry-storm | every order sent three times under one idempotency key | 63 | 0.009 s / 0.072 s | 0 | 0 |
| scale-out | three copies of each worker, RabbitMQ stopped for 15 s | 68 | 0.034 s / 26.681 s | 0 | 0 |

One machine (local Docker, 10 CPUs, 7.7 GB; an Apple M4 with four fast cores
and six slow ones). Thirty couriers except in the two ceiling runs, which split
900 across six processes; couriers move fast enough that a run takes two to
four minutes. Baseline, scale-out and the ceiling runs were measured on the
latest code and the other six a few commits earlier; each summary in
`sim/results` names its commit.

What the runs show:

- **Overload degrades, it does not fail.** At 1.8 orders a second thirty
  couriers are outrun: orders queue for the next courier to be released,
  oldest first, and wait 22 seconds at most. None are dropped.
- **Outages lose nothing.** Orders accepted while RabbitMQ was down sat in the
  outbox and were dispatched within 17 seconds of its return. Those placed
  while dispatch was dead were assigned about a second after its restart, each
  once.
- **A dead dependency fails fast.** With auth down and its cached tokens
  expired, the gateway refused requests in under 5 ms at the median instead
  of waiting out a 3-second timeout; with Redis down, in under 10 ms. 20 of 143
  orders were turned away in the first case and 13 of 76 in the second; every
  accepted one was delivered.
- **Losing Redis loses no guarantee.** Killed for 15 seconds and brought back
  empty, it took every courier lock with it. No courier was handed a second
  order: Postgres refuses it, and dispatch rebuilds the lock from the row that
  did.
- **Repeats are absorbed.** 189 requests under 63 idempotency keys made 63
  orders, and three competing copies of gateway, orders, location and
  dispatch, started with `pnpm sim:scale`, published no event twice.
- **The ceiling is one gateway process.** 900 couriers reporting every two
  seconds and 60 orders a second, about 940 requests a second, go through one
  copy of each service with the order API at 26 ms p95 and all 1,979 orders
  delivered. The gateway then uses 0.9 of a core; orders and location 0.7,
  Postgres two of ten.
- **Three copies prove the guarantees, not more capacity.** The same load
  spread over three copies of four services breaks no invariant, but it is
  slower, not faster: the order API median goes from 8 ms to 21 ms. The stack
  already uses more cores than the machine has fast ones, so splitting the
  work only adds overhead. More throughput takes more machines.
- **Pushes arrive, and quickly.** In the ceiling run each customer's socket
  heard all 1,979 orders created, 31 ms after the request was sent at p95, and
  all 5,937 status changes, 20 ms after the courier's update was recorded.

And what they changed in the code:

| Run | What it exposed | Fix | After |
|---|---|---|---|
| baseline | p95 of 30 s: dispatch asked for only the ten nearest couriers and waited for a retry while free ones were in range | consider every courier in range | under 1 s |
| baseline | median of 0.545 s: the outbox publisher polled once a second | wake it on commit | 0.010 s |
| scale-out | 29 events published more than once: every copy's publisher read the same rows | claim rows with `SKIP LOCKED` | 0 |
| scale-out | 1 of 68 orders sent to two couriers: two workers passed the already-handled check together | unique index on order and attempt | 0 |
| redis-outage | 17 couriers handed a second order once the locks were gone | unique index allowing one open order per courier; the lock is rebuilt from it | 0 |
| redis-outage | requests hung for the client's 5-second timeout and 7 orders were created after their client gave up | gateway and auth refuse at once | refused in under 10 ms |
| redis-outage | an order accepted as Redis died was dead-lettered and never assigned: dispatch gave up on Redis after ten seconds | the consumers wait for Redis | assigned when Redis returns |
| ramp | at 1.8 orders a second a quarter of the orders waited out a fixed 30 s retry, some twice, while couriers were released every second | the next courier released takes the oldest waiting order | worst wait 60 s to 22 s |
| ceiling | 2,900 of 71,875 requests timed out from the sixtieth second on: the in-memory rate limiter rebuilt its list of timers at every expiry and took 41% of the gateway's thread | count the hits in Redis | none failed |
| ceiling | 203 of 1,979 "order created" pushes never arrived: a push that followed another to the same socket within 50 ms was dropped | no throttle on order notifications | 1,979 of 1,979 |
| scale-out | with requests spread over three copies, 40% of the orders outside the outage paid about 55 ms: the pool closed a database connection idle for ten seconds and opened a new one | keep pooled connections for five minutes | baseline p95 0.077 s to 0.022 s |
| auth-outage | a request whose token could not be checked got 401, as if the token were bad | auth reports "cannot check" apart from "invalid" | 503 |
| auth-outage | `docker stop` killed every service (exit 137): node ran under a shell and never saw the signal | start node with `exec` | clean exit within 2 s |

## Deliberately out of scope

Left out on purpose, each with an obvious production home:

- **Metrics dashboards.** Observability here is structured logs with a request
  id; a Prometheus/Grafana stack would repeat ground a separate telemetry
  project already covers.
- **Refresh-token rotation and OAuth.** Auth issues one short-lived token with a
  Redis `jti` blocklist and login lockout. Revocation, the hard half, is done;
  rotation is the production extension.
- **Pagination.** List endpoints cap at 50; keyset pagination is where this
  grows under real volume.
- **Durable idempotency keys.** They live in Redis for a day, so a Redis that
  loses its memory forgets which requests it has already answered. A table in
  Postgres is where they would go.
- **Multi-node and Kubernetes.** Everything runs on one machine, where three
  copies prove correctness but cannot add throughput. Separate nodes, a load
  balancer in front of the gateways and an orchestrator are the production
  step, and so is a shared Socket.IO adapter: realtime runs as one copy.
- **Outbox pruning.** Published rows are kept. Location updates go through the
  outbox too, 450 rows a second at 900 couriers, so a job that deletes what has
  been published is needed before this runs for long.
- **Broad test coverage.** The pure core, the circuit breaker and the order
  state machine, is unit-tested, and the simulator checks the invariants under
  load; integration suites are left for a real deployment.

## License

MIT. See [LICENSE](LICENSE).
