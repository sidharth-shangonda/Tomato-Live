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
