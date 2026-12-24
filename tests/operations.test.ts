import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Buckets } from '../src/auth/limit.js'
import { Alerts, evaluate, sample } from '../src/monitor.js'
import { createApi } from '../src/api.js'
import { managed } from '../src/managed.js'
import { config } from '../src/config.js'
import { audit } from '../src/db/audit.js'
import * as pools from '../src/db/pool.js'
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

it('defaults to direct connections and rejects blanket or hop-only proxy trust', () => {
  vi.stubEnv('TRUST_PROXY', undefined)
  expect(config().trustProxy).toBe(false)
  for (const value of ['true', '1', '127.0.0.1,invalid']) {
    vi.stubEnv('TRUST_PROXY', value)
    expect(() => config()).toThrow(/TRUST_PROXY/)
  }
})
it('keys both public limits by the nearest untrusted client behind known proxies', async () => {
  vi.stubEnv('TRUST_PROXY', '192.0.2.1, 192.0.2.8/30')
  const server = createApi({ ...env.cfg, trustProxy: config().trustProxy })
  const take = vi.spyOn(Buckets.prototype, 'take')
  try {
    for (const url of ['/api/eval/actors', '/api/payments/webhook']) {
      for (const [peer, client] of [
        ['192.0.2.1', '198.51.100.1'],
        ['192.0.2.1', '198.51.100.2'],
        ['203.0.113.1', '198.51.100.1'],
      ]) {
        await server.inject({
          method: 'POST',
          url,
          remoteAddress: peer,
          payload: {},
          headers: { 'x-forwarded-for': '203.0.113.99, ' + client + ', 192.0.2.9' },
        })
        expect(take.mock.lastCall?.[0]).toBe(url + ':' + (peer === '192.0.2.1' ? client : peer))
      }
    }
  } finally {
    take.mockRestore()
    await server.close()
  }
})
it('loads the same migrations for managed startup and readiness outside the project root', async () => {
  const cwd = process.cwd()
  try {
    process.chdir(fileURLToPath(new URL('.', import.meta.url)))
    const instance = await managed({ ...env.cfg, host: '127.0.0.1', port: 0 })
    try {
      await until(async () => (await instance.app.inject('/health/ready')).statusCode === 200, 'ready')
    } finally {
      await instance.app.close()
    }
  } finally {
    process.chdir(cwd)
  }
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
it('logs only server metadata and the public error code, including for routing errors', async () => {
  const lines: string[] = []
  const server = createApi(env.cfg, { write: (line) => lines.push(line) })
  try {
    const {
      riders: [rider],
    } = await api.seed()
    const url = '/api/riders/' + rider.id + '/location?trace=private-query'
    const ok = await server.inject({
      method: 'POST',
      url,
      headers: {
        authorization: 'Bearer ' + rider.token,
        'x-signature': 'private-signature',
        'x-metrics-token': 'private-metrics',
        'request-id': 'private-id',
      },
      payload: { lat: 18.123456, lng: 73.654321 },
    })
    expect(ok.statusCode).toBe(200)
    const responses = [
      await server.inject({ method: 'POST', url, payload: { text: 'private-body' } }),
      await server.inject('/api/orders/%ZZ?secret=private-query'),
      await server.inject('/private-path'),
      await server.inject('/health/ready'),
    ]
    const output = lines.join('')
    for (const marker of [
      'private-',
      rider.token,
      rider.id,
      '18.123456',
      '73.654321',
      'Bearer ',
      'headers',
      'body',
    ])
      expect(output.includes(marker)).toBe(false)
    const logs = lines.map((line) => JSON.parse(line))
    expect(logs).toHaveLength(5)
    expect(logs[0]).toMatchObject({
      method: 'POST',
      route: '/api/riders/:id/location',
      status: 200,
      request_id: ok.headers['x-request-id'],
    })
    expect(logs[0]).not.toHaveProperty('code')
    for (const log of logs) expect(log.duration_ms).toBeGreaterThanOrEqual(0)
    expect(responses.map((r) => r.statusCode)).toEqual([401, 400, 404, 503])
    responses.forEach((r, i) => {
      expect(logs[i + 1]).toMatchObject({
        status: r.statusCode,
        request_id: r.headers['x-request-id'],
        code: r.json().error.code,
      })
    })
  } finally {
    await server.close()
  }
})
it('bounds API and worker pools independently and rejects invalid limits', async () => {
  for (const name of ['DB_POOL_MAX', 'WORKER_POOL_MAX']) {
    for (const bad of ['0', '1.5', '101', 'bad']) {
      vi.stubEnv(name, bad)
      expect(() => config()).toThrow(name)
    }
    vi.stubEnv(name, undefined)
  }
  expect(config()).toMatchObject({ dbPoolMax: 10, workerPoolMax: 3 })
  vi.stubEnv('DB_POOL_MAX', '4')
  vi.stubEnv('WORKER_POOL_MAX', '1')
  const { dbPoolMax, workerPoolMax } = config()
  const created = vi.spyOn(pools, 'pool')
  try {
    const instance = await managed({ ...env.cfg, dbPoolMax, workerPoolMax, host: '127.0.0.1', port: 0 })
    try {
      // Migration, API, worker. LISTEN uses dedicated clients outside these pools.
      expect(created.mock.calls.map((args) => args[1])).toEqual([1, 4, 1])
    } finally {
      await instance.app.close()
    }
  } finally {
    created.mockRestore()
  }
})
it.each([
  [undefined, 'LOCAL_TOOLS'],
  ['MOCK-ONLY', 'MODEL_TOOLS'],
] as const)('starts managed with key %s and serves grounded support via %s', async (key, mode) => {
  vi.stubEnv('OPENAI_API_KEY', key)
  const cfg = { ...env.cfg, aiKey: config().aiKey, port: 0, host: '127.0.0.1' }
  const provider = vi.fn<typeof fetch>(async () =>
    Response.json({
      output: [{ type: 'function_call', name: 'explain_delay', arguments: '{}' }],
    }),
  )
  const instance = await managed(cfg, cfg.url, false, provider)
  try {
    expect(provider).not.toHaveBeenCalled()
    const client = new Api(instance.base, cfg.payment)
    const {
      customers: [owner],
      restaurants: [shop],
    } = await client.seed()
    const { id } = await client.create(owner, shop)
    const result = await client.ok('/api/support/ask', owner, {
      order_id: id,
      question: 'payment stuck?',
    })
    expect(result).toMatchObject({
      mode,
      tool: 'explain_delay',
      delay_reason: 'PAYMENT_PENDING',
      facts: { order_id: id, status: 'PLACED', eta_at: null },
    })
    expect(provider).toHaveBeenCalledTimes(key ? 1 : 0)
  } finally {
    await instance.app.close()
  }
})
it('starts the managed API and dispatch together and removes its heartbeat on shutdown', async () => {
  const cfg = { ...env.cfg, port: 0, host: '127.0.0.1', poll: 25 }
  await expect(managed({ ...cfg, eval: false })).rejects.toThrow(/EVAL_ENABLED/)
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
