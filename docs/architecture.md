# How Tomato Live makes an assignment

[System overview](../README.md#system-architecture) · [Validation](validation.md) · [Operations](operations.md)

## Safety comes first

A rider with two slots can hold at most two simultaneous offers or orders, including food already in transit. A customer can see at most one accepted rider. When 100 such riders are full, the 201st order must wait. This is the central design constraint behind the queue, data model and tests.

A single TypeScript codebase produces two independently runnable processes. Fastify handles commands, reads, authentication and SSE. A worker claims due jobs, looks for riders, expires offers, repairs missing jobs and records its heartbeat. PostgreSQL owns identity, payments, order state, the queue and capacity. This keeps the transaction boundary within one database. PostGIS adds indexed geographic queries. A separate queue broker would introduce another write that would have to survive a crash between the order commit and publication.

The [free hosting profile](operations.md#hosting-decision) uses the same API and worker in one Node.js container with separate pools and notification sessions. It saves a service allocation and shares a failure domain. Restarting that container pauses both HTTP handling and dispatch until startup succeeds. Durable jobs and reservations stay in the private PostgreSQL database. The Compose profile still runs independent worker processes.

### Logical data model

```mermaid
erDiagram
    ACTORS ||--o{ ORDERS : places
    ACTORS ||--o| RESTAURANTS : represents
    ACTORS ||--o| RIDERS : represents
    RESTAURANTS ||--o{ ORDERS : prepares
    ORDERS ||--|| CREATION_KEYS : deduplicates
    ORDERS ||--o{ PAYMENT_EVENTS : receives
    ORDERS ||--o| PAYMENTS : settles
    ORDERS ||--|{ TIMELINE : records
    ORDERS ||--o| WORK : schedules
    ORDERS ||--o{ ATTEMPTS : searches
    ORDERS ||--o{ OFFERS : retries
    RIDERS ||--o| FIXES : reports
    RIDERS ||--|{ SLOTS : carries
    RIDERS ||--o{ OFFERS : receives
    SLOTS o|--o{ OFFERS : reserves
    RIDERS ||--o| ROUTE_PLANS : follows
    ORDERS ||--o{ INCIDENTS : flags
```

These are logical relationships. Released offers retain `original_slot` for historical checks and clear `slot_no` to return capacity. The foreign key to `slots` applies whenever the live slot is present. The [schema](../migrations/001_schema.sql) and [assignment indexes](../migrations/005_assignment_safety.sql) are authoritative.

### Two coupled state machines

| Order | Permitted action | Required evidence |
|---|---|---|
| `PLACED` | Owning restaurant accepts | The order has a `PAID` ledger entry |
| `ACCEPTED` | Restaurant marks ready | Order lock and new due job in the same transaction |
| `READY` | Assigned rider confirms pickup | Current-generation `ASSIGNED` hold for the caller |
| `PICKED_UP` | Same rider confirms delivery | Current `IN_TRANSIT` hold |
| `PLACED`, `ACCEPTED` or `READY` | Owner, restaurant or admin cancels | Remove any job, release any reservation and flag paid funds for review |
| `DELIVERED` or `CANCELLED` | No further transition | An authorized repeat of the current state is a no-op |

```mermaid
stateDiagram-v2
    [*] --> HELD : reserve a free slot
    HELD --> ASSIGNED : accept before expiry
    HELD --> EXPIRED : deadline reached
    HELD --> DECLINED : rider declines
    HELD --> REVOKED : offline at acceptance
    HELD --> CANCELLED : order cancelled
    ASSIGNED --> CANCELLED : order cancelled
    ASSIGNED --> IN_TRANSIT : pickup
    IN_TRANSIT --> DONE : delivery
    EXPIRED --> [*]
    DECLINED --> [*]
    REVOKED --> [*]
    CANCELLED --> [*]
    DONE --> [*]
```

Expiry, decline and revocation leave the order ready. The next offer is a new row with a higher generation. Each row represents one offer lifecycle. A rider who has already picked up food keeps custody if GPS disappears.

## Concurrency decisions

1. **Create and pay.** A composite key of customer and idempotency key claims the right to create an order. The original response and a digest of normalized fields commit together. The webhook verifies raw bytes before decoding. A unique provider event ID prevents replays, and a payment row keyed by order prevents a second credit. Cancellation and payment serialize on the order row. See [checkout](../migrations/003_checkout.sql).
2. **Find work.** A worker uses [PostgreSQL row locking](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE) to skip orders another worker owns. It then checks the latest job generation. An expiry job replaces the dispatch job when a slot is held. A stale job cannot make an old offer current again.
3. **Find a rider.** The [PostGIS geography radius](https://postgis.net/docs/ST_DWithin.html) defaults to 5,000 m. Candidates need a server receipt newer than 60 seconds, active service, a free slot and no recent rejection for that order. Exact distance and UUID order the remaining riders. The worker waits on the selected rider and fix, rechecks availability, and retries if a nearer eligible rider has appeared. Distance reflects a database snapshot, so a later GPS update can change the ranking for the next decision.
4. **Reserve.** Insert a `HELD` offer with a 30-second deadline, write the attempt, update the generation and schedule expiry atomically. Unique partial indexes reject overlapping order or slot claims. Another index protects against a second accepted assignment across generations.
5. **Decide.** Lock the order, offer, rider and latest fix. Read `clock_timestamp()` after waits. At the deadline the offer has expired. An HTTP 409 can represent a committed expiry or revocation. The next search excludes that rider for 60 seconds. Repeated acceptance of an active assignment returns the existing assignment.
6. **Recover.** A rolled-back claim remains due. A sweep reconstructs missing dispatch and expiry jobs. New supply and slot releases wake nearby waiters. The queue also polls, so a dropped notification can increase latency without losing the job. See [queue recovery](../src/dispatch/queue.ts).

## Tracking and support

A successful GPS upsert increments the rider revision and retains the last 256 accepted non-null ping IDs. An older ID outside this window requires a device timestamp for reliable replay rejection. Untagged pings without timestamps use arrival order. A position change signals nearby waiting jobs, even for riders who were already online. The gateway subscribes to changes, emits an authorized snapshot, then reads again to close the subscription race. On notification it fetches a complete snapshot. A two-second poll recovers missed updates. SSE IDs carry order version, position revision and a connection-local sequence. Reconnect replaces state with a fresh snapshot. Clients should treat the stream as current state, since rapid intermediate changes can coalesce.

Only the owner can subscribe, with at most eight active streams per customer per API instance. Staleness uses the older of the observation and server receipt timestamps. At 15 seconds ETA and support coordinates disappear. SSE retains a marked stale position until 60 seconds or release. The dispatch presence deadline always uses server receipt. For fresh readings, the [estimate](../src/dispatch/route.ts) uses Haversine distance multiplied by 1.3, travel at 18 km/h, two minutes per pickup and one minute of service after each drop. These are configurable-in-code assumptions. Traffic, roads and individual rider speed are unobserved.

Support verifies ownership before selecting a tool and again on the fact read. The [selector](../src/support/intent.ts) maps English and Hinglish cues to a fixed set of labels. A local multinomial Naive Bayes classifier chooses between `locate_order` and `explain_delay`. The optional hosted selector receives only those labels in a fixed order, once each. Invalid calls, timeouts and overload fall back to the local decision. The server binds the order and identity, discards generated prose and renders the answer. Unsupported causes stay `UNKNOWN`. With a fresh fix, the answer reports the last observed rider position and time, without inferring movement. The [delay rules](../src/support/routes.ts) use 20 minutes for preparation, 10 minutes for pickup and 30 minutes for travel as diagnostic targets.

## Bonus behavior

- **Two-order batching.** When two accepted orders share a rider, enumerate up to six pickup-before-drop sequences. Require pickups within 1 km when both remain, at most four and five minutes of added travel respectively, and projected age at each drop within 30 minutes of READY. Minimize the worst added delay, then finish time. Recompute on custody changes. The route is advisory. A failed feasibility check leaves the independent assignments intact.
- **Surge response.** When no rider is available, inspect nearby demand and free capacity within 1.5 km. Pressure activates if queued demand exceeds twice the free slot count with a floor of one slot, or an order waits over 30 seconds. Cap exponential backoff at three seconds plus jitter during pressure and 15 seconds plus jitter otherwise. The radius and nearest-rider rule stay fixed.
- **Rate limits.** Token buckets separate pings, offer reads, commands, streams and support. The public test hooks use IP buckets. Quotas apply per API process. Multiple API replicas would need an edge or shared limiter for an exact global cap.

## What the research changed

| Study | Design decision and boundary |
|---|---|
| [The Meal Delivery Routing Problem](https://optimization-online.org/2018/04/6571/) | Dynamic courier availability makes a durable waiting set valuable. Workers reconsider unmet demand when capacity returns. The project does not schedule shifts. |
| [FoodMatch](https://arxiv.org/abs/2008.12905) | Separate geographic candidate selection from route feasibility. Global matching can choose a different rider from the closest one, so enforce the brief’s nearest-first rule and optimize the two accepted trips afterward. |
| [Elle](https://arxiv.org/abs/2003.10554) | Retain histories and test interleavings. Checking just the final active rows could miss a short-lived overlap. The SQL audit checks order and slot intervals. It is a domain-specific check and makes no general isolation guarantee. |
| [τ-bench](https://arxiv.org/abs/2406.12045) | Judge tool behavior against persisted facts. Test unauthorized orders, malformed calls, fabricated text and provider failures. The tests check these cases directly without claiming a benchmark score. |

## Capacity plan

The brief’s 50,000 daily orders average about 0.58 orders per second. The moving-rider run admitted 2.5 per second for two minutes. The [accelerated workload](validation.md#load-and-recovery) eliminates travel time and caps outstanding work to measure request handling and dispatch with available capacity. Real trip durations and demand concentration determine the number of riders and slots needed.

Each API process limits its open SSE connections to 1,000 by default, with a separate limit of eight per owner. The [300-client workload](benchmarks/streams.json) verifies the observed concurrency, reconnects and delivery cleanup. Size the limit on the target host using connection counts, pool waiters, RSS and update latency. A client may retry an instance-capacity rejection after five seconds.

Both API and worker own dedicated notification sessions. Five-second probes detect silent connections. A lost session reconnects while queue polling and current-state reads preserve correctness. Readiness requires a heartbeat from the current PostgreSQL lifetime. The [monitor](operations.md#running-the-monitor) checks readiness and process health separately and reads aggregate gauges using its own credential.

Start with one API and two workers. Track queue age, lock waits, offer latency, GPS latency, database connections and active streams. At default pool sizes these processes can open up to 19 database connections including their three dedicated listeners. Budget additional capacity for migrations, monitoring and backups.

If queue age grows while database latency is stable, add worker processes and repeat the contention tests. If GPS writes dominate, profile the indexed upsert and candidate query before introducing another location store. If stream reads dominate, coalesce per-order snapshot reads while preserving per-customer authorization. For host-level resilience, move PostgreSQL to a managed PostGIS service with tested restores and use multiple API hosts with a shared rate limiter.
