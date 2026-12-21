import { seed } from '../src/auth/actors.js'
import { beforeAll, beforeEach, afterAll, afterEach, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { isolated } from '../simulator/isolated.js'
import { Api, near, signature, type Identity } from '../simulator/client.js'
import { createApi } from '../src/api.js'
import { audit } from '../src/db/audit.js'
import { processOne, sweep, wakeWaiting } from '../src/dispatch/queue.js'
import { token } from '../src/auth/tokens.js'
import { pool } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
let env: Awaited<ReturnType<typeof isolated>>, app: ReturnType<typeof createApi>, second: typeof app
let api: Api, api2: Api, db: ReturnType<typeof pool>
let owner: Identity, store: Identity, outsider: Identity, r: Identity, s: Identity
beforeAll(async () => {
  env = await isolated('TEST_DATABASE_URL')
  db = env.db
  app = createApi(env.cfg)
  second = createApi(env.cfg)
  api = new Api(await app.listen({ port: 0, host: '127.0.0.1' }), env.cfg.payment)
  api2 = new Api(await second.listen({ port: 0, host: '127.0.0.1' }), env.cfg.payment)
}, 30000)
beforeEach(async () => {
  // Use only this run's random schema, even when several suites run concurrently.
  if ((await db.query('select current_schema() as name')).rows[0].name !== env.name)
    throw Error('wrong schema')
  await db.query('truncate actors cascade')
  const a = await seed(db, env.cfg.jwt, {
    riders: 2,
    customers: 2,
    restaurants: 1,
    rider_capacity: 2,
    near,
  })
  ;[owner, outsider] = a.customers
  ;[store] = a.restaurants
  ;[r, s] = a.riders
})
afterEach(async () => {
  expect(Object.values(await audit(db)).every((n) => n === 0)).toBe(true)
})
afterAll(async () => {
  await Promise.all([app?.close(), second?.close()])
  await env?.dispose()
})
const work = () => processOne(db, env.cfg)
const count = async (sql: string) => (await db.query(sql)).rows[0].n
const ready = () => api.ready(owner, store)
const postStatus = (id: string, a: Identity, status: string) =>
  api.request('/api/orders/' + id + '/status', a, { status })

it('variable actor counts, slots, signed identities, empty offers and repeatable migrations', async () => {
  await migrate(db)
  const a = await api.seed(3, 3, 7, 2)
  expect([a.riders.length, a.restaurants.length, a.customers.length]).toEqual([3, 2, 7])
  expect(await count('select count(*)::int n from slots')).toBe(13)
  expect(a.riders.every((x) => x.capacity === 3)).toBe(true)
  expect(await api.offers(r)).toEqual([])
})
it('races idempotent creates across API pools and replays only the original payload', async () => {
  const key = randomUUID()
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => (i % 2 ? api : api2).create(owner, store, key)),
  )
  const { id } = results[0]
  expect(new Set(results.map((x) => x.id)).size).toBe(1)
  await api.pay(id)
  await api.status(id, store, 'ACCEPTED')
  expect(await api2.create(owner, store, key)).toEqual(results[0])
  expect(
    (
      await api.request(
        '/api/orders',
        owner,
        { restaurant_id: store.id, delivery_location: near, total: 501 },
        { 'Idempotency-Key': key },
      )
    ).status,
  ).toBe(409)
  expect((await api.create(outsider, store, key)).id).not.toBe(id)
})
it('guards unpaid acceptance and duplicate signed events, including a second event ID', async () => {
  const { id } = await api.create(owner, store)
  expect((await postStatus(id, store, 'ACCEPTED')).status).toBe(409)
  const key = randomUUID()
  await Promise.all(Array.from({ length: 20 }, () => api.pay(id, key)))
  await api.pay(id)
  expect(await count('select count(*)::int n from payments')).toBe(1)
  expect(await count('select count(*)::int n from payment_events')).toBe(2)
  expect(await count("select count(*)::int n from incidents where kind='EXTRA_SUCCESS'")).toBe(1)
  const another = await api.create(owner, store)
  await expect(api.pay(another.id, key)).rejects.toThrow('409')
})
it('verifies the signed bytes before decoding JSON, timestamps, type, amount and duplicate properties', async () => {
  const { id } = await api.create(owner, store)
  const raw =
    JSON.stringify(
      { id: 'event', type: 'payment.succeeded', data: { order_id: id, amount: 500 } },
      null,
      2,
    ) + '\n'
  const post = (body: string, sig = signature(body, api.secret)) =>
    api.request('/api/payments/webhook', undefined, body, { 'X-Signature': sig })
  expect((await post(raw.trim(), signature(raw, api.secret))).status).toBe(401)
  expect((await post(raw, signature(raw, api.secret, 1))).status).toBe(401)
  expect((await post(raw.replace('"amount": 500', '"amount": 501'))).status).toBe(422)
  expect((await post(raw.replace('payment.succeeded', 'other'))).status).toBe(422)
  expect((await post(raw.replace('"amount": 500', '"amount": 500,"amount":500'))).status).toBe(400)
  expect((await post(raw)).status).toBe(200)
})
it('keeps late payments in refund review under both cancellation interleavings', async () => {
  const { id } = await api.create(owner, store)
  await Promise.all([api.pay(id), api2.status(id, owner, 'CANCELLED')])
  expect(await api.ok('/api/orders/' + id, owner)).toMatchObject({
    status: 'CANCELLED',
    payment_status: 'REFUND_REVIEW',
  })
  expect((await postStatus(id, store, 'ACCEPTED')).status).toBe(409)
})
it('enforces ownership, role, expiry and admin access', async () => {
  const { id } = await api.create(owner, store)
  const url = '/api/orders/' + id
  expect((await api.request(url, outsider)).status).toBe(404)
  expect((await api.request(url)).status).toBe(401)
  expect((await postStatus(id, r, 'ACCEPTED')).status).toBe(403)
  expect(
    (await api.request(url, { ...owner, token: await token(env.cfg.jwt, owner.id, 'CUSTOMER', -1) }))
      .status,
  ).toBe(401)
  expect(
    (await api.request(url, { ...owner, token: await token(env.cfg.jwt, owner.id, 'ADMIN') })).status,
  ).toBe(401)
  const admin = (await db.query("insert into actors(role) values('ADMIN') returning id")).rows[0]
  expect(
    (await api.request(url, { ...admin, token: await token(env.cfg.jwt, admin.id, 'ADMIN') })).status,
  ).toBe(200)
})
it('accepts stationary updates, suppresses duplicates and stale pings, and checks coordinates', async () => {
  const path = '/api/riders/' + r.id + '/location'
  const ping = { ...near, ping_id: randomUUID() }
  expect((await api.ok(path, r, ping)).accepted).toBe(true)
  expect((await api.ok(path, r, ping)).accepted).toBe(false)
  expect(
    (await api.ok(path, r, { ...near, timestamp: new Date(Date.now() - 5000).toISOString() })).accepted,
  ).toBe(false)
  expect((await api.ping(r)).accepted).toBe(true)
  expect((await api.request(path, r, { ...near, timestamp: '2000-01-01T00:00:00Z' })).status).toBe(422)
  expect((await api.request(path, r, { ...near, lng: 181 })).status).toBe(400)
  expect((await api.request(path, r, { ...near, lat: '1' })).status).toBe(400)
  expect((await api.request(path, s, near)).status).toBe(404)
})
it('dispatches asynchronously to nearest, replaces decline, blocks stale accept and redelivery', async () => {
  await api.ping(r)
  await api.ping(s, { ...near, lat: 18.53 })
  const id = await ready()
  expect(await api.offers(r)).toHaveLength(0)
  await Promise.all([work(), work()])
  const [first] = await api.offers(r)
  expect(first.order_id).toBe(id)
  expect((await api.decide(s, first)).status).toBe(404)
  expect((await api.decide(r, first, 'decline')).status).toBe(200)
  await work()
  const [next] = await api.offers(s)
  expect((await api.decide(r, first)).status).toBe(409)
  const responses = await Promise.all(Array.from({ length: 10 }, () => api.decide(s, next)))
  expect(responses.every((x) => x.status === 200)).toBe(true)
  expect(await count("select count(*)::int n from timeline where kind='ASSIGNED'")).toBe(1)
  expect((await postStatus(id, r, 'PICKED_UP')).status).toBe(403)
  await Promise.all([api.status(id, s, 'PICKED_UP'), api2.status(id, s, 'PICKED_UP')])
  expect((await postStatus(id, owner, 'CANCELLED')).status).toBe(409)
  await Promise.all([api.status(id, s, 'DELIVERED'), api2.status(id, s, 'DELIVERED')])
  expect((await postStatus(id, store, 'READY')).status).toBe(409)
  expect(await count('select count(*)::int n from offers where slot_no is not null')).toBe(0)
})
it('serializes two workers contending for the last slot with a real lock barrier', async () => {
  await api.ping(r)
  await db.query('delete from slots where slot_no=2')
  await Promise.all([ready(), ready()])
  const barrier = await db.connect()
  try {
    await barrier.query('begin')
    await barrier.query('select id from riders where id=$1 for update', [r.id])
    const jobs = Promise.all([work(), work()])
    let n = 0
    for (let i = 0; i < 80 && n < 2; i++) {
      await wait(10)
      n = await count(
        "select count(*)::int n from pg_stat_activity where datname=current_database() and query like 'select issue(%' and wait_event_type='Lock' and state='active'",
      )
    }
    await barrier.query('rollback')
    await jobs
    expect(n).toBe(2)
  } finally {
    barrier.release(true)
  }
  expect(await api.offers(r)).toHaveLength(1)
  expect(await count("select count(*)::int n from work where kind='DISPATCH'")).toBe(1)
})
it('closes expired offer only once and moves to another rider even if worker was delayed', async () => {
  await api.ping(r)
  await api.ping(s, { ...near, lat: 18.53 })
  await ready()
  await work()
  const [o] = await api.offers(r)
  await db.query("update offers set issued_at=now()-interval '30 seconds',expires_at=now()")
  await sweep(db)
  const [res] = await Promise.all([api.decide(r, o), work(), work()])
  expect(res.status).toBe(409)
  await work()
  expect(await api.offers(s)).toHaveLength(1)
  expect(await count("select count(*)::int n from offers where state='EXPIRED'")).toBe(1)
})
it('recovers missing dispatch and expiry work, respects 60s silence and wakes on supply', async () => {
  await api.ping(r)
  await db.query("update fixes set seen_at=clock_timestamp()-interval '60 seconds'")
  await ready()
  await db.query('delete from work')
  expect(await sweep(db)).toBe(1)
  await work()
  expect(await api.offers(r)).toHaveLength(0)
  await api.ping(r)
  await wakeWaiting(db, env.cfg, [r.id])
  await work()
  expect(await api.offers(r)).toHaveLength(1)
  await db.query('delete from work')
  await sweep(db)
  expect(await count("select count(*)::int n from work where kind='EXPIRE'")).toBe(1)
})
it('commits exactly one release when cancellation races acceptance', async () => {
  await api.ping(r)
  const id = await ready()
  await work()
  const [offer] = await api.offers(r)
  const [decision] = await Promise.all([api.decide(r, offer), api2.status(id, owner, 'CANCELLED')])
  expect([200, 409]).toContain(decision.status)
  expect(await count('select count(*)::int n from offers where slot_no is not null')).toBe(0)
  expect((await api.ok('/api/orders/' + id, owner)).status).toBe('CANCELLED')
})
it('sequences two real orders into one bounded rider-only route and clears it on release', async () => {
  await api.ping(r)
  const ids = [await ready(), await ready()]
  await work()
  await work()
  for (const o of await api.offers(r)) expect((await api.decide(r, o)).status).toBe(200)
  const url = '/api/riders/' + r.id + '/route'
  expect((await api.ok(url, r)).stops).toHaveLength(4)
  expect((await api.request(url, s)).status).toBe(404)
  await api.status(ids[0], r, 'PICKED_UP')
  expect((await api.ok(url, r)).stops).toHaveLength(3)
  await api.status(ids[1], owner, 'CANCELLED')
  expect((await api.ok(url, r)).batched).toBe(false)
})
it('detects pressure and shortens a long miss backoff without exceeding radius', async () => {
  await api.ping(s, { lat: 19, lng: 74 })
  await Promise.all([ready(), ready(), ready()])
  await db.query('update work set misses=10')
  await work()
  expect(
    await count(
      "select count(*)::int n from work where last_reason='SURGE_WAIT' and run_at<=now()+interval '3.26 seconds'",
    ),
  ).toBe(1)
  expect(await api.offers(s)).toHaveLength(0)
})

