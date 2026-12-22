import { strict as assert } from 'node:assert'
import { setTimeout as wait } from 'node:timers/promises'
import { createApi } from '../src/api.js'
import { runWorker } from '../src/worker.js'
import { audit } from '../src/db/audit.js'
import { Api } from './client.js'
import { isolated } from './isolated.js'
import type pg from 'pg'

export function size(key: string, def: number) {
  const arg = process.argv.slice(2)
  if (!arg.length) return def
  const n = Number(arg[0].slice(key.length + 3))
  if (
    arg.length !== 1 ||
    !arg[0].startsWith('--' + key + '=') ||
    !Number.isInteger(n) ||
    n < 1 ||
    n > def
  )
    throw Error('Expected --' + key + '=1..' + def)
  return n
}
export async function until(test: () => boolean | Promise<boolean>, what: string, ms = 15000) {
  const end = performance.now() + ms
  while (!(await test())) {
    if (performance.now() > end) throw Error('Timeout waiting for ' + what)
    await wait(25)
  }
}
export function stats(samples: number[]) {
  samples.sort((a, b) => a - b)
  const quantile = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(2))
  return {
    n: samples.length,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
    max: quantile(1),
  }
}
export async function verify(db: pg.Pool) {
  const checks = await audit(db)
  assert.ok(
    Object.values(checks).every((n) => n === 0),
    JSON.stringify(checks),
  )
  return checks
}
export async function lab(
  workers: number,
  run: (ctx: Awaited<ReturnType<typeof isolated>> & { api: Api }) => Promise<unknown>,
) {
  const ctx = await isolated('BENCH_DATABASE_URL')
  const app = createApi(ctx.cfg)
  const controller = new AbortController()
  const jobs = Array.from({ length: workers }, () =>
    runWorker({ ...ctx.cfg, poll: 25 }, controller.signal),
  )
  try {
    const api = new Api(await app.listen({ host: '127.0.0.1', port: 0 }), ctx.cfg.payment)
    const report = await run({ ...ctx, api })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    controller.abort()
    await Promise.allSettled([...jobs, app.close()])
    await ctx.dispose()
  }
}
