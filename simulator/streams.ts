import { strict as assert } from 'node:assert'
import { setTimeout as wait } from 'node:timers/promises'
import { token } from '../src/auth/tokens.js'
import { track } from './tracking.js'
import { near } from './client.js'
import { lab, size, stats, until, verify } from './lab.js'

const total = size('clients', 300)
const workers = 2
async function groups<T>(items: T[], fn: (item: T, index: number) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += 25)
    await Promise.all(items.slice(i, i + 25).map((item, j) => fn(item, i + j)))
}
await lab(workers, async ({ api, cfg, db }) => {
  const { customers, riders, restaurants } = await api.seed(Math.ceil(total / 2), 2, total, 30)
  const admin = (await db.query("insert into actors(role) values('ADMIN') returning id")).rows[0].id
  const auth = await token(cfg.jwt, admin, 'ADMIN')
  async function active() {
    const res = await fetch(api.base + '/metrics', {
      headers: { Authorization: 'Bearer ' + auth },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(res.status, 200)
    return Number(/^tomato_streams (\d+)/m.exec(await res.text())?.[1])
  }
  const ids: string[] = []
  await groups(riders, (r) => api.ping(r))
  await groups(customers, async (c, i) => {
    ids[i] = await api.ready(c, restaurants[i % restaurants.length], { ...near, lat: near.lat + 0.02 })
  })
  await until(
    async () =>
      (await db.query("select count(*)::int n from offers where state='HELD'")).rows[0].n === total,
    'reservations',
  )
  const assigned = new Map<string, number>()
  await groups(riders, async (r, i) => {
    for (const o of await api.offers(r)) {
      assert.equal((await api.decide(r, o)).status, 200)
      assigned.set(o.order_id, i)
    }
  })
  assert.equal(assigned.size, total)
  const owners = ids.map((id, i) => ({
    id,
    customer: customers[i],
    rider: assigned.get(id)!,
    revision: 0,
    eta: '',
    lastId: '',
    control: new AbortController(),
  }))
  const opened: number[] = [],
    lags: number[] = [],
    tasks: Promise<void>[] = []
  let error: unknown,
    terminals = 0,
    closed = 0,
    starts: number[] = []
  function check() {
    if (error) throw error
  }
  function open(o: (typeof owners)[number], resume = false) {
    const start = performance.now(),
      control = (o.control = new AbortController())
    let first = true,
      terminal = false
    tasks.push(
      track(
        api.base + '/api/orders/' + o.id + '/track',
        o.customer,
        control.signal,
        (event, f, id) => {
          o.lastId = id
          assert.equal(f.facts.order_id, o.id)
          if (first) {
            assert.equal(event, 'snapshot')
            assert.equal(f.facts.phase, 'TO_PICKUP')
            assert.equal(f.location_revision, resume ? 2 : 1)
            assert.ok(f.facts.eta_at)
            o.eta = f.facts.eta_at
            first = false
            opened.push(performance.now() - start)
          } else if (event === 'location') {
            assert.equal(f.location_revision, o.revision + 1)
            assert.ok(f.facts.eta_at && f.facts.eta_at !== o.eta)
            o.eta = f.facts.eta_at
            assert.ok(Math.abs(f.location.lat! - point(o.rider, f.location_revision).lat) < 1e-9)
            lags.push(performance.now() - starts[o.rider])
          } else if (event === 'terminal') {
            assert.equal(f.facts.status, 'DELIVERED')
            assert.equal(f.location.lat, null)
            terminal = true
            terminals++
          }
          o.revision = f.location_revision
        },
        resume ? o.lastId : undefined,
      )
        .then(() => {
          if (!control.signal.aborted) {
            assert.ok(terminal)
            closed++
          }
        })
        .catch((e) => {
          if (!control.signal.aborted || e.name !== 'AbortError') error ??= e
        }),
    )
  }
  const point = (i: number, rev: number) => ({ ...near, lat: near.lat + rev * 0.0001 + i * 0.000001 })
  const reconnect = owners.slice(0, Math.ceil(total / 10))
  const peak: number[] = []
  try {
    for (const n of new Set([Math.min(100, total), total])) {
      for (let i = peak.at(-1) ?? 0; i < n; i += 25) {
        const end = Math.min(i + 25, n)
        for (const o of owners.slice(i, end)) open(o)
        await until(() => {
          check()
          return opened.length === end
        }, 'connection ramp')
      }
      await until(() => {
        check()
        return opened.length === n
      }, 'initial snapshots')
      assert.equal(await active(), n)
      peak.push(n)
    }
    for (const rev of [2, 3]) {
      await wait(5000)
      starts = []
      await groups(riders, (r, i) => {
        starts[i] = performance.now()
        return api.ping(r, point(i, rev))
      })
      await until(() => {
        check()
        return owners.every((o) => o.revision === rev)
      }, 'live GPS and ETA')
      if (rev === 2) {
        for (const o of reconnect) o.control.abort()
        await until(async () => (await active()) === total - reconnect.length, 'disconnect cleanup')
        for (const o of reconnect) open(o, true)
        await until(() => {
          check()
          return opened.length === total + reconnect.length
        }, 'reconnect snapshots')
        assert.equal(await active(), total)
      }
    }
    await groups(owners, async (o) => {
      const r = riders[o.rider]
      await api.status(o.id, r, 'PICKED_UP')
      await api.status(o.id, r, 'DELIVERED')
    })
    await until(() => {
      check()
      return closed === total
    }, 'terminal events and close')
    await Promise.all(tasks)
    check()
    assert.equal(terminals, total)
    assert.equal(lags.length, 2 * total)
    assert.equal(await active(), 0)
    return {
      workload: 'Distinct customer SSE streams over loopback HTTP',
      workers,
      riders: riders.length,
      observed_concurrency: peak,
      reconnections: reconnect.length,
      snapshot_ms: stats(opened),
      gps_request_to_frame_ms: stats(lags),
      terminal_frames: terminals,
      closed_on_delivery: closed,
      remaining_streams: 0,
      violations: await verify(db),
    }
  } finally {
    for (const o of owners) o.control.abort()
    await Promise.allSettled(tasks)
  }
})
