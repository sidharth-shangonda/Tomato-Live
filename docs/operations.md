# Operation and deployment

## Boundaries

The included Compose deployment is for an isolated evaluation system. It publishes only the HTTP port on the host loopback by default. The optional Caddy profile handles public TLS. One machine and a local volume form one failure domain. Store backups off the host. Start an independent staging environment before a public evaluation.

```mermaid
flowchart LR
  E[Evaluator and clients] -->|HTTPS| C[Caddy]
  C -->|REST and SSE| A[Fastify API]
  A -->|orders, payments, GPS| P[(PostgreSQL and PostGIS)]
  P -->|notifications and reads| A
  W1[Dispatch worker 1] -->|claim due work| P
  W2[Dispatch worker 2] -->|claim due work| P
  M[One-shot migrator] --> P
  H[Optional monitor] -->|health and protected metrics| A
  H -->|JSON alerts and recoveries| J[Local logs]
  A -. optional tool selection .-> L[Hosted model]
```

## Hosting decision

**Selected for evaluation** — a DigitalOcean Basic regular Droplet in Bangalore, Linux amd64, one shared vCPU, 2 GiB RAM and 50 GiB SSD. Run the same Compose layout used in CI, with Caddy in front of one API process, two workers and a private PostGIS database. Confirm stock and run a staging load test before relying on this size. Single-host operation requires patching, database backups and manual recovery. No resource has been purchased.

