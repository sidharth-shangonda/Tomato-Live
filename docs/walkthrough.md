# Tomato Live technical defense sheet

**Opening answer.** PostgreSQL owns the order, rider capacity and next dispatch job. A worker can disappear between requests without losing a committed reservation. Notifications make updates faster. The database decides who can accept.

## Can two workers double-assign an order or overbook a rider?

1. **Claim the order.** READY queues work in the same transaction. Workers use `FOR UPDATE OF o SKIP LOCKED` on orders and recheck due work. A busy nearby rider still participates in ranking. [migrations/002_dispatch.sql:147–152](../migrations/002_dispatch.sql#L147-L152) · [src/dispatch/queue.ts:9–26](../src/dispatch/queue.ts#L9-L26)
2. **Reserve physical capacity.** Each row of `slots` represents one unit. HELD, ASSIGNED and IN_TRANSIT require a valid slot. Three partial unique indexes enforce one live offer per order (`one_live_order`), one per slot (`one_live_slot`) and one lifetime acceptance per order (`one_accepted_assignment`). [migrations/001_schema.sql:19–23](../migrations/001_schema.sql#L19-L23) · [migrations/001_schema.sql:77–94](../migrations/001_schema.sql#L77-L94) · [migrations/005_assignment_safety.sql:2](../migrations/005_assignment_safety.sql#L2)
3. **Re-rank after waiting.** Order candidates by exact distance then rider ID. Lock the selected rider and fix, recheck capacity, radius and freshness, then retry if another eligible rider now ranks first. The hold and expiry job commit together. [migrations/002_dispatch.sql:25–33](../migrations/002_dispatch.sql#L25-L33) · [migrations/002_dispatch.sql:56–86](../migrations/002_dispatch.sql#L56-L86) · [tests/core.test.ts:176–200](../tests/core.test.ts#L176-L200) · [tests/core.test.ts:354–381](../tests/core.test.ts#L354-L381)

## What if acceptance starts at 29.9 seconds and gets the lock at 30?

The offer lasts 30 seconds. The database samples `clock_timestamp()` **after** blocking order, offer, rider and fix reads. At equality or later, a current HELD offer expires. The transaction frees the slot and requeues the order before HTTP returns `409 OFFER_EXPIRED`. The same rider is excluded for this order for 60 seconds from release. A previously closed or superseded offer returns `409 STALE_OFFER`. A repeated accept of a current ASSIGNED or IN_TRANSIT offer returns the existing result.

[migrations/002_dispatch.sql:31–32](../migrations/002_dispatch.sql#L31-L32) · [migrations/002_dispatch.sql:95–127](../migrations/002_dispatch.sql#L95-L127) · [src/riders/routes.ts:87–110](../src/riders/routes.ts#L87-L110) · [tests/live.test.ts:373–399](../tests/live.test.ts#L373-L399)

## How do GPS writes scale?

- Five-second pings give 20 writes/s on average for 100 riders, with possible bursts of 100. Each rider has one current fix. The upsert requires increasing observation and receipt times and maintains a 256-entry replay ring for supplied ping IDs. Timestamp skew is limited to `[-30s, +5s]`. [simulator/run.ts:277](../simulator/run.ts#L277) · [src/riders/routes.ts:34–54](../src/riders/routes.ts#L34-L54)
- A GiST geography index supports `ST_DWithin`. At 60 seconds without a fresh receipt the rider is ineligible. `notify_supply` signals entry, return or movement. Workers coalesce hints and advance eligible waiting jobs. Polling covers missed hints. [migrations/001_schema.sql:24–30](../migrations/001_schema.sql#L24-L30) · [migrations/006_fix_replays_and_supply.sql:1–16](../migrations/006_fix_replays_and_supply.sql#L1-L16) · [src/worker.ts:11–34](../src/worker.ts#L11-L34) · [src/dispatch/queue.ts:120–138](../src/dispatch/queue.ts#L120-L138)

## Why PostgreSQL and PostGIS? When would Redis and BullMQ help?

One transaction covers READY, the durable queue, exact spatial eligibility and reservations. A separate queue introduces a failure window between committing the order and publishing the job. The cost here is database load from polling, location updates and index maintenance. [src/dispatch/queue.ts:9–52](../src/dispatch/queue.ts#L9-L52) · [migrations/002_dispatch.sql:77–85](../migrations/002_dispatch.sql#L77-L85)

| Hypothetical load | Decision based on measurements |
|---|---|
| 10× | Measure due-job age, lock waits, pool pressure and GPS p95. Add workers if there is database headroom. Coalesce repeated tracking reads with owner checks. Partition by city if workloads are independent. |
| 100× | If queue polling dominates, publish a transactional outbox to BullMQ with idempotent order, generation and job-kind keys. Keep SQL generation checks, locks, uniqueness and reconciliation. If spatial reads dominate, trial Redis candidate caching with freshness checks and an authoritative PostGIS search to catch missing or closer riders. |

These are proposed changes. The [50,000-order run](validation.md#full-order-lifecycles) used loopback and zero travel time. Hosted capacity remains unmeasured.

## What can go wrong?

**Replayed payment.** Verify the exact timestamp, dot and raw bytes via HMAC-SHA256 before JSON parsing, with timing-safe comparison and a ±300 s window. Within that window the provider/event key deduplicates identical retries. A conflicting digest is rejected. A different successful event for an already paid order records an incident without crediting twice. [src/orders/payments.ts:7–21](../src/orders/payments.ts#L7-L21) · [src/orders/payments.ts:114–125](../src/orders/payments.ts#L114-L125) · [migrations/003_checkout.sql:25–50](../migrations/003_checkout.sql#L25-L50)

**Invented cause or foreign order.** Check ownership before selection, bind customer and order on the server and recheck both plus account enablement in SQL. Only `locate_order` and `explain_delay` with empty arguments are valid. The optional selector receives fixed labels. Timeout, 429, invalid calls or a full four-request limit fall back to local classification. Generated prose is ignored. SQL facts, freshness and the route estimate drive the answer. A claim of cold food after 40 minutes cannot set the database clock or establish a cause. Unsupported causes stay `UNKNOWN`. [src/support/routes.ts:104–124](../src/support/routes.ts#L104-L124) · [src/support/intent.ts:7–38](../src/support/intent.ts#L7-L38) · [src/support/intent.ts:150–195](../src/support/intent.ts#L150-L195) · [src/tracking/snapshot.ts:39–48](../src/tracking/snapshot.ts#L39-L48) · [src/support/routes.ts:12–38](../src/support/routes.ts#L12-L38) · [src/tracking/snapshot.ts:56–81](../src/tracking/snapshot.ts#L56-L81)

**Proxy changes request framing.** A proxy may turn an empty POST into an untyped chunked stream. The parser accepts a zero-byte body on rider decisions and keeps webhook signature verification separate. [src/orders/payments.ts:97–125](../src/orders/payments.ts#L97-L125)

**Interrupted stream or proxy buffering.** Flush SSE immediately. The client splits blank-line frames across arbitrary chunks and ignores keepalives and the initial `retry: 3000` hint when decoding data. Reconnect with the owner token for a fresh snapshot. A two-second poll repairs missed notifications. Open streams retry transient reads after 250 and 500 ms, then close on a third failure. JWT expiry or lost access closes immediately. [deploy/Caddyfile:1–5](../deploy/Caddyfile#L1-L5) · [simulator/tracking.ts:22–43](../simulator/tracking.ts#L22-L43) · [src/tracking/gateway.ts:62–90](../src/tracking/gateway.ts#L62-L90) · [src/tracking/gateway.ts:149–192](../src/tracking/gateway.ts#L149-L192)

**Worker or database crash.** Uncommitted changes roll back. A surviving or restarted worker polls durable jobs and repairs missing dispatch or expiry work. Repeated job faults can park work for review. A lost commit reply is ambiguous, so the client must reconcile before retrying. Listeners reconnect. Readiness requires a reachable database, migrations and a recent heartbeat since PostgreSQL restarted. [src/db/pool.ts:37–62](../src/db/pool.ts#L37-L62) · [src/dispatch/queue.ts:54–118](../src/dispatch/queue.ts#L54-L118) · [src/db/listen.ts:17–44](../src/db/listen.ts#L17-L44) · [src/api.ts:122–134](../src/api.ts#L122-L134) · [Crash drill](validation.md#tcp-interruption-and-postgresql-restart)

**Bonus scope.** A feasible two-order route is computed after assignment. Surge shortens the no-supply retry cap from 15 s to 3 s plus jitter. Both preserve nearest-first selection. Per-process token buckets return 429 with a retry hint. [src/dispatch/route.ts:49–97](../src/dispatch/route.ts#L49-L97) · [migrations/002_dispatch.sql:34–54](../migrations/002_dispatch.sql#L34-L54) · [src/auth/limit.ts:19–31](../src/auth/limit.ts#L19-L31)
