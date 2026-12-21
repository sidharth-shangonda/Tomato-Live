import pg from 'pg'
import { setTimeout as wait } from 'node:timers/promises'
export type DB = pg.Pool | pg.PoolClient
export type Client = pg.PoolClient
export function pool(url: string, max = 10) {
  const p = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    statement_timeout: 5000,
    idle_in_transaction_session_timeout: 8000,
    application_name: 'tomato-live',
  })
  p.on('error', (err) => console.error('idle database connection', err.name))
  return p
}
export function sqlCode(err: unknown) {
  return (err as { code?: string })?.code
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