it('revokes an offline acceptance atomically and never restores it when GPS returns', async () => {
  await api.ping(r)
  await api.ping(s, { ...near, lat: near.lat + 0.001 })
  const id = await ready()
  await work()
  const [o] = await api.offers(r)
  await db.query("update fixes set seen_at=now()-interval '61 seconds' where rider_id=$1", [r.id])
  const attempts = await Promise.all([api.decide(r, o), api2.decide(r, o)])
  expect(attempts.map((t) => t.body.error.code).sort()).toEqual(['RIDER_OFFLINE', 'STALE_OFFER'])
  expect(
    await count(
      "select count(*)::int n from offers where state='REVOKED' and accepted_at is null and slot_no is null",
    ),
  ).toBe(1)
  await api.ping(r)
  await work()
  expect(await api.offers(r)).toEqual([])
  const [next] = await api.offers(s)
  expect(next.order_id).toBe(id)
  expect((await api.decide(s, next)).status).toBe(200)
  expect((await api.decide(r, o)).status).toBe(409)
})
it('rejects forged decision fields but permits an empty POST marked as JSON', async () => {
  await api.ping(r)
  await ready()
  await work()
  const [o] = await api.offers(r)
  const path = '/api/riders/' + r.id + '/offers/' + o.offer_id + '/accept'
  expect((await api.request(path, r, { rider_id: s.id })).status).toBe(400)
  expect((await api.request(path, r, '')).status).toBe(200)
  expect((await api.request(path, r, {})).status).toBe(200)
})
it('breaks an exact distance tie by rider id and excludes a full rider', async () => {
  await db.query('delete from slots where slot_no=2')
  await Promise.all([api.ping(r), api.ping(s)])
  const [a, b] = [r, s].sort((x, y) => x.id.localeCompare(y.id))
  const one = await ready(),
    two = await ready()
  await work()
  expect((await api.offers(a))[0].order_id).toBe(one)
  await work()
  expect((await api.offers(b))[0].order_id).toBe(two)
})
it('serializes pickups against cancellations without losing custody', async () => {
  await api.ping(r)
  const id = await ready()
  await work()
  await api.decide(r, (await api.offers(r))[0])
  const [pick, cancel] = await Promise.all([
    postStatus(id, r, 'PICKED_UP'),
    api2.request('/api/orders/' + id + '/status', owner, { status: 'CANCELLED' }),
  ])
  expect([pick.status, cancel.status].sort()).toEqual([200, 409])
  const order = await api.ok('/api/orders/' + id, owner)
  expect(order.status).toBe(pick.status === 200 ? 'PICKED_UP' : 'CANCELLED')
  expect(order.rider_id).toBe(pick.status === 200 ? r.id : null)
})
it('serializes the same event id submitted for two different orders', async () => {
  const orders = await Promise.all([api.create(owner, store), api2.create(owner, store)])
  const event = randomUUID()
  const results = await Promise.allSettled(orders.map((o, i) => (i ? api2 : api).pay(o.id, event)))
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
  const loser = results.find((x) => x.status === 'rejected')
  expect(loser?.reason.message).toContain('409 EVENT_CONFLICT')
  expect(await count('select count(*)::int n from payments')).toBe(1)
})
it('fails readiness when there is no worker or only a stale heartbeat', async () => {
  const check = async () => (await api.request('/health/ready')).status
  expect(await check()).toBe(503)
  await db.query('insert into worker_heartbeats values(gen_random_uuid(),now())')
  expect(await check()).toBe(200)
  await db.query("update worker_heartbeats set seen_at=now()-interval '11 seconds'")
  expect(await check()).toBe(503)
  await db.query('delete from worker_heartbeats')
})

