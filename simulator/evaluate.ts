// An HTTP-only acceptance test. No server imports, database access, time changes or mocked requests.
import 'dotenv/config'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'

const base = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:' + (process.env.PORT || '3000')
const secret = process.env.PAYMENT_WEBHOOK_SECRET
assert.ok(secret, 'Set the evaluation webhook secret')
type Actor = { id: string; token: string }
type Offer = { order_id: string; offer_id: string }
let requests = 0
async function call(
  path: string,
  actor?: Actor,
  body?: unknown,
  expected = 200,
  headers: Record<string, string> = {},
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const res = await fetch(base + path, {
    method: raw === undefined ? 'GET' : 'POST',
    body: raw,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      ...(raw === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...headers,
    },
  })
  requests++
  assert.equal(res.status, expected, path + ' returned ' + res.status)
  const json = await res.json()
  if (expected >= 400) {
    assert.equal(typeof json.error?.code, 'string')
    assert.equal(typeof json.error?.message, 'string')
    assert.ok(json.error?.request_id)
    assert.equal(json.error.request_id, res.headers.get('x-request-id'))
  }
  return json
}
assert.ok((await call('/health/ready')).ok)
const ui = await fetch(base + '/docs', { signal: AbortSignal.timeout(5000) })
assert.ok(ui.ok && (await ui.text()).includes('SwaggerUI'))
const { paths } = await call('/docs/openapi.json')
for (const [method, list] of Object.entries({
  post: [
    '/api/eval/actors',
    '/api/orders',
    '/api/orders/{id}/status',
    '/api/payments/webhook',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/support/ask',
  ],
  get: ['/api/riders/{id}/offers', '/api/orders/{id}', '/api/orders/{id}/track', '/docs'],
}))
  for (const path of list) assert.ok(paths[path]?.[method], method + ' ' + path)
const near = { lat: 18.5204, lng: 73.8567 }
const actors = await call('/api/eval/actors', undefined, {
  riders: 100,
  restaurants: 10,
  customers: 200,
  near,
  rider_capacity: 2,
})
assert.deepEqual(Object.keys(actors).sort(), ['customers', 'restaurants', 'riders'])
for (const [key, size] of Object.entries({ riders: 100, restaurants: 10, customers: 200 })) {
  assert.equal(actors[key].length, size)
  assert.equal(new Set(actors[key].map((x: Actor) => x.id)).size, size)
  for (const actor of actors[key]) {
    const rider = key === 'riders'
    assert.deepEqual(Object.keys(actor).sort(), rider ? ['capacity', 'id', 'token'] : ['id', 'token'])
    assert.ok(actor.token && actor.id)
    if (rider) assert.equal(actor.capacity, 2)
  }
}
const [owner, stranger] = actors.customers as Actor[],
  [shop] = actors.restaurants as Actor[],
  [first, second] = actors.riders as Actor[]
const key = { 'Idempotency-Key': randomUUID() }
const input = { restaurant_id: shop.id, total: 500, delivery_location: { lat: 18.53, lng: 73.86 } }
const created = await Promise.all(
  Array.from({ length: 8 }, () => call('/api/orders', owner, input, 201, key)),
)
assert.equal(new Set(created.map((o) => o.id)).size, 1)
const { id } = created[0],
  order = '/api/orders/' + id
assert.ok(id)
assert.equal(created[0].total, 500)
assert.equal(created[0].status, 'PLACED')
await call(order, undefined, undefined, 401)
await call(order, stranger, undefined, 404)
const change = (actor: Actor, status: string, expected = 200) =>
  call(order + '/status', actor, { status }, expected)
await change(shop, 'ACCEPTED', 409)
const raw =
  JSON.stringify(
    { id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: 500 } },
    null,
    2,
  ) + '\n'
const t = Math.floor(Date.now() / 1000)
const signature = {
  'X-Signature':
    't=' +
    t +
    ',v1=' +
    createHmac('sha256', secret)
      .update(t + '.' + raw)
      .digest('hex'),
}
await call('/api/payments/webhook', undefined, raw.trim(), 401, signature)
await Promise.all(
  Array.from({ length: 5 }, () => call('/api/payments/webhook', undefined, raw, 200, signature)),
)
await change(shop, 'ACCEPTED')
const riderBase = (r: Actor) => '/api/riders/' + r.id
const ping = (r: Actor, pos = near) => call(riderBase(r) + '/location', r, pos)
const refresh = () => Promise.all([ping(first), ping(second, { ...near, lat: near.lat + 0.002 })])
const inbox = async (r: Actor): Promise<Offer[]> => {
  const result = await call(riderBase(r) + '/offers', r)
  assert.deepEqual(Object.keys(result), ['offers'])
  for (const o of result.offers) assert.deepEqual(Object.keys(o).sort(), ['offer_id', 'order_id'])
  return result.offers
}
const accept = (r: Actor, o: Offer, status = 200) =>
  call(riderBase(r) + '/offers/' + o.offer_id + '/accept', r, {}, status)
