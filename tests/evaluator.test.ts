import { beforeAll, beforeEach, afterEach, afterAll, expect, it } from 'vitest'
import { request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Api, near, signature, type Identity } from '../simulator/client.js'
import { isolated } from '../simulator/isolated.js'
import { createApi } from '../src/api.js'
import { seed } from '../src/auth/actors.js'
import { token } from '../src/auth/tokens.js'
import { processOne } from '../src/dispatch/queue.js'
import { audit } from '../src/db/audit.js'
import { runWorker } from '../src/worker.js'

let env: Awaited<ReturnType<typeof isolated>>, app: ReturnType<typeof createApi>, api: Api
let customer: Identity, other: Identity, shop: Identity, rider: Identity, backup: Identity
beforeAll(async () => {
  env = await isolated('TEST_DATABASE_URL')
  app = createApi(env.cfg)
  api = new Api(await app.listen({ host: '127.0.0.1', port: 0 }), env.cfg.payment)
}, 30000)
beforeEach(async () => {
  const { db, cfg } = env
  expect((await db.query('select current_schema() name')).rows[0].name).toBe(env.name)
  await db.query('truncate actors cascade')
  const a = await seed(db, cfg.jwt, { customers: 2, restaurants: 1, riders: 2, rider_capacity: 2, near })
  ;[customer, other] = a.customers
  ;[shop] = a.restaurants
  ;[rider, backup] = a.riders
})
afterEach(async () => {
  expect(Object.values(await audit(env.db)).every((v) => v === 0)).toBe(true)
})
afterAll(async () => {
  await app?.close()
  await env?.dispose()
})
const location = () => '/api/riders/' + rider.id + '/location'
const order = () => api.create(customer, shop)
const ready = () => api.ready(customer, shop)
const work = () => processOne(env.db, env.cfg)
function chunked(path: string, body = '', type?: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      api.base + path,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + rider.token,
          'transfer-encoding': 'chunked',
          ...(type ? { 'content-type': type } : {}),
        },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}
for (const action of ['accept', 'decline']) {
  it(
    'accepts a proxy-framed empty POST for ' + action + ' while rejecting untyped payloads',
    async () => {
      await api.ping(rider)
      await ready()
      await work()
      const [offer] = await api.offers(rider)
      const path = '/api/riders/' + rider.id + '/offers/' + offer.offer_id + '/' + action
      expect(await chunked(path, '{}')).toBe(415)
      expect(await chunked(path, '', 'application/octet-stream')).toBe(415)
      expect(await chunked(path)).toBe(200)
    },
  )
  it.each(['text/plain', 'application/x-www-form-urlencoded'])(
    action + ' accepts only zero bytes with %s',
    async (type) => {
      await api.ping(rider)
      await ready()
      await work()
      const [offer] = await api.offers(rider)
      const path = '/api/riders/' + rider.id + '/offers/' + offer.offer_id + '/' + action
      expect(await chunked(path, '{}', type)).toBe(415)
      expect(await chunked(path, ' ', type)).toBe(415)
      const headers = { 'content-type': type }
      expect(
        (await api.request(path, rider, '', { ...headers, 'content-encoding': 'gzip' })).status,
      ).toBe(415)
      const status =
        action === 'accept'
          ? (await api.request(path, rider, '', headers)).status
          : await chunked(path, '', type + '; charset=UTF-8')
      expect(status).toBe(200)
    },
  )
}
it.each(['text/plain', 'application/x-www-form-urlencoded'])(
  'keeps %s out of payments, locations and orders even when empty',
  async (type) => {
    expect(await chunked('/api/payments/webhook', '', type)).toBe(415)
    expect(await chunked(location(), '', type)).toBe(415)
    expect((await api.request('/api/orders', customer, '', { 'content-type': type })).status).toBe(415)
  },
)
it('does not accept an empty chunked payment or position update', async () => {
  expect(await chunked('/api/payments/webhook')).toBe(415)
  expect(await chunked(location())).toBe(415)
})
const support = (order_id: string, question = 'Where is my order?') =>
  api.ok('/api/support/ask', customer, { order_id, question })