| Option reviewed | Fit for this service |
|---|---|
| [DigitalOcean Basic](https://www.digitalocean.com/pricing/droplets) | The published bundle costs $0.01786 per hour with a $12 monthly cap. Weekly percentage-based backups add 20%. It runs the tested service layout without requiring a separate managed worker or database contract. |
| [Render free services](https://render.com/docs/free) | The web instance sleeps after 15 idle minutes and the free database expires after 30 days. That is shorter than the planned evaluation window. |
| [Railway Hobby](https://docs.railway.com/pricing/plans) | $5 per month includes $5 of usage. Actual usage of the always-on processes and storage determines the total. A fixed bundle makes the initial evaluation budget easier to estimate. |

For a conservative estimate starting 22 December 2026 IST, allow 246 billable hours before January UTC and a full January monthly cap. Using the published rate, `(246 × $0.01786 + $12) × 1.20 ≈ $19.67` through 31 January 2027. This estimate excludes taxes, domain registration, excess transfer, separate backup storage and any hosted AI charges. Recheck provider pricing when provisioning. The server would keep incurring charges until removed.

## Host an evaluation environment

1. Use a Linux amd64 server with Docker Engine, Compose v2 and Node.js 22.16+ for the setup script. Point the chosen DNS name to that machine. Allow inbound TCP 80 and 443 and restrict administrative access. Keep PostgreSQL private.
2. Clone the intended Git commit. Run `npm run setup:compose` in the checkout. Back up the generated `.env.compose` securely. The setup script leaves an existing file intact. Use a separate checkout and volume for each environment. Set `DOMAIN` to your DNS name without a scheme or path.
3. Set `EVAL_ENABLED=true` and the published evaluation secret only on the synthetic instance. Leave `OPENAI_API_KEY` unset for local tool selection. Shell environment variables override Compose env files. Check the shell for unintended overrides before launching.
4. Start the services and verify the public network path from outside the host. This example assumes `DOMAIN` is also exported in the current shell.

```sh
docker compose --env-file .env.compose --profile https config --quiet
docker compose --env-file .env.compose --profile https up --build --wait --scale worker=2
curl -fsS "https://$DOMAIN/health/live"
curl -fsS "https://$DOMAIN/health/ready"
curl -fsS "https://$DOMAIN/docs/openapi.json" >/dev/null
docker compose --env-file .env.compose exec -T -e SMOKE_BASE_URL="https://$DOMAIN" api npm run smoke
docker compose --env-file .env.compose exec -T api npm run audit
```

The separate `npm run evaluate` command exercises an actual offer timeout using the same base URL and secret. Run it on a fresh evaluation instance with no other active riders near the sample location. The smoke script writes a synthetic receipt and calls the configured support provider. Only point it at an authorized test environment. A successful run over HTTPS checks that the proxy flushes SSE events. Verify DNS, certificate renewal, firewall rules, free disk space, backup status and uptime throughout the evaluation period. The public GitHub repository and its runners do not provide persistent API hosting.

## Settings

| Setting | Purpose |
|---|---|
| `DATABASE_URL` | Direct PostgreSQL connection for API and workers. The listener needs a session connection. Use verified TLS when the database is remote. |
| `MIGRATION_DATABASE_URL` | Optional privileged migration connection for native use. The Compose migrator uses its own DB login. |
| `TEST_DATABASE_URL`, `BENCH_DATABASE_URL` | Dedicated databases ending in `_test` and `_bench`. Their role must be able to create schemas, run migrations and terminate its own test connections. |
| `POSTGRES_PASSWORD`, `APP_PASSWORD` | Compose-only database passwords generated as URL-safe hex. The init script provisions the runtime role and scratch databases when the volume is first created. A changed env file alone cannot rotate an existing database password. |
| `JWT_SECRET` | Independent random secret, minimum 32 bytes. Keep it stable between API replicas. Changing it invalidates tokens. Evaluation tokens last 24 hours. |
| `PAYMENT_WEBHOOK_SECRET` | Required signing key. The mock evaluator key is public. Never connect this endpoint to real payment processing. |
| `EVAL_ENABLED` | Only the exact string `true` registers the actor endpoint. The native example disables it. The local Compose generator enables it. |
| `HOST`, `PORT`, `PUBLIC_PORT` | Native address defaults to `127.0.0.1:3000`. The container listens on port 3000. `PUBLIC_PORT` changes the Compose loopback port. |
| `DISPATCH_RADIUS_METERS`, `DISPATCH_POLL_MS` | Defaults are 5,000 m and 200 ms, with a small idle jitter. The benchmark uses 80 ms. |
| `BATCH_ENABLED`, `SURGE_ENABLED` | Both default on. Set either to `false` and restart API and workers to disable the feature. |
| `OPENAI_API_KEY`, `SUPPORT_MODEL`, `SUPPORT_TIMEOUT_MS` | Optional Responses API tool choice. Choose a model available to your account that supports strict tool calls. Default timeout is 2,500 ms. Use a scoped key and set a provider spend limit. |
| `SMOKE_BASE_URL` | HTTP(S) origin for a smoke test, defaulting to local loopback. |
| `METRICS_TOKEN` | Optional 64-character lowercase hex token for `GET /metrics`. Use a fresh `openssl rand -hex 32` value independent of all other credentials. New Compose setups generate it once. |
| `SSE_MAX_STREAMS` | Per-API stream limit, default 1,000. Each customer also has a limit of eight concurrent streams. The lower limit applies. |
| `MONITOR_BASE_URL` | Native monitor target, default `http://127.0.0.1:3000`. Compose uses `http://api:3000` internally. Use HTTPS for remote origins. |
| `MONITOR_DISK_PATH` | Optional path visible to the native monitor. Choose a directory on the actual data volume. Omit to skip the disk check. |

## Health and diagnostics

- `GET /health/live` indicates that Fastify responds. `GET /health/ready` also requires all migration filenames and a heartbeat from a worker in the last ten seconds, recorded since PostgreSQL started. The migrator checks file digests.
- `GET /metrics` accepts a one-hour admin JWT or a configured `X-Metrics-Token` header. Send one credential at a time. The monitoring token grants no access to order data. With an empty `METRICS_TOKEN` only the admin JWT works. In a private shell run `ADMIN_TOKEN=$(npm run --silent admin)` or the Compose equivalent below. The command creates an admin identity. Never place tokens in query strings or commit them.
- Watch `tomato_parked`, `tomato_incidents`, `tomato_oldest_wait_seconds`, `tomato_online`, `tomato_held` and `tomato_batches`. The HTTP histogram and support counters are per API process. The database counts are shared across replicas. Avoid summing shared counts across scrapes.
- Rate limits use per-process token buckets. They reset on restart. Each authenticated path is keyed by actor. Seeds and payments use the immediate peer address. A reverse proxy may combine public users into one bucket. Enforce additional global limits at a trusted edge when scaling horizontally. Responses include `Retry-After` on 429.
- Unexpected request failures log the route and error code. Correlate the `X-Request-Id` header with the JSON error’s `request_id`. Avoid logging headers, support text, signatures or GPS details.

```sh
ADMIN_TOKEN=$(docker compose --env-file .env.compose exec -T api npm run --silent admin)
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3000/metrics
unset ADMIN_TOKEN
docker compose --env-file .env.compose logs --tail 100 api worker
```

### Running the monitor

For a native build, put an independent `METRICS_TOKEN` in `.env`, restart the API and run `npm run monitor -- --once`. A nonzero exit means at least one condition is unhealthy or the configuration is invalid. Run `npm run monitor` in a separate process to keep checking. The optional `MONITOR_DISK_PATH` applies to the filesystem on which the monitor runs. The Compose profile omits this check because the monitor container has no access to PostgreSQL's volume.

Fresh Compose setups already contain a generated key. If upgrading, add a new `METRICS_TOKEN` to the existing private `.env.compose` and recreate the API with that environment. The following starts both workers and the monitor.

```sh
docker compose --env-file .env.compose --profile monitoring up --build --wait --scale worker=2 api worker monitor
docker compose --env-file .env.compose exec -T monitor node dist/src/monitor.js --once
docker compose --env-file .env.compose logs --tail 50 monitor
```

The [monitor](../src/monitor.ts) samples again five seconds after each probe cycle. HTTP probes time out after four seconds and refuse redirects. Two consecutive unhealthy observations emit one `firing` record. A healthy observation emits `resolved`. Missing measurements cannot resolve an existing alert. Once per minute the process also logs the current unhealthy conditions. These JSON records go to standard output. External paging and an independent uptime check still require deployment-specific configuration.

| Condition | When it fires | First check |
|---|---|---|
| `api_down`, `not_ready`, `metrics_unavailable` | Liveness, readiness or authenticated metrics fails | Check process and database logs, worker heartbeat, migrations and the matching monitoring token. |
| `no_worker`, `delayed_jobs`, `overdue_holds` | No current worker, an eligible job over five seconds late, or a hold over five seconds past expiry | Look for blocked transactions and worker errors. Inspect job due times before scaling. |
| `parked_work`, `open_incidents` | At least one parked job or unresolved incident | Inspect the affected order, timeline and payment ledger before intervening. |
| `delayed_dispatch` | Oldest dispatch wait exceeds 60 seconds | Check online rider supply, slot utilization, radius and retry reason. |
| `pool_pressure`, `stream_pressure` | Pool waiters exist or open streams reach 90% of the API limit | Check slow queries, active streams and memory. New streams at the instance cap get 503 with a five-second retry hint. |
| `disk_low`, `disk_unavailable` | Optional filesystem has less than 15% free or cannot be measured | Verify the mount and backup status. Check growth of data, WAL and logs. |

### Recovery

Workers acquire the order row before making a decision. A terminated connection rolls back its uncommitted claim. The watchdog reconstructs missing jobs from committed state each second. A job that repeatedly raises application database errors gets exponential backoff and is parked after six failures. Supply shortages, contention and network interruptions leave the job eligible for another attempt.

Runtime pools allow three seconds to connect. PostgreSQL limits normal statements to five seconds and the client limits each query read to seven seconds. A timed-out transaction discards its connection. A lost reply to `COMMIT` leaves the caller uncertain whether the write succeeded. Check the current order state before retrying a transition. Reuse the original idempotency key for creation and event ID for payment. Each notification connection probes every five seconds with a three-second deadline and reconnects after a failure. Tracking clients should reconnect on disconnect to obtain a fresh snapshot.

Run `PG_BIN="$(pg_config --bindir)" npm run recovery` as a non-root user on a native installation with PostgreSQL 17, PostGIS, `initdb` and `pg_ctl`. The [drill](../simulator/recovery.ts) creates a private temporary cluster and a loopback TCP proxy, stalls and drops the link, then immediately stops and restarts only that temporary cluster. Connection errors on stderr are expected. The final JSON and exit status report the result. The command never restarts the configured application database.

Inspect `work`, `timeline`, `offers` and `incidents` before intervening. After fixing a persistent fault, a database operator can run this transaction with the affected order ID as a psql variable. This only reactivates a parked job for the current generation.

```sql
BEGIN;
SELECT id FROM orders WHERE id = :'order_id' FOR UPDATE;
UPDATE work w SET parked=false, faults=0, run_at=clock_timestamp(), last_reason=NULL
FROM orders o
WHERE w.order_id=o.id AND o.id=:'order_id' AND w.parked
  AND o.status='READY' AND w.generation=o.generation
RETURNING w.order_id,w.kind,w.generation;
COMMIT;
```

A rider who goes silent after pickup retains custody. The watchdog records a `CUSTODY_OFFLINE` incident after three minutes. Investigate directly before any manual correction. Payment and cancellation conflicts can create `EXTRA_SUCCESS` or `REFUND_REVIEW` incidents. Reconcile with the mock ledger before marking them resolved. Disabling a rider stops new offers. Re-enabling the login also requires an operator to set `riders.accepting=true` to restore dispatch.

### Backups and releases

Use the same PostGIS version on the restore target. For a local evaluation checkout, export a private dump before replacing the application image. The default Compose role owns the migration objects. Provision the runtime role on the restore host before loading permissions.

```sh
umask 077
docker compose --env-file .env.compose exec -T db pg_dump -U postgres -Fc tomato_live > tomato-live.dump
```

Store the dump encrypted outside the repository. Restore into a **new empty** database with `pg_restore --exit-on-error --no-owner`. Run migrations and `npm run audit` against the restored database, compare receipt and payment counts, then test a synthetic order. Never start restored workers against a live external provider until the database is reconciled.

For an upgrade, back up the volume, stop writes during incompatible migrations, rebuild from a reviewed commit, run the one-shot migrator and check readiness and smoke results. Keep old images and the corresponding schema backup. Applied migration files are immutable. Use a new migration for corrections. The default single-host setup has no automatic failover or point-in-time recovery.