async function waitFor(r: Actor, limit: number) {
  while (performance.now() < limit) {
    const offer = (await inbox(r)).find((o) => o.order_id === id)
    if (offer) return offer
    await wait(200)
  }
  throw Error('No offer before the evaluation deadline')
}
const ask = (actor: Actor, question: string, status = 200) =>
  call('/api/support/ask', actor, { order_id: id, question }, status)
await refresh()
const start = performance.now()
await change(shop, 'READY')
const original = await waitFor(first, start + 5000)
const firstMs = Math.round(performance.now() - start)
assert.equal((await inbox(second)).length, 0)
await change(first, 'PICKED_UP', 409)
for (let i = 1; i <= 5; i++) {
  await wait(Math.max(0, start + i * 5000 - performance.now()))
  await refresh()
  assert.ok((await inbox(first)).some((o) => o.offer_id === original.offer_id))
  assert.equal((await inbox(second)).length, 0)
}
await wait(Math.max(0, start + 30000 - performance.now()))
await refresh()
const replacement = await waitFor(second, start + 36000)
const nextMs = Math.round(performance.now() - start)
assert.notEqual(replacement.offer_id, original.offer_id)
await accept(first, original, 409)
assert.equal((await inbox(first)).length, 0)
await Promise.all(Array.from({ length: 8 }, () => accept(second, replacement)))
assert.equal((await call(order, owner)).rider_id, second.id)
await ask(stranger, 'Where is this order?', 404)
const support = await ask(owner, 'Where is my order?')
assert.equal(support.facts.order_id, id)
assert.equal(support.location.lat, near.lat + 0.002)
await call(order + '/track', stranger, undefined, 404)
const stream = await fetch(base + order + '/track', {
  headers: { authorization: 'Bearer ' + owner.token },
  signal: AbortSignal.timeout(12000),
})
assert.ok(stream.body && stream.headers.get('content-type')?.startsWith('text/event-stream'))
const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
let buffer = ''
async function next() {
  while (!buffer.includes('\n\n')) {
    const result = await reader.read()
    assert.ok(!result.done, 'SSE ended before expected state')
    buffer += result.value
  }
  const end = buffer.indexOf('\n\n'),
    frame = buffer.slice(0, end)
  buffer = buffer.slice(end + 2)
  const payload = JSON.parse(frame.split('data: ')[1])
  assert.equal(payload.facts.order_id, id)
  return payload
}
const init = await next()
assert.ok(init.facts.eta_at)
await ping(second, near)
const update = await next()
assert.equal(update.location.lat, near.lat)
assert.notEqual(update.facts.eta_at, init.facts.eta_at)
await change(second, 'PICKED_UP')
assert.equal((await next()).facts.status, 'PICKED_UP')
await change(owner, 'CANCELLED', 409)
await change(second, 'DELIVERED')
const final = await next()
assert.equal(final.facts.status, 'DELIVERED')
assert.equal(final.location.lat, null)
assert.equal(final.facts.eta_at, null)
assert.ok((await reader.read()).done)
assert.equal((await call(order, owner)).status, 'DELIVERED')
assert.deepEqual(await call('/api/orders', owner, input, 201, key), created[0])
// Move synthetic supply away from the test pickup so a second run can use the same pin.
await Promise.all([first, second].map((r) => ping(r, { ...near, lat: near.lat + 2 })))
console.log(
  JSON.stringify(
    {
      ok: true,
      actors: { riders: 100, restaurants: 10, customers: 200 },
      active_riders: 2,
      json_requests: requests,
      first_offer_observed_ms: firstMs,
      replacement_offer_observed_ms: nextMs,
      original_present_at_25s: true,
      stale_accept_http: 409,
      concurrent_accepts: 8,
      payment_event_posts: 5,
      sse_location_change: true,
      terminal_stream_closed: true,
      support: support.mode,
      final_status: final.facts.status,
    },
    null,
    2,
  ),
)
