# Tomato Live delivery plan

The [README](README.md) tracks feature coverage, the [architecture guide](ARCHITECTURE.md) explains the design, and the [validation record](docs/validation.md) separates measured results from deployment targets.

## Implemented milestones

| Stage | Result | Implementation history |
|---|---|---|
| 1 · Persistence and identity | PostgreSQL and PostGIS migrations, physical capacity slots, typed JWT roles and an idempotent payment ledger | [74f1ee2](https://github.com/sidharth-shangonda/Tomato-Live/commit/74f1ee2) |
| 2 · REST and dispatch | Evaluation hooks, orders, geographic matching, asynchronous expiry, recovery and the initial race suite | [60bd4fe](https://github.com/sidharth-shangonda/Tomato-Live/commit/60bd4fe) |
| 3 · Tracking and support | SSE ownership, freshness, ETA, support tools and classification | [d192cd9](https://github.com/sidharth-shangonda/Tomato-Live/commit/d192cd9) |
| 4 · Safety and bonus verification | Lifetime assignment guard, offline behavior, route and provider boundary tests | [b6c45c4](https://github.com/sidharth-shangonda/Tomato-Live/commit/b6c45c4) |
| 5 · Simulation | Moving riders, saturation, deliberate failures and two audit checkpoints | [6a2cc50](https://github.com/sidharth-shangonda/Tomato-Live/commit/6a2cc50) |
| 6 · Packaging | Docker runtime, Compose, native start command, operational smoke test and GitHub Actions | [845745d](https://github.com/sidharth-shangonda/Tomato-Live/commit/845745d) · [f1cf792](https://github.com/sidharth-shangonda/Tomato-Live/commit/f1cf792) |
| 7 · Regression coverage | Eight concurrent workers, geographic re-ranking, incident recovery, shared-route privacy and response schema checks | [ab8e8de](https://github.com/sidharth-shangonda/Tomato-Live/commit/ab8e8de) · [0811538](https://github.com/sidharth-shangonda/Tomato-Live/commit/0811538) |
| 8 · Evaluator audit | Regression fixes, real-clock reassignment, 15 consistency checks and a 50,000-interval history fixture | [Audit results](docs/validation.md) · [HTTP client](simulator/evaluate.ts) |
| 9 · Load and failures | Whole-order HTTP workload, 300 tracking streams, a TCP interruption and an immediate PostgreSQL shutdown in a disposable cluster | [Endurance](simulator/endurance.ts) · [Streams](simulator/streams.ts) · [Recovery](simulator/recovery.ts) |
| 10 · Operations | Database read deadlines, reconnect probes, instance stream cap, health and metrics sampling, local alerts and recovery records | [Implementation](https://github.com/sidharth-shangonda/Tomato-Live/commit/28039c0) · [Alert guide](docs/operations.md#running-the-monitor) |
| 11 · Public HTTPS rehearsal | Tested the managed entry point, three evaluation hooks, tracking and delivery through a temporary tunnel. Fixed empty chunked accept and decline requests. | [Implementation](https://github.com/sidharth-shangonda/Tomato-Live/commit/468e18c) · [Report](docs/benchmarks/public-preview.json) |
| 12 · Backend hardening | Proxy trust, SSE recovery, configurable database pools and owner-scoped support with English and Hinglish intent selection | [Implementation](https://github.com/sidharth-shangonda/Tomato-Live/commit/b858260) · [Walkthrough](docs/walkthrough.md) |
| 13 · Azure deployment | HTTPS through Caddy, two workers, public hook and restart checks, isolated 200-order simulation | [Deployment](https://github.com/sidharth-shangonda/Tomato-Live/commit/38b3d8e) · [Azure results](docs/validation.md#azure-verification) |
| 14 · Submission checks | Incognito Swagger UI, contract parity, test credentials, full local suite and database audit | [Verification record](docs/validation.md#submission-checks) · [AI usage log](README.md#ai-usage-log) |

## During public evaluation

1. Keep the [Azure host](docs/operations.md#azure-deployment) available through 31 January 2027. Check student credit, VM capacity, backup completion and [external health checks](.github/workflows/public-health.yml). Keep the spending limit enabled.
2. Keep the synthetic actor hook and mock signing value available for evaluation. Use `LOCAL_TOOLS` without a hosted inference key. Disable the hook and replace evaluation credentials before any reuse.
3. Run load tests against isolated databases. Recheck readiness, authenticated streaming and the database audit after any service change.

## Growth criteria

Repeat the [same benchmark](docs/validation.md) before changing infrastructure. Increase worker count when due work is accumulating and database capacity remains available. Profile spatial queries and connection usage before splitting the location store. Add a distributed rate limiter when multiple API replicas need one shared quota. Require a tested database failover plan before accepting a host-level availability target.
