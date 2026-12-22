import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Alerts, evaluate, sample } from '../src/monitor.js'
import { createApi } from '../src/api.js'
import { managed } from '../src/managed.js'
import { config } from '../src/config.js'
import { audit } from '../src/db/audit.js'
import { pool, tx } from '../src/db/pool.js'
import { processOne } from '../src/dispatch/queue.js'
import { Api } from '../simulator/client.js'
import { isolated } from '../simulator/isolated.js'
import { until } from '../simulator/lab.js'
let env: Awaited<ReturnType<typeof isolated>>, app: ReturnType<typeof createApi>, api: Api
const key = randomBytes(32).toString('hex')
const metrics = () =>
  fetch(api.base + '/metrics', { headers: { 'X-Metrics-Token': key } }).then((r) => r.text())
beforeAll(async () => {
  env = await isolated('TEST_DATABASE_URL')
  app = createApi({ ...env.cfg, metricsToken: key, streamLimit: 1 })
  api = new Api(await app.listen({ port: 0, host: '127.0.0.1' }), env.cfg.payment)
}, 30000)
beforeEach(async () => {
  const { db, name } = env
  expect((await db.query('select current_schema() n')).rows[0].n).toBe(name)
  await db.query('truncate actors, worker_heartbeats cascade')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  expect(Object.values(await audit(env.db)).every((n) => n === 0)).toBe(true)
})
afterAll(async () => {
  await app?.close()
  await env?.dispose()
})

