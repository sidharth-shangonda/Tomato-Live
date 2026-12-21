import { fork, type ChildProcess } from 'node:child_process'
import { parseArgs } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { Api, near, type Identity } from './client.js'
import { isolated } from './isolated.js'
import { createApi } from '../src/api.js'
import { audit } from '../src/db/audit.js'
const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'moving' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '60' },
    drain: { type: 'string', default: '45' },
    seed: { type: 'string', default: '42' },
  },
})
const orders = Number(values.orders),
  riders = Number(values.riders),
  seconds = Number(values.seconds),
  drain = Number(values.drain),
  mode = values.mode,
  seed = Number(values.seed)
if (
  !['moving', 'saturation', 'faults'].includes(mode) ||
  ![orders, riders, seconds, drain, seed].every((x) => Number.isSafeInteger(x) && x > 0) ||
  orders > 3000 ||
  riders > 1000 ||
  seconds > 900
)
  throw Error('Invalid simulator parameters')
function stats(data: number[]) {
  const a = [...data].sort((x, y) => x - y)
  const p = (f: number) => (a.length ? Number(a[Math.ceil(a.length * f) - 1].toFixed(2)) : null)
  return { samples: a.length, p50: p(0.5), p95: p(0.95), p99: p(0.99) }
}
const { db, cfg, dispose, name } = await isolated('BENCH_DATABASE_URL')
const app = createApi(cfg)
const workers: ChildProcess[] = []
const observed = new Set<string>(),
  terminals = new Set<string>()
const events: number[] = [],
  latencies: number[] = [],
  queueLag: number[] = []
const http: Record<string, number> = {},
  byPath = new Map<string, number[]>(),
  errors: string[] = []
const pending = new Set<Promise<void>>(),
  streams = new AbortController()
let pings = 0,
  duplicates = 0,
  ignored = 0,
  crashes = 0,
  replays = 0,
  batches = 0,
  maxSlots = 0,
  maxRSS = 0
