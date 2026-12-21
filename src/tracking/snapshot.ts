import type { DB } from '../db/pool.js'
import { fail } from '../errors.js'
import { itinerary, legs, type Stop, type Trip } from '../dispatch/route.js'
import type { Point } from '../auth/actors.js'

interface Row extends Omit<Trip, 'status'> {
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED'
  version: string
  payment: string
  state: string | null
  rider_id: string | null
  position: Point | null
  ts: Date
  seen_at: Date | null
  observed_at: Date | null
  revision: string | null
  stops: Stop[] | null
  attempt: string | null
  checked_at: Date | null
  radius_m: number | null
  stage_at: Date
  accepted_at: Date | null
  ended_at: Date | null
  batch_delay: number | null
}
// Single MVCC snapshot. A customer cannot select a rider, a batch partner or a different owner.
export async function readOrder(db: DB, order: string, customer: string) {
  const {
    rows: [o],
  } = await db.query<Row>(
    `select o.id,o.status,o.version,o.ready_at,clock_timestamp() ts,
   coalesce(p.state,'PENDING') payment, f.state, f.accepted_at, f.ended_at, x.rider_id,x.revision,x.seen_at,x.observed_at,
   json_build_object('lat',ST_Y(o.pickup::geometry),'lng',ST_X(o.pickup::geometry)) pickup,
   json_build_object('lat',ST_Y(o.dropoff::geometry),'lng',ST_X(o.dropoff::geometry)) dropoff,
   case when x.rider_id is not null then json_build_object('lat',ST_Y(x.pos::geometry),'lng',ST_X(x.pos::geometry)) end as position,
   t.stops, (t.delays->>o.id::text)::float8 batch_delay,
   a.reason attempt,a.checked_at,a.radius_m,
   (select occurred_at from timeline where order_id=o.id and kind='STATUS' order by version desc limit 1) stage_at
   from orders o join actors u on u.id=o.customer_id and u.enabled
   left join payments p on p.order_id=o.id
   left join offers f on f.order_id=o.id and f.generation=o.generation
   left join fixes x on x.rider_id=f.rider_id and f.state in ('ASSIGNED','IN_TRANSIT')
   left join route_plans t on t.rider_id=x.rider_id
   left join lateral (select reason,checked_at,radius_m from attempts where order_id=o.id order by checked_at desc,id desc limit 1) a on true
   where o.id=$1 and o.customer_id=$2`,
    [order, customer],
  )
  return o ?? fail(404, 'NOT_FOUND')
}
export type Evidence = Awaited<ReturnType<typeof readOrder>>
// Presence uses server receipt. Position freshness must also respect device observation time.
export function fixAge(o: Evidence) {
  if (!o.seen_at || !o.observed_at) return Infinity
  return o.ts.getTime() - Math.min(o.seen_at.getTime(), o.observed_at.getTime())
}
export function snapshot(o: Evidence) {
  const moving = o.state === 'IN_TRANSIT' || o.state === 'ASSIGNED'
  const terminal = ['CANCELLED', 'DELIVERED'].includes(o.status)
  const age = fixAge(o)
  const stale = moving && age >= 15000
  const phase = terminal
    ? 'TERMINAL'
    : o.status === 'PLACED'
      ? 'PLACED'
      : o.status === 'ACCEPTED'
        ? 'PREPARING'
        : o.status === 'PICKED_UP'
          ? 'TO_CUSTOMER'
          : moving
            ? 'TO_PICKUP'
            : 'WAITING'
  let eta: string | null = null
  if (moving && !stale && o.position && o.seen_at) {
    const stops = o.stops ?? legs({ ...o, status: o.status === 'PICKED_UP' ? 'PICKED_UP' : 'READY' })
    const minutes = itinerary(o.position, stops)[o.id]
    if (Number.isFinite(minutes)) {
      const start = Math.max(o.stage_at.getTime(), o.seen_at.getTime(), o.accepted_at?.getTime() ?? 0)
      eta = new Date(Math.max(o.ts.getTime(), start + Math.round(minutes * 60000))).toISOString()
    }
  }
  const visible = moving && age < 60000 ? o.position : null
  return {
    facts: { order_id: o.id, status: o.status, payment: o.payment, phase, eta_at: eta },
    freshness: { as_of: o.ts.toISOString(), last_ping_at: o.seen_at?.toISOString() ?? null, stale },
    location: {
      lat: visible?.lat ?? null,
      lng: visible?.lng ?? null,
      observed_at: visible ? (o.observed_at?.toISOString() ?? null) : null,
    },
    version: Number(o.version),
    location_revision: Number(o.revision ?? 0),
  }
}
