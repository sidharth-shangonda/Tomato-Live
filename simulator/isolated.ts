import { randomUUID, randomBytes } from 'node:crypto'
import { pool } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { config, required } from '../src/config.js'
// The synthetic harness owns one random schema. Never clear existing application tables.
export async function isolated(key: 'BENCH_DATABASE_URL' | 'TEST_DATABASE_URL') {
  const url = new URL(required(key))
  if (!url.pathname.endsWith(key === 'TEST_DATABASE_URL' ? '_test' : '_bench'))
    throw Error('Use a dedicated _test or _bench database')
  const settings = config()
  const admin = pool(url.href)
  const name = 'run_' + randomUUID().replaceAll('-', '')
  url.searchParams.set('options', '-csearch_path=' + name + ',public')
  const db = pool(url.href, 18)
  let created = false
  async function dispose() {
    try {
      await db.end()
      if (created) await admin.query('drop schema ' + name + ' cascade')
    } finally {
      await admin.end()
    }
  }
  try {
    await admin.query('create extension if not exists postgis with schema public')
    await admin.query('create schema ' + name)
    created = true
    await migrate(db)
  } catch (error) {
    await dispose()
    throw error
  }
  // Test keys and providers are isolated even when a real key exists in .env.
  const cfg = {
    ...settings,
    metricsToken: '',
    streamLimit: 1000,
    url: url.href,
    eval: true,
    aiKey: '',
    jwt: randomBytes(40),
    payment: 'whsec_aiopen_r2_test',
  }
  return {
    cfg,
    db,
    name,
    dispose,
  }
}
