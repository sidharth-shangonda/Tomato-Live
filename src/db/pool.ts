import pg from 'pg'
import { setTimeout as wait } from 'node:timers/promises'
export type DB = pg.Pool | pg.PoolClient
export type Client = pg.PoolClient
export function pool(url: string, max = 10, readTimeoutMs = 7000) {
  const p = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    statement_timeout: 5000,
    // A server-side statement timeout cannot reach the client over a silent link.
    query_timeout: readTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
    idle_in_transaction_session_timeout: 8000,
    application_name: 'tomato-live',
  })
  // pg-pool handles idle client errors. A server restart can also hit a checked-out
  // client between two queries. Its next query will fail and release will discard it.
  p.on('connect', (c) =>
    c.on('error', (err) => console.error('database connection', sqlCode(err) ?? err.name)),
  )
  p.on('error', () => {})
  return p
}
export function sqlCode(err: unknown) {
  return (err as { code?: string })?.code
}
export function transient(err: unknown) {
  return (
    /^(08|40|53|57|55P03|ECONN|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)/.test(sqlCode(err) ?? '') ||
    (err instanceof Error &&
      /timeout|connection terminated|connection error|connection closed/i.test(err.message))
  )
}
export async function tx<T>(db: pg.Pool, fn: (c: Client) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    const c = await db.connect()
    let drop = false
    try {
      await c.query("BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout='1500ms'")
      const result = await fn(c)
      await c.query('COMMIT')
      return result
    } catch (err) {
      if (err instanceof Error && err.message === 'Query read timeout') {
        // The query (including COMMIT) may already have executed. Never replay it.
        drop = true
        throw err
      }
      try {
        await c.query('ROLLBACK')
      } catch {
        drop = true
      }
      if (i >= 2 || !['40001', '40P01', '55P03'].includes(sqlCode(err) ?? '')) throw err
    } finally {
      c.release(drop)
    }
    await wait(20 * (1 + Math.random()) * 2 ** i)
  }
}