it('rejects weak or shared monitoring credentials and invalid stream caps', () => {
  vi.stubEnv('METRICS_TOKEN', 'short')
  expect(() => config()).toThrow(/METRICS_TOKEN/)
  vi.stubEnv('JWT_SECRET', key)
  vi.stubEnv('METRICS_TOKEN', key)
  expect(() => config()).toThrow(/METRICS_TOKEN/)
  vi.stubEnv('METRICS_TOKEN', '')
  vi.stubEnv('SSE_MAX_STREAMS', '0')
  expect(() => config()).toThrow(/SSE_MAX_STREAMS/)
})
it('starts the managed API and dispatch together and removes its heartbeat on shutdown', async () => {
  const cfg = { ...env.cfg, port: 0, host: '127.0.0.1', poll: 25 }
  await expect(managed({ ...cfg, eval: false })).rejects.toThrow(/EVAL_ENABLED/)
  await expect(managed({ ...cfg, aiKey: 'test' })).rejects.toThrow(/OPENAI_API_KEY/)
  const instance = await managed(cfg)
  const client = new Api(instance.base, cfg.payment)
  try {
    await until(
      async () => (await client.request('/health/ready')).status === 200,
      'managed worker heartbeat',
    )
    const {
      riders: [r],
      customers: [a],
      restaurants: [s],
    } = await client.seed(1, 1, 1, 1)
    await client.ping(r)
    const id = await client.ready(a, s)
    await until(async () => (await client.offers(r)).some((o) => o.order_id === id), 'managed offer')
    const [offer] = await client.offers(r)
    expect((await client.decide(r, offer)).status).toBe(200)
    await client.status(id, r, 'PICKED_UP')
    await client.status(id, r, 'DELIVERED')
  } finally {
    await instance.app.close()
  }
  expect((await env.db.query('select * from worker_heartbeats')).rowCount).toBe(0)
})
it('limits monitoring credentials to metrics and rejects mixed authentication', async () => {
  const {
    customers: [owner],
    restaurants: [shop],
  } = await api.seed()
  const { id } = await api.create(owner, shop)
  const headers = { 'X-Metrics-Token': key }
  expect((await api.request('/api/orders/' + id, undefined, undefined, headers)).status).toBe(401)
  expect((await api.request('/metrics', owner, undefined, headers)).status).toBe(401)
  expect(
    (await api.request('/metrics', undefined, undefined, { 'X-Metrics-Token': 'a'.repeat(64) })).status,
  ).toBe(401)
  expect((await api.request('/metrics')).status).toBe(401)
  expect(await metrics()).toContain('tomato_rss_bytes ')
  expect((await sample(api.base, 'invalid')).metrics_unavailable).toBe(true)
})
it('reports missing workers, actual parked work, and recovery without duplicate events', async () => {
  const {
    customers: [a],
    restaurants: [s],
  } = await api.seed()
  await api.ready(a, s)
  const { db } = env
  await db.query('update work set parked=true')
  try {
    const first = await sample(api.base, key)
    expect(first).toMatchObject({
      not_ready: true,
      api_down: false,
      no_worker: true,
      parked_work: true,
      metrics_unavailable: false,
    })
    const alerts = new Alerts()
    expect(alerts.sample(first)).toEqual([])
    const fired = alerts.sample(await sample(api.base, key))
    expect(fired.map((x) => x.name).sort()).toEqual(['no_worker', 'not_ready', 'parked_work'])
    expect(fired.every((x) => x.state === 'firing')).toBe(true)
    expect(alerts.sample(first)).toEqual([])
    expect(alerts.sample({ metrics_unavailable: true })).toEqual([])
    await db.query(
      'update work set parked=false;insert into worker_heartbeats values(gen_random_uuid(),now())',
    )
    const normal = await sample(api.base, key)
    expect(Object.values(normal).some(Boolean)).toBe(false)
    expect(alerts.sample(normal)).toEqual(fired.map((v) => ({ ...v, state: 'resolved' })))
  } finally {
    await db.query('update work set parked=false')
  }
})
it('detects lag, incidents, overdue holds, pressure, and malformed metric responses', async () => {
  const text = await metrics()
  expect(() => evaluate('tomato_workers 0')).toThrow()
  expect(() => evaluate(text.replace('tomato_parked 0', 'tomato_parked NaN'))).toThrow()
  expect(
    evaluate(
      text
        .replace('tomato_due_lag_seconds 0', 'tomato_due_lag_seconds 6')
        .replace('tomato_overdue_holds 0', 'tomato_overdue_holds 1')
        .replace('tomato_incidents 0', 'tomato_incidents 1')
        .replace('tomato_oldest_wait_seconds 0', 'tomato_oldest_wait_seconds 61')
        .replace('tomato_pool_waiting 0', 'tomato_pool_waiting 2'),
    ),
  ).toMatchObject({
    delayed_jobs: true,
    overdue_holds: true,
    open_incidents: true,
    delayed_dispatch: true,
    pool_pressure: true,
  })
  expect((await sample(api.base, key, '/nonexistent-tomato-disk')).disk_unavailable).toBe(true)
})
it('enforces instance capacity across customers and releases it on abort', async () => {
  const {
    customers: [a, b],
    restaurants: [s],
  } = await api.seed()
  const open = async (customer: typeof a) => {
    const { id } = await api.create(customer, s)
    return fetch(api.base + '/api/orders/' + id + '/track', {
      headers: { Authorization: 'Bearer ' + customer.token },
      signal: AbortSignal.timeout(5000),
    })
  }
  const first = await open(a)
  try {
    expect(first.status).toBe(200)
    expect(evaluate(await metrics()).stream_pressure).toBe(true)
    const denied = await open(b)
    expect(denied.status).toBe(503)
    expect(denied.headers.get('retry-after')).toBe('5')
    expect((await denied.json()).error.code).toBe('STREAM_CAPACITY')
  } finally {
    await first.body?.cancel()
  }
  await until(async () => !evaluate(await metrics()).stream_pressure, 'released stream')
  const next = await open(b)
  expect(next.status).toBe(200)
  await next.body?.cancel()
  await until(async () => !evaluate(await metrics()).stream_pressure, 'second release')
  expect(await metrics()).not.toMatch(
    /tomato_http_seconds_count\{route="\/api\/orders\/:id\/track",status="200"/,
  )
})
it('discards a timed out client and rolls back its open transaction', async () => {
  const db = pool(env.cfg.url, 1, 200)
  try {
    await expect(
      tx(db, async (c) => {
        await c.query("insert into actors(role) values('ADMIN')")
        await c.query('select pg_sleep(0.5)')
      }),
    ).rejects.toThrow('Query read timeout')
    expect((await db.query('select * from actors')).rowCount).toBe(0)
  } finally {
    await db.end()
  }
})
it('keeps jobs eligible when a connection fault interrupts dispatch', async () => {
  const {
    customers: [a],
    restaurants: [s],
    riders: [r],
  } = await api.seed()
  await api.ready(a, s)
  await api.ping(r)
  const { db } = env
  await db.query(`create function interrupt_attempt() returns trigger language plpgsql as $$
 begin raise exception 'interrupted' using errcode='08006';end $$;
 create trigger connection_fault before insert on attempts for each row execute function interrupt_attempt()`)
  try {
    await expect(processOne(db, env.cfg)).rejects.toMatchObject({ code: '08006' })
    expect((await db.query('select faults,parked from work')).rows).toEqual([
      { faults: 0, parked: false },
    ])
  } finally {
    await db.query('drop trigger connection_fault on attempts; drop function interrupt_attempt()')
  }
  expect(await processOne(db, env.cfg)).toBe(true)
  expect(await api.offers(r)).toHaveLength(1)
})
