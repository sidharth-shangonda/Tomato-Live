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

## Azure deployment

**25 December 2026** · [Live API docs](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com/docs) · [Verification record](validation.md#azure-verification) · [Measurements](benchmarks/azure-live.json)

**API base URL** [https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com](https://tomato-live-b858260.indonesiacentral.cloudapp.azure.com)

Application [`b858260`](https://github.com/sidharth-shangonda/Tomato-Live/commit/b858260b50c403c63865b139f61fa215aecb505c) · [Verify backend passed](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51648513412) · Public API health passed on [manual](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51819355037) and [scheduled](https://github.com/sidharth-shangonda/Tomato-Live/actions/runs/51814834302) runs.

The evaluation VM runs Ubuntu 24.04 in Indonesia Central, zone 2, on a `Standard_B2als_v2` with two vCPUs, 4 GiB RAM, 2 GiB swap, a 32 GiB Standard SSD and a static Standard IPv4 address. The VM uses student credits, has no automatic shutdown schedule and has budget notifications enabled. A budget alert does not stop resource usage. Keep the student spending limit enabled and check remaining credit through the evaluation window.

- The network security group admits public TCP 80 and 443. SSH uses public keys and a single operator IPv4 address. If that address changes, replace the old /32 before reconnecting. Keep password and root login disabled.
- The [Azure override](../deploy/compose.azure.yaml) removes the API port binding and puts Caddy and the API on a separate ingress network. In the private VM environment set `TRUST_PROXY=172.28.0.10` for both Caddy's fixed address and Fastify's allowlist. The API also joins the default network for direct PostgreSQL access. The [Caddyfile](../deploy/Caddyfile) serves the existing Swagger UI at the exact root path and keeps `flush_interval -1` for streaming.
- The VM runs PostgreSQL 17.5 with PostGIS 3.5.2, one API and two independent dispatch workers. The migration job exits successfully. With the default pool limits of 10 and 3, the API and workers together can use 19 sessions including one listener per process. Allow extra sessions for maintenance and verification.
- The VM generated the private `.env.compose` with mode 600. Use `EVAL_ENABLED=true`, the mock payment secret, the assigned DNS hostname in `DOMAIN` and an empty `OPENAI_API_KEY`. Never publish a resolved Compose config or reuse this synthetic instance for real payments.
- Long-running containers use `restart: unless-stopped`. Docker rotates JSON logs at 10 MiB and retains three files per container. The VM has synchronized time and unattended security updates enabled.
- At 02:17 UTC daily, cron runs a private custom-format `pg_dump`, verifies the archive listing and retains seven daily dumps on the VM. The manual run passed. These backups share the VM's failure domain. No off-host backup or automatic failover is configured.

Use the base Compose file and Azure override together. Run these read-only checks from the deployment checkout.

```sh
docker compose --env-file .env.compose -f compose.yaml -f deploy/compose.azure.yaml --profile https ps
docker compose --env-file .env.compose -f compose.yaml -f deploy/compose.azure.yaml --profile https exec -T api npm run audit
```

The live run verified all three hooks twice, with replacement offers at 30.774 s and 30.790 s, zero violations across 15 checks and two transient 502 responses during the planned restart. Preserve the database and certificate volumes across releases. Never remove volumes when restarting or replacing containers.

### Earlier hosting review

Northflank Sandbox required card verification. Its empty project and the candidate templates below are separate from the live Azure deployment.

| Option reviewed | Fit for this service |
|---|---|
| [Northflank Sandbox](https://northflank.com/pricing) | Advertises always-on workloads, two services, two jobs and one database within $20 of free resources per month. Its [PostgreSQL documentation](https://northflank.com/docs/v1/application/databases-and-persistence/deploy-databases-on-northflank/deploy-postgresql-on-northflank) lists PostGIS. Confirm it can be enabled for the selected database before launch. |
| [Azure for Students](https://azure.microsoft.com/en-gb/pricing/offers/ms-azr-0170p) | Eligible students can obtain $100 of credit for 12 months without a card. [Services stop when credits expire or run out](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/azurestudents-subscription-disabled). Check the actual balance and expiry. Avoid any pay-as-you-go upgrade. |
| [Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) | A VM can run the stack, but limited capacity and possible reclamation of idle instances are material risks for a low-traffic evaluation. |
| [Render free services](https://render.com/docs/free) | The web instance sleeps after 15 idle minutes and the free database expires after 30 days. That is shorter than the planned evaluation window. |
| [Koyeb Free](https://www.koyeb.com/docs/run-and-scale/scale-to-zero) | The instance scales to zero after one hour without traffic, interrupting background dispatch. |
| Temporary HTTPS tunnels | [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) lack SSE support. [localhost.run](https://localhost.run/docs/faq) rotates free hostnames. [Pinggy Free](https://pinggy.io/) permits a one-hour test. None provides the required stable origin. |

### Launch on a free Northflank team

The following request templates match the shapes in `@northflank/js-client` 0.13.1. They have been checked offline only. The resource sizes come from the London Sandbox forms on 24 December. **Plan identifiers alone do not guarantee a zero price.** Recheck the plan and resource estimate before provisioning.

| Resource | Prepared settings |
|---|---|
| [Database](../deploy/northflank/postgres.json) | One private PostgreSQL 17 instance, 0.2 shared vCPU, 512 MB memory, 6 GB disk. Confirm PostGIS availability after creation. |
| [Runtime secret group](../deploy/northflank/environment.template.json) | Use a private copy or the dashboard. Replace both `REPLACE` values with independent secrets there. Keep this project dedicated to Tomato Live because the group is project-wide. |
| [Combined service](../deploy/northflank/api.json) | One replica, 0.1 shared vCPU, 256 MB memory. The 128 MiB old-space setting limits one part of the Node heap. It does not cap process memory. The service form requires a Git connection. Limit access to this repository. |

1. Complete the [CLI browser login](https://northflank.com/docs/v1/api/use-the-cli) or sign into the dashboard. Confirm the active team is on Developer Sandbox and the existing project is `default` in `europe-west`. Stop if the account is unverified, quota is insufficient, or a paid plan or charge is required. Keep the database private.
2. Add PostgreSQL with PostGIS on a free plan in the project. Prefer PostgreSQL 17. Check that `SELECT name,default_version FROM pg_available_extensions WHERE name='postgis'` returns a row. Enable the extension with a database owner if the application role cannot. The migrations use raw PostgreSQL connections with session-scoped LISTEN. Avoid a transaction-pooling URL.
3. Follow the [Node deployment guide](https://northflank.com/guides/how-to-deploy-a-nodejs-application) for linking `POSTGRES_URI` to `DATABASE_URL` in a runtime secret group. Generate an independent `JWT_SECRET` with `openssl rand -hex 32`. For protected monitoring generate another value as `METRICS_TOKEN`. Keep credentials out of build arguments and Git. Set `PAYMENT_WEBHOOK_SECRET` to the published mock value `whsec_aiopen_r2_test`, `EVAL_ENABLED=true`, `HOST=0.0.0.0` and `PORT=3000`. Leave `OPENAI_API_KEY` empty.
4. Create one combined service from [the public Git repository](https://github.com/sidharth-shangonda/Tomato-Live) using the root Dockerfile, one free replica and the runtime command `node dist/src/managed.js`. Confirm the build revision before release and disable unattended changes during judging. The [entry point](../src/managed.ts) applies checksum-verified migrations under the database advisory lock and starts one worker loop and the API with separate pools. They restart together. The default Docker command starts only the API because Compose provides the other processes separately.
5. Publish only HTTP port 3000. Northflank [assigns a hostname and TLS certificate](https://northflank.com/docs/v1/application/network/configure-ports). Configure [HTTP probes](https://northflank.com/docs/v1/application/observe/configure-health-checks) on `/health/live` for liveness and `/health/ready` for readiness. Allow startup time for the initial migrations. Route traffic only once readiness returns 200.
6. Verify the issued origin from outside the service. Run write tests once on a fresh evaluation instance with synthetic actors, then run `npm run audit` inside the deployed container. Keep the mock secret in the test client environment. Record the actual origin and release revision only after the tests pass.

```sh
export TOMATO_PUBLIC_URL="https://$ISSUED_HOSTNAME"
export SMOKE_BASE_URL="$TOMATO_PUBLIC_URL"
export PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
npm ci
npm run build
npm run probe
npm run evaluate
npm run smoke
```

### Availability through 31 January 2027

The repository variable `TOMATO_PUBLIC_URL` holds the HTTPS origin above without a trailing slash. The [public health workflow](../.github/workflows/public-health.yml) checks liveness, readiness, the OpenAPI contract and unauthorized rider access at minutes 13 and 43 of each hour in December and January. Only one scheduled run was recorded between 09:02 and 17:03 UTC on 25 December. It passed. The VM also runs the same read-only probe on a systemd timer at those minutes. Check `systemctl list-timers tomato-https.timer` and `journalctl -u tomato-https.service` on the VM. The on-host check cannot detect a complete VM outage.

Scheduled network checks end at 00:00 UTC on 1 February 2027. After judging, review the deployment and preserve required backups before retiring resources. Deallocate the VM to stop compute usage. The managed disk and static public IP continue to consume credit until released.

The probe retries a failed check once and exits unsuccessfully on a second failure. It performs no synthetic writes. Check GitHub Actions failures and provider events, verify quota and database free space regularly, and keep a private backup. [Standard GitHub-hosted runners are free for public repositories](https://docs.github.com/en/actions/concepts/billing-and-usage). [Scheduled runs can be delayed or dropped](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule). A successful check establishes availability at the observation time only. Docker restarts exited processes. Investigate unhealthy processes that remain running. The workflow neither provisions infrastructure nor guarantees future uptime.

## Host an evaluation environment on an existing VM

1. Use a Linux amd64 server with Docker Engine, the Docker Compose plugin and Node.js 22.16+ for the setup script. Point the chosen DNS name to that machine. Allow inbound TCP 80 and 443 and restrict administrative access. Keep PostgreSQL private.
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
| `DATABASE_URL` | Direct or session-mode PostgreSQL with PostGIS. Both API and worker use session-scoped `LISTEN`. Never use transaction-mode PgBouncer. Use verified TLS when the database is remote. |
| `DB_POOL_MAX`, `WORKER_POOL_MAX` | Integer bounds 1–100 per pool. Defaults 10 and 3. Add one listener per API and one per worker. The managed template explicitly sets 4 and 1 for up to seven runtime sessions. Its single migration client closes before serving. Budget separately for overlapping replicas, administration and backups. |
| `TRUST_PROXY` | Defaults to `false`. In the API runtime, allow only exact trusted proxy IPs or CIDRs separated by commas. Never use `true` or a hop count such as `'1'`. The local Compose template leaves trust disabled. Verify the nearest untrusted client is used for IP limits after configuring ingress. |
| `MIGRATION_DATABASE_URL` | Optional privileged migration connection for native use. The Compose migrator uses its own DB login. |
| `TEST_DATABASE_URL`, `BENCH_DATABASE_URL` | Dedicated databases ending in `_test` and `_bench`. Their role must be able to create schemas, run migrations and terminate its own test connections. |
| `POSTGRES_PASSWORD`, `APP_PASSWORD` | Compose-only database passwords generated as URL-safe hex. The init script provisions the runtime role and scratch databases when the volume is first created. A changed env file alone cannot rotate an existing database password. |
| `JWT_SECRET` | Independent random secret, minimum 32 bytes. Keep it stable between API replicas. Changing it invalidates tokens. Evaluation tokens last 24 hours. |
| `PAYMENT_WEBHOOK_SECRET` | Required signing key. The mock evaluator key is public. Never connect this endpoint to real payment processing. |
| `EVAL_ENABLED` | Only the exact string `true` registers the actor endpoint. The native example disables it. The local Compose generator enables it. |
| `HOST`, `PORT`, `PUBLIC_PORT` | Native address defaults to `127.0.0.1:3000`. The container listens on port 3000. `PUBLIC_PORT` changes the Compose loopback port. |
| `DISPATCH_RADIUS_METERS`, `DISPATCH_POLL_MS` | Defaults are 5,000 m and 200 ms, with a small idle jitter. The benchmark uses 80 ms. |
| `BATCH_ENABLED`, `SURGE_ENABLED` | Both default on. Set either to `false` and restart API and workers to disable the feature. |
| `OPENAI_API_KEY`, `SUPPORT_MODEL`, `SUPPORT_TIMEOUT_MS` | Leave the key unset for `LOCAL_TOOLS` and zero provider calls. Both entry points accept a runtime secret to opt into potentially billable `MODEL_TOOLS`. Keep it out of templates. Choose a model supporting [strict function calls](https://developers.openai.com/api/docs/guides/function-calling/). Timeout defaults to 2,500 ms (1–15,000 ms). The fifth concurrent request, errors and invalid calls use `FALLBACK`. |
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