it('uses the documented error body even when the router cannot decode an ID', async () => {
  for (const segment of ['%ZZ', 'a'.repeat(128)]) {
    const result = await api.request('/api/orders/' + segment, customer)
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({
      code: 'INVALID_INPUT',
      request_id: result.headers.get('x-request-id'),
    })
  }
})
it('rejects noncanonical UUIDs before querying PostgreSQL', async () => {
  const { id } = await order()
  const urn = 'urn:uuid:' + id
  expect((await api.request('/api/orders/' + urn, customer)).status).toBe(400)
  expect(
    (await api.request('/api/support/ask', customer, { order_id: urn, question: 'Where?' })).status,
  ).toBe(400)
  expect((await api.request(location(), rider, { ...near, ping_id: urn })).status).toBe(400)
})
it('rejects out-of-range device dates as client errors', async () => {
  for (const timestamp of [
    '0000-01-01T00:00:00Z',
    '2026-12-10T00:00:00+22:00',
    '2026-02-30T14:00:00Z',
  ]) {
    const response = await api.request(location(), rider, { ...near, timestamp })
    expect([400, 422], timestamp).toContain(response.status)
  }
})
it('rejects a malformed signed subject and ambiguous authorization headers', async () => {
  const malformed = await token(env.cfg.jwt, '-'.repeat(36), 'CUSTOMER')
  expect(
    (await api.request('/api/orders/' + randomUUID(), { ...customer, token: malformed })).status,
  ).toBe(401)
  const { id } = await order()
  const status = await new Promise<number | undefined>((resolve, reject) => {
    request(
      api.base + '/api/orders/' + id,
      {
        headers: [
          'Host',
          new URL(api.base).host,
          'Authorization',
          'Bearer ' + customer.token,
          'Authorization',
          'Bearer ' + other.token,
        ],
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
      .on('error', reject)
      .end()
  })
  expect(status).toBe(401)
})
it('keeps fractional signed amounts from rounding to the exact integer total', async () => {
  const { id } = await order()
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: 500 } }
  const raw = JSON.stringify(event).replace('"amount":500', '"amount":500.0000000000000001')
  const response = await api.request('/api/payments/webhook', undefined, raw, {
    'X-Signature': signature(raw, api.secret),
  })
  expect(response.status).toBe(400)
  expect((await api.ok('/api/orders/' + id, customer)).payment_status).toBe('PENDING')
  await api.pay(id, event.id)
})
it('rejects fractional totals even when JavaScript rounds them and accepts equivalent exact exponents', async () => {
  const raw = JSON.stringify({ restaurant_id: shop.id, total: 500, delivery_location: near })
  const send = (n: string) =>
    api.request('/api/orders', customer, raw.replace('"total":500', '"total":' + n), {
      'Idempotency-Key': 'precision',
    })
  expect((await send('499.999999999999999999')).status).toBe(400)
  const good = await send('5.0000e+2')
  expect(good.status).toBe(201)
  expect((await send('500.0')).body.id).toBe(good.body.id)
})
it('rejects invalid unicode in a webhook event ID before persisting a lossy replacement', async () => {
  const { id } = await order()
  const raw = JSON.stringify({
    id: String.fromCharCode(0xd800),
    type: 'payment.succeeded',
    data: { order_id: id, amount: 500 },
  })
  expect(
    (
      await api.request('/api/payments/webhook', undefined, raw, {
        'X-Signature': signature(raw, api.secret),
      })
    ).status,
  ).toBe(400)
})

async function withWorker(run: () => Promise<void>) {
  const controller = new AbortController()
  const running = runWorker({ ...env.cfg, poll: 40 }, controller.signal)
  try {
    await expect
      .poll(
        async () =>
          (await env.db.query("select 1 from worker_heartbeats where seen_at>now()-interval '1 second'"))
            .rowCount,
        { timeout: 3000 },
      )
      .toBe(1)
    await run()
  } finally {
    controller.abort()
    await running
  }
}
it('does not let an old ping ID rewind the current fix or extend online time', async () => {
  const first = { ...near, ping_id: randomUUID() }
  await api.ok(location(), rider, first)
  const newer = await api.ok(location(), rider, {
    ...near,
    lng: near.lng + 0.001,
    ping_id: randomUUID(),
  })
  const replay = await api.ok(location(), rider, first)
  expect(replay).toEqual({ accepted: false, seen_at: newer.seen_at })
  const {
    rows: [fix],
  } = await env.db.query('select revision,st_x(pos::geometry) lng from fixes where rider_id=$1', [
    rider.id,
  ])
  expect(Number(fix.revision)).toBe(2)
  expect(fix.lng).toBeCloseTo(near.lng + 0.001, 6)
})
it('waits for a rider entering the search radius without sleeping through a long no-supply retry', async () => {
  await api.ping(rider, { ...near, lat: near.lat + 0.1 })
  const id = await ready()
  await env.db.query('update work set misses=6')
  await work()
  const {
    rows: [job],
  } = await env.db.query("select run_at>now()+interval '10 seconds' pending from work")
  expect(job.pending).toBe(true)
  await withWorker(async () => {
    await api.ping(rider, near)
    await expect
      .poll(async () => (await api.offers(rider))[0]?.order_id, { timeout: 2200, interval: 150 })
      .toBe(id)
  })
})
it('replays a concurrent ping only once and suppresses another replay after an untagged update', async () => {
  const ping = { ...near, ping_id: randomUUID() }
  const replies = await Promise.all(Array.from({ length: 6 }, () => api.ok(location(), rider, ping)))
  expect(replies.filter((x) => x.accepted)).toHaveLength(1)
  await api.ping(rider)
  expect((await api.ok(location(), rider, ping)).accepted).toBe(false)
})
it('keeps a rider pending when the only free rider is in cooldown and preserves their remaining capacity', async () => {
  await api.ping(rider)
  const first = await ready()
  await work()
  const [f] = await api.offers(rider)
  await api.decide(rider, f, 'decline')
  await work()
  expect(await api.offers(rider)).toEqual([])
  const second = await ready()
  await work()
  expect((await api.offers(rider)).map((o) => o.order_id)).toEqual([second])
  await api.ping(backup, { ...near, lat: near.lat + 0.002 })
  await env.db.query('update work set run_at=clock_timestamp() where order_id=$1', [first])
  await work()
  expect((await api.offers(backup))[0].order_id).toBe(first)
})

