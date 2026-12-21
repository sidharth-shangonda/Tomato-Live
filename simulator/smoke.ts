import 'dotenv/config'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Api, type SeedResult, type Offer } from './client.js'
import { required } from '../src/config.js'

// Exercise a deployed evaluator installation through HTTP only. Keep tokens out of logs.
const base = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:' + (process.env.PORT || '3000')
const api = new Api(base, required('PAYMENT_WEBHOOK_SECRET'))
assert.equal((await api.ok('/health/ready')).ok, true)
assert.ok((await api.ok('/docs/openapi.json')).paths['/api/payments/webhook'])
const near = { lat: 18 + randomInt(100000) / 100000, lng: 73 + randomInt(100000) / 100000 }
const actors: SeedResult = await api.ok('/api/eval/actors', undefined, {
  riders: 1,
  restaurants: 1,
  customers: 1,
  near,
  rider_capacity: 2,
})
const [customer] = actors.customers,
  [rider] = actors.riders,
  [store] = actors.restaurants
await api.ping(rider, near)
const { id } = await api.create(customer, store, undefined, { ...near, lat: near.lat + 0.005 })
assert.equal(
  (await api.request('/api/orders/' + id + '/status', store, { status: 'ACCEPTED' })).status,
  409,
)
await api.pay(id)
await api.status(id, store, 'ACCEPTED')
await api.status(id, store, 'READY')
let offer: Offer | undefined
for (let i = 0; i < 50 && !offer; i++) {
  await wait(200)
  offer = (await api.offers(rider)).find((x) => x.order_id === id)
}
assert.ok(offer, 'No offer in 10 seconds')
assert.equal((await api.decide(rider, offer)).status, 200)
const controller = new AbortController()
try {
  const stream = await fetch(base + '/api/orders/' + id + '/track', {
    headers: { authorization: 'Bearer ' + customer.token },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
  })
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/)
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function readFrame() {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read()
      assert.ok(!done, 'Stream closed early')
      buffer += value
    }
    const end = buffer.indexOf('\n\n'),
      frame = buffer.slice(0, end)
    buffer = buffer.slice(end + 2)
    return JSON.parse(frame.split('data: ')[1])
  }
  const first = await readFrame()
  assert.equal(first.facts.order_id, id)
  assert.equal(first.facts.phase, 'TO_PICKUP')
  assert.ok(first.facts.eta_at)
  await api.ping(rider, { ...near, lat: near.lat + 0.0004 })
  const next = await readFrame()
  assert.ok(next.location_revision > first.location_revision)
  const answer = await api.ok('/api/support/ask', customer, {
    order_id: id,
    question: 'Where is my food?',
  })
  assert.equal(answer.facts.status, 'READY')
  assert.equal(answer.facts.order_id, id)
  await api.status(id, rider, 'PICKED_UP')
  await api.status(id, rider, 'DELIVERED')
  let last = next
  while (last.facts.phase !== 'TERMINAL') last = await readFrame()
  assert.equal(last.facts.status, 'DELIVERED')
  assert.equal(last.location.lat, null)
  const receipt = await api.ok('/api/orders/' + id, customer)
  assert.equal(receipt.status, 'DELIVERED')
  assert.equal(receipt.total, 500)
  console.log(
    JSON.stringify({
      ok: true,
      order: receipt.id,
      status: receipt.status,
      tracking: 'terminal',
      support: answer.mode,
    }),
  )
} finally {
  controller.abort()
}
