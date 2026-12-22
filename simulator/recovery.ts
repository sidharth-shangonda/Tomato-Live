import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises'
import { createServer, createConnection, type Server, type Socket } from 'node:net'
import { join, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { config, required } from '../src/config.js'
import { pool } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { createApi } from '../src/api.js'
import { runWorker } from '../src/worker.js'
import { Api, near, type Offer } from './client.js'
import { track } from './tracking.js'
import { until, verify } from './lab.js'

const host = '127.0.0.1'
async function bind(server: Server) {
  server.listen(0, host)
  await once(server, 'listening')
  const a = server.address()
  assert.ok(a && typeof a === 'object')
  return a.port
}
async function cuttable(port: number) {
  const sockets = new Set<Socket>()
  let offline = false
  const server = createServer((client) => {
    if (offline) {
      client.destroy()
      return
    }
    const upstream = createConnection({ port, host })
    function drop() {
      client.destroy()
      upstream.destroy()
    }
    for (const s of [client, upstream]) {
      sockets.add(s)
      s.on('error', drop)
      s.on('close', () => {
        sockets.delete(s)
        drop()
      })
    }
    client.pipe(upstream).pipe(client)
  })
  return {
    port: await bind(server),
    stall() {
      for (const s of sockets) s.pause()
    },
    sever() {
      offline = true
      for (const s of sockets) s.destroy()
    },
    restore() {
      offline = false
    },
    async close() {
      this.sever()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// Only this driver's new, private data directory is ever passed to pg_ctl.
async function rehearsal() {
  const settings = config()
  const bin = required('PG_BIN')
  assert.ok(isAbsolute(bin), 'Set PG_BIN to an absolute PostgreSQL bin directory with PostGIS')
  const invoke = (name: string, args: string[]) =>
    promisify(execFile)(join(bin, name), args, { env: { LC_ALL: 'C', PATH: process.env.PATH } })
  const probe = createServer()
  const port = await bind(probe)
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const dir = await mkdtemp('/tmp/tomato-recovery-')
  const data = join(dir, 'data'),
    pw = join(dir, 'pw'),
    password = randomBytes(24).toString('hex')
  const ctl = (...args: string[]) => invoke('pg_ctl', ['-D', data, '-w', '-t', '30', ...args])
  const start = () =>
    ctl('-l', join(dir, 'postgres.log'), '-o', `-h ${host} -p ${port} -k ${dir}`, 'start')
  try {
    await writeFile(pw, password + '\n', { mode: 0o600, flag: 'wx' })
    await invoke('initdb', [
      '-D',
      data,
      '-U',
      'lab',
      '--encoding=UTF8',
      '--locale=C',
      '--auth-local=trust',
      '--auth-host=scram-sha-256',
      '--pwfile=' + pw,
    ])
    await start()
    const link = await cuttable(port)
    const url = (p: number) => `postgres://lab:${password}@${host}:${p}/postgres`
    const db = pool(url(port), 3)
    const cfg = {
      ...settings,
      url: url(link.port),
      jwt: randomBytes(40),
      payment: randomBytes(32).toString('hex'),
      eval: true,
      aiKey: '',
      metricsToken: '',
      poll: 40,
    }
    const controller = new AbortController()
    const app = createApi(cfg)
    let worker: Promise<void> | undefined
    try {
      await migrate(db)
      const api = new Api(await app.listen({ host, port: 0 }), cfg.payment)
      worker = runWorker(cfg, controller.signal)
      const ready = async () => (await api.request('/health/ready')).status
      const live = async () => (await api.request('/health/live')).status
      const listeners = async () =>
        (
          await db.query(
            "select count(*)::int n from pg_stat_activity where application_name='tomato-listener' and state='idle'",
          )
        ).rows[0].n === 2
      const recover = async () => {
        await until(async () => (await ready()) === 200, 'database and worker readiness')
        await until(listeners, 'both LISTEN sessions')
      }
      await recover()
      const {
        riders: [r],
        restaurants: [s],
        customers: [a, b],
      } = await api.seed(1, 1, 2, 1)
      await api.ping(r)
      async function offer(id: string) {
        let o: Offer | undefined
        await until(
          async () => Boolean((o = (await api.offers(r)).find((x) => x.order_id === id))),
          'rider offer',
        )
        return o!
      }
      const first = await api.ready(a, s)
      const held = await offer(first)
      assert.equal(await ready(), 200)
      const began = performance.now()
      link.stall()
      assert.equal(await live(), 200)
      assert.equal(await ready(), 503)
      const stalled = Math.round(performance.now() - began)
      assert.ok(stalled >= 6000 && stalled < 10000, 'silent connection deadline')
      link.sever()
      assert.equal(await ready(), 503)
      assert.equal(await live(), 200)
      const restored = performance.now()
      link.restore()
      await recover()
      const networkMs = Math.round(performance.now() - restored)
      assert.deepEqual(await offer(first), held)
      assert.equal((await api.decide(r, held)).status, 200)
      const second = await api.ready(b, s)
      const trackUrl = api.base + '/api/orders/' + first + '/track'
      const initial = new AbortController()
      let lastId = ''
      await track(
        trackUrl,
        a,
        AbortSignal.any([initial.signal, AbortSignal.timeout(5000)]),
        (event, f, id) => {
          assert.equal(event, 'snapshot')
          assert.equal(f.facts.order_id, first)
          assert.equal(f.facts.phase, 'TO_PICKUP')
          lastId = id
          initial.abort()
        },
      ).catch((e) => {
        if (e.name !== 'AbortError' || !initial.signal.aborted) throw e
      })
      assert.ok(lastId)

      const c = await db.connect()
      const uncommitted = randomUUID()
      const before = performance.now()
      try {
        await c.query('begin')
        await c.query('select id from orders where id=$1 for update', [second])
        assert.equal((await c.query('delete from work where order_id=$1', [second])).rowCount, 1)
        await c.query("insert into actors(id,role) values($1,'ADMIN')", [uncommitted])
        await ctl('-m', 'immediate', 'stop')
        assert.equal(await live(), 200)
        assert.equal(await ready(), 503)
        await start()
      } finally {
        c.release(true)
      }
      await recover()
      const restartMs = Math.round(performance.now() - before)
      assert.equal((await db.query('select id from actors where id=$1', [uncommitted])).rowCount, 0)
      assert.equal(
        (
          await db.query(
            "select order_id from work where order_id=$1 and kind='DISPATCH' and faults=0",
            [second],
          )
        ).rowCount,
        1,
      )
      const order = await api.ok('/api/orders/' + first, a)
      assert.equal(order.payment_status, 'PAID')
      assert.equal(order.rider_id, r.id)
      assert.equal((await api.decide(r, held)).status, 200)
      async function deliver(id: string) {
        await api.status(id, r, 'PICKED_UP')
        await api.status(id, r, 'DELIVERED')
      }
      const moved = { ...near, lat: near.lat + 0.001 }
      let snapshot = false,
        location = false,
        terminal = false
      let streamError: unknown
      const observer = track(
        trackUrl,
        a,
        AbortSignal.timeout(8000),
        (event, f) => {
          assert.equal(f.facts.order_id, first)
          if (event === 'snapshot') {
            assert.equal(f.facts.phase, 'TO_PICKUP')
            snapshot = true
          }
          if (event === 'location') {
            assert.equal(f.location.lat, moved.lat)
            assert.ok(f.facts.eta_at)
            location = true
          }
          if (event === 'terminal') {
            assert.equal(f.facts.status, 'DELIVERED')
            terminal = true
          }
        },
        lastId,
      ).catch((e) => {
        streamError = e
      })
      const seen = async (test: () => boolean) =>
        until(() => {
          if (streamError) throw streamError
          return test()
        }, 'recovered SSE')
      await seen(() => snapshot)
      await api.ping(r, moved)
      await seen(() => location)
      await deliver(first)
      await observer
      if (streamError) throw streamError
      assert.ok(terminal)
      assert.equal((await api.decide(r, await offer(second))).status, 200)
      await deliver(second)
      const {
        rows: [counts],
      } = await db.query(`select count(*)::int delivered,(select count(*)::int from work) queued,
      (select count(*)::int from offers where accepted_at is not null) assignments,
      (select count(*)::int from payments where state='PAID') paid from orders where status='DELIVERED'`)
      assert.deepEqual(counts, { delivered: 2, queued: 0, assignments: 2, paid: 2 })
      console.log(
        JSON.stringify(
          {
            workload: 'Disposable PostgreSQL, loopback TCP proxy, live API and worker',
            silent_link_503_ms: stalled,
            tcp_drop_ready: 503,
            db_offline_ready: 503,
            live_during_failures: 200,
            link_restore_to_ready_and_listeners_ms: networkMs,
            crash_through_ready_and_listeners_ms: restartMs,
            preserved_offer: true,
            uncommitted_write_rolled_back: true,
            recovered_queue: true,
            reconnected_tracking: { snapshot, location, terminal },
            counts,
            violations: await verify(db),
          },
          null,
          2,
        ),
      )
    } finally {
      link.restore()
      controller.abort()
      await Promise.allSettled([worker, app.close(), db.end()])
      await link.close()
    }
  } finally {
    const running = () =>
      access(join(data, 'postmaster.pid')).then(
        () => true,
        () => false,
      )
    if (await running()) await ctl('-m', 'fast', 'stop')
    if (!(await running())) await rm(dir, { recursive: true, force: true })
  }
}
await rehearsal()