it('removes disabled riders from the nearest search even if a recent fix exists', async () => {
  await api.ping(r)
  await api.ping(s, { ...near, lat: near.lat + 0.001 })
  await db.query('update actors set enabled=false where id=$1', [r.id])
  await ready()
  await work()
  expect(await api.offers(s)).toHaveLength(1)
  expect((await api.request('/api/riders/' + r.id + '/offers', r)).status).toBe(401)
})

it('keeps the nearest rider rule when distances change during a lock wait', async () => {
  await api.ping(r, { ...near, lat: near.lat + 0.001 })
  await api.ping(s, { ...near, lat: near.lat + 0.01 })
  await ready()
  const block = await db.connect()
  try {
    await block.query('begin')
    await block.query('select id from riders where id=$1 for update', [r.id])
    const worker = work()
    let blocked = 0
    for (let i = 0; i < 80 && !blocked; i++) {
      await wait(10)
      blocked = await count(
        "select count(*)::int n from pg_stat_activity where datname=current_database() and query like 'select issue(%' and wait_event_type='Lock' and state='active'",
      )
    }
    await api.ping(s, near)
    await block.query('rollback')
    await worker
    expect(blocked).toBe(1)
  } finally {
    block.release(true)
  }
  expect(await api.offers(r)).toEqual([])
  await db.query('update work set run_at=now()')
  await work()
  expect(await api.offers(s)).toHaveLength(1)
})
it('keeps the radius strict and switches off surge independently', async () => {
  await api.ping(r)
  await db.query('update fixes set pos=ST_Project(pos,5001,0)')
  await Promise.all([ready(), ready(), ready()])
  await db.query('update work set misses=8')
  await processOne(db, { ...env.cfg, surge: false })
  expect(
    await count(
      "select count(*)::int n from work where last_reason='NO_ELIGIBLE' and run_at>now()+interval '10 seconds'",
    ),
  ).toBe(1)
  expect(await api.offers(r)).toHaveLength(0)
  await db.query('update fixes set pos=ST_Project(pos,2,pi())')
  await work()
  expect(await api.offers(r)).toHaveLength(1)
})
it('parks recurring database faults without losing the paid order, then resumes safely', async () => {
  await api.ping(r)
  const id = await ready()
  await db.query(
    "create function simulate_fault() returns trigger language plpgsql as $$ begin raise exception 'simulated worker failure'; end $$; create trigger fail_issue before insert on attempts for each row execute function simulate_fault()",
  )
  try {
    for (let i = 0; i < 6; i++) {
      await db.query('update work set run_at=now()')
      await expect(work()).rejects.toThrow('simulated worker failure')
    }
    expect(await count('select count(*)::int n from work where parked and faults=6')).toBe(1)
    expect(await count('select count(*)::int n from offers')).toBe(0)
    expect(await sweep(db)).toBe(0)
    expect(await work()).toBe(false)
  } finally {
    await db.query('drop trigger fail_issue on attempts; drop function simulate_fault()')
  }
  await db.query('update work set parked=false,faults=0,run_at=now() where order_id=$1', [id])
  await work()
  expect((await api.offers(r))[0].order_id).toBe(id)
})
it('uses the requested three slots under a burst of twelve paid orders and eight consumers', async () => {
  const {
    riders: [third],
  } = await api.seed(1, 3, 0, 0)
  await api.ping(third)
  await Promise.all(Array.from({ length: 12 }, ready))
  for (let pass = 0; pass < 4; pass++) {
    await db.query("update work set run_at=now() where kind='DISPATCH'")
    await Promise.all(Array.from({ length: 8 }, work))
  }
  const offers = await api.offers(third)
  expect(offers).toHaveLength(3)
  await Promise.all(offers.map((o) => api.decide(third, o)))
  expect(await count("select count(*)::int n from offers where state='ASSIGNED'")).toBe(3)
  expect(await count("select count(*)::int n from work where kind='DISPATCH'")).toBe(9)
  expect((await api.ok('/api/riders/' + third.id + '/route', third)).batched).toBe(false)
})
