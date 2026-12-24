import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import type { Config } from '../config.js'
import { tx } from '../db/pool.js'
import { authorize } from '../auth/tokens.js'
import type { Point } from '../auth/actors.js'
import type { Buckets } from '../auth/limit.js'
import { fail } from '../errors.js'
import { pathIds, schema } from '../contract.js'
import { refreshPlan } from '../dispatch/route.js'
declare module 'fastify' {
  interface FastifyContextConfig {
    emptyRiderDecision?: boolean
  }
}
type Params = { id: string }
type Ping = Point & { timestamp?: string; ping_id?: string }
export function riderRoutes(app: FastifyInstance, db: pg.Pool, cfg: Config, buckets: Buckets) {
  const own = authorize(db, cfg.jwt, 'RIDER')
  const check = async (req: { params: Params; actor: { id: string } }) => {
    if (req.params.id.toLowerCase() !== req.actor.id) fail(404, 'NOT_FOUND')
  }
  app.post<{ Params: Params; Body: Ping }>(
    '/api/riders/:id/location',
    {
      schema: { params: pathIds('id'), body: schema('Ping') },
      onRequest: [own, check, buckets.limit(3, 20)],
    },
    async (req) => {
      const { lat, lng, timestamp, ping_id } = req.body
      const {
        rows: [r],
      } = await db.query(
        `with stamp as materialized (select clock_timestamp() t),
   ok as (select t from stamp where $4::timestamptz is null or $4 between t-interval '30 seconds' and t+interval '5 seconds'),
   saved as (
    insert into fixes as f(rider_id,pos,observed_at,seen_at,ping_id,revision,recent_ping_ids)
    select $1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,coalesce($4,t),t,$5,1,
      array_remove(array[$5::uuid],null) from ok
    on conflict(rider_id) do update set
     prev_pos=f.pos, prev_seen=f.seen_at, pos=excluded.pos, observed_at=excluded.observed_at,
     seen_at=excluded.seen_at,ping_id=excluded.ping_id,revision=f.revision+1,
     recent_ping_ids=case when excluded.ping_id is null then f.recent_ping_ids
       else excluded.recent_ping_ids || f.recent_ping_ids[1:255] end
    where excluded.observed_at>f.observed_at and excluded.seen_at>f.seen_at
     and (excluded.ping_id is null or excluded.ping_id<>all(f.recent_ping_ids))
    returning seen_at)
   select exists(select from ok) valid, (select seen_at from saved) seen_at`,
        [req.actor.id, lng, lat, timestamp, ping_id],
      )
      if (!r.valid) fail(422, 'INVALID_OBSERVATION_TIME')
      if (r.seen_at) return { accepted: true, seen_at: r.seen_at }
      const existing = await db.query('select seen_at from fixes where rider_id=$1', [req.actor.id])
      return { accepted: false, seen_at: existing.rows[0]?.seen_at ?? fail(503, 'LOCATION_UNAVAILABLE') }
    },
  )
  app.get<{ Params: Params }>(
    '/api/riders/:id/offers',
    { schema: { params: pathIds('id') }, onRequest: [own, check, buckets.limit(10, 40)] },
    async (req) => {
      const { rows } = await db.query(
        `select f.id offer_id,f.order_id from offers f join orders o on o.id=f.order_id
   where f.rider_id=$1 and f.state='HELD' and f.expires_at>clock_timestamp()
   and o.status='READY' and o.generation=f.generation order by f.expires_at,f.id`,
        [req.actor.id],
      )
      return { offers: rows }
    },
  )
  for (const action of ['accept', 'decline']) {
    app.post<{ Params: Params & { offerId: string } }>(
      '/api/riders/:id/offers/:offerId/' + action,
      {
        config: { emptyRiderDecision: true },
        schema: { params: pathIds('id', 'offerId') },
        onRequest: [own, check, buckets.limit(12, 60)],
      },
      async (req) => {
        if (
          req.body !== undefined &&
          (!req.body ||
            Array.isArray(req.body) ||
            typeof req.body !== 'object' ||
            Object.keys(req.body).length)
        )
          fail(400, 'INVALID_INPUT')
        const result = await tx(db, async (c) => {
          const id = req.params.offerId
          const {
            rows: [{ outcome }],
          } = await c.query('select decide($1,$2,$3) outcome', [id, req.actor.id, action.toUpperCase()])
          if (!['ASSIGNED', 'ALREADY_ACCEPTED', 'DECLINED'].includes(outcome)) return { outcome }
          if (outcome === 'ASSIGNED') await refreshPlan(c, req.actor.id, cfg.batch)
          return {
            outcome,
            body: (await c.query('select id offer_id,order_id,state from offers where id=$1', [id]))
              .rows[0],
          }
        })
        // Expiry/revocation mutates work even though the HTTP response is a conflict.
        if (result.body) return result.body
        if (result.outcome === 'NOT_FOUND') fail(404, 'NOT_FOUND')
        fail(
          409,
          result.outcome === 'EXPIRED'
            ? 'OFFER_EXPIRED'
            : result.outcome === 'REVOKED'
              ? 'RIDER_OFFLINE'
              : 'STALE_OFFER',
        )
      },
    )
  }
  app.get<{ Params: Params }>(
    '/api/riders/:id/route',
    { schema: { params: pathIds('id') }, onRequest: [own, check, buckets.limit(5, 20)] },
    async (req) => {
      const { rows } = await db.query('select stops,updated_at from route_plans where rider_id=$1', [
        req.actor.id,
      ])
      return { batched: !!rows.length, stops: rows[0]?.stops ?? [] }
    },
  )
}
