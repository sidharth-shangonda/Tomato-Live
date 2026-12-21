# Verification record

The checked-in reports are observations from a local development machine on 22 December 2026 IST. Each report includes the admission cutoff and the state after a bounded drain. These are synthetic tests of this implementation. The competition evaluator and a public deployment have yet to run.

## Reproducing the results

Follow the [setup instructions](../README.md#run-the-evaluator-locally). Use a dedicated test database and a separate benchmark database. Run the commands from the repository root. Keep the build and SQL files unchanged during a run.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run simulate
npm run simulate -- --mode=moving --orders=300 --riders=100 --seconds=120
npm run simulate -- --mode=saturation --orders=300 --riders=100 --seconds=120
npm run simulate -- --mode=faults --orders=200 --riders=100 --seconds=80 --drain=60
```

The final local suite passed 78 tests. The [GitHub workflow](../.github/workflows/ci.yml) runs tests against real PostgreSQL and PostGIS, builds the Docker targets, runs the real 30-second evaluator flow and a delivery smoke test against running services, audits that database and runs a smaller 24-order simulation. The full reports below are separate local experiments.

### Test coverage

| Suite | What the tests establish |
|---|---|
| [Core integration](../tests/core.test.ts) | Two API pools race identical order keys. Different orders compete for one payment event. Two workers are observed waiting on the last rider slot. Eight consumers compete for three slots. Tests cross cancellation with acceptance and pickup, recheck a closer rider after blocking, expire holds, recover missing jobs and resume parked work. |
| [Live API](../tests/live.test.ts) | Actor counts and flag, real response validation against OpenAPI, SSE ownership, cross-instance reconnect, stale and hidden fixes, ETA, batch privacy, unsupported AI output, rate limits, a database session terminated before commit and an accept blocked beyond its deadline. |
| [Units and generated cases](../tests/unit.test.ts) | Signed byte and time boundaries, invalid JSON, token refill, provider failover, the six valid two-order permutations and 300 generated route cases using seed 42. |
| [Evaluator regressions](../tests/evaluator.test.ts) | Malformed IDs and authorization, invalid dates and Unicode, exact integer fields, delayed and duplicate GPS, entry into range, cooldown, stale ETA, unsupported causes, per-owner stream quotas and deliberate history inconsistencies. |
| [Reservation history](../tests/history.test.ts) | 50,000 synthetic intervals, nested overlaps, simultaneous slot and order constraints, adjacent intervals, empty intervals and an open-ended hold. |
| [HTTP evaluation](../simulator/evaluate.ts) | The exact published actor request and response keys, real expiry and reoffer, parallel duplicate decisions, signed webhook retries, live tracking, ownership and terminal delivery. |
| [Smoke](../simulator/smoke.ts) | A live HTTP client signs a webhook, observes the payment gate, obtains and accepts an offer, reads streamed GPS, queries support and verifies the delivery receipt. |
| [Database audit](../src/db/audit.sql) | Checks live order and slot overlap, capacity, expired acceptance, payment gate, queue or custody consistency, historical overlap, illegal transitions, duplicate payment effects, history gaps, missing idempotency keys, duplicate assignments, status versus timeline, delivery proof and refund state. |

A separate native backup rehearsal used `pg_dump -Fc` and `pg_restore` into an empty scratch database. All three synthetic receipts and their payments survived. Migrations passed their digest check and all 15 audits returned zero violations.

## Independent HTTP check

With the application and workers running, set `EVAL_ENABLED=true` on the API and run `npm run evaluate` from a built checkout. The default is loopback. Set `SMOKE_BASE_URL` only for an authorized, isolated deployment. The client writes synthetic data and uses the configured mock webhook secret. It measures from just before sending READY, including polling and HTTP overhead. It checks that the first offer is still present at 25 seconds, then observes the replacement from 30 seconds onward. The database-level expiry tests separately cover the exact comparison and a blocked acceptance crossing the deadline.

The [recorded run](benchmarks/evaluator.json) observed the initial offer at 206 ms and the replacement at 30,418 ms, with 75 JSON requests. It observed an HTTP 409 for the late accept, retried the replacement eight times concurrently and finished with a terminal delivery event. The independent check brings only two seeded riders online for deterministic distance ranking. The four workload runs below exercise all 100 riders.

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

On a temporary table of 50,000 nonoverlapping synthetic reservations for 100 riders with two slots each, two local executions of the old query took 3,600 and 3,577 ms. Two executions of the new query took 56 and 55 ms. The [regression fixture](../tests/history.test.ts) uses the normal five-second statement timeout and also checks nested, touching and open intervals. These timings describe the audit query alone. A full day of 50,000 real orders has not been exercised.

## Interpretation

The scheduler uses a real database and real HTTP. The workload does not reproduce a city’s road network, cloud latency, a day of traffic, a large SSE fan-out or host failure. The raw CPU and peak RSS measurements cover only the combined API and simulator process. The per-process limiter, optional external model and public HTTPS path need separate deployment-level evaluation. These measurements establish behavior under the recorded workloads and give a baseline for rerunning on the selected host.
