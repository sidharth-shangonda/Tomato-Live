# Tomato Live delivery plan

The [README](README.md) tracks feature coverage, the [architecture guide](docs/architecture.md) explains the design, and the [validation record](docs/validation.md) separates measured results from deployment targets.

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

## Before public evaluation

1. **Provision only after budget approval.** Use the [selected configuration](docs/operations.md#hosting-decision) or an existing equivalent host. Configure a hostname and synthetic credentials.
2. **Verify the release on the host.** Start the Compose services, check TLS, test SSE over the public proxy and run a synthetic order. Run load tests on a separate staging database and record host CPU, memory and queue age.
3. **Check recovery and monitoring.** Confirm off-host backups, test restore, verify alerts for unavailable workers, parked work and disk usage, then record the deployed commit and public URL.
4. **Decide whether to enable hosted inference.** The local model works without paid inference. If a hosted model is enabled, test it with synthetic questions, provider timeouts and a defined spend limit.
5. **Keep the deployment isolated.** Preserve the exact evaluation hook and mock secret throughout the authorized evaluation period. Disable test actor creation before any reuse outside that environment.

## Growth criteria

Repeat the [same benchmark](docs/validation.md) before changing infrastructure. Increase worker count when due work is accumulating and database capacity remains available. Profile spatial queries and connection usage before splitting the location store. Add a distributed rate limiter when multiple API replicas need one shared quota. Require a tested database failover plan before accepting a host-level availability target.
