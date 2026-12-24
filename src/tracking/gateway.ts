import type pg from 'pg'
import type { FastifyInstance } from 'fastify'
import type { Gauge } from '@prometheus-io/client'
import { authorize } from '../auth/tokens.js'
import type { Buckets } from '../auth/limit.js'
import type { Config } from '../config.js'
import { pathIds } from '../contract.js'
import { listen } from '../db/listen.js'
import { transient } from '../db/pool.js'
import { readOrder, snapshot } from './snapshot.js'
import { fail, HttpError } from '../errors.js'
type Subscription = { notify: () => void; close: () => void }
export function gateway(
  app: FastifyInstance,
  db: pg.Pool,
  cfg: Config,
  limits: Buckets,
  clients: Gauge,
) {
  const all = new Set<Subscription>()
  const openByOwner = new Map<string, number>()
  const channels = new Map<string, Set<Subscription>>()
  const stop = listen(cfg.url, (kind, id) => {
    for (const stream of channels.get(kind + id) ?? []) stream.notify()
  })
  function subscribe(key: string, s: Subscription) {
    const set = channels.get(key) ?? new Set()
    channels.set(key, set)
    set.add(s)
    return () => {
      set.delete(s)
      if (set.size === 0) channels.delete(key)
    }
  }
  app.addHook('preClose', async () => {
    for (const s of all) s.close()
    await stop()
  })
  app.get<{ Params: { id: string } }>(
    '/api/orders/:id/track',
    {
      schema: { params: pathIds('id') },
      onRequest: [authorize(db, cfg.jwt, 'CUSTOMER'), limits.limit(2, 12)],
    },
    async (req, reply) => {
      const order = req.params.id.toLowerCase(),
        actor = req.actor
      if ((req.headers['last-event-id']?.length ?? 0) > 128) fail(400, 'INVALID_EVENT_ID')
      const initial = await readOrder(db, order, actor.id)
      const res = reply.raw
      if (res.destroyed) return
      // Limit long-lived streams as well as connection attempts. No await between check and increment.
      const open = openByOwner.get(actor.id) ?? 0
      if (open >= 8) {
        reply.header('Retry-After', '2')
        fail(429, 'STREAM_LIMIT')
      }
      if (all.size >= cfg.streamLimit) {
        reply.header('Retry-After', '5')
        fail(503, 'STREAM_CAPACITY')
      }
      reply.hijack()
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': req.id,
        Connection: 'keep-alive',
      })
      let closed = false,
        running = false,
        dirty = false,
        serial = 0
      let rider: string | null = null,
        offPosition: () => void = () => {}
      let last: ReturnType<typeof snapshot> | undefined
      let lastWrite = Date.now(),
        blockedAt = 0
      let failures = 0
      let retry: NodeJS.Timeout | undefined
      const stream = { notify, close }
      const offOrder = subscribe('order_change' + order, stream)
      openByOwner.set(actor.id, open + 1)
      all.add(stream)
      clients.inc()
      const timer = setInterval(notify, 2000)
      const expiry = setTimeout(close, Math.max(0, actor.exp * 1000 - Date.now()))
      res.on('close', close)
      res.on('error', close)
      res.on('drain', notify)
      function close() {
        if (closed) return
        closed = true
        const remaining = (openByOwner.get(actor.id) ?? 1) - 1
        if (remaining > 0) openByOwner.set(actor.id, remaining)
        else openByOwner.delete(actor.id)
        all.delete(stream)
        clients.dec()
        clearInterval(timer)
        clearTimeout(expiry)
        clearTimeout(retry)
        offOrder()
        offPosition()
        res.off('drain', notify)
        if (!res.destroyed) {
          if (res.writableNeedDrain) res.destroy()
          else res.end()
        }
      }
      function emit(row: typeof initial) {
        if (closed || Date.now() >= actor.exp * 1000) return close()
        if (row.rider_id !== rider) {
          offPosition()
          rider = row.rider_id
          if (rider) offPosition = subscribe('position' + rider, stream)
        }
        const current = snapshot(row)
        const terminal = current.facts.phase === 'TERMINAL'
        const event = !last
          ? 'snapshot'
          : terminal
            ? 'terminal'
            : last.version !== current.version
              ? 'status'
              : last.location_revision !== current.location_revision ||
                  last.location.lat !== current.location.lat ||
                  last.location.lng !== current.location.lng
                ? 'location'
                : last.freshness.stale !== current.freshness.stale ||
                    last.facts.eta_at !== current.facts.eta_at
                  ? 'eta'
                  : null
        if (event) {
          res.write(
            'id: ' +
              current.version +
              '.' +
              current.location_revision +
              '.' +
              ++serial +
              '\nevent: ' +
              event +
              '\ndata: ' +
              JSON.stringify(current) +
              '\n\n',
          )
          lastWrite = Date.now()
          last = current
        } else if (Date.now() - lastWrite >= 15000) {
          res.write(': keepalive\n\n')
          lastWrite = Date.now()
        }
        if (terminal) close()
      }
      function notify() {
        if (closed || retry) return
        if (Date.now() >= actor.exp * 1000) return close()
        dirty = true
        if (running) return
        running = true
        void (async () => {
          try {
            while (dirty && !closed) {
              dirty = false
              if (res.writableNeedDrain) {
                blockedAt ||= Date.now()
                if (Date.now() - blockedAt > 10000 || res.writableLength > 65536) close()
                break
              }
              blockedAt = 0
              const row = await readOrder(db, order, actor.id)
              failures = 0
              emit(row)
            }
          } catch (err) {
            if (closed || err instanceof HttpError || !transient(err) || failures >= 2) return close()
            // Coalesce notifications while backing off. Every retry rechecks ownership.
            const delay = 250 * 2 ** failures
            failures++
            retry = setTimeout(() => {
              retry = undefined
              notify()
            }, delay)
          } finally {
            running = false
          }
        })()
      }
      // Always return a complete snapshot, then close the read/subscribe race with a second read.
      res.write('retry: 3000\n\n')
      emit(initial)
      notify()
    },
  )
}
