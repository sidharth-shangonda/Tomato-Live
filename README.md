# Tomato Live

[![Verify backend](https://github.com/sidharth-shangonda/Tomato-Live/actions/workflows/ci.yml/badge.svg)](https://github.com/sidharth-shangonda/Tomato-Live/actions/workflows/ci.yml)

**[Live API docs](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs) · [Readiness](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/health/ready) · [OpenAPI JSON](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs/openapi.json)**

A delivery backend for one city. Restaurants mark paid orders ready, workers reserve the nearest rider with a free slot, and customers follow their own deliveries over Server-Sent Events. The API and worker use one PostgreSQL database with PostGIS.

[API contract](docs/openapi.yaml) · [System architecture](docs/architecture.md) · [Technical defense sheet](docs/walkthrough.md) · [Evaluator walkthrough](docs/validation.md#evaluator-walkthrough) · [Verification and measurements](docs/validation.md) · [Operations and deployment](docs/operations.md) · [Implementation plan](PLAN.md)

## Implementation progress

All seven mandatory backend areas, the three evaluation hooks and three bonus features are implemented. The [CI workflow](https://github.com/sidharth-shangonda/Tomato-Live/actions/workflows/ci.yml) checks the container build, protected monitoring, real PostGIS transactions, offer expiry, delivery, the moving-rider simulator and shorter load tests.

| Area | What works | Evidence |
|---|---|---|
| M1 · Identity | JWTs for customer, restaurant, rider and admin. Ownership, input validation and consistent errors. | [Auth](src/auth/) · [HTTP tests](tests/live.test.ts) |
| M2 · Orders | Legal transitions, cancellation before pickup, customer-scoped idempotency and an append-only timeline in the application. | [Checkout](migrations/003_checkout.sql) · [Races](tests/core.test.ts) |
| M3 · Location | Five-second pings, monotonic updates, indexed geography and a 60-second offline threshold. | [Rider API](src/riders/routes.ts) |
| M4 · Dispatch | Durable queue, nearest eligible rider, slot reservation, 30-second offers, expiry, retry and recovery. | [Worker](src/worker.ts) · [Transactions](migrations/002_dispatch.sql) |
| M5 · Tracking | Owner-only SSE, ETA, reconnect snapshots, stale GPS handling and terminal closure. | [Gateway](src/tracking/gateway.ts) · [ETA](src/tracking/snapshot.ts) |
| M6 · Payments | Exact-byte HMAC verification, replay protection and a paid-order gate. | [Webhook](src/orders/payments.ts) · [Tests](tests/core.test.ts) |
| M7 · Support | English and Hinglish intent recognition, two read-only tools, server-rendered facts and operational delay codes. | [Tools](src/support/) · [Selector tests](tests/support.test.ts) · [Ownership tests](tests/live.test.ts) |
| Evaluation | Actor setup, rider offer polling and the signed payment webhook. | [OpenAPI](docs/openapi.yaml) · [End-to-end client](simulator/smoke.ts) |
| Bonuses | Feasible two-order routes, faster queue retries in high demand and rate limits. | [Route planner](src/dispatch/route.ts) · [Buckets](src/auth/limit.ts) · [SQL](migrations/002_dispatch.sql) |
| Operations | Docker, migrations, bounded database reads, protected metrics, local alerts, restore and crash recovery. | [Compose](compose.yaml) · [Monitor](src/monitor.ts) · [Runbook](docs/operations.md) |

## Public evaluation status

**Azure for Students · 25 December 2026**

**API base URL** [https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com)

Application [`b858260`](https://github.com/sidharth-shangonda/Tomato-Live/commit/b858260b50c403c63865b139f61fa215aecb505c) · [Verify backend passed](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51648513412) · Public API health passed on [manual](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51819355037) and [scheduled](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51814834302) runs.

The public HTTPS evaluator passed before and after restarting the API and both workers. Each run created 100 riders, 10 restaurants and 200 customers. The replacement offer appeared after 30.774 s and 30.790 s respectively. Both late accepts returned 409. In each run eight concurrent accepts produced one assignment and five signed webhook posts produced one payment. All 15 database checks returned zero violations.

The first attempt timed out during a premature pickup request. A synthetic rider completed that order before the two successful runs. The [verification record](docs/validation.md#azure-verification) includes the timeout, a separate `curl -N` trace, the restart and an isolated 200-order VM simulation. See the [sanitized results](docs/benchmarks/azure-live.json) and [operating guide](docs/operations.md#azure-deployment) for monitoring through 31 January 2027. These are project checks, independent of the competition's private evaluator.

### Earlier rehearsals

**25 December 2026 IST · Local verification.** The [managed rehearsal](docs/benchmarks/managed-m7.json) exercised all three evaluation hooks, including a real 30-second timeout. The evaluator and a second smoke client across a restart completed two paid deliveries using `LOCAL_TOOLS`. The queue was empty and all 15 database checks returned zero violations. The [earlier GitHub Actions run for `796bf25`](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51415412596) covered a previous revision on an ephemeral runner.

**24 December 2026 · Sandbox preparation.** The [configuration templates](deploy/northflank/) cover a private PostgreSQL 17 database, runtime secrets and a single API container with a dispatch worker. In a [local rehearsal](docs/benchmarks/managed-small.json) with a 128 MiB V8 old-space limit, the server peaked at 105 MiB of resident memory. Both deliveries succeeded across a process restart, with all 15 database checks clean. Northflank's CPU limit, TLS and public streaming remain untested.

**23 December 2026 · Local deployment rehearsal.** The [single-container entry point](src/managed.ts) ran all three evaluation hooks on loopback, then restarted the API and worker against the same database. A second client completed another delivery. The [restart report](docs/benchmarks/managed-restart.json) shows two paid deliveries, an empty dispatch queue and zero violations across 15 database checks.

### Temporary public HTTPS test · 22 December 2026

| Evaluation hook | Observed over public HTTPS |
|---|---|
| `POST /api/eval/actors` | Created 100 riders, 10 restaurants and 200 customers. The client verified IDs, tokens, capacities and exact response keys. |
| `GET /api/riders/:id/offers` | First offer observed at 1.432 s, still present at 25 s. Replacement at 31.423 s. The expired acceptance returned 409. Eight parallel replacement accepts led to one assignment. |
| `POST /api/payments/webhook` | A modified signed body returned 401. Five concurrent submissions of the correctly signed event succeeded without a duplicate payment effect. |

The [HTTPS report](docs/benchmarks/public-preview.json) covers two paid deliveries, owner-only live tracking, GPS and ETA changes, support using local tools, terminal stream closure and zero violations across 15 checks. The temporary tunnel has expired. The [health workflow](.github/workflows/public-health.yml) now targets Azure. The hosted AI adapter has been tested with simulated responses.

## Evaluator audit

The local suite passed **158 tests in seven files** on 25 December 2026 IST. Typecheck and build passed. `npm audit --audit-level=high` reported `found 0 vulnerabilities`. The [M7 tests](tests/support.test.ts) use mocked provider calls, and the [managed tests](tests/operations.test.ts) cover startup with and without a key. An independent [HTTP client](simulator/evaluate.ts) exercises the published contract without database access, mocked requests or clock adjustments. These are project tests, separate from the competition’s private evaluator.

| What the review found | Fix and verification |
|---|---|
| A public proxy converted an empty acceptance POST to a chunked body. The API returned 415. | Accept a zero-byte, untyped chunked decision only for accept and decline. Reject untyped data and maintain strict webhook validation. The public smoke test then passed. |
| Malformed identifiers and timestamps could return 500. Router errors could omit the request ID. | Validate inputs before database access, reject ambiguous authorization and keep a consistent error body. [API checks](tests/evaluator.test.ts) |
| Floating-point conversion could round a fractional payment to an order’s exact total. | Check decimal precision on the signed bytes. Reject malformed Unicode and preserve exact integer exponents. [Payment parser](src/orders/payments.ts) |
| A replayed GPS ID could replace a newer fix. A rider moving into range could miss the next dispatch opportunity. | Remember 256 accepted ping IDs per rider and wake nearby waiting orders on movement. [Migration](migrations/006_fix_replays_and_supply.sql) |
| Delayed GPS could appear fresh. Support could imply movement without recent evidence. | Use both observation and receipt time for freshness. Return verified locations, withhold stale estimates and limit open SSE streams to eight per customer per API instance. [Tracking](src/tracking/) · [Support](src/support/) |
| The previous audit could miss mismatched history, missing delivery proof and unreconciled cancellations. | Check all three explicitly. Require observed SSE snapshots and terminal updates in simulations that complete deliveries. [Audit SQL](src/db/audit.sql) · [Simulator](simulator/run.ts) |

**Local expiry check.** The [recorded loopback run](docs/benchmarks/evaluator.json) observed the first offer at 207 ms and the replacement at 30.207 seconds. The public results above include the additional network and proxy latency. Both runs used real clocks and the same HTTP client.

Run `npm run evaluate` against a running, isolated evaluation instance after building. It creates synthetic data and takes at least 30 seconds. The [audit record](docs/validation.md) explains the workloads, results and remaining limits.

## System architecture

The main design decision is to commit the order, its capacity reservation and its next job in a single database transaction whenever they change together. The HTTP request that marks an order ready only records the transition and queues work. An independent worker performs the geographic search and reserves the slot.

```mermaid
flowchart TB
    U["Customer"] -->|Order and support| A
    R["Restaurant"] -->|Order status| A
    D["Rider"] -->|GPS and offer decisions| A
    M["Mock payments"] -->|Signed bytes| A
    subgraph API["Fastify API process"]
        A["JWT, validation and rate limits"]
        A --> O["Orders and payments"]
        A --> G["Rider location and offers"]
        A --> T["Tracking and ETA"]
        A --> S["Support tools"]
    end
    O -->|State and due work| P
    G -->|Fixes and decisions| P
    S -->|Read owned facts| P
    P -->|Notifications and snapshots| T
    T -->|SSE| U
    P[("PostgreSQL 17 + PostGIS")]
    W["Independent dispatch workers"] -->|Claim, reserve, expire and repair| P
    H["Optional monitor"] -->|Health and protected metrics| A
    H -->|Alert and recovery records| J["Local logs"]
    S -.->|Optional intent selection| L["Hosted model"]
```

| Responsibility | Mechanism | Design consequence |
|---|---|---|
| Queue durability | One `work` row per order, written alongside state changes | A crash before commit rolls back the claim. A committed job survives process restarts. |
| Assignment safety | Order and rider locks, physical slots and three partial unique indexes | An outstanding offer consumes capacity. Replayed accepts cannot create a second assignment. |
| Proximity | PostGIS `ST_DWithin`, exact distance, then rider ID | Equal distances have a deterministic winner. Workers recheck proximity and capacity after waiting for locks. |
| Live visibility | PostgreSQL notifications, owner-scoped reads and a two-second repair poll | Reconnecting customers get current state. Stale positions lose their ETA after 15 seconds and disappear after 60. |
| Support | Authenticated customer, ownership-checked order ID and two read-only tools | The server renders stored facts, calculated estimates and evidence-based delay codes. |

**How support works.** With no key, `LOCAL_TOOLS` uses a local Naive Bayes classifier. Setting `OPENAI_API_KEY` as a runtime secret enables optional `MODEL_TOOLS` in both API and managed mode. Only fixed intent labels leave the service. No customer text, IDs, GPS or customer credentials enter the model request. The selector allows four in-flight requests per API with a 2,500 ms default deadline. Busy slots, timeout, HTTP 429 and invalid calls use the local result as `FALLBACK`. Ownership is checked before selection and again in SQL. A complaint about cold food after 40 minutes can select `explain_delay`, but the cause stays `UNKNOWN` without supporting records.

**Bonus scope.** After nearest-first assignment, the [planner](src/dispatch/route.ts) can propose a feasible two-order route for the same rider. When a search finds no eligible rider, [surge handling](migrations/002_dispatch.sql) tightens the exponential retry cap from 15 s to 3 s plus jitter under pressure. The radius and rider ranking stay fixed. Rate limits use per-instance token buckets.

### From READY to delivery

```mermaid
sequenceDiagram
    participant Shop as Restaurant
    participant API as Fastify
    participant DB as PostgreSQL
    participant W as Worker
    participant R as Rider
    participant C as Customer
    Shop->>API: Mark paid and accepted order READY
    API->>DB: Commit READY, timeline event and DISPATCH job
    API-->>Shop: READY
    W->>DB: Lock due order, find and lock nearest eligible rider
    W->>DB: Reserve free slot and schedule expiry in 30 seconds
    R->>API: Poll own offers
    API-->>R: Offer ID and order ID
    alt Accepted before deadline
        R->>API: Accept offer
        API->>DB: Confirm current hold and remove expiry job
        API-->>C: SSE status and ETA
        R->>API: Report location, then pickup and delivery
        API->>DB: Record transitions and release slot at delivery
        API-->>C: Terminal event and close
    else Deadline reached
        W->>DB: Release timed-out hold and queue another search
    else Rider declines
        R->>API: Decline offer
        API->>DB: Release hold and queue another search
    end
```

The [design notes](docs/architecture.md) explain the data model, race scenarios, scaling assumptions, research papers and next steps. The [operating guide](docs/operations.md) covers deployment and recovery.

## Measured behavior

### Load and recovery

**50,000 of 50,000 paid orders were delivered** in the historical loopback endurance run. The client advanced pickup and delivery immediately after acceptance with zero simulated travel time. All 15 checks found zero violations at the midpoint and after completion. Cloud throughput, proxy latency and sustained public capacity remain unmeasured.

| Local check | Observed outcome |
|---|---|
| [50,000 complete order lifecycles](docs/benchmarks/endurance.json) | 357.47 s, 139.87 orders/s and 420,220 successful HTTP requests. READY to first offer took 27.53 ms at p95 and READY to acceptance took 317.43 ms at p95. No expired offers or jobs left in the queue. |
| [300 concurrent customer streams](docs/benchmarks/streams.json) | 600 GPS and ETA updates, 24.86 ms p95 from ping request to frame. All 30 reconnects received fresh snapshots. All 300 deliveries closed their streams, leaving zero open. |
| [Network interruption and database crash](docs/benchmarks/recovery.json) | Liveness stayed at 200. Readiness returned 503 on failure. The worker, API and both listeners recovered in 1.526 s after network restoration and 1.535 s through the database restart. Both paid orders were delivered once. |

The [verification record](docs/validation.md) describes the workload, the connection ramp and the limits of the measurements. Repeat the checks on the final host before submitting the URL.

### Moving riders, saturation and failures

These local runs used **100 riders with two slots each** and two worker processes. The 15 database checks returned zero violations both at the admission cutoff and after the drain in every run.

| Scenario | At the admission cutoff | Final result | p95 READY to first offer |
|---|---|---|---:|
| [200 orders in 60 s](docs/benchmarks/standard.json) | 178 delivered, 20 active, 2 held | 200 delivered in 66.961 s | 78.47 ms |
| [300 orders in 120 s](docs/benchmarks/moving.json) | All 300 assigned, 284 delivered | 300 delivered in 126.698 s | 78.68 ms |
| [300 orders with no deliveries](docs/benchmarks/saturation.json) | 200 active, 100 waiting | All 200 slots occupied, 100 safely queued | 78.34 ms |
| [200 orders with failures](docs/benchmarks/faults.json) | 161 delivered, 12 cancelled, 27 in progress | 188 delivered, 12 cancelled, 24 expired offers | 82.99 ms |

The fault run included two confirmed `RIDER_OFFLINE` rejections and zero unexpected errors. The simulator accelerates deliveries. Offer latency includes only orders that received an offer. [Validation notes](docs/validation.md) cover the methodology, counts, failure injection and limits of these measurements.

The [200-order rerun on the hardened build](docs/benchmarks/standard-repeat.json) completed in 66.930 seconds during the 50,000-order workload. It recorded 1,400 GPS pings, 40 duplicate accept requests, 29 webhook replays, a peak of ten simultaneous two-order routes and zero unexpected errors. The p95 time to first offer was 76.49 ms.

## Run the evaluator locally

Use Docker Compose v2 and Node.js 22.16+ on the 22.x line. The PostGIS image uses Linux amd64, so ARM Docker hosts need amd64 emulation. The native approach below also works on Apple Silicon.

```sh
git clone https://github.com/sidharth-shangonda/Tomato-Live.git
cd Tomato-Live
npm run setup:compose
docker compose --env-file .env.compose up --build --wait --scale worker=2 api worker
curl -fsS http://127.0.0.1:3000/health/ready
docker compose --env-file .env.compose exec -T api npm run evaluate
docker compose --env-file .env.compose exec -T api npm run smoke
```

Open [Swagger UI](http://127.0.0.1:3000/docs) or download [OpenAPI JSON](http://127.0.0.1:3000/docs/openapi.json). The smoke test creates synthetic actors and a paid order. It verifies the payment gate, dispatch, acceptance, GPS streaming, support, pickup, delivery and the terminal event. It leaves the synthetic receipt in the application database.

The setup script generates private database, JWT and monitoring credentials in `.env.compose` once. It enables the public test actor hook and uses the published mock payment secret. Use synthetic data only. Set `PUBLIC_PORT` in that file if 3000 is occupied. Follow the [monitoring runbook](docs/operations.md#running-the-monitor) for local JSON alerts. Stop the stack with `docker compose --env-file .env.compose down`. The named data volume persists.

### Native installation

Use Node.js 22.16+ and PostgreSQL 17 with PostGIS 3.5. Start from `.env.example` and use three separate databases. This example assumes your PostgreSQL administrator can create roles and databases. Run it once on a fresh development installation.

```sh
createuser --pwprompt tomato
for name in tomato_live tomato_test tomato_bench
do
  createdb --owner=tomato "$name"
  psql --dbname="$name" --command='CREATE EXTENSION IF NOT EXISTS postgis'
done
cp -n .env.example .env
openssl rand -hex 32
```

Set `JWT_SECRET` to the generated value, set the three database URLs with the encoded role password, and enable `EVAL_ENABLED=true` for this evaluation instance. Then run the following from the repository root.

```sh
npm ci
npm run dev
```

This builds TypeScript, checks migration digests, applies pending migrations and starts the API and two worker processes. Use a second terminal for `npm run smoke`. For independent processes run `npm run build`, `npm run migrate`, then `npm start` and `npm run worker` in separate terminals.

### Network and connection limits

- Keep `TRUST_PROXY=false` until the host supplies exact trusted proxy IPs or CIDRs. Use a comma-separated allowlist. The API rejects `true` and hop counts such as `'1'`. Set this in the API container environment when using a proxy. The local Compose file leaves trust off.
- Use a direct or session-mode PostgreSQL URL with PostGIS. Never use transaction-mode PgBouncer. Each API needs up to `DB_POOL_MAX` connections (default 10) plus one dedicated `LISTEN` session. Each worker needs `WORKER_POOL_MAX` (default 3) plus one listener.
- The [Northflank template](deploy/northflank/api.json) sets 4 and 1 for one API and one worker, up to **7 runtime sessions** including both listeners. Check the host quota and leave room for administration, migrations and overlapping restarts.

## Contract and test flow

Send JSON as UTF-8. Use `Authorization: Bearer <token>` from the relevant actor. A rider is offline until the first valid GPS update. The example counts are adjustable. The first restaurant is at the supplied point and the others are within 200 metres.

```sh
curl -fsS http://127.0.0.1:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":100,"restaurants":10,"customers":200,"near":{"lat":18.5204,"lng":73.8567},"rider_capacity":2}'
```

| Step and endpoint | Who | Request or behavior |
|---|---|---|
| `POST /api/eval/actors` | Public when enabled | Returns `riders`, `restaurants`, `customers` arrays with `id` and `token`. Riders also get `capacity`. Maximum 5,000 actors and 25,000 slots per request. |
| `POST /api/riders/:id/location` | Same rider | `{"lat":18.5204,"lng":73.8567}` every 5 s. Optional `timestamp` in RFC 3339 and UUID `ping_id`. |
| `POST /api/orders` | Customer | `Idempotency-Key` header and `{"restaurant_id":"<uuid>","total":500,"delivery_location":{"lat":18.53,"lng":73.86}}`. Returns 201 with `id`, `status` and `total`. |
| `POST /api/payments/webhook` | Signed mock provider | Sign the exact bytes shown below. Amounts are positive integers in the same provider units as `total`. |
| `POST /api/orders/:id/status` | Owning restaurant | Send `{"status":"ACCEPTED"}` after payment and then `{"status":"READY"}`. |
| `GET /api/riders/:id/offers` | Same rider | Poll for `{"offers":[{"offer_id":"<uuid>","order_id":"<uuid>"}]}`. Empty when no offer is current. |
| `POST /api/riders/:id/offers/:offerId/accept` | Offered rider | Empty POST. The optional `/decline` action releases the reservation immediately. |
| `GET /api/orders/:id` | Owner, owning restaurant, assigned rider or admin | Returns `id`, `status`, `total`, `payment_status` and nullable `rider_id`. |
| `GET /api/orders/:id/track` | Customer owner | Bearer-authenticated SSE. Use streaming fetch or `curl -N` with the header. |
| `POST /api/support/ask` | Customer owner | `{"order_id":"<uuid>","question":"Why is my food late?"}` returns evidence, status, fresh rider location when available, ETA, freshness, tool and reason. |
| `GET /api/riders/:id/route` | Same rider | Returns `batched` and ordered `stops` for a feasible pair. |
| `POST /api/orders/:id/status` | Assigned rider | `{"status":"PICKED_UP"}` then `{"status":"DELIVERED"}`. The slot is released on delivery. |

An order remains `READY` during the offer and accepted assignment. The delivery state changes at pickup. The owner, owning restaurant or admin may send `CANCELLED` before pickup. Paid cancellations enter `REFUND_REVIEW`. This mock service records a review and never transfers money.

**Contract boundaries**

- Request objects use `additionalProperties: false`. Unknown fields return 400. The API does not coerce strings into numbers.
- The optional GPS timestamp must fall within **[-30s, +5s]** of the database clock, inclusive. Outside that window the API returns `422 INVALID_OBSERVATION_TIME`. Omission uses server time. Older or replayed fixes in the window return `accepted: false`.
- After `DELIVERED`, the receipt returns `rider_id: null`, the former rider loses read access and support hides the location and ETA.
- Tracking starts with a `retry: 3000` control frame and an owner-scoped snapshot. On reconnect, replace the displayed state with the new snapshot. A terminal event closes an ongoing delivery stream.

A key is scoped to its customer. Retrying an identical order returns the original 201, even after delivery. Reusing the key with different validated fields gives 409. Errors use `{"error":{"code":"PAYMENT_REQUIRED","message":"payment required","request_id":"<uuid>"}}`.

### Payment signing

```json
{"id":"event_id","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":500}}
```

Set `X-Signature` to `t=<unix seconds>,v1=<hex>`. The digest covers the ASCII timestamp, one literal dot and the original JSON bytes, including whitespace. Evaluation uses `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. The server checks the signature and a ±300 second window before accepting JSON. An event ID is unique per provider. A second successful event ID cannot apply a second payment to the order.

```js
import { createHmac } from 'node:crypto'
const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount: 500 } })
const t = Math.floor(Date.now() / 1000)
const hex = createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(t + '.').update(raw).digest('hex')
await fetch(base + '/api/payments/webhook', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + hex },
  body: raw
})
```

## Verify the backend

```sh
npm run typecheck
npm test
npm run build
npm audit --audit-level=high
npm run simulate
npm run simulate -- --mode=moving --orders=300 --riders=100 --seconds=120
npm run simulate -- --mode=saturation --orders=300 --riders=100 --seconds=120
npm run simulate -- --mode=faults --orders=200 --riders=100 --seconds=80 --drain=60
npm run endurance -- --orders=50000
npm run streams -- --clients=300
npm run audit
```

With Docker use `docker compose --env-file .env.compose run --build --rm verify npm test` or replace `npm test` with a simulation command. Run `npm run audit` in the API container. `npm audit` separately checks dependency advisories. The [database recovery drill](docs/operations.md#recovery) uses a disposable PostgreSQL cluster and requires native PostgreSQL binaries with PostGIS.

Tests and simulations start their own HTTP listeners. They require dedicated database names ending in `_test` and `_bench`, create a unique schema for each run and remove only that schema on normal exit. The simulator runs two worker processes, writes JSON under `reports/` and returns a failing exit code for unexpected errors, unpaid or unfinished work outside the scenario target, or invariant failures. [Read the measurements and limitations](docs/validation.md).

## Design in three questions

**How can two workers avoid double assignment?** The READY transaction writes a durable job. Workers lock different orders with `FOR UPDATE SKIP LOCKED`. They search by exact PostGIS distance, lock the selected rider and latest fix, and recheck eligibility. An offer reserves a physical slot immediately. Partial unique indexes protect each live order and rider slot. A third index allows at most one accepted assignment in the order’s lifetime. [Schema](migrations/001_schema.sql) · [Dispatch functions](migrations/002_dispatch.sql) · [Final guard](migrations/005_assignment_safety.sql)

**What if the rider accepts late?** The database samples its clock after blocking reads. Acceptance requires a current offer, a fresh rider and a time strictly before the 30-second deadline. Expiry releases the slot, enqueues the order again and excludes the previous rider for 60 seconds. A late caller gets 409 even if the expiry worker is delayed.

**How do GPS writes scale?** A conditional upsert retains a single current fix per rider and a bounded replay history. A GiST index narrows the radius search. One hundred riders pinging every five seconds average 20 updates per second with bursts of 100. The 60-second offline boundary is part of candidate selection. Notifications accelerate updates and polling recovers missed hints. [Tracking implementation](src/tracking/gateway.ts) · [Worker](src/worker.ts)
