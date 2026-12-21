import { refreshPlan } from '../dispatch/route.js'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import type { Config } from '../config.js'
import { tx } from '../db/pool.js'
import { authorize } from '../auth/tokens.js'
import { seed, type Seed, type Point } from '../auth/actors.js'
import type { Buckets } from '../auth/limit.js'
import { fail } from '../errors.js'
import { schema, pathIds } from '../contract.js'
import { fingerprint, header } from './payments.js'
type OrderInput = { restaurant_id: string; total: number; delivery_location: Point }
type Params = { id: string }
type Event = { id: string; type: string; data: { order_id: string; amount: number } }
export function orderRoutes(app: FastifyInstance, db: pg.Pool, cfg: Config, buckets: Buckets) {
  const customer = authorize(db, cfg.jwt, 'CUSTOMER')
  const participant = authorize(db, cfg.jwt, 'CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN')
  const command = buckets.limit(15, 50)
  if (cfg.eval)
    app.post<{ Body: Seed }>(
      '/api/eval/actors',
      {
        schema: { body: schema('Actors') },
        onRequest: buckets.limit(1, 12, true),
      },
      async (req) => seed(db, cfg.jwt, req.body),
    )
  app.post<{ Body: OrderInput }>(
    '/api/orders',
    { schema: { body: schema('Create') }, onRequest: [customer, command] },
    async (req, reply) => {
      const key = header(req, 'idempotency-key')
      if (!key || !/^[!-~]{1,128}$/.test(key)) fail(400, 'INVALID_IDEMPOTENCY_KEY')
      const {
        restaurant_id,
        total,
        delivery_location: { lat, lng },
      } = req.body
      const store = restaurant_id.toLowerCase()
      const { rows } = await db.query('select create_once($1,$2,$3,$4,$5,$6,$7) as result', [
        req.actor.id,
        store,
        key,
        fingerprint(store, total, lat, lng),
        total,
        lat,
        lng,
      ])
      return reply.code(201).send(rows[0].result)
    },
  )
  app.get<{ Params: Params }>(
    '/api/orders/:id',
    { schema: { params: pathIds('id') }, onRequest: [participant, buckets.limit(25, 100)] },
    async (req) => {
      const { rows } = await db.query(
        `select o.id,o.status,o.total,coalesce(p.state,'PENDING') as payment_status,f.rider_id
    from orders o left join payments p on p.order_id=o.id
    left join offers f on f.order_id=o.id and f.state in ('ASSIGNED','IN_TRANSIT')
    where o.id=$1 and ($2 in (o.customer_id,o.restaurant_id,f.rider_id) or $3='ADMIN')`,
        [req.params.id, req.actor.id, req.actor.role],
      )
      return rows[0] ?? fail(404, 'NOT_FOUND')
    },
  )
  app.post<{ Params: Params; Body: { status: string } }>(
    '/api/orders/:id/status',
    { schema: { params: pathIds('id'), body: schema('Transition') }, onRequest: [participant, command] },
    async (req) => {
      return tx(db, async (c) => {
        const id = req.params.id
        const {
          rows: [{ result }],
        } = await c.query('select advance($1,$2,$3) result', [id, req.actor.id, req.body.status])
        if (result === 'FORBIDDEN') fail(403, 'FORBIDDEN')
        if (result === 'NOT_FOUND') fail(404, 'NOT_FOUND')
        if (result === 'PAYMENT_REQUIRED') fail(409, result)
        if (!['CHANGED', 'UNCHANGED'].includes(result)) fail(409, 'INVALID_TRANSITION')
        if (result === 'CHANGED' && ['PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(req.body.status)) {
          const {
            rows: [r],
          } = await c.query(
            'select rider_id from offers where order_id=$1 and accepted_at is not null order by generation desc limit 1',
            [id],
          )
          if (r) await refreshPlan(c, r.rider_id, cfg.batch)
        }
        return (await c.query('select id,status,total from orders where id=$1', [id])).rows[0]
      })
    },
  )
  app.post<{ Body: Event }>(
    '/api/payments/webhook',
    {
      onRequest: buckets.limit(150, 500, true),
      schema: { body: schema('Webhook') },
      preValidation: async (req) => {
        if (req.body?.type && req.body.type !== 'payment.succeeded') fail(422, 'UNSUPPORTED_EVENT')
        if (!req.body) fail(400, 'INVALID_EVENT')
      },
    },
    async (req) => {
      const {
        id,
        type,
        data: { order_id, amount },
      } = req.body
      const {
        rows: [{ result }],
      } = await db.query('select pay_once($1,$2,$3,$4) result', [
        order_id,
        id,
        amount,
        fingerprint(type, order_id.toLowerCase(), amount),
      ])
      if (result === 'NOT_FOUND') fail(404, 'UNKNOWN_ORDER')
      if (result === 'AMOUNT_MISMATCH') fail(422, result)
      if (result === 'EVENT_CONFLICT') fail(409, result)
      return { received: true }
    },
  )
}