let stopping = false
const verifiedConflicts: Record<string, number> = {}
function startWorker() {
  const w = fork('dist/src/worker.js', [], {
    env: {
      ...process.env,
      DATABASE_URL: cfg.url,
      DISPATCH_POLL_MS: '80',
      JWT_SECRET: cfg.jwt.toString('hex'),
      PAYMENT_WEBHOOK_SECRET: cfg.payment,
      OPENAI_API_KEY: '',
    },
  })
  workers.push(w)
  w.on('exit', (code, signal) => {
    if (!stopping && signal !== 'SIGKILL') errors.push('Worker exit ' + (code ?? signal))
  })
  return w
}
function record(err: unknown) {
  errors.push(err instanceof Error ? err.message : String(err))
}
function submit(fn: () => Promise<void>) {
  const task = fn()
    .catch(record)
    .finally(() => pending.delete(task))
  pending.add(task)
}
async function snapshot() {
  const {
    rows: [counts],
  } = await db.query(`select count(*)::int total,
 count(*) filter(where o.status='DELIVERED')::int completed,
 count(*) filter(where o.status='CANCELLED')::int cancelled,
 count(*) filter(where o.status='READY' and f.id is null)::int waiting,
 count(*) filter(where f.state='HELD')::int held,
 count(*) filter(where f.state in ('ASSIGNED','IN_TRANSIT'))::int active,
 (select count(distinct order_id)::int from offers where accepted_at is not null) ever_assigned,
 (select count(*)::int from offers where state='EXPIRED') expired,
 (select count(*)::int from payments) payments,
 (select count(*)::int from work where parked) parked
 from orders o left join offers f on f.order_id=o.id and f.slot_no is not null`)
  return counts as Record<string, number>
}
async function observe(api: Api, actor: Identity, id: string) {
  try {
    const res = await fetch(api.base + '/api/orders/' + id + '/track', {
      headers: { authorization: 'Bearer ' + actor.token },
      signal: streams.signal,
    })
    if (!res.ok || !res.body) throw Error('SSE ' + res.status)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += value
      const frames = buffer.split('\n\n')
      buffer = frames.pop()!
      for (const frame of frames) {
        const data = frame.split('\n').find((x) => x.startsWith('data: '))
        if (!data) continue
        const event = JSON.parse(data.slice(6))
        if (event.facts.order_id !== id) throw Error('Foreign stream event')
        if (frame.includes('event: snapshot')) observed.add(id)
        if (event.facts.phase === 'TERMINAL') {
          if (event.location.lat !== null || event.location.lng !== null || event.facts.eta_at !== null)
            throw Error('Exposed terminal location or ETA')
          terminals.add(id)
        }
        if (frame.includes('event: location') && event.freshness.last_ping_at)
          events.push(Date.now() - Date.parse(event.freshness.last_ping_at))
      }
    }
  } catch (e) {
    if (!streams.signal.aborted) throw e
  }
}
try {
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  const api = new Api(base, cfg.payment, (path, status, ms) => {
    http[status] = (http[status] ?? 0) + 1
    latencies.push(ms)
    const samples = byPath.get(path) ?? []
    samples.push(ms)
    byPath.set(path, samples)
  })
  const a = await api.seed(riders, 2, Math.min(orders, 200), 10)
  const moving = mode !== 'saturation'
  const started = performance.now()
  const elapsed = () => performance.now() - started
  function offline(i: number) {
    return mode === 'faults' && i % 20 === 0 && elapsed() > 10000 && elapsed() < 80000
  }
  const ping = async (i: number) => {
    if (offline(i)) return
    // Smooth circular synthetic traces around the restaurant cluster.
    const angle = (i + seed) * 2.39996 + elapsed() / 30000
    const radius = 0.001 + (i % 19) * 0.00012
    await api.ping(a.riders[i], {
      lat: near.lat + radius * Math.sin(angle),
      lng: near.lng + radius * Math.cos(angle),
    })
    pings++
  }
  await Promise.all(a.riders.map((_, i) => ping(i)))
  let first = startWorker()
  startWorker()
  const orderNumber = new Map<string, number>(),
    seen = new Set<string>(),
    owners = new Map<string, string>()
  const sockets: Promise<void>[] = []
  const poll = async (i: number) => {
    if (offline(i)) return
    const rider = a.riders[i]
    for (const o of await api.offers(rider)) {
      if (seen.has(o.offer_id)) continue
      const index = orderNumber.get(o.order_id)
      if (index === undefined) throw Error('Unexpected order')
      seen.add(o.offer_id)
      if (mode === 'faults' && (index + seed) % 10 === 0 && !skipped.has(index)) {
        skipped.add(index)
        ignored++
        continue
      }
      submit(async () => {
        const calls = [api.decide(rider, o)]
        if (index % 5 === 0) {
          calls.push(api.decide(rider, o))
          duplicates++
        }
        const results = await Promise.all(calls)
        // On reconnection the offer poll may beat a GPS refresh, or race a deadline.
        // Count a rejection only if the durable offer independently proves the failure.
        if (mode === 'faults' && results.every((x) => x.status === 409)) {
          const {
            rows: [old],
          } = await db.query(
            'select state, accepted_at, ended_at>=expires_at timed_out from offers where id=$1',
            [o.offer_id],
          )
          const codes = results.map((x) => x.body.error?.code)
          const expected =
            (old?.state === 'REVOKED' &&
              i % 20 === 0 &&
              codes.includes('RIDER_OFFLINE') &&
              codes.every((k) => ['RIDER_OFFLINE', 'STALE_OFFER'].includes(k))) ||
            (old?.state === 'EXPIRED' &&
              old.timed_out &&
              codes.every((k) => ['OFFER_EXPIRED', 'STALE_OFFER'].includes(k)))
          if (expected && !old.accepted_at) {
            for (const code of codes) verifiedConflicts[code] = (verifiedConflicts[code] ?? 0) + 1
            return
          }
          throw Error(
            'Unexpected conflicts ' +
              codes.join(',') +
              ' state=' +
              old?.state +
              ' rider=' +
              i +
              ' time=' +
              elapsed(),
          )
        }
        for (const result of results) {
          if (result.status !== 200)
            throw Error(
              'Acceptance failed ' +
                result.status +
                ' ' +
                result.body.error?.code +
                ' rider=' +
                i +
                ' time=' +
                elapsed(),
            )
          const prior = owners.get(o.order_id)
          if (prior && prior !== rider.id) throw Error('Double assignment')
          owners.set(o.order_id, rider.id)
        }
        if (!moving) return
        await wait(900 + (index % 5) * 100)
        await api.status(o.order_id, rider, 'PICKED_UP')
        await wait(4500 + (index % 6) * 200)
        await api.status(o.order_id, rider, 'DELIVERED')
      })
    }
  }
  const skipped = new Set<number>()
  async function create(i: number) {
    const owner = a.customers[i % a.customers.length],
      store = a.restaurants[(i * 7 + seed) % a.restaurants.length]
    const key = 'order-' + i,
      drop = { lat: near.lat + 0.003 + (i % 10) * 0.00015, lng: near.lng + 0.003 }
    const { id } = await api.create(owner, store, key, drop)
    orderNumber.set(id, i)
    if (i < 12) sockets.push(observe(api, owner, id).catch(record))
    if (i % 10 === 0 && (await api.create(owner, store, key, drop)).id !== id)
      throw Error('creation replay failed')
    const event = 'event-' + i
    await api.pay(id, event)
    if (i % 7 === 0) {
      await api.pay(id, event)
      replays++
    }
    await api.status(id, store, 'ACCEPTED')
    if (mode === 'faults' && i % 17 === 0) {
      await api.status(id, owner, 'CANCELLED')
      return
    }
    await api.status(id, store, 'READY')
  }
  const timers: NodeJS.Timeout[] = []
  try {
    for (let i = 0; i < a.riders.length; i++) {
      // Stagger offer reads while intentionally aligning 5-second GPS bursts.
      timers.push(setInterval(() => submit(() => ping(i)), 5000))
      timers.push(
        setTimeout(
          () => {
            timers.push(setInterval(() => submit(() => poll(i)), 1000))
            submit(() => poll(i))
          },
          (i * 31) % 1000,
        ),
      )
    }
    timers.push(
      setInterval(
        () =>
          submit(async () => {
            const {
              rows: [r],
            } = await db.query(`select (select count(*)::int from route_plans) batches,
   (select count(*)::int from offers where slot_no is not null) occupied,
   coalesce(greatest(0,extract(epoch from now()-min(run_at))*1000),0)::float8 lag from work`)
            queueLag.push(r.lag)
            maxSlots = Math.max(maxSlots, r.occupied)
            batches = Math.max(batches, r.batches)
            maxRSS = Math.max(maxRSS, process.memoryUsage().rss)
          }),
        500,
      ),
    )
    if (mode === 'faults')
      timers.push(
        setTimeout(() => {
          if (first.kill('SIGKILL')) crashes++
          else errors.push('Fault injection failed')
          first = startWorker()
        }, seconds * 500),
      )
    const t0 = performance.now(),
      cpu = process.cpuUsage()
    for (let i = 0; i < orders; i++) {
      await wait(Math.max(0, t0 + (i * seconds * 1000) / orders - performance.now()))
      submit(() => create(i))
    }
    await wait(Math.max(0, t0 + seconds * 1000 - performance.now()))
    const window = await snapshot()
    const atWindowViolations = await audit(db)
    const stopBy = performance.now() + drain * 1000
    let final = window
    while (
      performance.now() < stopBy &&
      (moving
        ? final.completed + final.cancelled !== orders
        : final.active !== Math.min(orders, riders * 2))
    ) {
      if (errors.length > 20) break
      await wait(300)
      final = await snapshot()
    }
    const duration = performance.now() - t0
    const usage = process.cpuUsage(cpu)
    for (const timer of timers) clearTimeout(timer)
    while (pending.size) await Promise.all([...pending])
    if (moving) await Promise.race([Promise.all(sockets), wait(2500, undefined, { ref: false })])
    streams.abort()
    await Promise.all(sockets)
    if (observed.size !== Math.min(orders, 12)) errors.push('Missing tracking snapshot')
    if (moving && terminals.size !== observed.size) errors.push('Missing terminal tracking update')
    final = await snapshot()
    const violations = await audit(db)
    const times = await db.query(`select extract(epoch from min(f.issued_at)-o.ready_at)*1000 as issue,
  extract(epoch from min(f.accepted_at)-o.ready_at)*1000 as assign
  from orders o join offers f on o.id=f.order_id group by o.id`)
    const ok =
      !errors.length &&
      Object.values(atWindowViolations).every((n) => n === 0) &&
      (mode !== 'faults' || (crashes === 1 && final.expired >= ignored)) &&
      Object.values(violations).every((n) => n === 0) &&
      final.total === orders &&
      final.cancelled === (mode === 'faults' ? Math.ceil(orders / 17) : 0) &&
      final.ever_assigned === (moving ? orders - final.cancelled : Math.min(orders, 2 * riders)) &&
      final.ever_assigned === owners.size &&
      final.payments === orders &&
      !final.parked &&
      (moving
        ? final.completed + final.cancelled === orders
        : final.active === Math.min(orders, 2 * riders) &&
          final.waiting === Math.max(0, orders - 2 * riders))
    const report = {
      ok,
      run: name,
      mode,
      orders,
      riders,
      seed,
      workers: 2,
      admission_seconds: seconds,
      elapsed_ms: Math.round(duration),
      at_window: window,
      violations_at_window: atWindowViolations,
      after_drain: final,
      violations,
      peak_sampled_slots: maxSlots,
      peak_sampled_routes: batches,
      pings,
      periodic_pings_per_second: Number((((pings - riders) * 1000) / duration).toFixed(2)),
      worker_poll_ms: 80,
      radius_m: cfg.radius,
      surge_enabled: cfg.surge,
      batch_enabled: cfg.batch,
      duplicate_accept_requests: duplicates,
      ignored_offers: ignored,
      worker_kills: crashes,
      replayed_webhooks: replays,
      http,
      verified_conflicts: verifiedConflicts,
      errors: errors.slice(0, 10),
      error_count: errors.length,
      api_ms: stats(latencies),
      by_route_ms: Object.fromEntries([...byPath].map(([p, a]) => [p, stats(a)])),
      ready_to_offer_ms: stats(times.rows.map((x) => Number(x.issue))),
      ready_to_accept_ms: stats(
        times.rows.filter((x) => x.assign !== null).map((x) => Number(x.assign)),
      ),
      sse_snapshots: observed.size,
      sse_terminals: terminals.size,
      sse_location_ms: stats(events),
      sampled_queue_lag_ms: stats(queueLag),
      api_and_simulator_peak_rss_bytes: maxRSS,
      api_and_simulator_cpu_seconds: (usage.system + usage.user) / 1e6,
    }
    mkdirSync('reports', { recursive: true })
    writeFileSync('reports/' + name + '.json', JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify(report, null, 2))
    if (!ok) process.exitCode = 1
  } finally {
    for (const timer of timers) clearTimeout(timer)
    streams.abort()
  }
} finally {
  stopping = true
  await Promise.all(
    workers.map(async (w) => {
      if (w.exitCode === null && w.signalCode === null) {
        const exited = once(w, 'exit')
        w.kill('SIGTERM')
        await exited
      }
    }),
  )
  await app.close()
  await dispose()
}
