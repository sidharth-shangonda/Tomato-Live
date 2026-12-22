import { strict as assert } from 'node:assert'
import { setTimeout as wait } from 'node:timers/promises'
import { near } from './client.js'
import { lab, size, stats, verify } from './lab.js'

const orders = size('orders', 50000),
  workers = 3,
  target = 140,
  windowSize = 100,
  pollMs = 325
await lab(workers, async ({ db, api }) => {
  const { riders, restaurants, customers } = await api.seed(60, 2, 1000, 110)
  const ping = (i: number) =>
    api.ping(riders[i], {
      lat: near.lat + (1 + (i % 10)) * 0.00017 * Math.cos(i * 2.4),
      lng: near.lng + (1 + (i % 10)) * 0.00018 * Math.sin(i * 2.4),
    })
  await Promise.all(riders.map((_, i) => ping(i)))
  const http: number[] = [],
    codes: Record<number, number> = {}
  api.observe = (_, status, ms) => {
    http.push(ms)
    codes[status] = (codes[status] ?? 0) + 1
  }
  const start = performance.now(),
    cpu = process.cpuUsage()
  let sent = 0,
    done = 0,
    last = start,
    stop = false,
    peak = 0
  const pending = new Set<Promise<void>>()
  let failure: unknown
  let midpoint: Promise<Record<string, number> | undefined> | undefined
  function fail(error: unknown) {
    failure ??= error
    stop = true
  }
  const consumers = riders
    .map(async (r, i) => {
      await wait((i * pollMs) / riders.length)
      let nextPing = start + 5000 + i * 30
      while (!stop && done < orders) {
        const now = performance.now()
        if (now >= nextPing) {
          await ping(i)
          nextPing = now + 5000
        }
        const offers = await api.offers(r)
        await Promise.all(
          offers.map(async (offer) => {
            assert.equal((await api.decide(r, offer)).status, 200)
            await api.status(offer.order_id, r, 'PICKED_UP')
            await api.status(offer.order_id, r, 'DELIVERED')
            done++
            last = performance.now()
            if (done === Math.ceil(orders / 2)) {
              midpoint = verify(db).catch((error) => {
                fail(error)
                return undefined
              })
            }
            if (done % 1000 === 0)
              console.error(done + ' delivered in ' + ((last - start) / 1000).toFixed(1) + 's')
          }),
        )
        await wait(Math.max(1, now + pollMs - performance.now()))
      }
    })
    .map((p) => p.catch(fail))
  try {
    let next = start
    while (done < orders && !stop) {
      const now = performance.now()
      if (now - last > 60000) throw Error('No delivery progress for 60 seconds')
      if (sent >= orders || sent - done >= windowSize || next > now) {
        await wait(3)
        continue
      }
      const i = sent++
      next = Math.max(next, now - 40) + 1000 / target
      const task = api
        .ready(customers[i % customers.length], restaurants[i % restaurants.length])
        .then(() => {})
        .catch(fail)
        .finally(() => pending.delete(task))
      pending.add(task)
      peak = Math.max(peak, sent - done)
    }
  } finally {
    stop = true
    await Promise.allSettled([...consumers, ...pending])
    await midpoint
  }
  if (failure) throw failure
  const seconds = (last - start) / 1000,
    usage = process.cpuUsage(cpu)
  const peakRss = process.resourceUsage().maxRSS
  const {
    rows: [counts],
  } = await db.query(`select count(*)::int orders,
 count(*) filter(where status='DELIVERED')::int delivered,
 (select count(*)::int from payments where state='PAID') paid,
 (select count(*)::int from offers where state='DONE') completed_offers,
 (select count(*)::int from offers where state='EXPIRED') expired,
 (select count(*)::int from work) queued from orders`)
  assert.deepEqual(counts, {
    orders,
    delivered: orders,
    paid: orders,
    completed_offers: orders,
    expired: 0,
    queued: 0,
  })
  const latency = await db.query(
    'select extract(epoch from issued_at-ready_at)*1000 offer_ms,extract(epoch from accepted_at-ready_at)*1000 ms from orders o join offers f on f.order_id=o.id where accepted_at is not null',
  )
  assert.equal(latency.rowCount, orders)
  return {
    workload: 'Loopback HTTP, immediate pickup and delivery, fixed rider positions',
    workers,
    target_per_second: target,
    window: windowSize,
    peak_outstanding: peak,
    riders: riders.length,
    slots_per_rider: 2,
    restaurants: restaurants.length,
    customers: customers.length,
    poll_ms: pollMs,
    seconds: +seconds.toFixed(2),
    orders_per_second: +(done / seconds).toFixed(2),
    combined_node_cpu_seconds: +((usage.user + usage.system) / 1e6).toFixed(2),
    combined_node_peak_rss_mib: +(peakRss / 1024).toFixed(2),
    counts,
    http_status: codes,
    http_ms: stats(http),
    ready_to_offer_ms: stats(latency.rows.map((r) => Number(r.offer_ms))),
    ready_to_accept_ms: stats(latency.rows.map((r) => Number(r.ms))),
    midpoint_violations: await midpoint,
    violations: await verify(db),
  }
})
