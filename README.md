# Tomato Live · Order dispatch and live tracking

[![Verify backend](https://github.com/sidharth-shangonda/Tomato-Live/actions/workflows/ci.yml/badge.svg)](https://github.com/sidharth-shangonda/Tomato-Live/actions/workflows/ci.yml)

**[Live API docs](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs) · [Readiness](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/health/ready) · [OpenAPI JSON](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs/openapi.json)**

A TypeScript and Fastify backend for food delivery in one city. When a restaurant marks a paid order ready, a background worker offers it to the nearest eligible rider. PostgreSQL and PostGIS keep dispatch, rider capacity and order history consistent. Customers follow their own deliveries over Server-Sent Events (SSE).

[Setup](#run-the-evaluator-locally) · [`.env.example`](.env.example) · [Test logins](#test-logins) · [Feature status](#feature-status) · [API contract](#contract-and-test-flow) · [AI usage log](#ai-usage-log) · [ARCHITECTURE.md](ARCHITECTURE.md)

## Start here

1. Open the [public Azure deployment](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/). The home page serves Swagger UI. The API is the deliverable. [Readiness](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/health/ready) checks PostgreSQL, migrations and a recent worker heartbeat.
2. Use the [test logins](#test-logins) for a quick authenticated request. For a full paid delivery, run the [local smoke test](#run-the-evaluator-locally). The evaluator also waits through a real 30-second offer timeout.
3. Inspect the [system diagram](ARCHITECTURE.md#system-diagram), [data model](ARCHITECTURE.md#data-model) and [trade-offs](ARCHITECTURE.md#trade-offs). The [walkthrough](docs/walkthrough.md) links each concurrency decision to SQL and tests.

**Recorded results.** [158 automated tests](docs/validation.md#submission-checks) passed. In the [local 100-rider run](docs/benchmarks/moving.json), workers assigned all 300 orders within 120 seconds and delivered all 300 by 126.698 seconds. The audit found zero duplicate assignments and zero capacity violations. A [separate simulation on the Azure VM](docs/validation.md#isolated-load-on-the-azure-vm) delivered 200 orders with 100 moving riders. It used an isolated database schema and local HTTP. [Public HTTPS checks](docs/validation.md#public-https) exercised the deployed endpoints separately.

## Test logins

The evaluator creates fresh JWTs. There are no shared usernames or passwords. Use synthetic data only. The actor hook requires `EVAL_ENABLED=true`, enabled on the evaluation deployment and by the local Compose setup.

1. Open [Swagger UI](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs), expand **POST /api/eval/actors**, select **Try it out**, choose the **small** request example and click **Execute**. Each call issues new actors.
2. Copy the rider's `id` and `token` from the actual response. Under **Authorize → bearer**, paste just the token. Swagger adds the `Bearer` prefix. The example strings in the schema are placeholders.
3. Call **GET /api/riders/{id}/offers** with that rider's ID. Expect HTTP 200 and `{"offers":[]}` for a newly created rider. Send a [location ping](#contract-and-test-flow) to make the rider eligible. Switch tokens when you switch roles.

| Test role | Credential source | What to try |
|---|---|---|
| Customer | `customers[0].token` | Create an order using `restaurants[0].id`, read it, track it or ask about it. |
| Restaurant | `restaurants[0].token` | Accept a paid order and mark it ready. |
| Rider | `riders[0].token` | Send GPS, read and accept offers, confirm pickup and delivery. |
| Admin | Local operator only, `npm run admin` after native setup | Issue a one-hour JWT to inspect orders or cancel before pickup. The public actor hook cannot issue admin tokens. |

Customer, restaurant and rider [evaluation JWTs](src/auth/tokens.ts) last 24 hours. Keep them private. Outside Swagger, send `Authorization: Bearer <token>`. For a continuous tracking response use `curl -N` or the [streaming client](simulator/tracking.ts).

## Feature status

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
| G1 · Race tests | Real PostGIS transactions exercise competing workers, the last free slot, late acceptance and concurrent retries. | [Dispatch races](tests/core.test.ts) · [HTTP races](tests/live.test.ts) |
| G2 · Simulator | `npm run simulate` drives 200 orders and 100 moving riders. The [verification commands](#verify-the-backend) include the 300-order, 120-second case. | [Simulator](simulator/run.ts) · [200-order run](docs/benchmarks/standard.json) |
| Bonus · Batching | After nearest-first assignment, plan a feasible route for two accepted orders on the same rider. | [Route planner](src/dispatch/route.ts) |
| Bonus · Surge | Under local pressure, shorten the no-supply retry cap from 15 s to 3 s plus jitter. Rider ranking stays fixed. | [Dispatch SQL](migrations/002_dispatch.sql) |
| Bonus · Rate limiting | Per-instance token buckets limit public hooks and authenticated actions. | [Buckets](src/auth/limit.ts) |
| Operations | Docker, migrations, bounded database reads, protected metrics, local alerts, restore and crash recovery. | [Compose](compose.yaml) · [Monitor](src/monitor.ts) · [Runbook](docs/operations.md) |

## Public evaluation status

**Azure for Students · 25 December 2026**

**API base URL** [https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com)

Application [`b858260`](https://github.com/sidharth-shangonda/Tomato-Live/commit/b858260b50c403c63865b139f61fa215aecb505c) · [Verify backend passed](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51648513412) · Public API health passed on [manual](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51819355037) and [scheduled](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51814834302) runs.

The public HTTPS evaluator passed before and after restarting the API and both workers. Each run created 100 riders, 10 restaurants and 200 customers. The replacement offer appeared after 30.774 s and 30.790 s respectively. Both late accepts returned 409. In each run eight concurrent accepts produced one assignment and five signed webhook posts produced one payment. All 15 database checks returned zero violations.

The first attempt timed out during a premature pickup request. A synthetic rider completed that order before the two successful runs. The [verification record](docs/validation.md#azure-verification) includes the timeout, a separate `curl -N` trace, the restart and an isolated 200-order VM simulation. See the [sanitized results](docs/benchmarks/azure-live.json) and [operating guide](docs/operations.md#azure-deployment) for monitoring through 31 January 2027. These are project checks, independent of the competition's private evaluator.

Earlier [managed-container tests](docs/benchmarks/managed-m7.json) and the [temporary HTTPS rehearsal](docs/validation.md#public-https-rehearsal) used separate environments. The active evaluation link is the Azure deployment above.

## Evaluator audit

The [27 December recheck](docs/validation.md#submission-checks) passed typechecking, the build and **158 tests in seven files**. `npm audit --audit-level=high` reported `found 0 vulnerabilities`. The [M7 tests](tests/support.test.ts) use mocked provider calls, and the [managed tests](tests/operations.test.ts) cover startup with and without a key. An independent [HTTP client](simulator/evaluate.ts) exercises the published contract without database access, mocked requests or clock adjustments. These are project tests, separate from the competition’s private evaluator.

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

The [root architecture guide](ARCHITECTURE.md) covers the API, queue, tracking gateway, data model and trade-offs. PostgreSQL commits the `READY` transition and the next job together. A separate worker reserves a slot and schedules expiry. A rider needs a separate free slot for every outstanding offer or active order.

The [assignment notes](docs/architecture.md) cover the two state machines, recovery, scaling and research decisions. The [operating guide](docs/operations.md) describes the Azure deployment, proxy and monitoring.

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

## Measured behavior

### Load and recovery

**50,000 of 50,000 paid orders were delivered** in the historical loopback endurance run. The client advanced pickup and delivery immediately after acceptance with zero simulated travel time. All 15 checks found zero violations at the midpoint and after completion. This measures local processing throughput. The [Azure checks](docs/validation.md#azure-verification) cover a smaller workload. Sustained public capacity remains unmeasured.

| Local check | Observed outcome |
|---|---|
| [50,000 complete order lifecycles](docs/benchmarks/endurance.json) | 357.47 s, 139.87 orders/s and 420,220 successful HTTP requests. READY to first offer took 27.53 ms at p95 and READY to acceptance took 317.43 ms at p95. No expired offers or jobs left in the queue. |
| [300 concurrent customer streams](docs/benchmarks/streams.json) | 600 GPS and ETA updates, 24.86 ms p95 from ping request to frame. All 30 reconnects received fresh snapshots. All 300 deliveries closed their streams, leaving zero open. |
| [Network interruption and database crash](docs/benchmarks/recovery.json) | Liveness stayed at 200. Readiness returned 503 on failure. The worker, API and both listeners recovered in 1.526 s after network restoration and 1.535 s through the database restart. Both paid orders were delivered once. |

The [verification record](docs/validation.md) describes the workload, the connection ramp and the limits of the measurements. Run bulk workloads only on an isolated test database.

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

The [setup script](scripts/setup.mjs) generates private database, JWT and monitoring credentials in the ignored `.env.compose` once. It enables the test actor hook and sets the public mock payment value. Use synthetic data only. Set `PUBLIC_PORT` in `.env.compose` if 3000 is occupied and adjust the local URLs accordingly.

The [environment template](.env.example) lists the native settings and defaults. Keep both `.env` and `.env.compose` out of Git. Leave `OPENAI_API_KEY` empty for local support.

Follow the [monitoring runbook](docs/operations.md#running-the-monitor) for local JSON alerts. Stop the stack with `docker compose --env-file .env.compose down`. The named data volume persists.

### Native installation

Use Node.js 22.16+ on the 22.x line and PostgreSQL 17 with PostGIS 3.5. Start from [`.env.example`](.env.example) and use three separate databases. This example assumes your PostgreSQL administrator can create roles and databases. Run it once on a fresh development installation.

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
- The [Azure deployment](docs/operations.md#azure-deployment) runs one API and two workers. With the defaults, budget **19 runtime sessions** including three listeners. Leave room for administration, migrations and overlapping restarts.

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

Set `X-Signature` to `t=<unix seconds>,v1=<hex>`. The digest covers the ASCII timestamp, one literal dot and the original JSON bytes, including whitespace. Evaluation uses `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. The server checks the signature and a ±300-second window before accepting JSON. This published test value is only for the mock evaluator. An invalid signature or expired timestamp returns 401. An identical valid retry receives HTTP 200 with no second payment. Reusing an event ID with conflicting valid payment data returns 409. A distinct success event for an already paid order records an incident without applying another payment.

For the 500-unit example, use a fresh `eventId`, the created `orderId` and the API origin as `base`. Load the mock signing value into the client environment. The [smoke test](simulator/smoke.ts) automates this exchange.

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

### AI support at runtime

`POST /api/support/ask` accepts an order ID and a question. The server checks ownership before selecting a tool and again when it reads the facts. English and Hinglish questions select one of two read-only tools. Answers are rendered in English.

| Example question | Tool | Evidence |
|---|---|---|
| “Where is my order?” | `locate_order` | Current order phase, last fresh position and estimated arrival when available |
| “Why is my order late?” | `explain_delay` | A reason code based on payment, timestamps, dispatch attempts, GPS freshness or the route plan. Without evidence the code is `UNKNOWN`. |

The Azure deployment uses `LOCAL_TOOLS` with a local Naive Bayes classifier. An optional `OPENAI_API_KEY` enables `MODEL_TOOLS`. The provider receives fixed intent labels only. The API discards generated prose and accepts a single allowed tool call with empty arguments. If four provider requests are already in flight, the selector uses local `FALLBACK`. It does the same on timeout (2,500 ms by default), HTTP 429 or an invalid response. [Selector](src/support/intent.ts) · [Tools and delay classification](src/support/routes.ts)

## Verify the backend

Run these from a native development checkout with the databases above. The default simulator uses 200 orders and 100 riders. The 300-order moving scenario admits orders over two minutes, then allows time for deliveries to finish.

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

With the local Compose stack running, use the isolated verification container for tests and simulation. The final command audits the stack's application database.

```sh
docker compose --env-file .env.compose run --build --rm verify npm test
docker compose --env-file .env.compose run --rm verify npm run simulate
docker compose --env-file .env.compose run --rm verify npm run simulate -- --mode=moving --orders=300 --riders=100 --seconds=120
docker compose --env-file .env.compose exec -T api npm run audit
```

`npm audit` separately checks dependency advisories. The [database recovery drill](docs/operations.md#recovery) uses a disposable PostgreSQL cluster and requires native PostgreSQL binaries with PostGIS.

Tests and simulations start their own HTTP listeners. They require dedicated database names ending in `_test` and `_bench`, create a unique schema for each run and remove only that schema on normal exit. The simulator runs two worker processes, writes JSON under `reports/` and returns a failing exit code for unexpected errors, unpaid or unfinished work outside the scenario target, or invariant failures. [Read the measurements and limitations](docs/validation.md).

## Design in three questions

**How can two workers avoid double assignment?** The READY transaction writes a durable job. Workers lock different orders with `FOR UPDATE SKIP LOCKED`. They search by exact PostGIS distance, lock the selected rider and latest fix, and recheck eligibility. An offer reserves a physical slot immediately. Partial unique indexes protect each live order and rider slot. A third index allows at most one accepted assignment in the order’s lifetime. [Schema](migrations/001_schema.sql) · [Dispatch functions](migrations/002_dispatch.sql) · [Final guard](migrations/005_assignment_safety.sql)

**What if the rider accepts late?** The database samples its clock after blocking reads. Acceptance requires a current offer, a fresh rider and a time strictly before the 30-second deadline. Expiry releases the slot, enqueues the order again and excludes the previous rider for 60 seconds. A late caller gets 409 even if the expiry worker is delayed.

**How do GPS writes scale?** A conditional upsert retains a single current fix per rider and a bounded replay history. A GiST index narrows the radius search. One hundred riders pinging every five seconds average 20 updates per second with bursts of 100. The 60-second offline boundary is part of candidate selection. Notifications accelerate updates and polling recovers missed hints. [Tracking implementation](src/tracking/gateway.ts) · [Worker](src/worker.ts)

## AI usage log

ChatGPT and OpenAI Codex assisted with research, design, implementation, debugging, tests, deployment and documentation. This is a summary of the development work and the checks used to evaluate it. The [runtime support feature](#ai-support-at-runtime) is separate.

| Stage | AI assistance | Decision and verification |
|---|---|---|
| Design | Compared spatial stores, queue designs and delivery-routing research. | Kept dispatch work in PostgreSQL so the order and job commit together. Preserved nearest-first selection and applied route planning after assignment. [Design notes](docs/architecture.md#what-the-research-changed) |
| Backend implementation | Drafted TypeScript handlers, SQL transactions, migrations and worker logic. | Checked the final-slot race, geographic re-ranking, deadline after lock waits and duplicate acceptance with [real database tests](tests/core.test.ts). |
| Audit and debugging | Examined payment retries, GPS replays and empty rider requests through a proxy. | Kept raw-byte signature checks. Limited empty-body handling to rider decisions. Verified [regressions](tests/evaluator.test.ts) and [public HTTP behavior](docs/validation.md#public-https). |
| Support | Expanded English and Hinglish intent examples and exercised prompt injection and provider errors. | Restricted tools to owner-scoped reads and rendered responses from database facts. [Provider tests](tests/support.test.ts) use mocks. The public service runs without a hosted model key. |
| Testing and release | Built simulator workloads, helped configure Azure and Caddy, and drafted the walkthrough and submission documentation. | Compared claims with [recorded runs](docs/validation.md). Separated loopback, isolated VM and public HTTPS results. [Implementation history](PLAN.md) |
