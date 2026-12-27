# Verification record

## Submission checks

**27 December 2026 IST** · [Test logins](../README.md#test-logins) · [Architecture](../ARCHITECTURE.md) · [CI for `38b3d8e`](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51819800937)

| Environment | Observation |
|---|---|
| Public Azure URL | Chrome in a fresh incognito profile rendered Swagger UI at the root, including Authorize, the actor hook, payments, support and tracking. Unauthenticated GETs to the root, docs, both Swagger assets, OpenAPI JSON, liveness and readiness returned 200. |
| Public contract | `npm run probe` passed on the first attempt. The deployed OpenAPI JSON matched the parsed [repository contract](openapi.yaml). An unauthenticated rider inbox request returned 401. |
| Local, isolated PostgreSQL 17.12 and PostGIS 3.5 | `npm run typecheck`, `npm test` and `npm run build` passed. Vitest reported **158 passed in 7 files**. `npm audit --audit-level=high` reported `found 0 vulnerabilities`. |
| Local authenticated example | The OpenAPI `small` actor request returned 200. The new rider's JWT and ID returned 200 with `{"offers":[]}` from the rider inbox. |
| Local HTTP evaluator and smoke client | The evaluator saw an offer at 421 ms and a replacement at 30,613 ms. Late acceptance returned 409. The run exercised eight concurrent accepts, five signed payment submissions, live location updates and terminal closure. Both clients completed delivery using `LOCAL_TOOLS`. All 15 database audit counts were zero. |

The public recheck was read-only. The authenticated example and full order flows above used temporary local databases. The separate public end-to-end runs and isolated Azure VM load test are recorded below.

## Azure verification

**25 December 2026** · [Live Swagger UI](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs) · [Sanitized results](benchmarks/azure-live.json)

**API base URL** [https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com)

Application [`b858260`](https://github.com/sidharth-shangonda/Tomato-Live/commit/b858260b50c403c63865b139f61fa215aecb505c) · [Verify backend passed](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51648513412) · Public API health passed on [manual](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51819355037) and [scheduled](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51814834302) runs.

### Public HTTPS

These requests originated outside the VM and went through the public DNS name and Caddy with TLS certificate validation enabled. The application and test clients used the frozen revision. The deployment adds a Compose override and a Caddy rewrite for the exact root path. The competition's private evaluator has separate tests.

| Check | Observed result |
|---|---|
| Health, docs and access control | `/health/live`, `/health/ready`, `/docs` and `/docs/openapi.json` returned 200. Unauthenticated `/metrics` returned 401. TCP 80 and 443 were reachable. Ports 3000 and 5432 were unreachable. |
| First attempt | The client timed out waiting for a premature pickup request. The cause is undetermined. A synthetic rider completed the outstanding order through the normal HTTPS flow before retry. |
| [Evaluator](../simulator/evaluate.ts) | Two complete passes with 72 JSON requests each. Each seeded 100 riders, 10 restaurants and 200 customers, with two riders online. The first offer appeared at 335 ms before restart and 385 ms after. Both were present at 25 s. Replacements appeared at 30,774 ms and 30,790 ms. Each stale acceptance returned 409. |
| Concurrency and payment | In each pass eight parallel accepts of the replacement produced one accepted assignment. A modified payment body returned 401. Five identical signed webhook posts produced one payment event and one payment, confirmed in PostgreSQL. |
| [Smoke client](../simulator/smoke.ts) | A separate paid order reached `DELIVERED`. Tracking closed at the terminal frame. Support used `LOCAL_TOOLS` throughout. |
| Independent `curl -N` stream | Elapsed from starting curl, retry directive `retry: 3000` and snapshot at 584 ms, location with changed ETA at 1,948 ms, pickup at 2,680 ms, delivery at 3,361 ms and clean exit at 3,364 ms. The client sent each update only after receiving the prior frame. |
| Forwarded addresses | Sixteen invalid actor requests with different spoofed `X-Forwarded-For` values produced twelve 400s and four 429s. The same origin remained limited with another spoofed value while an independent origin received 400. The API trusts only Caddy's fixed IP. |
| Restart | Readiness sampled over HTTPS returned `200 → 200 → 502 → 502 → 200`. The last sample was 4,471 ms after starting the SSH restart command. The database and TLS containers remained up. The evaluator then passed again. |
| Database | All 15 checks from `npm run audit` inside the API container returned zero before and after restart. Six synthetic orders, including the interrupted one and both curl runs, finished with exactly one accepted assignment and payment each. The queue was empty. |

After adding the root rewrite, `/`, `/docs`, both Swagger assets, the API contract and both health endpoints returned 200. Metrics still required authentication. A second `curl -N` run received the retry directive and snapshot at 509 ms, a new location and ETA at 1,946 ms, pickup at 2,646 ms and delivery at 3,392 ms. It closed at 3,394 ms. All 15 checks remained clean.

### Isolated load on the Azure VM

The `verify` container ran `npm run simulate -- --mode=moving --orders=200 --riders=100 --seconds=60`. The simulator launches a separate API and two workers on a temporary schema in `tomato_bench`. HTTP latency here excludes public DNS, TLS and internet transit.

| Metric | Result |
|---|---|
| At 60 seconds | 200 orders, 198 assigned at least once, 177 delivered, 21 active and 2 held offers |
| After 66.964 seconds | 200 delivered, zero errors, zero waiting or parked jobs |
| API latency over 9,584 samples | p50 2.29 ms, p95 135.24 ms, p99 314.09 ms |
| Dispatch latency | Ready to offer p95 75.47 ms, ready to acceptance p95 999.58 ms |
| Safety and cleanup | Zero violations across 15 checks at both checkpoints. No scratch schema remained. |

The following local measurements and the expired tunnel rehearsal describe separate environments. Neither establishes continuous availability or a guaranteed throughput for the public host.

## Local verification · 25 December 2026 IST

| Check | Result |
|---|---|
| `npm run typecheck` and `npm run build` | Both exited 0 |
| `npm test` | **158 tests passed in seven files** with Vitest 4.1.12, up from the 104-test Phase 1.5 baseline |
| `npm audit --audit-level=high` | `found 0 vulnerabilities` at the time of the run |
| [Managed restart and HTTP hooks](benchmarks/managed-m7.json) | Two paid deliveries, zero queued jobs, zero violations across all 15 database checks |

The [evaluator](../simulator/evaluate.ts) created 100 riders, 10 restaurants and 200 customers, brought two riders online and posted the payment event five times. The initial offer appeared at 207 ms, was still visible at 25 s and was replaced at 30,432 ms. A stale accept returned 409. Eight concurrent accepts of the replacement led to one assignment. The customer saw GPS change and the stream closed on delivery. After a process restart the [smoke client](../simulator/smoke.ts) completed a second order against the same isolated PostGIS schema. Both clients used `LOCAL_TOOLS`. This run used Node 22.22.3 with a 128 MiB old-space limit and no cloud CPU or container memory limit.

### What the evaluator should expect

| Boundary | Expected behavior |
|---|---|
| Input | Request objects enforce `additionalProperties: false`. Unexpected fields fail with 400. A GPS timestamp outside the inclusive `[-30s, +5s]` database-clock window fails with `422 INVALID_OBSERVATION_TIME`. Omitted timestamps use receipt time. In-window stale observations and remembered ping IDs return `accepted: false`. |
| Privacy | After `DELIVERED`, the owner sees `rider_id: null` and no live ETA or location. The former rider gets 404 on the order read. |
| M7 | Default `LOCAL_TOOLS` and optional `MODEL_TOOLS` use the same owner-scoped reads and server rendering. Only fixed intent labels reach a configured provider. Saturation, 429, timeout and malformed calls produce `FALLBACK`. No live model was called. Intent tests cover examples, without estimating general language accuracy. |
| Bonuses | Batching proposes a feasible two-order route after assignment, preserving nearest-first selection. Surge tightens the retry-backoff cap from 15 s to 3 s plus jitter after a failed search under pressure. Rate limits apply per process. |
| Proxy | Default `TRUST_PROXY=false`. Only allow exact trusted proxy IPs or CIDRs. Both `true` and the hop count `'1'` fail startup. Verify SSE flushing and forwarded client identity on the chosen host. |
| Database | Use direct or session-mode PostgreSQL with PostGIS, never transaction-mode PgBouncer. Budget `DB_POOL_MAX` (default 10) + 1 dedicated `LISTEN` session per API and `WORKER_POOL_MAX` (default 3) + 1 per worker. The [candidate template](../deploy/northflank/api.json) and local rehearsal use 4 and 1, up to seven runtime sessions for one API and one worker. Allow extra capacity for rollouts and administration. |

## Reproducing the results

Follow the [setup instructions](../README.md#run-the-evaluator-locally). Use a dedicated test database and a separate benchmark database. Run the commands from the repository root. Keep the build and SQL files unchanged during a run.

```sh
npm ci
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
PG_BIN="$(pg_config --bindir)" npm run recovery
```

[GitHub Actions passed on the earlier revision 468e18c](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51091729820). The [workflow](../.github/workflows/ci.yml) builds the Docker targets, starts an API and two workers, runs the monitor probe and tests against PostgreSQL and PostGIS. It checks the HTTP evaluation, delivery smoke test, database audit, a 24-order simulation, 500 accelerated deliveries and 30 concurrent tracking clients. The full workloads below are separate local experiments. The [recovery drill](operations.md#recovery) requires a native non-root PostgreSQL installation with PostGIS.

### Test coverage

| Suite | What the tests establish |
|---|---|
| [Core integration](../tests/core.test.ts) | Two API pools race identical order keys. Different orders compete for one payment event. Two workers are observed waiting on the last rider slot. Eight consumers compete for three slots. Tests cross cancellation with acceptance and pickup, recheck a closer rider after blocking, expire holds, recover missing jobs and resume parked work. |
| [Live API](../tests/live.test.ts) | Actor counts and flag, real response validation against OpenAPI, SSE ownership, cross-instance reconnect, stale and hidden fixes, ETA, batch privacy, unsupported AI output, rate limits, a database session terminated before commit and an accept blocked beyond its deadline. |
| [Units and generated cases](../tests/unit.test.ts) | Signed byte and time boundaries, invalid JSON, token refill, provider failover, the six valid two-order permutations and 300 generated route cases using seed 42. |
| [M7 routing](../tests/support.test.ts) | English and Hinglish paraphrases, fixed provider input, invalid or multiple actions, quota errors and a stalled provider. The live suite also attempts an order switch, account revocation during selection and fabricated delay claims. |
| [Evaluator regressions](../tests/evaluator.test.ts) | Malformed IDs and authorization, invalid dates and Unicode, exact integer fields, delayed and duplicate GPS, entry into range, cooldown, stale ETA, unsupported causes, per-owner stream quotas and deliberate history inconsistencies. |
| [Reservation history](../tests/history.test.ts) | 50,000 synthetic intervals, nested overlaps, simultaneous slot and order constraints, adjacent intervals, empty intervals and an open-ended hold. |
| [Operations](../tests/operations.test.ts) | Managed startup with and without a mock key, pool limits, trusted proxies, request log redaction, monitoring credentials, alert deduplication, stream capacity, read timeout rollback and transient dispatch recovery. |
| [HTTP evaluation](../simulator/evaluate.ts) | The exact published actor request and response keys, real expiry and reoffer, parallel duplicate decisions, signed webhook retries, live tracking, ownership and terminal delivery. |
| [Smoke](../simulator/smoke.ts) | A live HTTP client signs a webhook, observes the payment gate, obtains and accepts an offer, reads streamed GPS, queries support and verifies the delivery receipt. |
| [Database audit](../src/db/audit.sql) | Checks live order and slot overlap, capacity, expired acceptance, payment gate, queue or custody consistency, historical overlap, illegal transitions, duplicate payment effects, history gaps, missing idempotency keys, duplicate assignments, status versus timeline, delivery proof and refund state. |

A separate native backup rehearsal used `pg_dump -Fc` and `pg_restore` into an empty scratch database. All three synthetic receipts and their payments survived. Migrations passed their digest check and all 15 audits returned zero violations.

## Evaluator walkthrough

Use the [technical defense sheet](walkthrough.md) for the SQL predicates, source locations and failure cases behind these steps.

1. Start a clean synthetic instance with the [README commands](../README.md#run-the-evaluator-locally). Open [Swagger UI](http://127.0.0.1:3000/docs) and locate the actor hook, rider inbox and signed webhook. The actor hook issues customer, restaurant and rider identities. Admin access stays out of the public hook.
2. Run `npm run evaluate` on a native build, or use the equivalent API container command. Follow the [assignment sequence](../README.md#from-ready-to-delivery) during the 30-second wait. Look for the first rider's stale 409, the replacement offer and delivery after eight concurrent acceptance requests.
3. Run `npm run smoke` to follow a second delivery through payment, tracking, support and terminal closure. The [support implementation](../src/support/routes.ts) reads the authenticated customer's order before rendering the answer.
4. Run `npm run audit` against that same application database. All 15 counts should be zero. The [overlap check](../src/db/audit.sql) inspects historical reservations, so releasing both slots at the end cannot conceal a double booking.
5. For the bonus features, compare [batch planning](../src/dispatch/route.ts), the retry interval in [dispatch SQL](../migrations/002_dispatch.sql) and [token buckets](../src/auth/limit.ts) with the core and live tests. The saturated workload shows what happens when all 200 physical slots are occupied.

## Independent HTTP check

With the application and workers running, set `EVAL_ENABLED=true` on the API and run `npm run evaluate` from a built checkout. The default is loopback. Set `SMOKE_BASE_URL` only for an authorized, isolated deployment. The client writes synthetic data and uses the configured mock webhook secret. It measures from just before sending READY, including polling and HTTP overhead. It checks that the first offer is still present at 25 seconds, then observes the replacement from 30 seconds onward. The database-level expiry tests separately cover the exact comparison and a blocked acceptance crossing the deadline.

The [recorded run](benchmarks/evaluator.json) observed the initial offer at 207 ms and the replacement at 30,207 ms, with 74 JSON requests. It observed an HTTP 409 for the late accept, retried the replacement eight times concurrently and finished with a terminal delivery event. The independent check brings only two seeded riders online for deterministic distance ranking. The four workload runs below exercise all 100 riders.

### Public HTTPS rehearsal

The [public report](benchmarks/public-preview.json) used the [managed entry point](../src/managed.ts) with one dispatch loop and a new schema in the local PostGIS benchmark database. The two clients used a temporary Pinggy HTTPS origin. The URLs and tokens are omitted because the hostnames are short-lived and the identities belong to the test instance.

An initial localhost.run tunnel timed out while reading the OpenAPI document. Through Pinggy the full evaluator passed with JSON decisions, but a separate smoke test using a bodyless accept returned HTTP 415. Request framing showed that `Content-Length: 0` had become `Transfer-Encoding: chunked` without a media type. The [parser](../src/orders/payments.ts) now checks for a truly empty untyped stream on rider decisions. Tests cover accept, decline, nonempty payloads, unsupported media types, GPS and payment requests.

After the fix the full managed run used 72 JSON requests in the evaluator. The first and replacement offers were observed at 1,432 and 31,423 ms. The late acceptance was rejected, all eight parallel replacement decisions succeeded and the owner received an updated location, changed ETA and final stream closure. The independent smoke test completed a second delivery using the bodyless decision. Both orders were paid and delivered, the queue was empty and all 15 database checks returned zero. The external read-only probe also passed. This validates proxy compatibility during the test window. The final host still needs its own evidence.

## Load and recovery

These historical results are from 22 December 2026 IST. The 50,000-order endurance test used **zero simulated travel time**. Its rate measures the local order lifecycle under accelerated completion. It cannot predict real delivery throughput or hosted capacity.

### Full order lifecycles

The [endurance client](../simulator/endurance.ts) uses a fresh benchmark schema and loopback HTTP. It rotates 1,000 customers and 110 restaurants, pings 60 stationary riders with two slots each and polls each rider’s inbox on a 325 ms cadence. Every order passes through creation, a signed payment, restaurant acceptance, READY, worker dispatch, rider acceptance, pickup and delivery. The client advances pickup and delivery immediately. It targets 140 new orders per second with at most 100 outstanding. The client, API and three dispatch loops with independent pools share one Node.js process. PostgreSQL runs separately. This setup measures an accelerated workload with abundant supply.

Timing starts after seeding and initial GPS registration. The HTTP distribution includes offer polls, periodic GPS and order actions. READY, offer and acceptance timestamps come from PostgreSQL. CPU covers the combined Node process over the workload and peak RSS is its process high-water mark. The checks start at the halfway delivery and run again after completion. Other local tests, including the moving-rider scenario, ran on the same host.

The [initial run](benchmarks/endurance-baseline.json) completed all 50,000 orders in 357.45 s with 420,215 successful HTTP requests and zero final violations. It preceded the database deadline changes and collected only a final audit. A subsequent session ended after 27,449 deliveries. That incomplete run contributes no timings or totals to the completed runs. Its isolated schema was removed and the workload restarted from zero.

The [completed repeat on 28039c0](benchmarks/endurance.json) delivered 50,000 paid orders in 357.47 seconds, averaging 139.87 orders per second. It recorded 50,000 HTTP 201 and 370,220 HTTP 200 responses. Peak outstanding work was 59 orders. All 50,000 accepted offers reached DONE. Zero expired offers or queued jobs remained. All 15 checks returned zero violations at both the midpoint and the end.

| Measurement | Samples | p50 | p95 | p99 | Maximum |
|---|---:|---:|---:|---:|---:|
| HTTP, ms | 420,220 | 1.02 | 8.47 | 12.71 | 84.95 |
| READY to offer, ms | 50,000 | 9.54 | 27.53 | 34.70 | 227.75 |
| READY to acceptance, ms | 50,000 | 198.78 | 317.43 | 338.10 | 526.09 |

The combined Node process consumed 145.87 CPU seconds and peaked at 257.16 MiB RSS. The client imposed the arrival rate, so this run gives no upper bound on throughput. The separate PostgreSQL server, production worker processes and host operating system need their own resource budgets.

The [moving-rider repeat](benchmarks/standard-repeat.json) ran in a second schema on the same machine during the restarted workload. All 200 orders were delivered in 66.930 seconds, with 9,582 successful JSON requests, 1,400 GPS writes, 40 duplicate accepts and 29 payment replays. The p95 READY-to-offer time was 76.49 ms. All 12 tracked orders produced a snapshot and terminal frame. Both sets of 15 audit checks were clean.

### Concurrent tracking

The [tracking test](../simulator/streams.ts) creates 300 distinct customers, 300 paid orders and 150 riders. An initial attempt to open 200 additional sockets at once received a TCP connection reset on a machine with a listen backlog of 128. The completed run opens groups of 25, checks the protected stream gauge at 100 and 300, and reconnects 30 clients with their last event IDs between two GPS rounds. This verifies sustained concurrency during the updates. An instantaneous burst of 300 new connections remains unverified.

The [stream report](benchmarks/streams.json) recorded 330 initial or reconnect snapshots. Their p95 was 8.90 ms. All 600 location events matched the correct order and expected rider coordinates and carried a changed ETA. GPS request start to client frame was 24.86 ms at p95 and 26.95 ms at p99. All 300 streams received a terminal frame and closed. The final stream gauge and all 15 violation counts were zero.

### TCP interruption and PostgreSQL restart

The [recovery test](../simulator/recovery.ts) runs a real API and worker through a loopback proxy to a newly initialized PostgreSQL cluster. It pauses existing sockets, drops the connections, restores connectivity and checks that the original rider can still accept the same offer. It then queues a second paid order, opens a transaction that deletes its job and writes an actor, and immediately stops PostgreSQL before commit. After restart it checks the missing uncommitted actor, queued job, original assignment, repeat acceptance, a reconnected tracking stream and two deliveries.

The [recovery report](benchmarks/recovery.json) shows readiness failed with 503 after 7,003 ms on a silent link, and also returned 503 during the TCP cut and database outage. Liveness returned 200 at every injected failure. The readiness and listener checks passed 1,526 ms after restoring the proxy and 1,535 ms from the start of the crash transaction through database restart. The reconnected client observed a snapshot, a new location and terminal delivery. Two payments, two assignments and two deliveries remained, with zero queued jobs and zero violations. These are individual local observations. Host loss and automatic failover were outside this test.

A separate local exercise stopped the only worker serving an isolated test API. The [monitor](../src/monitor.ts) observed successful liveness and failed readiness. After two unhealthy samples five seconds apart it emitted `not_ready` and `no_worker` once each. Another bad sample emitted no duplicates. Both alerts resolved after a new worker registered. The [operations suite](../tests/operations.test.ts) also tests alert transitions using controlled heartbeat and parked-job rows.

## Workload and measurements

Node.js 22.22.3, PostgreSQL 17.12 and PostGIS 3.5.6 ran on arm64 macOS. The simulator and Fastify shared one process on loopback. Two separate worker processes polled with an 80 ms base interval. Each run had an isolated schema, seed 42, 100 riders, 10 restaurants, up to 200 customers and two slots per rider. Both bonus flags were enabled. The standard and moving runs overlapped on the same machine, followed by the saturation and fault runs together. Each had its own schema and workers. Other validation was also running, so these measurements include shared host load.

The simulator sends GPS bursts every five seconds, staggers one-second offer polls and opens SSE connections for up to 12 early orders. It retries every tenth create, replays every seventh payment and overlaps accept calls for every fifth order that reaches that point. Successful trips use accelerated pickup and delivery timers. Coordinates follow synthetic circles. Wall-clock scheduling, UUIDs, locks and backoff jitter vary across runs.

| Raw report | Orders | Admission | Delivered at cutoff | Active / held / waiting at cutoff | Final outcome | Unexpected errors |
|---|---:|---:|---:|---:|---|---:|
| [Standard](benchmarks/standard.json) | 200 | 60 s | 178 | 20 / 2 / 0 | 200 delivered at 66.961 s | 0 |
| [Moving](benchmarks/moving.json) | 300 | 120 s | 284 | 16 / 0 / 0 | 300 delivered at 126.698 s | 0 |
| [Saturation](benchmarks/saturation.json) | 300 | 120 s | 0 | 200 / 0 / 100 | 200 assigned, 100 waiting | 0 |
| [Faults](benchmarks/faults.json) | 200 | 80 s | 161 | 15 / 12 / 0 | 188 delivered, 12 cancelled at 115.354 s | 0 |

The safety target for each invariant was zero violations. All 15 checks returned zero at both checkpoints in all four reports. In saturation, completing no trips keeps all 200 slots occupied. Waiting is the correct result for the other 100 orders. Only the 200 orders that received offers contribute to the saturation latency distribution.

| Scenario | READY to offer p50 / p95 / p99 (ms) | READY to acceptance p95 (ms) | HTTP p95 (ms) | Sampled queue lag p95 (ms) | SSE location p95 (ms) |
|---|---:|---:|---:|---:|---:|
| Standard | 35.14 / 78.47 / 88.90 | 999.29 | 21.94 | 36.57 | 15.00 |
| Moving | 31.05 / 78.68 / 91.07 | 1,004.16 | 15.32 | 23.93 | 18.00 |
| Saturation | 31.96 / 78.34 / 90.57 | 992.28 | 16.38 | 52.93 | 19.00 |
| Faults | 31.85 / 82.99 / 96.83 | 30,660.85 | 18.51 | 24.93 | 43.00 |

The moving run made 17,495 HTTP requests through the JSON client, including 2,600 GPS pings, 60 duplicate accepts and 43 replayed webhooks. The measured periodic ping average was 19.73/s after excluding initialization. The sampled peak was seven joint routes. SSE timing used 15 location events in this run. It measures server receipt to client observation on the same host. The JSON client latency histogram excludes SSE.

In the fault scenario the harness stopped polling and pinging for every twentieth rider from seconds 10 to 80, killed and replaced a worker, cancelled 12 orders and deliberately ignored 19 offers. There were 24 total expiries. Two HTTP 409 responses were confirmed as `RIDER_OFFLINE` by reading the revoked offer records. Neither offer had been accepted. All 12 monitored orders produced initial and terminal frames in each moving and fault run. Saturation produced 12 snapshots and no terminal frames, as expected. The long tail in acceptance includes the 30-second timeout. The simulator treats a rejection as expected only when the persisted offer proves expiry or the injected offline scenario caused revocation.

## History query at scale

The four full reports used the 15 checks in [d3c5c9a](https://github.com/sidharth-shangonda/Tomato-Live/commit/d3c5c9a). A subsequent [query improvement](https://github.com/sidharth-shangonda/Tomato-Live/commit/a32152f) replaced the historical self-join with a running maximum of earlier end times per order and per rider slot. It counts later overlapping reservations, so the number reported for an inconsistent dataset can differ from a count of pairs. Both checks require zero overlaps.

On a temporary table of 50,000 nonoverlapping synthetic reservations for 100 riders with two slots each, two local executions of the old query took 3,600 and 3,577 ms. Two executions of the new query took 56 and 55 ms. The [regression fixture](../tests/history.test.ts) uses the normal five-second statement timeout and also checks nested, touching and open intervals. These timings describe the audit query alone. The full HTTP workload is documented separately above.

## Interpretation

The scheduler uses a real database and real HTTP. Local tests omit the city’s road network, cloud latency, a 24-hour demand cycle and host failure. Resource measurements exclude the database and any separate child processes. The per-process limiter, optional external model and public HTTPS path need separate deployment-level evaluation. Repeat the workloads on the intended host before setting a capacity or availability target.
