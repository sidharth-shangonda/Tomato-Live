import { gateway } from './tracking/gateway.js'
import { support } from './support/routes.js'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { migrationFiles } from './db/migrate.js'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { config, isMain, type Config } from './config.js'
import { pool } from './db/pool.js'
import { errors, fail } from './errors.js'
import { docs } from './contract.js'
import { jsonParser } from './orders/payments.js'
import { orderRoutes } from './orders/routes.js'
import { riderRoutes } from './riders/routes.js'
import { Buckets } from './auth/limit.js'
import { authorize } from './auth/tokens.js'
import { Registry, Counter, Histogram, Gauge } from '@prometheus-io/client'

// Only log the matched template and server-generated metadata, never request/response data.
function logRequest(req: FastifyRequest, reply: FastifyReply, route: string, code?: string) {
  const status = reply.statusCode
  req.log[status >= 500 ? 'error' : 'info']({
    method: req.method,
    route,
    status,
    duration_ms: Math.round(reply.elapsedTime * 100) / 100,
    code: status >= 400 ? (code ?? 'HTTP_ERROR') : undefined,
  })
}

export function createApi(
  cfg: Config,
  logging: boolean | { write(line: string): void } = false,
  provider?: typeof fetch,
) {
  const app = Fastify({
    logger: logging && {
      ...(typeof logging === 'object' ? { stream: logging } : {}),
      redact: {
        paths: ['req', 'res', 'err', 'headers', 'body', 'query', 'url', 'lat', 'lng'],
        remove: true,
      },
    },
    trustProxy: cfg.trustProxy,
    logController: new Fastify.LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'request_id',
    }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // Routing can fail before Fastify runs onRequest or the normal error handler.
    frameworkErrors(error, req, reply) {
      const invalid = ['FST_ERR_BAD_URL', 'FST_ERR_MAX_PARAM_LENGTH'].includes(error.code)
      const code = invalid ? 'INVALID_INPUT' : 'INTERNAL'
      reply.raw.writeHead(invalid ? 400 : 500, {
        'x-request-id': req.id,
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
      })
      reply.raw.end(
        JSON.stringify({
          error: {
            code,
            message: invalid ? 'invalid input' : 'internal',
            request_id: req.id,
          },
        }),
      )
      if (logging) logRequest(req, reply, 'unmatched', code)
    },
    bodyLimit: 32768,
    routerOptions: { ignoreTrailingSlash: true },
    requestTimeout: 15000,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  })
  const db = pool(cfg.url, cfg.dbPoolMax)
  const buckets = new Buckets()
  const metrics = new Registry()
  const latency = new Histogram({
    name: 'tomato_http_seconds',
    help: 'Request latency excluding open streams',
    labelNames: ['route', 'status'],
    registers: [metrics],
  })
  const clients = new Gauge({
    name: 'tomato_streams',
    help: 'Connected SSE clients',
    registers: [metrics],
  })
  const tools = new Counter({
    name: 'tomato_support_total',
    help: 'Support classification',
    labelNames: ['mode', 'reason'],
    registers: [metrics],
  })
  const errorCodes = errors(app)
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url
    if (logging && route === '/api/orders/:id/track') {
      // Hijacked streams may disconnect without ever firing onResponse.
      reply.raw.once('close', () => {
        if (reply.raw.headersSent && reply.statusCode === 200) logRequest(req, reply, route)
      })
    }
    reply
      .header('x-request-id', req.id)
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
  })
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched'
    if (route === '/api/orders/:id/track' && reply.statusCode === 200) return
    if (logging) logRequest(req, reply, route, errorCodes.get(reply))
    latency.observe({ route, status: reply.statusCode }, reply.elapsedTime / 1000)
  })
  jsonParser(app, cfg.payment)
  docs(app)
  orderRoutes(app, db, cfg, buckets)
  riderRoutes(app, db, cfg, buckets)
  gateway(app, db, cfg, buckets, clients)
  support(app, db, cfg, buckets, tools, provider)
  app.get('/health/live', async () => ({ ok: true }))
  const migrations = migrationFiles()
  app.get('/health/ready', async () => {
    const result = await db
      .query(
        `select count(*)::int applied, exists(select from worker_heartbeats
      where seen_at>=pg_postmaster_start_time() and seen_at>now()-interval '10 seconds') worker
      from schema_migrations where name=any($1::text[])`,
        [migrations],
      )
      .catch(() => fail(503, 'DATABASE_UNAVAILABLE'))
    if (result.rows[0].applied !== migrations.length) fail(503, 'MIGRATION_REQUIRED')
    if (!result.rows[0].worker) fail(503, 'WORKER_UNAVAILABLE')
    return { ok: true }
  })
  const admin = authorize(db, cfg.jwt, 'ADMIN')
  const scrapeKey = Buffer.from(cfg.metricsToken)
  app.get(
    '/metrics',
    {
      onRequest: async (req) => {
        const value = req.headers['x-metrics-token']
        if (value === undefined) return admin(req)
        if (
          !scrapeKey.length ||
          typeof value !== 'string' ||
          req.headers.authorization !== undefined ||
          Buffer.byteLength(value) !== scrapeKey.length ||
          !timingSafeEqual(Buffer.from(value), scrapeKey)
        )
          fail(401, 'UNAUTHENTICATED')
      },
    },
    async (_req, reply) => {
      const pressure = db.waitingCount
      const {
        rows: [gauges],
      } = await db.query(`select
   (select count(*) from worker_heartbeats where seen_at>=pg_postmaster_start_time() and seen_at>now()-interval '10 seconds') workers,
   (select count(*) from offers where state='HELD' and expires_at<now()-interval '5 seconds') overdue_holds,
   (select greatest(0,extract(epoch from now()-min(run_at))) from work where not parked) due_lag_seconds,
   (select count(*) from work where kind='DISPATCH') waiting,
   (select count(*) from work where parked) parked,
   (select count(*) from work where last_reason='SURGE_WAIT') surge_wait,
   (select count(*) from offers where state='HELD') held,
   (select count(*) from offers where state='EXPIRED') expired,
   (select count(*) from offers where accepted_at is not null) accepted,
   (select count(*) from fixes where seen_at>now()-interval '60 seconds') online,
   (select count(*) from incidents where resolved_at is null) incidents,
   (select count(*) from route_plans) batches,
   (select coalesce(extract(epoch from now()-min(o.ready_at)),0) from orders o join work w on w.order_id=o.id where w.kind='DISPATCH') oldest_wait_seconds`)
      const lines = Object.entries({
        ...gauges,
        pool_waiting: pressure,
        pool_connections: db.totalCount,
        pool_idle: db.idleCount,
        rss_bytes: process.memoryUsage.rss(),
        stream_limit: cfg.streamLimit,
      }).map(([k, v]) => 'tomato_' + k + ' ' + v)
      return reply.type(metrics.contentType).send((await metrics.metrics()) + lines.join('\n') + '\n')
    },
  )
  app.addHook('onClose', async () => {
    await db.end()
  })
  return app
}
if (isMain(import.meta.url)) {
  const cfg = config(),
    app = createApi(cfg, true)
  for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => void app.close())
  try {
    await app.listen({ host: cfg.host, port: cfg.port })
  } catch (error) {
    await app.close()
    throw error
  }
}
