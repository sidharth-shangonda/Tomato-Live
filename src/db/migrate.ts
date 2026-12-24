import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import type pg from 'pg'
import { pool, tx } from './pool.js'
import { isMain, projectRoot, required } from '../config.js'

const directory = new URL('migrations/', projectRoot)
export function migrationFiles() {
  return readdirSync(directory)
    .filter((name) => /^\d+_.*\.sql$/.test(name))
    .sort()
}

export async function migrate(db: pg.Pool) {
  await tx(db, async (c) => {
    await c.query(
      "SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='60s'; SELECT pg_advisory_xact_lock(80271301)",
    )
    await c.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations(name text primary key, digest text not null, applied_at timestamptz default now())',
    )
    for (const file of migrationFiles()) {
      const sql = readFileSync(new URL(file, directory), 'utf8')
      const hash = createHash('sha256').update(sql).digest('hex')
      const { rows } = await c.query('select digest from schema_migrations where name=$1', [file])
      if (rows.length) {
        if (rows[0].digest !== hash) throw Error('Applied migration changed: ' + file)
        continue
      }
      await c.query(sql)
      await c.query('insert into schema_migrations (name,digest) values($1,$2)', [file, hash])
    }
  })
}
if (isMain(import.meta.url)) {
  const db = pool(process.env.MIGRATION_DATABASE_URL || required('DATABASE_URL'), 1, 65000)
  try {
    await migrate(db)
    console.log('Database migrations current')
  } finally {
    await db.end()
  }
}
