import type { Point } from '../auth/actors.js'
import type { Client } from '../db/pool.js'
export interface Stop extends Point {
  order_id: string
  kind: 'PICKUP' | 'DROP'
}
export type Trip = {
  id: string
  ready_at: Date
  status: 'READY' | 'PICKED_UP'
  pickup: Point
  dropoff: Point
}
export function distance(a: Point, b: Point) {
  const k = Math.PI / 180
  const h =
    Math.sin(((a.lat - b.lat) * k) / 2) ** 2 +
    Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin(((a.lng - b.lng) * k) / 2) ** 2
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))))
}
// Minutes. Configured baseline is deliberately independent of external routing APIs.
export function itinerary(start: Point, stops: Stop[]) {
  let now = 0,
    pos = start
  const arrivals: Record<string, number> = {}
  for (const stop of stops) {
    now += ((distance(pos, stop) * 1.3) / 18) * 60
    if (stop.kind === 'PICKUP') now += 2
    else {
      arrivals[stop.order_id] = now
      now += 1
    }
    pos = stop
  }
  return arrivals
}
export function legs(t: Trip): Stop[] {
  const drop: Stop = { ...t.dropoff, order_id: t.id, kind: 'DROP' }
  return t.status === 'PICKED_UP' ? [drop] : [{ ...t.pickup, order_id: t.id, kind: 'PICKUP' }, drop]
}
// All interleavings preserve pickup-before-delivery for both orders.
export function interleave(a: Stop[], b: Stop[]): Stop[][] {
  if (!a.length || !b.length) return [[...a, ...b]]
  return [
    ...interleave(a.slice(1), b).map((s) => [a[0], ...s]),
    ...interleave(a, b.slice(1)).map((s) => [b[0], ...s]),
  ]
}
export function plan(start: Point, a: Trip, b: Trip, at: Date) {
  const first = legs(a),
    second = legs(b)
  if (first.length === 2 && second.length === 2 && distance(a.pickup, b.pickup) > 1) return null
  const base = { ...itinerary(start, first), ...itinerary(start, second) }
  const routes = interleave(first, second).flatMap((stops) => {
    const times = itinerary(start, stops)
    const delays = { [a.id]: times[a.id] - base[a.id], [b.id]: times[b.id] - base[b.id] }
    if (
      delays[a.id] > 4 ||
      delays[b.id] > 5 ||
      [a, b].some((t) => (at.getTime() - t.ready_at.getTime()) / 60000 + times[t.id] > 30)
    )
      return []
    return [
      {
        stops,
        delays,
        worst: Math.max(...Object.values(delays)),
        finish: Math.max(...Object.values(times)),
      },
    ]
  })
  return routes.sort((x, y) => x.worst - y.worst || x.finish - y.finish)[0] ?? null
}
// Called after changes to accepted work with the rider row already locked.
// Never lock a second order or disqualify the nearest rider for the sake of a route.
export async function refreshPlan(c: Client, rider: string, enabled: boolean) {
  const { rows } = await c.query<Trip & { pos: Point; at: Date }>(
    `select o.id,o.ready_at,o.status,clock_timestamp() at,
  json_build_object('lat',ST_Y(o.pickup::geometry),'lng',ST_X(o.pickup::geometry)) pickup,
  json_build_object('lat',ST_Y(o.dropoff::geometry),'lng',ST_X(o.dropoff::geometry)) dropoff,
  json_build_object('lat',ST_Y(x.pos::geometry),'lng',ST_X(x.pos::geometry)) pos
  from offers f join orders o on f.order_id=o.id join fixes x on x.rider_id=f.rider_id
  where f.rider_id=$1 and f.state in ('ASSIGNED','IN_TRANSIT') and x.seen_at>clock_timestamp()-interval '60 seconds'
  order by f.accepted_at,o.id limit 3`,
    [rider],
  )
  const route = enabled && rows.length === 2 ? plan(rows[0].pos, rows[0], rows[1], rows[0].at) : null
  if (!route) {
    await c.query('delete from route_plans where rider_id=$1', [rider])
    return
  }
  await c.query(
    `insert into route_plans(rider_id,stops,delays) values($1,$2,$3)
  on conflict(rider_id) do update set stops=excluded.stops,delays=excluded.delays,updated_at=clock_timestamp()`,
    [rider, JSON.stringify(route.stops), route.delays],
  )
}
