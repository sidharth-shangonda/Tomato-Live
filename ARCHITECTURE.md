# Tomato Live architecture

[Run locally](README.md#run-the-evaluator-locally) · [API contract](docs/openapi.yaml) · [Dispatch details](docs/architecture.md) · [Test results](docs/validation.md) · [Operations](docs/operations.md)

A restaurant can mark food ready while every rider is busy. The order must survive that wait, and two workers must never promise the same rider slot to different orders. Tomato Live records the order transition and its next dispatch job in one PostgreSQL transaction. The HTTP request can finish as soon as that transaction commits.

## System diagram

```mermaid
flowchart TB
    Customer["Customer"] -->|Orders and support| Edge
    Restaurant["Restaurant"] -->|Order status| Edge
    Rider["Rider"] -->|GPS, offers and decisions| Edge
    Provider["Mock payment provider"] -->|Signed webhook| Edge
    subgraph VM["Azure VM · Docker Compose"]
        Edge["Caddy · HTTPS"] -->|HTTP| API
        subgraph Fastify["Fastify API process"]
            API["JWT, validation and rate limits"]
            API --> Orders["Orders and payments"]
            API --> Riders["GPS and rider offers"]
            API --> Support["Read-only support tools"]
            API --> Track["SSE gateway and ETA"]
        end
        Orders -->|State, timeline and jobs| DB
        Riders -->|Fixes and offer decisions| DB
        Support -->|Owner-scoped reads| DB
        DB[("PostgreSQL 17 + PostGIS")]
        DB -->|Notifications and snapshots| Track
        Workers["Two dispatch workers"] -->|Claim jobs, reserve slots, expire holds| DB
        DB -->|Supply changes| Workers
        Track -->|Event stream| Edge
    end
    Edge -->|SSE| Customer
```

The [Azure Compose overlay](deploy/compose.azure.yaml) exposes only Caddy for application traffic. The [API](src/api.ts) and [workers](src/worker.ts) connect directly to the same private database. The [migrator](src/db/migrate.ts) verifies migration digests and applies pending SQL before the services start. The deployment uses the local support classifier.

## Data model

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

The diagram shows logical relationships. [Schema](migrations/001_schema.sql) · [Operational tables](migrations/004_operations.sql) · [Assignment constraints](migrations/005_assignment_safety.sql) · [GPS replay history](migrations/006_fix_replays_and_supply.sql)

| Records | What they guarantee |
|---|---|
| `actors`, `restaurants`, `riders` | A JWT identifies an enabled actor. Restaurant and rider rows reference their respective actor roles. A restaurant supplies the pickup point. |
| `orders`, `creation_keys`, `timeline` | One customer and idempotency key map to one request digest, order and saved response. Order versions identify timeline entries. The separate generation number identifies the current dispatch attempt. |
| `payment_events`, `payments` | The provider and event ID identify a webhook. The amount must equal the order total. A primary key on the payment's order ID limits the financial effect to one payment per order. |
| `fixes`, `slots` | Each rider has at most one current GPS row with a GiST geography index. The number of rows keyed by `(rider_id, slot_no)` defines that rider's capacity. |
| `work`, `attempts`, `offers` | An order has at most one current job, either `DISPATCH` or `EXPIRE`. Attempts record searches. Each offer has a unique order and generation pair. |
| `route_plans`, `incidents`, `worker_heartbeats` | A rider can have one advisory route. Incidents flag exceptional cases such as offline custody. Worker timestamps feed readiness checks. |

**Three database constraints protect assignment.** A live offer references a physical slot. A hold consumes that slot immediately, including the time the rider spends deciding. Releasing it clears `slot_no` and preserves `original_slot` for historical checks.

| Unique index on `offers` | Rows covered | Prevents |
|---|---|---|
| `one_live_order` on `order_id` | `slot_no IS NOT NULL` | Two live offers or assignments for the same order |
| `one_live_slot` on `(rider_id, slot_no)` | `slot_no IS NOT NULL` | Two orders consuming the same unit of capacity |
| `one_accepted_assignment` on `order_id` | `accepted_at IS NOT NULL` | A second acceptance, even after the original slot is released |

## One order through the system

1. **Place and pay.** [Order creation](src/orders/routes.ts) scopes `Idempotency-Key` to the customer. Identical retries return the saved response. A changed request with the same key returns 409. The [webhook verifier](src/orders/payments.ts) checks HMAC-SHA256 over the timestamp, a dot and the raw body within a ±300-second window. [Checkout SQL](migrations/003_checkout.sql) records the event and payment. Only a paid order may enter `ACCEPTED`.
2. **Enqueue.** The restaurant moves the order from `ACCEPTED` to `READY`. [The transition function](migrations/002_dispatch.sql#L130-L152) writes the due job in the same transaction. Rider search happens in a separate worker.
3. **Reserve.** Workers [claim due orders](src/dispatch/queue.ts#L9-L28) using `FOR UPDATE OF o SKIP LOCKED`. They skip busy orders. For each order, [dispatch SQL](migrations/002_dispatch.sql#L25-L86) filters riders within 5 km by default, checks presence, cooldown and capacity, then ranks by exact distance and rider ID. After locking the selected rider and GPS row, it rechecks the ranking. A successful transaction creates a `HELD` offer and replaces the job with an expiry due in 30 seconds.
4. **Accept or retry.** [The decision function](migrations/002_dispatch.sql#L89-L128) checks the database clock after lock waits. An acceptance at 30 seconds is late. A current hold expires, the slot returns to the rider and a new search is queued. The API returns `409 OFFER_EXPIRED`. A superseded offer returns `409 STALE_OFFER`. That rider is excluded from this order for 60 seconds after expiry. Timely acceptance changes the hold to `ASSIGNED` and removes the job.
5. **Deliver or cancel.** The order stays `READY` until pickup. Pickup changes the order to `PICKED_UP` and the offer to `IN_TRANSIT`. Delivery releases the slot, marks the order `DELIVERED` and closes tracking. Before pickup, the customer, restaurant or admin can cancel. Paid cancellations enter `REFUND_REVIEW`. See the [state machines](docs/architecture.md#two-coupled-state-machines).

**Example under contention.** Two workers claim different orders while one rider has a single slot left. The first worker locks the rider and reserves that slot. After the lock clears, the second worker sees the reservation and retries the search. If everyone is full, its order stays queued. The [saturation run](docs/benchmarks/saturation.json) reproduced this boundary with 100 riders, 200 slots and 300 orders. Exactly 100 orders waited.

## Location, tracking and support

- **GPS writes.** At one update every five seconds, 100 riders average 20 updates per second. A [conditional upsert](src/riders/routes.ts#L23-L54) accepts newer observations and remembers up to 256 ping IDs per rider. The optional device timestamp must fall within `[-30s, +5s]` of database time. Dispatch excludes riders after 60 seconds without a fresh server receipt.
- **Tracking.** The [gateway](src/tracking/gateway.ts) checks the customer's JWT and [order ownership](src/tracking/snapshot.ts#L26-L49). It sends a full snapshot, listens for position and order changes, and rereads every two seconds to recover missed signals. A reconnect gets the current state. A terminal event ends an open stream. Delivery removes location and ETA, and the receipt returns `rider_id: null`.
- **ETA.** The [route calculation](src/dispatch/route.ts#L14-L40) multiplies straight-line distance by 1.3, assumes 18 km/h and adds two minutes per pickup. Each drop adds one minute for later stops. The [snapshot](src/tracking/snapshot.ts#L51-L92) uses the advisory route plan when available. A fix is stale when either its observation time or its receipt time is at least 15 seconds old. The ETA disappears, and SSE hides the last position at 60 seconds.
- **Support.** [POST /api/support/ask](src/support/routes.ts) verifies ownership before intent selection and again when reading data. Only `locate_order` and `explain_delay` are allowed. The server supplies the authenticated identifiers, computes delay reasons and returns `UNKNOWN` without evidence. The [optional hosted selector](src/support/intent.ts) receives fixed intent labels. It cannot change order state or write the answer.

## Trade-offs

| Choice | Why it fits | Cost and when to revisit |
|---|---|---|
| PostgreSQL queue and PostGIS | One commit covers state and work. Exact distance, capacity and reservations share the same database. | Polling and indexed GPS writes compete with checkout. If measurements show contention, consider cached candidates or a broker fed by a transactional outbox. Keep the final reservation checks in SQL. |
| Fastify modules and independent workers | A shared codebase keeps contracts consistent while slow dispatch stays outside HTTP. | The API and workers depend on one database. Track queue age, pool waits and lock contention before adding workers. |
| SSE over HTTPS | Customers receive one-way updates. Riders already write through REST. Caddy forwards each event promptly. | Each stream holds a connection and performs repair reads. Reconnects recover current state, so intermediate movements can be skipped. Shared reads could reduce database load at higher concurrency. |
| Local ETA and support tools | Both operate without paid routing or model services. Facts and delay codes come from order data. | ETA ignores live traffic. Unfamiliar phrasing can select the wrong tool. The tools remain read-only and owner-scoped. |
| Nearest-first dispatch with optional batching | The closest eligible rider still wins. A feasible two-order route can then reduce detours. | This optimizes one rider's route. A global fleet optimizer might choose a different rider. [Surge handling](docs/architecture.md#bonus-behavior) shortens retry delays while preserving the distance rule. |
| Single Azure VM | Caddy, the API, two workers and PostgreSQL fit on one evaluation host. | The VM and its local backups share a failure domain. Host-level recovery would require off-host backups and tested failover. |

## Failure recovery and evidence

A crash before commit rolls back the claim. A committed job survives worker restarts. The [queue sweep](src/dispatch/queue.ts) repairs missing jobs and flags silent riders carrying food for review. GPS silence alone cannot transfer custody. The [readiness endpoint](src/api.ts#L122-L134) requires migrations and a recent worker heartbeat from the current database lifetime.

The brief's 50,000 daily orders average about 0.58 orders per second. Lunch peaks and trip duration determine how many riders are actually needed. The [50,000-order test](docs/validation.md#full-order-lifecycles) used loopback and zero travel time. The [Azure results](docs/validation.md#azure-verification) distinguish public HTTPS checks from the isolated 200-order simulation. See the [capacity plan and research](docs/architecture.md#capacity-plan) for scale-up criteria.
