import type pg from 'pg'
import type { FastifyInstance } from 'fastify'
import type { Counter } from '@prometheus-io/client'
import type { Config } from '../config.js'
import { schema } from '../contract.js'
import { authorize } from '../auth/tokens.js'
import type { Buckets } from '../auth/limit.js'
import { readOrder, snapshot, fixAge, type Evidence } from '../tracking/snapshot.js'
import { selector } from './intent.js'
import { fail } from '../errors.js'

export function classify(o: Evidence) {
  const age = (t: Date) => o.ts.getTime() - t.getTime()
  if (['CANCELLED', 'DELIVERED'].includes(o.status)) return 'UNKNOWN'
  if (o.payment === 'PENDING') return 'PAYMENT_PENDING'
  if (o.status === 'ACCEPTED' && age(o.stage_at) >= 20 * 60000) return 'RESTAURANT_DELAY'
  if (o.state === 'ASSIGNED' || o.state === 'IN_TRANSIT') {
    if (!o.seen_at || age(o.seen_at) >= 60000) return 'RIDER_OFFLINE'
    if (fixAge(o) >= 15000) return 'LOCATION_STALE'
    if (o.state === 'ASSIGNED' && o.accepted_at && age(o.accepted_at) >= 10 * 60000)
      return 'PICKUP_DELAY'
    if (o.state === 'IN_TRANSIT' && age(o.stage_at) >= 30 * 60000) return 'DELIVERY_DELAY'
    if (o.batch_delay !== null && o.batch_delay >= 1) return 'BATCHING_DELAY'
  }
  if (o.status === 'READY' && o.state !== 'HELD') {
    if (o.attempt === 'NO_ELIGIBLE' && o.checked_at && age(o.checked_at) < 30000)
      return 'NO_RIDER_AVAILABLE'
    if (o.state === 'EXPIRED') return 'OFFER_TIMEOUT'
  }
  return 'UNKNOWN'
}
function toolsFor(db: pg.Pool, order: string, customer: string) {
  async function facts(explain: boolean) {
    const o = await readOrder(db, order, customer)
    const current = snapshot(o)
    const { facts, freshness } = current
    const location = freshness.stale ? { lat: null, lng: null, observed_at: null } : current.location
    const reason = classify(o)
    const reasons = {
      UNKNOWN: 'There is no verified reason for a delay.',
      PAYMENT_PENDING: 'Payment confirmation is still pending.',
      RESTAURANT_DELAY:
        'The restaurant has not marked it ready within the 20-minute preparation target.',
      NO_RIDER_AVAILABLE: 'The latest search found no eligible rider within ' + o.radius_m + ' metres.',
      OFFER_TIMEOUT: 'The last rider offer expired without acceptance.',
      RIDER_OFFLINE: 'There has been no fresh rider contact for at least 60 seconds.',
      LOCATION_STALE: 'The rider location is stale. I cannot confirm current movement.',
      PICKUP_DELAY: 'Pickup is unconfirmed after the 10-minute pickup target.',
      DELIVERY_DELAY: 'Delivery is unconfirmed after the 30-minute travel target.',
      BATCHING_DELAY:
        'The proposed shared route adds about ' +
        Math.round(o.batch_delay ?? 0) +
        ' minutes to a direct trip.',
    }
    const stages = {
      PLACED: 'The order has been placed.',
      ACCEPTED: 'The restaurant accepted the order.',
      READY:
        o.state === 'ASSIGNED'
          ? 'The food is ready and a rider is assigned.'
          : 'The food is ready and waiting for a rider to accept.',
      PICKED_UP: 'The rider confirmed pickup. Delivery is still unconfirmed.',
      DELIVERED: 'The order is marked delivered.',
      CANCELLED: 'The order was cancelled.',
    }
    const evidence = [
      'order.version=' + o.version,
      'status.' + o.status + '@' + o.stage_at.toISOString(),
      'payment.' + o.payment,
    ]
    if (o.state) evidence.push('dispatch.' + o.state)
    if (o.checked_at) evidence.push('attempt.' + o.attempt + '@' + o.checked_at.toISOString())
    if (o.seen_at) evidence.push('last_ping@' + o.seen_at.toISOString())
    if (o.batch_delay !== null) evidence.push('route.added_minutes=' + o.batch_delay.toFixed(1))
    const pieces = [stages[o.status]]
    if (explain || reason !== 'UNKNOWN') pieces.push(reasons[reason])
    if (o.payment === 'REFUND_REVIEW') pieces.push('Payment is under refund review.')
    if (location.lat !== null && location.lng !== null && location.observed_at) {
      pieces.push(
        'The last reported rider position was ' +
          location.lat.toFixed(5) +
          ', ' +
          location.lng.toFixed(5) +
          ' at ' +
          location.observed_at +
          '.',
      )
      evidence.push('observed_at@' + location.observed_at)
    } else if (o.seen_at) pieces.push('Last rider contact at ' + o.seen_at.toISOString() + '.')
    if (facts.eta_at) pieces.push('Estimated arrival ' + facts.eta_at + '.')
    else if (facts.phase !== 'TERMINAL') pieces.push('There is no reliable arrival estimate yet.')
    return { answer: pieces.join(' '), facts, freshness, location, evidence, delay_reason: reason }
  }
  return { locate_order: () => facts(false), explain_delay: () => facts(true) }
}
export function support(
  app: FastifyInstance,
  db: pg.Pool,
  cfg: Config,
  limits: Buckets,
  metrics: Counter<'mode' | 'reason'>,
  provider?: typeof fetch,
) {
  const select = selector(cfg, provider)
  app.post<{ Body: { question: string; order_id: string } }>(
    '/api/support/ask',
    {
      schema: { body: schema('Query') },
      onRequest: [authorize(db, cfg.jwt, 'CUSTOMER'), limits.limit(0.5, 10)],
    },
    async (req) => {
      const { order_id, question } = req.body
      if (!question.trim()) fail(400, 'INVALID_QUESTION')
      if (
        !(
          await db.query('select 1 from orders where id=$1 and customer_id=$2', [order_id, req.actor.id])
        ).rowCount
      )
        fail(404, 'NOT_FOUND')
      const choice = await select(question)
      // Neither the model nor the caller supplies tool arguments. Only server-rendered facts are returned.
      const result = await toolsFor(db, order_id, req.actor.id)[choice.name]()
      metrics.inc({ mode: choice.mode, reason: result.delay_reason })
      return { ...result, mode: choice.mode, tool: choice.name }
    },
  )
}
