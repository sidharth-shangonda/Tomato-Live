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

The final local suite passed 59 tests. The [GitHub workflow](../.github/workflows/ci.yml) runs tests against real PostgreSQL and PostGIS, builds the Docker targets, verifies a complete order against running services, audits that database and runs a smaller 24-order simulation. The full reports below are separate local experiments.

### Test coverage

| Suite | What the tests establish |
|---|---|
| [Core integration](../tests/core.test.ts) | Two API pools race identical order keys. Different orders compete for one payment event. Two workers are observed waiting on the last rider slot. Eight consumers compete for three slots. Tests cross cancellation with acceptance and pickup, recheck a closer rider after blocking, expire holds, recover missing jobs and resume parked work. |
| [Live API](../tests/live.test.ts) | Actor counts and flag, real response validation against OpenAPI, SSE ownership, cross-instance reconnect, stale and hidden fixes, ETA, batch privacy, unsupported AI output, rate limits, a database session terminated before commit and an accept blocked beyond its deadline. |
| [Units and generated cases](../tests/unit.test.ts) | Signed byte and time boundaries, invalid JSON, token refill, provider failover, the six valid two-order permutations and 300 generated route cases using seed 42. |
| [Smoke](../simulator/smoke.ts) | A live HTTP client signs a webhook, observes the payment gate, obtains and accepts an offer, reads streamed GPS, queries support and verifies the delivery receipt. |
| [Database audit](../src/db/audit.sql) | Checks live order and slot overlap, capacity, expired acceptance, payment gate, queue or custody consistency, historical overlap, illegal transitions, duplicate payment effects, history gaps, missing idempotency keys and duplicate assignments. |

A separate native backup rehearsal used `pg_dump -Fc` and `pg_restore` into an empty scratch database. The single delivered smoke receipt survived. Migrations passed their digest check and the 12 audits returned zero violations.

## Workload and measurements

Node.js 22.22.3, PostgreSQL 17.12 and PostGIS 3.5.6 ran on arm64 macOS. The simulator and Fastify shared one process on loopback. Two separate worker processes polled with an 80 ms base interval. Each run had an isolated schema, seed 42, 100 riders, 10 restaurants, up to 200 customers and two slots per rider. Both bonus flags were enabled.

The simulator sends GPS bursts every five seconds, staggers one-second offer polls and opens SSE connections for up to 12 early orders. It retries every tenth create, replays every seventh payment and overlaps accept calls for every fifth order that reaches that point. Successful trips use accelerated pickup and delivery timers. Coordinates follow synthetic circles. Wall-clock scheduling, UUIDs, locks and backoff jitter vary across runs.

| Raw report | Orders | Admission | Delivered at cutoff | Active / held / waiting at cutoff | Final outcome | Unexpected errors |
|---|---:|---:|---:|---:|---|---:|
| [Standard](benchmarks/standard.json) | 200 | 60 s | 178 | 20 / 2 / 0 | 200 delivered at 66.966 s | 0 |
| [Moving](benchmarks/moving.json) | 300 | 120 s | 284 | 16 / 0 / 0 | 300 delivered at 126.674 s | 0 |
| [Saturation](benchmarks/saturation.json) | 300 | 120 s | 0 | 200 / 0 / 100 | 200 assigned, 100 waiting | 0 |
| [Faults](benchmarks/faults.json) | 200 | 80 s | 161 | 15 / 12 / 0 | 188 delivered, 12 cancelled at 115.443 s | 0 |

The safety target for each invariant was zero violations. All 12 checks returned zero at both checkpoints in all four reports. In saturation, completing no trips keeps all 200 slots occupied. Waiting is the correct result for the other 100 orders. Only the 200 orders that received offers contribute to the saturation latency distribution.

| Scenario | READY to offer p50 / p95 / p99 (ms) | READY to acceptance p95 (ms) | HTTP p95 (ms) | Sampled queue lag p95 (ms) | SSE location p95 (ms) |
|---|---:|---:|---:|---:|---:|
| Standard | 35.17 / 81.06 / 93.18 | 989.90 | 22.18 | 19.33 | 19 |
| Moving | 30.13 / 77.52 / 87.57 | 1,000.15 | 15.55 | 21.71 | 20 |
| Saturation | 31.58 / 77.48 / 88.74 | 997.07 | 14.95 | 35.84 | 15 |
| Faults | 28.44 / 71.38 / 86.61 | 30,653.18 | 16.00 | 0.00 | 21 |

The moving run made 17,492 HTTP requests through the JSON client, including 2,600 GPS pings, 60 duplicate accepts and 43 replayed webhooks. The measured periodic ping average was 19.74/s after excluding initialization. The sampled peak was six joint routes. SSE timing used 15 location events in this run. It measures server receipt to client observation on the same host. The JSON client latency histogram excludes SSE.

In the fault scenario the harness stopped polling and pinging for every twentieth rider from seconds 10 to 80, killed and replaced a worker, cancelled 12 orders and deliberately ignored 19 offers. There were 24 total expiries. The long tail in acceptance includes the 30-second timeout. The simulator treats a rejection as expected only when the persisted offer proves expiry or the injected offline scenario caused revocation.

## Interpretation

The scheduler uses a real database and real HTTP. The workload does not reproduce a city’s road network, cloud latency, a day of traffic, a large SSE fan-out or host failure. The raw CPU and peak RSS measurements cover only the combined API and simulator process. The per-process limiter, optional external model and public HTTPS path need separate deployment-level evaluation. These measurements establish behavior under the recorded workloads and give a baseline for rerunning on the selected host.
