import { readFileSync } from 'node:fs'
import type pg from 'pg'
import { isMain, projectRoot, required } from '../config.js'
import { pool } from './pool.js'
const sql = readFileSync(new URL('src/db/audit.sql', projectRoot), 'utf8')
const labels = [
  'order_overlap',
  'slot_overlap',
  'over_capacity',
  'expired_accept',
  'payment_gate',
  'queue_or_custody',
  'historical_overlap',
  'illegal_transition',
  'duplicate_payment',
  'missing_history',
  'missing_key',
  'duplicate_assignment',
  'status_history',
  'delivery_proof',
  'refund_state',
]
export async function audit(db: pg.Pool) {
  const c = await db.connect()
  try {
    const results = (await c.query(sql)) as unknown as pg.QueryResult[]
    const selects = results.filter((r) => r.command === 'SELECT')
    if (selects.length !== labels.length) throw Error('Audit result count mismatch')
    return Object.fromEntries(labels.map((name, i) => [name, selects[i].rows.length])) as Record<
      string,
      number
    >
  } catch (e) {
    await c.query('ROLLBACK')
    throw e
  } finally {
    c.release()
  }
}
if (isMain(import.meta.url)) {
  const db = pool(required('DATABASE_URL'))
  try {
    const counts = await audit(db)
    console.table(counts)
    if (Object.values(counts).some(Boolean)) process.exitCode = 1
  } finally {
    await db.end()
  }
}