async function assigned(timestamp?: string) {
  await api.ok(location(), rider, { ...near, timestamp })
  const id = await ready()
  await work()
  expect((await api.decide(rider, (await api.offers(rider))[0])).status).toBe(200)
  return id
}
async function track(id: string, as = customer) {
  const abort = new AbortController()
  const res = await fetch(api.base + '/api/orders/' + id + '/track', {
    headers: { authorization: 'Bearer ' + as.token },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
  })
  return { res, close: () => abort.abort() }
}
it('withholds ETA for a delayed device reading even when its server receipt is new', async () => {
  const id = await assigned(new Date(Date.now() - 21000).toISOString())
  const stream = await track(id)
  try {
    const reader = stream.res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let frame = ''
    while (!/\ndata: [^\n]+\n\n/.test(frame)) {
      const data = await reader.read()
      if (data.done) throw Error('early close')
      frame += data.value
    }
    expect(frame).toMatch(/^retry: 3000\n\nid: /)
    const first = JSON.parse(frame.split('data: ')[1].split('\n')[0])
    expect(first.freshness.stale).toBe(true)
    expect(first.facts.eta_at).toBeNull()
    expect(await support(id)).toMatchObject({
      delay_reason: 'LOCATION_STALE',
      facts: { eta_at: null },
      location: { lat: null, lng: null },
    })
    await api.ping(rider)
    expect((await support(id)).facts.eta_at).toBeTruthy()
  } finally {
    stream.close()
  }
})
it('answers where using the latest own rider fix, without inventing movement when offline', async () => {
  const id = await assigned()
  await api.status(id, rider, 'PICKED_UP')
  const reply = await support(id)
  expect(reply.location).toMatchObject(near)
  expect(reply.answer).toContain(String(near.lat))
  await env.db.query("update fixes set seen_at=now()-interval '61 seconds'")
  const gone = await support(id)
  expect(gone.answer).not.toMatch(/en route|moving|18\.5204/i)
  expect(gone.location.lat).toBeNull()
  expect(gone.delay_reason).toBe('RIDER_OFFLINE')
  await api.status(id, rider, 'DELIVERED')
  expect((await support(id)).location.lat).toBeNull()
})
it('recognizes delay paraphrases and refuses to speculate about unobserved causes', async () => {
  const { id } = await order()
  await api.pay(id)
  for (const question of [
    'Is my delivery delayed?',
    'My order is taking forever',
    'What caused the delay in my delivery?',
  ]) {
    const response = await support(id, question)
    expect(response.tool, question).toBe('explain_delay')
    expect(response.delay_reason).toBe('UNKNOWN')
    expect(response.answer).toContain('no verified reason')
  }
})
it('bounds simultaneous SSE subscriptions per customer and releases the quota on disconnect', async () => {
  const { id } = await order()
  const open = await Promise.all(Array.from({ length: 8 }, () => track(id)))
  try {
    expect(open.every((x) => x.res.status === 200)).toBe(true)
    const next = await track(id)
    try {
      expect(next.res.status).toBe(429)
      expect(next.res.headers.get('retry-after')).toBeTruthy()
    } finally {
      next.close()
    }
    const otherOrder = await api.create(other, shop)
    const independent = await track(otherOrder.id, other)
    independent.close()
    expect(independent.res.status).toBe(200)
    open[0].close()
    await wait(120)
    const reopened = await track(id)
    reopened.close()
    expect(reopened.res.status).toBe(200)
  } finally {
    open.forEach((x) => x.close())
  }
})

it('detects an order status written without the corresponding timeline event', async () => {
  const { id } = await order()
  await api.pay(id)
  await env.db.query("update orders set status='ACCEPTED' where id=$1", [id])
  try {
    expect((await audit(env.db)).status_history).toBe(1)
  } finally {
    await env.db.query('truncate actors cascade')
  }
})
it('checks a delivered order retains a matching completion record', async () => {
  const id = await assigned()
  await api.status(id, rider, 'PICKED_UP')
  await api.status(id, rider, 'DELIVERED')
  await env.db.query("update offers set state='CANCELLED' where order_id=$1", [id])
  try {
    expect((await audit(env.db)).delivery_proof).toBe(1)
  } finally {
    await env.db.query('truncate actors cascade')
  }
})
it('detects a cancelled order still marked paid after a partial refund update', async () => {
  const { id } = await order()
  await api.pay(id)
  await api.status(id, customer, 'CANCELLED')
  await env.db.query("update payments set state='PAID' where order_id=$1", [id])
  try {
    expect((await audit(env.db)).refund_state).toBe(1)
  } finally {
    await env.db.query('truncate actors cascade')
  }
})
